/**
 * 预审实现目录：包只能绑定这里登记过的实现。
 * 包自报的权限不作数；校验器按这里的权限清单核定（ImplementationInfo.permissions）。
 * 权限清单的唯一来源是共享包的 BUILTIN_IMPLEMENTATIONS，本文件不另写一份。
 */
import { BUILTIN_IMPLEMENTATIONS } from 'humanlike-playbook-schema';
import type { ImplementationInfo } from 'humanlike-playbook-schema';
import type { EventStoreReader } from 'cortico/core/types.ts';
import { isIncomingEvent, isRequestEvent } from './turn.ts';
import { parseProactiveDeclaration } from './proactive/declaration.ts';
import type { ProactiveDeclaration, ProactiveEnqueue } from './proactive/types.ts';
import type { ImplementationState } from './state.ts';
import { AFFINITY_LOOKUP, AFFINITY_UPDATE } from './implementations/affinity.ts';
import { LIFE_NOW, LIFE_UPDATE } from './implementations/life.ts';
import { TOGETHER_NOTE, TOGETHER_RECALL } from './implementations/together.ts';
import { MIND_LIST, MIND_REGISTER, MIND_RESOLVE } from './implementations/mind.ts';
import { PULSE_NOW, PULSE_UPDATE } from './implementations/pulse.ts';
import { VOICE_COLLECT, VOICE_SUMMARY } from './implementations/voice.ts';
import { FEELING_FEEL, FEELING_NOW, FEELING_WAKE } from './implementations/feeling.ts';
import { CLOCK_NOW } from './implementations/clock.ts';
import { LEARN_NOTE, LEARN_QUERY, LEARN_RECALL } from './implementations/learn.ts';
import { REAL_DESK, REAL_ENV } from './implementations/real.ts';
import { ImplementationArgError, permissionsOf, registerProactive, scanSessionEvents } from './implementations/shared.ts';

// 错误形状的唯一来源在 implementations/shared.ts（实现先于本文件加载，不能反向引用）；
// 对外仍从 registry 导入，operation-journal 与测试的用法不变。
export { ImplementationArgError };

/**
 * 历史读取上界：不含。`cursor === beforeCursor` 的条目被排除。
 * 这是语义上的具名类型，不只是一个裸 number：实现必须按「开区间上界」解释。
 */
export type BeforeCursor = number;

/** 网络响应的最小形状：只取状态与正文，不暴露头、流或全局对象。 */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

/**
 * 网络端口：实现不直接摸全局 fetch，由壳注入。
 * 生产是全局 fetch，测试是假实现；调用方自己负责 https 允许清单、超时与「不重试」。
 */
export type FetchPort = (
  url: string,
  init: { readonly signal?: AbortSignal; readonly redirect?: 'error' },
) => Promise<FetchResponseLike>;

/**
 * 执行实现时可用的宿主事实；不含模型，也不含网络。
 *
 * 只给只读事件库，不给整个 WorldHost：实现（因而任何包能绑定的能力）拿不到
 * pushEvent 这类写入口。主动联系也只能经 enqueueProactive 登记意图，
 * 真正发送由调度器统一判定。
 */
export interface ImplementationContext {
  /** 只读事件库；实现不能经这里推送事件或改写宿主状态。 */
  readonly store: EventStoreReader;
  /** 当前工具调用所属会话（ToolCallContext.role）；只用于诊断与回执。 */
  readonly sessionId: string;
  /**
   * 当前会话当轮来信的起始游标：历史读取的上界（不含）。
   * 缺省表示无法确定边界；实现必须拒绝读取，而不是退化成整库可读。
   */
  readonly beforeCursor?: BeforeCursor;
  /**
   * 当前会话观察到过的发送者键。
   * 事件信封没有 session id，senderKey（会话/频道键）是宿主能给出的最细粒度；
   * 空集表示无法确定当前会话，实现必须拒绝读取。
   */
  readonly senderKeys: ReadonlySet<string>;
  /**
   * 最近一批来信里的发言人 id（信封 sender 字段归一化）。
   * 身份只能从这里取：引用文本、昵称或模型自报的名字都不算；同名者按 id 区分。
   * 空集表示无法确定当前发言人，实现必须拒绝需要身份的操作。
   */
  readonly speakerIds: ReadonlySet<string>;
  /**
   * 登记一条主动联系意图（只登记，不发送）。
   * 只有壳的调度入口提供；返回成功/失败与给人看的说明。
   */
  readonly enqueueProactive?: (declaration: ProactiveDeclaration) => ProactiveEnqueue;
  /**
   * 本模块的状态存储：只读写自己的命名空间（<dataDir>/humanlike-remake/state/<包>/<模块>）。
   * 入口不提供时为 undefined；实现必须拒绝写，而不是静默丢掉。
   */
  readonly state?: ImplementationState;
  /** 调用时刻；缺省由实现退回系统时钟（只影响默认值的估算）。 */
  readonly now?: Date;
  /** 宿主时区（WorldContext.timezone）；缺省 UTC，单测不依赖本机时区。 */
  readonly timezone?: string;
  /**
   * 网络端口；入口不提供时为 undefined，联网实现必须如实说不可用，绝不摸全局 fetch。
   * 生产由壳注入全局 fetch，测试注入假实现。
   */
  readonly fetch?: FetchPort;
  /**
   * 本批来信里最晚的信封时刻；闲置判定用它。
   * 缺省表示无法确定最近活跃时间，实现必须拒绝而不是当成「一直闲置」。
   */
  readonly lastActivityAt?: Date;
  /**
   * 宿主放弃本次调用时触发（关机、循环换代、跨进程代理超时）。
   * 耗时或会产生副作用的实现必须在提交副作用前检查它；中止后不得继续写。
   */
  readonly signal?: AbortSignal;
}

export interface ImplementationResult {
  readonly text: string;
  /**
   * 确定失败且没有任何副作用：操作日志按失败回执收尾，允许换新 operationId 重试。
   * 缺省是成功（有些实现用正文表达「无法完成」，例如只读查询的拒绝说明）。
   */
  readonly failed?: boolean;
}

/**
 * 参数不合法：见 implementations/shared.ts 的定义（在那里是为了避免运行时循环依赖）。
 * 壳把它转成「确定失败」回执，允许换新 operationId 重试。
 */

export interface RegisteredImplementation extends ImplementationInfo {
  readonly id: string;
  readonly description: string;
  run(args: Readonly<Record<string, unknown>>, ctx: ImplementationContext): Promise<ImplementationResult>;
}

/** 回执里最多列几条命中；再多的用总数说明。 */
const DISPLAY_LIMIT = 5;

/**
 * 从边界往前最多扫多少条事件。range 的 limit 从区间末尾取，所以先拿到的是最近的
 * 历史窗口；窗口内先过滤再截断，不会因为更早的命中占满 limit 而误报「没查到」。
 * 多个发送者键时宿主只支持单个 senderKey 过滤，窗口可能被别的发送者稀释；
 * 这是宿主查询能力的折中，超过窗口的极老词条仍可能查不到。
 */
const HISTORY_SCAN_LIMIT = 500;

const sameTerm = (text: string, term: string): boolean => text.toLowerCase().includes(term.toLowerCase());

/**
 * 本地词典：只查当前会话的事件库，不联网、不读别的会话。
 *
 * 会话范围：事件没有 session id，壳把该会话的 senderKeys 与历史边界交进来；
 * 这里按 senderKeys 过滤，并按 beforeCursor（不含）排除当轮提问。
 * 早先的提问/请求也排除（与 direct_request 同一套问句判定），不只排本批：
 * 否则上一轮的问题会变成下一轮的「词条」。
 */
const LOCAL_DICTIONARY: RegisteredImplementation = {
  id: 'builtin.local_dictionary',
  description: '在当前会话事件里查一个词，返回命中片段；不联网、不读其他会话。',
  permissions: permissionsOf('builtin.local_dictionary'),
  async run(args, ctx) {
    const term = args['term'];
    if (typeof term !== 'string' || term.trim() === '') {
      // 只校验、不读不写：满足 ImplementationArgError「副作用之前抛出」的契约。
      throw new ImplementationArgError('term 必须是非空字符串');
    }
    // 边界校验只有 shared.scanSessionEvents 一份：安全整数、≥1、发送者范围非空。
    const scan = scanSessionEvents(ctx, HISTORY_SCAN_LIMIT);
    if (!scan.ok) return { text: `${scan.reason}无法查「${term}」的本地词典。` };

    const entries = scan.events.filter(
      (event) =>
        isIncomingEvent(event) &&
        ctx.senderKeys.has(event.senderKey ?? '') &&
        !isRequestEvent(event) &&
        sameTerm(event.text, term),
    );
    const shown = entries.slice(-DISPLAY_LIMIT);

    const lines = shown.map((event) => `[${event.cursor}] ${event.text.slice(0, 200)}`);
    return {
      text:
        lines.length === 0
          ? `本地没查到「${term}」：当前会话的本地词典里没有这个词条。这只说明本地没有记录，不代表它不存在或有别的意思。`
          : `本地词典：找到「${term}」：\n${lines.join('\n')}`,
    };
  },
};

/**
 * 主动联系意图：包唯一的「想联系」入口。
 *
 * 它只登记意图（内容、时机偏好、理由），不发送：调度器才是唯一持有 pushEvent 的一方，
 * 静默时段、间隔、额度、退避与去重因此不可能被包绕开。
 *
 * 权限清单只从共享实现表取（builtin.proactive_intent → proactive.contact，B 级）：
 * 工坊与壳用同一张表，同一个包在两边都能通过校验。
 */
const PROACTIVE_INTENT: RegisteredImplementation = {
  id: 'builtin.proactive_intent',
  description:
    '声明一次主动联系的意图（内容、时机偏好、理由）。只登记、不发送；由壳的调度器在静默时段外、间隔与额度允许时统一发送。',
  permissions: permissionsOf('builtin.proactive_intent'),
  async run(args, ctx) {
    // 先校验、后登记：参数错误必须在任何写入之前抛出。
    const parsed = parseProactiveDeclaration(args);
    if (!parsed.ok) throw new ImplementationArgError(parsed.reason);
    // 登记收口与 feeling 的闲置唤醒共用一份（shared.registerProactive）。
    return registerProactive(ctx, parsed.value);
  },
};

const ALL: readonly RegisteredImplementation[] = [
  LOCAL_DICTIONARY,
  PROACTIVE_INTENT,
  // 默认包 humanlike-default 的五个模块（各一读一写）。
  AFFINITY_LOOKUP,
  AFFINITY_UPDATE,
  LIFE_NOW,
  LIFE_UPDATE,
  TOGETHER_RECALL,
  TOGETHER_NOTE,
  MIND_LIST,
  MIND_REGISTER,
  MIND_RESOLVE,
  PULSE_NOW,
  PULSE_UPDATE,
  // 默认包 humanlike-default 的其余五个模块（#13）。
  VOICE_SUMMARY,
  VOICE_COLLECT,
  FEELING_NOW,
  FEELING_FEEL,
  FEELING_WAKE,
  CLOCK_NOW,
  LEARN_RECALL,
  LEARN_NOTE,
  LEARN_QUERY,
  REAL_DESK,
  REAL_ENV,
];

export const IMPLEMENTATIONS: ReadonlyMap<string, RegisteredImplementation> = new Map(
  ALL.map((implementation) => [implementation.id, implementation] as const),
);

// 共享表登记了实现，壳就必须有对应运行时；缺一个在加载期就失败，不让包在校验通过后运行时落空。
// 权限也必须与共享表逐项一致：壳按运行时声明核定级别，工坊按共享表校验，两者一分歧
// 同一个包就会得到两种结果。分歧在这里直接报错，不静默以某一边为准。
for (const [id, info] of BUILTIN_IMPLEMENTATIONS) {
  const runtime = IMPLEMENTATIONS.get(id);
  if (runtime === undefined) throw new Error(`共享实现表里的 ${id} 没有运行时实现`);
  const expected = [...(info.permissions ?? [])].sort();
  const actual = [...(runtime.permissions ?? [])].sort();
  if (expected.join('\u0000') !== actual.join('\u0000')) {
    throw new Error(
      `实现 ${id} 的权限与共享实现表不一致：运行时 ${actual.join('、')}，共享表 ${expected.join('、')}`,
    );
  }
}

/** 交给共享校验器的权限面；与 IMPLEMENTATIONS 同源，不另写一份。 */
export const IMPLEMENTATION_INFOS: ReadonlyMap<string, ImplementationInfo> = IMPLEMENTATIONS;
