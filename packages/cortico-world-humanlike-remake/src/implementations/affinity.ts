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
  PersonProfile,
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
  versionedRecord,
} from './shared.ts';
import { decideEntry, moduleScopeOf, parsedScopeAxes, type ModuleScope } from './scope-bridge.ts';
import type { ScopeAxes, ScopeDescriptor } from 'humanlike-playbook-schema';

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
  /** 数据作用域的轴；旧档没有时按 personId 映射（private:<人> + subject）。 */
  scope?: ScopeAxes;
}

interface GroupRecord {
  name?: string;
  note?: string;
  updatedAt: string;
  /** 数据作用域的轴；旧档没有时按群键映射。 */
  scope?: ScopeAxes;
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

/** 一份人物记录的清洗；分数缺失的坏记录当不存在（旧档兼容）。 */
function personRecordOf(value: unknown): PersonRecord | undefined {
  const item = recordOf(value);
  const score = item === undefined ? undefined : numberField(item, 'score');
  if (item === undefined || score === undefined) return undefined;
  const callAs = stringField(item, 'callAs');
  const note = stringField(item, 'note');
  const avoid = stringField(item, 'avoid');
  const tags = arrayField(item, 'tags').filter((tag): tag is string => typeof tag === 'string').slice(0, 6);
  return {
    score: clamp(round1(score), MIN_SCORE, MAX_SCORE),
    ...(callAs === undefined ? {} : { callAs }),
    ...(note === undefined ? {} : { note }),
    ...(avoid === undefined ? {} : { avoid }),
    ...(tags.length === 0 ? {} : { tags }),
    firstAt: stringField(item, 'firstAt') ?? '',
    lastAt: stringField(item, 'lastAt') ?? '',
    ...(parsedScopeAxes(item['scope']) === undefined ? {} : { scope: parsedScopeAxes(item['scope']) }),
  };
}

function load(ctx: ImplementationContext): AffinityData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  const data = emptyData();
  for (const [id, value] of Object.entries(recordOf(record['people']) ?? {})) {
    const person = personRecordOf(value);
    if (person !== undefined) data.people[id] = person;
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
      ...(parsedScopeAxes(item['scope']) === undefined ? {} : { scope: parsedScopeAxes(item['scope']) }),
    };
  }
  return data;
}

/** 当前调用的五词作用域：面板/管理面由调用方显式给 plane。 */
function affinityScopeOf(ctx: ImplementationContext): ModuleScope {
  return moduleScopeOf({
    ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
    sessionId: ctx.sessionId,
    senderKeys: ctx.senderKeys,
    speakerIds: ctx.speakerIds,
    triggers: ctx.triggers,
    now: nowOf(ctx.now).getTime(),
  });
}

/**
 * 一个人的交情档案的范围：本人私聊 + 主体。
 * 旧档只有 personId；这正是旧的可见性规则（只在本人私聊里出现），不是猜。
 * 单独 person（没有位置）只在管理面合法，由共享包的组合规则保证。
 */
export function personDataScopeOf(personId: string, pack: string): ScopeDescriptor {
  return { pack, location: { kind: 'private', id: personId }, subject: personId };
}

/** 一个群的交情档案的范围：群位置。 */
export function groupDataScopeOf(groupId: string, pack: string): ScopeDescriptor {
  const id = groupId.startsWith('group:') ? groupId.slice('group:'.length) : groupId;
  return { pack, location: { kind: 'group', id } };
}

function requireTarget(person: string, group: string): void {
  if (person === '' && group === '') {
    throw new ImplementationArgError('person 或 group 至少给一个');
  }
}

/**
 * 人物 id 归一化：去首尾空白、拒群/频道键、剥掉 private: 路由前缀。
 * 身份是「谁」，不是「从哪条路进来的」：裸账号键与 private: 前缀指的是同一个人，
 * 不归一化就会把 private:123456 与 123456 当成两份档案。
 */
export function personIdOf(raw: unknown): string {
  const id =
    typeof raw === 'number'
      ? Number.isSafeInteger(raw) && raw > 0
        ? String(raw)
        : ''
      : typeof raw === 'string'
        ? raw.trim()
        : '';
  if (id === '' || id === '0' || id.length > 128 || /[\r\n\0]/.test(id)) return '';
  if (id === '__proto__' || id === 'constructor' || id === 'prototype') return '';
  if (/^-?\d+(\.\d+)?$/.test(id)) {
    const n = Number(id);
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return '';
  }
  // 先剥路由前缀，再判群/频道：private:group:1 仍是群键，不能冒充一个人。
  const bare = id.replace(/^private:/i, '');
  if (/^(?:(?:qq|qqbot|qq-official)[.:])?(?:group|channel):/i.test(bare)) return '';
  return bare;
}

/**
 * 只读人物档案简报：给 learn 这类模块对照正本。
 * read 只读 affinity 自己的状态档；按 personId 归一化查（不是拿裸账号键直接查），
 * 同一 id 有多个写法时取第一份有内容的；没有记录或字段全空返回 null。
 */
export function personProfileOf(
  read: (name: string) => unknown,
  person: string,
): PersonProfile | null {
  const id = personIdOf(person);
  if (id === '') return null;
  const record = versionedRecord(read(STATE_NAME), STATE_VERSION);
  if (record === undefined) return null;
  for (const [key, value] of Object.entries(recordOf(record['people']) ?? {})) {
    if (personIdOf(key) !== id) continue;
    const personRecord = personRecordOf(value);
    if (personRecord === undefined) continue;
    const tags = (personRecord.tags ?? []).slice(0, 6);
    if (personRecord.callAs === undefined && personRecord.avoid === undefined && tags.length === 0) {
      continue;
    }
    return {
      ...(personRecord.callAs === undefined ? {} : { callAs: personRecord.callAs }),
      ...(personRecord.avoid === undefined ? {} : { avoid: personRecord.avoid }),
      tags,
    };
  }
  return null;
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
    const module = affinityScopeOf(ctx);
    const lines: string[] = [];
    if (person !== '') {
      const record = data.people[person];
      const readable =
        record !== undefined &&
        decideEntry(module, personDataScopeOf(person, module.pack), 'read').allowed;
      lines.push(
        record === undefined
          ? `还没有 ${person} 的交情记录：就按第一次聊来，不假装记得。`
          : readable
            ? personLine(person, record)
            : `${person} 的交情档案不在当前作用域：不读别人的档案。`,
      );
    }
    if (group !== '') {
      const record = data.groups[group];
      const readable =
        record !== undefined &&
        decideEntry(module, groupDataScopeOf(group, module.pack), 'read').allowed;
      lines.push(
        record === undefined
          ? `还没有群 ${group} 的印象记录：不把任何人的私聊画像带进群里。`
          : !readable
            ? `群 ${group} 的印象不在当前作用域：不读别的群的档案。`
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
    const module = affinityScopeOf(ctx);
    // 按人的写：只能写当前发言人自己的档案（群聊里也是本人），工作场景不写私人档案。
    // 读仍按私聊位置隔离（personDataScopeOf），这里不因写放宽读。
    if (person !== '' && (module.work || module.request.subject !== person)) {
      throw new ImplementationArgError('不能改这个人的交情档案：只能写当前发言人自己的，且不在工作场景');
    }
    if (group !== '' && !decideEntry(module, groupDataScopeOf(group, module.pack), 'write').allowed) {
      throw new ImplementationArgError('不能改这个群的交情档案：不在当前作用域');
    }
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
      record.scope = { location: { kind: 'private', id: person } };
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
      record.scope = { location: { kind: 'group', id: group.replace(/^group:/, '') } };
      data.groups[group] = record;
      lines.push(`记下了群 ${group} 的印象${record.note === undefined ? '' : `：${record.note}`}。`);
    }

    // 先写盘，再回成功文案：写不进去时调用方只会看到失败/结果未知，不会听到「记下了」。
    saveState(ctx, STATE_NAME, data);
    return { text: lines.join('\n') };
  },
};
