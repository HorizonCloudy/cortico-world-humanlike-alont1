/**
 * 声明式动作与规则（#53）：模块清单里的 `rules` 声明、静态校验与纯解释器。
 *
 * 一条规则只描述「条件满足时，对本模块声明的状态做什么」：
 * - id：模块命名空间内唯一；
 * - when / unless：复用模块触发表达的条件树（触发词、数组 AND、`{ all, any, none }`），
 *   并允许在同一棵树里写状态比较叶子 `{ state, op, value }`；unless 是「任一命中就排除」；
 * - actions：有序的动作序列，set / increase / decrease / append / tag / expression。
 *
 * 动作只能指向**本模块声明**的状态（由调用方传入的声明表判定），类型必须匹配：
 * - set：值满足声明的类型（enum 必须在 values 里，number 必须是有限数）；
 * - increase / decrease：只对 number，幅度是正的有限数；越界在运行期按 reads 规则夹取；
 * - append：只对 string，追加带上限（APPEND_MAX）；
 * - tag：只对 enum 或 string。enum 必须是 values 之一；string 按逗号分隔的集合去重追加，
 *   有单项长度、项数与总长度上限。四类型之外没有新类型：不绕过 #52 的 fail-closed 校验。
 * - expression：只生成文本，有长度上限；模板可引用 `{{state.<name>}}`。它不写状态、
 *   不发消息、不调模型；投递由壳负责（只能进模块声明的通道或工具回执）。
 *
 * 解释器是纯函数：给定同一份规则、声明、当轮事实与状态快照，得到同一份命中与变化计划。
 * 它不读环境、不写盘、不依赖宿主；壳负责授权与持久化，工坊只做内存模拟。
 *
 * 资源上限：
 * - 步数（命中的规则条数）、动作数（全部规则的动作总数）与传播轮数都是硬常量；
 * - 包只能在模块的 ruleLimits 里**降低**，校验器拒绝高于硬常量的值；
 * - 每轮重算全部规则：前一轮的动作改变状态后，后一轮可能命中新规则（传播）；
 * - 同一条规则在同一个状态快照上重复命中判为循环，立即停止并记录原因。
 */
import { ERROR_CODES, type ErrorCode } from './constants.ts'
import {
  COLLECTION_HARD_LIMITS,
  COLLECTION_OPERATIONS,
  COLLECTION_ROW_ID_PATTERN,
  readCollectionValueSpec,
  type CollectionDeclaration,
  type CollectionOperation,
  type CollectionProblem,
  type CollectionValueSpec,
} from './collections.ts'
import { isRecord } from './guards.ts'
import { coerceStateValue, resolveStateValue, type StateDeclaration } from './state.ts'

/* ── 常量与上限 ─────────────────────────────────────────────────── */

/** 规则 id：与状态名同一类字符集，最长 32。 */
export const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/

/** 一个模块最多声明多少条规则。 */
export const RULE_MAX_PER_MODULE = 32

/** 一条规则最多多少个动作。 */
export const RULE_MAX_ACTIONS = 16

/** expression 文本的单项上限（字符）。 */
export const EXPRESSION_MAX = 280

/** expression 一次求值的总上限（字符）：多条规则各生成一段时合计仍受限。 */
export const EXPRESSION_TOTAL_MAX = 1120

/** string 状态追加（append / tag）后的总长度上限。 */
export const APPEND_MAX = 4096

/** 一个标签的最大长度。 */
export const TAG_ITEM_MAX = 32

/** string 集合（逗号分隔）最多多少个标签。 */
export const TAG_MAX_ITEMS = 16

/** 包可以降低的三项上限；键名就是清单里的字段名。 */
export const RULE_LIMIT_KEYS = ['maxSteps', 'maxActions', 'maxRounds'] as const
export type RuleLimitKey = (typeof RULE_LIMIT_KEYS)[number]

/** 一次规则求值的上限。 */
export interface RuleLimits {
  /** 命中的规则条数上限。 */
  readonly maxSteps: number
  /** 执行的动作总数上限。 */
  readonly maxActions: number
  /** 传播轮数上限：一轮 = 把当前状态上的全部规则判一遍并执行命中项。 */
  readonly maxRounds: number
}

/**
 * 硬上限：壳实现的上限常量，包只能降低。
 * 值都不大：规则是细粒度反应，不是脚本；上限保护的是「一轮工具调用不被规则拖垮」。
 */
export const RULE_HARD_LIMITS: RuleLimits = {
  maxSteps: 32,
  maxActions: 64,
  maxRounds: 4,
}

/* ── 动作 ───────────────────────────────────────────────────────── */

/** 动作类型（封闭词表）。 */
export const RULE_ACTION_TYPES = [
  'set',
  'increase',
  'decrease',
  'append',
  'tag',
  'expression',
  'emit',
  'collection',
] as const
export type RuleActionType = (typeof RULE_ACTION_TYPES)[number]

/** 写状态的动作：目标必须是本模块声明的状态。 */
export interface RuleStateAction {
  readonly type: 'set' | 'increase' | 'decrease' | 'append' | 'tag'
  readonly state: string
  /** set / append / tag 的值。 */
  readonly value?: boolean | string | number
  /** increase / decrease 的幅度。 */
  readonly by?: number
}

/** 生成表达的动作：只产文本，不写状态。 */
export interface RuleExpressionAction {
  readonly type: 'expression'
  readonly text: string
}

/**
 * 发出模块事件的动作（#57）：事件必须是本模块 events.emit 声明过的，
 * 负载是按事件封闭字段集写的原始规格（字面量 / { state } / { template }），
 * 由壳在运行时解析、校验并盖章。动作本身不写状态。
 */
export interface RuleEmitAction {
  readonly type: 'emit'
  readonly event: string
  readonly payload: Readonly<Record<string, unknown>>
}

export type RuleAction = RuleStateAction | RuleExpressionAction | RuleEmitAction | RuleCollectionAction

/**
 * 集合动作（#60）：对本模块声明的集合做一次 add / get / update / remove / list。
 *
 * - 值可以是字面量，也可以是 `{ input }` / `{ state }` / `{ template }` 规格，
 *   由壳在运行时按本次工具入参与已存状态解析（静态校验时核对引用是否存在）；
 * - id、cursor、limit 同样是值规格：模型的入参不能变成任意路径或任意 id；
 * - 执行由壳负责：作用域判定、上限、分页、墓碑与导出都不在这里，本类型只是计划。
 */
export interface RuleCollectionAction {
  readonly type: 'collection'
  readonly collection: string
  readonly op: CollectionOperation
  readonly id?: CollectionValueSpec
  readonly value?: Readonly<Record<string, CollectionValueSpec>>
  readonly cursor?: CollectionValueSpec
  readonly limit?: CollectionValueSpec
}

/**
 * 规则动作里的 emit 校验上下文：由 events.ts 提供实现，
 * rules.ts 只认结构，不反向依赖事件模块。
 */
export interface RuleEmitContext {
  /** 本模块声明过的事件名。 */
  readonly eventNames: ReadonlySet<string>
  /** 校验一个 emit 负载规格；返回问题列表（空 = 合法）。 */
  readonly readPayload: (event: string, payload: unknown, field: string) => RuleProblem[]
}

/** 动作需要的权限名：状态写按模块命名空间，表达投递按提示通道，事件发出按事件通道。 */
export const RULE_PERMISSION_STATE_WRITE = 'state.write'
export const RULE_PERMISSION_PROMPT_INJECT = 'prompt.inject'
export const RULE_PERMISSION_EVENT_EMIT = 'event.emit'
/** 数据集合（#60）：读、写、删分三档，删除与清空按最严处理。 */
export const RULE_PERMISSION_COLLECTION_READ = 'collection.read'
export const RULE_PERMISSION_COLLECTION_WRITE = 'collection.write'
export const RULE_PERMISSION_COLLECTION_DELETE = 'collection.delete'

/**
 * 一个动作需要的权限名。
 * 状态动作是 `state.write.<模块>`（与 #52 工具声明的 state.write.<模块> 同一形状）；
 * expression 是 `prompt.inject.<模块>`：它只写本模块的提示文本，不碰状态、不发消息；
 * emit 是 `event.emit.<模块>`：事件会触发别的模块的动作，发出本身也要被声明覆盖；
 * 集合动作按操作分档：get/list 是读，add/update 是写，remove 是删。
 */
export function ruleActionPermission(action: RuleAction, moduleId: string): string {
  if (action.type === 'emit') return `${RULE_PERMISSION_EVENT_EMIT}.${moduleId}`
  if (action.type === 'collection') {
    const prefix =
      action.op === 'remove'
        ? RULE_PERMISSION_COLLECTION_DELETE
        : action.op === 'add' || action.op === 'update'
          ? RULE_PERMISSION_COLLECTION_WRITE
          : RULE_PERMISSION_COLLECTION_READ
    return `${prefix}.${moduleId}`
  }
  return action.type === 'expression'
    ? `${RULE_PERMISSION_PROMPT_INJECT}.${moduleId}`
    : `${RULE_PERMISSION_STATE_WRITE}.${moduleId}`
}

/** 声明覆盖某个权限：精确相等，或声明是它的点分前缀。 */
export function permissionCovered(declared: readonly string[], permission: string): boolean {
  return declared.some(
    (item) => permission === item || permission.startsWith(item.endsWith('.') ? item : `${item}.`),
  )
}

/* ── 条件 ───────────────────────────────────────────────────────── */

/** 状态比较运算符。 */
export const RULE_COMPARE_OPS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in'] as const
export type RuleCompareOp = (typeof RULE_COMPARE_OPS)[number]

/** 条件叶子的值：eq/ne 是标量，in 是字符串数组。 */
export type RuleConditionValue = boolean | string | number | readonly string[]

/**
 * 条件操作数：与模块触发表达同形（字符串原子 / 数组 AND / 布尔树），
 * 布尔树节点上额外允许状态比较叶子 `{ state, op, value }`。
 */
export interface RuleNode {
  readonly all?: RuleOperand
  readonly any?: RuleOperand
  readonly none?: RuleOperand
  /** 状态比较叶子：与 all/any/none 互斥（校验器强制）。 */
  readonly state?: string
  readonly op?: RuleCompareOp
  readonly value?: RuleConditionValue
}

export type RuleOperand = string | readonly RuleOperand[] | RuleNode

/* ── 规则声明 ───────────────────────────────────────────────────── */

/** 一条规则（校验器归一化后的形状）。 */
export interface RuleDeclaration {
  readonly id: string
  /** 条件：缺省恒真。 */
  readonly when?: RuleOperand
  /** 排除条件：任一命中就不执行；缺省为空。 */
  readonly unless: readonly RuleOperand[]
  readonly actions: readonly RuleAction[]
}

/** 声明里的一个问题：错误码 + 给人看的原因 + 字段。 */
export interface RuleProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
}

/* ── 静态校验 ───────────────────────────────────────────────────── */

const STATE_ACTION_KEYS: Readonly<Record<'set' | 'increase' | 'decrease' | 'append' | 'tag', readonly string[]>> = {
  set: ['type', 'state', 'value'],
  increase: ['type', 'state', 'by'],
  decrease: ['type', 'state', 'by'],
  append: ['type', 'state', 'value'],
  tag: ['type', 'state', 'value'],
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 值是否满足声明的类型（静态判定；number 不查范围，运行期按 reads 规则夹取）。 */
function valueMatchesType(declaration: StateDeclaration, value: unknown): string | undefined {
  switch (declaration.type) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : '值必须是布尔值'
    case 'string':
      if (typeof value !== 'string') return '值必须是字符串'
      return value.length > APPEND_MAX ? `字符串不能超过 ${APPEND_MAX} 字符` : undefined
    case 'number':
      return isFiniteNumber(value) ? undefined : '值必须是有限数字'
    case 'enum':
      return typeof value === 'string' && (declaration.values ?? []).includes(value)
        ? undefined
        : `值必须是 ${declaration.values?.join('、') ?? '（未声明）'} 之一`
  }
}

/** 动作校验的可选上下文：集合声明与工具入参名。 */
export interface RuleActionContext {
  /** 本模块声明的集合；集合动作只能引用它们。 */
  readonly collections?: ReadonlyMap<string, CollectionDeclaration>
  /** 工具入参名；只有声明式工具的动作能引用入参。 */
  readonly inputNames?: ReadonlySet<string>
}

/** 集合动作的一个问题：错误码 + 原因 + 字段。 */
const collectionProblem = (problem: CollectionProblem): RuleProblem => ({
  code: problem.code,
  message: problem.message,
  ...(problem.field === undefined ? {} : { field: problem.field }),
})

/**
 * 读一个集合动作并校验（#60）：
 * - collection 必须是本模块声明的集合，op 必须在该声明允许的操作里；
 * - id 只对 get / update / remove 有意义，value 只对 add / update，cursor / limit 只对 list；
 * - 每个值规格都核对引用（状态已声明、输入已在工具里声明），字面量按字段类型核对。
 */
function readCollectionAction(
  raw: Record<string, unknown>,
  field: string,
  context: RuleActionContext,
  declarations: ReadonlyMap<string, StateDeclaration>,
): { action?: RuleCollectionAction; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  for (const key of Object.keys(raw).sort()) {
    if (!['type', 'collection', 'op', 'id', 'value', 'cursor', 'limit'].includes(key)) {
      problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: `集合动作不支持字段 ${key}`, field })
    }
  }
  const collectionName = raw['collection']
  const declaration =
    typeof collectionName === 'string' ? context.collections?.get(collectionName) : undefined
  if (typeof collectionName !== 'string' || collectionName.trim() === '') {
    problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: 'collection 必须是非空字符串', field })
  } else if (context.collections === undefined) {
    problems.push({
      code: ERROR_CODES.COLLECTION_ACTION,
      message: `本模块没有声明 collections，不能用集合动作：${collectionName}`,
      field,
    })
  } else if (declaration === undefined) {
    problems.push({
      code: ERROR_CODES.COLLECTION_ACTION,
      message: `集合动作只能操作本模块声明的集合：${collectionName}`,
      field,
    })
  }
  const opRaw = raw['op']
  const op = (COLLECTION_OPERATIONS as readonly string[]).includes(opRaw as string)
    ? (opRaw as CollectionOperation)
    : undefined
  if (op === undefined) {
    problems.push({
      code: ERROR_CODES.COLLECTION_ACTION,
      message: `op 必须是 ${COLLECTION_OPERATIONS.join('、')}`,
      field,
    })
  } else if (declaration !== undefined && !declaration.operations.includes(op)) {
    problems.push({
      code: ERROR_CODES.COLLECTION_ACTION,
      message: `集合 ${declaration.name} 没有允许操作 ${op}（允许：${declaration.operations.join('、')}）`,
      field,
    })
  }

  const specContext = {
    stateNames: new Set(declarations.keys()),
    ...(context.inputNames === undefined ? {} : { inputNames: context.inputNames }),
  }
  const readSpec = (
    key: 'id' | 'cursor' | 'limit',
  ): CollectionValueSpec | undefined => {
    const value = raw[key]
    if (value === undefined) return undefined
    const result = readCollectionValueSpec(value, undefined, `${field}.${key}`, specContext)
    problems.push(...result.problems.map(collectionProblem))
    if (result.spec === undefined) return undefined
    if (key !== 'limit' && typeof result.spec !== 'string' && !isRecord(result.spec)) {
      problems.push({
        code: ERROR_CODES.COLLECTION_ACTION,
        message: `${key} 必须是字符串或 input / state / template 规格`,
        field: `${field}.${key}`,
      })
      return undefined
    }
    if (key === 'id' && typeof result.spec === 'string' && !COLLECTION_ROW_ID_PATTERN.test(result.spec)) {
      problems.push({
        code: ERROR_CODES.COLLECTION_ACTION,
        message: 'id 必须是壳生成的 16 位十六进制行 id（或 input / state / template 规格）',
        field: `${field}.id`,
      })
      return undefined
    }
    if (key === 'limit' && typeof result.spec === 'number') {
      if (
        !Number.isInteger(result.spec) ||
        result.spec < 1 ||
        result.spec > COLLECTION_HARD_LIMITS.maxPageSize
      ) {
        problems.push({
          code: ERROR_CODES.COLLECTION_ACTION,
          message: `limit 必须是 1–${COLLECTION_HARD_LIMITS.maxPageSize} 的整数`,
          field: `${field}.limit`,
        })
        return undefined
      }
    }
    return result.spec
  }

  const id = readSpec('id')
  const cursor = readSpec('cursor')
  const limit = readSpec('limit')
  if (id !== undefined && op !== undefined && (op === 'add' || op === 'list')) {
    problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: `${op} 不接受 id`, field: `${field}.id` })
  }
  if (id === undefined && op !== undefined && (op === 'get' || op === 'update' || op === 'remove')) {
    problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: `${op} 需要 id`, field: `${field}.id` })
  }
  if ((cursor !== undefined || limit !== undefined) && op !== undefined && op !== 'list') {
    problems.push({
      code: ERROR_CODES.COLLECTION_ACTION,
      message: 'cursor / limit 只在 list 操作里有意义',
      field,
    })
  }

  let value: Record<string, CollectionValueSpec> | undefined
  const rawValue = raw['value']
  if (rawValue !== undefined) {
    if (op !== undefined && op !== 'add' && op !== 'update') {
      problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: `${op} 不接受 value`, field: `${field}.value` })
    } else if (!isRecord(rawValue)) {
      problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: 'value 必须是对象', field: `${field}.value` })
    } else if (declaration !== undefined) {
      const fields = new Map(declaration.fields.map((item) => [item.name, item] as const))
      const out: Record<string, CollectionValueSpec> = {}
      for (const key of Object.keys(rawValue).sort()) {
        if (!fields.has(key)) {
          problems.push({
            code: ERROR_CODES.COLLECTION_ACTION,
            message: `集合 ${declaration.name} 没有字段：${key}`,
            field: `${field}.value.${key}`,
          })
        }
      }
      for (const item of declaration.fields) {
        const spec = rawValue[item.name]
        if (spec === undefined) {
          if (op === 'add' && item.required) {
            problems.push({
              code: ERROR_CODES.COLLECTION_ACTION,
              message: `add 缺少必填字段：${item.name}`,
              field: `${field}.value`,
            })
          }
          continue
        }
        const result = readCollectionValueSpec(spec, item, `${field}.value.${item.name}`, specContext)
        problems.push(...result.problems.map(collectionProblem))
        if (result.spec !== undefined) out[item.name] = result.spec
      }
      if (op === 'update' && Object.keys(out).length === 0 && problems.length === 0) {
        problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: 'update 至少要改一个字段', field: `${field}.value` })
      }
      value = out
    }
  } else if (op === 'add') {
    problems.push({ code: ERROR_CODES.COLLECTION_ACTION, message: 'add 需要 value', field: `${field}.value` })
  }

  if (problems.length > 0 || declaration === undefined || op === undefined) return { problems }
  return {
    action: {
      type: 'collection',
      collection: declaration.name,
      op,
      ...(id === undefined ? {} : { id }),
      ...(value === undefined ? {} : { value }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
    },
    problems,
  }
}

/** 读一个动作并校验；目标状态必须在 declarations 里，类型必须匹配。 */
function readAction(
  raw: unknown,
  declarations: ReadonlyMap<string, StateDeclaration>,
  field: string,
  emit?: RuleEmitContext,
  context: RuleActionContext = {},
): { action?: RuleAction; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.RULE_ACTION, message: '动作必须是对象', field }] }
  }
  const type = raw['type']
  if (typeof type !== 'string' || !(RULE_ACTION_TYPES as readonly string[]).includes(type)) {
    return {
      problems: [
        {
          code: ERROR_CODES.RULE_ACTION,
          message: `type 必须是 ${RULE_ACTION_TYPES.join('、')}`,
          field,
        },
      ],
    }
  }
  const actionType = type as RuleActionType

  if (actionType === 'emit') {
    for (const key of Object.keys(raw).sort()) {
      if (key !== 'type' && key !== 'event' && key !== 'payload') {
        problems.push({ code: ERROR_CODES.RULE_ACTION, message: `emit 不支持字段 ${key}`, field })
      }
    }
    const event = raw['event']
    if (typeof event !== 'string' || event.trim() === '') {
      problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'event 必须是非空字符串', field })
      return { problems }
    }
    const payload = raw['payload']
    if (payload !== undefined && !isRecord(payload)) {
      problems.push({ code: ERROR_CODES.EVENT_PAYLOAD, message: 'payload 必须是对象', field })
      return { problems }
    }
    if (emit === undefined) {
      problems.push({
        code: ERROR_CODES.EVENT_NAME,
        message: `本模块没有声明 events，不能发事件：${event}`,
        field,
      })
      return { problems }
    }
    if (!emit.eventNames.has(event)) {
      problems.push({
        code: ERROR_CODES.EVENT_NAME,
        message: `emit 只能发本模块声明的事件：${event}`,
        field,
      })
      return { problems }
    }
    problems.push(...emit.readPayload(event, payload ?? {}, `${field}.payload`))
    return problems.length === 0
      ? { action: { type: 'emit', event, payload: (payload ?? {}) as Record<string, unknown> }, problems }
      : { problems }
  }

  if (actionType === 'collection') {
    return readCollectionAction(raw, field, context, declarations)
  }

  if (actionType === 'expression') {    for (const key of Object.keys(raw).sort()) {
      if (key !== 'type' && key !== 'text') {
        problems.push({ code: ERROR_CODES.RULE_ACTION, message: `expression 不支持字段 ${key}`, field })
      }
    }
    const text = raw['text']
    if (typeof text !== 'string' || text.trim() === '') {
      problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'text 必须是非空字符串', field })
    } else if (text.length > EXPRESSION_MAX) {
      problems.push({
        code: ERROR_CODES.RULE_EXPRESSION,
        message: `expression 不能超过 ${EXPRESSION_MAX} 字符（现在 ${text.length}）`,
        field,
      })
    } else {
      for (const name of expressionStateRefs(text)) {
        if (!declarations.has(name)) {
          problems.push({
            code: ERROR_CODES.RULE_EXPRESSION,
            message: `expression 引用了未声明的状态：${name}`,
            field,
          })
        }
      }
    }
    return problems.length === 0
      ? { action: { type: 'expression', text: (raw['text'] as string).trim() }, problems }
      : { problems }
  }

  const allowed = STATE_ACTION_KEYS[actionType]
  for (const key of Object.keys(raw).sort()) {
    if (!allowed.includes(key)) {
      problems.push({ code: ERROR_CODES.RULE_ACTION, message: `${type} 不支持字段 ${key}`, field })
    }
  }
  const stateName = raw['state']
  const declaration =
    typeof stateName === 'string' ? declarations.get(stateName) : undefined
  if (typeof stateName !== 'string' || stateName.trim() === '') {
    problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'state 必须是非空字符串', field })
  } else if (declaration === undefined) {
    problems.push({
      code: ERROR_CODES.RULE_TARGET,
      message: `动作只能操作本模块声明的状态：${stateName}`,
      field,
    })
  }

  if (declaration !== undefined) {
    if (actionType === 'set') {
      const problem = valueMatchesType(declaration, raw['value'])
      if (problem !== undefined) {
        problems.push({ code: ERROR_CODES.RULE_TYPE, message: `set ${stateName}：${problem}`, field })
      }
    } else if (actionType === 'increase' || actionType === 'decrease') {
      if (declaration.type !== 'number') {
        problems.push({
          code: ERROR_CODES.RULE_TYPE,
          message: `${type} 只对 number 状态有效：${stateName} 是 ${declaration.type}`,
          field,
        })
      }
      const by = raw['by']
      if (!isFiniteNumber(by) || by <= 0) {
        problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'by 必须是正的有限数字', field })
      }
    } else if (actionType === 'append') {
      if (declaration.type !== 'string') {
        problems.push({
          code: ERROR_CODES.RULE_TYPE,
          message: `append 只对 string 状态有效：${stateName} 是 ${declaration.type}`,
          field,
        })
      }
      const value = raw['value']
      if (typeof value !== 'string' || value === '') {
        problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'append 的 value 必须是非空字符串', field })
      } else if (value.length > APPEND_MAX) {
        problems.push({
          code: ERROR_CODES.RULE_ACTION,
          message: `append 的 value 不能超过 ${APPEND_MAX} 字符`,
          field,
        })
      }
    } else if (actionType === 'tag') {
      if (declaration.type !== 'string' && declaration.type !== 'enum') {
        problems.push({
          code: ERROR_CODES.RULE_TYPE,
          message: `tag 只对 string 集合或 enum 有效：${stateName} 是 ${declaration.type}`,
          field,
        })
      }
      const value = raw['value']
      if (typeof value !== 'string' || value.trim() === '') {
        problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'tag 的 value 必须是非空字符串', field })
      } else {
        if (value.length > TAG_ITEM_MAX) {
          problems.push({
            code: ERROR_CODES.RULE_ACTION,
            message: `tag 单项不能超过 ${TAG_ITEM_MAX} 字符`,
            field,
          })
        }
        if (value.includes(',')) {
          problems.push({
            code: ERROR_CODES.RULE_ACTION,
            message: 'tag 不能含逗号（string 集合用逗号分隔）',
            field,
          })
        }
        if (
          declaration.type === 'enum' &&
          !(declaration.values ?? []).includes(value)
        ) {
          problems.push({
            code: ERROR_CODES.RULE_TYPE,
            message: `tag 必须是 enum values 之一：${(declaration.values ?? []).join('、')}`,
            field,
          })
        }
      }
    }
  }

  if (problems.length > 0 || declaration === undefined) return { problems }
  const state = declaration.name
  if (actionType === 'set') {
    return { action: { type: actionType, state, value: raw['value'] as boolean | string | number }, problems }
  }
  if (actionType === 'increase' || actionType === 'decrease') {
    return { action: { type: actionType, state, by: raw['by'] as number }, problems }
  }
  return { action: { type: actionType, state, value: raw['value'] as string }, problems }
}

/** 条件里引用的状态名（去重，按出现顺序）。 */
export function expressionStateRefs(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(EXPRESSION_STATE_REF)) {
    const name = match[1]
    if (name !== undefined && !names.includes(name)) names.push(name)
  }
  return names
}

/** expression 模板里的状态占位符：`{{state.<名字>}}`。 */
export const EXPRESSION_STATE_REF = /\{\{state\.([a-z0-9][a-z0-9._-]{0,23})\}\}/g

/**
 * expression 模板里的事件负载占位符：`{{event.<字段>}}`。
 * 只有事件处理器执行时才有负载可引用；普通规则里原样保留（校验器按无负载拒绝不了它，
 * 但渲染时没有 event 上下文就不替换，避免把占位符当成值）。
 */
export const EXPRESSION_EVENT_REF = /\{\{event\.([a-z][a-z0-9_]{0,31})\}\}/g

/** 条件里引用的状态名（去重，按出现顺序）。 */
export function ruleStateRefs(operand: RuleOperand): string[] {
  const names: string[] = []
  const visit = (item: RuleOperand): void => {
    if (typeof item === 'string') return
    if (Array.isArray(item)) {
      for (const child of item as readonly RuleOperand[]) visit(child)
      return
    }
    const node = item as RuleNode
    if (typeof node.state === 'string' && !names.includes(node.state)) names.push(node.state)
    for (const clause of [node.all, node.any, node.none]) {
      if (clause !== undefined) visit(clause)
    }
  }
  visit(operand)
  return names
}

/** 条件里的触发词原子（去重，按出现顺序）。 */
export function ruleTriggerTokens(operand: RuleOperand): string[] {
  const tokens: string[] = []
  const visit = (item: RuleOperand): void => {
    if (typeof item === 'string') {
      if (!tokens.includes(item)) tokens.push(item)
      return
    }
    if (Array.isArray(item)) {
      for (const child of item as readonly RuleOperand[]) visit(child)
      return
    }
    const node = item as RuleNode
    for (const clause of [node.all, node.any, node.none]) {
      if (clause !== undefined) visit(clause)
    }
  }
  visit(operand)
  return tokens
}

/**
 * 读条件树；触发词必须在封闭词表里，状态比较必须指向已声明状态且类型匹配。
 * 规则（#53）、状态机迁移（#58）与事件负载共用这一份语义。
 */
export function readRuleCondition(
  raw: unknown,
  field: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  problems: RuleProblem[],
  allowEmpty = false,
): RuleOperand | undefined {
  if (typeof raw === 'string') {
    if (raw.trim() === '') {
      problems.push({ code: ERROR_CODES.RULE_CONDITION, message: '条件原子不能是空字符串', field })
      return undefined
    }
    return raw
  }
  if (Array.isArray(raw)) {
    // 空数组只在布尔子句里有意义：{ all: [] } 恒真、{ any: [] } 恒假。顶层仍拒。
    if (raw.length === 0 && !allowEmpty) {
      problems.push({
        code: ERROR_CODES.RULE_CONDITION,
        message: '条件数组不能为空；恒真写 { all: [] }，恒假写 { any: [] }',
        field,
      })
      return undefined
    }
    const list: RuleOperand[] = []
    for (const item of raw) {
      const child = readRuleCondition(item, field, declarations, problems)
      if (child !== undefined) list.push(child)
    }
    return list
  }
  if (!isRecord(raw)) {
    problems.push({
      code: ERROR_CODES.RULE_CONDITION,
      message: '条件必须是触发词、数组、{ all, any, none } 或 { state, op, value }',
      field,
    })
    return undefined
  }

  if (Object.hasOwn(raw, 'state')) {
    for (const key of Object.keys(raw).sort()) {
      if (!['state', 'op', 'value'].includes(key)) {
        problems.push({
          code: ERROR_CODES.RULE_CONDITION,
          message: `状态比较不支持字段 ${key}`,
          field,
        })
      }
    }
    const stateName = raw['state']
    const declaration =
      typeof stateName === 'string' ? declarations.get(stateName) : undefined
    if (typeof stateName !== 'string' || stateName.trim() === '') {
      problems.push({ code: ERROR_CODES.RULE_CONDITION, message: 'state 必须是非空字符串', field })
    } else if (declaration === undefined) {
      problems.push({
        code: ERROR_CODES.RULE_TARGET,
        message: `条件引用了未声明的状态：${stateName}`,
        field,
      })
    }
    const op = raw['op']
    if (typeof op !== 'string' || !(RULE_COMPARE_OPS as readonly string[]).includes(op)) {
      problems.push({
        code: ERROR_CODES.RULE_CONDITION,
        message: `op 必须是 ${RULE_COMPARE_OPS.join('、')}`,
        field,
      })
    }
    if (!Object.hasOwn(raw, 'value')) {
      problems.push({ code: ERROR_CODES.RULE_CONDITION, message: '状态比较必须写 value', field })
    } else if (declaration !== undefined && typeof op === 'string') {
      const value = raw['value']
      if (op === 'lt' || op === 'lte' || op === 'gt' || op === 'gte') {
        if (declaration.type !== 'number') {
          problems.push({
            code: ERROR_CODES.RULE_TYPE,
            message: `${op} 只对 number 状态有效：${declaration.name} 是 ${declaration.type}`,
            field,
          })
        }
        if (!isFiniteNumber(value)) {
          problems.push({ code: ERROR_CODES.RULE_CONDITION, message: `${op} 的 value 必须是有限数字`, field })
        }
      } else if (op === 'in') {
        if (
          !Array.isArray(value) ||
          value.length === 0 ||
          value.some((item) => typeof item !== 'string')
        ) {
          problems.push({
            code: ERROR_CODES.RULE_CONDITION,
            message: 'in 的 value 必须是非空字符串数组',
            field,
          })
        } else if (declaration.type !== 'enum' && declaration.type !== 'string') {
          problems.push({
            code: ERROR_CODES.RULE_TYPE,
            message: `in 只对 string/enum 状态有效：${declaration.name} 是 ${declaration.type}`,
            field,
          })
        }
      } else {
        const problem = valueMatchesType(declaration, value)
        if (problem !== undefined) {
          problems.push({ code: ERROR_CODES.RULE_TYPE, message: `${op}：${problem}`, field })
        }
      }
    }
    return problems.length === 0
      ? {
          state: stateName as string,
          op: op as RuleCompareOp,
          value: raw['value'] as RuleConditionValue,
        }
      : undefined
  }

  const keys = Object.keys(raw)
  const unknown = keys.filter((key) => key !== 'all' && key !== 'any' && key !== 'none')
  if (unknown.length > 0) {
    problems.push({
      code: ERROR_CODES.RULE_CONDITION,
      message: `条件树只认 all / any / none（状态比较叶子写 state/op/value），未知键：${unknown.join('、')}`,
      field,
    })
  }
  if (keys.length === 0) {
    problems.push({
      code: ERROR_CODES.RULE_CONDITION,
      message: '条件节点不能为空；恒真写 { all: [] }，恒假写 { any: [] }',
      field,
    })
    return undefined
  }
  const node: { all?: RuleOperand; any?: RuleOperand; none?: RuleOperand } = {}
  for (const key of ['all', 'any', 'none'] as const) {
    if (!Object.hasOwn(raw, key)) continue
    const child = readRuleCondition(raw[key], field, declarations, problems, true)
    if (child !== undefined) node[key] = child
  }
  return node
}

/**
 * 校验一段动作序列并归一化。
 *
 * 规则（#53）与声明式工具（#54）共用这一份：同样的动作类型、同样的状态引用检查、
 * 同样的类型匹配与文本上限。max 是这一段的有效动作数上限；subject 只影响给人看的文案。
 */
export function readRuleActions(
  raw: unknown,
  declarations: ReadonlyMap<string, StateDeclaration>,
  field: string,
  max: number = RULE_MAX_ACTIONS,
  subject = '一条规则',
  emit?: RuleEmitContext,
  context: RuleActionContext = {},
): { actions: RuleAction[]; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  const actions: RuleAction[] = []
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push({ code: ERROR_CODES.RULE_ACTION, message: 'actions 必须是非空数组', field })
    return { actions, problems }
  }
  if (raw.length > max) {
    problems.push({
      code: ERROR_CODES.RULE_ACTION,
      message: `${subject}最多 ${max} 个动作，现在有 ${raw.length} 个`,
      field,
    })
  }
  raw.forEach((item, index) => {
    const result = readAction(item, declarations, `${field}[${index}]`, emit, context)
    problems.push(...result.problems)
    if (result.action !== undefined) actions.push(result.action)
  })
  return { actions, problems }
}

/**
 * 校验一条原始规则并归一化。
 * ids 是模块内已出现过的规则 id：合法 id 加进去，重复报 E_DUP_RULE_ID。
 * declarations 是本模块的状态声明：动作与条件只能引用它们。
 */
export function readRuleDeclaration(
  raw: unknown,
  ids: Set<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  field: string,
  emit?: RuleEmitContext,
  context: RuleActionContext = {},
): { rule?: RuleDeclaration; problems: RuleProblem[] } {
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.RULE_SHAPE, message: '规则必须是对象', field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (!['id', 'when', 'unless', 'actions'].includes(key)) {
      problems.push({ code: ERROR_CODES.RULE_SHAPE, message: `规则不支持字段 ${key}`, field })
    }
  }

  const id = raw['id']
  if (typeof id !== 'string' || !RULE_ID_PATTERN.test(id)) {
    problems.push({
      code: ERROR_CODES.RULE_ID,
      message: 'id 必须是 1–32 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
      field,
    })
  } else if (ids.has(id)) {
    problems.push({ code: ERROR_CODES.DUP_RULE_ID, message: `同一模块里的规则 id 重复：${id}`, field })
  } else {
    ids.add(id)
  }

  const when =
    raw['when'] === undefined ? undefined : readRuleCondition(raw['when'], `${field}.when`, declarations, problems)

  const unless: RuleOperand[] = []
  const rawUnless = raw['unless']
  if (rawUnless !== undefined) {
    if (!Array.isArray(rawUnless)) {
      problems.push({ code: ERROR_CODES.RULE_CONDITION, message: 'unless 必须是条件数组', field: `${field}.unless` })
    } else {
      for (const item of rawUnless) {
        const condition = readRuleCondition(item, `${field}.unless`, declarations, problems)
        if (condition !== undefined) unless.push(condition)
      }
    }
  }

  const actionResult = readRuleActions(raw['actions'], declarations, `${field}.actions`, RULE_MAX_ACTIONS, '一条规则', emit, context)
  problems.push(...actionResult.problems)
  const actions = actionResult.actions

  if (problems.length > 0 || typeof id !== 'string') return { problems }
  return {
    rule: {
      id,
      ...(when === undefined ? {} : { when }),
      unless,
      actions,
    },
    problems,
  }
}

/**
 * ruleLimits：包只能把三项上限降到硬常量以下。
 * 省略的键取硬常量；高于硬常量、非正整数、未知键都报错（fail-closed，不悄悄夹取）。
 * code 供同一形状的其它上限字段（#58 的 machineLimits）复用，判定不另写一份。
 */
export function readRuleLimits(
  raw: unknown,
  field: string,
  code: ErrorCode = ERROR_CODES.RULE_LIMIT,
): { limits?: RuleLimits; problems: RuleProblem[] } {
  if (raw === undefined) return { problems: [] }
  const problems: RuleProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code, message: `${field} 必须是对象`, field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (!(RULE_LIMIT_KEYS as readonly string[]).includes(key)) {
      problems.push({ code, message: `${field} 不支持字段 ${key}`, field })
    }
  }
  const limits: Record<RuleLimitKey, number> = { ...RULE_HARD_LIMITS }
  for (const key of RULE_LIMIT_KEYS) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > RULE_HARD_LIMITS[key]) {
      problems.push({
        code,
        message: `${key} 必须是 1–${RULE_HARD_LIMITS[key]} 的整数（包只能降低壳的硬上限）`,
        field,
      })
    } else {
      limits[key] = value as number
    }
  }
  return problems.length === 0 ? { limits, problems } : { problems }
}

/* ── 解释器（纯函数） ───────────────────────────────────────────── */

/** 一次求值的输入：规则、声明、当轮事实与状态快照。 */
export interface RuleEvaluationInput {
  readonly rules: readonly RuleDeclaration[]
  readonly declarations: readonly StateDeclaration[]
  readonly facts: ReadonlySet<string>
  readonly values: Readonly<Record<string, unknown>>
  readonly limits?: RuleLimits
  /**
   * 事件处理器执行时的事件负载（#57）：expression 里的 `{{event.<字段>}}` 用它替换。
   * 普通规则不传；负载字段已在投递前按封闭 schema 与来源范围校验过。
   */
  readonly event?: Readonly<Record<string, unknown>>
  /**
   * 逐步可执行性判定：返回原因即这一步不执行。
   * 给了原因的状态动作不改模拟快照，后续规则看到的是真实值，不是没落盘的假设值。
   */
  readonly admissible?: (ruleId: string, action: RuleAction) => string | undefined
}

/** 命中的一条规则。 */
export interface RuleHit {
  readonly ruleId: string
  readonly round: number
  readonly actions: number
}

/** 一次状态变化。 */
export interface RuleChange {
  readonly ruleId: string
  readonly actionIndex: number
  /** 全局执行序号：四类动作按它统一排序，跨类型也保持声明顺序。 */
  readonly order: number
  readonly action: RuleStateAction
  readonly before: unknown
  readonly after: unknown
  /** 运行期调整说明（number 夹取等）。 */
  readonly note?: string
  /** 调用方判定这一步不可执行的原因；给了就不改模拟快照，由调用方出跳过回执。 */
  readonly skipReason?: string
}

/** 一段生成出来的表达。 */
export interface RuleExpression {
  readonly ruleId: string
  readonly actionIndex: number
  /** 全局执行序号：四类动作按它统一排序，跨类型也保持声明顺序。 */
  readonly order: number
  readonly text: string
  readonly skipReason?: string
}

/** 一次待发出的模块事件（#57）：只是计划，信封与投递由壳负责。 */
export interface RuleEmission {
  readonly ruleId: string
  readonly actionIndex: number
  /** 全局执行序号：四类动作按它统一排序，跨类型也保持声明顺序。 */
  readonly order: number
  readonly action: RuleEmitAction
  readonly skipReason?: string
}

/** 一次待执行的集合动作（#60）：只是计划，存储、作用域与上限由壳负责。 */
export interface RuleCollectionOp {
  readonly ruleId: string
  readonly actionIndex: number
  /** 全局执行序号：四类动作按它统一排序，跨类型也保持声明顺序。 */
  readonly order: number
  readonly action: RuleCollectionAction
  readonly skipReason?: string
}

/** 解释器停下的原因与位置。 */
export interface RuleStop {
  readonly reason: 'step_limit' | 'action_limit' | 'propagation_limit' | 'cycle' | 'invalid_action'
  readonly ruleId?: string
  readonly message: string
}

/** 一次求值的计划：命中、状态变化、表达、待发事件、待执行集合动作与最终快照。 */
export interface RuleEvaluation {
  readonly hits: readonly RuleHit[]
  readonly changes: readonly RuleChange[]
  readonly expressions: readonly RuleExpression[]
  readonly emissions: readonly RuleEmission[]
  /** 集合动作（#60）：纯解释器只排计划，不执行。 */
  readonly collectionOps: readonly RuleCollectionOp[]
  readonly values: Readonly<Record<string, unknown>>
  readonly stopped?: RuleStop
}

/** 写动作的结果：新值与需要告知的调整；不合法时给原因。 */
export type RuleApplyResult =
  | { readonly ok: true; readonly value: boolean | string | number; readonly note?: string }
  | { readonly ok: false; readonly reason: string }

/**
 * 把一个状态动作应用到当前值上（纯函数，不改入参）。
 * 与 #52 写路径同一套取值规则：类型不对拒绝，enum 必须合法，number 越界夹取并给 note。
 */
export function applyRuleAction(
  action: RuleAction,
  declaration: StateDeclaration,
  current: unknown,
): RuleApplyResult {
  switch (action.type) {
    case 'expression':
      return { ok: false, reason: 'expression 不写状态' }
    case 'emit':
      return { ok: false, reason: 'emit 不写状态' }
    case 'collection':
      return { ok: false, reason: '集合动作不写状态：由壳的集合存储执行' }
    case 'set':
      return coerceStateValue(declaration, action.value)
    case 'increase':
    case 'decrease': {
      if (declaration.type !== 'number') {
        return { ok: false, reason: `${action.type} 只对 number 有效` }
      }
      if (typeof current !== 'number' || !Number.isFinite(current)) {
        return { ok: false, reason: `当前值不是有限数字：${String(current)}` }
      }
      const by = action.by ?? 0
      if (!Number.isFinite(by) || by <= 0) return { ok: false, reason: 'by 必须是正的有限数字' }
      return coerceStateValue(declaration, current + (action.type === 'increase' ? by : -by))
    }
    case 'append': {
      if (declaration.type !== 'string') return { ok: false, reason: 'append 只对 string 有效' }
      const base = typeof current === 'string' ? current : ''
      const value = String(action.value ?? '')
      if (value === '') return { ok: false, reason: 'append 的 value 不能为空' }
      const next = base + value
      if (next.length > APPEND_MAX) {
        return { ok: false, reason: `追加后 ${next.length} 字符，超过上限 ${APPEND_MAX}` }
      }
      return { ok: true, value: next }
    }
    case 'tag': {
      const value = String(action.value ?? '')
      if (value === '') return { ok: false, reason: 'tag 的 value 不能为空' }
      if (declaration.type === 'enum') return coerceStateValue(declaration, value)
      if (declaration.type !== 'string') return { ok: false, reason: 'tag 只对 string 集合或 enum 有效' }
      const base = typeof current === 'string' ? current : ''
      const items = base
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '')
      if (!items.includes(value)) items.push(value)
      if (items.length > TAG_MAX_ITEMS) {
        return { ok: false, reason: `标签超过 ${TAG_MAX_ITEMS} 个上限` }
      }
      const next = items.join(',')
      if (next.length > APPEND_MAX) {
        return { ok: false, reason: `标签集合 ${next.length} 字符，超过上限 ${APPEND_MAX}` }
      }
      return { ok: true, value: next }
    }
  }
}

/** 状态比较：值已经按声明解析过。 */
function compareState(
  current: unknown,
  op: RuleCompareOp,
  expected: RuleConditionValue | undefined,
): boolean {
  switch (op) {
    case 'eq':
      return current === expected
    case 'ne':
      return current !== expected
    case 'lt':
      return typeof current === 'number' && typeof expected === 'number' && current < expected
    case 'lte':
      return typeof current === 'number' && typeof expected === 'number' && current <= expected
    case 'gt':
      return typeof current === 'number' && typeof expected === 'number' && current > expected
    case 'gte':
      return typeof current === 'number' && typeof expected === 'number' && current >= expected
    case 'in':
      return typeof current === 'string' && Array.isArray(expected) && expected.includes(current)
  }
}

const operandList = (operand: RuleOperand): readonly RuleOperand[] =>
  Array.isArray(operand) ? operand : [operand]

/** 条件遍历看到的节点种类：触发词原子、数组、布尔树节点、状态比较叶子。 */
export type RuleConditionKind = 'token' | 'array' | 'node' | 'state'

/** 一个条件原子（触发词或状态比较）的求值结果。 */
export interface RuleConditionAtom {
  readonly kind: 'token' | 'state'
  readonly path: string
  /** token 原子：触发词。 */
  readonly token?: string
  /** state 叶子：状态名、运算符、期望值与解析后的当前值（调用方负责脱敏）。 */
  readonly state?: string
  readonly op?: RuleCompareOp
  readonly expected?: RuleConditionValue
  readonly current?: unknown
  readonly value: boolean
}

/** 条件遍历访问器：只观测，不改结果。 */
export interface RuleConditionVisit {
  readonly enter?: (path: string, kind: RuleConditionKind) => void
  readonly atom?: (atom: RuleConditionAtom) => void
  readonly leave?: (path: string, kind: RuleConditionKind, value: boolean) => void
}

/**
 * 条件求值的唯一遍历。语义与 plan.ts 的 walkWhen 相同（数组 AND、空数组按数学语义、
 * 节点里并存的子句全部满足），额外支持状态比较叶子。
 * 未声明的状态按不匹配（fail-closed，校验器已拒绝这种包）。
 * 与 walkWhen 一样不做短路：每个分支都求值，诊断才看得到全部原子。
 */
export function walkRuleCondition(
  operand: RuleOperand,
  facts: ReadonlySet<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  values: Readonly<Record<string, unknown>>,
  visit?: RuleConditionVisit,
  path = 'when',
): boolean {
  if (typeof operand === 'string') {
    const value = operand === 'always' || facts.has(operand)
    visit?.enter?.(path, 'token')
    visit?.atom?.({ kind: 'token', path, token: operand, value })
    visit?.leave?.(path, 'token', value)
    return value
  }
  if (Array.isArray(operand)) {
    visit?.enter?.(path, 'array')
    const items = operand as readonly RuleOperand[]
    const results = items.map((item, index) =>
      walkRuleCondition(item, facts, declarations, values, visit, `${path}[${index}]`),
    )
    const value = results.every((item) => item)
    visit?.leave?.(path, 'array', value)
    return value
  }
  const node = operand as RuleNode
  if (typeof node.state === 'string') {
    const declaration = declarations.get(node.state)
    const current =
      declaration === undefined ? undefined : resolveStateValue(declaration, values[node.state]).value
    const op = node.op ?? 'eq'
    const value = declaration === undefined ? false : compareState(current, op, node.value)
    visit?.enter?.(path, 'state')
    visit?.atom?.({
      kind: 'state',
      path,
      state: node.state,
      op,
      ...(node.value === undefined ? {} : { expected: node.value }),
      ...(declaration === undefined ? {} : { current }),
      value,
    })
    visit?.leave?.(path, 'state', value)
    return value
  }
  visit?.enter?.(path, 'node')
  let value = true
  if (node.all !== undefined) {
    const results = operandList(node.all).map((item, index) =>
      walkRuleCondition(item, facts, declarations, values, visit, `${path}.all[${index}]`),
    )
    if (!results.every((item) => item)) value = false
  }
  if (node.any !== undefined) {
    const results = operandList(node.any).map((item, index) =>
      walkRuleCondition(item, facts, declarations, values, visit, `${path}.any[${index}]`),
    )
    if (!results.some((item) => item)) value = false
  }
  if (node.none !== undefined) {
    const results = operandList(node.none).map((item, index) =>
      walkRuleCondition(item, facts, declarations, values, visit, `${path}.none[${index}]`),
    )
    if (results.some((item) => item)) value = false
  }
  visit?.leave?.(path, 'node', value)
  return value
}

/**
 * 条件求值。语义与 plan.ts 的 evaluateWhen 相同（数组 AND、空数组按数学语义、
 * 节点里并存的子句全部满足），额外支持状态比较叶子。
 * 未声明的状态按不匹配（fail-closed，校验器已拒绝这种包）。
 */
export function evaluateRuleCondition(
  operand: RuleOperand,
  facts: ReadonlySet<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  values: Readonly<Record<string, unknown>>,
): boolean {
  return walkRuleCondition(operand, facts, declarations, values)
}

/** 规则是否命中：when 满足且 unless 无一命中。 */
export function ruleMatches(
  rule: RuleDeclaration,
  facts: ReadonlySet<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  values: Readonly<Record<string, unknown>>,
): boolean {
  if (rule.when !== undefined && !evaluateRuleCondition(rule.when, facts, declarations, values)) {
    return false
  }
  return !rule.unless.some((operand) =>
    evaluateRuleCondition(operand, facts, declarations, values),
  )
}

/**
 * 确定性序列化：循环检测的状态指纹。只含声明里的标量/数组，不遇循环引用。
 * 规则（#53）与状态机（#58）用同一份判据。
 */
export function canonicalRuleValues(value: unknown): string {
  if (value === null || value === undefined) return String(value)
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalRuleValues).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalRuleValues(record[key])}`)
    .join(',')}}`
}

/**
 * 模板里的 `{{state.<名字>}}` 换成当前值；未知名字原样保留（校验器已拒绝这种包）。
 * 给了 event 负载时，`{{event.<字段>}}` 也替换；没有负载就原样保留，不猜。
 */
export function renderRuleExpression(
  text: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  values: Readonly<Record<string, unknown>>,
  event?: Readonly<Record<string, unknown>>,
): string {
  const rendered = text.replace(EXPRESSION_STATE_REF, (whole, name: string) => {
    const declaration = declarations.get(name)
    if (declaration === undefined) return whole
    return String(resolveStateValue(declaration, values[name]).value)
  })
  if (event === undefined) return rendered
  return rendered.replace(EXPRESSION_EVENT_REF, (whole, name: string) =>
    Object.hasOwn(event, name) ? String(event[name]) : whole,
  )
}

/**
 * 手动触发一条规则（#55 的包界面按钮）：不做条件求值与传播，只把这条规则的
 * 动作序列展开成一次计划。动作顺序、状态取值与 applyRuleAction 的语义与
 * evaluateRules 完全相同；命中列表只有这一条规则。
 *
 * 用途是「人点了按钮，执行这个已命名的动作序列」：条件在按钮上不参与判定，
 * 但每个动作仍由调用方逐项核对权限与级别、逐项写路径判定。
 */
export function manualRuleEvaluation(input: {
  readonly rule: RuleDeclaration
  readonly declarations: readonly StateDeclaration[]
  readonly values: Readonly<Record<string, unknown>>
  readonly admissible?: (ruleId: string, action: RuleAction) => string | undefined
  /** 动作数上限：手动触发与自动求值同一条线，按钮不能绕过模块声明。 */
  readonly limits?: RuleLimits
}): RuleEvaluation {
  const limits = input.limits ?? RULE_HARD_LIMITS
  const declarations = new Map(input.declarations.map((item) => [item.name, item] as const))
  const values: Record<string, unknown> = { ...input.values }
  const changes: RuleChange[] = []
  const expressions: RuleExpression[] = []
  const emissions: RuleEmission[] = []
  const collectionOps: RuleCollectionOp[] = []
  let stopped: RuleStop | undefined
  input.rule.actions.forEach((action, actionIndex) => {
    if (stopped !== undefined) return
    if (
      changes.length + expressions.length + emissions.length + collectionOps.length >=
      limits.maxActions
    ) {
      stopped = {
        reason: 'action_limit',
        ruleId: input.rule.id,
        message: `动作总数超过 ${limits.maxActions} 个上限，停止传播`,
      }
      return
    }
    const skipReason = input.admissible?.(input.rule.id, action)
    if (action.type === 'expression') {
      expressions.push({
        ruleId: input.rule.id,
        actionIndex,
        order: actionIndex,
        text: renderRuleExpression(action.text, declarations, values),
        ...(skipReason === undefined ? {} : { skipReason }),
      })
      return
    }
    if (action.type === 'emit') {
      emissions.push({ ruleId: input.rule.id, actionIndex, order: actionIndex, action, ...(skipReason === undefined ? {} : { skipReason }) })
      return
    }
    if (action.type === 'collection') {
      collectionOps.push({ ruleId: input.rule.id, actionIndex, order: actionIndex, action, ...(skipReason === undefined ? {} : { skipReason }) })
      return
    }
    const declaration = declarations.get(action.state)
    if (declaration === undefined) {
      stopped = {
        reason: 'invalid_action',
        ruleId: input.rule.id,
        message: `动作指向未声明的状态：${action.state}`,
      }
      return
    }
    const before = resolveStateValue(declaration, values[action.state]).value
    // 不可执行的一步不改模拟快照：after 就是 before，调用方出跳过回执。
    if (skipReason !== undefined) {
      changes.push({ ruleId: input.rule.id, actionIndex, order: actionIndex, action, before, after: before, skipReason })
      return
    }
    const applied = applyRuleAction(action, declaration, before)
    if (!applied.ok) {
      stopped = {
        reason: 'invalid_action',
        ruleId: input.rule.id,
        message: `动作无法执行：${applied.reason}`,
      }
      return
    }
    changes.push({
      ruleId: input.rule.id,
      actionIndex,
      order: actionIndex,
      action,
      before,
      after: applied.value,
      ...(applied.note === undefined ? {} : { note: applied.note }),
    })
    values[action.state] = applied.value
  })
  return {
    hits: [{ ruleId: input.rule.id, round: 0, actions: input.rule.actions.length }],
    changes,
    expressions,
    emissions,
    collectionOps,
    values,
    ...(stopped === undefined ? {} : { stopped }),
  }
}

/**
 * 求值规则集：逐轮判定并应用动作，直到没有规则命中或到达上限。
 *
 * 结果确定：规则按声明顺序、动作按声明顺序；同一输入永远得到同一份计划。
 * 不写任何外部状态：values 是入参快照的副本。
 */
export function evaluateRules(input: RuleEvaluationInput): RuleEvaluation {
  const declarations = new Map(input.declarations.map((item) => [item.name, item] as const))
  const limits = input.limits ?? RULE_HARD_LIMITS
  const values: Record<string, unknown> = { ...input.values }
  const hits: RuleHit[] = []
  const changes: RuleChange[] = []
  const expressions: RuleExpression[] = []
  const emissions: RuleEmission[] = []
  const collectionOps: RuleCollectionOp[] = []
  let order = 0
  const seen = new Set<string>()
  let stopped: RuleStop | undefined

  for (let round = 0; round < limits.maxRounds; round += 1) {
    let matched = 0
    for (const rule of input.rules) {
      if (!ruleMatches(rule, input.facts, declarations, values)) continue
      matched += 1
      if (hits.length >= limits.maxSteps) {
        stopped = {
          reason: 'step_limit',
          ruleId: rule.id,
          message: `命中的规则超过 ${limits.maxSteps} 条上限，停止传播`,
        }
        break
      }
      const signature = `${rule.id}|${canonicalRuleValues(values)}`
      if (seen.has(signature)) {
        stopped = {
          reason: 'cycle',
          ruleId: rule.id,
          message: `规则 ${rule.id} 在同一份状态上重复命中，判为循环并停止`,
        }
        break
      }
      seen.add(signature)
      hits.push({ ruleId: rule.id, round, actions: rule.actions.length })
      for (const [actionIndex, action] of rule.actions.entries()) {
        if (
          changes.length + expressions.length + emissions.length + collectionOps.length >=
          limits.maxActions
        ) {
          stopped = {
            reason: 'action_limit',
            ruleId: rule.id,
            message: `动作总数超过 ${limits.maxActions} 个上限，停止传播`,
          }
          break
        }
        const skipReason = input.admissible?.(rule.id, action)
        if (action.type === 'expression') {
          expressions.push({
            ruleId: rule.id,
            actionIndex,
            order: order++,
            text: renderRuleExpression(action.text, declarations, values, input.event),
            ...(skipReason === undefined ? {} : { skipReason }),
          })
          continue
        }
        if (action.type === 'emit') {
          emissions.push({ ruleId: rule.id, actionIndex, order: order++, action, ...(skipReason === undefined ? {} : { skipReason }) })
          continue
        }
        if (action.type === 'collection') {
          collectionOps.push({ ruleId: rule.id, actionIndex, order: order++, action, ...(skipReason === undefined ? {} : { skipReason }) })
          continue
        }
        const declaration = declarations.get(action.state)
        if (declaration === undefined) {
          stopped = {
            reason: 'invalid_action',
            ruleId: rule.id,
            message: `动作指向未声明的状态：${action.state}`,
          }
          break
        }
        // 快照里没有这个状态时按声明默认值算（与读路径同一规则），不把 undefined 当当前值。
        const before = resolveStateValue(declaration, values[action.state]).value
        // 不可执行的一步不改模拟快照：后续规则看到的是真实值，不是没落盘的假设值。
        if (skipReason !== undefined) {
          changes.push({ ruleId: rule.id, actionIndex, order: order++, action, before, after: before, skipReason })
          continue
        }
        const applied = applyRuleAction(action, declaration, before)
        if (!applied.ok) {
          stopped = {
            reason: 'invalid_action',
            ruleId: rule.id,
            message: `动作无法执行：${applied.reason}`,
          }
          break
        }
        changes.push({
          ruleId: rule.id,
          actionIndex,
          order: order++,
          action,
          before,
          after: applied.value,
          ...(applied.note === undefined ? {} : { note: applied.note }),
        })
        values[action.state] = applied.value
      }
      if (stopped !== undefined) break
    }
    if (stopped !== undefined) break
    if (matched === 0) break
    if (round + 1 === limits.maxRounds) {
      const more = input.rules.some((rule) => ruleMatches(rule, input.facts, declarations, values))
      if (more) {
        stopped = {
          reason: 'propagation_limit',
          message: `传播达到 ${limits.maxRounds} 轮上限，仍有规则可命中，停止`,
        }
      }
    }
  }

  return {
    hits,
    changes,
    expressions,
    emissions,
    collectionOps,
    values,
    ...(stopped === undefined ? {} : { stopped }),
  }
}
