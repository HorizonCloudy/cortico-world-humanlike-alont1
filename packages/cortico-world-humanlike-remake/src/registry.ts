/**
 * 预审实现目录：包只能绑定这里登记过的实现。
 * 包自报的权限不作数；校验器按这里的权限清单核定（ImplementationInfo.permissions）。
 * 权限清单的唯一来源是共享包的 BUILTIN_IMPLEMENTATIONS，本文件不另写一份。
 */
import { BUILTIN_IMPLEMENTATIONS, BUILTIN_TURN_NOTE_PROVIDERS } from 'humanlike-playbook-schema';
import type { ImplementationInfo } from 'humanlike-playbook-schema';
import type { EventStoreReader } from 'cortico/core/types.ts';
import type { DataPlanePort } from './data-plane.ts';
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
import { REAL_DESK, REAL_ENV } from './implementations/real.ts';
import { LOCAL_DICTIONARY } from './implementations/local-dictionary.ts';
import { PROACTIVE_INTENT } from './implementations/proactive-intent.ts';
import { SOCIAL_IMPLEMENTATIONS, socialTurnNote as SOCIAL_TURN_NOTE } from './implementations/social.ts';
import { EMOTION_IMPLEMENTATIONS, emotionTurnNote as EMOTION_TURN_NOTE } from './implementations/emotion.ts';
import { CORPUS_IMPLEMENTATIONS, corpusTurnNote as CORPUS_TURN_NOTE } from './implementations/corpus.ts';
import {
  HUMANIZER_CALIBRATE,
  humanizerModuleKey,
} from './implementations/humanizer.ts';
import { MODULE_IMPLEMENTATIONS, MODULE_REGISTRATIONS } from './modules/registrations.ts';
import { createModuleRegistry } from './modules/registry.ts';
import { moduleKeyOf } from './modules/types.ts';

/**
 * 历史读取上界：不含。`cursor === beforeCursor` 的条目被排除。
 * 这是语义上的具名类型，不只是一个裸 number：实现必须按「开区间上界」解释。
 */
type BeforeCursor = number;

/** 网络响应的最小形状：只取状态与正文，不暴露头、流或全局对象。 */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  /**
   * 响应头的最小形状（可选）：重定向的 location 与 content-length 需要它。
   * 没有头时按「不知道」处理，不猜。
   */
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

/** 附件字节的只读结果：不暴露保存入口。 */
interface BlobData {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/** 附件句柄解析端口（log:/mem:）；没有端口时返回 null。 */
type BlobPort = (handle: string) => BlobData | null;

/**
 * 当轮来信里的图片附件引用：只有句柄与描述，不含字节。
 * 它只来自当轮来信（不是历史），并带发送者信息，自动选图时能判断是否唯一。
 */
export interface IncomingImageBlob {
  readonly handle: string;
  readonly mime: string;
  readonly name?: string;
  readonly fallbackText: string;
  /** 附件所属来信的发送者键（会话/频道键）。 */
  readonly senderKey: string;
  /** 附件所属来信的发言人 id（信封 sender 归一化）；没有就是 undefined。 */
  readonly senderId?: string;
}

/**
 * 网络端口的一次请求参数：只暴露实现真正需要的字段。
 * redirect 由调用方决定：'error' 不跟随；'manual' 手动逐跳复核（重定向地址也要过守卫）。
 * method/headers/body 只在需要 POST JSON 的实现（如 FFA 配对）里用；缺省是 GET。
 */
interface FetchInit {
  readonly signal?: AbortSignal;
  readonly redirect?: 'error' | 'manual';
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/**
 * 网络端口：实现不直接摸全局 fetch，由壳注入。
 * 生产是全局 fetch，测试是假实现；调用方自己负责地址守卫、超时、字节上限与「不重试」。
 */
export type FetchPort = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

/** 内容服务的请求形状：只给相对路径与可选的请求体，凭据由端口自己加。 */
interface ServiceFetchRequest {
  readonly method?: string;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** 内容服务的响应：状态、是否 2xx 与正文；不回请求、不回凭据。 */
interface ServiceFetchReply {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
}

/**
 * 内容服务端口：World 用 FFA 安装凭据请求配置的服务基址。
 * 入口不提供时为 undefined；实现必须如实说不可用，绝不退回匿名请求。
 */
export type ServiceFetchPort = (
  path: string,
  request?: ServiceFetchRequest,
) => Promise<ServiceFetchReply>;

/**
 * 同包内的人物档案简报：affinity 正本的只读投影（称呼、雷点、标签）。
 * 不含分数、会话、上次变动或别的模块状态；标签最多 6 个。
 */
export interface PersonProfile {
  readonly callAs?: string;
  readonly avoid?: string;
  readonly tags: readonly string[];
}

/**
 * 执行实现时可用的宿主事实；不含模型，也不含网络。
 *
 * 只给只读事件库，不给整个 WorldHost：实现（因而任何包能绑定的能力）拿不到
 * pushEvent 这类写入口。主动联系也只能经 enqueueProactive 登记意图，
 * 真正发送由调度器统一判定。
 */
/**
 * 读取本包面板值的只读端口：键是包内面板键（如 social.scene）。
 * 键类型可以收窄（PanelPort<'social.scene' | …>），实现不能写。
 */
export type PanelPort<Key extends string = string> = (key: Key) => unknown;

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
   * 当轮触发事实（direct_request、scene_group、scene_work……），来自当前会话的当轮上下文。
   * 工具入口没有当轮上下文时为空集；需要场景裁剪的实现按它判断，不自己猜。
   */
  readonly triggers: ReadonlySet<string>;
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
  /** @internal 与假 fetch 一起注入；生产由网络守卫解析，不来自包或输入。 */
  readonly resolveHost?: import('./net/guarded.ts').ResolveHost;
  /**
   * 内容服务端口（FFA 安装凭据 + 配置的服务基址）；入口不提供时为 undefined。
   * 只用于读取自己在 FFA 登记的服务内容，不暴露令牌。
   */
  readonly serviceFetch?: ServiceFetchPort;
  /**
   * 附件句柄解析端口（log:/mem:）；入口不提供时为 undefined。
   * 只用于对已有附件做哈希/读字节，不提供保存新附件的入口。
   */
  readonly blob?: BlobPort;
  /**
   * 当轮来信里的图片附件引用（不含历史、不含字节）。
   * 自动选图只在这里看：历史图片不属于这一轮，别人的图片也不猜。
   */
  readonly imageBlobs?: readonly IncomingImageBlob[];
  /**
   * 同包内 affinity 模块的人物档案只读端口；包内没有该模块、它本轮未挂载或入口不提供时
   * 为 undefined。只按 personId 归一化查询（private: 是路由前缀，不是身份），
   * 没有记录或字段全空时返回 null。只读，不暴露目录与写入口。
   */
  readonly personProfile?: (person: string) => PersonProfile | null;
  /**
   * 本包面板里的原始偏好（只读）：键是包内面板键（如 social.scene），
   * 缺省或没有这一项时返回 undefined。壳按包分层保存，实现读不到别的包的值。
   */
  readonly panel?: PanelPort;
  /**
   * 本批来信里最晚的信封时刻；闲置判定用它。
   * 缺省表示无法确定最近活跃时间，实现必须拒绝而不是当成「一直闲置」。
   */
  readonly lastActivityAt?: Date;
  /**
   * 数据面端口：作用域判定、墓碑抑制、删除级联与导出审计。
   * 入口不提供时为 undefined；实现必须按最小范围降级，绝不放宽。
   */
  readonly dataPlane?: DataPlanePort;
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
  /**
   * 可选的无副作用前置检查：operation-journal 在焚毁 C 级单次确认令牌之前调用。
   * 返回非 undefined 的字符串表示前置拒绝（确定失败、不运行代码、不消费令牌）；
   * 返回 undefined 表示可继续。run 内仍须保留同样的检查作为兜底复核。
   */
  preflight?(args: Readonly<Record<string, unknown>>): string | undefined;
  run(args: Readonly<Record<string, unknown>>, ctx: ImplementationContext): Promise<ImplementationResult>;
}

/**
 * 当轮附注里由实现补的动态内容。
 *
 * 附注只能看到当前会话的事实，不拿整个宿主：实现拿不到 pushEvent，也就不能借附注
 * 写事件或改宿主状态。状态存储只用于读取（渲染路径不写档案）。
 */
export interface TurnNoteContext {
  /**
   * 本批来信所属会话（宿主会话键）：授权按它判定，与 exec 的 ToolCallContext.role 同一套键。
   * 数据归档不用它，用发送者键派生的谈话键（见 memory.ts）。
   */
  readonly sessionKey: string;
  /** 当前会话的发送者键；群聊时含 group: 前缀。 */
  readonly senderKeys: ReadonlySet<string>;
  /** 本批来信里的发言人 id（信封 sender 归一化）。 */
  readonly speakerIds: ReadonlySet<string>;
  /** 当轮能评估的触发事实（direct_request、scene_group、scene_work……）。 */
  readonly triggers: ReadonlySet<string>;
  /**
   * 最后一封来信的发送者键：判「当前是群聊还是私聊」只看它。
   * 不拿整批累积的 senderKeys：混合批次里上一封的群不该带进下一封私聊。
   */
  readonly latestSenderKey: string;
  /** 最后一封来信是否明确点到本人（信封 atMe / mentioned）。 */
  readonly atMe: boolean;
  readonly mentioned: boolean;
  /** 本批是否有直接请求事实（direct_request：@ 或问句标记）。 */
  readonly directRequest: boolean;
  /** 本批最后一封来信的本人正文：检索的查询。 */
  readonly latestText: string;
  /** 本模块的状态存储；渲染路径只读。 */
  readonly state: Pick<ImplementationState, 'read'>;
  /** 本包面板里的原始偏好（只读）；缺省时实现按默认值处理。 */
  readonly panel?: PanelPort;
  /**
   * 当前模型名（只读事实，来自 host.modelFacts.model()），按需读取的惰性端口。
   * 只有真的需要模型名来分家族的实现才调用它；缺省或返回空串时按通用家族处理。
   * 实现不得据此查询模型能力或调用模型。
   */
  readonly modelName?: () => string;
  /** 数据面端口：附注渲染只做只读判定与抑制比对，不写任何东西。 */
  readonly dataPlane?: DataPlanePort;
  readonly now: Date;
  readonly timezone: string;
}

/** 提供者的附加决定：除了动态正文，还可以要求本模块的静态正文也不注入。 */
export interface TurnNoteDecision {
  readonly text?: string;
  /** 场景不允许时连模块静态正文一起收掉（quiet、场景与谈话种类不符）。 */
  readonly suppressStatic?: boolean;
}

/**
 * 返回要追加到当轮附注的正文；没有内容返回 undefined。必须是纯读、同步、确定性。
 * 返回对象时可以额外声明 suppressStatic，用来让场景预设也裁掉模块的静态正文。
 */
export type TurnNoteProvider = (ctx: TurnNoteContext) => string | TurnNoteDecision | undefined;

/**
 * 模块级附注提供者：纯提示词模块没有工具可绑定，也没有 run。
 * 与 RegisteredImplementation 分开：不要求实现一个永远失败的 run，也不进工具实现表。
 */
export interface RegisteredTurnNoteProvider {
  readonly id: string;
  readonly description: string;
  /** 它读取的能力面；与共享包 BUILTIN_TURN_NOTE_PROVIDERS 逐项对账。 */
  readonly permissions: readonly string[];
  readonly provide: TurnNoteProvider;
}

/**
 * 还没迁入子模块注册表的工具附注。场景约束整段当轮附注，不能依赖召回工具已获授权。
 * 只登记键名，取值仍走声明过 reads 的模块面板端口。
 */
const LEGACY_TOOL_NOTES = [
  ['builtin.social_recall', SOCIAL_TURN_NOTE, 'social.scene'],
  ['builtin.emotion_recall', EMOTION_TURN_NOTE, 'emotion.scene'],
  ['builtin.corpus_recall', CORPUS_TURN_NOTE, 'corpus.scene'],
] as const;

export const TOOL_NOTE_SCENE_KEYS: ReadonlyMap<string, string> = new Map(
  LEGACY_TOOL_NOTES.map(([id, , key]) => [id, key] as const),
);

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
  REAL_DESK,
  REAL_ENV,
  // 默认包 humanlike-default 的 social 模块（#18，随 #117 并包）：画像、审核与隐私裁剪；零模型、零联网。
  ...SOCIAL_IMPLEMENTATIONS,
  // 默认包 humanlike-default 的 emotion 模块（#19，随 #117 并包）：八轴、归因、按人衰减与情绪记忆；零模型、零联网。
  ...EMOTION_IMPLEMENTATIONS,
  // 默认包 humanlike-default 的 corpus 模块（#20，随 #117 并包）：四种导入源、BM25 召回、口风统计与梗词候选；零模型。
  ...CORPUS_IMPLEMENTATIONS,
  // 已迁入子模块注册表的实现（humanlike-default/memory、humanlike-default/learn）：
  // 归属只在 src/modules/registrations.ts 写一次，这里只汇总具体对象。
  ...MODULE_IMPLEMENTATIONS,
];

export const IMPLEMENTATIONS: ReadonlyMap<string, RegisteredImplementation> = new Map(
  ALL.map((implementation) => [implementation.id, implementation] as const),
);

/**
 * 子模块注册表：模块身份的唯一来源（实现绑定、附注提供者、面板键、reads/requires 视图）。
 * 加载期对账在 createModuleRegistry 里一次做完：登记项必须有运行时实现，
 * 附注提供者必须指向本模块登记的实现，模块 id / 面板 id / 面板键不得重复。
 */
export const MODULE_REGISTRY = createModuleRegistry(MODULE_REGISTRATIONS, IMPLEMENTATIONS);

/**
 * 还没迁进子模块注册表的模块级附注：humanizer 保持旧路径（#117 起键与默认包模块一致）。
 * 迁移后把这一行删掉，键与提供者都从注册表派生。
 */
const LEGACY_MODULE_NOTES: ReadonlyArray<readonly [string, RegisteredTurnNoteProvider]> = [
  [humanizerModuleKey(), HUMANIZER_CALIBRATE],
];

/**
 * 模块级附注的登记项：模块键 → 提供者。
 *
 * 键带包 id：别的包里的同名模块不会误拿到这一份实现，状态命名空间也永远是自己包的。
 * 已登记模块的键与提供者只从 MODULE_REGISTRY 派生（moduleNote），不再手写第二份；
 * humanizer 是唯一未迁的旧路径，单独列在 LEGACY_MODULE_NOTES。
 */
const MODULE_NOTE_ENTRIES: ReadonlyArray<readonly [string, RegisteredTurnNoteProvider]> = [
  ...LEGACY_MODULE_NOTES,
  ...MODULE_REGISTRY.entries.flatMap((registration) =>
    registration.moduleNote === undefined
      ? []
      : [[moduleKeyOf(registration.packId, registration.moduleId), registration.moduleNote] as const],
  ),
];

/**
 * 模块级附注提供者：`<包 id>/<模块 id>` → 提供者 id。
 * 只在模块没有任何工具（tools: []）时生效：有工具但都不可用时，附注同样不注入（fail-closed）。
 */
export const TURN_NOTE_MODULE_PROVIDERS: ReadonlyMap<string, string> = new Map(
  MODULE_NOTE_ENTRIES.map(([key, provider]) => [key, provider.id] as const),
);

/**
 * 只挂在工具上的附注提供者：实现 id → 渲染函数（工具本身仍由授权服务判定）。
 * 已登记模块由注册表给出：memory 的附注挂在 `builtin.memory_recall` 上，
 * 内容是 MEMORY_TURN_NOTE（与检索管线同源），不按单个工具各写一份。
 * social / emotion / corpus 仍走旧路径（场景预设还可以要求收掉静态正文）。
 */
const TOOL_NOTE_PROVIDERS: ReadonlyMap<string, TurnNoteProvider> = new Map([
  ...MODULE_REGISTRY.toolNotes(),
  ...LEGACY_TOOL_NOTES.map(([id, provide]) => [id, provide] as const),
]);

/**
 * 当轮附注的动态提供者：实现 id → 渲染函数。
 * 模块声明 turn_event 且绑定了这里的实现时，壳在静态正文之后追加它的输出。
 * 没有登记的实现不产生动态附注。
 */
export const TURN_NOTE_PROVIDERS: ReadonlyMap<string, TurnNoteProvider> = new Map([
  ...TOOL_NOTE_PROVIDERS,
  ...MODULE_NOTE_ENTRIES.map(([, provider]) => [provider.id, provider.provide] as const),
]);

// 附注提供者对账（加载期一次做完，不静默落空）：
// - 工具绑定的提供者必须有运行时实现；
// - 模块级提供者的模块键不得重复，且必须同时出现在共享附注表与本文件提供函数表里，权限逐项一致。
for (const id of TOOL_NOTE_PROVIDERS.keys()) {
  if (!IMPLEMENTATIONS.has(id)) throw new Error(`当轮附注提供者 ${id} 没有运行时实现`);
}
const moduleKeys = new Set<string>();
for (const [key, provider] of MODULE_NOTE_ENTRIES) {
  if (moduleKeys.has(key)) throw new Error(`模块级附注提供者重复登记：${key}`);
  moduleKeys.add(key);
  const info = BUILTIN_TURN_NOTE_PROVIDERS.get(provider.id);
  if (info === undefined) throw new Error(`附注提供者 ${provider.id} 不在共享附注表`);
  if (!TURN_NOTE_PROVIDERS.has(provider.id)) {
    throw new Error(`附注提供者 ${provider.id} 没有登记提供函数`);
  }
  const expected = [...(info.permissions ?? [])].sort();
  const actual = [...provider.permissions].sort();
  if (expected.join('\u0000') !== actual.join('\u0000')) {
    throw new Error(
      `附注提供者 ${provider.id} 的权限与共享附注表不一致：运行时 ${actual.join('、')}，共享表 ${expected.join('、')}`,
    );
  }
}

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
