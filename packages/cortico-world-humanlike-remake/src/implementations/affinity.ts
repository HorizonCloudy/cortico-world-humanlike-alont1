/**
 * 交情（affinity）预审实现：按人、按群记住称呼、偏好与关系档位。
 *
 * 从旧 src/modules/affinity 移植的核心语义（不 import 根 src）：
 * - 分数 0–100，落在哪一档就按哪一档说话；
 * - 记录里带称呼、印象标签、雷点与最近一次变动；
 * - 群有群自己的氛围卡，不拿个人的私聊画像冒充群印象。
 *
 * 身份与作用域（本票收紧）：
 * - person 只接受当前会话里实际发言人的稳定 id（ctx.speakerIds），group 只接受当前会话的群键；
 *   引用文本、昵称、别处的人都不算身份，同名者靠 id 区分、不合并。
 * - A 级权限的范围是单个会话：读也只针对当前会话能确定的人与群，别处的人与群查不到；
 *   同一个人在不同会话里按同一个稳定 id 延续档案（身份是同一个，不是跨会话借用）。
 * - 时间一律取 ctx.now（宿主时钟），不读系统时钟；不记录无法真正累加的计数。
 *
 * 精简掉的部分：自动从事件库扫消息计分（本模块不观察、不采集口风）、
 * 情绪半衰期、favored 固定分、面板养成台。分数只由模型显式调用 update 调整。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../registry.ts';
import {
  ImplementationArgError,
  arrayField,
  clamp,
  clampText,
  currentGroupOf,
  currentPersonOf,
  loadState,
  nowOf,
  numberField,
  permissionsOf,
  recordOf,
  round1,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'bonds';
const STATE_VERSION = 1;
const MIN_SCORE = 0;
const MAX_SCORE = 100;

interface PersonRecord {
  score: number;
  callAs?: string;
  note?: string;
  avoid?: string;
  tags?: string[];
  firstAt: string;
  lastAt: string;
}

interface GroupRecord {
  name?: string;
  note?: string;
  updatedAt: string;
}

interface AffinityData {
  version: 1;
  people: Record<string, PersonRecord>;
  groups: Record<string, GroupRecord>;
}

/**
 * 关系档位：从高到低声明，阈值与旧实现的默认档位表一致。
 * tierOf 直接按声明顺序找第一档，不再每次排序。
 */
const TIERS: ReadonlyArray<{ readonly min: number; readonly name: string; readonly say: string }> = [
  { min: 80, name: '好朋友', say: '很亲近，可以主动关心、开玩笑，也可以直说自己的事' },
  { min: 55, name: '朋友', say: '关系很好，聊天轻松自然，愿意帮忙' },
  { min: 35, name: '熟人', say: '比较熟了，能接梗玩笑，也保持分寸' },
  { min: 15, name: '眼熟', say: '算认识，礼貌友好地接话' },
  { min: 0, name: '陌生', say: '还不太熟，客气简短，不套近乎，私人问题轻轻带过' },
];

function tierOf(score: number): { readonly name: string; readonly say: string } {
  return TIERS.find((tier) => score >= tier.min) ?? TIERS[TIERS.length - 1]!;
}

const emptyData = (): AffinityData => ({ version: STATE_VERSION, people: {}, groups: {} });

function load(ctx: ImplementationContext): AffinityData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  const data = emptyData();
  for (const [id, value] of Object.entries(recordOf(record['people']) ?? {})) {
    const item = recordOf(value);
    const score = item === undefined ? undefined : numberField(item, 'score');
    if (item === undefined || score === undefined) continue;
    const callAs = stringField(item, 'callAs');
    const note = stringField(item, 'note');
    const avoid = stringField(item, 'avoid');
    const tags = arrayField(item, 'tags').filter((tag): tag is string => typeof tag === 'string').slice(0, 6);
    data.people[id] = {
      score: clamp(round1(score), MIN_SCORE, MAX_SCORE),
      ...(callAs === undefined ? {} : { callAs }),
      ...(note === undefined ? {} : { note }),
      ...(avoid === undefined ? {} : { avoid }),
      ...(tags.length === 0 ? {} : { tags }),
      firstAt: stringField(item, 'firstAt') ?? '',
      lastAt: stringField(item, 'lastAt') ?? '',
    };
  }
  for (const [id, value] of Object.entries(recordOf(record['groups']) ?? {})) {
    const item = recordOf(value);
    if (item === undefined) continue;
    const name = stringField(item, 'name');
    const note = stringField(item, 'note');
    data.groups[id] = {
      ...(name === undefined ? {} : { name }),
      ...(note === undefined ? {} : { note }),
      updatedAt: stringField(item, 'updatedAt') ?? '',
    };
  }
  return data;
}

function requireTarget(person: string, group: string): void {
  if (person === '' && group === '') {
    throw new ImplementationArgError('person 或 group 至少给一个');
  }
}

function personLine(id: string, record: PersonRecord): string {
  const tier = tierOf(record.score);
  const extras = [
    record.callAs === undefined ? '' : `称呼「${record.callAs}」`,
    record.tags !== undefined && record.tags.length > 0 ? `印象：${record.tags.join('、')}` : '',
    record.avoid === undefined ? '' : `别踩：${record.avoid}`,
    record.note === undefined ? '' : `上次记的：${record.note}`,
  ].filter((part) => part !== '');
  return (
    `${id}：好感 ${record.score}/100，档位「${tier.name}」——${tier.say}。` +
    (extras.length > 0 ? `\n${extras.join('；')}。` : '')
  );
}

export const AFFINITY_LOOKUP: RegisteredImplementation = {
  id: 'builtin.affinity_lookup',
  description:
    '查当前会话里一个人或一个群在本地记下的交情：称呼、偏好、印象与关系档位。只读本地状态，不联网、不跨会话。',
  permissions: permissionsOf('builtin.affinity_lookup'),
  async run(args, ctx): Promise<ImplementationResult> {
    // 身份只从当前会话取：引用文本或昵称不是身份。
    const person = currentPersonOf(ctx.speakerIds, args['person']);
    const group = currentGroupOf(ctx.senderKeys, args['group']);
    requireTarget(person, group);
    const data = load(ctx);
    const lines: string[] = [];
    if (person !== '') {
      const record = data.people[person];
      lines.push(
        record === undefined
          ? `还没有 ${person} 的交情记录：就按第一次聊来，不假装记得。`
          : personLine(person, record),
      );
    }
    if (group !== '') {
      const record = data.groups[group];
      lines.push(
        record === undefined
          ? `还没有群 ${group} 的印象记录：不把任何人的私聊画像带进群里。`
          : `群 ${group}${record.name === undefined ? '' : `（${record.name}）`}：${
              record.note ?? '还没有写下印象'
            }${record.updatedAt === '' ? '' : `（更新于 ${record.updatedAt}）`}。`,
      );
    }
    return { text: lines.join('\n') };
  },
};

export const AFFINITY_UPDATE: RegisteredImplementation = {
  id: 'builtin.affinity_update',
  description:
    '更新当前会话里一个人或一个群的交情档案：调整好感分，或记下称呼、印象、雷点与群氛围。写成功才回「记下了」。',
  permissions: permissionsOf('builtin.affinity_update'),
  async run(args, ctx): Promise<ImplementationResult> {
    const person = currentPersonOf(ctx.speakerIds, args['person']);
    const group = currentGroupOf(ctx.senderKeys, args['group']);
    requireTarget(person, group);
    const delta = args['delta'];
    if (delta !== undefined && (typeof delta !== 'number' || !Number.isFinite(delta))) {
      throw new ImplementationArgError('delta 必须是有限数字');
    }
    const callAs = clampText(
      typeof args['callAs'] === 'string' ? args['callAs'] : '',
      12,
    );
    const note = clampText(typeof args['note'] === 'string' ? args['note'] : '', 24);
    const avoid = clampText(typeof args['avoid'] === 'string' ? args['avoid'] : '', 24);
    const rawTags = args['tags'];
    if (rawTags !== undefined && !Array.isArray(rawTags)) {
      throw new ImplementationArgError('tags 必须是字符串数组');
    }
    const tags = Array.isArray(rawTags)
      ? [...new Set(rawTags.map((tag) => clampText(String(tag), 12)).filter((tag) => tag !== ''))].slice(0, 6)
      : undefined;

    const data = load(ctx);
    // 时间是宿主给的调用时刻，不读系统时钟（单测用固定时钟断言）。
    const stamp = nowOf(ctx.now).toISOString();
    const lines: string[] = [];

    if (person !== '') {
      const existing = data.people[person];
      const record: PersonRecord = existing ?? {
        score: 0,
        firstAt: stamp,
        lastAt: stamp,
      };
      if (typeof delta === 'number') record.score = clamp(round1(record.score + delta), MIN_SCORE, MAX_SCORE);
      if (callAs !== '') record.callAs = callAs;
      if (note !== '') record.note = note;
      if (avoid !== '') record.avoid = avoid;
      if (tags !== undefined && tags.length > 0) record.tags = tags;
      record.lastAt = stamp;
      data.people[person] = record;
      lines.push(`记下了：${personLine(person, record)}`);
    }

    if (group !== '') {
      const record: GroupRecord = data.groups[group] ?? { updatedAt: stamp };
      const groupName = clampText(typeof args['groupName'] === 'string' ? args['groupName'] : '', 24);
      const groupNote = clampText(typeof args['groupNote'] === 'string' ? args['groupNote'] : '', 60);
      if (groupName !== '') record.name = groupName;
      if (groupNote !== '') record.note = groupNote;
      record.updatedAt = stamp;
      data.groups[group] = record;
      lines.push(`记下了群 ${group} 的印象${record.note === undefined ? '' : `：${record.note}`}。`);
    }

    // 先写盘，再回成功文案：写不进去时调用方只会看到失败/结果未知，不会听到「记下了」。
    saveState(ctx, STATE_NAME, data);
    return { text: lines.join('\n') };
  },
};
