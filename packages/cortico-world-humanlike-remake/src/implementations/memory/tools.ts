/**
 * memory 家族的五个工具：记住、回捞、看详情/导出、统计与维护、删除。
 *
 * 身份与作用域只从当轮事实取（ctx.senderKeys / ctx.speakerIds / ctx.triggers），
 * 不接受模型自报的名字；记录归档用谈话键（conversationKeyOf），不用宿主会话 id。
 * 读路径不写档案；只有写入、统计维护与删除会落盘。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../../registry.ts';
import { messageOf } from '../../util.ts';
import {
  ImplementationArgError,
  argText,
  currentGroupOf,
  currentPersonOf,
  groupKeyOf,
  nowOf,
  permissionsOf,
  timezoneOf,
} from '../shared.ts';
import {
  clipText,
  compareId,
  hashEmbed,
  importanceOf,
  memoryHash,
  normalizeImportance,
  redactMemoryText,
} from './embedding.ts';
import { dateStamp, whoTag } from './note.ts';
import { MEMORY_TOP_K, retrieveInScope } from './retrieve.ts';
import {
  canTouch,
  conversationKeyOf,
  inMemoryScope,
  memoryScopeOf,
  tombstonesInScope,
} from './scope.ts';
import {
  DAY_MS,
  MEMORY_MAX_RECORDS,
  MEMORY_RETENTION_DAYS,
  MEMORY_SUMMARY_MAX,
  MEMORY_TEXT_MAX,
  compactMemory,
  deleteGroup,
  deleteMemory,
  deletePerson,
  rememberRecord,
  recordTime,
  requireMemory,
  saveMemory,
  sweepRetention,
  type MemoryArchive,
  type MemoryRecord,
} from './store.ts';

/** 回执里最多列多少字；详情另有正文上限。 */
const RECALL_PREVIEW = 120;

/** 旧档被丢弃时的回执尾巴；没有旧档问题就是空串。 */
function noticeOf(archive: MemoryArchive): string {
  return archive.discarded === undefined ? '' : `（旧档已丢弃：${archive.discarded}）`;
}

/** 当前谈话的作用域：谈话键、发言人、群与工作场景，所有工具共用。 */
function scopeOf(ctx: ImplementationContext): ReturnType<typeof memoryScopeOf> {
  return memoryScopeOf(
    conversationKeyOf(ctx.senderKeys, ctx.sessionId),
    ctx.senderKeys,
    ctx.speakerIds,
    ctx.triggers.has('scene_work'),
  );
}

function integerArg(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ImplementationArgError(`${name} 必须是整数`);
  }
  return Math.min(max, Math.max(min, value));
}

function importanceArg(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ImplementationArgError('importance 必须是 0~1 的数字');
  }
  return normalizeImportance(value);
}

export const MEMORY_REMEMBER: RegisteredImplementation = {
  id: 'builtin.memory_remember',
  description:
    '记一条长期记忆。按当前谈话、人物或群归档；正文先脱敏再入库。已经记过的同一内容只累加重要度与重复次数。',
  permissions: permissionsOf('builtin.memory_remember'),
  async run(args, ctx): Promise<ImplementationResult> {
    const text = redactMemoryText(argText(args['text']));
    if (text === '') throw new ImplementationArgError('text 必须是非空字符串');
    const clean = clipText(text, MEMORY_TEXT_MAX);
    const rawImportance = importanceArg(args['importance']);
    const group = groupKeyOf(ctx.senderKeys);
    const person = currentPersonOf(ctx.speakerIds, args['person']);
    // 私聊里只有一个发言人时，默认这条记忆属于对方；群聊不猜，留给群级或显式 person。
    const personId =
      person !== ''
        ? person
        : group === undefined && ctx.speakerIds.size === 1
          ? [...ctx.speakerIds][0]!
          : '';
    const sessionKey = conversationKeyOf(ctx.senderKeys, ctx.sessionId);
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const notice = noticeOf(archive);
    const swept = sweepRetention(data, now);

    const hash = memoryHash(clean);
    // 同一所有者（同一人/同一群）的同一内容只留一条：私聊跨会话、群聊跨会话都合并；
    // 没有人物也没有群时才按谈话键区分。
    const existing = data.records.find(
      (record) =>
        record.hash === hash &&
        (record.personId ?? '') === personId &&
        (record.groupId ?? '') === (group ?? '') &&
        (personId !== '' || group !== undefined || record.sessionKey === sessionKey),
    );
    if (existing !== undefined) {
      existing.repeatCount += 1;
      existing.lastRepeatAt = now;
      existing.importance = normalizeImportance(existing.importance + (rawImportance ?? 0.05));
      saveMemory(ctx, data);
      return { text: `这条已经记过 [${existing.id}]：${existing.summary}${notice}` };
    }

    const record: MemoryRecord = {
      id: `m${data.nextId}`,
      text: clean,
      summary: clipText(clean, MEMORY_SUMMARY_MAX),
      importance: rawImportance ?? importanceOf(clean),
      hash,
      at: now,
      sessionKey,
      ...(personId === '' ? {} : { personId }),
      ...(group === undefined ? {} : { groupId: group }),
      repeatCount: 0,
      lastRepeatAt: now,
      vector: hashEmbed(clean),
    };
    data.nextId += 1;
    const outcome = rememberRecord(data, record, MEMORY_MAX_RECORDS, now);
    saveMemory(ctx, data);
    if (!outcome.kept) {
      return {
        text: `没留下 [${record.id}]：索引已满（上限 ${MEMORY_MAX_RECORDS} 条），这条的衰减分最低，刚写入就被淘汰了；调高 importance 再记一次会更稳。${notice}`,
      };
    }
    const evicted = outcome.evicted.length === 0 ? '' : `（超过上限，淘汰了 ${outcome.evicted.length} 条旧记忆）`;
    const cleaned = swept === 0 ? '' : `（顺带清理了 ${swept} 条超期记忆）`;
    return { text: `记好了 [${record.id}]：${record.summary}${evicted}${cleaned}${notice}` };
  },
};

export const MEMORY_RECALL: RegisteredImplementation = {
  id: 'builtin.memory_recall',
  description:
    '按语义 + 关键词回捞当前作用域里的记忆。只读本地索引：不联网、不调模型、不跨会话读他人记忆。',
  permissions: permissionsOf('builtin.memory_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const query = argText(args['query']);
    if (query === '') throw new ImplementationArgError('query 必须是非空字符串');
    const k = integerArg(args['k'], 'k', 1, 20, MEMORY_TOP_K);
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const scope = scopeOf(ctx);
    const hits = retrieveInScope(archive.data, scope, query, { k, now });
    if (hits.length === 0) {
      return { text: `没有找到相关记忆：不要假装记得，也别编细节。${noticeOf(archive)}` };
    }
    const timezone = timezoneOf(ctx.timezone);
    return {
      text: [
        `找到 ${hits.length} 条相关记忆：`,
        ...hits.map(
          (hit, index) =>
            `${index + 1}. [${hit.record.id}] ${dateStamp(hit.record.at, timezone)} ${whoTag(hit.record)} ${clipText(hit.record.text, RECALL_PREVIEW)}（${hit.score.toFixed(2)}）`,
        ),
      ].join('\n'),
    };
  },
};

export const MEMORY_INSPECT: RegisteredImplementation = {
  id: 'builtin.memory_inspect',
  description:
    '看一条记忆的正文，或按人列出/导出记忆。导出是 JSON（不含向量）；只限当前作用域可见的人与群。',
  permissions: permissionsOf('builtin.memory_inspect'),
  async run(args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const scope = scopeOf(ctx);
    const id = argText(args['id']);
    if (id !== '') {
      const record = data.records.find((item) => item.id === id);
      // 保留期外的记录与不存在同口径：读路径不返回超期正文。
      if (record === undefined || recordTime(record) < now - MEMORY_RETENTION_DAYS * DAY_MS) {
        return { text: `没有找到记忆 [${id}]：可能已经删掉或从未存在。`, failed: true };
      }
      if (!canTouch(record, scope, now)) {
        return {
          text: `记忆 [${id}] 不在当前作用域可见范围：不读别人的档案${scope.work ? '（工作场景只提供群级记忆）' : ''}。`,
          failed: true,
        };
      }
      const text = clipText(record.text, MEMORY_TEXT_MAX);
      const truncated = text === record.text ? '' : `（已截断，原文 ${record.text.length} 字）`;
      return {
        text: [
          `[${record.id}] ${dateStamp(record.at, timezoneOf(ctx.timezone))} · ${whoTag(record)} · 谈话 ${record.sessionKey}`,
          `重要度 ${record.importance.toFixed(2)} · 重复记过 ${record.repeatCount} 次 · 哈希 ${record.hash}`,
          `${text}${truncated}`,
        ].join('\n'),
      };
    }

    const person = currentPersonOf(ctx.speakerIds, args['person']);
    if (person === '') throw new ImplementationArgError('id 或 person 至少给一个');
    if (scope.work) {
      return { text: '工作场景不读私人记忆：这里只提供群级记忆。', failed: true };
    }
    const records = data.records
      // 保留期外与作用域外的正文都不出现在列出与导出里（清理在写入/统计时落盘）。
      .filter(
        (record) =>
          record.personId === person &&
          recordTime(record) >= now - MEMORY_RETENTION_DAYS * DAY_MS &&
          inMemoryScope(record, scope, now),
      )
      .sort((a, b) => b.at - a.at || compareId(a.id, b.id));
    if (args['export'] === true) {
      return {
        text: JSON.stringify(
          {
            version: 1,
            exportedAt: new Date(now).toISOString(),
            modelId: data.modelId,
            dim: data.dim,
            personId: person,
            records: records.map(({ vector: _vector, ...rest }) => rest),
          },
          null,
          2,
        ),
      };
    }
    if (records.length === 0) return { text: `${person} 名下没有记忆。` };
    const limit = integerArg(args['limit'], 'limit', 1, 50, 20);
    return {
      text: [
        `${person} 的记忆（${records.length} 条，显示最近 ${Math.min(limit, records.length)} 条）：`,
        ...records
          .slice(0, limit)
          .map(
            (record) =>
              `- [${record.id}] ${dateStamp(record.at, timezoneOf(ctx.timezone))} ${clipText(record.text, MEMORY_SUMMARY_MAX)}`,
          ),
      ].join('\n'),
    };
  },
};

export const MEMORY_STATS: RegisteredImplementation = {
  id: 'builtin.memory_stats',
  description:
    '看记忆索引的统计并做保留期维护：嵌入后端与维度、当前作用域可见条数、墓碑数、按人计数与时间范围。不读别人的档案。',
  permissions: permissionsOf('builtin.memory_stats'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const scope = scopeOf(ctx);
    // 维护入口：保留期清理不只在写入时发生，停用期间超期的正文不会永久留盘。
    const swept = sweepRetention(data, now);
    let sweepLine = '';
    if (swept > 0) {
      try {
        saveMemory(ctx, data);
        sweepLine = `本次清理 ${swept} 条超期记忆。`;
      } catch (error: unknown) {
        sweepLine = `本次有 ${swept} 条超期记忆，但清理落盘失败：${messageOf(error)}`;
      }
    }
    const visible = data.records.filter((record) => inMemoryScope(record, scope, now));
    const people = new Map<string, number>();
    for (const record of visible) {
      if (record.personId === undefined) continue;
      people.set(record.personId, (people.get(record.personId) ?? 0) + 1);
    }
    const times = visible.map((record) => record.at).sort((a, b) => a - b);
    const timezone = timezoneOf(ctx.timezone);
    const where =
      scope.group === undefined
        ? `私聊 ${[...scope.speakers].sort().join('、') || '（发言人未知）'}`
        : `群 ${scope.group}`;
    const tombstones = tombstonesInScope(data, scope).length;
    return {
      text: [
        `记忆索引：${data.modelId}（${data.dim} 维，扁平索引）`,
        `当前可见 ${visible.length} 条（${where}）· 墓碑 ${tombstones} 条（当前作用域）`,
        times.length === 0
          ? '时间范围：暂无'
          : `时间范围：${dateStamp(times[0]!, timezone)} ~ ${dateStamp(times[times.length - 1]!, timezone)}`,
        people.size === 0
          ? '按人：暂无'
          : `按人：${[...people.entries()]
              .sort((a, b) => compareId(a[0], b[0]))
              .map(([person, count]) => `${person} ${count} 条`)
              .join('、')}`,
        `保留期：${MEMORY_RETENTION_DAYS} 天（超期在写入与 memory_stats 时清理）· 按人删除/导出：memory_forget / memory_inspect`,
        ...(archive.discarded === undefined ? [] : [`旧档已丢弃：${archive.discarded}`]),
        ...(sweepLine === '' ? [] : [sweepLine]),
      ].join('\n'),
    };
  },
};

export const MEMORY_FORGET: RegisteredImplementation = {
  id: 'builtin.memory_forget',
  description:
    '删除记忆：按 id、按人（跨会话）、按群或当前作用域全部；也可压缩墓碑。删除立即不可检索，墓碑只留标识。属于敏感操作，每次调用都要单独授权。',
  permissions: permissionsOf('builtin.memory_forget'),
  async run(args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const scope = scopeOf(ctx);

    if (args['compact'] === true) {
      const dropped = compactMemory(data);
      saveMemory(ctx, data);
      return { text: `已压缩索引：清掉 ${dropped} 条墓碑。` };
    }

    const id = argText(args['id']);
    if (id !== '') {
      const record = data.records.find((item) => item.id === id);
      if (record === undefined) return { text: `没有找到记忆 [${id}]。`, failed: true };
      if (!canTouch(record, scope, now)) {
        return { text: `记忆 [${id}] 不在当前作用域可见范围：不删别人的档案。`, failed: true };
      }
      deleteMemory(data, id, now);
      saveMemory(ctx, data);
      return { text: `已忘掉 [${id}]：正文已删除，墓碑保留，不可再检索。` };
    }

    const person = currentPersonOf(ctx.speakerIds, args['person']);
    if (person !== '') {
      if (scope.work) {
        return { text: '工作场景只处理群级记忆：按人删除请回到私人会话。', failed: true };
      }
      const count = deletePerson(data, person, now);
      saveMemory(ctx, data);
      return { text: `已删掉 ${person} 的 ${count} 条记忆（跨会话、跨群）：不可再检索，墓碑保留。` };
    }

    if (args['group'] !== undefined) {
      const canonical = currentGroupOf(ctx.senderKeys, args['group']);
      const count = deleteGroup(data, canonical, now);
      saveMemory(ctx, data);
      return { text: `已删掉群 ${canonical} 的 ${count} 条记忆：不可再检索，墓碑保留。` };
    }

    if (args['all'] === true) {
      const doomed = data.records
        .filter((record) => inMemoryScope(record, scope, now))
        .map((record) => record.id);
      for (const item of doomed) deleteMemory(data, item, now);
      saveMemory(ctx, data);
      return {
        text: `已删掉当前作用域可见的 ${doomed.length} 条记忆（私聊按人跨会话；群聊是本群群级 + 当前发言人；工作场景只有群级）：不可再检索，墓碑保留。`,
      };
    }

    throw new ImplementationArgError('id、person、group、all、compact 至少给一个');
  },
};

/** 本模块绑定的全部实现；registry 按 id 汇总。 */
export const MEMORY_IMPLEMENTATIONS: readonly RegisteredImplementation[] = [
  MEMORY_REMEMBER,
  MEMORY_RECALL,
  MEMORY_INSPECT,
  MEMORY_STATS,
  MEMORY_FORGET,
];
