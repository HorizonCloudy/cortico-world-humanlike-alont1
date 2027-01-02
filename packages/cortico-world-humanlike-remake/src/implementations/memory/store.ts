/**
 * 记忆档案：类型、读档清洗、原子保存、墓碑删除、上限淘汰、保留期与压缩。
 *
 * 档案是本模块唯一的状态文件（index.json）。读档只保留能用的记录，坏字段丢弃；
 * 版本、维度或嵌入模型不符时整档丢弃，并把原因交给工具回执（不静默清空）。
 * 写入由 shared.saveState 整体替换，读路径从不写档案。
 */
import type { SuppressionPort } from '../../data-plane.ts';
import type { ImplementationContext } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { isRecord } from '../../util.ts';
import { parseScopeAxes, type ScopeAxes, type ScopeDescriptor } from 'humanlike-playbook-schema';
import { DAY_MS, NO_MODULE_STATE_MESSAGE, saveState } from '../shared.ts';
import {
  MEMORY_DIM,
  MEMORY_EMBEDDING,
  clipText,
  hashEmbed,
  memoryHash,
  normalizeImportance,
  normalizeMime,
  memoryTagOf,
  singleLine,
} from './embedding.ts';

/* ── 常量 ──────────────────────────────────────────────────────── */

export const MEMORY_STATE_NAME = 'index';
/** 档案版本：墓碑带作用域字段（#16 审查）后升到 2；旧档整档丢弃并说明原因。 */
const MEMORY_STATE_VERSION = 2;
/** 单条正文上限（脱敏后）。 */
export const MEMORY_TEXT_MAX = 400;
/** 摘要上限：注入与列表都按它裁。 */
export const MEMORY_SUMMARY_MAX = 80;
/** 一条记录最多带多少 @ 对象：写入、读档与导入共用同一个上限。 */
export const MEMORY_MENTIONS_MAX = 8;
/** 图片标签上限与单项长度：写路径、读档与导入共用。 */
export const MEMORY_TAG_ITEMS_MAX = 16;
export const MEMORY_TAG_MAX = 32;
/** 索引条数上限：超过按衰减分淘汰。 */
export const MEMORY_MAX_RECORDS = 20_000;
/** 保留期：超期记录在写入、统计/维护时清理，读路径只过滤。 */
export const MEMORY_RETENTION_DAYS = 180;
/** 新鲜度半衰期：淘汰与检索排序共用，两处不各写一个 30。 */
export const MEMORY_HALF_LIFE_DAYS = 30;
/** 墓碑上限：只留标识与时间；超过先丢最老的墓碑。 */
export const MEMORY_TOMBSTONE_CAP = 5000;

/* ── 类型 ──────────────────────────────────────────────────────── */

/** 记录种类：文本或图片。图片记录与文本记录同一条索引、同一套检索。 */
export type MemoryKind = 'text' | 'image';

/**
 * 图片记忆的轻量媒体信息：不存像素本体，只存哈希与上下文标签。
 * 有字节时 contentHash 是 sha256 前缀；没有解码器/字节时是上下文文本的 FNV 哈希。
 */
export interface MemoryMedia {
  readonly contentHash: string;
  readonly mime?: string;
  readonly bytes?: number;
  readonly tags: readonly string[];
}

/** 一条记忆；vector 与正文同存，便于整档原子替换与导出时按需省略。 */
export interface MemoryRecord {
  id: string;
  /** 判别字段必填：读档时旧档的缺省值在这里补成 text，别处不再猜。 */
  kind: MemoryKind;
  /** 只有图片记录才有：内容哈希与上下文标签。 */
  media?: MemoryMedia;
  text: string;
  summary: string;
  /** 0~1，纯启发式，不调模型。 */
  importance: number;
  /** 正文的 FNV-1a 十六进制；去重与导出对账用；图片记录与 media.contentHash 同值。 */
  hash: string;
  /** 记忆时刻（epoch ms）。 */
  at: number;
  /**
   * 谈话键（不是宿主会话 id）：群聊 `group:<id>`，私聊 `private:<人>`。
   * 定义见 memory.ts 顶部；同一群/同一个人换会话仍对得上。
   */
  sessionKey: string;
  personId?: string;
  groupId?: string;
  /**
   * 数据作用域的轴（位置/会话/主体），pack 由运行期补。
   * 新记录写它；旧档没有时按 sessionKey/personId/groupId 映射（见 scope.ts）。
   */
  scope?: ScopeAxes;
  /** 同一内容被重复记过的次数（不是被检索次数：检索是只读的）。 */
  repeatCount: number;
  /** 最后一次重复记的时刻；新鲜度按它和 at 的较晚者算。 */
  lastRepeatAt: number;
  vector: number[];
  /** 这条记录里 @ 到的当前会话发言人（稳定 id，不由模型自报），最多 MEMORY_MENTIONS_MAX 个。 */
  mentions?: string[];
  /** 回复链：这条记录回应的是谁（当前会话发言人）。 */
  replyTo?: string;
  /** 面板固定项：固定后不参与上限淘汰。 */
  pinned?: boolean;
  /** 最后一次面板编辑时刻；正文、重要度或标签改过时写。 */
  editedAt?: number;
}

/**
 * 墓碑只留标识与删除时间：正文立即消失，不可再检索。
 * 作用域字段与记录同口径，只用于按作用域统计墓碑数（不是正文）。
 */
export interface MemoryTombstone {
  id: string;
  at: number;
  sessionKey?: string;
  personId?: string;
  groupId?: string;
}

/** 一个人的多面质心：整体向量 + 各用途的质心。 */
export interface PersonFacetVector {
  vector: number[];
  count: number;
}

/** 人物的五个可解释面：归类在 relations.facetOf，类型与顺序在这里。 */
export const PERSON_FACETS = ['style', 'topics', 'emotion', 'humor', 'stickers'] as const;
export type PersonFacet = (typeof PERSON_FACETS)[number];

export interface PersonVector {
  personId: string;
  /** 整体质心（L2 归一化）。 */
  overall: number[];
  /** 面：style / topics / emotion / humor / stickers。 */
  facets: Partial<Record<PersonFacet, PersonFacetVector>>;
  sampleCount: number;
  updatedAt: number;
  /** 1 - cos(当前整体质心, 上一周快照质心)；没有上一周快照时 0。 */
  drift: number;
}

/** 关系边的证据种类：封闭集合，写进档案的只能是这几个。 */
const EDGE_KINDS = ['同群', '回复', '@', '共同梗'] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

/**
 * 关系边 id：两端按码点排序后 `a|b`。
 * 构造与解析只在这里一处，别处一律用 edgeIdOf / edgeTouches。
 */
export function edgeIdOf(a: string, b: string): string | undefined {
  if (a === b) return undefined;
  const [first, second] = [a, b].sort();
  return `${first}|${second}`;
}

/** 边 id（或任意 `a|b` 字符串）是否涉及某人。 */
export function edgeTouches(id: string, personId: string): boolean {
  return id.split('|').includes(personId);
}

/** 两个人之间的关系边：只存可解释的标量与证据，不存黑箱向量。 */
export interface RelationEdge {
  /** edgeIdOf(a, b)。 */
  id: string;
  a: string;
  b: string;
  /** 同群、回复、@、共同梗。 */
  kinds: EdgeKind[];
  /** 证据权重（各来源的证据条数之和）。 */
  weight: number;
  /** 证据记录 id（截断保存）。 */
  evidence: string[];
  firstAt: number;
  lastAt: number;
  /** 每周证据数，键是 ISO 周 `YYYY-Www`。 */
  weekly: Record<string, number>;
  /** 本周相对上周的证据数差：正数变热、负数变冷。 */
  drift: number;
}

/** 每周快照：人物条数与关系边计数。质心不落盘：drift 在重建时现算，快照只留计数。 */
export interface WeekSnapshot {
  week: string;
  at: number;
  people: Record<string, { count: number }>;
  edges: Record<string, number>;
}

export type ReviewKind = 'profile' | 'idiom' | 'relation';
export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export const REVIEW_KINDS: readonly ReviewKind[] = ['profile', 'idiom', 'relation'];
export const REVIEW_STATUSES: readonly ReviewStatus[] = ['pending', 'approved', 'rejected'];

/**
 * 审核候选：新提取的画像/梗/关系先排队，只有 approved 才进提示词。
 * context 是给人看的依据摘要，evidenceIds 指回记录；confidence 是 0~1 的启发式。
 */
export interface ReviewCandidate {
  id: string;
  kind: ReviewKind;
  /** 去重键：同一种候选只排一次，拒绝过的不会因新证据自动重排。 */
  key: string;
  text: string;
  confidence: number;
  status: ReviewStatus;
  at: number;
  decidedAt?: number;
  personId?: string;
  edgeId?: string;
  /** 来源记录的作用域字段：注入时与记录同一套可见性规则。 */
  groupId?: string;
  sessionKey?: string;
  evidenceIds: string[];
  context: string;
}

export interface MemoryData {
  version: typeof MEMORY_STATE_VERSION;
  modelId: string;
  dim: number;
  nextId: number;
  records: MemoryRecord[];
  tombstones: MemoryTombstone[];
  /** 派生索引：人物质心与关系边（可重建，不参与检索的越权判定）。 */
  people: Record<string, PersonVector>;
  edges: Record<string, RelationEdge>;
  snapshots: WeekSnapshot[];
  /** 审核队列：用户决定，重建索引不覆盖。 */
  review: ReviewCandidate[];
  nextReviewId: number;
  /** 最后一次派生索引重建时刻。 */
  derivedAt?: number;
}

/**
 * 清空或恢复旧副本后，档案的计数器可能落后于独立保留的删除凭据。
 * 只在撞号时扩大步长，避免清空大量连续编号后对每个号码都重扫抑制表。
 * 新编号不用连续，但必须可安全递增，且不能解除原有的删除保护。
 */
export function allocateMemoryId(
  data: MemoryData,
  scope: ScopeDescriptor,
  suppression?: SuppressionPort,
  taken?: ReadonlySet<string>,
): string {
  let next = data.nextId;
  let step = 1;
  let occupied = taken;
  let wrapped = false;
  for (;;) {
    if (!Number.isSafeInteger(next + 1)) {
      // 高位旧档或一批导入都可能走到上限。仅回绕一次，避开仍在用的编号、
      // 本地删除标记和本批已分配的编号，再按同一作用域复核删除记录。
      if (wrapped) break;
      wrapped = true;
      next = 1;
      step = 1;
      occupied ??= new Set([...data.records, ...data.tombstones].map((item) => item.id));
    }
    const id = `m${next}`;
    if (occupied?.has(id)) {
      next += 1;
      continue;
    }
    if (!suppression?.isSuppressed({ id, scope, module: 'memory' })) {
      data.nextId = next + 1;
      return id;
    }
    next += step;
    step *= 2;
  }
  throw new Error('无法分配可用的记忆编号，未写入档案。');
}

/** 读档结果：可用档案 + 被丢弃时的原因（工具回执要说明）。 */
export interface MemoryArchive {
  readonly data: MemoryData;
  readonly discarded?: string;
}

/* ── 读档与清洗 ────────────────────────────────────────────────── */

export function emptyMemoryData(): MemoryData {
  return {
    version: MEMORY_STATE_VERSION,
    modelId: MEMORY_EMBEDDING.modelId,
    dim: MEMORY_EMBEDDING.dim,
    nextId: 1,
    records: [],
    tombstones: [],
    people: {},
    edges: {},
    snapshots: [],
    review: [],
    nextReviewId: 1,
  };
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** 短字段：单行化后非空；换行与控制字符不会原样回到档案。 */
const shortOf = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = singleLine(value);
  return text === '' ? undefined : text;
};

function vectorOf(value: unknown, dim: number): number[] | undefined {
  if (!Array.isArray(value) || value.length !== dim) return undefined;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined;
    out.push(item);
  }
  return out;
}

/**
 * 字符串数组清洗：单行、去空、去重、截断；元素超长丢弃而不是原样带回。
 * mentions、证据 id、图片标签都走这一份，写路径与读档不各写一套。
 */
export function stringListOf(value: unknown, maxItems: number, maxItem: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = singleLine(item);
    if (text === '' || text.length > maxItem || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 图片媒体清洗：mime 只留 image/*，标签限项限长；读档与导入共用。 */
function mediaOf(value: unknown): MemoryMedia | undefined {
  if (!isRecord(value)) return undefined;
  const contentHash = shortOf(value['contentHash']);
  if (contentHash === undefined) return undefined;
  const mime = normalizeMime(typeof value['mime'] === 'string' ? value['mime'] : undefined);
  const bytes = finite(value['bytes']);
  return {
    contentHash,
    ...(mime === undefined ? {} : { mime }),
    ...(bytes === undefined ? {} : { bytes: Math.max(0, Math.floor(bytes)) }),
    tags: [
      ...new Set(
        stringListOf(value['tags'], MEMORY_TAG_ITEMS_MAX, MEMORY_TAG_MAX)
          .map((tag) => memoryTagOf(tag))
          .filter((tag): tag is string => tag !== undefined),
      ),
    ],
  };
}

/**
 * 记录的非向量字段清洗：读档与导入共用。
 * - kind 必填：旧档没有就补 text；图片记录没有 media 直接丢弃（不留半条图片记忆）。
 * - hash 与图片内容哈希同步：图片记录一律取 media.contentHash。
 * - 正文压成单行并截断，摘要、mentions 同口径。
 */
export function recordFieldsOf(value: unknown): Omit<MemoryRecord, 'vector'> | undefined {
  if (!isRecord(value)) return undefined;
  const id = shortOf(value['id']);
  const text = clipText(shortOf(value['text']) ?? '', MEMORY_TEXT_MAX);
  if (id === undefined || text === '') return undefined;
  const at = finite(value['at']) ?? 0;
  const personId = shortOf(value['personId']);
  const groupId = shortOf(value['groupId']);
  const kind: MemoryKind = value['kind'] === 'image' ? 'image' : 'text';
  const media = kind === 'image' ? mediaOf(value['media']) : undefined;
  if (kind === 'image' && media === undefined) return undefined;
  const mentions = stringListOf(value['mentions'], MEMORY_MENTIONS_MAX, 80);
  const replyTo = shortOf(value['replyTo']);
  // 作用域轴：坏值当缺失（旧字段仍能映射），不让一条坏轴丢掉整条记忆。
  const parsedScope = parseScopeAxes(value['scope']);
  const scope = parsedScope.ok ? parsedScope.axes : undefined;
  return {
    id,
    kind,
    ...(media === undefined ? {} : { media }),
    text,
    summary: clipText(shortOf(value['summary']) ?? text, MEMORY_SUMMARY_MAX),
    importance: normalizeImportance(finite(value['importance']) ?? 0.3),
    hash: media?.contentHash ?? shortOf(value['hash']) ?? memoryHash(text),
    at,
    sessionKey: shortOf(value['sessionKey']) ?? '',
    ...(personId === undefined ? {} : { personId }),
    ...(groupId === undefined ? {} : { groupId }),
    ...(scope === undefined ? {} : { scope }),
    repeatCount: Math.max(0, Math.floor(finite(value['repeatCount']) ?? 0)),
    lastRepeatAt: finite(value['lastRepeatAt']) ?? at,
    ...(mentions.length === 0 ? {} : { mentions }),
    ...(replyTo === undefined ? {} : { replyTo }),
    ...(value['pinned'] === true ? { pinned: true } : {}),
    ...(finite(value['editedAt']) === undefined ? {} : { editedAt: finite(value['editedAt']) }),
  };
}

function recordOf(value: unknown, dim: number): MemoryRecord | undefined {
  const fields = recordFieldsOf(value);
  if (fields === undefined) return undefined;
  const vector = vectorOf(isRecord(value) ? value['vector'] : undefined, dim);
  if (vector === undefined) return undefined;
  return { ...fields, vector };
}

/** 新记录的输入：只收已清洗的事实，缺省值由工厂统一补。 */
interface NewMemoryInput {
  readonly id: string;
  readonly text: string;
  readonly at: number;
  readonly sessionKey: string;
  readonly kind?: MemoryKind;
  readonly media?: MemoryMedia;
  readonly importance?: number;
  readonly personId?: string;
  readonly groupId?: string;
  readonly scope?: ScopeAxes;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
  readonly repeatCount?: number;
  readonly lastRepeatAt?: number;
  /** 钉住的记录不参与容量淘汰；导入必须原样带过来。 */
  readonly pinned?: boolean;
  /** 最近一次人工编辑时刻；导入必须原样带过来。 */
  readonly editedAt?: number;
}

/**
 * 记录构造的唯一工厂（工具、面板导入共用）：
 * - kind 缺省是 text；图片记录必须有 media.contentHash；
 * - hash 与图片内容哈希同步，summary 与 vector 都从最终正文派生；
 * - mentions 去重、排序并按 MEMORY_MENTIONS_MAX 截断。
 */
export function newMemoryRecord(input: NewMemoryInput): MemoryRecord {
  const kind = input.kind ?? 'text';
  const text = clipText(singleLine(input.text), MEMORY_TEXT_MAX);
  if (text === '') throw new Error('记忆正文不能为空');
  const media = kind === 'image' ? input.media : undefined;
  if (kind === 'image' && (media === undefined || media.contentHash === '')) {
    throw new Error('图片记忆必须有内容哈希（media.contentHash）');
  }
  const mentions = [...new Set(input.mentions ?? [])]
    .map((item) => singleLine(item))
    .filter((item) => item !== '')
    .sort()
    .slice(0, MEMORY_MENTIONS_MAX);
  return {
    id: input.id,
    kind,
    ...(media === undefined ? {} : { media }),
    text,
    summary: clipText(text, MEMORY_SUMMARY_MAX),
    importance: normalizeImportance(input.importance ?? 0.3),
    hash: media?.contentHash ?? memoryHash(text),
    at: input.at,
    sessionKey: input.sessionKey,
    ...(input.personId === undefined ? {} : { personId: input.personId }),
    ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    repeatCount: Math.max(0, Math.floor(input.repeatCount ?? 0)),
    lastRepeatAt: input.lastRepeatAt ?? input.at,
    ...(input.pinned === true ? { pinned: true } : {}),
    ...(input.editedAt === undefined ? {} : { editedAt: input.editedAt }),
    vector: hashEmbed(text),
    ...(mentions.length === 0 ? {} : { mentions }),
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
  };
}

export function tombstoneOf(value: unknown): MemoryTombstone | undefined {
  if (!isRecord(value)) return undefined;
  const id = shortOf(value['id']);
  if (id === undefined) return undefined;
  const sessionKey = shortOf(value['sessionKey']);
  const personId = shortOf(value['personId']);
  const groupId = shortOf(value['groupId']);
  return {
    id,
    at: finite(value['at']) ?? 0,
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(personId === undefined ? {} : { personId }),
    ...(groupId === undefined ? {} : { groupId }),
  };
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

function personVectorOf(value: unknown, dim: number): PersonVector | undefined {
  if (!isRecord(value)) return undefined;
  const personId = shortOf(value['personId']);
  const overall = vectorOf(value['overall'], dim);
  if (personId === undefined || overall === undefined) return undefined;
  const facets: Partial<Record<PersonFacet, PersonFacetVector>> = {};
  const rawFacets = isRecord(value['facets']) ? value['facets'] : {};
  for (const facet of PERSON_FACETS) {
    const item = rawFacets[facet];
    if (!isRecord(item)) continue;
    const vector = vectorOf(item['vector'], dim);
    if (vector === undefined) continue;
    facets[facet] = { vector, count: Math.max(0, Math.floor(finite(item['count']) ?? 0)) };
  }
  return {
    personId,
    overall,
    facets,
    sampleCount: Math.max(0, Math.floor(finite(value['sampleCount']) ?? 0)),
    updatedAt: finite(value['updatedAt']) ?? 0,
    drift: clamp01(finite(value['drift']) ?? 0),
  };
}

function edgeOf(value: unknown): RelationEdge | undefined {
  if (!isRecord(value)) return undefined;
  const a = shortOf(value['a']);
  const b = shortOf(value['b']);
  if (a === undefined || b === undefined || a === b) return undefined;
  const id = edgeIdOf(a, b);
  if (id === undefined) return undefined;
  const weekly: Record<string, number> = {};
  if (isRecord(value['weekly'])) {
    for (const week of Object.keys(value['weekly']).sort()) {
      if (!/^\d{4}-W\d{2}$/.test(week)) continue;
      const count = finite(value['weekly'][week]);
      if (count !== undefined && count > 0) weekly[week] = Math.floor(count);
    }
  }
  const [first, second] = id.split('|') as [string, string];
  const kinds = stringListOf(value['kinds'], 8, 16);
  return {
    id,
    a: first,
    b: second,
    kinds: EDGE_KINDS.filter((kind) => kinds.includes(kind)),
    weight: Math.max(0, finite(value['weight']) ?? 0),
    evidence: stringListOf(value['evidence'], 100, 40),
    firstAt: finite(value['firstAt']) ?? 0,
    lastAt: finite(value['lastAt']) ?? 0,
    weekly,
    drift: finite(value['drift']) ?? 0,
  };
}

function snapshotOf(value: unknown): WeekSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const week = shortOf(value['week']);
  if (week === undefined || !/^\d{4}-W\d{2}$/.test(week)) return undefined;
  const people: WeekSnapshot['people'] = {};
  if (isRecord(value['people'])) {
    for (const person of Object.keys(value['people']).sort()) {
      const item = value['people'][person];
      if (!isRecord(item)) continue;
      people[person] = { count: Math.max(0, Math.floor(finite(item['count']) ?? 0)) };
    }
  }
  const edges: Record<string, number> = {};
  if (isRecord(value['edges'])) {
    for (const id of Object.keys(value['edges']).sort()) {
      const count = finite(value['edges'][id]);
      if (count !== undefined && count > 0) edges[id] = Math.floor(count);
    }
  }
  return { week, at: finite(value['at']) ?? 0, people, edges };
}

export function reviewOf(value: unknown): ReviewCandidate | undefined {
  if (!isRecord(value)) return undefined;
  const id = shortOf(value['id']);
  // 键不截断：写入时是全长，读档剪一刀会让去重认不出同一条，重排已拒绝的候选。
  const key = shortOf(value['key']) ?? '';
  const text = clipText(shortOf(value['text']) ?? '', 160);
  const kind = REVIEW_KINDS.find((item) => item === value['kind']);
  const status = REVIEW_STATUSES.find((item) => item === value['status']);
  if (id === undefined || key === '' || text === '' || kind === undefined || status === undefined) {
    return undefined;
  }
  const personId = shortOf(value['personId']);
  const edgeId = shortOf(value['edgeId']);
  const groupId = shortOf(value['groupId']);
  const sessionKey = shortOf(value['sessionKey']);
  const decidedAt = finite(value['decidedAt']);
  return {
    id,
    kind,
    key,
    text,
    confidence: clamp01(finite(value['confidence']) ?? 0.3),
    status,
    at: finite(value['at']) ?? 0,
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(personId === undefined ? {} : { personId }),
    ...(edgeId === undefined ? {} : { edgeId }),
    ...(groupId === undefined ? {} : { groupId }),
    ...(sessionKey === undefined ? {} : { sessionKey }),
    evidenceIds: stringListOf(value['evidenceIds'], 50, 40),
    context: clipText(shortOf(value['context']) ?? '', 120),
  };
}

/**
 * 读到的档案可能是旧版、坏字段或换过模型：只保留能用的记录，坏记录丢弃而不是炸掉。
 * 维度不一致的记录直接丢：混维度点积没有意义，宁可少记也不给出错误相似度。
 * 整档不可用时返回原因，让工具回执说清旧档为什么被丢弃。
 */
export function readMemoryArchive(value: unknown): MemoryArchive {
  if (value === undefined) return { data: emptyMemoryData() };
  if (!isRecord(value)) return { data: emptyMemoryData(), discarded: '档案不是对象，无法识别' };
  if (value['version'] !== MEMORY_STATE_VERSION) {
    return {
      data: emptyMemoryData(),
      discarded: `档案版本 ${String(value['version'])} 与当前版本 ${MEMORY_STATE_VERSION} 不符`,
    };
  }
  const dim = finite(value['dim']);
  if (dim !== MEMORY_EMBEDDING.dim) {
    return {
      data: emptyMemoryData(),
      discarded: `嵌入维度 ${String(value['dim'])} 与当前 ${MEMORY_EMBEDDING.dim} 不符`,
    };
  }
  const modelId = shortOf(value['modelId']);
  if (modelId !== MEMORY_EMBEDDING.modelId) {
    return {
      data: emptyMemoryData(),
      discarded: `嵌入模型 ${String(value['modelId'])} 与当前 ${MEMORY_EMBEDDING.modelId} 不符（算法已升级，旧向量不可混用）`,
    };
  }
  const data = emptyMemoryData();
  data.nextId = Math.max(1, Math.floor(finite(value['nextId']) ?? 1));
  const records = Array.isArray(value['records']) ? value['records'] : [];
  const seen = new Set<string>();
  for (const item of records) {
    const record = recordOf(item, MEMORY_DIM);
    if (record === undefined || seen.has(record.id)) continue;
    seen.add(record.id);
    data.records.push(record);
    const numeric = Number.parseInt(record.id.replace(/^m/, ''), 10);
    if (Number.isSafeInteger(numeric) && numeric >= data.nextId) data.nextId = numeric + 1;
  }
  const tombstones = Array.isArray(value['tombstones']) ? value['tombstones'] : [];
  for (const item of tombstones) {
    const tombstone = tombstoneOf(item);
    if (tombstone !== undefined) data.tombstones.push(tombstone);
  }
  // 派生索引与审核队列是 memory-2 的可选字段：旧档没有就取空，坏项逐条丢弃。
  if (isRecord(value['people'])) {
    for (const person of Object.keys(value['people']).sort().slice(0, 5000)) {
      const vector = personVectorOf(value['people'][person], MEMORY_DIM);
      if (vector !== undefined && vector.personId === person) data.people[person] = vector;
    }
  }
  if (isRecord(value['edges'])) {
    for (const id of Object.keys(value['edges']).sort().slice(0, 20_000)) {
      const edge = edgeOf(value['edges'][id]);
      if (edge !== undefined && edge.id === id) data.edges[id] = edge;
    }
  }
  const snapshots = Array.isArray(value['snapshots']) ? value['snapshots'] : [];
  for (const item of snapshots) {
    const snapshot = snapshotOf(item);
    if (snapshot !== undefined) data.snapshots.push(snapshot);
  }
  data.snapshots = data.snapshots
    .sort((a, b) => (a.week < b.week ? -1 : a.week > b.week ? 1 : 0))
    .slice(-12);
  const review = Array.isArray(value['review']) ? value['review'] : [];
  for (const item of review) {
    const candidate = reviewOf(item);
    if (candidate !== undefined) data.review.push(candidate);
  }
  data.review = data.review.slice(-1000);
  data.nextReviewId = Math.max(1, Math.floor(finite(value['nextReviewId']) ?? 1));
  for (const candidate of data.review) {
    const numeric = Number.parseInt(candidate.id.replace(/^r/, ''), 10);
    if (Number.isSafeInteger(numeric) && numeric >= data.nextReviewId) data.nextReviewId = numeric + 1;
  }
  const derivedAt = finite(value['derivedAt']);
  if (derivedAt !== undefined) data.derivedAt = derivedAt;
  return { data };
}

/**
 * 读本模块索引；入口没有状态或档案不可读时按空档
 * （注入路径绝不因坏档打断当轮，工具路径用 requireMemory 拿原因）。
 */
export function loadMemory(state: Pick<ImplementationState, 'read'> | undefined): MemoryData {
  if (state === undefined) return emptyMemoryData();
  try {
    return readMemoryArchive(state.read(MEMORY_STATE_NAME)).data;
  } catch {
    return emptyMemoryData();
  }
}

/** 严格读取：工具路径用，坏档要报出来而不是当成空档（那会静默丢数据）。 */
export function requireMemory(state: ImplementationState | undefined): MemoryArchive {
  if (state === undefined) throw new Error(NO_MODULE_STATE_MESSAGE);
  return readMemoryArchive(state.read(MEMORY_STATE_NAME));
}

/** 写档案：整档原子替换；入口没有状态存储时抛错，不静默丢。 */
export function saveMemory(ctx: ImplementationContext, data: MemoryData): void {
  saveState(ctx, MEMORY_STATE_NAME, data);
}

/* ── 墓碑、淘汰、保留期与压缩 ─────────────────────────────────── */

/** 记一条墓碑：只留标识、时间与作用域字段，不留正文。 */
function tombstone(data: MemoryData, record: MemoryRecord, now: number): void {
  data.tombstones.push({
    id: record.id,
    at: now,
    ...(record.sessionKey === '' ? {} : { sessionKey: record.sessionKey }),
    ...(record.personId === undefined ? {} : { personId: record.personId }),
    ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
  });
  if (data.tombstones.length > MEMORY_TOMBSTONE_CAP) {
    data.tombstones = data.tombstones.slice(-MEMORY_TOMBSTONE_CAP);
  }
}

/**
 * 按上限淘汰：返回被淘汰的 id。按衰减分从低到高，分相同按 id 码点，结果确定。
 * 面板固定的记录不参与淘汰：固定项多到超上限时宁可超限，也不静默丢掉用户固定的记忆。
 */
export function evictOver(data: MemoryData, maxRecords: number, now: number): string[] {
  const over = data.records.length - maxRecords;
  if (over <= 0) return [];
  const doomed = data.records
    .filter((record) => record.pinned !== true)
    .map((record) => ({ id: record.id, score: decayScoreOf(record, now) }))
    .sort((a, b) => a.score - b.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, over)
    .map((item) => item.id);
  const doomedSet = new Set(doomed);
  const byId = new Map(data.records.map((record) => [record.id, record] as const));
  data.records = data.records.filter((record) => !doomedSet.has(record.id));
  for (const id of doomed) {
    const record = byId.get(id);
    if (record !== undefined) tombstone(data, record, now);
  }
  return doomed;
}

/** 衰减分：重要度 × 半衰期；淘汰排序用（检索里的新鲜度在 retrieve.ts）。 */
function decayScoreOf(
  record: Pick<MemoryRecord, 'importance' | 'at' | 'lastRepeatAt'>,
  now: number,
  halfLifeDays = MEMORY_HALF_LIFE_DAYS,
): number {
  const reference = Math.max(record.at, record.lastRepeatAt);
  const ageDays = Math.max(0, now - reference) / DAY_MS;
  return record.importance * Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
}

/** 写入结果：是否真的留下了（可能刚写入就被上限淘汰）。 */
interface RememberOutcome {
  readonly record: MemoryRecord;
  readonly evicted: string[];
  readonly kept: boolean;
}

/** 插入一条并执行上限淘汰；调用方必须检查 kept 再决定回执文案。 */
export function rememberRecord(
  data: MemoryData,
  record: MemoryRecord,
  maxRecords: number,
  now: number,
): RememberOutcome {
  data.records.push(record);
  const evicted = evictOver(data, maxRecords, now);
  return { record, evicted, kept: data.records.some((item) => item.id === record.id) };
}

/** 墓碑删除：先摘掉正文，再记墓碑。返回是否真的删了一条。 */
export function deleteMemory(data: MemoryData, id: string, now: number): boolean {
  const index = data.records.findIndex((record) => record.id === id);
  if (index < 0) return false;
  const [record] = data.records.splice(index, 1);
  tombstone(data, record!, now);
  // 隐私：指向这条记录的审核候选一并丢弃，面板里不能再看到它的正文或依据。
  // evidenceIds 只留最新几条：派生自同一个人/同一条边的候选也要跟着走，否则旧正文还在队列里。
  const person = record!.personId;
  data.review = data.review.filter((candidate) => {
    if (candidate.evidenceIds.includes(id)) return false;
    if (person === undefined) return true;
    if (candidate.personId === person) return false;
    return candidate.edgeId === undefined || !edgeTouches(candidate.edgeId, person);
  });
  return true;
}

/**
 * 按人删除（跨会话、跨群）：只留墓碑，正文立即消失。
 * 同一人的关系向量、涉及他的关系边、审核候选与周快照里的人物条目一起删；
 * 其余记录里指向他的 @ 与回复引用也摘掉：派生索引重建时不能从别人的记录里把他复活。
 */
export function deletePerson(data: MemoryData, personId: string, now: number): number {
  const doomed = data.records.filter((record) => record.personId === personId).map((record) => record.id);
  for (const id of doomed) deleteMemory(data, id, now);
  delete data.people[personId];
  for (const [id] of Object.entries(data.edges)) {
    if (edgeTouches(id, personId)) delete data.edges[id];
  }
  data.review = data.review.filter(
    (candidate) =>
      candidate.personId !== personId &&
      !(candidate.edgeId !== undefined && edgeTouches(candidate.edgeId, personId)),
  );
  for (const snapshot of data.snapshots) {
    delete snapshot.people[personId];
    for (const id of Object.keys(snapshot.edges)) {
      if (edgeTouches(id, personId)) delete snapshot.edges[id];
    }
  }
  for (const record of data.records) {
    if (record.mentions !== undefined) {
      const mentions = record.mentions.filter((mention) => mention !== personId);
      if (mentions.length === 0) delete record.mentions;
      else record.mentions = mentions;
    }
    if (record.replyTo === personId) delete record.replyTo;
  }
  return doomed.length;
}

/** 按群删除群级记录。 */
export function deleteGroup(data: MemoryData, groupId: string, now: number): number {
  const doomed = data.records.filter((record) => record.groupId === groupId).map((record) => record.id);
  for (const id of doomed) deleteMemory(data, id, now);
  return doomed.length;
}

/**
 * 一条记忆的有效时刻：写入与最后一次重复记的较晚者。
 * 保留期与新鲜度同口径：刚被强化的记忆不因原写入时间变旧而被清掉。
 */
export function recordTime(record: Pick<MemoryRecord, 'at' | 'lastRepeatAt'>): number {
  return Math.max(record.at, record.lastRepeatAt);
}

/** 保留期清理的分项结果：面板与回执要如实说明清了哪些段，不只报记录数。 */
interface RetentionReport {
  readonly records: number;
  readonly review: number;
  readonly people: number;
  readonly edges: number;
  readonly snapshots: number;
}

/**
 * 保留期清理：记录、审核候选、人物向量、关系边与周快照都按同一截止时间清理，
 * 不是只清 records 而让派生的旧数据永久留盘。返回分项清理条数。
 * 写路径与面板维护入口调用，读路径只过滤。
 */
export function sweepRetention(
  data: MemoryData,
  now: number,
  retentionDays: number = MEMORY_RETENTION_DAYS,
): RetentionReport {
  const cutoff = now - retentionDays * DAY_MS;
  const doomed = data.records.filter((record) => recordTime(record) < cutoff).map((record) => record.id);
  for (const id of doomed) deleteMemory(data, id, now);

  const reviewBefore = data.review.length;
  // 审核候选按最后活动时刻算：批准/拒绝的时间比生成晚，不能因生成久远就丢掉用户的决定。
  data.review = data.review.filter(
    (candidate) => Math.max(candidate.at, candidate.decidedAt ?? 0) >= cutoff,
  );

  const stalePeople = Object.keys(data.people).filter(
    (personId) => data.people[personId]!.updatedAt < cutoff,
  );
  for (const personId of stalePeople) delete data.people[personId];

  const staleEdges = Object.keys(data.edges).filter((id) => data.edges[id]!.lastAt < cutoff);
  for (const id of staleEdges) delete data.edges[id];

  const snapshotsBefore = data.snapshots.length;
  data.snapshots = data.snapshots.filter((snapshot) => snapshot.at >= cutoff);

  return {
    records: doomed.length,
    review: reviewBefore - data.review.length,
    people: stalePeople.length,
    edges: staleEdges.length,
    snapshots: snapshotsBefore - data.snapshots.length,
  };
}

/** 压缩：清空墓碑（正文早已不在）。返回清掉的墓碑数。 */
export function compactMemory(data: MemoryData): number {
  const dropped = data.tombstones.length;
  data.tombstones = [];
  return dropped;
}
