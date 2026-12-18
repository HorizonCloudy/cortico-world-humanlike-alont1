/**
 * 共同经历（together）预审实现：按「会话 + 发言人」记住一起经历过的事与待续话头。
 *
 * 从旧 src/modules/together 移植的核心语义（不 import 根 src）：
 * - 经历只追加，不重写历史；
 * - 话头有开有结：还悬着的才提醒，结掉时留一句结果；
 * - 数据按作用域分开，别群的经历不串进来。
 *
 * 本票收紧的部分：
 * - 作用域键是结构化 JSON `[会话 id, 发言人 id]`，不用 `|` 拼接（组件里出现分隔符也不碰撞）；
 * - 发言人是当前会话里实际发言的人（ctx.speakerIds），不接受自报的名字；
 * - 每条记录带 kind：本人陈述（statement）、自己的承诺（promise）或猜测（guess），
 *   提醒时分开对待，不把猜测说成事实；
 * - 话头可以改期/修订原文（revise），不只追加或结案。
 *
 * 版本 2 起数据形状变化（scope 键、kind、去掉只写不读的字段）；旧版本档案不迁移，
 * 按空档处理，文件本身不删。
 *
 * 精简掉的部分：每日条数上限、自动过期标记、跨模块 favored 归属、
 * 前缀注入（这里只提供工具回执，正文提示词由包声明）。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../registry.ts';
import {
  ImplementationArgError,
  argText,
  arrayField,
  clampText,
  currentPersonOf,
  loadState,
  nowOf,
  permissionsOf,
  recordOf,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'threads';
const STATE_VERSION = 2;
const MOMENT_CAP = 50;
const THREAD_CAP = 30;
const TEXT_MAX = 200;
const RECALL_LIMIT = 10;

/** 一条记录的来源：本人陈述、自己的承诺或猜测。 */
const KINDS = ['statement', 'promise', 'guess'] as const;
type Kind = (typeof KINDS)[number];

const KIND_LABEL: Readonly<Record<Kind, string>> = {
  statement: '陈述',
  promise: '承诺',
  guess: '猜测',
};

function kindOf(value: unknown): Kind | undefined {
  return KINDS.find((kind) => kind === value);
}

interface Moment {
  at: string;
  text: string;
  kind?: Kind;
}

interface Thread {
  id: string;
  text: string;
  kind?: Kind;
  followAfter?: string;
  resolvedAt?: string;
  outcome?: string;
}

interface ScopeRecord {
  moments: Moment[];
  threads: Thread[];
}

interface TogetherData {
  version: 2;
  byScope: Record<string, ScopeRecord>;
  nextId: number;
}

const emptyData = (): TogetherData => ({ version: STATE_VERSION, byScope: {}, nextId: 1 });

function momentOf(value: unknown): Moment | undefined {
  const item = recordOf(value);
  const text = item === undefined ? undefined : stringField(item, 'text');
  if (item === undefined || text === undefined) return undefined;
  const kind = kindOf(item['kind']);
  return {
    at: stringField(item, 'at') ?? '',
    text,
    ...(kind === undefined ? {} : { kind }),
  };
}

function threadOf(value: unknown): Thread | undefined {
  const item = recordOf(value);
  if (item === undefined) return undefined;
  const id = stringField(item, 'id');
  const text = stringField(item, 'text');
  if (id === undefined || text === undefined) return undefined;
  const kind = kindOf(item['kind']);
  const followAfter = stringField(item, 'followAfter');
  const resolvedAt = stringField(item, 'resolvedAt');
  const outcome = stringField(item, 'outcome');
  return {
    id,
    text,
    ...(kind === undefined ? {} : { kind }),
    ...(followAfter === undefined ? {} : { followAfter }),
    ...(resolvedAt === undefined ? {} : { resolvedAt }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

function load(ctx: ImplementationContext): TogetherData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  const byScope: Record<string, ScopeRecord> = {};
  for (const [scope, value] of Object.entries(recordOf(record['byScope']) ?? {})) {
    const item = recordOf(value);
    if (item === undefined) continue;
    byScope[scope] = {
      moments: arrayField(item, 'moments').flatMap((moment) => momentOf(moment) ?? []),
      threads: arrayField(item, 'threads').flatMap((thread) => threadOf(thread) ?? []),
    };
  }
  const nextId = record['nextId'];
  return {
    version: STATE_VERSION,
    byScope,
    nextId: typeof nextId === 'number' && nextId > 0 ? nextId : 1,
  };
}

/**
 * 作用域：会话 id + 发言人 id，结构化编码。
 * 发言人必须能在当前会话里确定：显式参数要过 currentPersonOf；
 * 没给时只有恰好一个发言人才能推定，多个就要求指定，不随便挑一个。
 */
function scopeOf(ctx: ImplementationContext, speaker: string): string {
  const who =
    speaker !== ''
      ? speaker
      : ctx.speakerIds.size === 1
        ? [...ctx.speakerIds][0]!
        : undefined;
  if (who === undefined) {
    throw new ImplementationArgError('无法确定当前发言人：请用 speaker 指定本轮实际发言的人');
  }
  return JSON.stringify([ctx.sessionId, who]);
}

function scopeRecord(data: TogetherData, scope: string): ScopeRecord {
  const record = data.byScope[scope];
  if (record !== undefined) return record;
  const created: ScopeRecord = { moments: [], threads: [] };
  data.byScope[scope] = created;
  return created;
}

function ago(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '时间不明';
  const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000));
  if (minutes < 2) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  return days === 1 ? '昨天' : `${days} 天前`;
}

const kindTag = (kind: Kind | undefined): string =>
  kind === undefined ? '' : `〔${KIND_LABEL[kind]}〕`;

export const TOGETHER_RECALL: RegisteredImplementation = {
  id: 'builtin.together_recall',
  description:
    '读取当前会话里与这个发言人的共同经历和待续话头。只读本地状态，不跨会话；记录会标明是陈述、承诺还是猜测。',
  permissions: permissionsOf('builtin.together_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const speaker = currentPersonOf(ctx.speakerIds, args['speaker'], 'speaker');
    const rawLimit = args['limit'];
    if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit))) {
      throw new ImplementationArgError('limit 必须是整数');
    }
    const limit = typeof rawLimit === 'number' ? Math.min(50, Math.max(1, rawLimit)) : RECALL_LIMIT;
    const data = load(ctx);
    const scope = scopeOf(ctx, speaker);
    const record = data.byScope[scope];
    if (record === undefined || (record.moments.length === 0 && record.threads.length === 0)) {
      return { text: '这个会话里还没有记下的共同经历或话头：不要假装记得，也别编细节。' };
    }
    const now = nowOf(ctx.now);
    const moments = record.moments.slice(-limit).reverse();
    const open = record.threads.filter((thread) => thread.resolvedAt === undefined);
    // 最近结掉的话头带一句结果：结案后不再追问，但结果还能被引用。
    const resolved = record.threads
      .filter((thread) => thread.resolvedAt !== undefined)
      .slice(-3)
      .reverse();
    return {
      text: [
        `共同经历 ${record.moments.length} 条，待续话头 ${open.length} 个：`,
        ...moments.map((moment) => `- ${ago(moment.at, now)}${kindTag(moment.kind)}：${moment.text}`),
        ...open.slice(0, limit).map((thread) => {
          const due = thread.followAfter === undefined ? '' : `（约定 ${thread.followAfter} 之后可接）`;
          return `- 话头 [${thread.id}]${kindTag(thread.kind)}${due}：${thread.text}`;
        }),
        ...resolved.map(
          (thread) =>
            `- 已结 [${thread.id}]：${thread.text}${thread.outcome === undefined ? '' : ` → ${thread.outcome}`}`,
        ),
      ].join('\n'),
    };
  },
};

export const TOGETHER_NOTE: RegisteredImplementation = {
  id: 'builtin.together_note',
  description:
    '记一条共同经历或话头，改期/修订一个话头，或结掉它。按当前会话与发言人归档；写成功才回「记下了」。',
  permissions: permissionsOf('builtin.together_note'),
  async run(args, ctx): Promise<ImplementationResult> {
    const text = argText(args['text']);
    const resolveId = argText(args['resolve']);
    const reviseId = argText(args['revise']);
    const outcome = argText(args['outcome']);
    const followAfter = argText(args['followAfter']);
    const rawKind = args['kind'];
    if (rawKind !== undefined && kindOf(rawKind) === undefined) {
      throw new ImplementationArgError('kind 只能是 statement、promise 或 guess');
    }
    const kind = kindOf(rawKind);
    if (text === '' && resolveId === '' && reviseId === '') {
      throw new ImplementationArgError('text、resolve 或 revise 至少给一个');
    }
    if (followAfter !== '' && !Number.isFinite(Date.parse(followAfter))) {
      throw new ImplementationArgError('followAfter 必须是可解析的时间（ISO 字符串）');
    }
    // 统一存成规范 ISO：同一时刻的两种写法不能变成两个不同的约定。
    const followIso = followAfter === '' ? '' : new Date(followAfter).toISOString();

    const data = load(ctx);
    const scope = scopeOf(ctx, currentPersonOf(ctx.speakerIds, args['speaker'], 'speaker'));
    const record = scopeRecord(data, scope);
    const now = nowOf(ctx.now);
    const stamp = now.toISOString();

    if (resolveId !== '') {
      const thread = record.threads.find((item) => item.id === resolveId && item.resolvedAt === undefined);
      if (thread === undefined) {
        return { text: `没有编号 ${resolveId} 的待续话头：用 together_recall 看现有编号。`, failed: true };
      }
      thread.resolvedAt = stamp;
      if (outcome !== '') thread.outcome = clampText(outcome, TEXT_MAX);
      saveState(ctx, STATE_NAME, data);
      return { text: `这个话头结了 [${thread.id}]：${thread.text}${outcome === '' ? '' : `\n结果：${outcome}`}` };
    }

    if (reviseId !== '') {
      // 改期/修订的是已有话头：只改它的原文与约定时间，不另开一条，也不顺手结案。
      const thread = record.threads.find((item) => item.id === reviseId && item.resolvedAt === undefined);
      if (thread === undefined) {
        return { text: `没有编号 ${reviseId} 的待续话头：用 together_recall 看现有编号。`, failed: true };
      }
      if (text !== '') thread.text = clampText(text, TEXT_MAX);
      if (kind !== undefined) thread.kind = kind;
      if (args['followAfter'] !== undefined) {
        if (followIso === '') delete thread.followAfter;
        else thread.followAfter = followIso;
      }
      saveState(ctx, STATE_NAME, data);
      return {
        text: `改好了话头 [${thread.id}]：${thread.text}${
          thread.followAfter === undefined ? '' : `（${thread.followAfter} 之后可以接）`
        }`,
      };
    }

    const clean = clampText(text, TEXT_MAX);
    record.moments.push({ at: stamp, text: clean, ...(kind === undefined ? {} : { kind }) });
    record.moments = record.moments.slice(-MOMENT_CAP);
    const wantsThread = args['thread'] === true || followAfter !== '';
    if (wantsThread) {
      const id = `t${data.nextId++}`;
      record.threads.push({
        id,
        text: clean,
        ...(kind === undefined ? {} : { kind }),
        ...(followIso === '' ? {} : { followAfter: followIso }),
      });
      record.threads = record.threads.slice(-THREAD_CAP);
      saveState(ctx, STATE_NAME, data);
      return {
        text: `记下了，也留了个话头 [${id}]：${clean}${followIso === '' ? '' : `（${followIso} 之后可以接）`}`,
      };
    }
    saveState(ctx, STATE_NAME, data);
    return { text: `记下了这段经历：${clean}` };
  },
};
