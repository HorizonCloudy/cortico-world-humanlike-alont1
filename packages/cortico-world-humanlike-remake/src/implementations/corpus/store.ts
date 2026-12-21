/**
 * humanlike-corpus 的状态档：清洗、容量、保留期、按导入者删除与导出。
 *
 * 整档只有一份 JSON（index 状态名）：来源元信息、段落原文与墓碑。
 * 原文只在本机数据目录里；删除时先删正文，只留墓碑（来源标识、时间、段数）。
 * 容量满时拒绝新导入，绝不静默丢最旧；保留期由写路径与面板维护触发清理，
 * 读路径只过滤、不写。
 *
 * 旧档版本不符时整档原样保留并拒绝写入：不拿空档覆盖它。用户备份/处理旧档
 * （或升级壳）之前，导入与删除都会明确失败。这一条只在写路径生效，读路径仍按空档工作。
 */
import { bm25 } from '../bm25.ts';
import type { ImplementationContext } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { NO_MODULE_STATE_MESSAGE, arrayField, numberField, recordOf, saveState, stringField } from '../shared.ts';
import {
  decideEntry,
  entryScopeOf,
  legacyEntryScopeOf,
  parsedScopeAxes,
  type ModuleScope,
} from '../scope-bridge.ts';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';
import { normalizeCorpusText, splitParagraphs } from './text.ts';
import {
  CORPUS_STATE_NAME,
  CORPUS_STATE_VERSION,
  MAX_DOCS,
  MAX_IMPORT_BYTES,
  MAX_SOURCES,
  MAX_TOTAL_CHARS,
  PARAGRAPH_TITLE_MAX,
  SOURCE_KINDS,
  SOURCE_LABEL_MAX,
  SOURCE_ORIGIN_MAX,
  TOMBSTONE_CAP,
  cutoffOf,
  emptyCorpusData,
  paragraphIdOf,
  sequenceOf,
  sourceIdOf,
  type CorpusData,
  type CorpusImportInput,
  type CorpusOwner,
  type CorpusParagraph,
  type CorpusSource,
  type CorpusTombstone,
  type RetentionWindow,
} from './types.ts';

/** 状态档不可用（版本不符、入口没有状态存储）：工具转成失败回执，不静默继续。 */
export class CorpusStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorpusStateError';
  }
}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : value.slice(0, max);

/* ── 读档 ────────────────────────────────────────────────────── */

export interface CorpusArchive {
  readonly data: CorpusData;
  /** 旧档被丢弃的原因（版本不符等）；读路径据此在回执里说明，不静默。 */
  readonly discarded?: string;
}

function ownerOf(value: unknown): CorpusOwner | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const conversation = stringField(record, 'conversation');
  if (conversation === undefined || conversation === '') return undefined;
  const person = stringField(record, 'person');
  return person === undefined || person === ''
    ? { conversation }
    : { conversation, person };
}

function sourceOf(value: unknown): CorpusSource | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const id = stringField(record, 'id');
  const kind = SOURCE_KINDS.find((item) => item === record['kind']);
  if (id === undefined || kind === undefined) return undefined;
  const owner = ownerOf(record['owner']);
  return {
    id,
    kind,
    label: clip(stringField(record, 'label') ?? '', SOURCE_LABEL_MAX),
    origin: clip(stringField(record, 'origin') ?? '', SOURCE_ORIGIN_MAX),
    format: stringField(record, 'format') ?? 'text',
    importedAt: numberField(record, 'importedAt') ?? 0,
    bytes: numberField(record, 'bytes') ?? 0,
    chars: numberField(record, 'chars') ?? 0,
    // 兼容 1 版字段名 docs；2 版写 paragraphs。
    paragraphs: numberField(record, 'paragraphs') ?? numberField(record, 'docs') ?? 0,
    ...(owner === undefined ? {} : { owner }),
    ...(parsedScopeAxes(record['scope']) === undefined
      ? {}
      : { scope: parsedScopeAxes(record['scope']) }),
  };
}

function paragraphOf(value: unknown): CorpusParagraph | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const id = stringField(record, 'id');
  const sourceId = stringField(record, 'sourceId');
  const text = stringField(record, 'text');
  if (id === undefined || sourceId === undefined || text === undefined) return undefined;
  return {
    id,
    sourceId,
    title: clip(stringField(record, 'title') ?? '', PARAGRAPH_TITLE_MAX),
    text,
    at: numberField(record, 'at') ?? 0,
    chars: numberField(record, 'chars') ?? text.length,
  };
}

function tombstoneOf(value: unknown): CorpusTombstone | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const at = numberField(record, 'at') ?? 0;
  const paragraphs = numberField(record, 'paragraphs') ?? numberField(record, 'docs') ?? 0;
  const kind = stringField(record, 'kind');
  const sourceId = stringField(record, 'sourceId');
  if (kind === 'all' || sourceId === '*') return { kind: 'all', at, paragraphs };
  if (sourceId === undefined) return undefined;
  return { kind: 'source', at, sourceId, paragraphs };
}

/**
 * 档案清洗：版本不符整档当空（并说明原因）；单个条目形状不对就跳过，
 * 不让一条坏记录把整库读成空。来源与段落按来源 id 对账，孤儿段落直接丢弃。
 */
export function readCorpusArchive(value: unknown): CorpusArchive {
  if (value === undefined) return { data: emptyCorpusData() };
  const record = recordOf(value);
  if (record === undefined) return { data: emptyCorpusData(), discarded: '档案不是对象' };
  const version = numberField(record, 'version');
  if (version !== CORPUS_STATE_VERSION) {
    return {
      data: emptyCorpusData(),
      discarded: `档案版本 ${String(version ?? '缺失')} 不是 ${CORPUS_STATE_VERSION}`,
    };
  }
  const sources = arrayField(record, 'sources').flatMap((item) => sourceOf(item) ?? []);
  const live = new Set(sources.map((source) => source.id));
  const paragraphs = arrayField(record, 'paragraphs')
    .flatMap((item) => paragraphOf(item) ?? [])
    .filter((paragraph) => live.has(paragraph.sourceId));
  const nextSource = Math.max(
    1,
    numberField(record, 'nextSource') ?? 1,
    ...sources.map((source) => (sequenceOf(source.id, 's') ?? 0) + 1),
  );
  const nextParagraph = Math.max(
    1,
    numberField(record, 'nextParagraph') ?? 1,
    ...paragraphs.map((paragraph) => (sequenceOf(paragraph.id, 'd') ?? 0) + 1),
  );
  return {
    data: {
      version: CORPUS_STATE_VERSION,
      nextSource,
      nextParagraph,
      sources,
      paragraphs,
      tombstones: arrayField(record, 'tombstones').flatMap((item) => tombstoneOf(item) ?? []),
    },
  };
}

/** 读路径（当轮附注）：坏档绝不能打断当轮，读不到就当空。 */
export function loadCorpus(state: Pick<ImplementationState, 'read'> | undefined): CorpusData {
  if (state === undefined) return emptyCorpusData();
  try {
    return readCorpusArchive(state.read(CORPUS_STATE_NAME)).data;
  } catch {
    return emptyCorpusData();
  }
}

/** 工具路径：入口没有状态存储要拒绝，而不是静默丢掉。 */
export function requireCorpus(state: ImplementationState | undefined): CorpusArchive {
  if (state === undefined) throw new CorpusStateError(NO_MODULE_STATE_MESSAGE);
  return readCorpusArchive(state.read(CORPUS_STATE_NAME));
}

export function saveCorpus(ctx: ImplementationContext, data: CorpusData): void {
  saveState(ctx, CORPUS_STATE_NAME, data);
}

/* ── 派生视图 ────────────────────────────────────────────────── */

export function totalCharsOf(data: CorpusData): number {
  return data.paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
}

export function sourceById(data: CorpusData, sourceId: string): CorpusSource | undefined {
  return data.sources.find((source) => source.id === sourceId);
}

export function paragraphsOf(data: CorpusData, sourceId?: string): readonly CorpusParagraph[] {
  return sourceId === undefined
    ? data.paragraphs
    : data.paragraphs.filter((paragraph) => paragraph.sourceId === sourceId);
}

/* ── 五词作用域 ──────────────────────────────────────────────── */

/**
 * 来源自己的范围（存储与导出的正本）：新档 `scope` 优先，
 * 旧档按 owner 的谈话键 + 人映射；认不出的谈话键只留 session，不猜群或人。
 */
export function sourceDataScopeOf(source: CorpusSource, pack: string): ScopeDescriptor {
  return entryScopeOf(pack, source, {
    ...(source.owner === undefined
      ? {}
      : {
          channel: source.owner.conversation,
          ...(source.owner.person === undefined ? {} : { personId: source.owner.person }),
        }),
  });
}

/**
 * 读取时的范围：默认按导入者隔离。
 * - 不带 subject 的包级/群级语料，只有显式 shared 开关才按全包/全群共享；
 * - 私聊位置隐含主体，shared 也绝不放宽到别人；
 * - 导出与删除永远用 shared=false（开关只作用于读，不放宽导出与删除）。
 */
export function sourceReadScopeOf(source: CorpusSource, pack: string, shared = false): ScopeDescriptor {
  const base = sourceDataScopeOf(source, pack);
  const owner = source.owner;
  if (shared) {
    // 共享只放宽包级/群级：去掉主体；私聊位置保留（它隐含主体，绝不跨人）。
    if (base.location?.kind === 'private') return base;
    const { subject: _subject, ...rest } = base;
    return rest;
  }
  if (owner?.person === undefined) return base;
  if (base.location?.kind === 'private') return base;
  return { ...base, subject: owner.person };
}

/** 读视图：只留当前作用域可读的来源与它们的段落；shared 关时按导入者隔离。 */
export function corpusInScope(data: CorpusData, scope: ModuleScope, shared: boolean): CorpusData {
  const sources = data.sources.filter((source) => {
    // 多发言人群批次定不下导入者：这种群级来源不认归属，shared 关时谁也不给读。
    if (
      !shared &&
      source.owner !== undefined &&
      source.owner.person === undefined &&
      sourceDataScopeOf(source, scope.pack).location?.kind !== 'private'
    ) {
      return false;
    }
    return decideEntry(scope, sourceReadScopeOf(source, scope.pack, shared), 'read').allowed;
  });
  const ids = new Set(sources.map((source) => source.id));
  return {
    ...data,
    sources,
    paragraphs: data.paragraphs.filter((paragraph) => ids.has(paragraph.sourceId)),
  };
}

/**
 * 旧档就地加标签：只给没有 scope 的来源补上它自己的范围，不改写 owner、
 * 不删任何段落；调用方负责在写之前备份原档。返回补了几条。
 */
export function tagLegacyScopes(data: CorpusData, pack: string): number {
  let tagged = 0;
  data.sources = data.sources.map((source) => {
    if (source.scope !== undefined) return source;
    tagged += 1;
    const base = sourceDataScopeOf(source, pack);
    // 只存位置/会话：主体由读取时的导入者隔离补上（共享开关也只放宽这一层）。
    const { pack: _root, subject: _subject, ...scope } = base;
    return { ...source, scope };
  });
  return tagged;
}

export interface PruneReport {
  readonly sources: number;
  readonly paragraphs: number;
  readonly tombstones: number;
}

export const prunedAnything = (report: PruneReport): boolean =>
  report.sources + report.paragraphs + report.tombstones > 0;

/**
 * 保留期过滤的纯函数：来源、段落、孤儿段落与墓碑都按同一截止时间清。
 * 返回值是新档案，不改入参；读路径与清理路径共用这一份规则。
 */
export function pruneTo(
  data: CorpusData,
  window: RetentionWindow,
): { readonly data: CorpusData; readonly removed: PruneReport } {
  const cutoff = cutoffOf(window);
  const sources = data.sources.filter((source) => source.importedAt >= cutoff);
  const live = new Set(sources.map((source) => source.id));
  const paragraphs = data.paragraphs.filter(
    (paragraph) => live.has(paragraph.sourceId) && paragraph.at >= cutoff,
  );
  const tombstones = data.tombstones.filter((item) => item.at >= cutoff);
  return {
    data: { ...data, sources, paragraphs, tombstones },
    removed: {
      sources: data.sources.length - sources.length,
      paragraphs: data.paragraphs.length - paragraphs.length,
      tombstones: data.tombstones.length - tombstones.length,
    },
  };
}

/** 读路径的可见视图：只过滤超期内容，不写档案。 */
export function visibleCorpus(data: CorpusData, window: RetentionWindow): CorpusData {
  return pruneTo(data, window).data;
}

/** 附注窗口：保留期过滤后只取最新的若干段（附注每轮都跑，不能随语料库无限变慢）。 */
export function scanWindowOf(data: CorpusData, window: RetentionWindow, maxParagraphs: number): CorpusData {
  const visible = visibleCorpus(data, window);
  return { ...visible, paragraphs: visible.paragraphs.slice(-maxParagraphs) };
}

/* ── 导入与容量 ──────────────────────────────────────────────── */

export type ImportOutcome =
  | { readonly ok: true; readonly source: CorpusSource; readonly paragraphs: number }
  | { readonly ok: false; readonly text: string };

/**
 * 写入一个来源：先核单次上限、再切段、再核容量，最后一次性入档。
 * 容量满时拒绝并说清现有的量，不淘汰旧语料。
 * 调用方负责先做保留期清理：过期语料不该挡住新导入。
 */
export function importText(data: CorpusData, input: CorpusImportInput): ImportOutcome {
  if (input.bytes > MAX_IMPORT_BYTES || input.text.length > MAX_IMPORT_BYTES) {
    return {
      ok: false,
      text: `单次导入 ${input.bytes} 字节 / ${input.text.length} 字，超过上限 ${MAX_IMPORT_BYTES}：不导入。`,
    };
  }
  const text = normalizeCorpusText(input.text);
  const pieces = splitParagraphs(text);
  if (pieces.length === 0) return { ok: false, text: '没有可导入的文本：只导入有内容的文本文件。' };
  const chars = pieces.reduce((sum, item) => sum + item.length, 0);
  if (data.sources.length >= MAX_SOURCES) {
    return { ok: false, text: `语料来源已满（${data.sources.length}/${MAX_SOURCES}）：不导入新的，也不淘汰旧的。先 corpus_forget 删掉不用的来源。` };
  }
  if (data.paragraphs.length + pieces.length > MAX_DOCS) {
    return { ok: false, text: `语料段落将超过上限（${data.paragraphs.length}+${pieces.length}/${MAX_DOCS}）：不导入新的，也不淘汰旧的。先 corpus_forget 删掉不用的来源。` };
  }
  if (totalCharsOf(data) + chars > MAX_TOTAL_CHARS) {
    return { ok: false, text: `语料总量将超过上限（${totalCharsOf(data)}+${chars}/${MAX_TOTAL_CHARS} 字）：不导入新的，也不淘汰旧的。先 corpus_forget 删掉不用的来源。` };
  }
  const sourceId = sourceIdOf(data.nextSource);
  data.nextSource += 1;
  const paragraphs: CorpusParagraph[] = pieces.map((piece, index) => {
    const id = paragraphIdOf(data.nextParagraph);
    data.nextParagraph += 1;
    return {
      id,
      sourceId,
      title: clip(`${input.label} #${index + 1}`, PARAGRAPH_TITLE_MAX),
      text: piece,
      at: input.at,
      chars: piece.length,
    };
  });
  const source: CorpusSource = {
    id: sourceId,
    kind: input.kind,
    label: clip(input.label, SOURCE_LABEL_MAX),
    origin: clip(input.origin, SOURCE_ORIGIN_MAX),
    format: input.format,
    importedAt: input.at,
    bytes: input.bytes,
    chars,
    paragraphs: paragraphs.length,
    owner: input.owner,
    // 新来源直接写五词轴：导入者的谈话位置 + 人；读路径不再需要猜。
    ...(() => {
      const { pack, ...axes } = legacyEntryScopeOf('validation', {
        channel: input.owner.conversation,
        ...(input.owner.person === undefined ? {} : { personId: input.owner.person }),
      });
      return Object.keys(axes).length === 0 ? {} : { scope: axes };
    })(),
  };
  data.sources.push(source);
  data.paragraphs.push(...paragraphs);
  return { ok: true, source, paragraphs: paragraphs.length };
}

/* ── 保留期与删除 ────────────────────────────────────────────── */

/** 保留期清理（原地）：返回分项条数。 */
export function sweepRetention(data: CorpusData, window: RetentionWindow): PruneReport {
  const { data: pruned, removed } = pruneTo(data, window);
  data.sources = pruned.sources;
  data.paragraphs = pruned.paragraphs;
  data.tombstones = pruned.tombstones;
  return removed;
}

function pushTombstone(data: CorpusData, tombstone: CorpusTombstone): void {
  data.tombstones.push(tombstone);
  if (data.tombstones.length > TOMBSTONE_CAP) {
    data.tombstones = data.tombstones.slice(-TOMBSTONE_CAP);
  }
}

/**
 * 这条来源是不是当前调用者导入的：
 * 谈话键必须一致，而且两边都要能确定发言人、并且是同一人。
 * 定不下发言人的来源不认归属（宁可谁也删不了，也不让同群别人删）。
 * 旧档没有 owner 的来源对工具不可见（面板仍能维护）。
 */
export function ownsSource(source: CorpusSource, owner: CorpusOwner): boolean {
  if (source.owner === undefined) return false;
  if (source.owner.conversation !== owner.conversation) return false;
  if (source.owner.person === undefined || owner.person === undefined) return false;
  return source.owner.person === owner.person;
}

export type DeleteSourceOutcome =
  | { readonly kind: 'missing' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'deleted'; readonly paragraphs: number };

/** 按来源删除：正文与来源一起消失，只留墓碑。不是自己导入的来源拒绝。 */
export function deleteSource(
  data: CorpusData,
  sourceId: string,
  now: number,
  owner: CorpusOwner,
): DeleteSourceOutcome {
  const index = data.sources.findIndex((source) => source.id === sourceId);
  if (index < 0) return { kind: 'missing' };
  const source = data.sources[index]!;
  if (!ownsSource(source, owner)) return { kind: 'denied' };
  data.sources.splice(index, 1);
  const before = data.paragraphs.length;
  data.paragraphs = data.paragraphs.filter((paragraph) => paragraph.sourceId !== sourceId);
  const paragraphs = before - data.paragraphs.length;
  pushTombstone(data, { kind: 'source', at: now, sourceId, paragraphs });
  return { kind: 'deleted', paragraphs };
}

export interface DeleteAllReport {
  readonly sources: number;
  readonly paragraphs: number;
  /** 是否连全库一起清掉（只写一条 all 墓碑）。 */
  readonly whole: boolean;
}

/**
 * 清空「自己导入的」语料。只有当全库都是自己导入的才整库清空并写一条 all 墓碑；
 * 否则逐个来源删除，别人导入的部分原样保留。序号不回退。
 */
export function deleteAll(
  data: CorpusData,
  now: number,
  owner: CorpusOwner,
  canDelete: (source: CorpusSource) => boolean = () => true,
): DeleteAllReport {
  // 作用域说了算：不在当前场景可删范围里的来源，就算是自己导入的也不动。
  const owned = data.sources.filter((source) => ownsSource(source, owner) && canDelete(source));
  if (owned.length === 0) return { sources: 0, paragraphs: 0, whole: false };
  if (owned.length === data.sources.length) {
    const paragraphs = data.paragraphs.length;
    data.sources = [];
    data.paragraphs = [];
    pushTombstone(data, { kind: 'all', at: now, paragraphs });
    return { sources: owned.length, paragraphs, whole: true };
  }
  let paragraphs = 0;
  for (const source of owned) {
    const report = deleteSource(data, source.id, now, owner);
    if (report.kind === 'deleted') paragraphs += report.paragraphs;
  }
  return { sources: owned.length, paragraphs, whole: false };
}

/* ── 召回与导出 ──────────────────────────────────────────────── */

export interface RecallHit {
  readonly paragraph: CorpusParagraph;
  readonly score: number;
}

/** BM25 段落召回：分数降序，同分按段落 id 升序（结果确定）。 */
export function recallOf(data: CorpusData, query: string, k: number): RecallHit[] {
  const scores = bm25(
    query,
    data.paragraphs.map((paragraph) => ({ id: paragraph.id, text: paragraph.text })),
  );
  const byId = new Map(data.paragraphs.map((paragraph) => [paragraph.id, paragraph] as const));
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, k)
    .flatMap(([id, score]) => {
      const paragraph = byId.get(id);
      return paragraph === undefined ? [] : [{ paragraph, score }];
    });
}

export interface CorpusExportBundle {
  readonly version: 1;
  readonly exportedAt: string;
  readonly source?: string;
  readonly sources: readonly CorpusSource[];
  readonly paragraphs: readonly CorpusParagraph[];
}

export type ExportOutcome =
  | { readonly kind: 'ok'; readonly bundle: CorpusExportBundle }
  | { readonly kind: 'missing' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'empty' };

/** 导出（含原文）：只导出自己导入的部分；来源不存在/不是自己的分开报告。 */
export function exportBundleOf(
  data: CorpusData,
  sourceId: string | undefined,
  now: Date,
  owner: CorpusOwner,
): ExportOutcome {
  if (sourceId !== undefined) {
    const source = sourceById(data, sourceId);
    if (source === undefined) return { kind: 'missing' };
    if (!ownsSource(source, owner)) return { kind: 'denied' };
    return {
      kind: 'ok',
      bundle: {
        version: 1,
        exportedAt: now.toISOString(),
        source: sourceId,
        sources: [source],
        paragraphs: paragraphsOf(data, sourceId),
      },
    };
  }
  const sources = data.sources.filter((source) => ownsSource(source, owner));
  if (sources.length === 0) return { kind: 'empty' };
  const live = new Set(sources.map((source) => source.id));
  return {
    kind: 'ok',
    bundle: {
      version: 1,
      exportedAt: now.toISOString(),
      sources,
      paragraphs: data.paragraphs.filter((paragraph) => live.has(paragraph.sourceId)),
    },
  };
}
