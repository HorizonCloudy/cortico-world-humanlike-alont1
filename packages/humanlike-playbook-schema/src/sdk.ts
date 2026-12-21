/**
 * 受审代码 SDK 的文档与类型（工坊开发者模式 / #65）。
 *
 * 唯一权威是壳实际传给包代码的东西（reviewedContext）：
 * - 上下文只有一个键 `panel`：只读、深冻结、JSON 可表示的深拷贝；
 * - panel 里只含模块 `reads` 声明过的面板键，按字段类型 / 范围 / 默认值解析；
 * - 没有 ctx、env、secret、process.env、文件、网络、宿主对象或工具调用入口。
 *
 * 这里不承诺壳给不了的能力：文案由类型与常量派生，测试逐项对照壳的 reviewedContext。
 */
import { ISOLATION_OPTIONS } from './isolation.ts'
import type { IsolationLevel, IsolationOption } from './isolation.ts'

/** 受审上下文允许出现的键：只有 panel。壳的 reviewedContext 必须与它逐项一致。 */
export const REVIEWED_CONTEXT_KEYS = ['panel'] as const

/**
 * 受审代码拿到的上下文类型：一个只读的 panel 值。
 * 用类型别名（不是 interface）：它才能赋给宿主要求的 Record<string, unknown>。
 */
export type ReviewedContext = {
  readonly panel: Readonly<Record<string, unknown>>
}

/** 不允许出现在上下文里的东西：每项都是壳不提供的能力。 */
export const REVIEWED_CONTEXT_UNAVAILABLE = [
  'ctx（工具调用上下文）',
  'env / process.env（环境变量）',
  'secret / ctx.secret（密钥）',
  '文件系统读写',
  '网络请求',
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
    '同一个包的文件清单在加载前会被逐文件复核 sha256；运行中读不到 ctx.secret 或 process.env。',
    '隔离级别由用户在安装弹窗里选择，包自己不能选；工坊也不能替你选。',
  ]
  const text = [
    '受审代码 SDK（与壳实际传入的上下文一致）',
    `入口：${REVIEWED_ENTRYPOINT}`,
    '',
    'context 的键：',
    ...context.map((item) => `- ${item.key}：${item.description}`),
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
    context,
    unavailable: [...REVIEWED_CONTEXT_UNAVAILABLE],
    isolation,
    notes,
    text,
  }
}
