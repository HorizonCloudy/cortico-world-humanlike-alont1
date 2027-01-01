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
import type { SuppressionPort } from '../../data-plane.ts';
import { isRecord } from '../../util.ts';
import { legacyScopeOf } from '../../scope.ts';
import { scopeWithPack, type ScopeDescriptor, type ScopeExportManifest } from 'humanlike-playbook-schema';
import { MEMORY_EMBEDDING, compareId } from './embedding.ts';
import { personMetaOf, rebuildDerived } from './relations.ts';
import { REVIEW_MAX } from './review.ts';
import {
  MEMORY_MAX_RECORDS,
  MEMORY_TOMBSTONE_CAP,
  allocateMemoryId,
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

const MEMORY_BUNDLE_FORMAT = 'humanlike-memory-bundle';
const MEMORY_BUNDLE_VERSION = 1;

/** 导出里的记录：不带向量（导入时按正文重算，跨档也不会混用旧向量）。 */
type BundleRecord = Omit<MemoryRecord, 'vector'>;

/** 人物元数据：只有计数、面名与 drift，没有 384 维向量。 */
type BundlePerson = ReturnType<typeof personMetaOf>;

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
  /** 导出时的上限范围：清单与正文同一份范围。旧 bundle 没有它。 */
  readonly scope?: ScopeDescriptor;
  /** 导出清单：谁、何时、按什么范围（不含正文）。旧 bundle 没有它。 */
  readonly manifest?: ScopeExportManifest;
}

interface BundleOptions {
  readonly now: number;
  /** 只导出这个人的记录、边、审核与墓碑。 */
  readonly person?: string;
  /** 已按作用域过滤好的记录；缺省按 person 过滤档案。 */
  readonly records?: readonly MemoryRecord[];
  /** 这次导出的上限范围（写进 bundle，导入方可核对）。 */
  readonly scope?: ScopeDescriptor;
  /** 已按范围过滤好的派生段；缺省按 person 过滤档案。 */
  readonly people?: readonly BundlePerson[];
  readonly edges?: readonly RelationEdge[];
  readonly review?: readonly ReviewCandidate[];
  readonly tombstones?: readonly MemoryTombstone[];
}

/** 构造导出：工具与面板同一条路径。 */
export function buildMemoryBundle(data: MemoryData, options: BundleOptions): MemoryBundle {
  const person = options.person;
  const records = (options.records ?? data.records.filter((record) => person === undefined || record.personId === person))
    .slice()
    .sort((a, b) => a.at - b.at || compareId(a.id, b.id))
    .map(({ vector: _vector, ...rest }) => rest);
  const people = (
    options.people ??
    Object.values(data.people)
      .filter((item) => person === undefined || item.personId === person)
      .sort((a, b) => compareId(a.personId, b.personId))
      .map(personMetaOf)
  ).slice();
  const edges = (
    options.edges ??
    Object.values(data.edges)
      .filter((edge) => person === undefined || edgeTouches(edge.id, person))
      .sort((a, b) => compareId(a.id, b.id))
  ).slice();
  const review = (
    options.review ??
    data.review
      .filter(
        (candidate) =>
          person === undefined ||
          candidate.personId === person ||
          (candidate.edgeId !== undefined && edgeTouches(candidate.edgeId, person)),
      )
      .sort((a, b) => compareId(a.id, b.id))
  ).slice();
  const tombstones = (
    options.tombstones ??
    data.tombstones
      .filter((item) => person === undefined || item.personId === person)
      .sort((a, b) => b.at - a.at || compareId(a.id, b.id))
  ).slice();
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
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  };
}

export type ImportMode = 'merge' | 'replace';

interface ImportOptions {
  /** 当前包 id：墓碑比对与范围映射都要它。 */
  readonly pack?: string;
  /**
   * 抑制表：删除过的正文不能再借旧备份回来。
   * 恢复闸不过（换机/丢密钥/截断/文件损坏）时整次导入拒绝。
   */
  readonly suppression?: SuppressionPort;
}

interface ImportReport {
  readonly mode: ImportMode;
  readonly imported: number;
  readonly skipped: number;
  /** 因抑制表（删除过的正文）被跳过的条数。 */
  readonly suppressed: number;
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
  options: ImportOptions = {},
): ImportReport {
  if (!isRecord(raw)) throw new Error('导入的 bundle 必须是对象');
  // 恢复闸先于任何解析与写入：不可验证的墓碑一律拒绝，不让旧备份复活正文。
  if (options.suppression !== undefined) {
    const gate = options.suppression.restoreGate();
    if (!gate.ok) throw new Error(`导入被拒：${gate.reason}`);
  }
  const pack = options.pack ?? 'memory';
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
  // 原 id 能留就留：证据引用与墓碑都按 id 认人，重编号会让它们指错记录。
  const takenIds = new Set([
    ...data.records.map((item) => item.id),
    ...data.tombstones.map((item) => item.id),
  ]);
  const renamed = new Map<string, string>();
  for (const record of data.records) seen.set(dedupeKeyOf(record), record);
  let imported = 0;
  let skipped = 0;
  let suppressed = 0;
  let evicted = 0;
  const persons = new Set<string>();
  /** 被抑制表挡下的原始 id：审核候选据此一并跳过，别让正文借审核队列回来。 */
  const suppressedIds = new Set<string>();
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
    const originalId = typeof item['id'] === 'string' && item['id'] !== '' ? item['id'] : 'incoming';
    const dataScope =
      fields.scope !== undefined
        ? scopeWithPack(pack, fields.scope)
        : legacyScopeOf({
            pack,
            sessionKey: fields.sessionKey,
            ...(fields.personId === undefined ? {} : { personId: fields.personId }),
            ...(fields.groupId === undefined ? {} : { groupId: fields.groupId }),
          });
    if (
      options.suppression?.isSuppressed({
        id: originalId,
        text: fields.text,
        scope: dataScope,
        module: 'memory',
      }) === true
    ) {
      // 删除过的正文：不导入、不计数为普通跳过，回执里单独说明。
      suppressed += 1;
      skipped += 1;
      suppressedIds.add(originalId);
      continue;
    }
    const key = dedupeKeyOf(fields);
    const existing = seen.get(key);
    if (existing !== undefined) {
      // 同一份正文再导入一次：次数取两边更大的那个再加一，钉住一旦有过就保住。
      existing.repeatCount = Math.max(existing.repeatCount, fields.repeatCount) + 1;
      existing.lastRepeatAt = Math.max(existing.lastRepeatAt, fields.lastRepeatAt);
      if (fields.pinned === true) existing.pinned = true;
      if (fields.editedAt !== undefined) {
        existing.editedAt = Math.max(existing.editedAt ?? 0, fields.editedAt);
      }
      if (existing.id !== originalId) renamed.set(originalId, existing.id);
      skipped += 1;
      continue;
    }
    const numeric = Number.parseInt(originalId.slice(1), 10);
    // 保留原号后，至少还要能分配一次并安全推进计数器。
    const keepId = /^m\d+$/.test(originalId) && Number.isSafeInteger(numeric + 2) && !takenIds.has(originalId);
    const id = keepId ? originalId : allocateMemoryId(data, dataScope, options.suppression, takenIds);
    if (keepId) {
      data.nextId = Math.max(data.nextId, numeric + 1);
    } else {
      renamed.set(originalId, id);
    }
    takenIds.add(id);
    const record = newMemoryRecord({
      id,
      text: fields.text,
      at: fields.at,
      sessionKey: fields.sessionKey,
      kind: fields.kind,
      ...(fields.media === undefined ? {} : { media: fields.media }),
      importance: fields.importance,
      ...(fields.scope === undefined ? {} : { scope: fields.scope }),
      ...(fields.personId === undefined ? {} : { personId: fields.personId }),
      ...(fields.groupId === undefined ? {} : { groupId: fields.groupId }),
      ...(fields.mentions === undefined ? {} : { mentions: fields.mentions }),
      ...(fields.replyTo === undefined ? {} : { replyTo: fields.replyTo }),
      repeatCount: fields.repeatCount,
      lastRepeatAt: fields.lastRepeatAt,
      ...(fields.pinned === true ? { pinned: true } : {}),
      ...(fields.editedAt === undefined ? {} : { editedAt: fields.editedAt }),
    });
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
      // 证据里有被删除的记录：候选正文可能复述了它，不导入。
      if (candidate.evidenceIds.some((id) => suppressedIds.has(id))) continue;
      if (data.review.length >= REVIEW_MAX) {
        const drop = data.review.findIndex((entry) => entry.status !== 'approved');
        if (drop < 0) break;
        data.review.splice(drop, 1);
      }
      reviewKeys.add(candidate.key);
      data.review.push({
        ...candidate,
        id: `r${data.nextReviewId}`,
        evidenceIds: candidate.evidenceIds.map((id) => renamed.get(id) ?? id),
      });
      data.nextReviewId += 1;
    }
    const tombstoneKeys = new Set(data.tombstones.map((item) => `${item.id}\u0000${item.at}`));
    for (const item of Array.isArray(raw['tombstones']) ? raw['tombstones'] : []) {
      const tombstone = tombstoneOf(item);
      if (tombstone === undefined) continue;
      const key = `${tombstone.id}\u0000${tombstone.at}`;
      if (tombstoneKeys.has(key)) continue;
      tombstoneKeys.add(key);
      // 改过号的记录：它的墓碑也要跟着改，否则压制的是别人的 id。
      data.tombstones.push({ ...tombstone, id: renamed.get(tombstone.id) ?? tombstone.id });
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
    suppressed,
    evicted,
    persons: [...persons].sort(),
    restored,
    rebuilt: ['people', 'edges', 'snapshots'],
    legacy,
  };
}
