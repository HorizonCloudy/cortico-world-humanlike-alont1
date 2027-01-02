/**
 * 声明式工具（#54）：模块工具条目的判别联合、输入 schema 子集、结果模板与资源上限。
 *
 * 一个模块的 tools 条目有两种：
 * - 实现绑定（ToolBinding）：`implementation` 指向预审实现，权限由实现核定；
 * - 声明式工具（DeclarativeTool）：`actions` 是复用 #53 的动作序列，`input` 是
 *   checkArgs 能执行的 schema 子集，`result` 是只引用已声明状态与已声明输入的模板。
 *
 * 判别只看 `implementation` 键：有它就是实现绑定，没有就是声明式工具。两种条目
 * 共用同一个 pack 级 id 集合，也共用 humanlike_list / humanlike_exec 的内层命名空间。
 *
 * 输入子集只收宿主真正会执行的键（type / properties / required / additionalProperties，
 * 属性只收 type / description）。enum、min、max、pattern、items 这类关键字会被 checkArgs
 * 静默忽略；如果放进来，作者会误以为它们被执行。所以这里静态拒绝，而不是运行时才失望。
 * 静态校验函数只此一份：共享校验器（validate.ts）、壳的运行时参数检查与工坊预览都用它。
 *
 * 资源上限是硬常量，包只能在模块的 toolLimits 里降低；校验器拒绝高于硬常量的值。
 * 纯函数：不读环境、不写盘、不依赖宿主。
 */
import { ERROR_CODES, type ErrorCode } from './constants.ts'
import type { CollectionDeclaration } from './collections.ts'
import { isRecord, isUnsafePanelKey, readDeclaredLimits } from './guards.ts'
import { utf8Length } from './measure.ts'
import {
  permissionCovered,
  readRuleActions,
  ruleActionPermission,
  type RuleAction,
  type RuleEmitContext,
} from './rules.ts'
import { resolveStateValue, type StateDeclaration } from './state.ts'
import type {
  DeclarativeTool,
  ModuleTool,
  ToolBinding,
  ToolCaller,
  ToolInputField,
  ToolInputSchema,
} from './types.ts'

/* ── 工具调用方 ────────────────────────────────────────────────── */

/** 工具调用方封闭词表（#74、ADR 0008）：模型经 humanlike_exec 调用，或自动流程步骤调用。 */
export const TOOL_CALLERS = ['model', 'flow'] as const

/** 缺省调用方：只为模型开放。包升到第 2 版后缺字段的行为不变。 */
export const DEFAULT_TOOL_CALLERS: readonly ToolCaller[] = ['model']

export type ToolCallersResult = {
  /** 合法时给出归一化后的显式数组（未声明时是 ['model']）。 */
  readonly callers?: readonly ToolCaller[]
  readonly problems: ToolProblem[]
}

/**
 * 校验并归一化工具的 callers。
 * 非空去重数组，词表只有 model | flow；非数组、空数组、未知值、重复值都报 E_TOOL_SHAPE。
 */
export function readToolCallers(raw: unknown, field: string): ToolCallersResult {
  if (raw === undefined) return { callers: [...DEFAULT_TOOL_CALLERS], problems: [] }
  const vocabulary = TOOL_CALLERS.join('、')
  if (!Array.isArray(raw)) {
    return {
      problems: [
        {
          code: ERROR_CODES.TOOL_SHAPE,
          message: `callers 必须是数组（可用：${vocabulary}；省略时只对模型开放）`,
          field,
        },
      ],
    }
  }
  if (raw.length === 0) {
    return {
      problems: [
        {
          code: ERROR_CODES.TOOL_SHAPE,
          message: `callers 不能是空数组（可用：${vocabulary}；省略时只对模型开放）`,
          field,
        },
      ],
    }
  }
  const callers: ToolCaller[] = []
  const problems: ToolProblem[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !(TOOL_CALLERS as readonly string[]).includes(item)) {
      problems.push({
        code: ERROR_CODES.TOOL_SHAPE,
        message: `callers 含未知调用方：${JSON.stringify(item)}（可用：${vocabulary}）`,
        field,
      })
    } else if (callers.includes(item as ToolCaller)) {
      problems.push({
        code: ERROR_CODES.TOOL_SHAPE,
        message: `callers 里有重复项：${item}`,
        field,
      })
    } else {
      callers.push(item as ToolCaller)
    }
  }
  return problems.length === 0 ? { callers, problems } : { problems }
}

/**
 * 带调用方参数的纯谓词：工具是否对该调用方开放。
 * 未带 callers 的对象（旧夹具或手写对象）按缺省 ['model'] 判定。
 */
export function toolCallableBy(
  tool: { readonly callers?: readonly ToolCaller[] },
  caller: ToolCaller,
): boolean {
  const callers = tool.callers ?? DEFAULT_TOOL_CALLERS
  return callers.includes(caller)
}

/** 工具是否只对流程开放（模型视角下等于不存在）。 */
export function isFlowOnlyTool(tool: { readonly callers?: readonly ToolCaller[] }): boolean {
  return !toolCallableBy(tool, 'model')
}

/* ── 工具 id ────────────────────────────────────────────────────── */

/** 内层工具 id 的字符集：与身份键（授权目标、回执）共用同一份规则。 */
export const TOOL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 外层模型工具名：内层 id 不能占用它们。 */
export const RESERVED_TOOL_IDS: readonly string[] = ['humanlike_list', 'humanlike_exec']

/** 外层工具名的前缀：内层 id 不得占用。 */
export const RESERVED_TOOL_PREFIX = 'humanlike_'

/** 工具 id 的问题；合法时 undefined。壳的加载器、共享校验器与工坊共用。 */
export function toolIdProblem(id: string): string | undefined {
  if (!TOOL_ID_PATTERN.test(id)) {
    return `工具 id 不合法：${JSON.stringify(id)}（须为 1–128 位字母、数字或 . _ -，且以字母或数字开头）`
  }
  if (RESERVED_TOOL_IDS.includes(id)) {
    return `工具 id 与模型可见的外部工具同名：${id}（内层工具只能经 humanlike_exec 调度）`
  }
  if (id.startsWith(RESERVED_TOOL_PREFIX)) {
    return `工具 id 不能占用 ${RESERVED_TOOL_PREFIX} 前缀：${id}（那是模型可见的外部工具命名空间）`
  }
  return undefined
}

/** 条目是实现绑定还是声明式工具：只看 implementation 键。 */
export function isToolBinding(tool: ModuleTool): tool is ToolBinding {
  return Object.hasOwn(tool, 'implementation')
}

export function isDeclarativeTool(tool: ModuleTool): tool is DeclarativeTool {
  return !isToolBinding(tool)
}

/* ── 资源上限 ──────────────────────────────────────────────────── */

/**
 * 硬上限：壳与工坊实现的常量，包只能降低。
 * 值都偏小：工具是一轮对话里的细粒度动作，不是脚本。
 */
export const TOOL_HARD_LIMITS = {
  /** 一个模块最多多少个工具条目（实现绑定与声明式合计）。 */
  maxTools: 16,
  /** 一个工具最多多少个动作。 */
  maxActions: 16,
  /** 输入 schema 序列化后的字节上限。 */
  maxSchemaBytes: 4096,
  /** 输入 schema 的键总数（含属性名与 required 项）。 */
  maxSchemaKeys: 32,
  /** 输入 schema 的嵌套深度。 */
  maxSchemaDepth: 4,
  /** 单次 args 序列化后的字节上限。 */
  maxArgsBytes: 4096,
  /** 结果模板的字符上限。 */
  maxTemplateChars: 560,
  /** 单次工具回执的字符上限。 */
  maxReceiptChars: 8192,
  /** humanlike_list 回执的总字符上限。 */
  maxListChars: 16384,
  /**
   * 行为调试回执的字符上限（#56）。调试文本会进模型上下文，默认比普通回执更小；
   * 包只能在 toolLimits 里降低，不能放大。
   */
  maxDebugChars: 4096,
} as const

export type ToolLimitKey = keyof typeof TOOL_HARD_LIMITS

/** 包可以降低的上限键；键名就是清单里的字段名。 */
export const TOOL_LIMIT_KEYS = Object.keys(TOOL_HARD_LIMITS) as ToolLimitKey[]

/** 一次工具调用的有效上限（硬常量或包降低后的值）。 */
export type ToolLimits = { readonly [K in ToolLimitKey]: number }

/** 一个工具声明的长度上限之外的两项固定上限。 */
export const TOOL_DESCRIPTION_MAX = 280

/** 声明里的一个问题：错误码 + 给人看的原因 + 字段。 */
export interface ToolProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
  readonly unknownKey?: string
}

/**
 * toolLimits：包只能把九项上限降到硬常量以下。
 * 省略的键取硬常量；高于硬常量、非正整数、未知键都报错（fail-closed，不悄悄夹取）。
 */
export function readToolLimits(
  raw: unknown,
  field = 'toolLimits',
): { limits?: ToolLimits; problems: ToolProblem[] } {
  return readDeclaredLimits(raw, {
    field,
    code: ERROR_CODES.TOOL_LIMIT,
    keys: TOOL_LIMIT_KEYS,
    hardLimits: TOOL_HARD_LIMITS,
    objectMessage: 'toolLimits 必须是对象',
    unknownMessage: (key) => `toolLimits 不支持字段 ${key}`,
    mode: 'full',
  })
}

/** 包声明的上限与硬常量合并：没有声明就是硬常量。 */
export function toolLimitsOf(declared: ToolLimits | undefined): ToolLimits {
  return declared ?? TOOL_HARD_LIMITS
}

/* ── 输入 schema 子集 ──────────────────────────────────────────── */

/** checkArgs 会执行的类型名。 */
export const TOOL_INPUT_TYPES = [
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
] as const
export type ToolInputType = (typeof TOOL_INPUT_TYPES)[number]

/** 参数名：能进模板占位符、不含空白与花括号。 */
export const TOOL_INPUT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

const INPUT_KEYS: readonly string[] = ['type', 'properties', 'required', 'additionalProperties']
const INPUT_PROPERTY_KEYS: readonly string[] = ['type', 'description']

/** 解析类型声明：'string' 或 'string|null'；未知名字给原因。 */
export function readInputType(raw: unknown): { type?: string; problem?: string } {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { problem: `type 必须是非空字符串（可用：${TOOL_INPUT_TYPES.join('、')}，可用 | 组合）` }
  }
  const names = raw.split('|').map((name) => name.trim())
  if (names.some((name) => name === '')) return { problem: `type 里有空的成员：${JSON.stringify(raw)}` }
  for (const name of names) {
    if (!(TOOL_INPUT_TYPES as readonly string[]).includes(name)) {
      return { problem: `未知类型名：${name}（可用：${TOOL_INPUT_TYPES.join('、')}）` }
    }
  }
  return { type: names.join('|') }
}

/**
 * 值的嵌套深度：标量 1，对象/数组每层加一。
 * 显式栈遍历，不递归也不展开参数：敌意的宽数组会把调用栈打爆，校验器必须返回问题而不是崩。
 * 超过 max 就停下并返回 max + 1——判定只看有没有超，不数到底超多少。
 */
function depthOf(value: unknown, max: number): number {
  let deepest = 1
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [{ value, depth: 1 }]
  while (stack.length > 0) {
    const item = stack.pop()
    if (item === undefined) break
    if (item.depth > deepest) deepest = item.depth
    if (deepest > max) return max + 1
    const children = Array.isArray(item.value)
      ? item.value
      : isRecord(item.value)
        ? Object.values(item.value)
        : []
    for (const child of children) stack.push({ value: child, depth: item.depth + 1 })
  }
  return deepest
}

/** 值的键总数：对象的每个键算一个，数组元素递归。同样用显式栈，超限即停。 */
function countKeys(value: unknown, max: number): number {
  let total = 0
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const item = stack.pop()
    if (Array.isArray(item)) {
      for (const child of item) stack.push(child)
      continue
    }
    if (!isRecord(item)) continue
    for (const child of Object.values(item)) {
      total += 1
      if (total > max) return max + 1
      stack.push(child)
    }
  }
  return total
}

/** 一次 JSON 序列化的字节数；序列化失败按不可接受处理。 */
export function jsonBytes(value: unknown): number | undefined {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? undefined : utf8Length(text)
  } catch {
    return undefined
  }
}

/**
 * 校验并归一化声明式工具的 input。
 *
 * 只收 checkArgs 真正会执行的子集：
 * - 顶层：type（只能是 object）、properties、required、additionalProperties；
 * - 属性：type（必填）、description（只作说明，不参与判定）；
 * - 类型名限于 TOOL_INPUT_TYPES，可用 | 组合。
 * 其余关键字（enum / min / max / pattern / items / oneOf …）一律静态拒绝。
 */
export function readToolInput(
  raw: unknown,
  field: string,
  limits: ToolLimits = TOOL_HARD_LIMITS,
): { input?: ToolInputSchema; problems: ToolProblem[] } {
  if (raw === undefined) return { problems: [] }
  const problems: ToolProblem[] = []
  if (!isRecord(raw)) {
    return {
      problems: [{ code: ERROR_CODES.TOOL_INPUT, message: 'input 必须是对象 schema', field }],
    }
  }

  const bytes = jsonBytes(raw)
  if (bytes === undefined) {
    problems.push({ code: ERROR_CODES.TOOL_INPUT, message: 'input 必须能序列化成 JSON', field })
  } else if (bytes > limits.maxSchemaBytes) {
    problems.push({
      code: ERROR_CODES.TOOL_INPUT,
      message: `input schema 有 ${bytes} 字节，超过上限 ${limits.maxSchemaBytes}`,
      field,
    })
  }
  const keys = countKeys(raw, limits.maxSchemaKeys)
  if (keys > limits.maxSchemaKeys) {
    problems.push({
      code: ERROR_CODES.TOOL_INPUT,
      message: `input schema 有 ${keys} 个键，超过上限 ${limits.maxSchemaKeys}`,
      field,
    })
  }
  const depth = depthOf(raw, limits.maxSchemaDepth)
  if (depth > limits.maxSchemaDepth) {
    problems.push({
      code: ERROR_CODES.TOOL_INPUT,
      message: `input schema 嵌套 ${depth} 层，超过上限 ${limits.maxSchemaDepth}`,
      field,
    })
  }

  for (const key of Object.keys(raw).sort()) {
    if (!INPUT_KEYS.includes(key)) {
      problems.push({
        code: ERROR_CODES.TOOL_INPUT,
        message: `input 不支持关键字 ${key}（checkArgs 只执行 ${INPUT_KEYS.join('、')}）`,
        field,
      })
    }
  }
  if (raw['type'] !== undefined && raw['type'] !== 'object') {
    problems.push({ code: ERROR_CODES.TOOL_INPUT, message: 'input.type 只能是 object', field })
  }

  const properties: Record<string, ToolInputField> = {}
  if (raw['properties'] !== undefined) {
    if (!isRecord(raw['properties'])) {
      problems.push({ code: ERROR_CODES.TOOL_INPUT, message: 'input.properties 必须是对象', field })
    } else {
      for (const [name, property] of Object.entries(raw['properties'])) {
        // __proto__ 当参数名会改原型而不是加属性：声明会凭空消失，先拒掉。
        if (!TOOL_INPUT_KEY_PATTERN.test(name) || isUnsafePanelKey(name)) {
          problems.push({
            code: ERROR_CODES.TOOL_INPUT,
            message: `参数名不合法：${JSON.stringify(name)}（1–64 位字母、数字或 . _ -，以字母或下划线开头，且不含 __proto__）`,
            field: `${field}.properties`,
          })
          continue
        }
        if (!isRecord(property)) {
          problems.push({
            code: ERROR_CODES.TOOL_INPUT,
            message: `参数 ${name} 的声明必须是对象`,
            field: `${field}.properties.${name}`,
          })
          continue
        }
        for (const key of Object.keys(property).sort()) {
          if (!INPUT_PROPERTY_KEYS.includes(key)) {
            problems.push({
              code: ERROR_CODES.TOOL_INPUT,
              message: `参数 ${name} 不支持关键字 ${key}（checkArgs 只执行 type，description 只作说明）`,
              field: `${field}.properties.${name}`,
            })
          }
        }
        const type = readInputType(property['type'])
        if (type.problem !== undefined) {
          problems.push({
            code: ERROR_CODES.TOOL_INPUT,
            message: `参数 ${name}：${type.problem}`,
            field: `${field}.properties.${name}`,
          })
        }
        const description = property['description']
        if (description !== undefined && typeof description !== 'string') {
          problems.push({
            code: ERROR_CODES.TOOL_INPUT,
            message: `参数 ${name} 的 description 必须是字符串`,
            field: `${field}.properties.${name}`,
          })
        }
        if (type.type !== undefined) {
          properties[name] = {
            type: type.type,
            ...(typeof description === 'string' ? { description } : {}),
          }
        }
      }
    }
  }

  const required: string[] = []
  if (raw['required'] !== undefined) {
    if (!Array.isArray(raw['required'])) {
      problems.push({ code: ERROR_CODES.TOOL_INPUT, message: 'input.required 必须是字符串数组', field })
    } else {
      for (const item of raw['required']) {
        if (typeof item !== 'string' || item.trim() === '') {
          problems.push({ code: ERROR_CODES.TOOL_INPUT, message: 'required 的每一项必须是非空字符串', field })
        } else if (required.includes(item)) {
          problems.push({ code: ERROR_CODES.TOOL_INPUT, message: `required 里有重复项：${item}`, field })
        } else if (!Object.hasOwn(properties, item)) {
          problems.push({
            code: ERROR_CODES.TOOL_INPUT,
            message: `required 指向未声明的参数：${item}`,
            field,
          })
        } else {
          required.push(item)
        }
      }
    }
  }

  let additionalProperties = false
  if (raw['additionalProperties'] !== undefined) {
    if (typeof raw['additionalProperties'] !== 'boolean') {
      problems.push({
        code: ERROR_CODES.TOOL_INPUT,
        message: 'input.additionalProperties 必须是布尔值',
        field,
      })
    } else {
      additionalProperties = raw['additionalProperties']
    }
  }

  if (problems.length > 0) return { problems }
  return {
    input: { type: 'object', properties, required, additionalProperties },
    problems,
  }
}

/**
 * 运行时参数检查：与壳原来的 checkArgs 同一套语义（两种声明形状）。
 * - JSON Schema 形状（有 properties）：核 required、已声明属性的类型与未知键；
 * - 扁平类型表（{term: string}）：每个键都必填，核类型与未知键。
 * 一律用 Object.hasOwn，不用 in：args 是普通对象，in 会把原型链上的字段当成已声明。
 */
export function checkToolArgs(input: unknown, args: Record<string, unknown>): string | undefined {
  if (!isRecord(input)) return undefined

  const properties = isRecord(input['properties']) ? input['properties'] : undefined
  if (properties !== undefined) {
    const required = input['required']
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === 'string' && !Object.hasOwn(args, key)) return `args 缺少必填字段：${key}`
      }
    }
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(properties, key)) {
        if (input['additionalProperties'] !== true) return `args 含未声明字段：${key}`
        continue
      }
      const spec = typeSpecOf(properties[key])
      if (spec !== undefined && !matchesType(args[key], spec)) return `args.${key} 类型应为 ${spec}`
    }
    return undefined
  }

  // 扁平类型表：{term: string}
  for (const [key, spec] of Object.entries(input)) {
    if (typeof spec !== 'string') continue
    if (!Object.hasOwn(args, key)) return `args 缺少必填字段：${key}`
    if (!matchesType(args[key], spec)) return `args.${key} 类型应为 ${spec}`
  }
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(input, key)) return `args 含未声明字段：${key}`
  }
  return undefined
}

const TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => typeof value === 'number' && Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => isRecord(value),
  array: (value) => Array.isArray(value),
  null: (value) => value === null,
}

/** 类型名可以是 'string' 或 'string|null' 这样的联合；未知类型名不拦，交给实现。 */
function matchesType(value: unknown, spec: string): boolean {
  const names = spec
    .split('|')
    .map((name) => name.trim())
    .filter((name) => name !== '')
  if (names.length === 0) return true
  return names.some((name) => {
    const check = Object.hasOwn(TYPE_CHECKS, name) ? TYPE_CHECKS[name] : undefined
    return check === undefined ? true : check(value)
  })
}

function typeSpecOf(property: unknown): string | undefined {
  if (!isRecord(property)) return undefined
  const type = property['type']
  if (typeof type === 'string') return type
  if (Array.isArray(type)) {
    const names = type.filter((item): item is string => typeof item === 'string')
    return names.length === 0 ? undefined : names.join('|')
  }
  return undefined
}

/** 单次 args 的字节数超限说明；未超限时 undefined。 */
export function argsBytesProblem(args: unknown, limit: number): string | undefined {
  const bytes = jsonBytes(args)
  if (bytes === undefined) return 'args 必须能序列化成 JSON'
  return bytes > limit ? `args 有 ${bytes} 字节，超过上限 ${limit}` : undefined
}

/* ── 结果模板 ──────────────────────────────────────────────────── */

/** 模板占位符：`{{state.<名>}}` 或 `{{input.<名>}}`。 */
export const TOOL_RESULT_REF = /\{\{(state|input)\.([^{}\s]+)\}\}/g

/** 任意占位符形状：用来把认不出的 `{{…}}` 也报出来。 */
const ANY_PLACEHOLDER = /\{\{([^{}]*)\}\}/g

/** 模板里的两类引用（去重，按出现顺序）。 */
export function toolResultRefs(text: string): { states: string[]; inputs: string[] } {
  const states: string[] = []
  const inputs: string[] = []
  for (const match of text.matchAll(TOOL_RESULT_REF)) {
    const kind = match[1]
    const name = match[2]
    if (name === undefined) continue
    const list = kind === 'state' ? states : inputs
    if (!list.includes(name)) list.push(name)
  }
  return { states, inputs }
}

/**
 * 校验结果模板：只引用本模块已声明的状态与 input 里已声明的参数，
 * 长度不超过 maxTemplateChars；认不出的占位符也静态拒绝。
 */
export function readToolResult(
  raw: unknown,
  declarations: ReadonlyMap<string, StateDeclaration>,
  input: ToolInputSchema | undefined,
  field: string,
  limits: ToolLimits = TOOL_HARD_LIMITS,
): { result?: string; problems: ToolProblem[] } {
  if (raw === undefined) return { problems: [] }
  const problems: ToolProblem[] = []
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {
      problems: [{ code: ERROR_CODES.TOOL_RESULT, message: 'result 必须是非空字符串模板', field }],
    }
  }
  if (raw.length > limits.maxTemplateChars) {
    problems.push({
      code: ERROR_CODES.TOOL_RESULT,
      message: `result 有 ${raw.length} 字符，超过上限 ${limits.maxTemplateChars}`,
      field,
    })
  }
  const properties = input?.properties ?? {}
  for (const match of raw.matchAll(ANY_PLACEHOLDER)) {
    const inner = match[1] ?? ''
    const ref = /^(state|input)\.([^{}\s]+)$/.exec(inner)
    if (ref === null) {
      problems.push({
        code: ERROR_CODES.TOOL_RESULT,
        message: `无法识别的占位符：{{${inner}}}（只支持 {{state.<名>}} 与 {{input.<名>}}）`,
        field,
      })
      continue
    }
    const kind = ref[1]
    const name = ref[2] ?? ''
    if (kind === 'state') {
      if (!declarations.has(name)) {
        problems.push({
          code: ERROR_CODES.TOOL_RESULT,
          message: `模板引用了未声明的状态：${name}`,
          field,
        })
      }
    } else if (!Object.hasOwn(properties, name)) {
      problems.push({
        code: ERROR_CODES.TOOL_RESULT,
        message: `模板引用了未声明的输入：${name}`,
        field,
      })
    }
  }
  return problems.length === 0 ? { result: raw.trim(), problems } : { problems }
}

/** 一个值在模板里的文本：字符串原样，其余按 JSON；undefined 记空串。 */
function valueText(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  if (value === null) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/**
 * 渲染结果模板。未知引用原样保留（静态校验已拒绝这种包；运行期不猜）。
 * 状态值按声明取值规则解析（与 {{panel.key}} 同一套），不读密钥、不跨作用域。
 */
export function renderToolResult(
  template: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  values: Readonly<Record<string, unknown>>,
  inputs: Readonly<Record<string, unknown>>,
): string {
  return template.replace(TOOL_RESULT_REF, (whole, kind: string, name: string) => {
    if (kind === 'state') {
      const declaration = declarations.get(name)
      if (declaration === undefined) return whole
      const current = values[name]
      // 读路径规则：合法值就用，number 夹到范围，非法值退回默认值。
      return valueText(resolveStateValue(declaration, current).value)
    }
    if (!Object.hasOwn(inputs, name)) return whole
    return valueText(inputs[name])
  })
}

/** 按码点截断到上限，并在截断时加省略号（总长仍不超过上限）。 */
export function truncateText(text: string, limit: number): string {
  const points = [...text]
  if (points.length <= limit) return text
  if (limit <= 0) return ''
  return `${points.slice(0, limit - 1).join('')}…`
}

/* ── 声明式工具声明 ───────────────────────────────────────────── */

const DECLARATIVE_TOOL_KEYS: readonly string[] = [
  'id',
  'description',
  'permissions',
  'callers',
  'input',
  'actions',
  'result',
]

/**
 * 权限名：非空、无首尾空白、不是裸前缀、至少两段。
 * 「精确到模块命名空间」只对 state.write / prompt.inject 这类模块级权限加严：
 * 恰好等于前缀本身（state.write、prompt.inject）视为裸前缀拒绝。
 */
export function permissionProblem(permission: unknown): string | undefined {
  if (typeof permission !== 'string' || permission.trim() === '') return '权限名必须是非空字符串'
  if (permission !== permission.trim()) return `权限名不能有首尾空白：${JSON.stringify(permission)}`
  if (permission.endsWith('.')) return `权限名不能以点结尾（裸前缀）：${permission}`
  if (!/^[a-z][a-z0-9_]*(?:\.[a-z0-9_-]+)+$/.test(permission)) {
    return `权限名不合法：${permission}（形如 state.write.<模块>）`
  }
  if (permission === 'state.write' || permission === 'prompt.inject') {
    return `权限名必须精确到模块命名空间：${permission}.<模块>`
  }
  return undefined
}

/**
 * 校验一条声明式工具并归一化。
 *
 * ids 是 pack 级已出现过的工具 id：合法 id 加进去，重复报 E_DUP_TOOL_ID。
 * declarations 是本模块声明的状态：动作只能引用它们。
 * moduleId 用于核定动作需要的权限名（state.write.<模块> / prompt.inject.<模块>）。
 * limits 是模块的有效上限（硬常量或包降低后的值）。
 * collections 是本模块声明的集合（#60）：集合动作只能引用它们；
 * 工具的入参名同时交给动作校验，`{ input }` 规格只能指向已声明参数。
 */
export function readDeclarativeTool(
  raw: Record<string, unknown>,
  ids: Set<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  moduleId: string,
  limits: ToolLimits,
  field: string,
  emit?: RuleEmitContext,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): { tool?: DeclarativeTool; problems: ToolProblem[] } {
  const problems: ToolProblem[] = []
  for (const key of Object.keys(raw).sort()) {
    if (!DECLARATIVE_TOOL_KEYS.includes(key)) {
      problems.push({
        code: ERROR_CODES.TOOL_SHAPE,
        message: `声明式工具不支持字段 ${key}（可用：${DECLARATIVE_TOOL_KEYS.join('、')}）`,
        field,
        unknownKey: key,
      })
    }
  }

  let id = ''
  if (typeof raw['id'] !== 'string' || raw['id'].trim() === '') {
    problems.push({ code: ERROR_CODES.TOOL_SHAPE, message: '工具 id 必须是非空字符串', field })
  } else {
    const problem = toolIdProblem(raw['id'])
    if (problem !== undefined) {
      problems.push({ code: ERROR_CODES.TOOL_SHAPE, message: problem, field })
    } else if (ids.has(raw['id'])) {
      problems.push({ code: ERROR_CODES.DUP_TOOL_ID, message: `工具 id 重复：${raw['id']}`, field })
    } else {
      ids.add(raw['id'])
      id = raw['id']
    }
  }

  const description = raw['description']
  if (typeof description !== 'string' || description.trim() === '') {
    problems.push({ code: ERROR_CODES.TOOL_SHAPE, message: 'description 必须是非空字符串', field })
  } else if (description.trim().length > TOOL_DESCRIPTION_MAX) {
    problems.push({
      code: ERROR_CODES.TOOL_SHAPE,
      message: `description 不能超过 ${TOOL_DESCRIPTION_MAX} 字符`,
      field,
    })
  }

  const permissions: string[] = []
  if (!Array.isArray(raw['permissions']) || raw['permissions'].length === 0) {
    problems.push({
      code: ERROR_CODES.PERMISSION_MISSING,
      message: '必须声明非空的 permissions 字符串数组（声明式工具按动作逐项核定）',
      field,
    })
  } else {
    for (const permission of raw['permissions']) {
      const problem = permissionProblem(permission)
      if (problem !== undefined) {
        problems.push({ code: ERROR_CODES.PERMISSION_MISSING, message: problem, field })
      } else if (permissions.includes(permission)) {
        problems.push({
          code: ERROR_CODES.PERMISSION_MISSING,
          message: `permissions 里有重复项：${permission}`,
          field,
        })
      } else {
        permissions.push(permission)
      }
    }
  }

  const input = readToolInput(raw['input'], `${field}.input`, limits)

  const callers = readToolCallers(raw['callers'], `${field}.callers`)

  const inputNames = new Set(Object.keys(input.input?.properties ?? {}))
  const actions = readRuleActions(
    raw['actions'],
    declarations,
    `${field}.actions`,
    limits.maxActions,
    '一个工具',
    emit,
    {
      ...(collections === undefined ? {} : { collections }),
      inputNames,
    },
  )
  for (const action of actions.actions) {
    const needed = ruleActionPermission(action, moduleId)
    if (!permissionCovered(permissions, needed)) {
      problems.push({
        code: ERROR_CODES.TOOL_ACTION,
        message: `动作需要的权限没有在工具里声明：${needed}`,
        field: `${field}.actions`,
      })
    }
  }

  const result = readToolResult(raw['result'], declarations, input.input, `${field}.result`, limits)
  problems.push(...input.problems, ...callers.problems, ...actions.problems, ...result.problems)

  if (
    problems.length > 0 ||
    id === '' ||
    typeof description !== 'string' ||
    actions.actions.length === 0
  ) {
    return { problems }
  }
  return {
    tool: {
      id,
      description: description.trim(),
      permissions,
      callers: callers.callers ?? [...DEFAULT_TOOL_CALLERS],
      ...(input.input === undefined ? {} : { input: input.input }),
      actions: actions.actions,
      ...(result.result === undefined ? {} : { result: result.result }),
    },
    problems,
  }
}

/* ── 与 #53 的衔接 ─────────────────────────────────────────────── */

/**
 * 声明式工具的动作序列包成一条无条件的规则，交给 #53 的解释器与壳执行器。
 * id 用工具 id：回执里的动作来源能看出是哪个工具。
 */
export function toolActionsAsRule(tool: DeclarativeTool): {
  readonly id: string
  readonly unless: readonly []
  readonly actions: readonly RuleAction[]
} {
  return { id: tool.id, unless: [], actions: tool.actions }
}
