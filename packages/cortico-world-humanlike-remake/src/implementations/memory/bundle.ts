/**
 * MemoryBundle：记忆导出/导入的唯一格式。
 *
 * 工具（memory_inspect export）与面板（export/import）共用这一份 build/import，
 * 不再各自手写一套 schema：
 * - `format` 判别 + `version`：不是一个裸 version 数字；
 * - 记录不带向量（导入时按正文重算），派生索引只作对账参考；
 * - 导入恢复 records、review、tombstones，派生索引 (people/edges/snapshots) 从记录重建，
 *   并在回执里如实分开报告「恢复了什么 / 重建了什么」；
 * - 旧版没有 format 的 `version: 2` 只按 records 子集兼容，明确标记 legacy，不假装全量。
 */
import { isRecord } from '../../util.ts';
import { MEMORY_EMBEDDING, compareId } from './embedding.ts';
import { personMetaOf, rebuildDerived } from './relations.ts';
import { REVIEW_MAX } from './review.ts';
import {
  MEMORY_MAX_RECORDS,
  MEMORY_TOMBSTONE_CAP,
  edgeTouches,
  newMemoryRecord,
  recordFieldsOf,
  rememberRecord,
  reviewOf,
  tombstoneOf,
  type MemoryData,
  type MemoryRecord,
  type MemoryTombstone,
  type RelationEdge,
  type ReviewCandidate,
} from './store.ts';

export const MEMORY_BUNDLE_FORMAT = 'humanlike-memory-bundle';
export const MEMORY_BUNDLE_VERSION = 1;

/** 导出里的记录：不带向量（导入时按正文重算，跨档也不会混用旧向量）。 */
export type BundleRecord = Omit<MemoryRecord, 'vector'>;

/** 人物元数据：只有计数、面名与 drift，没有 384 维向量。 */
export type BundlePerson = ReturnType<typeof personMetaOf>;

/**
 * 唯一导出格式。派生索引 (people/edges) 只用于对账与展示：
 * 导入后一律从记录重建，不直接采信。
 */
export interface MemoryBundle {
  readonly format: typeof MEMORY_BUNDLE_FORMAT;
  readonly version: typeof MEMORY_BUNDLE_VERSION;
  readonly exportedAt: string;
  readonly modelId: string;
  readonly dim: number;
  readonly personId?: string;
  readonly records: BundleRecord[];
  readonly derived: {
    readonly people: BundlePerson[];
    readonly edges: RelationEdge[];
  };
  /** 用户的决定（批准/拒绝）与删除标识：导入原样恢复。 */
  readonly review: ReviewCandidate[];
  readonly tombstones: MemoryTombstone[];
}

export interface BundleOptions {
  readonly now: number;
  /** 只导出这个人的记录、边、审核与墓碑。 */
  readonly person?: string;
  /** 已按作用域过滤好的记录；缺省按 person 过滤档案。 */
  readonly records?: readonly MemoryRecord[];
}

/** 构造导出：工具与面板同一条路径。 */
export function buildMemoryBundle(data: MemoryData, options: BundleOptions): MemoryBundle {
  const person = options.person;
  const records = (options.records ?? data.records.filter((record) => person === undefined || record.personId === person))
    .slice()
    .sort((a, b) => a.at - b.at || compareId(a.id, b.id))
    .map(({ vector: _vector, ...rest }) => rest);
  const people = Object.values(data.people)
    .filter((item) => person === undefined || item.personId === person)
    .sort((a, b) => compareId(a.personId, b.personId))
    .map(personMetaOf);
  const edges = Object.values(data.edges)
    .filter((edge) => person === undefined || edgeTouches(edge.id, person))
    .sort((a, b) => compareId(a.id, b.id));
  const review = data.review
    .filter(
      (candidate) =>
        person === undefined ||
        candidate.personId === person ||
        (candidate.edgeId !== undefined && edgeTouches(candidate.edgeId, person)),
    )
    .sort((a, b) => compareId(a.id, b.id));
  const tombstones = data.tombstones
    .filter((item) => person === undefined || item.personId === person)
    .sort((a, b) => b.at - a.at || compareId(a.id, b.id));
  return {
    format: MEMORY_BUNDLE_FORMAT,
    version: MEMORY_BUNDLE_VERSION,
    exportedAt: new Date(options.now).toISOString(),
    modelId: data.modelId,
    dim: data.dim,
    ...(person === undefined ? {} : { personId: person }),
    records,
    derived: { people, edges },
    review,
    tombstones,
  };
}

export type ImportMode = 'merge' | 'replace';

export interface ImportReport {
  readonly mode: ImportMode;
  readonly imported: number;
  readonly skipped: number;
  /** 导入过程中因记录上限被淘汰的条数。
   * 注意：rememberRecord 在「新记录自己就被淘汰」时也计入这里，调用方据此如实回执。 */
  readonly evicted: number;
  readonly persons: string[];
  /** 从 bundle 恢复的段。 */
  readonly restored: string[];
  /** 从记录重建的段。 */
  readonly rebuilt: string[];
  /** 旧版没有 format 的 bundle：只恢复了 records 子集。 */
  readonly legacy: boolean;
}

const dedupeKeyOf = (record: Pick<MemoryRecord, 'hash' | 'personId' | 'groupId' | 'sessionKey'>): string =>
  `${record.hash}\u0000${record.personId ?? ''}\u0000${record.groupId ?? ''}\u0000${record.sessionKey}`;

/**
 * 导入：先校验 format/版本，再按统一清洗规则收记录（复用记录上限与淘汰），
 * 最后恢复 review/tombstones 并重建派生索引。
 * 失败在任何写入之前抛出；mode=replace 时才先清空各段。
 */
export function importMemoryBundle(
  data: MemoryData,
  raw: unknown,
  mode: ImportMode,
  now: number,
): ImportReport {
  if (!isRecord(raw)) throw new Error('导入的 bundle 必须是对象');
  const format = raw['format'];
  const legacy = format === undefined;
  if (legacy) {
    if (raw['version'] !== 2) {
      throw new Error(
        `不认识的 bundle：缺少 format 判别字段（只兼容旧版 version: 2 的 records 子集），当前格式是 ${MEMORY_BUNDLE_FORMAT}@${MEMORY_BUNDLE_VERSION}`,
      );
    }
  } else if (format !== MEMORY_BUNDLE_FORMAT || raw['version'] !== MEMORY_BUNDLE_VERSION) {
    throw new Error(
      `不认识的 bundle：format ${String(format)}，version ${String(raw['version'])}（当前 ${MEMORY_BUNDLE_FORMAT}@${MEMORY_BUNDLE_VERSION}）`,
    );
  }
  const dim = raw['dim'];
  if (dim !== undefined && dim !== MEMORY_EMBEDDING.dim) {
    throw new Error(`导入的 bundle 维度 ${String(dim)} 与当前嵌入维度 ${MEMORY_EMBEDDING.dim} 不符`);
  }
  const rawRecords = raw['records'];
  if (!Array.isArray(rawRecords)) throw new Error('导入的 bundle.records 必须是数组');
  if (rawRecords.length > 5000) throw new Error('导入一次最多 5000 条记录');

  if (mode === 'replace') {
    data.records = [];
    data.tombstones = [];
    data.people = {};
    data.edges = {};
    data.snapshots = [];
    data.review = [];
    data.nextId = 1;
    data.nextReviewId = 1;
  }

  const seen = new Map<string, MemoryRecord>();
  for (const record of data.records) seen.set(dedupeKeyOf(record), record);
  let imported = 0;
  let skipped = 0;
  let evicted = 0;
  const persons = new Set<string>();
  for (const item of rawRecords) {
    if (!isRecord(item)) {
      skipped += 1;
      continue;
    }
    // 复用读档的字段清洗：标签、mentions、正文、kind/media 的上限与单行化只有一份实现。
    const rawAt = item['at'];
    const fields = recordFieldsOf({
      ...item,
      id: 'incoming',
      at: typeof rawAt === 'number' && Number.isFinite(rawAt) ? rawAt : now,
    });
    if (fields === undefined) {
      skipped += 1;
      continue;
    }
    const key = dedupeKeyOf(fields);
    const existing = seen.get(key);
    if (existing !== undefined) {
      existing.repeatCount += 1;
      existing.lastRepeatAt = Math.max(existing.lastRepeatAt, fields.lastRepeatAt);
      skipped += 1;
      continue;
    }
    const record = newMemoryRecord({
      id: `m${data.nextId}`,
      text: fields.text,
      at: fields.at,
      sessionKey: fields.sessionKey,
      kind: fields.kind,
      ...(fields.media === undefined ? {} : { media: fields.media }),
      importance: fields.importance,
      ...(fields.personId === undefined ? {} : { personId: fields.personId }),
      ...(fields.groupId === undefined ? {} : { groupId: fields.groupId }),
      ...(fields.mentions === undefined ? {} : { mentions: fields.mentions }),
      ...(fields.replyTo === undefined ? {} : { replyTo: fields.replyTo }),
    });
    data.nextId += 1;
    const outcome = rememberRecord(data, record, MEMORY_MAX_RECORDS, now);
    evicted += outcome.evicted.length;
    if (!outcome.kept) {
      skipped += 1;
      continue;
    }
    imported += 1;
    seen.set(key, record);
    if (record.personId !== undefined) persons.add(record.personId);
  }

  const restored = ['records'];
  if (!legacy) {
    const reviewKeys = new Set(data.review.map((candidate) => candidate.key));
    for (const item of Array.isArray(raw['review']) ? raw['review'] : []) {
      const candidate = reviewOf(item);
      if (candidate === undefined || reviewKeys.has(candidate.key)) continue;
      if (data.review.length >= REVIEW_MAX) {
        const drop = data.review.findIndex((entry) => entry.status !== 'approved');
        if (drop < 0) break;
        data.review.splice(drop, 1);
      }
      reviewKeys.add(candidate.key);
      data.review.push({ ...candidate, id: `r${data.nextReviewId}` });
      data.nextReviewId += 1;
    }
    const tombstoneKeys = new Set(data.tombstones.map((item) => `${item.id}\u0000${item.at}`));
    for (const item of Array.isArray(raw['tombstones']) ? raw['tombstones'] : []) {
      const tombstone = tombstoneOf(item);
      if (tombstone === undefined) continue;
      const key = `${tombstone.id}\u0000${tombstone.at}`;
      if (tombstoneKeys.has(key)) continue;
      tombstoneKeys.add(key);
      data.tombstones.push(tombstone);
    }
    if (data.tombstones.length > MEMORY_TOMBSTONE_CAP) {
      data.tombstones = data.tombstones.slice(-MEMORY_TOMBSTONE_CAP);
    }
    restored.push('review', 'tombstones');
  }

  rebuildDerived(data, now);
  return {
    mode,
    imported,
    skipped,
    evicted,
    persons: [...persons].sort(),
    restored,
    rebuilt: ['people', 'edges', 'snapshots'],
    legacy,
  };
}
