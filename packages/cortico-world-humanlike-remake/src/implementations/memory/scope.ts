/**
 * 记忆作用域：按人、按会话、按群裁剪可见记录。
 *
 * 定义（写进契约，不靠注释猜）：
 * - 谈话键 `sessionKey`：由发送者键派生。群聊是 `group:<群 id>`，私聊是 `private:<人 id>`；
 *   发送者键为空时退回宿主会话键（ToolCallContext.role / 附注 sessionKey），并在回执里
 *   仍把它当「会话」使用。
 * - 身份 `personId`：只认当轮来信的发言人 id（信封 sender 归一化），不接受模型自报的名字。
 * - 私聊：同一人的记忆跨私聊会话共享（长期记忆属于人，不属于某一次会话）。
 * - 群聊：群级记录对全群可见；某个人的记录只在本人发言时可见，且要求它是在本群写下的
 *   （不把私聊内容带进群）。
 * - 工作/技术场景：只给群级记录；任何按人的私人记忆都不读、不删。
 */
import { groupKeyOf } from '../shared.ts';
import { MEMORY_DIM, compareId, l2Normalize } from './embedding.ts';
import {
  DAY_MS,
  MEMORY_RETENTION_DAYS,
  recordTime,
  type MemoryData,
  type MemoryRecord,
  type MemoryTombstone,
} from './store.ts';

/** 一次检索/操作的作用域：当前谈话、当前发言人（们）与当前群。 */
export interface MemoryScope {
  readonly sessionKey: string;
  readonly speakers: ReadonlySet<string>;
  readonly group?: string;
  /** 工作/技术场景：不给任何私人（按人）记忆。 */
  readonly work: boolean;
}

/**
 * 谈话键：群聊取群键，私聊取唯一的私聊键；都没有（或私聊键不唯一）时退回宿主会话键。
 * 不唯一时退回是保守的：不把某个人的私聊记忆挂到别人的会话上。
 */
export function conversationKeyOf(senderKeys: ReadonlySet<string>, fallback: string): string {
  const group = groupKeyOf(senderKeys);
  if (group !== undefined) return group;
  const direct = [...senderKeys].filter((key) => key.startsWith('private:')).sort();
  return direct.length === 1 ? direct[0]! : fallback;
}

export function memoryScopeOf(
  sessionKey: string,
  senderKeys: ReadonlySet<string>,
  speakers: ReadonlySet<string>,
  work = false,
): MemoryScope {
  const group = groupKeyOf(senderKeys);
  return {
    sessionKey,
    speakers,
    ...(group === undefined ? {} : { group }),
    work,
  };
}

/**
 * 记录是否在本次作用域内（见文件头的定义）：
 * - 保留期外一律不可见；
 * - 工作场景只给当前群级记录；
 * - 群聊：群级记录 + 本群内当前发言人的记录；
 * - 私聊：当前发言人的记录（跨会话）+ 本会话里不带人物的记录。
 */
export function inMemoryScope(
  record: MemoryRecord,
  scope: MemoryScope,
  now: number,
  retentionDays: number = MEMORY_RETENTION_DAYS,
): boolean {
  if (recordTime(record) < now - retentionDays * DAY_MS) return false;
  if (scope.work) return scope.group !== undefined && record.groupId === scope.group;
  if (scope.group !== undefined) {
    if (record.groupId === scope.group) return true;
    return (
      record.personId !== undefined &&
      scope.speakers.has(record.personId) &&
      record.sessionKey === scope.sessionKey
    );
  }
  if (record.personId !== undefined) return scope.speakers.has(record.personId);
  return record.sessionKey === scope.sessionKey;
}

/**
 * 这条记录当前能不能被读/删/改：与可见范围同一套规则。
 * 删除与详情都先过这一条，不让模型拿别人的数据当目标。
 */
export function canTouch(record: MemoryRecord, scope: MemoryScope, now: number): boolean {
  return inMemoryScope(record, scope, now);
}

/**
 * 墓碑是否属于当前作用域：墓碑带着删除时的作用域字段，统计不报全局数。
 * 规则与记录一致（群级按群、按人看发言人、工作场景只看群级）。
 */
export function tombstoneInScope(tombstone: MemoryTombstone, scope: MemoryScope): boolean {
  if (tombstone.groupId !== undefined && tombstone.groupId === scope.group) return true;
  if (scope.work) return false;
  if (tombstone.personId !== undefined) {
    if (!scope.speakers.has(tombstone.personId)) return false;
    return scope.group === undefined || tombstone.sessionKey === scope.sessionKey;
  }
  return tombstone.sessionKey === scope.sessionKey;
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
