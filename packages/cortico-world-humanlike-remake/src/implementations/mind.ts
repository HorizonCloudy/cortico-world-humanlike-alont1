/**
 * 惦记（mind）预审实现：受托提醒。她替自己或对方记下一件事，到点再提起。
 *
 * 从旧 src/modules/mind 移植的核心语义（不 import 根 src）：
 * - 条目是「她自己写的一句话 + 为什么 + 可选到点时间」；
 * - 了结的进最近记录，不无限堆积；
 * - 上限存在，不把惦记变成待办清单。
 *
 * 本票收紧的部分：
 * - kind 区分自己的念头（own）与受托提醒（entrusted）：前者是自己想跟进的事，
 *   后者是答应了别人要提的事；回执与列表分开标注，不把两者说成一类。
 * - 一个任务只由一处调度：本模块是 mind 条目的唯一出处；到期提起只发生在 mind 挂载的
 *   轮次里（当轮附注），不另发主动联系；同一件事不要既登记 mind 又登记 proactive_intent。
 * - 到期不绕过权限：条目只是文字，到点也不会推送事件；读条目、登记、了结都要工具授权，
 *   授权不通过时模块根本不挂载。
 *
 * 精简掉的部分：后台定时推送、节奏/配额、跨模块素材、每日回顾。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../registry.ts';
import {
  ImplementationArgError,
  arrayField,
  clampText,
  loadState,
  nowOf,
  permissionsOf,
  recordOf,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'mind';
const STATE_VERSION = 1;
const MAX_ITEMS = 10;
const RECENT_CAP = 20;
const TEXT_MAX = 200;

/** 条目的来源：自己的念头，或受托提醒。 */
const KINDS = ['own', 'entrusted'] as const;
type Kind = (typeof KINDS)[number];

const KIND_LABEL: Readonly<Record<Kind, string>> = {
  own: '自己想着',
  entrusted: '受托提醒',
};

function kindOf(value: unknown): Kind | undefined {
  return KINDS.find((kind) => kind === value);
}

interface MindItem {
  id: string;
  text: string;
  kind: Kind;
  why?: string;
  dueAt?: string;
  doneAt?: string;
  outcome?: string;
  droppedAt?: string;
}

interface MindData {
  version: 1;
  items: MindItem[];
  recent: MindItem[];
  nextId: number;
}

const emptyData = (): MindData => ({ version: STATE_VERSION, items: [], recent: [], nextId: 1 });

function itemOf(value: unknown): MindItem | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const id = stringField(record, 'id');
  const text = stringField(record, 'text');
  if (id === undefined || text === undefined) return undefined;
  const why = stringField(record, 'why');
  const dueAt = stringField(record, 'dueAt');
  const doneAt = stringField(record, 'doneAt');
  const outcome = stringField(record, 'outcome');
  const droppedAt = stringField(record, 'droppedAt');
  return {
    id,
    text,
    // 旧档没有 kind：按受托提醒读，不猜成自己的念头。
    kind: kindOf(record['kind']) ?? 'entrusted',
    ...(why === undefined ? {} : { why }),
    ...(dueAt === undefined ? {} : { dueAt }),
    ...(doneAt === undefined ? {} : { doneAt }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(droppedAt === undefined ? {} : { droppedAt }),
  };
}

function load(ctx: ImplementationContext): MindData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  const nextId = record['nextId'];
  return {
    version: STATE_VERSION,
    items: arrayField(record, 'items').flatMap((item) => itemOf(item) ?? []),
    recent: arrayField(record, 'recent').flatMap((item) => itemOf(item) ?? []),
    nextId: typeof nextId === 'number' && nextId > 0 ? nextId : 1,
  };
}

function dueText(item: MindItem, now: Date): string {
  if (item.dueAt === undefined) return '没定时间';
  const due = Date.parse(item.dueAt);
  if (!Number.isFinite(due)) return `到点时间不明（${item.dueAt}）`;
  if (due <= now.getTime()) return '已到点';
  const minutes = Math.round((due - now.getTime()) / 60_000);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} 小时后` : `${Math.round(hours / 24)} 天后`;
}

const kindTag = (item: MindItem): string => `〔${KIND_LABEL[item.kind]}〕`;

export const MIND_LIST: RegisteredImplementation = {
  id: 'builtin.mind_list',
  description: '看她手上还惦记着什么（含来源与到点时间），以及最近了结的几件。只读本地状态。',
  permissions: permissionsOf('builtin.mind_list'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const data = load(ctx);
    const now = nowOf(ctx.now);
    const head =
      data.items.length === 0
        ? '（手上没有惦记的事。）'
        : data.items
            .map(
              (item) =>
                `- [${item.id}]${kindTag(item)} ${item.text}　${dueText(item, now)}${item.why === undefined ? '' : `　（因为：${item.why}）`}`,
            )
            .join('\n');
    const recent =
      data.recent.length === 0
        ? ''
        : `\n最近了结的：\n${data.recent
            .slice(0, 5)
            .map((item) => {
              const how =
                item.doneAt !== undefined
                  ? `做完了${item.outcome === undefined ? '' : `：${item.outcome}`}`
                  : item.droppedAt !== undefined
                    ? '放下了'
                    : '状态不明';
              return `- [${item.id}]${kindTag(item)} ${item.text} → ${how}`;
            })
            .join('\n')}`;
    return { text: `还惦记着的（${data.items.length}/${MAX_ITEMS}）：\n${head}${recent}` };
  },
};

export const MIND_REGISTER: RegisteredImplementation = {
  id: 'builtin.mind_register',
  description:
    '登记一件要惦记的事（内容、来源是自己的念头还是受托、原因、可选到点时间）。只有写盘成功才回「记好了」；不排满日程。',
  permissions: permissionsOf('builtin.mind_register'),
  async run(args, ctx): Promise<ImplementationResult> {
    const text = clampText(typeof args['text'] === 'string' ? args['text'] : '', TEXT_MAX);
    const why = clampText(typeof args['why'] === 'string' ? args['why'] : '', TEXT_MAX);
    const rawDue = typeof args['dueAt'] === 'string' ? args['dueAt'] : '';
    const rawKind = args['kind'];
    if (rawKind !== undefined && kindOf(rawKind) === undefined) {
      throw new ImplementationArgError('kind 只能是 own（自己的念头）或 entrusted（受托提醒）');
    }
    if (text === '') throw new ImplementationArgError('text 不能为空——要记的是哪件事');
    if (rawDue !== '' && !Number.isFinite(Date.parse(rawDue))) {
      throw new ImplementationArgError('dueAt 必须是可解析的时间（ISO 字符串）');
    }

    const data = load(ctx);
    if (data.items.length >= MAX_ITEMS) {
      return {
        text: `已经惦记着 ${data.items.length} 件了（上限 ${MAX_ITEMS}）。先了结一件，或者别记。`,
        failed: true,
      };
    }
    // 同一件事重复登记只占一份：不把一个任务拆成多条，也不由两处各调度一次。
    if (data.items.some((item) => item.text === text)) {
      return { text: `已经在惦记着「${text}」了：同一件事只登记一次，不重复排队。`, failed: true };
    }
    const item: MindItem = {
      id: `m${data.nextId++}`,
      text,
      // 缺省按受托提醒：这个工具最常见的用法是「帮我记着」。
      kind: kindOf(rawKind) ?? 'entrusted',
      ...(why === '' ? {} : { why }),
      ...(rawDue === '' ? {} : { dueAt: new Date(rawDue).toISOString() }),
    };
    data.items.push(item);
    // 先落盘再回话：没写成功就绝不说「记好了」。
    saveState(ctx, STATE_NAME, data);
    return {
      text:
        `记好了 [${item.id}]（${KIND_LABEL[item.kind]}）：${item.text}` +
        (item.dueAt === undefined
          ? '\n没定时间：挂在 mind_list 里，想起来自己看。'
          : `\n到点时间：${item.dueAt}。到点我会在正常对话里提一次，不另外发消息；做不做那时候再说。`),
    };
  },
};

export const MIND_RESOLVE: RegisteredImplementation = {
  id: 'builtin.mind_resolve',
  description: '了结一件惦记的事：做完了（可留一句结果）或放下。写成功才回「了了/放下了」。',
  permissions: permissionsOf('builtin.mind_resolve'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawId = (typeof args['id'] === 'string' ? args['id'] : '').trim().replace(/^\[|\]$/g, '');
    const outcome = clampText(typeof args['outcome'] === 'string' ? args['outcome'] : '', TEXT_MAX);
    const drop = args['drop'] === true;
    if (rawId === '') throw new ImplementationArgError('id 不能为空（形如 m1）');
    const data = load(ctx);
    const item = data.items.find((entry) => entry.id === rawId);
    if (item === undefined) {
      return { text: `没有编号 ${rawId} 这一条：用 mind_list 看现有编号。`, failed: true };
    }
    const stamp = nowOf(ctx.now).toISOString();
    if (drop) item.droppedAt = stamp;
    else {
      item.doneAt = stamp;
      if (outcome !== '') item.outcome = outcome;
    }
    data.items = data.items.filter((entry) => entry.id !== item.id);
    data.recent = [item, ...data.recent].slice(0, RECENT_CAP);
    saveState(ctx, STATE_NAME, data);
    return {
      text: drop
        ? `放下了 [${item.id}]：${item.text}`
        : `了了 [${item.id}]：${item.text}${outcome === '' ? '' : `\n记了一句：${outcome}`}`,
    };
  },
};
