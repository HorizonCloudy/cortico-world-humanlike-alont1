/**
 * 受审代码 SDK 的文档与类型（工坊开发者模式 / #65）。
 *
 * 唯一权威是壳实际传给包代码的东西（reviewedContext）：
 * - 启用时那一次运行只有一个键 `panel`：只读、深冻结、JSON 可表示的深拷贝；
 * - 工具调用（implementation: pack.run）的纯数据部分多 `tool` 与 `args` 两个键，同样深冻结；
 *   沙箱引导代码在工具调用时另挂载 `context.data` 端口（get/set/list/delete），绑定 `runState` 时另有 `state` 键；
 * - panel 里只含模块 `reads` 声明过的面板键，按字段类型 / 范围 / 默认值解析；
 * - 没有 ctx、env、secret、process.env、文件、网络、宿主对象或工具调用入口。
 *
 * 这里不承诺壳给不了的能力：文案由类型与常量派生，测试逐项对照壳的 reviewedContext。
 */
import { PACK_IMPLEMENTATION } from './implementations.ts'
import {
  CAPABILITY_LIMITS,
  MODEL_CAPABILITY_NOTICE,
  NETWORK_CAPABILITY_NOTICE,
} from './capability.ts'
import { RESIDENT_TIMER_LIMITS } from './resident.ts'
import { ISOLATION_OPTIONS } from './isolation.ts'
import type { IsolationLevel, IsolationOption } from './isolation.ts'

/** 受审上下文允许出现的键：只有 panel。壳的 reviewedContext 必须与它逐项一致。 */
export const REVIEWED_CONTEXT_KEYS = ['panel'] as const

/**
 * 工具调用时的上下文键（implementation: pack.run）：panel 加本次调用的工具 id 与入参。
 * 启用时的那一次运行没有 tool 与 args，只有 panel。
 */
export const REVIEWED_TOOL_CONTEXT_KEYS = ['panel', 'tool', 'args'] as const

/** runState 声明允许的键：只有 name 与 access。 */
export const RUN_STATE_KEYS = ['name', 'access'] as const

/** runState 允许的访问模式。 */
export const RUN_STATE_ACCESSES = ['read', 'update'] as const

/** context.data 的四个方法。 */
export const REVIEWED_DATA_METHODS = ['get', 'set', 'list', 'delete'] as const

/** 普通 pack.run 工具运行时 context 的键（data 端口由沙箱引导代码挂载）。 */
// credential（#124）：凭据另走「凭据」独立键——只给声明它的模块，B 级授权后交付。
export const REVIEWED_TOOL_RUNTIME_KEYS = ['panel', 'tool', 'args', 'data', 'credential'] as const

/**
 * 可选的模型与联网端口键（#124）：只在模块清单声明了对应能力、且用户在授权面板
 * 显式允许后才挂载；未声明或未允许时上下文里没有这两个键，且包代码不会启动。
 */
export const REVIEWED_CAPABILITY_RUNTIME_KEYS = ['network', 'model'] as const

/** 绑定 runState 的 pack.run 工具运行时 context 的键（多一个 state，仍无宿主对象与密钥）。 */
export const REVIEWED_RUN_STATE_TOOL_KEYS = ['panel', 'tool', 'args', 'state', 'data'] as const

/**
 * 壳给每包 data 空间设的硬上限（作者只能少存，不能调高）：
 * 键长 64 字符、单条 16 KiB、每个作用域 200 条、每个作用域序列化后 512 KiB。
 */
export const SDK_DATA_LIMITS = {
  maxKeyLength: 64,
  maxValueBytes: 16 * 1024,
  maxEntriesPerScope: 200,
  maxBytesPerScope: 512 * 1024,
  maxOpsPerRun: 1000,
} as const

/** runState 读取状态所需权限：session.read.<模块 id>（A 级）。 */
export function runStateReadPermission(moduleId: string): string {
  return `session.read.${moduleId}`
}

/** runState replace 与 data.set 所需权限：state.write.<模块 id>（B 级）。 */
export function runStateWritePermission(moduleId: string): string {
  return `state.write.${moduleId}`
}

/** 读取凭据所需权限（#124）：credential.read.<模块 id>（B 级，授权面板确认，启用期内有效）。 */
export function credentialReadPermission(moduleId: string): string {
  return `credential.read.${moduleId}`
}

/** data.get / list 所需权限：session.read.<模块 id>（A 级）。 */
export function dataReadPermission(moduleId: string): string {
  return `session.read.${moduleId}`
}

/** data.set 所需权限：state.write.<模块 id>（B 级）。 */
export function dataWritePermission(moduleId: string): string {
  return `state.write.${moduleId}`
}

/** data.delete 所需权限：data.delete.<模块 id>（C 级，每次确认）。 */
export function dataDeletePermission(moduleId: string): string {
  return `data.delete.${moduleId}`
}

/**
 * 受审代码拿到的上下文类型：一个只读的 panel 值。
 * 用类型别名（不是 interface）：它才能赋给宿主要求的 Record<string, unknown>。
 */
export type ReviewedContext = {
  readonly panel: Readonly<Record<string, unknown>>
}

/** 工具调用的上下文：多两个键，仍然没有宿主对象、密钥与网络。 */
export type ReviewedToolContext = ReviewedContext & {
  /** 本次被调用的工具 id（module.tools 里的 id）。 */
  readonly tool: string
  /** 本次入参：已过 input schema 与字节上限，深冻结的 JSON 副本。 */
  readonly args: Readonly<Record<string, unknown>>
}

/** 绑定 runState 的工具多一个只读 state 键（当前值，已深冻结）。 */
export type ReviewedRunStateToolContext = ReviewedToolContext & {
  readonly state: { readonly value: unknown }
}

/** 不允许出现在上下文里的东西：每项都是壳不提供的能力。 */
export const REVIEWED_CONTEXT_UNAVAILABLE = [
  'ctx（工具调用上下文）',
  'env / process.env（环境变量）',
  'secret / ctx.secret（密钥）',
  '文件系统读写',
  '任意的网络请求（只能经声明的 context.network.fetch 走壳的网络守卫）',
  '作者自选模型、模型地址或密钥（模型只经 context.model.complete 走宿主配置的模型端口）',
  '宿主对象（World、Host、工具、定时器句柄等）',
  '工具调用入口（不能自己调别的工具）',
] as const

/** 入口契约：壳的 worker / 子进程引导代码只认 run。 */
export const REVIEWED_ENTRYPOINT = 'export async function run(context) { … }'

export interface ReviewedSdkContextKey {
  readonly key: string
  readonly description: string
}

export interface ReviewedSdkIsolation {
  readonly level: IsolationLevel
  readonly letter: IsolationOption['letter']
  readonly title: string
  readonly notice: string
}

/** 开发者面板与文档共用的一份 SDK 描述。 */
export interface ReviewedSdk {
  readonly entrypoint: string
  readonly contextKeys: readonly string[]
  /** 工具调用（implementation: pack.run）时的纯数据上下文键（reviewedContext 输出）。 */
  readonly toolContextKeys: readonly string[]
  /** 普通 pack.run 工具在沙箱内实际拿到的 context 键（含 context.data 端口）。 */
  readonly toolRuntimeKeys: readonly string[]
  /** 绑定 runState 的工具在沙箱内实际拿到的 context 键（含 state 与 context.data）。 */
  readonly runStateToolKeys: readonly string[]
  readonly dataMethods: readonly string[]
  readonly context: readonly ReviewedSdkContextKey[]
  readonly unavailable: readonly string[]
  readonly isolation: readonly ReviewedSdkIsolation[]
  readonly notes: readonly string[]
  readonly text: string
}

/**
 * 真实的受审上下文说明。isolation 取共享 isolation.ts 的原文，
 * 不在本文件再抄一遍措辞。
 */
export function reviewedSdk(): ReviewedSdk {
  const context: ReviewedSdkContextKey[] = [
    {
      key: 'panel',
      description:
        '只读、深冻结的面板值。只含本模块 reads 声明过的键；按字段类型 / 范围 / 默认值解析；值都是 JSON 可表示的深拷贝（字符串、有限数字、布尔、null、数组、对象）。',
    },
  ]
  const isolation: ReviewedSdkIsolation[] = ISOLATION_OPTIONS.map((option) => ({
    level: option.level,
    letter: option.letter,
    title: option.title,
    notice: option.notice,
  }))
  const notes = [
    '返回值必须是 JSON 可表示的 output：worker 与子进程都按 JSON 回传。',
    '同一个包的文件清单在加载前会被逐文件复核 sha256；上下文不传入 ctx.secret 或 process.env。worker 只提供有限的故障隔离。',
    '隔离级别由用户在安装弹窗里选择，包自己不能选；工坊也不能替你选。',
    `模块声明 code 后，工具可以绑 ${PACK_IMPLEMENTATION}：每次调用运行同一个 run，按 context.tool 分派。`,
    '模型每次运行包代码都判 C 级，需在面板逐次确认。runState 的 A/B 级数据授权只管数据，已有 C 级请求时只确认一次。',
    '未绑定 runState 的工具只返回文本或 JSON 回执，即使返回形似 {op:"replace"} 的对象也只作文本，不写状态。',
    `绑定 runState（{name, access: "read" | "update"}，只允许在第 2 版 ${PACK_IMPLEMENTATION} 工具上）时，context 多 state 键（context.state.value 为当前值），返回值只能是 {op:"keep", text?} 或 {op:"replace", value}（仅 access=update）：壳复核授权、范围、写权与旧值版本后走原声明式状态写入路径保存。`,
    'runState 读状态需声明并有效授权 session.read.<模块>（A 级）；replace 还需 update 与 state.write.<模块>（B 级）。按声明权限的最宽项判定数据授权级别。读取失败（未授权、缺范围轴、墓碑、不可见或损坏）在代码启动前拒绝，不拿默认值当初值。',
    'context.data 端口（get / set / list / delete，值为文本或 JSON）按每包一块空间保存，包内模块可互读并记录写入模块；壳按 pack / group / private / session / person 五词对当前谈话面自动隔离，工作场景同样裁剪。',
    'context.data 权限：get / list 需 session.read.<模块>（A 级），set 需 state.write.<模块>（B 级），delete 需 data.delete.<模块>（C 级，每次确认）。条数与字节超壳上限即拒绝；写入失败按结果未知处理、不重试。',
    `模型与联网是可选能力、默认阻断：模块清单声明 network（主机允许清单 + 每主机用途）或 model: true 后，需用户在授权面板显式允许该版本的包才生效；未允许前不启动包代码。`,
    `context.network.fetch(url, options?)：${NETWORK_CAPABILITY_NOTICE} 单次响应最多 ${CAPABILITY_LIMITS.networkMaxResponseBytes} 字节、请求正文最多 ${CAPABILITY_LIMITS.networkMaxRequestBytes} 字节；主机必须在声明的允许清单里，命中阻止名单一律拒绝。返回 { status, ok, text }，失败抛错且不重试。`,
    `context.model.complete(prompt)：${MODEL_CAPABILITY_NOTICE} 每次运行最多 ${CAPABILITY_LIMITS.modelMaxCallsPerRun} 次、发送共 ${CAPABILITY_LIMITS.modelMaxRequestCharsPerRun} 字、返回共 ${CAPABILITY_LIMITS.modelMaxResponseCharsPerRun} 字；返回文本，失败超限抛错且不重试。`,
    '运行模式（#124）：模块清单可声明 run: once 或 resident。once 每次调用新建执行环境；resident 是常驻实例——壳在启动 / 保存隔离级别时建立一次并保留，工具调用复用同一实例（模块级内存保留），停用、换包、崩溃、超时或取消即销毁，重启重新来。不声明 run 时，壳按模块入口代码是否使用常驻能力（引用 timers 端口）判定，用了按 resident、否则按 once。',
    `常驻端口（只对 resident 与未声明 run 的模块）：context.timers 的 set(id, everyMs)、cancel(id)、list() 都返回 Promise（需 await，失败会 reject）：set 登记或更新周期计时器、cancel 取消并返回布尔、list 返回 { id, everyMs, nextAt } 数组。id 以字母或数字开头，之后 0–${RESIDENT_TIMER_LIMITS.maxIdLength - 1} 个字母数字下划线连字符；everyMs 为 ${RESIDENT_TIMER_LIMITS.minIntervalMs}–${RESIDENT_TIMER_LIMITS.maxIntervalMs} 毫秒的整数；每模块最多 ${RESIDENT_TIMER_LIMITS.maxTimersPerModule} 个。计时器由壳持久化、可跨重启；到点时壳再调用 run(context)，上下文在 panel 之外带 context.timer = { id } 与 context.timers（已声明且获准的 network / model 也在），那次运行的返回值不交付为回执。声明 run: once 的模块没有 context.timers 键。`,
  ]
  const text = [
    '受审代码 SDK（与壳实际传入的上下文一致）',
    `入口：${REVIEWED_ENTRYPOINT}`,
    '',
    'context 的键：',
    ...context.map((item) => `- ${item.key}：${item.description}`),
    '',
    `工具调用（implementation: ${PACK_IMPLEMENTATION}）在纯数据 panel 之外多 tool 与 args，并在执行环境中挂载 data 端口：`,
    '- tool：本次被调用的工具 id。',
    '- args：本次入参，已过 input schema 与字节上限，深冻结的 JSON 副本。',
    '- data：context.data 端口，方法 get / set / list / delete（运行时完整键：' + REVIEWED_TOOL_RUNTIME_KEYS.join('、') + '）。',
    '- credential：凭据字段的键 → 明文（#124）。只给模块 credentials 绑定的那一个模块；读取需 credential.read.<模块>（B 级）授权；未配置或未授权时没有这个键。凭据不进提示词、回执、日志与导出。',
    '- network / model：可选能力端口（#124）。只在模块声明了对应能力且用户在授权面板显式允许后出现；network.fetch 走壳的网络守卫（声明主机清单 + 阻止名单），model.complete 走宿主模型端口（次数与字数上限）。运行时完整键另见 reviewedSdk().text。',
    '- timers / timer：常驻能力（#124）。声明 run: resident 或未声明 run 且入口代码引用 timers 端口的模块才有 context.timers（set / cancel / list）；计时器到点时那次运行另有 context.timer = { id }。声明 run: once 的模块没有这两个键。',
    `- 绑定 runState 时多 state 键（context.state.value），运行时完整键：${REVIEWED_RUN_STATE_TOOL_KEYS.join('、')}。`,
    '',
    '没有的东西（壳不提供，SDK 也不承诺）：',
    ...REVIEWED_CONTEXT_UNAVAILABLE.map((item) => `- ${item}`),
    '',
    '隔离级别（安装弹窗的选项，原文来自共享 isolation.ts）：',
    ...isolation.map((item) => `- ${item.letter}. ${item.title}：${item.notice}`),
    '',
    '说明：',
    ...notes.map((item) => `- ${item}`),
  ].join('\n')
  return {
    entrypoint: REVIEWED_ENTRYPOINT,
    contextKeys: [...REVIEWED_CONTEXT_KEYS],
    toolContextKeys: [...REVIEWED_TOOL_CONTEXT_KEYS],
    toolRuntimeKeys: [...REVIEWED_TOOL_RUNTIME_KEYS],
    runStateToolKeys: [...REVIEWED_RUN_STATE_TOOL_KEYS],
    dataMethods: [...REVIEWED_DATA_METHODS],
    context,
    unavailable: [...REVIEWED_CONTEXT_UNAVAILABLE],
    isolation,
    notes,
    text,
  }
}
