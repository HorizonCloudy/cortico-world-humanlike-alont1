/**
 * 声明式时间规则（#59）：模块声明「每天 / 每周 / 间隔 / 冷却 / 进入状态后多久」，
 * 由共享的纯解释器算出到期规则与意图；壳只负责登记意图并交给主动联系调度器。
 *
 * 边界（与 #53 / #58 一致的分工）：
 * - 本文件是纯函数：不读环境、不写盘、不依赖宿主、不发送任何东西。
 *   本地时间由调用方注入（`localParts` / 判定输入里的 `local`），比较一律用绝对毫秒。
 * - 时间规则**只产生意图**：意图的内容是规则声明的文本，动作词只给意图分类，
 *   不执行状态动作、不发事件、不调模型。是否真的发送由壳的调度器决定
 *   （静默时段、最小间隔、每日额度、授权、写权都在那里）。
 * - 资源上限是壳给的硬常量，包只能在模块的 `timeLimits` 里降低。
 *
 * 确定性与时钟：
 * - 同一份规则、事实与 occurrence 记录永远得到同一份计划；
 * - 时钟回拨（now < 上次看到的时刻）：本次不产生意图，occurrence 不变（幂等）；
 * - 时钟前跳：只补最近一次（每天/每周按当前本地日期，间隔/冷却按最新槽位），
 *   不逐条补发。
 *
 * 夏令时（DST）：
 * - 「不存在的本地时刻」：本地分钟数还没到目标就一直不命中，跨过缺口后的第一个
 *   tick 才命中 → 等价于延后到下一 tick；
 * - 「重复的本地时刻」（回拨一小时）：去重键是本地日期 + 目标分钟（每天）或
 *   本地日期（每周），重复的小时里键相同 → 只命中一次。
 *
 * after-state 的计时：
 * - 状态进入目标值时记录 `armedAt`；它由壳持久化，重启后继续计时；
 * - 若重启时已经过了到期时刻（停机期间错过），壳把 `armedAt` 夹到当前时刻：
 *   不立即补发，也不无限等待（错过的一次不再补）。
 */
import { ERROR_CODES, type ErrorCode } from './constants.ts'
import { isRecord } from './guards.ts'
import type { StateDeclaration } from './state.ts'

/* ── 常量与上限 ─────────────────────────────────────────────────── */

/** 时间规则 id：与规则 id 同一类字符集，最长 32。 */
export const TIME_RULE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/

/** 五种时间表（封闭词表）。 */
export const TIME_SCHEDULE_KINDS = ['daily', 'weekly', 'interval', 'cooldown', 'after-state'] as const
export type TimeScheduleKind = (typeof TIME_SCHEDULE_KINDS)[number]

/** 星期词：周一 … 周日（本地日期决定）。 */
export const TIME_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type TimeWeekday = (typeof TIME_WEEKDAYS)[number]

/** 意图动作（封闭词表）：只给意图分类，不执行任何动作。 */
export const TIME_RULE_ACTIONS = ['contact', 'checkin', 'remind', 'celebrate'] as const
export type TimeRuleAction = (typeof TIME_RULE_ACTIONS)[number]

/** 包可以降低的上限键名（就是 timeLimits 的字段名）。 */
export const TIME_LIMIT_KEYS = [
  'maxRules',
  'maxPerTick',
  'maxIntentsPerTick',
  'maxOccurrences',
  'maxTextLength',
  'maxIntervalMinutes',
] as const
export type TimeLimitKey = (typeof TIME_LIMIT_KEYS)[number]

/** 一次时间规则求值的上限（包只能降低）。 */
export interface TimeLimits {
  /** 一个模块最多声明多少条时间规则。 */
  readonly maxRules: number
  /** 一次 tick 最多检查多少条到期规则。 */
  readonly maxPerTick: number
  /** 一次 tick 最多产生多少条意图。 */
  readonly maxIntentsPerTick: number
  /** occurrence 记录最多保留多少条。 */
  readonly maxOccurrences: number
  /** 规则文本的最大长度（字符）。 */
  readonly maxTextLength: number
  /** 间隔/冷却/after-state 的最大分钟数。 */
  readonly maxIntervalMinutes: number
}

/**
 * 硬上限：壳实现的常量，包只能在 timeLimits 里降低。
 * 值都不大：时间规则是轻量的时机偏好，不是脚本；上限保护一次 tick 不被规则拖垮。
 */
export const TIME_HARD_LIMITS: TimeLimits = {
  maxRules: 32,
  maxPerTick: 8,
  maxIntentsPerTick: 4,
  maxOccurrences: 64,
  maxTextLength: 2000,
  maxIntervalMinutes: 7 * 24 * 60,
}

/** 间隔/冷却/after-state 的最小分钟数：0 分钟会退化成每 tick 都到期。 */
export const TIME_MIN_INTERVAL_MINUTES = 1

/** 有效上限：硬常量与包声明逐项取小（包只能降低，不能放宽）。 */
export function effectiveTimeLimits(declared?: Partial<TimeLimits>): TimeLimits {
  const out: Record<TimeLimitKey, number> = { ...TIME_HARD_LIMITS }
  for (const key of TIME_LIMIT_KEYS) {
    const value = declared?.[key]
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
      out[key] = Math.min(out[key], value)
    }
  }
  return out as unknown as TimeLimits
}

/* ── 时间表 ─────────────────────────────────────────────────────── */

/** 每天 HH:MM（按调用方给的本地部件）。 */
export interface TimeScheduleDaily {
  readonly kind: 'daily'
  readonly at: string
}

/** 每周的若干天 HH:MM。 */
export interface TimeScheduleWeekly {
  readonly kind: 'weekly'
  readonly days: readonly TimeWeekday[]
  readonly at: string
}

/** 固定间隔：从第一次看到规则起，每 N 分钟最多一次。 */
export interface TimeScheduleInterval {
  readonly kind: 'interval'
  readonly everyMinutes: number
}

/** 冷却：任意时刻可到期，但两次之间至少 N 分钟。 */
export interface TimeScheduleCooldown {
  readonly kind: 'cooldown'
  readonly minutes: number
}

/** 进入某个状态值之后多久。 */
export interface TimeScheduleAfterState {
  readonly kind: 'after-state'
  readonly state: string
  readonly value: boolean | string | number
  readonly minutes: number
}

export type TimeSchedule =
  | TimeScheduleDaily
  | TimeScheduleWeekly
  | TimeScheduleInterval
  | TimeScheduleCooldown
  | TimeScheduleAfterState

/** 一条时间规则（校验器归一化后的形状）。 */
export interface TimeRule {
  readonly id: string
  readonly schedule: TimeSchedule
  /** 到期时写进意图的正文。 */
  readonly text: string
  /** 意图分类；不执行动作。 */
  readonly action: TimeRuleAction
}

/* ── 本地时间 ───────────────────────────────────────────────────── */

/**
 * 某一时刻的本地部件，由调用方注入（壳用 WorldContext.timezone + local-time.ts）。
 * weekday 与 Date.getUTCDay 一致：0 = 周日 … 6 = 周六。
 */
export interface TimeLocalParts {
  /** 本地日期 YYYY-MM-DD。 */
  readonly dayKey: string
  /** 本地一天里的第几分钟（0–1439）。 */
  readonly minutes: number
  /** 本地星期（0–6，0 = 周日）。 */
  readonly weekday: number
}

const DAY_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** 本地日期字符串的星期；不是真实日期时 undefined。 */
export function weekdayOfDayKey(dayKey: string): number | undefined {
  const match = DAY_KEY_PATTERN.exec(dayKey)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined
  }
  return date.getUTCDay()
}

/** HH:MM → 分钟数；不合法 undefined。 */
export function minutesOfClock(text: unknown): number | undefined {
  if (typeof text !== 'string') return undefined
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text.trim())
  if (match === null) return undefined
  return Number(match[1]) * 60 + Number(match[2])
}

/** 分钟数 → HH:MM（0–1439）。 */
export function clockText(minutes: number): string {
  const value = ((Math.trunc(minutes) % 1440) + 1440) % 1440
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`
}

/** 星期词 → 本地星期数字（周一 = 1 … 周日 = 0）。 */
export function weekdayNumber(day: TimeWeekday): number {
  return (TIME_WEEKDAYS.indexOf(day) + 1) % 7
}

/* ── occurrence ────────────────────────────────────────────────── */

/**
 * 一条规则的 occurrence 记录（壳按模块命名空间持久化，带 HMAC）。
 * 全部时刻都是 epoch 毫秒；字段都可选，缺省表示「还没有发生过」。
 */
export interface TimeOccurrence {
  readonly ruleId: string
  /** 上次求值时这条规则的时间表种类；种类变了，去重键不再通用。 */
  readonly kind?: TimeScheduleKind
  /** 最近一次产生意图的时刻。 */
  readonly lastFiredAt?: number
  /** 最近一次产生意图的去重键（单调递增：本地日期或槽位）。 */
  readonly lastKey?: string
  /** after-state：进入目标值的时刻（持久化，重启继续计时）。 */
  readonly armedAt?: number
  /** after-state：触发进入的那条状态记录的作用域文本（诊断与会话身份）。 */
  readonly scope?: string
  /** 最近一次触碰的时刻（保留期与上限淘汰用）。 */
  readonly seenAt: number
}

export type TimeOccurrences = Readonly<Record<string, TimeOccurrence>>

/** after-state 的当前观察：某条状态记录是否仍在目标值。 */
export interface TimeStateObservation {
  readonly ruleId: string
  /** 作用域键：同一规则可以有多条（每条状态记录一条）。 */
  readonly scopeKey: string
  readonly inTarget: boolean
  readonly scope?: string
}

/** occurrence 的键：非 after-state 只有规则 id；after-state 加上作用域键。 */
export function timeOccurrenceKey(ruleId: string, scopeKey = ''): string {
  return scopeKey === '' ? ruleId : `${ruleId}@${scopeKey}`
}

/* ── 判定输入与结果 ─────────────────────────────────────────────── */

/** 一次 tick 的事实：绝对时刻与本地部件（时区不合法时 undefined → fail-closed）。 */
export interface TimeFacts {
  readonly nowMs: number
  readonly local: TimeLocalParts | undefined
}

/** 被挡下的原因码。 */
export type TimeBlockCode = 'timezone' | 'rollback' | 'rule_limit' | 'intent_limit'

/** 一条被挡下的记录：给人看的原因。 */
export interface TimeBlock {
  readonly ruleId: string
  readonly code: TimeBlockCode
  readonly reason: string
}

/** 一条到期意图：壳据此调用 ProactiveScheduler.enqueue，自己不发送。 */
export interface TimeIntent {
  readonly ruleId: string
  readonly occurrenceKey: string
  /** 稳定事件键：同一 occurrence 只登记一次。 */
  readonly eventKey: string
  /** 意图正文（规则文本原样）。 */
  readonly content: string
  /** 为什么到期（写进意图理由与事件 meta）。 */
  readonly reason: string
  readonly action: TimeRuleAction
  /** 到期时刻（epoch 毫秒；不早于它才登记）。 */
  readonly dueAt: number
  /** after-state 的作用域文本。 */
  readonly scope?: string
}

export interface TimeEvaluationInput {
  readonly rules: readonly TimeRule[]
  readonly facts: TimeFacts
  readonly occurrences: TimeOccurrences
  /** 包降低后的上限；缺省硬常量。 */
  readonly limits?: Partial<TimeLimits>
  /** after-state 的当前观察；没有观察的规则不推进。 */
  readonly observations?: readonly TimeStateObservation[]
  /** 上一次 tick 看到的时刻（高水位）：now 比它小就是回拨。 */
  readonly lastSeenAt?: number
}

/** 一次求值的结果：意图、被挡记录、更新后的 occurrence 与被淘汰的键。 */
export interface TimeEvaluation {
  readonly intents: readonly TimeIntent[]
  readonly blocked: readonly TimeBlock[]
  readonly occurrences: TimeOccurrences
  /** 真正检查过的到期规则数（受 maxPerTick 约束）。 */
  readonly examined: number
  /** 时钟回拨：本次不产生意图。 */
  readonly rolledBack: boolean
  /** 因超过 maxOccurrences 被淘汰的记录键（规则会重新计时，有上限兜底）。 */
  readonly pruned: readonly string[]
}

/* ── 静态校验 ───────────────────────────────────────────────────── */

/** 一条时间规则声明的问题：错误码 + 原因 + 字段。 */
export interface TimeProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
}

const RULE_KEYS = [
  'id',
  'every',
  'at',
  'days',
  'everyMinutes',
  'minutes',
  'state',
  'value',
  'text',
  'action',
] as const

const KIND_KEYS: Readonly<Record<TimeScheduleKind, readonly string[]>> = {
  daily: ['id', 'every', 'at', 'text', 'action'],
  weekly: ['id', 'every', 'days', 'at', 'text', 'action'],
  interval: ['id', 'every', 'everyMinutes', 'text', 'action'],
  cooldown: ['id', 'every', 'minutes', 'text', 'action'],
  'after-state': ['id', 'every', 'state', 'value', 'minutes', 'text', 'action'],
}

/** 状态值是否满足声明的类型与范围；满足返回 undefined，否则给原因。 */
export function timeRuleValueProblem(
  declaration: StateDeclaration,
  value: unknown,
): string | undefined {
  switch (declaration.type) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : '必须是布尔值'
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '必须是有限数字'
      if (declaration.min !== undefined && value < declaration.min) {
        return `不能小于 ${declaration.min}`
      }
      if (declaration.max !== undefined && value > declaration.max) {
        return `不能大于 ${declaration.max}`
      }
      return undefined
    }
    case 'enum':
      return typeof value === 'string' && (declaration.values ?? []).includes(value)
        ? undefined
        : `必须是 ${(declaration.values ?? []).join('、')} 之一`
    case 'string':
      return typeof value === 'string' ? undefined : '必须是字符串'
  }
}

/**
 * 读 timeLimits：未知键、非整数、超出硬上限都拒绝整段（不悄悄回落到硬上限）。
 * 缺省字段沿用硬上限。
 */
export function readTimeLimits(
  raw: unknown,
  field: string,
): { limits?: Partial<TimeLimits>; problems: TimeProblem[] } {
  if (raw === undefined) return { problems: [] }
  const problems: TimeProblem[] = []
  if (!isRecord(raw)) {
    return {
      problems: [{ code: ERROR_CODES.TIME_LIMIT, message: 'timeLimits 必须是对象', field }],
    }
  }
  const limits: Partial<Record<TimeLimitKey, number>> = {}
  for (const key of Object.keys(raw).sort()) {
    if (!(TIME_LIMIT_KEYS as readonly string[]).includes(key)) {
      problems.push({
        code: ERROR_CODES.TIME_LIMIT,
        message: `timeLimits 含未知项 ${key}（可用：${TIME_LIMIT_KEYS.join('、')}）`,
        field,
      })
      continue
    }
    const value = raw[key]
    const max = TIME_HARD_LIMITS[key as TimeLimitKey]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
      problems.push({
        code: ERROR_CODES.TIME_LIMIT,
        message: `${key} 必须是 1–${max} 的整数（包只能降低壳的硬上限）`,
        field,
      })
      continue
    }
    limits[key as TimeLimitKey] = value
  }
  return problems.length === 0 ? { limits, problems } : { problems }
}

/**
 * 读 timeRules 并归一化。declarations 是本模块已声明的状态（含状态机状态），
 * limits 是模块的有效上限（硬常量或包降低后的值）。
 */
export function readTimeRules(
  raw: unknown,
  declarations: ReadonlyMap<string, StateDeclaration>,
  limits: TimeLimits,
  field: string,
): { rules?: TimeRule[]; problems: TimeProblem[] } {
  const problems: TimeProblem[] = []
  if (raw === undefined) return { problems }
  if (!Array.isArray(raw)) {
    return {
      problems: [{ code: ERROR_CODES.TIME_SHAPE, message: 'timeRules 必须是声明数组', field }],
    }
  }
  if (raw.length === 0) {
    return {
      problems: [
        { code: ERROR_CODES.TIME_SHAPE, message: 'timeRules 不能是空数组（没有就省略）', field },
      ],
    }
  }
  if (raw.length > limits.maxRules) {
    problems.push({
      code: ERROR_CODES.TIME_LIMIT,
      message: `一个模块最多 ${limits.maxRules} 条时间规则，现在有 ${raw.length} 条`,
      field,
    })
  }

  const ids = new Set<string>()
  const rules: TimeRule[] = []
  raw.forEach((item, index) => {
    const itemField = `${field}[${index}]`
    const before = problems.length
    if (!isRecord(item)) {
      problems.push({ code: ERROR_CODES.TIME_SHAPE, message: '时间规则必须是对象', field: itemField })
      return
    }
    for (const key of Object.keys(item).sort()) {
      if (!(RULE_KEYS as readonly string[]).includes(key)) {
        problems.push({
          code: ERROR_CODES.TIME_SHAPE,
          message: `时间规则不支持字段 ${key}（可用：${RULE_KEYS.join('、')}）`,
          field: itemField,
        })
      }
    }

    const id = item['id']
    let ruleId: string | undefined
    if (typeof id !== 'string' || !TIME_RULE_ID_PATTERN.test(id)) {
      problems.push({
        code: ERROR_CODES.TIME_RULE,
        message: 'id 必须是 1–32 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
        field: itemField,
      })
    } else if (ids.has(id)) {
      problems.push({
        code: ERROR_CODES.TIME_RULE,
        message: `同一模块里的时间规则 id 重复：${id}`,
        field: itemField,
      })
    } else {
      ids.add(id)
      ruleId = id
    }

    const kind = item['every']
    if (typeof kind !== 'string' || !(TIME_SCHEDULE_KINDS as readonly string[]).includes(kind)) {
      problems.push({
        code: ERROR_CODES.TIME_RULE,
        message: `every 必须是 ${TIME_SCHEDULE_KINDS.join('、')} 之一`,
        field: itemField,
      })
      return
    }
    const scheduleKind = kind as TimeScheduleKind
    const allowed = KIND_KEYS[scheduleKind]
    for (const key of RULE_KEYS) {
      if (item[key] !== undefined && !allowed.includes(key)) {
        problems.push({
          code: ERROR_CODES.TIME_RULE,
          message: `${scheduleKind} 时间表不支持字段 ${key}（可用：${allowed.join('、')}）`,
          field: itemField,
        })
      }
    }

    let schedule: TimeSchedule | undefined
    if (scheduleKind === 'daily' || scheduleKind === 'weekly') {
      const at = item['at']
      const atMinutes = minutesOfClock(at)
      if (atMinutes === undefined) {
        problems.push({
          code: ERROR_CODES.TIME_RULE,
          message: `at 必须是 HH:MM（00:00–23:59）：${JSON.stringify(at)}`,
          field: itemField,
        })
      }
      if (scheduleKind === 'daily') {
        if (atMinutes !== undefined) schedule = { kind: 'daily', at: clockText(atMinutes) }
      } else {
        const rawDays = item['days']
        const days: TimeWeekday[] = []
        if (!Array.isArray(rawDays) || rawDays.length === 0) {
          problems.push({
            code: ERROR_CODES.TIME_RULE,
            message: 'weekly 必须声明非空的 days 数组',
            field: itemField,
          })
        } else {
          for (const day of rawDays) {
            if (typeof day !== 'string' || !(TIME_WEEKDAYS as readonly string[]).includes(day)) {
              problems.push({
                code: ERROR_CODES.TIME_RULE,
                message: `days 里有未知的星期：${JSON.stringify(day)}（可用：${TIME_WEEKDAYS.join('、')}）`,
                field: itemField,
              })
            } else if (days.includes(day as TimeWeekday)) {
              problems.push({
                code: ERROR_CODES.TIME_RULE,
                message: `days 里有重复的星期：${day}`,
                field: itemField,
              })
            } else {
              days.push(day as TimeWeekday)
            }
          }
        }
        if (atMinutes !== undefined && days.length > 0) {
          schedule = { kind: 'weekly', days, at: clockText(atMinutes) }
        }
      }
    } else if (scheduleKind === 'interval' || scheduleKind === 'cooldown') {
      const key = scheduleKind === 'interval' ? 'everyMinutes' : 'minutes'
      const value = item[key]
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < TIME_MIN_INTERVAL_MINUTES ||
        value > limits.maxIntervalMinutes
      ) {
        problems.push({
          code: ERROR_CODES.TIME_RULE,
          message: `${key} 必须是 ${TIME_MIN_INTERVAL_MINUTES}–${limits.maxIntervalMinutes} 的整数分钟`,
          field: itemField,
        })
      } else {
        schedule =
          scheduleKind === 'interval'
            ? { kind: 'interval', everyMinutes: value }
            : { kind: 'cooldown', minutes: value }
      }
    } else {
      const stateName = item['state']
      const declaration =
        typeof stateName === 'string' ? declarations.get(stateName) : undefined
      if (declaration === undefined) {
        problems.push({
          code: ERROR_CODES.TIME_RULE,
          message: `after-state 的 state 必须是本模块已声明的状态：${JSON.stringify(stateName)}`,
          field: itemField,
        })
      }
      const value = item['value']
      if (declaration !== undefined) {
        const valueProblem = timeRuleValueProblem(declaration, value)
        if (valueProblem !== undefined) {
          problems.push({
            code: ERROR_CODES.TIME_RULE,
            message: `after-state 的 value 不满足状态 ${declaration.name} 的声明：${valueProblem}`,
            field: itemField,
          })
        }
      }
      const minutes = item['minutes']
      if (
        typeof minutes !== 'number' ||
        !Number.isInteger(minutes) ||
        minutes < TIME_MIN_INTERVAL_MINUTES ||
        minutes > limits.maxIntervalMinutes
      ) {
        problems.push({
          code: ERROR_CODES.TIME_RULE,
          message: `minutes 必须是 ${TIME_MIN_INTERVAL_MINUTES}–${limits.maxIntervalMinutes} 的整数分钟`,
          field: itemField,
        })
      }
      if (
        declaration !== undefined &&
        timeRuleValueProblem(declaration, value) === undefined &&
        typeof minutes === 'number'
      ) {
        schedule = {
          kind: 'after-state',
          state: declaration.name,
          value: value as boolean | string | number,
          minutes,
        }
      }
    }

    const text = item['text']
    if (typeof text !== 'string' || text.trim() === '') {
      problems.push({
        code: ERROR_CODES.TIME_RULE,
        message: 'text 必须是非空字符串',
        field: itemField,
      })
    } else if (text.length > limits.maxTextLength) {
      problems.push({
        code: ERROR_CODES.TIME_LIMIT,
        message: `text 最长 ${limits.maxTextLength} 个字符（现在 ${text.length}）`,
        field: itemField,
      })
    } else if (text.includes('\u0000')) {
      problems.push({
        code: ERROR_CODES.TIME_RULE,
        message: 'text 不能含 NUL 字符',
        field: itemField,
      })
    }

    const action = item['action'] ?? 'contact'
    if (
      typeof action !== 'string' ||
      !(TIME_RULE_ACTIONS as readonly string[]).includes(action)
    ) {
      problems.push({
        code: ERROR_CODES.TIME_RULE,
        message: `action 必须是 ${TIME_RULE_ACTIONS.join('、')} 之一`,
        field: itemField,
      })
    }

    if (
      problems.length === before &&
      ruleId !== undefined &&
      schedule !== undefined &&
      typeof text === 'string' &&
      typeof action === 'string'
    ) {
      rules.push({
        id: ruleId,
        schedule,
        text,
        action: action as TimeRuleAction,
      })
    }
  })

  return problems.length === 0 ? { rules, problems } : { problems }
}

/* ── 解释器（纯函数） ───────────────────────────────────────────── */

const MINUTE_MS = 60_000

/** 时间表的一行说明；回执与诊断共用。 */
export function timeScheduleText(schedule: TimeSchedule): string {
  switch (schedule.kind) {
    case 'daily':
      return `每天 ${schedule.at}`
    case 'weekly':
      return `每周 ${schedule.days.join('、')} ${schedule.at}`
    case 'interval':
      return `每 ${schedule.everyMinutes} 分钟`
    case 'cooldown':
      return `冷却 ${schedule.minutes} 分钟`
    case 'after-state':
      return `进入 ${schedule.state}=${JSON.stringify(schedule.value)} 后 ${schedule.minutes} 分钟`
  }
}

const withRecord = (
  occurrences: TimeOccurrences,
  key: string,
  record: TimeOccurrence,
): TimeOccurrences => ({ ...occurrences, [key]: record })

const dropRecord = (occurrences: TimeOccurrences, key: string): TimeOccurrences => {
  const next = { ...occurrences }
  delete next[key]
  return next
}

/** 一个到期候选：规则、occurrence 键、去重键与到期时刻。 */
interface Candidate {
  readonly rule: TimeRule
  readonly key: string
  readonly dedupeKey: string
  readonly dueAt: number
  readonly scope?: string
}

/**
 * 求值一次：算出到期规则与意图，更新 occurrence（不改输入对象）。
 *
 * 顺序是确定的：
 * 1. 时区不合法 → 只报 timezone，不产生意图；
 * 2. 时钟回拨 → 不产生意图，occurrence 原样返回；
 * 3. 逐条规则算出到期候选（纯比较，不读任何东西）；
 * 4. 候选按 (到期时刻, 规则 id, occurrence 键) 排序，最多检查 maxPerTick 条；
 * 5. 检查过的候选最多产生 maxIntentsPerTick 条意图，其余记 intent_limit，
 *    它们的 occurrence 不前进（下个 tick 重试）。
 */
export function evaluateTimeRules(input: TimeEvaluationInput): TimeEvaluation {
  const limits = effectiveTimeLimits(input.limits)
  const { nowMs, local } = input.facts
  let occurrences = input.occurrences
  const blocked: TimeBlock[] = []

  if (local === undefined) {
    return {
      intents: [],
      blocked: input.rules.map((rule) => ({
        ruleId: rule.id,
        code: 'timezone' as const,
        reason: '无法按时区计算本地时间：本次不判定，也不产生意图',
      })),
      occurrences,
      examined: 0,
      rolledBack: false,
      pruned: [],
    }
  }

  const rolledBack = input.lastSeenAt !== undefined && nowMs < input.lastSeenAt
  if (rolledBack) {
    return {
      intents: [],
      blocked: input.rules.map((rule) => ({
        ruleId: rule.id,
        code: 'rollback' as const,
        reason: `时钟回拨（现在 ${new Date(nowMs).toISOString()} 早于上次 ${new Date(input.lastSeenAt as number).toISOString()}）：本次不触发，规则状态不变`,
      })),
      occurrences,
      examined: 0,
      rolledBack: true,
      pruned: [],
    }
  }

  const observations = new Map<string, TimeStateObservation[]>()
  for (const observation of input.observations ?? []) {
    const list = observations.get(observation.ruleId) ?? []
    list.push(observation)
    observations.set(observation.ruleId, list)
  }

  const candidates: Candidate[] = []
  for (const rule of input.rules) {
    const schedule = rule.schedule
    if (schedule.kind === 'after-state') {
      const scoped = [...(observations.get(rule.id) ?? [])].sort((a, b) =>
        a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0,
      )
      for (const observation of scoped) {
        const key = timeOccurrenceKey(rule.id, observation.scopeKey)
        const record = occurrences[key] ?? { ruleId: rule.id, seenAt: nowMs }
        if (!observation.inTarget) {
          if (record.armedAt !== undefined) {
            occurrences = withRecord(occurrences, key, {
              ruleId: rule.id,
              seenAt: nowMs,
              ...(record.lastFiredAt === undefined ? {} : { lastFiredAt: record.lastFiredAt }),
              ...(record.lastKey === undefined ? {} : { lastKey: record.lastKey }),
              ...(observation.scope === undefined ? {} : { scope: observation.scope }),
            })
          }
          continue
        }
        let armedAt = record.armedAt
        if (armedAt === undefined) {
          // 本 tick 才看到进入目标：从现在起算，最早下个 tick 到期。
          armedAt = nowMs
          occurrences = withRecord(occurrences, key, {
            ...record,
            ruleId: rule.id,
            armedAt,
            seenAt: nowMs,
            ...(observation.scope === undefined ? {} : { scope: observation.scope }),
          })
          continue
        }
        const dedupeKey = `a:${armedAt}`
        if (record.lastKey === dedupeKey) continue;
        if (nowMs >= armedAt + schedule.minutes * MINUTE_MS) {
          candidates.push({
            rule,
            key,
            dedupeKey,
            dueAt: armedAt + schedule.minutes * MINUTE_MS,
            ...(observation.scope === undefined ? {} : { scope: observation.scope }),
          })
        }
      }
      continue
    }

    const key = rule.id
    const record = occurrences[key] ?? { ruleId: rule.id, seenAt: nowMs }
    // 时间表种类变了（作者改包）：旧的去重键不再通用，按新规则重新起算。
    const previousKey = record.kind === schedule.kind ? record.lastKey : undefined
    if (schedule.kind === 'daily' || schedule.kind === 'weekly') {
      const target = minutesOfClock(schedule.at)
      if (target === undefined || local.minutes < target) continue
      if (
        schedule.kind === 'weekly' &&
        !schedule.days.some((day) => weekdayNumber(day) === local.weekday)
      ) {
        continue
      }
      const dedupeKey = `${schedule.kind === 'daily' ? 'd' : 'w'}:${local.dayKey}`
      if (previousKey !== undefined && previousKey >= dedupeKey) continue
      candidates.push({ rule, key, dedupeKey, dueAt: nowMs })
      continue
    }

    if (schedule.kind === 'interval') {
      const anchor = record.armedAt ?? nowMs
      if (record.armedAt === undefined) {
        occurrences = withRecord(occurrences, key, { ...record, ruleId: rule.id, armedAt: anchor, seenAt: nowMs })
      }
      const span = schedule.everyMinutes * MINUTE_MS
      const slot = Math.floor((nowMs - anchor) / span)
      if (slot < 1) continue
      // 槽位补零后按字符串比较才是数值序（i:10 不能排在 i:9 前面）。
      const dedupeKey = `i:${String(slot).padStart(16, '0')}`
      if (previousKey !== undefined && previousKey >= dedupeKey) continue
      candidates.push({ rule, key, dedupeKey, dueAt: anchor + slot * span })
      continue
    }

    // 冷却：以上一次意图或第一次看到规则为锚点，至少隔 N 分钟。
    const anchor = record.lastFiredAt ?? record.armedAt ?? nowMs
    if (record.armedAt === undefined && record.lastFiredAt === undefined) {
      occurrences = withRecord(occurrences, key, { ...record, ruleId: rule.id, armedAt: anchor, seenAt: nowMs })
    }
    const span = schedule.minutes * MINUTE_MS
    if (record.lastFiredAt !== undefined && nowMs < record.lastFiredAt + span) continue
    const slot = Math.floor((nowMs - anchor) / span)
    const dedupeKey = `c:${anchor}:${String(slot).padStart(16, '0')}`
    candidates.push({ rule, key, dedupeKey, dueAt: anchor + slot * span })
  }

  candidates.sort(
    (a, b) =>
      a.dueAt - b.dueAt ||
      (a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );

  const intents: TimeIntent[] = []
  let examined = 0
  for (const candidate of candidates) {
    if (examined >= limits.maxPerTick) {
      blocked.push({
        ruleId: candidate.rule.id,
        code: 'rule_limit',
        reason: `本次 tick 已检查 ${limits.maxPerTick} 条到期规则（maxPerTick）：下个 tick 继续`,
      })
      continue
    }
    examined += 1;
    if (intents.length >= limits.maxIntentsPerTick) {
      blocked.push({
        ruleId: candidate.rule.id,
        code: 'intent_limit',
        reason: `本次 tick 已产生 ${limits.maxIntentsPerTick} 条意图（maxIntentsPerTick）：下个 tick 重试`,
      })
      continue
    }
    const reason = `时间规则 ${candidate.rule.id} 到期（${timeScheduleText(candidate.rule.schedule)}）`
    intents.push({
      ruleId: candidate.rule.id,
      occurrenceKey: candidate.key,
      eventKey: `${candidate.rule.id}:${candidate.dedupeKey}`,
      content: candidate.rule.text,
      reason,
      action: candidate.rule.action,
      dueAt: candidate.dueAt,
      ...(candidate.scope === undefined ? {} : { scope: candidate.scope }),
    })
    const record = occurrences[candidate.key] ?? { ruleId: candidate.rule.id, seenAt: nowMs }
    occurrences = withRecord(occurrences, candidate.key, {
      ...record,
      ruleId: candidate.rule.id,
      kind: candidate.rule.schedule.kind,
      lastFiredAt: nowMs,
      lastKey: candidate.dedupeKey,
      seenAt: nowMs,
    })
  }

  // occurrence 保留上限：先淘汰已不存在的规则，再按最近触碰时刻淘汰最旧的。
  const active = new Set(input.rules.map((rule) => rule.id))
  const pruned: string[] = []
  let keys = Object.keys(occurrences)
  if (keys.length > limits.maxOccurrences) {
    const sorted = [...keys].sort((a, b) => {
      const aRule = occurrences[a]?.ruleId ?? ''
      const bRule = occurrences[b]?.ruleId ?? ''
      const aActive = active.has(aRule) ? 1 : 0
      const bActive = active.has(bRule) ? 1 : 0
      if (aActive !== bActive) return aActive - bActive
      const aSeen = occurrences[a]?.seenAt ?? 0
      const bSeen = occurrences[b]?.seenAt ?? 0
      if (aSeen !== bSeen) return aSeen - bSeen
      return a < b ? -1 : a > b ? 1 : 0
    })
    for (const key of sorted.slice(0, keys.length - limits.maxOccurrences)) {
      occurrences = dropRecord(occurrences, key)
      pruned.push(key)
    }
    keys = Object.keys(occurrences)
  }

  return { intents, blocked, occurrences, examined, rolledBack: false, pruned }
}
