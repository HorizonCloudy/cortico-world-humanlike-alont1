/**
 * 常驻运行模式与常驻计时器（#124 / #75 §3）。
 *
 * - 模块清单 `run: once | resident` 决定运行模式；不声明时壳按端口/代码是否使用常驻能力判定。
 * - 常驻模块可以经 `context.timers`（set / cancel / list）登记由壳管理的周期计时器；
 *   计时器由壳持久化、可跨重启；到点时壳再调用 `run(context)`，上下文带 `context.timer = { id }`。
 * - 一次性（once）模块没有 `context.timers` 端口，不能使用常驻能力。
 */

/** 模块运行模式词表（#124）。 */
export const MODULE_RUN_MODES = ['once', 'resident'] as const

/** 常驻计时器的壳硬上限（作者不能调高）。 */
export const RESIDENT_TIMER_LIMITS = {
  /** 单个计时器 id 的字符上限（1–32，字母数字下划线连字符，首字符必须是字母或数字）。 */
  maxIdLength: 32,
  /** 最小周期：1 秒；低于它会把常驻模块变成忙循环。 */
  minIntervalMs: 1000,
  /** 最大周期：7 天。 */
  maxIntervalMs: 7 * 24 * 60 * 60 * 1000,
  /** 单个模块最多同时登记的计时器数。 */
  maxTimersPerModule: 8,
} as const

/** 计时器 id 的合法形状：1–32 个字母数字下划线连字符，首字符必须是字母或数字。 */
export const RESIDENT_TIMER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

/**
 * 入口源码是否引用常驻计时器端口（#159 P1-3）：壳判定「未声明 run 的模块按常驻处理」的
 * 单一来源（自动判定、安装预览常驻警告共用）；只要求源码提到 timers（含解构 / 别名），
 * 注释或字符串里的误报只会让模块按常驻处理，漏报由显式 run: resident 兜底。
 */
export function entryReferencesTimers(source: string): boolean {
  return /\btimers\b/.test(source)
}

/** 模块在某个内容哈希下是否以常驻模式运行。 */
export interface ResidentModuleRecord {
  readonly mode: 'resident'
  readonly timers: readonly ResidentTimerRecord[]
}

/** 一条由壳持久化的周期计时器。 */
export interface ResidentTimerRecord {
  readonly id: string
  readonly everyMs: number
  /** 下一次触发的挂钟时间（毫秒时间戳）。 */
  readonly nextAt: number
}
