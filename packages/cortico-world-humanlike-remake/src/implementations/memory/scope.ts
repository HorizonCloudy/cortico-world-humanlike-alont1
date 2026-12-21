/**
 * 记忆作用域：按新五词模型（pack / group / private / session / person）裁剪可见记录。
 *
 * 定义（写进契约，不靠注释猜）：
 * - 请求范围 request：当轮事实归一化（壳的 conversationScopeFacts）。位置来自发送者键，
 *   session 是宿主会话键，subject 是当轮唯一发言人。
 * - 数据范围 data：记录自己的范围。新记录直接把轴存在 `scope` 字段里；
 *   旧档从 sessionKey/personId/groupId 映射（壳的 legacyScopeOf，未知口径只保留 session，不猜）。
 * - 判定顺序与规则只有共享包 decideScope 一处：保留期/墓碑 → pack → 工作收窄 →
 *   位置/会话匹配 → 主体 ∈ 当前发言人 → 场景。本文件不另写一套。
 * - 私聊数据按人跨私聊会话共享（数据是位置级，没有 session）；
 *   群级数据对全群可见；某人写在群里的数据只在该群、且本人发言时可见；
 *   工作场景只给群级、无主体。
 *
 * 抑制表（删除后的墓碑）在判定之前问一次：被删除的数据不可再检索，
 * 哪怕它从某份备份里被导回来。
 */
import {
  decideScope,
  formatScope,
  scopeWithPack,
  type ScopeDecision,
  type ScopeDescriptor,
  type ScopeScene,
} from 'humanlike-playbook-schema';
import type { DataPlanePort, SuppressionTarget } from '../../data-plane.ts';
import { conversationScopeFacts, legacyScopeOf, scopeKeyOf } from '../../scope.ts';

import { MEMORY_DIM, compareId, l2Normalize } from './embedding.ts';
import {
  MEMORY_RETENTION_DAYS,
  edgeTouches,
  recordTime,
  type MemoryData,
  type MemoryRecord,
  type MemoryTombstone,
  type RelationEdge,
  type ReviewCandidate,
} from './store.ts';
import { personMetaInScope } from './relations.ts';

/** 没有包上下文时（直接单测实现）用的身份标签；生产一律由 dataPlane.packId 给出。 */
export const DEFAULT_MEMORY_PACK = 'humanlike-memory';

/** 一次检索/操作的作用域：请求范围 + 活事实 + 抑制表入口。 */
export interface MemoryScope {
  readonly pack: string;
  /** 请求方范围（当轮归一化的结果）。 */
  readonly request: ScopeDescriptor;
  /** 谈话键（诊断与旧档映射用，不参与判定）。 */
  readonly sessionKey: string;
  readonly speakers: ReadonlySet<string>;
  readonly group?: string;
  /** 工作/技术场景：不给任何私人（按人）记忆。 */
  readonly work: boolean;
  readonly now: number;
  readonly retentionDays: number;
  readonly scene: ScopeScene;
  /** 数据面端口：判定、抑制、删除、审计。 */
  readonly dataPlane?: DataPlanePort;
}

export interface MemoryScopeOptions {
  readonly pack?: string;
  /** 宿主会话键（ToolCallContext.role / TurnNoteContext.sessionKey）。 */
  readonly sessionId?: string;
  readonly now?: number;
  readonly retentionDays?: number;
  readonly dataPlane?: DataPlanePort;
  readonly scene?: ScopeScene;
}

export function memoryScopeOf(
  sessionKey: string,
  senderKeys: ReadonlySet<string>,
  speakers: ReadonlySet<string>,
  work = false,
  options: MemoryScopeOptions = {},
): MemoryScope {
  const pack = options.pack ?? options.dataPlane?.packId ?? DEFAULT_MEMORY_PACK;
  const facts = conversationScopeFacts({
    pack,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    senderKeys,
    speakerIds: speakers,
    triggers: work ? new Set(['scene_work']) : new Set(),
    scene: options.scene ?? 'default',
  });
  const request = facts.scope;
  const group =
    request.location?.kind === 'group' ? `${request.location.kind}:${request.location.id}` : undefined;
  return {
    pack,
    request,
    sessionKey,
    speakers,
    ...(group === undefined ? {} : { group }),
    work,
    now: options.now ?? 0,
    retentionDays: options.retentionDays ?? MEMORY_RETENTION_DAYS,
    scene: options.scene ?? 'default',
    ...(options.dataPlane === undefined ? {} : { dataPlane: options.dataPlane }),
  };
}

/**
 * 一条记录自己的范围：
 * - 新记录有 `scope` 轴：补上当前包；
 * - 旧档按 sessionKey/personId/groupId 映射；未知口径只保留 session（不猜）。
 */
export function recordScopeOf(record: Pick<MemoryRecord, 'scope' | 'sessionKey' | 'personId' | 'groupId'>, pack: string): ScopeDescriptor {
  if (record.scope !== undefined) return scopeWithPack(pack, record.scope);
  return legacyScopeOf({
    pack,
    sessionKey: record.sessionKey,
    ...(record.personId === undefined ? {} : { personId: record.personId }),
    ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
  });
}

/** 一条旧墓碑的范围：墓碑只留作用域字段，映射规则与记录相同。 */
export function tombstoneScopeOf(tombstone: MemoryTombstone, pack: string): ScopeDescriptor {
  return legacyScopeOf({
    pack,
    ...(tombstone.sessionKey === undefined ? {} : { sessionKey: tombstone.sessionKey }),
    ...(tombstone.personId === undefined ? {} : { personId: tombstone.personId }),
    ...(tombstone.groupId === undefined ? {} : { groupId: tombstone.groupId }),
  });
}

/** 这条数据是否被抑制表压制；没有抑制表或比对不了时返回 false（导入另有恢复闸）。 */
export function suppressedIn(scope: MemoryScope, target: SuppressionTarget): boolean {
  return scope.dataPlane?.suppression?.isSuppressed(target) === true;
}

/** 判定一条记录：action 决定保留期/墓碑是否参与（写不查保留期，但仍查墓碑）。 */
function decideRecord(
  record: MemoryRecord,
  scope: MemoryScope,
  action: 'read' | 'delete' | 'export' | 'write',
  now: number,
  retentionDays: number,
): ScopeDecision {
  const data = recordScopeOf(record, scope.pack);
  const target: SuppressionTarget = { id: record.id, text: record.text, scope: data };
  if (scope.dataPlane !== undefined) {
    return scope.dataPlane.decide(scope.request, data, action, {
      dataAt: recordTime(record),
      retentionDays,
      tombstone: target,
    });
  }
  const suppressed = action === 'write' ? false : suppressedIn(scope, target);
  return decideScope(data, scope.request, {
    action,
    now,
    dataAt: recordTime(record),
    retentionDays,
    ...(suppressed ? { tombstoned: true } : {}),
    workScene: scope.work,
    speakers: scope.speakers,
    scene: scope.scene,
  });
}

/**
 * 记录是否在本次作用域内（读）：保留期外、被抑制表压制、或范围不匹配都不可见。
 * 范围规则见文件头：私聊按人跨会话；群聊群级 + 本群内当前发言人；工作场景只有群级。
 */
export function inMemoryScope(
  record: MemoryRecord,
  scope: MemoryScope,
  now: number,
  retentionDays: number = scope.retentionDays,
): boolean {
  return decideRecord(record, scope, 'read', now, retentionDays).allowed;
}

/**
 * 这条记录当前能不能被删/改：同一套范围规则（删除也查保留期与墓碑）。
 * 删除与详情都先过这一条，不让模型拿别人的数据当目标。
 */
export function canTouch(record: MemoryRecord, scope: MemoryScope, now: number): boolean {
  return decideRecord(record, scope, 'delete', now, scope.retentionDays).allowed;
}

/** 这条记录能不能导出：与读同一套，但场景按导出判。 */
export function canExport(record: MemoryRecord, scope: MemoryScope, now: number): boolean {
  return decideRecord(record, scope, 'export', now, scope.retentionDays).allowed;
}

/**
 * 墓碑是否属于当前作用域：墓碑带着删除时的作用域字段，统计不报全局数。
 * 规则与记录一致（群级按群、按人看发言人、工作场景只看群级）。
 */
export function tombstoneInScope(tombstone: MemoryTombstone, scope: MemoryScope): boolean {
  const data = tombstoneScopeOf(tombstone, scope.pack);
  if (scope.dataPlane !== undefined) {
    return scope.dataPlane.decide(scope.request, data, 'read').allowed;
  }
  return decideScope(data, scope.request, {
    action: 'read',
    now: scope.now,
    workScene: scope.work,
    speakers: scope.speakers,
    scene: scope.scene,
  }).allowed;
}

/** 当前作用域内的墓碑。 */
export function tombstonesInScope(data: MemoryData, scope: MemoryScope): MemoryTombstone[] {
  return data.tombstones.filter((tombstone) => tombstoneInScope(tombstone, scope));
}

/**
 * 当前对象的关系质心：作用域内按人记录的归一化平均。
 * 工作场景显式返回 undefined：那里没有任何按人的私人记录，关系相似度没有意义。
 */
export function personCentroid(data: MemoryData, scope: MemoryScope, now: number): number[] | undefined {
  if (scope.work) return undefined;
  const vectors = data.records
    .filter(
      (record) =>
        record.personId !== undefined &&
        scope.speakers.has(record.personId) &&
        inMemoryScope(record, scope, now),
    )
    // 固定求和顺序：同一批记录在任何时候都得到同一个质心（浮点加法不满足交换律）。
    .sort((a, b) => compareId(a.id, b.id))
    .map((record) => record.vector);
  if (vectors.length === 0) return undefined;
  const sum = new Array<number>(MEMORY_DIM).fill(0);
  for (const vector of vectors) {
    for (let i = 0; i < MEMORY_DIM; i += 1) sum[i] += vector[i]!;
  }
  return l2Normalize(sum);
}

/** 记录范围的正规键：派生索引与审计共用，不含正文。 */
export function recordScopeKey(record: MemoryRecord, pack: string): string {
  return scopeKeyOf(recordScopeOf(record, pack));
}

/** 一条记录的完整范围标签（给人看）：用于回执与导出清单，不含正文。 */
export function recordScopeLabel(record: MemoryRecord, pack: string): string {
  return formatScope(recordScopeOf(record, pack));
}

/**
 * 派生段（人物向量、关系边、审核候选、墓碑）按范围裁剪。
 *
 * 派生数据不得比来源宽：人物向量只在「这个人」的范围里允许；
 * 关系边要求两端都允许；审核候选与墓碑按它们记录的范围字段映射。
 * allow 由调用方绑定当前请求（工具用 decideDataScope，面板用显式管理范围）。
 */
export interface ScopedBundleSections {
  readonly people: Array<NonNullable<ReturnType<typeof personMetaInScope>>>;
  readonly edges: RelationEdge[];
  readonly review: ReviewCandidate[];
  readonly tombstones: MemoryTombstone[];
}

export function bundleSectionsInScope(
  data: MemoryData,
  pack: string,
  allow: (data: ScopeDescriptor) => boolean,
  accept: (record: MemoryRecord) => boolean,
  person?: string,
): ScopedBundleSections {
  // 人物元数据按范围重算（只统计 accept 的记录）：不把范围外的聚合带出去。
  const people = Object.keys(data.people)
    .filter((personId) => person === undefined || personId === person)
    .sort(compareId)
    .flatMap((personId) => personMetaInScope(data, personId, accept) ?? []);
  // person 是上界：给了它就只导出与这个人有关的边、候选与墓碑，
  // 不能只靠 allow()——管理面的 allow 不看位置，群级候选会整段漏出去。
  // 端点是合成 id，拿它当数据范围会一律判否：边的可见性跟着证据记录走。
  const inScopeIds = new Set(
    data.records.filter((record) => accept(record)).map((record) => record.id),
  );
  const edges = Object.values(data.edges)
    .filter((edge) => person === undefined || edgeTouches(edge.id, person))
    .filter((edge) => edge.evidence.some((id) => inScopeIds.has(id)))
    .sort((a, b) => compareId(a.id, b.id));
  const review = data.review
    .filter(
      (candidate) =>
        person === undefined ||
        candidate.personId === person ||
        (candidate.edgeId !== undefined && edgeTouches(candidate.edgeId, person)),
    )
    .filter((candidate) =>
      allow(
        legacyScopeOf({
          pack,
          ...(candidate.sessionKey === undefined ? {} : { sessionKey: candidate.sessionKey }),
          ...(candidate.personId === undefined ? {} : { personId: candidate.personId }),
          ...(candidate.groupId === undefined ? {} : { groupId: candidate.groupId }),
        }),
      ),
    )
    .sort((a, b) => compareId(a.id, b.id));
  const tombstones = data.tombstones
    .filter((tombstone) => person === undefined || tombstone.personId === person)
    .filter((tombstone) => allow(tombstoneScopeOf(tombstone, pack)))
    .sort((a, b) => b.at - a.at || compareId(a.id, b.id));
  return { people, edges, review, tombstones };
}
