/**
 * humanlike-emotion 的四个工具与当轮附注提供者。
 *
 * - emotion_now：看她此刻的八轴与对当前人的感受（只读）。
 * - emotion_feel：拨一下自己的情绪，并写下归因（为什么起、谁引起、哪条证据）。
 * - emotion_recall：在当前作用域里回捞情绪记忆，或按人/按群导出 JSON。
 * - emotion_forget：按 id / 按人 / 当前作用域全部删除（C 级，每次单独确认）。
 *
 * 身份与作用域只从当轮事实取（ctx.senderKeys / ctx.speakerIds / ctx.triggers），
 * 不接受模型自报的名字。按人的感受与情绪记忆只在本人私聊里读写；
 * 群聊只有群级情绪记忆，不把任何人的私聊内容带进群。
 * 与 affinity 完全分开：这里不读也不写交情分。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
  TurnNoteContext,
  TurnNoteDecision,
} from '../../registry.ts';
import { activeAxes, axisSpecOf, band, decayedValue, snapshotAxes } from '../axes.ts';
import { messageOf } from '../../util.ts';
import { deletionRefusals } from '../../data-plane.ts';
import { axesOfScope } from '../scope-bridge.ts';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';
import {
  ImplementationArgError,
  argText,
  clamp,
  clampText,
  currentPersonOf,
  nowOf,
  permissionsOf,
  sceneAllows,
  sceneOf,
} from '../shared.ts';
import { regulate, renderEmotionNote, emotionScopeOf } from './note.ts';
import {
  deleteMemory,
  deletePersonEmotion,
  describeAxes,
  exportBundle,
  loadEmotion,
  memoriesInScope,
  memoryDataScopeOf,
  memoryInScope,
  personDataScopeOf,
  personVisible,
  rankMemories,
  requireEmotion,
  retentionDaysOf,
  saveEmotion,
  sweepRetention,
  tokenizeEmotion,
  trimMemories,
  trimPeople,
  type EmotionScope,
} from './store.ts';
import {
  AXIS_KEYS,
  EMOTION_EVIDENCE_MAX,
  EMOTION_RECALL_K,
  EMOTION_RECALL_MAX,
  EMOTION_REGULATION_CAP,
  EMOTION_WHY_MAX,
  type EmotionMemory,
} from './types.ts';

/* ── 共用 ────────────────────────────────────────────────────── */

function scopeOf(ctx: ImplementationContext): EmotionScope {
  return emotionScopeOf(
    ctx.senderKeys,
    ctx.speakerIds,
    ctx.triggers,
    ctx.sessionId,
    sceneOf(ctx.panel?.('emotion.scene')),
    {
      ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
      now: nowOf(ctx.now).getTime(),
      retentionDays: retentionFrom(ctx),
    },
  );
}

/** 这次事件的落档范围：按人 → 私聊位置 + 主体；群 → 群级；否则只留当前会话。 */
function eventDataScopeOf(scope: EmotionScope, person: string): ScopeDescriptor {
  const pack = scope.module.pack;
  if (person !== '') {
    return { pack, location: { kind: 'private', id: person }, subject: person };
  }
  const location = scope.module.request.location;
  if (location !== undefined) return { pack, location };
  return {
    pack,
    ...(scope.module.request.session === undefined ? {} : { session: scope.module.request.session }),
  };
}

/** 删除后的级联：墓碑 + 回执/主动联系历史脱敏；失败只说明原因，不回滚删除。 */
function cascadeDelete(
  ctx: ImplementationContext,
  scope: EmotionScope,
  memories: readonly EmotionMemory[],
  extra: { readonly person?: string; readonly group?: string },
): string {
  const deletion = ctx.dataPlane?.deletion;
  if (deletion === undefined || memories.length === 0) return '';
  try {
    const refusals = deletionRefusals(
      deletion.onDelete({
        records: memories.map((memory) => ({
          id: memory.id,
          text: `${memory.why} ${memory.evidence ?? ''}`.trim() || memory.label,
          scope: memoryDataScopeOf(memory, scope.module.pack),
        })),
        scope: scope.module.request,
        ...extra,
      }),
    );
    return refusals === undefined ? '' : `（删除已生效，但级联没做完：${refusals}）`;
  } catch (error) {
    return `（删除已生效，但墓碑/级联脱敏失败：${messageOf(error)}）`;
  }
}

function retentionFrom(ctx: ImplementationContext): number {
  return retentionDaysOf(ctx.panel?.('emotion.retentionDays'));
}

/** 数值参数：类型不对或越界都是参数错误，不静默夹取。 */
function numberArg(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ImplementationArgError(`${name} 必须是数字`);
  }
  if (value < min || value > max) {
    throw new ImplementationArgError(`${name} 必须在 ${min}–${max} 之间`);
  }
  return value;
}

function integerArg(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ImplementationArgError(`${name} 必须是整数`);
  }
  if (value < min || value > max) {
    throw new ImplementationArgError(`${name} 必须在 ${min}–${max} 之间`);
  }
  return value;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/** 记忆的短行：日期、标签、归因；不带任何数值分数。 */
function memoryLine(memory: EmotionMemory, timezone: string | undefined): string {
  const date = new Date(memory.at);
  const stamp = Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone ?? 'UTC',
        month: '2-digit',
        day: '2-digit',
      }).format(date)
    : '--';
  const why = memory.why === '' ? '' : `；因为：${memory.why}`;
  const who = memory.who === undefined ? '' : `；是谁：${memory.who}`;
  const evidence = memory.evidence === undefined ? '' : `；依据：${memory.evidence}`;
  return `- [${memory.id}] ${stamp} ${memory.label}${why}${who}${evidence}`;
}

/* ── now ────────────────────────────────────────────────────── */

export const EMOTION_NOW: RegisteredImplementation = {
  id: 'builtin.emotion_now',
  description:
    '看她此刻的八轴情绪与对当前对话对象的感受（哪几条明显、各是什么感觉）。只读她自己的状态，不替别人判断感受，不报数值。',
  permissions: permissionsOf('builtin.emotion_now'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const archive = requireEmotion(ctx.state);
    const data = archive.data;
    const now = nowOf(ctx.now).getTime();
    const scope = scopeOf(ctx);
    const selfValues = snapshotAxes(data.self, now);
    const selfActive = activeAxes(selfValues);
    const lines: string[] = [];
    lines.push(
      selfActive.length === 0
        ? '此刻情绪：平稳，没有哪条明显起来。'
        : `此刻情绪：${describeAxes(selfActive)}。`,
    );
    const top = selfActive[0];
    if (top !== undefined) lines.push(`最明显的是${top.label}：${top.up}。`);

    if (scope.person !== undefined && personVisible(scope, scope.person)) {
      const person = data.people[scope.person];
      const personActive = person === undefined ? [] : activeAxes(snapshotAxes(person.axes, now));
      lines.push(
        personActive.length === 0
          ? `对 ${scope.person} 的感受：平静，还没有明显起伏（只是你自己的感受）。`
          : `对 ${scope.person} 的感受：${describeAxes(personActive, 3)}（只是你自己的感受，与交情分无关）。`,
      );
    }

    const regulation = regulate(selfValues);
    if (regulation.strategy !== 'none') {
      lines.push(`此刻的调节：${regulation.label}（${regulation.line}）`);
    }

    const latest = memoriesInScope(data, scope, now, retentionFrom(ctx))[0];
    if (latest !== undefined) {
      const bits = [
        latest.why === '' ? '' : `因为：${latest.why}`,
        latest.who === undefined ? '' : `是谁：${latest.who}`,
        latest.evidence === undefined ? '' : `依据：${latest.evidence}`,
      ].filter((bit) => bit !== '');
      lines.push(`最近一次拨动：${latest.label}${bits.length === 0 ? '' : `（${bits.join('；')}）`}。`);
    }
    lines.push('这些只描述你自己的状态、只调节你自己的表达；不替别人判断感受，也会自己慢慢淡下去。');
    if (archive.discarded !== undefined) lines.push(`（旧档已丢弃：${archive.discarded}）`);
    return { text: lines.join('\n') };
  },
};

/* ── feel ────────────────────────────────────────────────────── */

export const EMOTION_FEEL: RegisteredImplementation = {
  id: 'builtin.emotion_feel',
  description:
    '拨一下自己的八轴情绪之一（delta 正数加、负数减），并写下归因：为什么起（why）、谁引起（person，只限当前私聊对象；没有明确指向就不填）、哪条证据（evidence）。只改她自己的状态与感受，不评价别人，不动交情分。',
  permissions: permissionsOf('builtin.emotion_feel'),
  async run(args, ctx): Promise<ImplementationResult> {
    const axisKey = argText(args['axis']);
    const axis = axisSpecOf(axisKey);
    if (axis === undefined) {
      throw new ImplementationArgError(`axis 只能是 ${AXIS_KEYS.join('、')}`);
    }
    const delta = numberArg(args['delta'], 'delta', -1, 1, 0.2);
    const why = clampText(typeof args['why'] === 'string' ? args['why'] : '', EMOTION_WHY_MAX);
    const evidence = clampText(
      typeof args['evidence'] === 'string' ? args['evidence'] : '',
      EMOTION_EVIDENCE_MAX,
    );
    const scope = scopeOf(ctx);
    const requestedPerson = argText(args['person']);
    let person = '';
    if (requestedPerson !== '') {
      if (scope.channel !== 'private') {
        throw new ImplementationArgError(
          'person 只在本人私聊里可用：群聊不写按人的情绪记忆，只记群级',
        );
      }
      person = currentPersonOf(ctx.speakerIds, requestedPerson, 'person');
      // 写路径与读路径同宽：读的时候 personVisible 要求「本人私聊、非工作场景、
      // 且是这一批唯一的发言人」。写不进去的档案，读了也永远看不到。
      if (!personVisible(scope, person)) {
        throw new ImplementationArgError(
          'person 只能是当前私聊对象：工作场景或一批里有多个发言人时，不写按人的感受',
        );
      }
    }
    // 不自动把私聊里的情绪算到对方头上：只有显式 person 才按人记录。

    if (delta === 0) {
      // 不改轴值就不写档案：不刷新衰减起点、不加样本、不留记忆。
      return {
        text: `没有拨动${axis.label}：delta 为 0，情绪值与衰减起点都不变，也没有写记录。`,
      };
    }

    const now = nowOf(ctx.now).getTime();
    const archive = requireEmotion(ctx.state);
    const data = archive.data;
    const retention = retentionFrom(ctx);
    const swept = sweepRetention(data, now, retention);

    // 拨动前先按半衰期算到此刻，再叠加。
    const current = decayedValue(axis, data.self[axis.key], now);
    data.self[axis.key] = { value: clamp(current + delta, 0, 1), at: now };

    let personLine = '';
    if (person !== '') {
      const record = data.people[person] ?? { id: person, at: now, samples: 0, axes: {} };
      // 新记录写五词轴；旧记录没有轴时保持 undefined，读路径按 personId 映射。
      record.scope = axesOfScope(personDataScopeOf({ id: person }, scope.module.pack));
      const personCurrent = decayedValue(axis, record.axes[axis.key], now);
      record.axes[axis.key] = { value: clamp(personCurrent + delta, 0, 1), at: now };
      record.at = now;
      record.samples += 1;
      if (why !== '') record.lastWhy = why;
      data.people[person] = record;
      trimPeople(data);
      personLine = `\n对 ${person} 的感受也记下了：只是你自己的感受，不动交情分。`;
    }

    const regulation = regulate(snapshotAxes(data.self, now));
    if (regulation.strategy !== 'none') {
      data.regulationLog.push({ at: now, strategy: regulation.strategy, intensity: regulation.intensity });
      data.regulationLog = data.regulationLog.slice(-EMOTION_REGULATION_CAP);
    }

    // 归因摘要进记忆：快照用被拨动的那份（按人时是该人的感受），没有显式原因也照样记下这次事件。
    const source = person === '' ? data.self : data.people[person]!.axes;
    const active = activeAxes(snapshotAxes(source, now));
    const memory: EmotionMemory = {
      id: `e${data.nextId}`,
      at: now,
      channel: scope.conversationKey,
      scope: axesOfScope(eventDataScopeOf(scope, person)),
      ...(person === '' ? {} : { personId: person }),
      ...(scope.group === undefined ? {} : { groupId: scope.group }),
      label: active[0]?.label ?? axis.label,
      axis: axis.key,
      delta,
      axes: Object.fromEntries(active.slice(0, 4).map((item) => [item.key, round3(item.value)])),
      why,
      ...(person === '' ? {} : { who: person }),
      ...(evidence === '' ? {} : { evidence }),
      salience: round3(clamp(active.reduce((sum, item) => sum + item.excess, 0), 0, 1)),
    };
    data.nextId += 1;
    data.memories.push(memory);
    const evicted = trimMemories(data);
    saveEmotion(ctx, data);

    const level = band(decayedValue(axis, data.self[axis.key], now), axis.base);
    const notes = [
      swept.memories > 0 ? `（顺带清理了 ${swept.memories} 条超期情绪记忆）` : '',
      evicted > 0 ? `（超过上限，淘汰了 ${evicted} 条最老的）` : '',
      archive.discarded === undefined ? '' : `（旧档已丢弃：${archive.discarded}）`,
    ].join('');
    return {
      text:
        `拨了一下${axis.label}，现在是${level === '' ? '平稳' : level}` +
        `${why === '' ? '' : `（因为：${why}）`}。这只影响你自己的语气与篇幅，不给别人定性。${notes}${personLine}`,
    };
  },
};

/* ── recall ─────────────────────────────────────────────────── */

export const EMOTION_RECALL: RegisteredImplementation = {
  id: 'builtin.emotion_recall',
  description:
    '在当前作用域里按关键词回捞你自己的情绪记忆（近因与显著度加权），或 export: true 导出当前人/群的全部情绪档案 JSON。不读别人的档案，不跨人检索，零模型零联网。',
  permissions: permissionsOf('builtin.emotion_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const scope = scopeOf(ctx);
    const now = nowOf(ctx.now).getTime();
    const retention = retentionFrom(ctx);
    const archive = requireEmotion(ctx.state);
    const data = archive.data;

    if (args['export'] === true) {
      const bundle = exportBundle(data, scope, now, retention);
      return { text: JSON.stringify(bundle, null, 2) };
    }

    const query = argText(args['query']);
    if (query === '') throw new ImplementationArgError('query 不能为空（只导出就传 export: true）');
    if (tokenizeEmotion(query).length === 0) {
      return { text: 'query 里没有可检索的关键词：换一句具体的说法，不拿空查询凑结果。' };
    }
    const k = integerArg(args['k'], 'k', 1, EMOTION_RECALL_MAX, EMOTION_RECALL_K);
    const hits = rankMemories(memoriesInScope(data, scope, now, retention), query, k, now);
    if (hits.length === 0) {
      return { text: `没有找到相关的情绪记忆：不假装记得，也不编细节。${archive.discarded === undefined ? '' : `（旧档已丢弃：${archive.discarded}）`}` };
    }
    return {
      text: [
        `找到 ${hits.length} 条相关情绪记忆（只是你自己的感受，不是对别人的判断）：`,
        ...hits.map((memory) => memoryLine(memory, ctx.timezone)),
      ].join('\n'),
    };
  },
};

/* ── forget（C 级） ──────────────────────────────────────────── */

export const EMOTION_FORGET: RegisteredImplementation = {
  id: 'builtin.emotion_forget',
  description:
    '删除情绪数据（C 级，每次单独确认）：按 id 删一条、按人删这个人的全部感受与情绪记忆（只在本人私聊）、all 清空当前作用域。删除立即不可检索，墓碑只留标识。属于敏感操作，不可恢复。',
  permissions: permissionsOf('builtin.emotion_forget'),
  async run(args, ctx): Promise<ImplementationResult> {
    const scope = scopeOf(ctx);
    const now = nowOf(ctx.now).getTime();
    const retention = retentionFrom(ctx);
    const archive = requireEmotion(ctx.state);
    const data = archive.data;
    // 每个删除分支都先改内存、统一清理并落盘：收在一处，不各写一遍。
    const commit = (text: string, cascade = ''): ImplementationResult => {
      sweepRetention(data, now, retention);
      saveEmotion(ctx, data);
      return { text: `${text}${cascade}` };
    };

    if (args['all'] === true) {
      // 与 memory_forget 的 all 同口径：只删当前作用域可见的记录，不按人整档清。
      const visible = memoriesInScope(data, scope, now, retention);
      for (const memory of visible) deleteMemory(data, memory.id, now);
      const personDropped =
        scope.person !== undefined && personVisible(scope, scope.person)
          ? delete data.people[scope.person] !== undefined
          : false;
      const where =
        scope.channel === 'private'
          ? scope.person === undefined
            ? '当前私聊（发言人无法确定，只清会话可见部分）'
            : `${scope.person} 的私聊可见部分`
          : scope.channel === 'group'
            ? `群 ${scope.group ?? '（未知）'}`
            : `当前会话 ${scope.conversationKey}`;
      return commit(
        `已删除${where}的 ${visible.length} 条情绪记忆${personDropped ? '与该人的相处感受' : ''}：不可再检索，墓碑保留。`,
        cascadeDelete(ctx, scope, visible, {}),
      );
    }

    const id = argText(args['id']);
    if (id !== '') {
      const memory = data.memories.find((item) => item.id === id);
      if (memory === undefined) return { text: `没有找到情绪记忆 [${id}]。`, failed: true };
      if (!memoryInScope(memory, scope, now, retention)) {
        return { text: `情绪记忆 [${id}] 不在当前作用域可见范围：不删别人的档案。`, failed: true };
      }
      deleteMemory(data, id, now);
      return commit(
        `已删除 [${id}]：正文已删除，墓碑保留，不可再检索。`,
        cascadeDelete(ctx, scope, [memory], {
          ...(memory.personId === undefined ? {} : { person: memory.personId }),
          ...(memory.groupId === undefined ? {} : { group: memory.groupId }),
        }),
      );
    }

    const requestedPerson = argText(args['person']);
    if (requestedPerson !== '') {
      if (scope.channel !== 'private') {
        throw new ImplementationArgError('person 只在本人私聊里可用：群聊里不能删别人的情绪档案');
      }
      const person = currentPersonOf(ctx.speakerIds, requestedPerson, 'person');
      if (!personVisible(scope, person)) {
        throw new ImplementationArgError('只能删当前私聊对象的情绪档案');
      }
      const doomed = data.memories.filter((memory) => memory.personId === person);
      const count = deletePersonEmotion(data, person, now);
      return commit(
        `已删除 ${person} 的情绪档案：按人感受与 ${count} 条情绪记忆，不可再检索，墓碑保留。`,
        cascadeDelete(ctx, scope, doomed, { person }),
      );
    }

    throw new ImplementationArgError('id、person、all 至少给一个');
  },
};

/** 模块声明绑定的四个工具；registry 把它们并进实现表。 */
export const EMOTION_IMPLEMENTATIONS: readonly RegisteredImplementation[] = [
  EMOTION_NOW,
  EMOTION_FEEL,
  EMOTION_RECALL,
  EMOTION_FORGET,
];

/* ── 当轮附注 ────────────────────────────────────────────────── */

/**
 * 附注提供者：只读档案，按场景与作用域裁剪。
 *
 * 附注是旁路：坏档时跳过并标记（不打断当轮），工具路径仍由 requireEmotion 明确报错。
 * 场景与谈话种类不符（或 quiet）时连模块静态正文一起收掉；工作场景只收私人内容，
 * 静态的情绪说明保留。
 */
export function emotionTurnNote(
  ctx: TurnNoteContext,
): string | TurnNoteDecision | undefined {
  const scene = sceneOf(ctx.panel?.('emotion.scene'));
  const scope = emotionScopeOf(
    ctx.senderKeys,
    ctx.speakerIds,
    ctx.triggers,
    ctx.sessionKey,
    scene,
    {
      ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
      now: ctx.now.getTime(),
      retentionDays: retentionDaysOf(ctx.panel?.('emotion.retentionDays')),
    },
  );
  if (!sceneAllows(scene, scope.channel, scope.work)) {
    const mismatched =
      scene === 'quiet' ||
      (scene === 'group' && scope.channel !== 'group') ||
      (scene === 'private' && scope.channel !== 'private');
    return mismatched ? { suppressStatic: true } : undefined;
  }
  const archive = loadEmotion(ctx.state);
  if (archive.discarded !== undefined) {
    return `（情绪附注已跳过：${archive.discarded}）`;
  }
  return renderEmotionNote(archive.data, scope, {
    now: ctx.now.getTime(),
    latestText: ctx.latestText,
    timezone: ctx.timezone,
    ...(typeof ctx.panel?.('emotion.promptBudget') === 'number'
      ? { budget: ctx.panel?.('emotion.promptBudget') as number }
      : {}),
    ...(typeof ctx.panel?.('emotion.retentionDays') === 'number'
      ? { retentionDays: ctx.panel?.('emotion.retentionDays') as number }
      : {}),
  });
}
