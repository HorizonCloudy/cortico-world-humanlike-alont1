/**
 * 记忆档案：类型、读档清洗、原子保存、墓碑删除、上限淘汰、保留期与压缩。
 *
 * 档案是本模块唯一的状态文件（index.json）。读档只保留能用的记录，坏字段丢弃；
 * 版本、维度或嵌入模型不符时整档丢弃，并把原因交给工具回执（不静默清空）。
 * 写入由 shared.saveState 整体替换，读路径从不写档案。
 */
import type { ImplementationContext } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { isRecord } from '../../util.ts';
import { saveState } from '../shared.ts';
import {
  MEMORY_DIM,
  MEMORY_MODEL_ID,
  clipText,
  memoryHash,
  normalizeImportance,
} from './embedding.ts';

/* ── 常量 ──────────────────────────────────────────────────────── */

export const MEMORY_STATE_NAME = 'index';
/** 档案版本：墓碑带作用域字段（#16 审查）后升到 2；旧档整档丢弃并说明原因。 */
export const MEMORY_STATE_VERSION = 2;
/** 单条正文上限（脱敏后）。 */
export const MEMORY_TEXT_MAX = 400;
/** 摘要上限：注入与列表都按它裁。 */
export const MEMORY_SUMMARY_MAX = 80;
/** 索引条数上限：超过按衰减分淘汰。 */
export const MEMORY_MAX_RECORDS = 20_000;
/** 保留期：超期记录在写入、统计/维护时清理，读路径只过滤。 */
export const MEMORY_RETENTION_DAYS = 180;
/** 新鲜度半衰期：淘汰与检索排序共用，两处不各写一个 30。 */
export const MEMORY_HALF_LIFE_DAYS = 30;
/** 墓碑上限：只留标识与时间；超过先丢最老的墓碑。 */
const TOMBSTONE_CAP = 5000;

export const DAY_MS = 86_400_000;

/* ── 类型 ──────────────────────────────────────────────────────── */

/** 一条记忆；vector 与正文同存，便于整档原子替换与导出时按需省略。 */
export interface MemoryRecord {
  id: string;
  text: string;
  summary: string;
  /** 0~1，纯启发式，不调模型。 */
  importance: number;
  /** 正文的 FNV-1a 十六进制；去重与导出对账用。 */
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
  /** 同一内容被重复记过的次数（不是被检索次数：检索是只读的）。 */
  repeatCount: number;
  /** 最后一次重复记的时刻；新鲜度按它和 at 的较晚者算。 */
  lastRepeatAt: number;
  vector: number[];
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

export interface MemoryData {
  version: typeof MEMORY_STATE_VERSION;
  modelId: string;
  dim: number;
  nextId: number;
  records: MemoryRecord[];
  tombstones: MemoryTombstone[];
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
    modelId: MEMORY_MODEL_ID,
    dim: MEMORY_DIM,
    nextId: 1,
    records: [],
    tombstones: [],
  };
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

function vectorOf(value: unknown, dim: number): number[] | undefined {
  if (!Array.isArray(value) || value.length !== dim) return undefined;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined;
    out.push(item);
  }
  return out;
}

function recordOf(value: unknown, dim: number): MemoryRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = nonEmpty(value['id']);
  const text = nonEmpty(value['text']);
  const vector = vectorOf(value['vector'], dim);
  if (id === undefined || text === undefined || vector === undefined) return undefined;
  const at = finite(value['at']) ?? 0;
  const personId = nonEmpty(value['personId']);
  const groupId = nonEmpty(value['groupId']);
  return {
    id,
    text,
    summary: nonEmpty(value['summary']) ?? clipText(text, MEMORY_SUMMARY_MAX),
    importance: normalizeImportance(finite(value['importance']) ?? 0.3),
    hash: nonEmpty(value['hash']) ?? memoryHash(text),
    at,
    sessionKey: nonEmpty(value['sessionKey']) ?? '',
    ...(personId === undefined ? {} : { personId }),
    ...(groupId === undefined ? {} : { groupId }),
    repeatCount: Math.max(0, Math.floor(finite(value['repeatCount']) ?? 0)),
    lastRepeatAt: finite(value['lastRepeatAt']) ?? at,
    vector,
  };
}

function tombstoneOf(value: unknown): MemoryTombstone | undefined {
  if (!isRecord(value)) return undefined;
  const id = nonEmpty(value['id']);
  if (id === undefined) return undefined;
  const sessionKey = nonEmpty(value['sessionKey']);
  const personId = nonEmpty(value['personId']);
  const groupId = nonEmpty(value['groupId']);
  return {
    id,
    at: finite(value['at']) ?? 0,
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(personId === undefined ? {} : { personId }),
    ...(groupId === undefined ? {} : { groupId }),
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
  if (dim !== MEMORY_DIM) {
    return {
      data: emptyMemoryData(),
      discarded: `嵌入维度 ${String(value['dim'])} 与当前 ${MEMORY_DIM} 不符`,
    };
  }
  const modelId = nonEmpty(value['modelId']);
  if (modelId !== MEMORY_MODEL_ID) {
    return {
      data: emptyMemoryData(),
      discarded: `嵌入模型 ${String(value['modelId'])} 与当前 ${MEMORY_MODEL_ID} 不符（算法已升级，旧向量不可混用）`,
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
  if (state === undefined) throw new Error('当前入口没有模块状态存储');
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
  if (data.tombstones.length > TOMBSTONE_CAP) {
    data.tombstones = data.tombstones.slice(-TOMBSTONE_CAP);
  }
}

/**
 * 按上限淘汰：返回被淘汰的 id。按衰减分从低到高，分相同按 id 码点，结果确定。
 * 没有「固定项」：所有记录一视同仁。
 */
export function evictOver(data: MemoryData, maxRecords: number, now: number): string[] {
  const over = data.records.length - maxRecords;
  if (over <= 0) return [];
  const doomed = data.records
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
export interface RememberOutcome {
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
  return true;
}

/** 按人删除（跨会话、跨群）：只留墓碑，正文立即消失。 */
export function deletePerson(data: MemoryData, personId: string, now: number): number {
  const doomed = data.records.filter((record) => record.personId === personId).map((record) => record.id);
  for (const id of doomed) deleteMemory(data, id, now);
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

/** 保留期清理：返回清理条数。写路径与维护入口调用，读路径只过滤。 */
export function sweepRetention(
  data: MemoryData,
  now: number,
  retentionDays: number = MEMORY_RETENTION_DAYS,
): number {
  const cutoff = now - retentionDays * DAY_MS;
  const doomed = data.records.filter((record) => recordTime(record) < cutoff).map((record) => record.id);
  for (const id of doomed) deleteMemory(data, id, now);
  return doomed.length;
}

/** 压缩：清空墓碑（正文早已不在）。返回清掉的墓碑数。 */
export function compactMemory(data: MemoryData): number {
  const dropped = data.tombstones.length;
  data.tombstones = [];
  return dropped;
}
