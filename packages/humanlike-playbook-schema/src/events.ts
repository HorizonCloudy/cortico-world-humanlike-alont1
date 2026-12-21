/**
 * 模块事件（#57）：模块清单里的 `events` 声明、封闭负载 schema、盖章信封与纯解释器。
 *
 * 一条事件只描述「谁发、发什么、谁能收」：
 * - emit：本模块可以发出的事件名 + 封闭的负载字段集。事件名以声明它的模块 id 开头
 *   （`<moduleId>.<local>`），同一包里跨模块唯一；信封再盖上包 id，所以来源可核。
 *   宿主保留名（message、response.*、qq.* 等）一律禁用。
 * - on：本模块接收哪个事件，命中后执行本模块的规则或动作序列。
 *
 * 负载是封闭字段集，只允许 boolean / string / number / enum / 有界数组：
 * 嵌套对象、函数、BigInt、循环引用、未知字段一律拒绝。校验失败整条丢弃并记回执，
 * 不进队列。手写校验器，零新增运行时依赖。
 *
 * 信封由壳盖章：包 id、模块 id、规则/动作 id、链 id、深度、时刻、作用域。
 * 发送方只能给事件名与负载，给不出也覆盖不了信封字段（EventEmission 里没有它们）。
 *
 * 总线是当轮、内存、World 实例级的：同步派发、顺序确定、不可重入；链上记
 * (事件名, 来源模块, 作用域哈希) 做循环检测；深度/事件数/链长/处理器数到上限即
 * 截断并停链，不抛错拖垮整轮；处理器抛错只记该条。不落盘：重启即丢。
 *
 * 纯函数：不读环境、不写盘、不依赖宿主；执行由调用方注入的回调完成。
 */
import { ERROR_CODES } from './constants.ts'
import { isRecord } from './guards.ts'
import { utf8Length } from './measure.ts'
import {
  expressionStateRefs,
  readRuleActions,
  type RuleAction,
  type RuleEmitContext,
  type RuleProblem,
} from './rules.ts'
import {
  decideScope,
  formatScope,
  intersectScopes,
  scopeWithin,
  type ScopeDecisionFacts,
  type ScopeDescriptor,
  type ScopePlane,
  type ScopeScene,
  type ScopeSourceTag,
} from './scope.ts'
import type { StateDeclaration } from './state.ts'
import type { CollectionDeclaration } from './collections.ts'

/* ── 事件名 ─────────────────────────────────────────────────────── */

/**
 * 事件名：小写字母数字开头，允许点、下划线、连字符，最长 64。
 * 声明时必须带上模块命名空间前缀 `<moduleId>.`，所以同一包里天然唯一。
 */
export const EVENT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** 负载字段名：小写字母开头，允许数字与下划线，最长 32。 */
export const EVENT_FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,31}$/

/**
 * 负载不得携带授权凭据：这些名字（及后缀）一律不是数据字段。
 * 来源只是审计信息，不是授权凭据；负载里放权限/级别/令牌只会引诱处理器拿它当授权。
 */
export const EVENT_FORBIDDEN_FIELD_NAMES: readonly string[] = [
  'permission',
  'permissions',
  'token',
  'authorization',
  'authorisation',
  'auth',
  'grant',
  'grants',
  'secret',
  'credential',
  'credentials',
]

/** 字段名是否在禁止之列：精确名，或带 _token / _level / _permission / _secret 后缀。 */
export function forbiddenPayloadFieldName(name: string): boolean {
  if (EVENT_FORBIDDEN_FIELD_NAMES.includes(name)) return true
  return ['_token', '_level', '_permission', '_secret', '_grant'].some((suffix) =>
    name.endsWith(suffix),
  )
}

/**
 * 宿主（Cortico 与它内置的通道）已经用掉的事件类型名。
 * 模块事件只在壳内流转、永不进宿主事件库；保留名是为了不让回执与日志
 * 把内部事件误认成宿主事件，也是给未来真接宿主时留的边界。
 */
export const EVENT_RESERVED_NAMES: readonly string[] = [
  'message',
  'msg',
  'notice',
  'tool',
  'turn',
  'response',
  'input',
  'output',
  'system',
  'user',
  'assistant',
  'error',
]

/** 宿主与壳自己的事件前缀：模块事件不得占用。 */
export const EVENT_RESERVED_PREFIXES: readonly string[] = [
  'humanlike.',
  'humanlike-',
  'cortico.',
  'core.',
  'persona.',
  'qq.',
  'console.',
  'bilibili.',
  'minecraft.',
  'response.',
  'openai.',
  'model.',
]

/** 事件名的问题；合法时 undefined。声明与信封共用这一条。 */
export function eventNameProblem(name: string): string | undefined {
  if (!EVENT_NAME_PATTERN.test(name)) {
    return `事件名不合法：${JSON.stringify(name)}（须为 1–64 位小写字母、数字或 . _ -，且以字母或数字开头）`
  }
  // 空段（m1..notice / m1.）不是命名空间：段必须非空，不留歧义。
  if (name.split('.').some((segment) => segment === '') || name.endsWith('-') || name.endsWith('_')) {
    return `事件名不能有空段或以 - _ 结尾：${name}`
  }
  for (const reserved of EVENT_RESERVED_NAMES) {
    if (name === reserved || name.startsWith(`${reserved}.`) || name.startsWith(`${reserved}-`)) {
      return `事件名不能占用宿主保留名 ${reserved}：${name}`
    }
  }
  for (const prefix of EVENT_RESERVED_PREFIXES) {
    if (name.startsWith(prefix)) return `事件名不能占用宿主保留前缀 ${prefix}：${name}`
  }
  return undefined
}

/* ── 资源上限：壳给硬常量，包只能降低 ───────────────────────────── */

/**
 * 硬上限（壳实现，包只能经 eventLimits 降低）。
 * 值都不大：事件链在工具调用内同步执行，平台没有执行预算，唯一中止是 signal。
 */
export const EVENT_HARD_LIMITS = {
  /** 传播深度：种子事件深度 0，处理器再发的事件深度 +1。 */
  maxDepth: 4,
  /** 一轮最多处理多少条事件（含种子）。 */
  maxEventsPerRound: 32,
  /** 一条链最多处理多少条事件。 */
  maxChainLength: 64,
  /** 一条事件最多投给多少个处理器。 */
  maxHandlersPerEvent: 8,
  /** 一条事件负载序列化后的字节上限。 */
  maxPayloadBytes: 2048,
  /** 负载里单个字符串 / 枚举值 / 数组元素的最大码点数。 */
  maxStringLength: 256,
  /** 一个处理器最多执行多少个动作。 */
  maxActionsPerHandler: 16,
} as const

export type EventLimitKey = keyof typeof EVENT_HARD_LIMITS

/** 包可以降低的上限键；键名就是清单里的字段名。 */
export const EVENT_LIMIT_KEYS = Object.keys(EVENT_HARD_LIMITS) as EventLimitKey[]

/** 一次事件派发的有效上限（硬常量或包降低后的值）。 */
export type EventLimits = { readonly [K in EventLimitKey]: number }

/** 一个模块最多声明多少个可发事件。 */
export const EVENT_MAX_PER_MODULE = 16

/** 一个模块最多声明多少个事件处理器。 */
export const EVENT_MAX_HANDLERS_PER_MODULE = 16

/** 一条事件最多多少个负载字段。 */
export const EVENT_MAX_FIELDS = 16

/** 一个 enum 字段最多多少个取值。 */
export const EVENT_MAX_ENUM_VALUES = 16

/** 一个数组字段最多多少项。 */
export const EVENT_ARRAY_MAX_ITEMS = 32

/**
 * eventLimits：包只能把七项上限降到硬常量以下。
 * 省略的键取硬常量；高于硬常量、非正整数、未知键都报错（fail-closed，不悄悄夹取）。
 */
export function readEventLimits(
  raw: unknown,
  field: string,
): { limits?: EventLimits; problems: RuleProblem[] } {
  if (raw === undefined) return { problems: [] }
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.EVENT_LIMIT, message: 'eventLimits 必须是对象', field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (!(EVENT_LIMIT_KEYS as readonly string[]).includes(key)) {
      problems.push({ code: ERROR_CODES.EVENT_LIMIT, message: `eventLimits 不支持字段 ${key}`, field })
    }
  }
  const limits: Record<EventLimitKey, number> = { ...EVENT_HARD_LIMITS }
  for (const key of EVENT_LIMIT_KEYS) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (
      !Number.isInteger(value) ||
      (value as number) < 1 ||
      (value as number) > EVENT_HARD_LIMITS[key]
    ) {
      problems.push({
        code: ERROR_CODES.EVENT_LIMIT,
        message: `${key} 必须是 1–${EVENT_HARD_LIMITS[key]} 的整数（包只能降低壳的硬上限）`,
        field,
      })
    } else {
      limits[key] = value as number
    }
  }
  return problems.length === 0 ? { limits, problems } : { problems }
}

/**
 * 一条链的有效上限：硬常量、参与者各自的 eventLimits 与调用方上限逐项取最小。
 * 只收窄：任何一方都不能把上限抬高。
 */
export function effectiveEventLimits(
  modules: readonly { readonly eventLimits?: EventLimits }[],
  override?: EventLimits,
): EventLimits {
  const limits: Record<EventLimitKey, number> = { ...EVENT_HARD_LIMITS }
  const lower = (candidate: EventLimits | undefined): void => {
    if (candidate === undefined) return
    for (const key of EVENT_LIMIT_KEYS) {
      limits[key] = Math.min(limits[key], candidate[key])
    }
  }
  for (const module of modules) lower(module.eventLimits)
  lower(override)
  return limits
}

/* ── 负载字段声明 ───────────────────────────────────────────────── */

/** 负载字段类型（封闭词表）。 */
export const EVENT_FIELD_TYPES = ['boolean', 'string', 'number', 'enum', 'array'] as const
export type EventFieldType = (typeof EVENT_FIELD_TYPES)[number]

/** 数组字段的元素类型：只允许标量。 */
export const EVENT_ARRAY_ITEM_TYPES = ['string', 'number'] as const
export type EventArrayItemType = (typeof EVENT_ARRAY_ITEM_TYPES)[number]

/** 一个负载字段的声明（校验器归一化后的形状）。 */
export interface EventFieldDeclaration {
  readonly name: string
  readonly type: EventFieldType
  /** 必填；缺省 false（可省略）。 */
  readonly required: boolean
  /** string / 数组字符串元素的最大码点数。 */
  readonly maxLength?: number
  /** number 的范围。 */
  readonly min?: number
  readonly max?: number
  /** enum 的封闭取值。 */
  readonly values?: readonly string[]
  /** 数组元素类型与项数上限（有界数组）。 */
  readonly itemType?: EventArrayItemType
  readonly maxItems?: number
}

/** 一个可发事件：名字 + 封闭字段集。 */
export interface EventEmitDeclaration {
  readonly name: string
  readonly fields: readonly EventFieldDeclaration[]
}

/**
 * 读一条 emit 声明。
 * names 是本包已出现过的事件名集合（跨模块唯一）；moduleId 是声明者自己的 id，
 * 事件名必须以 `<moduleId>.` 开头。
 */
export function readEventEmit(
  raw: unknown,
  moduleId: string,
  names: Set<string>,
  field: string,
): { declaration?: EventEmitDeclaration; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.EVENT_SHAPE, message: 'emit 条目必须是对象', field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (key !== 'name' && key !== 'fields') {
      problems.push({ code: ERROR_CODES.EVENT_SHAPE, message: `emit 不支持字段 ${key}`, field })
    }
  }
  const name = raw['name']
  if (typeof name !== 'string' || name.trim() === '') {
    problems.push({ code: ERROR_CODES.EVENT_NAME, message: '事件名必须是非空字符串', field })
  } else {
    const nameProblem = eventNameProblem(name)
    if (nameProblem !== undefined) {
      problems.push({ code: ERROR_CODES.EVENT_NAME, message: nameProblem, field })
    } else if (moduleId !== '' && !name.startsWith(`${moduleId}.`)) {
      problems.push({
        code: ERROR_CODES.EVENT_NAME,
        message: `事件名必须带声明它的模块命名空间：${name}（应以 ${moduleId}. 开头）`,
        field,
      })
    } else if (names.has(name)) {
      problems.push({ code: ERROR_CODES.DUP_EVENT_NAME, message: `事件名跨模块重复：${name}`, field })
    } else {
      names.add(name)
    }
  }

  const fields: EventFieldDeclaration[] = []
  const rawFields = raw['fields'];
  if (rawFields !== undefined) {
    if (!isRecord(rawFields)) {
      problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'fields 必须是字段名到声明的映射', field })
    } else {
      const entries = Object.entries(rawFields)
      if (entries.length > EVENT_MAX_FIELDS) {
        problems.push({
          code: ERROR_CODES.EVENT_FIELD,
          message: `一条事件最多 ${EVENT_MAX_FIELDS} 个字段，现在有 ${entries.length} 个`,
          field,
        })
      }
      const seen = new Set<string>()
      for (const [name, value] of entries) {
        if (!EVENT_FIELD_NAME_PATTERN.test(name)) {
          problems.push({
            code: ERROR_CODES.EVENT_FIELD,
            message: `字段名不合法：${JSON.stringify(name)}（小写字母开头，允许数字与下划线，最长 32）`,
            field: `${field}.fields`,
          })
          continue
        }
        if (forbiddenPayloadFieldName(name)) {
          problems.push({
            code: ERROR_CODES.EVENT_FIELD,
            message: `负载字段不能携带授权凭据：${name}（权限、级别、令牌、授权键都不是数据）`,
            field: `${field}.fields`,
          })
          continue
        }
        if (seen.has(name)) {
          problems.push({ code: ERROR_CODES.EVENT_FIELD, message: `字段重复：${name}`, field: `${field}.fields` })
          continue
        }
        seen.add(name)
        const result = readEventField(name, value, `${field}.fields.${name}`)
        problems.push(...result.problems)
        if (result.declaration !== undefined) fields.push(result.declaration)
      }
    }
  }
  return typeof name === 'string' && problems.length === 0
    ? { declaration: { name, fields }, problems }
    : { problems }
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 码点数：上限按人看到的字符算，不按 UTF-16 单元。 */
export const codePointLength = (text: string): number => [...text].length

/** 读一个负载字段声明；类型相关的键逐项校验，未知键拒绝。 */
function readEventField(
  name: string,
  raw: unknown,
  field: string,
): { declaration?: EventFieldDeclaration; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.EVENT_FIELD, message: '字段声明必须是对象', field }] }
  }
  const allowed = ['type', 'required', 'maxLength', 'min', 'max', 'values', 'items', 'maxItems']
  for (const key of Object.keys(raw).sort()) {
    if (!allowed.includes(key)) {
      problems.push({ code: ERROR_CODES.EVENT_FIELD, message: `字段不支持属性 ${key}`, field })
    }
  }
  const type = raw['type']
  if (typeof type !== 'string' || !(EVENT_FIELD_TYPES as readonly string[]).includes(type)) {
    return {
      problems: [
        ...problems,
        { code: ERROR_CODES.EVENT_FIELD, message: `type 必须是 ${EVENT_FIELD_TYPES.join('、')}`, field },
      ],
    }
  }
  const fieldType = type as EventFieldType
  const required = raw['required'];
  if (required !== undefined && typeof required !== 'boolean') {
    problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'required 必须是布尔值', field })
  }

  const declaration: {
    name: string
    type: EventFieldType
    required: boolean
    maxLength?: number
    min?: number
    max?: number
    values?: readonly string[]
    itemType?: EventArrayItemType
    maxItems?: number
  } = { name, type: fieldType, required: required === true }

  if (fieldType === 'string') {
    const maxLength = raw['maxLength']
    if (maxLength !== undefined) {
      if (
        !Number.isInteger(maxLength) ||
        (maxLength as number) < 1 ||
        (maxLength as number) > EVENT_HARD_LIMITS.maxStringLength
      ) {
        problems.push({
          code: ERROR_CODES.EVENT_FIELD,
          message: `maxLength 必须是 1–${EVENT_HARD_LIMITS.maxStringLength} 的整数`,
          field,
        })
      } else {
        declaration.maxLength = maxLength as number
      }
    }
  } else if (fieldType === 'number') {
    const min = raw['min']
    const max = raw['max']
    if (min !== undefined && !isFiniteNumber(min)) {
      problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'min 必须是有限数字', field })
    }
    if (max !== undefined && !isFiniteNumber(max)) {
      problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'max 必须是有限数字', field })
    }
    if (isFiniteNumber(min) && isFiniteNumber(max) && min > max) {
      problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'min 不能大于 max', field })
    }
    if (isFiniteNumber(min)) declaration.min = min
    if (isFiniteNumber(max)) declaration.max = max
  } else if (fieldType === 'enum') {
    const values = raw['values']
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.some((item) => typeof item !== 'string' || item.trim() === '')
    ) {
      problems.push({
        code: ERROR_CODES.EVENT_FIELD,
        message: 'enum 字段必须有非空的 values 字符串数组',
        field,
      })
    } else if (values.length > EVENT_MAX_ENUM_VALUES) {
      problems.push({
        code: ERROR_CODES.EVENT_FIELD,
        message: `enum 最多 ${EVENT_MAX_ENUM_VALUES} 个取值`,
        field,
      })
    } else if (new Set(values).size !== values.length) {
      problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'enum 的 values 不能重复', field })
    } else if (values.some((item) => codePointLength(item) > EVENT_HARD_LIMITS.maxStringLength)) {
      problems.push({
        code: ERROR_CODES.EVENT_FIELD,
        message: `enum 取值不能超过 ${EVENT_HARD_LIMITS.maxStringLength} 字符`,
        field,
      })
    } else {
      declaration.values = [...values]
    }
  } else if (fieldType === 'array') {
    const items = raw['items']
    if (!isRecord(items)) {
      problems.push({
        code: ERROR_CODES.EVENT_FIELD,
        message: '数组字段必须有 items（元素类型）',
        field,
      })
    } else {
      for (const key of Object.keys(items).sort()) {
        if (key !== 'type' && key !== 'maxLength') {
          problems.push({ code: ERROR_CODES.EVENT_FIELD, message: `items 不支持属性 ${key}`, field })
        }
      }
      const itemType = items['type']
      if (typeof itemType !== 'string' || !(EVENT_ARRAY_ITEM_TYPES as readonly string[]).includes(itemType)) {
        problems.push({
          code: ERROR_CODES.EVENT_FIELD,
          message: `items.type 必须是 ${EVENT_ARRAY_ITEM_TYPES.join('、')}`,
          field,
        })
      } else {
        declaration.itemType = itemType as EventArrayItemType
        if (itemType === 'string') {
          const itemMax = items['maxLength']
          if (itemMax !== undefined) {
            if (
              !Number.isInteger(itemMax) ||
              (itemMax as number) < 1 ||
              (itemMax as number) > EVENT_HARD_LIMITS.maxStringLength
            ) {
              problems.push({
                code: ERROR_CODES.EVENT_FIELD,
                message: `items.maxLength 必须是 1–${EVENT_HARD_LIMITS.maxStringLength} 的整数`,
                field,
              })
            } else {
              declaration.maxLength = itemMax as number
            }
          }
        } else if (items['maxLength'] !== undefined) {
          problems.push({ code: ERROR_CODES.EVENT_FIELD, message: 'number 数组元素不支持 maxLength', field })
        }
      }
    }
    const maxItems = raw['maxItems']
    if (
      !Number.isInteger(maxItems) ||
      (maxItems as number) < 1 ||
      (maxItems as number) > EVENT_ARRAY_MAX_ITEMS
    ) {
      problems.push({
        code: ERROR_CODES.EVENT_FIELD,
        message: `maxItems 必须是 1–${EVENT_ARRAY_MAX_ITEMS} 的整数（有界数组）`,
        field,
      })
    } else {
      declaration.maxItems = maxItems as number
    }
  } else {
    // boolean：不允许任何类型相关的键。
    for (const key of ['maxLength', 'min', 'max', 'values', 'items', 'maxItems'] as const) {
      if (raw[key] !== undefined) {
        problems.push({ code: ERROR_CODES.EVENT_FIELD, message: `boolean 字段不支持 ${key}`, field })
      }
    }
  }
  return problems.length === 0 ? { declaration, problems } : { problems }
}

/* ── 负载值 ─────────────────────────────────────────────────────── */

/** 负载字段的标量/数组值。 */
export type EventFieldValue = boolean | string | number | readonly (string | number)[]

/** 运行期的一个负载字段：值 + 来源作用域标记。 */
export interface EventPayloadField {
  readonly value: EventFieldValue
  /** 值来自已存数据时的来源作用域；派生值是交集后的范围。 */
  readonly source?: ScopeDescriptor
  /** 派生字段的全部来源标签（交集之后保留，用于审计）。 */
  readonly derived?: readonly ScopeSourceTag[]
}

/** 运行期负载：字段名 → 值 + 来源标记。 */
export type EventPayload = Readonly<Record<string, EventPayloadField>>

const valueTypeText = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

/**
 * 一个值是否满足字段声明；不满足时给原因。
 * seen 用来拒绝循环引用：数组只能含标量，嵌套对象一律不许。
 */
export function eventFieldValueProblem(
  declaration: EventFieldDeclaration,
  value: unknown,
  limits: EventLimits = EVENT_HARD_LIMITS,
  seen: Set<object> = new Set(),
): string | undefined {
  if (typeof value === 'function') return '负载字段不能是函数'
  if (typeof value === 'bigint') return '负载字段不能是 BigInt'
  if (value === undefined) return '负载字段不能是 undefined'
  const stringMax = Math.min(declaration.maxLength ?? limits.maxStringLength, limits.maxStringLength)
  switch (declaration.type) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `必须是布尔值（得到 ${valueTypeText(value)}）`
    case 'string':
      if (typeof value !== 'string') return `必须是字符串（得到 ${valueTypeText(value)}）`
      return codePointLength(value) > stringMax ? `字符串超过 ${stringMax} 字符` : undefined
    case 'number':
      if (!isFiniteNumber(value)) return `必须是有限数字（得到 ${valueTypeText(value)}）`
      if (declaration.min !== undefined && value < declaration.min) return `不能小于 ${declaration.min}`
      if (declaration.max !== undefined && value > declaration.max) return `不能大于 ${declaration.max}`
      return undefined
    case 'enum':
      return typeof value === 'string' && (declaration.values ?? []).includes(value)
        ? undefined
        : `必须是 ${(declaration.values ?? []).join('、')} 之一`
    case 'array': {
      if (!Array.isArray(value)) return `必须是有界数组（得到 ${valueTypeText(value)}）`
      if (seen.has(value)) return '循环引用'
      seen.add(value)
      try {
        if (value.length > (declaration.maxItems ?? EVENT_ARRAY_MAX_ITEMS)) {
          return `数组超过 ${declaration.maxItems ?? EVENT_ARRAY_MAX_ITEMS} 项`
        }
        for (const item of value) {
          if (declaration.itemType === 'number') {
            if (!isFiniteNumber(item)) return '数组元素必须是有限数字'
          } else {
            if (typeof item !== 'string') return '数组元素必须是字符串'
            if (codePointLength(item) > stringMax) return `数组元素超过 ${stringMax} 字符`
          }
        }
        return undefined
      } finally {
        seen.delete(value)
      }
    }
  }
}

/** 负载序列化后的字节数（字段名 + 值，键排序；不含来源标记）。 */
export function eventPayloadBytes(payload: Readonly<Record<string, EventFieldValue>>): number {
  const sorted: Record<string, EventFieldValue> = {}
  for (const key of Object.keys(payload).sort()) sorted[key] = payload[key] as EventFieldValue
  return utf8Length(JSON.stringify(sorted))
}

/**
 * 校验一份纯值负载（没有来源标记）：未知字段、缺必填、类型/范围/长度都查。
 * 成功时按声明顺序返回归一化值。
 */
export function validateEventPayload(
  declaration: EventEmitDeclaration,
  raw: unknown,
  limits: EventLimits = EVENT_HARD_LIMITS,
): { ok: true; values: Record<string, EventFieldValue> } | { ok: false; problems: string[] } {
  const problems: string[] = []
  let record: Record<string, unknown> = {}
  if (raw !== undefined) {
    if (!isRecord(raw)) {
      return { ok: false, problems: ['负载必须是对象'] }
    }
    record = raw
  }
  const fields = new Map(declaration.fields.map((item) => [item.name, item] as const))
  for (const key of Object.keys(record).sort()) {
    if (!fields.has(key)) problems.push(`事件 ${declaration.name} 没有声明字段 ${key}`)
  }
  const values: Record<string, EventFieldValue> = {}
  for (const field of declaration.fields) {
    // 字段可以叫 constructor：只认自有键，否则没写的字段会查到原型上的函数。
    const value = Object.hasOwn(record, field.name) ? record[field.name] : undefined
    if (value === undefined) {
      if (field.required) problems.push(`缺少必填字段 ${field.name}`)
      continue
    }
    const problem = eventFieldValueProblem(field, value, limits)
    if (problem !== undefined) problems.push(`字段 ${field.name}：${problem}`)
    else values[field.name] = value as EventFieldValue
  }
  if (problems.length > 0) return { ok: false, problems }
  const bytes = eventPayloadBytes(values)
  if (bytes > limits.maxPayloadBytes) {
    return { ok: false, problems: [`负载 ${bytes} 字节，超过上限 ${limits.maxPayloadBytes}`] }
  }
  return { ok: true, values }
}

/** 校验一份带来源标记的负载：值按字段声明查，来源标记原样保留。 */
export function validateEventPayloadFields(
  declaration: EventEmitDeclaration,
  payload: EventPayload,
  limits: EventLimits = EVENT_HARD_LIMITS,
): { ok: true } | { ok: false; problems: string[] } {
  const limitsFor = limits
  const problems: string[] = []
  const fields = new Map(declaration.fields.map((item) => [item.name, item] as const))
  for (const key of Object.keys(payload).sort()) {
    if (!fields.has(key)) problems.push(`事件 ${declaration.name} 没有声明字段 ${key}`)
  }
  const plain: Record<string, EventFieldValue> = {}
  for (const field of declaration.fields) {
    const entry = Object.hasOwn(payload, field.name) ? payload[field.name] : undefined
    if (entry === undefined) {
      if (field.required) problems.push(`缺少必填字段 ${field.name}`)
      continue
    }
    const problem = eventFieldValueProblem(field, entry.value, limitsFor)
    if (problem !== undefined) problems.push(`字段 ${field.name}：${problem}`)
    else plain[field.name] = entry.value
  }
  const bytes = eventPayloadBytes(plain)
  if (bytes > limits.maxPayloadBytes) {
    problems.push(`负载 ${bytes} 字节，超过上限 ${limits.maxPayloadBytes}`)
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems }
}

/** 负载的纯值视图：处理器表达可以用 `{{event.<字段>}}` 读取。 */
export function eventPayloadValues(payload: EventPayload): Record<string, EventFieldValue> {
  const values: Record<string, EventFieldValue> = {}
  for (const [key, entry] of Object.entries(payload)) values[key] = entry.value
  return values
}

/* ── 负载来源：字面量 / 状态 / 模板 ─────────────────────────────── */

/** 一份状态在当轮的值与数据范围（由壳的内存状态表提供）。 */
export interface EmitPayloadState {
  readonly value: unknown
  readonly scope: ScopeDescriptor
}

export interface ResolveEmitPayloadInput {
  readonly declaration: EventEmitDeclaration
  /** emit 动作里写的原始负载：字面量、{ state } 或 { template }。 */
  readonly spec: Readonly<Record<string, unknown>>
  readonly readState: (name: string) => EmitPayloadState | undefined
  readonly limits?: EventLimits
}

export type ResolveEmitPayloadResult =
  | { readonly ok: true; readonly payload: EventPayload }
  | { readonly ok: false; readonly reason: string; readonly field?: string }

/** 模板里的状态占位符与规则表达共用同一份语法：`{{state.<名字>}}`。 */
function renderTemplate(
  text: string,
  readState: (name: string) => EmitPayloadState | undefined,
): string {
  return text.replace(/\{\{state\.([a-z0-9][a-z0-9._-]{0,23})\}\}/g, (whole, name: string) => {
    const state = readState(name)
    return state === undefined ? whole : String(state.value)
  })
}

/**
 * 解析 emit 动作的负载。
 *
 * 携带已存数据的字段必须带来源：
 * - `{ state: 名字 }`：值是这份状态，来源是它的数据范围；
 * - `{ template: 文本 }`：派生值，来源是全部引用状态的 intersectScopes；冲突即拒绝。
 * 字面量没有来源。值再按事件的封闭字段集校验，缺必填或超字节上限同样拒绝。
 */
export function resolveEmitPayload(input: ResolveEmitPayloadInput): ResolveEmitPayloadResult {
  const limits = input.limits ?? EVENT_HARD_LIMITS
  const fields = new Map(input.declaration.fields.map((item) => [item.name, item] as const))
  const payload: Record<string, EventPayloadField> = {}
  for (const key of Object.keys(input.spec).sort()) {
    const field = fields.get(key)
    if (field === undefined) {
      return { ok: false, reason: `事件 ${input.declaration.name} 没有声明字段 ${key}`, field: key }
    }
    const raw = input.spec[key]
    if (typeof raw === 'boolean' || typeof raw === 'string' || typeof raw === 'number') {
      payload[key] = { value: raw }
      continue
    }
    if (Array.isArray(raw)) {
      payload[key] = { value: raw as readonly (string | number)[] }
      continue
    }
    if (!isRecord(raw)) {
      return {
        ok: false,
        reason: `字段 ${key} 只能是字面量、{ state } 或 { template }（得到 ${valueTypeText(raw)}）`,
        field: key,
      }
    }
    const keys = Object.keys(raw)
    if (keys.length === 1 && keys[0] === 'state') {
      const name = raw['state']
      if (typeof name !== 'string' || name.trim() === '') {
        return { ok: false, reason: `字段 ${key} 的 state 必须是非空字符串`, field: key }
      }
      const state = input.readState(name)
      if (state === undefined) {
        return { ok: false, reason: `字段 ${key} 引用的状态不可用：${name}`, field: key }
      }
      payload[key] = { value: state.value as EventFieldValue, source: state.scope }
      continue
    }
    if (keys.length === 1 && keys[0] === 'template') {
      const text = raw['template']
      if (typeof text !== 'string' || text.trim() === '') {
        return { ok: false, reason: `字段 ${key} 的 template 必须是非空字符串`, field: key }
      }
      const refs = expressionStateRefs(text)
      const sources: ScopeSourceTag[] = []
      for (const name of refs) {
        const state = input.readState(name)
        if (state === undefined) {
          return { ok: false, reason: `字段 ${key} 的模板引用了不可用的状态：${name}`, field: key }
        }
        sources.push({ source: `state:${name}`, scope: state.scope })
      }
      if (sources.length === 0) {
        payload[key] = { value: renderTemplate(text, input.readState) }
        continue
      }
      const intersection = intersectScopes(sources)
      if (!intersection.ok) {
        return {
          ok: false,
          reason: `字段 ${key} 是派生值，但来源范围冲突：${intersection.reason}`,
          field: key,
        }
      }
      payload[key] = {
        value: renderTemplate(text, input.readState),
        source: intersection.scope,
        derived: intersection.sources,
      }
      continue
    }
    return {
      ok: false,
      reason: `字段 ${key} 只能写 { state } 或 { template }，不支持 ${keys.sort().join('、')}`,
      field: key,
    }
  }
  for (const field of input.declaration.fields) {
    if (field.required && !Object.hasOwn(payload, field.name)) {
      return { ok: false, reason: `缺少必填字段 ${field.name}`, field: field.name }
    }
  }
  const checked = validateEventPayloadFields(input.declaration, payload, limits)
  if (!checked.ok) return { ok: false, reason: checked.problems.join('；') }
  return { ok: true, payload }
}

/* ── 处理器声明 ─────────────────────────────────────────────────── */

/** 一个事件处理器：命中的事件 + 要执行的规则或内联动作。 */
export interface EventHandlerDeclaration {
  readonly event: string
  /** 引用本模块规则（按声明顺序执行）。 */
  readonly rules: readonly string[]
  /** 内联动作序列（与规则动作同一套校验与执行路径）。 */
  readonly actions: readonly RuleAction[]
}

/** 一个模块的事件声明（清单 events 段归一化后的形状）。 */
export interface ModuleEvents {
  readonly emit: readonly EventEmitDeclaration[]
  readonly on: readonly EventHandlerDeclaration[]
}

/**
 * 读一条 on 处理器。
 * ruleIds 是本模块已声明的规则 id；declarations 是本模块状态；emitContext 让动作序列
 * 也能写 emit。rules 与 actions 二选一。
 */
export function readEventHandler(
  raw: unknown,
  ruleIds: ReadonlySet<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  emitContext: RuleEmitContext,
  field: string,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): { handler?: EventHandlerDeclaration; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.EVENT_HANDLER, message: 'on 条目必须是对象', field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (!['event', 'rules', 'actions'].includes(key)) {
      problems.push({ code: ERROR_CODES.EVENT_HANDLER, message: `on 不支持字段 ${key}`, field })
    }
  }
  const event = raw['event']
  if (typeof event !== 'string' || event.trim() === '') {
    problems.push({ code: ERROR_CODES.EVENT_NAME, message: 'event 必须是非空字符串', field })
  } else {
    const nameProblem = eventNameProblem(event)
    if (nameProblem !== undefined) {
      problems.push({ code: ERROR_CODES.EVENT_NAME, message: nameProblem, field })
    }
  }

  const hasRules = Object.hasOwn(raw, 'rules')
  const hasActions = Object.hasOwn(raw, 'actions')
  if (hasRules === hasActions) {
    problems.push({
      code: ERROR_CODES.EVENT_HANDLER,
      message: 'rules 与 actions 必须二选一（至少一个）',
      field,
    })
  }
  const rules: string[] = []
  if (hasRules) {
    const value = raw['rules']
    if (!Array.isArray(value) || value.length === 0) {
      problems.push({ code: ERROR_CODES.EVENT_HANDLER, message: 'rules 必须是非空规则 id 数组', field })
    } else {
      for (const item of value) {
        if (typeof item !== 'string' || !ruleIds.has(item)) {
          problems.push({
            code: ERROR_CODES.EVENT_HANDLER,
            message: `rules 引用了本模块未声明的规则：${String(item)}`,
            field,
          })
          continue
        }
        if (rules.includes(item)) {
          problems.push({ code: ERROR_CODES.EVENT_HANDLER, message: `rules 里重复：${item}`, field })
          continue
        }
        rules.push(item)
      }
    }
  }
  let actions: RuleAction[] = []
  if (hasActions) {
    const result = readRuleActions(
      raw['actions'],
      declarations,
      `${field}.actions`,
      EVENT_HARD_LIMITS.maxActionsPerHandler,
      '一个事件处理器',
      emitContext,
      collections === undefined ? {} : { collections },
    )
    problems.push(...result.problems)
    actions = result.actions
  }
  return typeof event === 'string' && problems.length === 0
    ? { handler: { event, rules, actions }, problems }
    : { problems }
}

/**
 * 规则动作里的 emit 校验上下文：事件名集合 + 负载读取。
 * 由本文件提供，rules.ts 只认结构（不反向依赖 events.ts）。
 */
export function emitContextOf(
  emit: readonly EventEmitDeclaration[],
  declarations: ReadonlyMap<string, StateDeclaration>,
  limits: EventLimits = EVENT_HARD_LIMITS,
): RuleEmitContext {
  const byName = new Map(emit.map((item) => [item.name, item] as const))
  return {
    eventNames: new Set(byName.keys()),
    readPayload: (event, payload, field) => {
      const problems: RuleProblem[] = []
      const declaration = byName.get(event)
      if (declaration === undefined) {
        problems.push({
          code: ERROR_CODES.EVENT_NAME,
          message: `emit 只能发本模块声明的事件：${event}`,
          field,
        })
        return problems
      }
      let record: Record<string, unknown> = {}
      if (payload !== undefined) {
        if (!isRecord(payload)) {
          problems.push({ code: ERROR_CODES.EVENT_PAYLOAD, message: 'payload 必须是对象', field })
          return problems
        }
        record = payload
      }
      const fields = new Map(declaration.fields.map((item) => [item.name, item] as const))
      for (const key of Object.keys(record).sort()) {
        const fieldDeclaration = fields.get(key)
        if (fieldDeclaration === undefined) {
          problems.push({
            code: ERROR_CODES.EVENT_PAYLOAD,
            message: `事件 ${event} 没有声明字段 ${key}`,
            field,
          })
          continue
        }
        const value = record[key]
        if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number' || Array.isArray(value)) {
          const problem = eventFieldValueProblem(fieldDeclaration, value, limits)
          if (problem !== undefined) {
            problems.push({ code: ERROR_CODES.EVENT_PAYLOAD, message: `字段 ${key}：${problem}`, field })
          }
          continue
        }
        if (isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'state')) {
          const name = value['state']
          if (typeof name !== 'string' || !declarations.has(name)) {
            problems.push({
              code: ERROR_CODES.EVENT_PAYLOAD,
              message: `字段 ${key} 引用了未声明的状态：${String(name)}`,
              field,
            })
          }
          continue
        }
        if (isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'template')) {
          const text = value['template']
          if (typeof text !== 'string' || text.trim() === '') {
            problems.push({
              code: ERROR_CODES.EVENT_PAYLOAD,
              message: `字段 ${key} 的 template 必须是非空字符串`,
              field,
            })
            continue
          }
          for (const name of expressionStateRefs(text)) {
            if (!declarations.has(name)) {
              problems.push({
                code: ERROR_CODES.EVENT_PAYLOAD,
                message: `字段 ${key} 的模板引用了未声明的状态：${name}`,
                field,
              })
            }
          }
          continue
        }
        problems.push({
          code: ERROR_CODES.EVENT_PAYLOAD,
          message: `字段 ${key} 只能是字面量、{ state } 或 { template }`,
          field,
        })
      }
      for (const item of declaration.fields) {
        if (item.required && !Object.hasOwn(record, item.name)) {
          problems.push({
            code: ERROR_CODES.EVENT_PAYLOAD,
            message: `事件 ${event} 缺少必填字段 ${item.name}`,
            field,
          })
        }
      }
      return problems
    },
  }
}

/* ── 信封与链 ───────────────────────────────────────────────────── */

/** 信封来源：壳盖章，发送方给不出。 */
export interface EventSourceRef {
  readonly packId: string
  readonly moduleId: string
  readonly ruleId?: string
  readonly actionIndex?: number
  readonly implementationId?: string
}

/** 一条已盖章的事件。字段全部由壳（本文件的 runEventChain）填写。 */
export interface ModuleEventEnvelope {
  readonly id: string
  readonly chainId: string
  readonly event: string
  readonly source: EventSourceRef
  readonly depth: number
  readonly at: number
  readonly scope: ScopeDescriptor
  readonly payload: EventPayload
}

/** 发送方唯一能提供的东西：事件名 + 已解析负载（+ 审计用的规则/动作 id）。 */
export interface EventEmission {
  readonly event: string
  readonly payload: EventPayload
  readonly ruleId?: string
  readonly actionIndex?: number
  readonly implementationId?: string
}

/** 一个模块在链里的视图：声明与处理器。 */
export interface EventModule {
  readonly id: string
  readonly emits: readonly EventEmitDeclaration[]
  readonly handlers: readonly EventHandlerDeclaration[]
  readonly eventLimits?: EventLimits
}

/** 接收方的作用域事实：请求范围 + 判定需要的活事实。 */
export interface EventChainScopeFacts {
  readonly request: ScopeDescriptor
  readonly speakers: ReadonlySet<string>
  readonly work: boolean
  readonly scene: ScopeScene
  readonly plane?: ScopePlane
}

/** 递到处理器手上的一步：已盖章信封 + 处理器声明。 */
export interface EventHandlerStep {
  readonly envelope: ModuleEventEnvelope
  readonly handlerModuleId: string
  readonly handler: EventHandlerDeclaration
  readonly depth: number
}

/** 处理器执行的结果：执行、策略跳过、失败或中止。 */
export type EventHandlerOutcome =
  | {
      readonly kind: 'executed'
      readonly text?: string
      readonly emissions?: readonly EventEmission[]
      /** 至少执行了一个有副作用的动作（写状态）。 */
      readonly acted?: boolean
    }
  | { readonly kind: 'skipped'; readonly reason: string; readonly code?: EventReason }
  | {
      readonly kind: 'failed'
      readonly reason: string
      readonly code?: EventReason
      /** 失败前是否已有副作用。 */
      readonly acted?: boolean
    }
  | { readonly kind: 'aborted'; readonly reason?: string }

/**
 * 中止信号的最小结构：只读 aborted。
 * 共享包不依赖 DOM / Node 类型；宿主的 AbortSignal 结构上就满足它。
 */
export interface EventAbortSignal {
  readonly aborted: boolean
}

export interface EventChainInput {
  readonly modules: readonly EventModule[]
  readonly scopeOf: (moduleId: string) => EventChainScopeFacts
  readonly seed: readonly EventEmission[]
  readonly seedModuleId: string
  readonly chainId: string
  readonly now: number
  readonly limits?: EventLimits
  readonly execute: (step: EventHandlerStep) => EventHandlerOutcome
  readonly signal?: EventAbortSignal
}

/** 运行期原因码：回执只按它分支，不按文案。 */
export const EVENT_REASONS = {
  /** 负载或声明不合 schema。 */
  SCHEMA: 'event.schema',
  /** 来源模块不存在或事件未声明。 */
  UNKNOWN: 'event.unknown',
  /** 跨包 / 跨会话 / 跨人，或 decideScope 拒绝。 */
  SCOPE: 'event.scope',
  /** 负载字段的来源范围对接收方不可见。 */
  SCOPE_PAYLOAD: 'event.payload_scope',
  /** 处理器动作未授权 / 级别不足。 */
  UNAUTHORIZED: 'event.unauthorized',
  /** 触及深度、数量、链长或处理器数上限。 */
  LIMIT: 'event.limit',
  /** 循环：同一 (事件名, 来源模块, 作用域) 再次出现。 */
  LOOP: 'event.loop',
  /** 处理器抛错或执行失败。 */
  HANDLER: 'event.handler_error',
  /** 调用已中止。 */
  ABORTED: 'event.aborted',
  /** 同一条链重入派发。 */
  REENTRANT: 'event.reentrant',
  /** 没有任何模块处理这个事件。 */
  NO_HANDLER: 'event.no_handler',
  /** 处理器策略跳过。 */
  SKIPPED: 'event.skipped',
} as const
export type EventReason = (typeof EVENT_REASONS)[keyof typeof EVENT_REASONS]

/** 截断原因：链被安全停下，不是抛错。 */
export type EventTruncateReason = 'depth' | 'events' | 'chain' | 'handlers' | 'loop' | 'aborted'

/** 一条回执：逐条记 emit/handle/drop/truncate 与确定原因码。 */
export interface EventReceipt {
  readonly kind: 'emit' | 'handle' | 'drop' | 'truncate'
  readonly event: string
  readonly source: EventSourceRef
  readonly depth: number
  readonly handlerModule?: string
  readonly reason?: EventReason
  readonly message?: string
  /** 这一步的作用域（工坊预览逐步骤显示）。 */
  readonly scope?: ScopeDescriptor
}

/** 一次事件链的结论。 */
export interface EventChainResult {
  readonly chainId: string
  readonly receipts: readonly EventReceipt[]
  readonly emitted: number
  readonly handled: number
  readonly dropped: number
  readonly truncated?: { readonly reason: EventTruncateReason; readonly message: string }
  /** 至少一个处理器动作执行过（副作用可能已发生）。 */
  readonly acted: boolean
  /** 有副作用但没跑完（中止 / 失败）：调用方按结果未知收尾，不重试。 */
  readonly incomplete: boolean
  readonly text: string
}

const aborted = (signal: EventAbortSignal | undefined): boolean => signal?.aborted === true

/** 作用域哈希：FNV-1a 32 位，只用于循环检测的键，不做安全用途。 */
export function scopeHash(scope: ScopeDescriptor): string {
  let hash = 0x811c9dc5
  for (const char of formatScope(scope)) {
    hash ^= char.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const decisionFacts = (
  facts: EventChainScopeFacts,
  now: number,
  packLevel = false,
): ScopeDecisionFacts => ({
  action: 'read',
  now,
  speakers: facts.speakers,
  workScene: facts.work,
  scene: facts.scene,
  plane: facts.plane ?? 'conversation',
  ...(packLevel ? { packLevel: true } : {}),
})

/** 包级数据：没有位置、会话与主体，只按包隔离。 */
const isPackLevel = (scope: ScopeDescriptor): boolean =>
  scope.location === undefined && scope.session === undefined && scope.subject === undefined

/**
 * 跑一条事件链：同步、顺序确定、不可重入。
 *
 * 顺序：种子按给定顺序入队；队列先进先出；接收方按模块声明顺序、处理器按声明顺序。
 * 循环检测键是 (事件名, 来源模块, 作用域哈希)，重复即截断整条链并记 loop。
 * 深度/事件数/链长/处理器数到上限同样截断停链；处理器抛错只记该条并继续。
 */
export function runEventChain(input: EventChainInput): EventChainResult {
  const modules = new Map(input.modules.map((item) => [item.id, item] as const))
  const limits = effectiveEventLimits(input.modules, input.limits)
  const receipts: EventReceipt[] = []
  const visited = new Set<string>()
  const queue: Array<{ emission: EventEmission; sourceModuleId: string; depth: number }> = []
  let seq = 0
  let emitted = 0
  let handled = 0
  let dropped = 0
  let acted = false
  let incomplete = false
  let truncated: EventChainResult['truncated']

  const stop = (reason: EventTruncateReason, message: string, event: string, depth: number): void => {
    truncated = truncated ?? { reason, message }
    receipts.push({
      kind: 'truncate',
      event,
      source: { packId: input.scopeOf(input.seedModuleId).request.pack, moduleId: input.seedModuleId },
      depth,
      reason: EVENT_REASONS.LIMIT,
      message,
    })
  }

  for (const emission of input.seed) {
    queue.push({ emission, sourceModuleId: input.seedModuleId, depth: 0 })
  }

  while (queue.length > 0) {
    if (aborted(input.signal)) {
      stop('aborted', '调用已中止：事件链停下', queue[0]?.emission.event ?? '*', queue[0]?.depth ?? 0)
      break
    }
    const item = queue.shift()
    if (item === undefined) break
    if (emitted >= limits.maxEventsPerRound) {
      stop('events', `一轮最多 ${limits.maxEventsPerRound} 条事件`, item.emission.event, item.depth)
      break
    }
    if (emitted >= limits.maxChainLength) {
      stop('chain', `链总长最多 ${limits.maxChainLength} 条事件`, item.emission.event, item.depth)
      break
    }
    if (item.depth > limits.maxDepth) {
      stop('depth', `传播深度超过 ${limits.maxDepth}`, item.emission.event, item.depth)
      break
    }
    const emitter = modules.get(item.sourceModuleId)
    if (emitter === undefined) {
      dropped += 1
      receipts.push({
        kind: 'drop',
        event: item.emission.event,
        source: { packId: input.scopeOf(input.seedModuleId).request.pack, moduleId: item.sourceModuleId },
        depth: item.depth,
        reason: EVENT_REASONS.UNKNOWN,
        message: `来源模块不存在：${item.sourceModuleId}`,
      })
      continue
    }
    const emitterFacts = input.scopeOf(emitter.id)
    const declaration = emitter.emits.find((entry) => entry.name === item.emission.event)
    if (declaration === undefined) {
      dropped += 1
      receipts.push({
        kind: 'drop',
        event: item.emission.event,
        source: { packId: emitterFacts.request.pack, moduleId: emitter.id },
        depth: item.depth,
        reason: EVENT_REASONS.SCHEMA,
        message: `模块 ${emitter.id} 没有声明事件 ${item.emission.event}`,
      })
      continue
    }
    const checked = validateEventPayloadFields(declaration, item.emission.payload, limits)
    if (!checked.ok) {
      dropped += 1
      receipts.push({
        kind: 'drop',
        event: item.emission.event,
        source: { packId: emitterFacts.request.pack, moduleId: emitter.id },
        depth: item.depth,
        reason: EVENT_REASONS.SCHEMA,
        message: checked.problems.join('；'),
      })
      continue
    }
    // 信封只在这里盖章：来源模块、包、深度、时刻、作用域都来自链，不来自发送方。
    const source: EventSourceRef = {
      packId: emitterFacts.request.pack,
      moduleId: emitter.id,
      ...(item.emission.ruleId === undefined ? {} : { ruleId: item.emission.ruleId }),
      ...(item.emission.actionIndex === undefined ? {} : { actionIndex: item.emission.actionIndex }),
      ...(item.emission.implementationId === undefined
        ? {}
        : { implementationId: item.emission.implementationId }),
    }
    const envelope: ModuleEventEnvelope = {
      id: `${input.chainId}:${seq}`,
      chainId: input.chainId,
      event: item.emission.event,
      source,
      depth: item.depth,
      at: input.now,
      scope: emitterFacts.request,
      payload: item.emission.payload,
    }
    seq += 1
    emitted += 1
    receipts.push({
      kind: 'emit',
      event: envelope.event,
      source,
      depth: envelope.depth,
      scope: envelope.scope,
    })

    const loopKey = `${envelope.event}|${source.moduleId}|${scopeHash(envelope.scope)}`
    if (visited.has(loopKey)) {
      stop(
        'loop',
        `事件 ${envelope.event} 从模块 ${source.moduleId} 在同一作用域里重复出现：判为循环`,
        envelope.event,
        envelope.depth,
      )
      break
    }
    visited.add(loopKey)

    const receivers = input.modules.filter((module) =>
      module.handlers.some((handler) => handler.event === envelope.event),
    )
    if (receivers.length === 0) {
      dropped += 1
      receipts.push({
        kind: 'drop',
        event: envelope.event,
        source,
        depth: envelope.depth,
        scope: envelope.scope,
        reason: EVENT_REASONS.NO_HANDLER,
        message: '没有模块处理这个事件',
      })
      continue
    }

    let handlerCount = 0
    let eventStopped = false
    for (const receiver of receivers) {
      const receiverFacts = input.scopeOf(receiver.id)
      for (const handler of receiver.handlers) {
        if (handler.event !== envelope.event) continue
        if (handlerCount >= limits.maxHandlersPerEvent) {
          stop(
            'handlers',
            `一条事件最多 ${limits.maxHandlersPerEvent} 个处理器`,
            envelope.event,
            envelope.depth,
          )
          eventStopped = true
          break
        }
        // 接收方不得比事件本身更宽（跨会话 / 跨人 / 跨包在这里就被挡下）。
        if (!scopeWithin(receiverFacts.request, envelope.scope)) {
          dropped += 1
          receipts.push({
            kind: 'drop',
            event: envelope.event,
            source,
            depth: envelope.depth,
            scope: envelope.scope,
            handlerModule: receiver.id,
            reason: EVENT_REASONS.SCOPE,
            message: '接收方范围比事件范围更宽（跨包 / 跨会话 / 跨人一律不投）',
          })
          continue
        }
        const decision = decideScope(
          envelope.scope,
          receiverFacts.request,
          decisionFacts(receiverFacts, input.now),
        )
        if (!decision.allowed) {
          dropped += 1
          receipts.push({
            kind: 'drop',
            event: envelope.event,
            source,
            depth: envelope.depth,
            scope: envelope.scope,
            handlerModule: receiver.id,
            reason: EVENT_REASONS.SCOPE,
            message: `${decision.rule}：${decision.reason}`,
          })
          continue
        }
        const payloadDenied = payloadScopeProblem(envelope.payload, receiverFacts, input.now)
        if (payloadDenied !== undefined) {
          dropped += 1
          receipts.push({
            kind: 'drop',
            event: envelope.event,
            source,
            depth: envelope.depth,
            scope: envelope.scope,
            handlerModule: receiver.id,
            reason: EVENT_REASONS.SCOPE_PAYLOAD,
            message: payloadDenied,
          })
          continue
        }

        handlerCount += 1
        let outcome: EventHandlerOutcome
        try {
          outcome = input.execute({
            envelope,
            handlerModuleId: receiver.id,
            handler,
            depth: envelope.depth,
          })
        } catch (error) {
          outcome = {
            kind: 'failed',
            reason: messageOf(error),
            code: EVENT_REASONS.HANDLER,
          }
        }
        if (outcome.kind === 'aborted') {
          stop(
            'aborted',
            outcome.reason ?? '调用已中止：事件链停下',
            envelope.event,
            envelope.depth,
          )
          eventStopped = true
          break
        }
        if (outcome.kind === 'executed') {
          handled += 1
          if (outcome.acted === true) acted = true
          receipts.push({
            kind: 'handle',
            event: envelope.event,
            source,
            depth: envelope.depth,
            scope: envelope.scope,
            handlerModule: receiver.id,
            ...(outcome.text === undefined ? {} : { message: outcome.text }),
          })
          for (const emission of outcome.emissions ?? []) {
            queue.push({ emission, sourceModuleId: receiver.id, depth: envelope.depth + 1 })
          }
        } else {
          dropped += 1
          // 失败前已有副作用：整条链按「有副作用未完成」收尾，绝不重试。
          if (outcome.kind === 'failed' && outcome.acted === true) {
            incomplete = true
            acted = true
          }
          receipts.push({
            kind: 'drop',
            event: envelope.event,
            source,
            depth: envelope.depth,
            scope: envelope.scope,
            handlerModule: receiver.id,
            reason:
              outcome.code ?? (outcome.kind === 'skipped' ? EVENT_REASONS.SKIPPED : EVENT_REASONS.HANDLER),
            message: outcome.reason,
          })
        }
      }
      if (eventStopped) break
    }
    if (eventStopped) break
  }

  const result: Omit<EventChainResult, 'text'> = {
    chainId: input.chainId,
    receipts,
    emitted,
    handled,
    dropped,
    ...(truncated === undefined ? {} : { truncated }),
    acted,
    incomplete,
  }
  return { ...result, text: renderEventChain(result) }
}

/** 负载字段的来源范围对接收方是否可见；有任何一个不可见就拒绝整条事件。 */
function payloadScopeProblem(
  payload: EventPayload,
  receiverFacts: EventChainScopeFacts,
  now: number,
): string | undefined {
  for (const key of Object.keys(payload).sort()) {
    const entry = payload[key]
    if (entry?.source === undefined) continue
    const decision = decideScope(
      entry.source,
      receiverFacts.request,
      decisionFacts(receiverFacts, now, isPackLevel(entry.source)),
    )
    if (!decision.allowed) {
      return `字段 ${key} 的来源范围 ${formatScope(entry.source)} 对接收方不可见：${decision.rule}：${decision.reason}`
    }
  }
  return undefined
}

/** 回执正文的字符上限：回执是给人看的摘要，结构化 receipts 保留全文。 */
export const EVENT_RECEIPT_TEXT_MAX = 8000

/** 给人看的事件链回执：每步事件、来源、处理器与作用域；不带负载正文。 */
export function renderEventChain(result: Omit<EventChainResult, 'text'>): string {
  const lines = [
    `事件链 ${result.chainId}：发出 ${result.emitted}，处理 ${result.handled}，丢弃 ${result.dropped}`,
  ]
  for (const receipt of result.receipts) {
    const scope = receipt.scope === undefined ? '' : `，范围 ${formatScope(receipt.scope)}`
    const where = `← ${receipt.source.moduleId}（深度 ${receipt.depth}${scope}）`
    switch (receipt.kind) {
      case 'emit':
        lines.push(`- 发出 ${receipt.event} ${where}`)
        break
      case 'handle':
        lines.push(
          `- 处理 ${receipt.event} → ${receipt.handlerModule ?? '?'}${receipt.message === undefined ? '' : `：${receipt.message}`}`,
        )
        break
      case 'drop':
        lines.push(
          `- 丢弃 ${receipt.event}${receipt.handlerModule === undefined ? '' : ` → ${receipt.handlerModule}`}：${receipt.reason ?? EVENT_REASONS.SKIPPED}${receipt.message === undefined ? '' : `（${receipt.message}）`}`,
        )
        break
      case 'truncate':
        lines.push(`- 截断 ${receipt.event}：${receipt.message ?? ''}`)
        break
    }
  }
  if (result.truncated !== undefined) {
    lines.push(`- 截断（${result.truncated.reason}）：${result.truncated.message}`)
  }
  const text = lines.join('\n')
  return text.length <= EVENT_RECEIPT_TEXT_MAX
    ? text
    : `${text.slice(0, EVENT_RECEIPT_TEXT_MAX)}…（回执已截断；结构化记录保留全文）`
}
