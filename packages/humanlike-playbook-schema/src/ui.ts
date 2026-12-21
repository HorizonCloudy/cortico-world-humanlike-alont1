/**
 * 声明式 UI（#55）：模块清单里的 `uiView` 声明、静态校验与渲染模型。
 *
 * 分工：
 * - 组件类型封闭（布局 / 数据 / 交互三组），未知组件与未知属性静态拒绝；
 * - 绑定只解析本包内**已声明**的名字：
 *   - panel：必须是根面板里存在的键，且在该模块的 `reads` 里声明过；
 *   - state：必须是本模块 `state` 声明的名字；别的模块声明过同名状态算跨模块
 *     （多个模块同名即歧义），一律拒绝；
 *   - action：必须是本模块 `rules` 声明的规则 id；别的模块有同名规则同样拒绝。
 *   带 `:`、`/`、`@` 的名字是包限定写法，明确按跨包引用拒绝。
 * - 渲染预算与列表上限是硬常量，包只能在 `uiLimits` 里降低；
 * - 渲染模型只带文本与有上限的行，分页元数据由模型给出：整份档案永远不进 DOM。
 *
 * 本文件只做纯数据变换：不碰 DOM、不读环境、不执行包内任何内容。
 * 壳的浏览器端产物按模型渲染（只进文本节点），工坊用同一份模型做预览。
 */
import { ERROR_CODES, PANEL_KEY_PATTERN, type ErrorCode } from './constants.ts'
import { isRecord } from './guards.ts'
import { utf8Length } from './measure.ts'
import { RULE_ID_PATTERN } from './rules.ts'
import { STATE_NAME_PATTERN, type StateDeclaration } from './state.ts'

/* ── 组件词表（封闭） ──────────────────────────────────────────── */

/** 三组组件：布局、数据、交互。顺序就是文档与报错里的顺序。 */
export const UI_COMPONENT_GROUPS = {
  layout: ['page', 'grid', 'card', 'tabs', 'accordion', 'divider'],
  data: ['text', 'table', 'timeline', 'progress', 'badge', 'list'],
  interaction: ['button', 'search', 'filter', 'form', 'confirmDialog'],
} as const

/** 全部组件类型：封闭词表，不在表里的一律拒绝。 */
export const UI_COMPONENT_TYPES = [
  ...UI_COMPONENT_GROUPS.layout,
  ...UI_COMPONENT_GROUPS.data,
  ...UI_COMPONENT_GROUPS.interaction,
] as const
export type UiComponentType = (typeof UI_COMPONENT_TYPES)[number]

/** 没有子节点、也没有绑定的叶子组件。 */
export const UI_CONTAINER_TYPES: readonly UiComponentType[] = ['page', 'grid', 'card', 'tabs', 'accordion']

/** 数据组件：渲染模型里有 value / rows。 */
export const UI_DATA_TYPES: readonly UiComponentType[] = ['text', 'table', 'timeline', 'progress', 'badge', 'list']

/** 交互组件。 */
export const UI_INTERACTION_TYPES: readonly UiComponentType[] = [
  'button',
  'search',
  'filter',
  'form',
  'confirmDialog',
]

/** 绑定的两个来源。动作不是 binding：它是单独的 action 字段（规则 id）。 */
export const UI_BINDING_SOURCES = ['panel', 'state'] as const
export type UiBindingSource = (typeof UI_BINDING_SOURCES)[number]

/** 按钮外观（封闭）。 */
export const UI_BUTTON_VARIANTS = ['primary', 'default', 'danger'] as const
/** 徽标色调（封闭）。 */
export const UI_BADGE_TONES = ['info', 'ok', 'warn', 'danger'] as const
/** 表单字段类型（封闭）：与状态类型同一组，不新造类型。 */
export const UI_FORM_FIELD_TYPES = ['string', 'number', 'boolean', 'enum'] as const
export type UiFormFieldType = (typeof UI_FORM_FIELD_TYPES)[number]

/** 节点 id：search / filter 的目标。小写字母开头，最长 32。 */
export const UI_NODE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** 表单字段名：与工具参数名同一类字符集。 */
export const UI_FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

/* ── 硬上限 ────────────────────────────────────────────────────── */

/**
 * 硬上限：壳实现的常量，包只能在 `uiLimits` 里降低。
 * 值都偏小：一个模块的界面是一块面板，不是整份档案浏览器。
 */
export const UI_HARD_LIMITS = {
  /** 一个视图最多多少个组件节点。 */
  maxNodes: 64,
  /** 嵌套深度（根节点算 1）。 */
  maxDepth: 6,
  /** 一个容器最多多少个子节点。 */
  maxChildren: 16,
  /** tabs 最多多少个标签页。 */
  maxTabs: 8,
  /** accordion 最多多少段。 */
  maxSections: 8,
  /** table 最多多少列。 */
  maxColumns: 8,
  /** form 最多多少个字段。 */
  maxFields: 12,
  /** filter 最多多少个选项。 */
  maxOptions: 16,
  /** 单个文本值的字符上限。 */
  maxTextChars: 2000,
  /** 标题 / 标签的字符上限。 */
  maxLabelChars: 80,
  /** 一个数据组件最多渲染多少行（分页元数据另给总数）。 */
  maxListItems: 200,
  /** 每页最多多少行。 */
  maxPageSize: 50,
  /** 一次渲染模型的总文本字符预算（所有节点合计）。 */
  maxRenderChars: 16384,
  /** uiView 序列化后的字节上限。 */
  maxViewBytes: 16384,
} as const

export type UiLimitKey = keyof typeof UI_HARD_LIMITS

/** 包可以降低的上限键；键名就是清单里的字段名。 */
export const UI_LIMIT_KEYS = Object.keys(UI_HARD_LIMITS) as UiLimitKey[]

/** 一次渲染的有效上限（硬常量或包降低后的值）。 */
export type UiLimits = { readonly [K in UiLimitKey]: number }

/** 声明里的一个问题：错误码 + 给人看的原因 + 字段。 */
export interface UiProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
}

/* ── 渲染模型（壳与工坊共用） ─────────────────────────────────── */

/** 一条面板 / 状态绑定（已静态解析）。 */
export interface UiBinding {
  readonly source: UiBindingSource
  readonly name: string
}

/** 表单字段（已归一化）。 */
export interface UiFormField {
  readonly name: string
  readonly label: string
  readonly type: UiFormFieldType
  readonly required: boolean
  /** 只有 enum 有：封闭取值。 */
  readonly options?: readonly string[]
}

/** 一个标签页。 */
export interface UiTab {
  readonly label: string
  readonly children: readonly UiNode[]
}

/** 手风琴的一段。 */
export interface UiAccordionSection {
  readonly title: string
  readonly children: readonly UiNode[]
}

/**
 * 归一化后的组件节点。
 * 只带该类型允许的键：校验器不会把未知属性带到运行期。
 */
export interface UiNode {
  readonly type: UiComponentType
  readonly id?: string
  readonly title?: string
  /** text 组件的静态正文。 */
  readonly text?: string
  readonly binding?: UiBinding
  /** 按钮 / 表单 / 确认框引用的本模块规则 id。 */
  readonly action?: string
  readonly variant?: (typeof UI_BUTTON_VARIANTS)[number]
  readonly tone?: (typeof UI_BADGE_TONES)[number]
  /** button 的按钮文字。 */
  readonly label?: string
  /** grid 的列数。 */
  readonly gridColumns?: number
  readonly columns?: readonly string[]
  /** progress 的分母。 */
  readonly max?: number
  readonly pageSize?: number
  readonly placeholder?: string
  /** search / filter 的目标节点 id。 */
  readonly target?: string
  /** filter 的字段名。 */
  readonly field?: string
  readonly options?: readonly string[]
  readonly fields?: readonly UiFormField[]
  readonly confirmLabel?: string
  readonly children?: readonly UiNode[]
  readonly tabs?: readonly UiTab[]
  readonly sections?: readonly UiAccordionSection[]
}

/** 一个模块的完整视图声明。 */
export interface UiView {
  readonly title?: string
  readonly root: UiNode
  /** 有效上限：硬常量与包降低后的值。 */
  readonly limits: UiLimits
}

/* ── 静态校验 ─────────────────────────────────────────────────── */

/** 别的模块的命名空间：只用于「跨模块 / 歧义」诊断，不拿它放行。 */
export interface UiOtherModule {
  readonly id: string
  readonly stateNames: ReadonlySet<string>
  readonly ruleIds: ReadonlySet<string>
}

/** 校验一个 uiView 需要的上下文：全部来自本模块与本包。 */
export interface UiViewContext {
  readonly panelKeys: ReadonlySet<string>
  readonly reads: readonly string[]
  readonly declarations: ReadonlyMap<string, StateDeclaration>
  readonly ruleIds: ReadonlySet<string>
  /** 本包其它模块（不含自己）。 */
  readonly otherModules: readonly UiOtherModule[]
  readonly limits?: UiLimits
  readonly field?: string
}

const COMMON_PROPS: readonly string[] = ['type', 'id']

/** 每种组件允许的原始属性（除 type / id 之外）。封闭表：不在这里的一律拒绝。 */
const COMPONENT_PROPS: Readonly<Record<UiComponentType, readonly string[]>> = {
  page: ['title', 'children'],
  grid: ['columns', 'children'],
  card: ['title', 'text', 'children'],
  tabs: ['tabs'],
  accordion: ['sections'],
  divider: [],
  text: ['text', 'binding'],
  table: ['binding', 'columns', 'pageSize'],
  timeline: ['binding', 'pageSize'],
  progress: ['binding', 'max'],
  badge: ['binding', 'tone'],
  list: ['binding', 'pageSize'],
  button: ['label', 'action', 'variant'],
  search: ['target', 'placeholder'],
  filter: ['target', 'field', 'options'],
  form: ['title', 'fields', 'submit'],
  confirmDialog: ['title', 'text', 'confirmLabel', 'action'],
}

/** 数据组件：search / filter 的 target 只能指向它们。 */
const TARGETABLE_TYPES: readonly UiComponentType[] = ['table', 'timeline', 'list']

/** 这个组件能不能挂 binding：节点编辑器的「添加绑定」按同一张封闭表出，不另抄一份。 */
export function componentAllowsBinding(type: string): boolean {
  return (
    Object.hasOwn(COMPONENT_PROPS, type) &&
    COMPONENT_PROPS[type as UiComponentType].includes('binding')
  )
}

interface ParseContext {
  readonly view: UiViewContext
  readonly limits: UiLimits
  readonly problems: UiProblem[]
  readonly ids: Map<string, UiComponentType>
  readonly targetRefs: Array<{ target: string; field: string }>
  nodes: number
  budgetReported: boolean
}

const problem = (
  ctx: ParseContext,
  code: ErrorCode,
  message: string,
  field: string,
): void => {
  ctx.problems.push({ code, message, field })
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== ''

/** 包限定写法（跨包引用）：状态名与面板键都不允许这些分隔符。 */
const CROSS_PACK_SEPARATOR = /[:/@]/

/**
 * 读一个绑定并解析。
 * 一次解析出结论：形状 → 命名空间 → 存在性 → 本模块可见性。
 */
function readBinding(raw: unknown, ctx: ParseContext, field: string): UiBinding | undefined {
  if (!isRecord(raw)) {
    problem(ctx, ERROR_CODES.UI_BINDING, 'binding 必须是 { source, name } 对象', field)
    return undefined
  }
  for (const key of Object.keys(raw).sort()) {
    if (key !== 'source' && key !== 'name') {
      problem(ctx, ERROR_CODES.UI_BINDING, `binding 不支持字段 ${key}`, field)
    }
  }
  const source = raw['source']
  const name = raw['name']
  if (typeof source !== 'string' || !(UI_BINDING_SOURCES as readonly string[]).includes(source)) {
    problem(
      ctx,
      ERROR_CODES.UI_BINDING,
      `binding.source 必须是 ${UI_BINDING_SOURCES.join(' / ')}`,
      field,
    )
    return undefined
  }
  const bindingSource = source as UiBindingSource
  if (!isNonEmptyString(name)) {
    problem(ctx, ERROR_CODES.UI_BINDING, 'binding.name 必须是非空字符串', field)
    return undefined
  }
  if (CROSS_PACK_SEPARATOR.test(name)) {
    problem(
      ctx,
      ERROR_CODES.UI_BINDING,
      `跨包引用不支持：${JSON.stringify(name)}。绑定只能是本包内的名字（不含 : / @）`,
      field,
    )
    return undefined
  }

  if (source === 'panel') {
    if (!PANEL_KEY_PATTERN.test(name)) {
      problem(ctx, ERROR_CODES.UI_BINDING, `不是合法的面板键：${name}`, field)
      return undefined
    }
    if (!ctx.view.panelKeys.has(name)) {
      problem(
        ctx,
        ERROR_CODES.UI_BINDING,
        `面板键不存在：${name}（面板键是包内命名空间，不能引用别的包）`,
        field,
      )
      return undefined
    }
    if (!ctx.view.reads.includes(name)) {
      problem(
        ctx,
        ERROR_CODES.UI_BINDING,
        `模块没有在 reads 里声明面板键：${name}（UI 只能读模块已声明读取的键）`,
        field,
      )
      return undefined
    }
    return { source: bindingSource, name }
  }

  // state：先看本模块，再看别的模块（跨模块 / 歧义都拒绝）。
  if (!STATE_NAME_PATTERN.test(name)) {
    problem(ctx, ERROR_CODES.UI_BINDING, `不是合法的状态名：${name}`, field)
    return undefined
  }
  if (ctx.view.declarations.has(name)) return { source: bindingSource, name }
  const owners = ctx.view.otherModules.filter((module) => module.stateNames.has(name))
  if (owners.length > 0) {
    const names = owners.map((module) => module.id).join('、')
    problem(
      ctx,
      ERROR_CODES.UI_BINDING,
      owners.length > 1
        ? `跨模块歧义名：状态 ${name} 同时属于 ${names}；UI 只能引用本模块声明的状态`
        : `跨模块引用：状态 ${name} 属于模块 ${names}；UI 只能引用本模块声明的状态`,
      field,
    )
    return undefined
  }
  problem(
    ctx,
    ERROR_CODES.UI_BINDING,
    `状态未声明：${name}（只能引用本模块 state 里的名字）`,
    field,
  )
  return undefined
}

/** 读一个动作引用：必须是本模块声明的规则 id。 */
function readAction(raw: unknown, ctx: ParseContext, field: string): string | undefined {
  if (!isNonEmptyString(raw)) {
    problem(ctx, ERROR_CODES.UI_BINDING, 'action 必须是非空字符串（本模块规则 id）', field)
    return undefined
  }
  if (CROSS_PACK_SEPARATOR.test(raw)) {
    problem(
      ctx,
      ERROR_CODES.UI_BINDING,
      `跨包引用不支持：${JSON.stringify(raw)}。动作只能是本模块声明的规则 id`,
      field,
    )
    return undefined
  }
  if (!RULE_ID_PATTERN.test(raw)) {
    problem(ctx, ERROR_CODES.UI_BINDING, `不是合法的动作名：${raw}`, field)
    return undefined
  }
  if (ctx.view.ruleIds.has(raw)) return raw
  const owners = ctx.view.otherModules.filter((module) => module.ruleIds.has(raw))
  if (owners.length > 0) {
    const names = owners.map((module) => module.id).join('、')
    problem(
      ctx,
      ERROR_CODES.UI_BINDING,
      owners.length > 1
        ? `跨模块歧义名：动作 ${raw} 同时属于 ${names}；按钮只能引用本模块声明的动作`
        : `跨模块引用：动作 ${raw} 属于模块 ${names}；按钮只能引用本模块声明的动作`,
      field,
    )
    return undefined
  }
  problem(
    ctx,
    ERROR_CODES.UI_BINDING,
    `动作未声明：${raw}（按钮只能引用本模块 rules 里的 id）`,
    field,
  )
  return undefined
}

/** 文本字段：非空、长度上限。 */
function readText(
  raw: unknown,
  ctx: ParseContext,
  field: string,
  limit: number,
  label: string,
): string | undefined {
  if (!isNonEmptyString(raw)) {
    problem(ctx, ERROR_CODES.UI_PROP, `${label} 必须是非空字符串`, field)
    return undefined
  }
  const text = raw.trim()
  if ([...text].length > limit) {
    problem(ctx, ERROR_CODES.UI_PROP, `${label} 不能超过 ${limit} 字符`, field)
    return undefined
  }
  return text
}

/** 子节点数组：形状、数量与逐个解析。 */
function readChildren(raw: unknown, ctx: ParseContext, field: string, depth: number): UiNode[] {
  if (!Array.isArray(raw)) {
    problem(ctx, ERROR_CODES.UI_PROP, 'children 必须是组件数组', field)
    return []
  }
  if (raw.length === 0) {
    problem(ctx, ERROR_CODES.UI_PROP, 'children 不能为空', field)
    return []
  }
  if (raw.length > ctx.limits.maxChildren) {
    problem(ctx, ERROR_CODES.UI_PROP, `children 最多 ${ctx.limits.maxChildren} 个，现在有 ${raw.length} 个`, field)
  }
  const children: UiNode[] = []
  raw.slice(0, ctx.limits.maxChildren).forEach((item, index) => {
    const node = readNode(item, ctx, `${field}[${index}]`, depth + 1)
    if (node !== undefined) children.push(node)
  })
  return children
}

/** 一组 { key: children } 的段（tabs / accordion）。 */
function readSections(
  raw: unknown,
  ctx: ParseContext,
  field: string,
  key: 'label' | 'title',
  max: number,
  depth: number,
): Array<{ readonly label: string; readonly children: UiNode[] }> {
  if (!Array.isArray(raw)) {
    problem(ctx, ERROR_CODES.UI_PROP, `${field} 必须是数组`, field)
    return []
  }
  if (raw.length === 0) {
    problem(ctx, ERROR_CODES.UI_PROP, `${field} 不能为空`, field)
    return []
  }
  if (raw.length > max) {
    problem(ctx, ERROR_CODES.UI_PROP, `${field} 最多 ${max} 项，现在有 ${raw.length} 项`, field)
  }
  const sections: Array<{ label: string; children: UiNode[] }> = []
  raw.slice(0, max).forEach((item, index) => {
    const itemField = `${field}[${index}]`
    if (!isRecord(item)) {
      problem(ctx, ERROR_CODES.UI_PROP, `${field} 的每一项必须是对象`, itemField)
      return
    }
    for (const name of Object.keys(item).sort()) {
      if (name !== key && name !== 'children') {
        problem(ctx, ERROR_CODES.UI_PROP, `${field} 不支持字段 ${name}`, itemField)
      }
    }
    const label = readText(item[key], ctx, itemField, ctx.limits.maxLabelChars, key)
    const children = readChildren(item['children'], ctx, `${itemField}.children`, depth)
    if (label !== undefined) sections.push({ label, children })
  })
  return sections
}

/** 表单字段表。 */
function readFormFields(raw: unknown, ctx: ParseContext, field: string): UiFormField[] {
  if (!Array.isArray(raw)) {
    problem(ctx, ERROR_CODES.UI_PROP, 'fields 必须是字段数组', field)
    return []
  }
  if (raw.length === 0) {
    problem(ctx, ERROR_CODES.UI_PROP, 'fields 不能为空', field)
    return []
  }
  if (raw.length > ctx.limits.maxFields) {
    problem(ctx, ERROR_CODES.UI_PROP, `fields 最多 ${ctx.limits.maxFields} 个，现在有 ${raw.length} 个`, field)
  }
  const names = new Set<string>()
  const fields: UiFormField[] = []
  raw.slice(0, ctx.limits.maxFields).forEach((item, index) => {
    const itemField = `${field}[${index}]`
    if (!isRecord(item)) {
      problem(ctx, ERROR_CODES.UI_PROP, '字段必须是对象', itemField)
      return
    }
    for (const key of Object.keys(item).sort()) {
      if (!['name', 'label', 'type', 'options', 'required'].includes(key)) {
        problem(ctx, ERROR_CODES.UI_PROP, `字段不支持属性 ${key}`, itemField)
      }
    }
    const name = item['name']
    if (typeof name !== 'string' || !UI_FIELD_NAME_PATTERN.test(name)) {
      problem(ctx, ERROR_CODES.UI_PROP, '字段 name 不合法（1–64 位字母、数字或 . _ -）', itemField)
      return
    }
    if (names.has(name)) {
      problem(ctx, ERROR_CODES.UI_PROP, `字段 name 重复：${name}`, itemField)
      return
    }
    names.add(name)
    const label = readText(item['label'], ctx, itemField, ctx.limits.maxLabelChars, 'label')
    const type = item['type']
    if (typeof type !== 'string' || !(UI_FORM_FIELD_TYPES as readonly string[]).includes(type)) {
      problem(ctx, ERROR_CODES.UI_PROP, `字段 type 必须是 ${UI_FORM_FIELD_TYPES.join('、')}`, itemField)
      return
    }
    let options: string[] | undefined
    if (type === 'enum') {
      if (!Array.isArray(item['options']) || item['options'].length === 0) {
        problem(ctx, ERROR_CODES.UI_PROP, 'enum 字段必须有非空 options', itemField)
        return
      }
      options = []
      for (const option of item['options']) {
        if (!isNonEmptyString(option)) {
          problem(ctx, ERROR_CODES.UI_PROP, 'options 的每一项必须是非空字符串', itemField)
          continue
        }
        // 选项既是显示文本也是提交值：超长直接拒绝，不靠渲染截断改掉它的值。
        if ([...option].length > ctx.limits.maxLabelChars) {
          problem(
            ctx,
            ERROR_CODES.UI_PROP,
            `options 的每一项最多 ${ctx.limits.maxLabelChars} 字符`,
            itemField,
          )
          continue
        }
        if (options.includes(option)) {
          problem(ctx, ERROR_CODES.UI_PROP, `options 有重复项：${option}`, itemField)
          continue
        }
        if (options.length >= ctx.limits.maxOptions) {
          problem(ctx, ERROR_CODES.UI_PROP, `options 最多 ${ctx.limits.maxOptions} 项`, itemField)
          break
        }
        options.push(option)
      }
      if (options.length === 0) return
    } else if (item['options'] !== undefined) {
      problem(ctx, ERROR_CODES.UI_PROP, '只有 enum 字段可以声明 options', itemField)
    }
    const required = item['required']
    if (required !== undefined && typeof required !== 'boolean') {
      problem(ctx, ERROR_CODES.UI_PROP, 'required 必须是布尔值', itemField)
    }
    if (label !== undefined) {
      fields.push({
        name,
        label,
        type: type as UiFormFieldType,
        required: required === true,
        ...(options === undefined ? {} : { options }),
      })
    }
  })
  return fields
}

/** 单个组件节点。 */
function readNode(raw: unknown, ctx: ParseContext, field: string, depth: number): UiNode | undefined {
  if (!isRecord(raw)) {
    problem(ctx, ERROR_CODES.UI_SHAPE, '组件必须是对象', field)
    return undefined
  }
  const type = raw['type']
  if (typeof type !== 'string' || !(UI_COMPONENT_TYPES as readonly string[]).includes(type)) {
    problem(
      ctx,
      ERROR_CODES.UI_COMPONENT,
      `未知组件：${JSON.stringify(type)}（可用：${UI_COMPONENT_TYPES.join('、')}）`,
      field,
    )
    return undefined
  }
  const component = type as UiComponentType

  if (depth > ctx.limits.maxDepth) {
    problem(ctx, ERROR_CODES.UI_LIMIT, `嵌套超过 ${ctx.limits.maxDepth} 层`, field)
    return undefined
  }
  ctx.nodes += 1
  if (ctx.nodes > ctx.limits.maxNodes) {
    if (!ctx.budgetReported) {
      ctx.budgetReported = true
      problem(ctx, ERROR_CODES.UI_LIMIT, `组件超过 ${ctx.limits.maxNodes} 个上限`, field)
    }
    return undefined
  }

  const allowed = COMPONENT_PROPS[component]
  for (const key of Object.keys(raw).sort()) {
    if (COMMON_PROPS.includes(key)) continue
    if (!allowed.includes(key)) {
      problem(ctx, ERROR_CODES.UI_PROP, `组件 ${component} 不支持属性 ${key}`, field)
    }
  }

  let id: string | undefined
  const rawId = raw['id']
  if (rawId !== undefined) {
    if (typeof rawId !== 'string' || !UI_NODE_ID_PATTERN.test(rawId)) {
      problem(ctx, ERROR_CODES.UI_PROP, 'id 必须是 1–32 位小写字母、数字或连字符，且以字母开头', field)
    } else if (ctx.ids.has(rawId)) {
      problem(ctx, ERROR_CODES.UI_PROP, `节点 id 重复：${rawId}`, field)
    } else {
      ctx.ids.set(rawId, component)
      id = rawId
    }
  }

  const title =
    component === 'page' || component === 'card' || component === 'form' || component === 'confirmDialog'
      ? raw['title'] === undefined
        ? undefined
        : readText(raw['title'], ctx, field, ctx.limits.maxLabelChars, 'title')
      : undefined

  switch (component) {
    case 'page': {
      if (raw['children'] === undefined) {
        problem(ctx, ERROR_CODES.UI_PROP, 'page 必须有 children', field)
        return undefined
      }
      const children = readChildren(raw['children'], ctx, `${field}.children`, depth)
      return { type: component, ...(id === undefined ? {} : { id }), ...(title === undefined ? {} : { title }), children }
    }
    case 'grid': {
      const columns = raw['columns']
      if (columns !== undefined && (!Number.isInteger(columns) || (columns as number) < 1 || (columns as number) > 4)) {
        problem(ctx, ERROR_CODES.UI_PROP, 'grid.columns 必须是 1–4 的整数', field)
      }
      if (raw['children'] === undefined) {
        problem(ctx, ERROR_CODES.UI_PROP, 'grid 必须有 children', field)
        return undefined
      }
      const children = readChildren(raw['children'], ctx, `${field}.children`, depth)
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(Number.isInteger(columns) ? { gridColumns: columns as number } : {}),
        children,
      }
    }
    case 'card': {
      const text =
        raw['text'] === undefined
          ? undefined
          : readText(raw['text'], ctx, field, ctx.limits.maxTextChars, 'text')
      const children =
        raw['children'] === undefined ? undefined : readChildren(raw['children'], ctx, `${field}.children`, depth)
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(title === undefined ? {} : { title }),
        ...(text === undefined ? {} : { text }),
        ...(children === undefined ? {} : { children }),
      }
    }
    case 'tabs': {
      const sections = readSections(raw['tabs'], ctx, `${field}.tabs`, 'label', ctx.limits.maxTabs, depth)
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        tabs: sections.map((section) => ({ label: section.label, children: section.children })),
      }
    }
    case 'accordion': {
      const sections = readSections(
        raw['sections'],
        ctx,
        `${field}.sections`,
        'title',
        ctx.limits.maxSections,
        depth,
      )
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        sections: sections.map((section) => ({ title: section.label, children: section.children })),
      }
    }
    case 'divider':
      return { type: component, ...(id === undefined ? {} : { id }) }
    case 'text': {
      const hasText = raw['text'] !== undefined
      const hasBinding = raw['binding'] !== undefined
      if (hasText === hasBinding) {
        problem(ctx, ERROR_CODES.UI_PROP, 'text 必须且只能有 text（静态）或 binding（绑定）之一', field)
      }
      const text = hasText ? readText(raw['text'], ctx, field, ctx.limits.maxTextChars, 'text') : undefined
      const binding = hasBinding ? readBinding(raw['binding'], ctx, `${field}.binding`) : undefined
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(text === undefined ? {} : { text }),
        ...(binding === undefined ? {} : { binding }),
      }
    }
    case 'table': {
      const binding = readBinding(raw['binding'], ctx, `${field}.binding`)
      if (raw['binding'] === undefined) {
        problem(ctx, ERROR_CODES.UI_PROP, 'table 必须有 binding', field)
      }
      const columns: string[] = []
      if (!Array.isArray(raw['columns']) || raw['columns'].length === 0) {
        problem(ctx, ERROR_CODES.UI_PROP, 'table.columns 必须是非空字符串数组', field)
      } else {
        if (raw['columns'].length > ctx.limits.maxColumns) {
          problem(ctx, ERROR_CODES.UI_PROP, `table.columns 最多 ${ctx.limits.maxColumns} 列`, field)
        }
        for (const column of raw['columns']) {
          if (!isNonEmptyString(column)) {
            problem(ctx, ERROR_CODES.UI_PROP, 'table.columns 的每一项必须是非空字符串', field)
            continue
          }
          if ([...column].length > ctx.limits.maxLabelChars) {
            problem(ctx, ERROR_CODES.UI_PROP, `table.columns 的列名不能超过 ${ctx.limits.maxLabelChars} 字符`, field)
            continue
          }
          if (columns.includes(column)) {
            problem(ctx, ERROR_CODES.UI_PROP, `table.columns 有重复项：${column}`, field)
            continue
          }
          if (columns.length < ctx.limits.maxColumns) columns.push(column)
        }
      }
      const pageSize = readPageSize(raw['pageSize'], ctx, field)
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(binding === undefined ? {} : { binding }),
        columns,
        ...(pageSize === undefined ? {} : { pageSize }),
      }
    }
    case 'timeline':
    case 'list': {
      const binding = readBinding(raw['binding'], ctx, `${field}.binding`)
      if (raw['binding'] === undefined) {
        problem(ctx, ERROR_CODES.UI_PROP, `${component} 必须有 binding`, field)
      }
      const pageSize = readPageSize(raw['pageSize'], ctx, field)
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(binding === undefined ? {} : { binding }),
        ...(pageSize === undefined ? {} : { pageSize }),
      }
    }
    case 'progress': {
      const binding = readBinding(raw['binding'], ctx, `${field}.binding`)
      if (raw['binding'] === undefined) {
        problem(ctx, ERROR_CODES.UI_PROP, 'progress 必须有 binding', field)
      }
      const max = raw['max']
      if (max !== undefined && (!isFiniteNumber(max) || max <= 0)) {
        problem(ctx, ERROR_CODES.UI_PROP, 'progress.max 必须是正数', field)
      }
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(binding === undefined ? {} : { binding }),
        ...(max === undefined ? {} : { max: max as number }),
      }
    }
    case 'badge': {
      const binding = readBinding(raw['binding'], ctx, `${field}.binding`)
      if (raw['binding'] === undefined) {
        problem(ctx, ERROR_CODES.UI_PROP, 'badge 必须有 binding', field)
      }
      const tone = raw['tone']
      if (tone !== undefined && !(UI_BADGE_TONES as readonly unknown[]).includes(tone)) {
        problem(ctx, ERROR_CODES.UI_PROP, `badge.tone 必须是 ${UI_BADGE_TONES.join('、')}`, field)
      }
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(binding === undefined ? {} : { binding }),
        ...(tone === undefined ? {} : { tone: tone as UiNode['tone'] }),
      }
    }
    case 'button': {
      const label = readText(raw['label'], ctx, field, ctx.limits.maxLabelChars, 'label')
      const action = readAction(raw['action'], ctx, field)
      const variant = raw['variant']
      if (variant !== undefined && !(UI_BUTTON_VARIANTS as readonly unknown[]).includes(variant)) {
        problem(ctx, ERROR_CODES.UI_PROP, `button.variant 必须是 ${UI_BUTTON_VARIANTS.join('、')}`, field)
      }
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(label === undefined ? {} : { label }),
        ...(action === undefined ? {} : { action }),
        ...(variant === undefined ? {} : { variant: variant as UiNode['variant'] }),
      }
    }
    case 'search': {
      const target = readTarget(raw['target'], ctx, field)
      const placeholder =
        raw['placeholder'] === undefined
          ? undefined
          : readText(raw['placeholder'], ctx, field, ctx.limits.maxLabelChars, 'placeholder')
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(target === undefined ? {} : { target }),
        ...(placeholder === undefined ? {} : { placeholder }),
      }
    }
    case 'filter': {
      const target = readTarget(raw['target'], ctx, field)
      const fieldName = raw['field']
      if (fieldName !== undefined && (!isNonEmptyString(fieldName) || [...fieldName].length > ctx.limits.maxLabelChars)) {
        problem(ctx, ERROR_CODES.UI_PROP, `filter.field 必须是不超过 ${ctx.limits.maxLabelChars} 字符的字符串`, field)
      }
      const options: string[] = []
      if (!Array.isArray(raw['options']) || raw['options'].length === 0) {
        problem(ctx, ERROR_CODES.UI_PROP, 'filter.options 必须是非空字符串数组', field)
      } else {
        if (raw['options'].length > ctx.limits.maxOptions) {
          problem(ctx, ERROR_CODES.UI_PROP, `filter.options 最多 ${ctx.limits.maxOptions} 项`, field)
        }
        for (const option of raw['options']) {
          if (!isNonEmptyString(option)) {
            problem(ctx, ERROR_CODES.UI_PROP, 'filter.options 的每一项必须是非空字符串', field)
            continue
          }
          if (options.includes(option)) {
            problem(ctx, ERROR_CODES.UI_PROP, `filter.options 有重复项：${option}`, field)
            continue
          }
          if (options.length < ctx.limits.maxOptions) options.push(option)
        }
      }
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(target === undefined ? {} : { target }),
        ...(typeof fieldName === 'string' ? { field: fieldName } : {}),
        options,
      }
    }
    case 'form': {
      const fields = readFormFields(raw['fields'], ctx, `${field}.fields`)
      const action = readAction(raw['submit'], ctx, field)
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(title === undefined ? {} : { title }),
        fields,
        ...(action === undefined ? {} : { action }),
      }
    }
    case 'confirmDialog': {
      const text = readText(raw['text'], ctx, field, ctx.limits.maxTextChars, 'text')
      const action = readAction(raw['action'], ctx, field)
      const confirmLabel =
        raw['confirmLabel'] === undefined
          ? undefined
          : readText(raw['confirmLabel'], ctx, field, ctx.limits.maxLabelChars, 'confirmLabel')
      return {
        type: component,
        ...(id === undefined ? {} : { id }),
        ...(title === undefined ? {} : { title }),
        ...(text === undefined ? {} : { text }),
        ...(confirmLabel === undefined ? {} : { confirmLabel }),
        ...(action === undefined ? {} : { action }),
      }
    }
  }
}

/** 分页大小：正整数，不超过硬上限。 */
function readPageSize(raw: unknown, ctx: ParseContext, field: string): number | undefined {
  if (raw === undefined) return undefined
  if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > ctx.limits.maxPageSize) {
    problem(ctx, ERROR_CODES.UI_PROP, `pageSize 必须是 1–${ctx.limits.maxPageSize} 的整数`, field)
    return undefined
  }
  return raw as number
}

/** target：先记形状，整棵树读完后统一解析（目标可以声明在后面）。 */
function readTarget(raw: unknown, ctx: ParseContext, field: string): string | undefined {
  if (typeof raw !== 'string' || !UI_NODE_ID_PATTERN.test(raw)) {
    problem(ctx, ERROR_CODES.UI_PROP, 'target 必须是已声明的节点 id（小写字母开头）', field)
    return undefined
  }
  ctx.targetRefs.push({ target: raw, field })
  return raw
}

/** 整棵树读完后再解析 target：必须存在且是数据组件。 */
function resolveTargets(ctx: ParseContext): void {
  for (const ref of ctx.targetRefs) {
    const type = ctx.ids.get(ref.target)
    if (type === undefined) {
      problem(ctx, ERROR_CODES.UI_BINDING, `target 指向的节点不存在：${ref.target}`, ref.field)
      continue
    }
    if (!TARGETABLE_TYPES.includes(type)) {
      problem(
        ctx,
        ERROR_CODES.UI_BINDING,
        `target 必须指向数据组件（${TARGETABLE_TYPES.join('、')}），${ref.target} 是 ${type}`,
        ref.field,
      )
    }
  }
}

/**
 * 校验并归一化一个模块的 uiView。
 * 有问题的节点整棵丢弃（fail-closed：坏组件不会被悄悄当成别的东西渲染）。
 */
export function readUiView(
  raw: unknown,
  context: UiViewContext,
): { view?: UiView; problems: UiProblem[] } {
  const field = context.field ?? 'uiView'
  const problems: UiProblem[] = []
  if (!isRecord(raw)) {
    return {
      problems: [{ code: ERROR_CODES.UI_SHAPE, message: 'uiView 必须是对象', field }],
    }
  }
  const limits = context.limits ?? UI_HARD_LIMITS
  const bytes = utf8Length(JSON.stringify(raw) ?? '')
  if (bytes > limits.maxViewBytes) {
    problems.push({
      code: ERROR_CODES.UI_LIMIT,
      message: `uiView 有 ${bytes} 字节，超过上限 ${limits.maxViewBytes}`,
      field,
    })
  }
  const ctx: ParseContext = {
    view: context,
    limits,
    problems,
    ids: new Map(),
    targetRefs: [],
    nodes: 0,
    budgetReported: false,
  }
  for (const key of Object.keys(raw).sort()) {
    if (key !== 'title' && key !== 'root') {
      problem(ctx, ERROR_CODES.UI_SHAPE, `uiView 不支持字段 ${key}`, field)
    }
  }
  const title =
    raw['title'] === undefined ? undefined : readText(raw['title'], ctx, field, limits.maxLabelChars, 'title')
  if (raw['root'] === undefined) {
    problem(ctx, ERROR_CODES.UI_SHAPE, 'uiView 必须有 root', field)
  }
  const root = raw['root'] === undefined ? undefined : readNode(raw['root'], ctx, `${field}.root`, 1)
  resolveTargets(ctx)
  if (root === undefined || problems.length > 0) return { problems }
  return {
    view: {
      ...(title === undefined ? {} : { title }),
      root,
      limits,
    },
    problems,
  }
}

/** uiLimits：包只能把硬上限降低。省略的键取硬常量；未知键、超限、非正整数都报错。 */
export function readUiLimits(raw: unknown, field = 'uiLimits'): { limits?: UiLimits; problems: UiProblem[] } {
  if (raw === undefined) return { problems: [] }
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.UI_LIMIT, message: 'uiLimits 必须是对象', field }] }
  }
  const problems: UiProblem[] = []
  for (const key of Object.keys(raw).sort()) {
    if (!(UI_LIMIT_KEYS as readonly string[]).includes(key)) {
      problems.push({ code: ERROR_CODES.UI_LIMIT, message: `uiLimits 不支持字段 ${key}`, field })
    }
  }
  const limits: Record<UiLimitKey, number> = { ...UI_HARD_LIMITS }
  for (const key of UI_LIMIT_KEYS) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    const hard = UI_HARD_LIMITS[key]
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > hard) {
      problems.push({
        code: ERROR_CODES.UI_LIMIT,
        message: `${key} 必须是 1–${hard} 的整数（包只能降低壳的硬上限）`,
        field,
      })
    } else {
      limits[key] = value as number
    }
  }
  return problems.length === 0 ? { limits, problems } : { problems }
}

/* ── 渲染模型 ─────────────────────────────────────────────────── */

/** 绑定可读到的值：壳只放模块 reads 声明过的面板键与本模块状态。 */
export interface UiRenderValues {
  readonly panel?: Readonly<Record<string, unknown>>
  readonly state?: Readonly<Record<string, unknown>>
}

/** 渲染后的一行：表格是多个单元格，列表 / 时间线是一个单元格。 */
export interface UiRenderRow {
  readonly cells: readonly string[]
}

/** 一个数据组件的分页元数据。 */
export interface UiPageInfo {
  readonly pageSize: number
  /** 实际总行数（可能大于模型里带的行数：模型只带前 maxListItems 行）。 */
  readonly total: number
  /** 总页数（按 pageSize 向上取整，最小 1）。 */
  readonly pages: number
  /** 模型最多带了多少行。 */
  readonly capped: boolean
}

/** 渲染后的节点：文本与有上限的行，不含任何可执行内容。 */
export interface UiRenderNode {
  readonly type: UiComponentType
  readonly id?: string
  readonly title?: string
  readonly text?: string
  readonly valueText?: string
  readonly percent?: number
  readonly gridColumns?: number
  readonly tone?: (typeof UI_BADGE_TONES)[number]
  readonly variant?: (typeof UI_BUTTON_VARIANTS)[number]
  readonly action?: string
  readonly placeholder?: string
  readonly target?: string
  readonly field?: string
  readonly options?: readonly string[]
  readonly fields?: readonly UiFormField[]
  readonly columns?: readonly string[]
  readonly rows?: readonly UiRenderRow[]
  readonly page?: UiPageInfo
  readonly confirmLabel?: string
  /** 值不可用等说明：只显示，不影响结构。 */
  readonly note?: string
  readonly children?: readonly UiRenderNode[]
  readonly tabs?: readonly { readonly title: string; readonly children: readonly UiRenderNode[] }[]
  readonly sections?: readonly { readonly title: string; readonly children: readonly UiRenderNode[] }[]
}

/** 一次渲染的结论：树 + 全局说明。 */
export interface UiRenderModel {
  readonly title?: string
  readonly root: UiRenderNode
  readonly notes: readonly string[]
}

/** 值转文本：字符串原样，标量 String，其余稳定 JSON；undefined / null 记空串。 */
export function uiValueText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

interface RenderBudget {
  chars: number
  truncated: boolean
}

/**
 * 文本截断：先按单项上限，再按全局预算。
 * 预算用完时返回空串并记下截断（输出里给一条说明，不静默）。
 */
function takeText(text: string, max: number, budget: RenderBudget): string {
  const points = [...text]
  const remaining = Math.max(0, budget.chars)
  const allowed = Math.min(max, remaining)
  if (allowed <= 0) {
    if (points.length > 0) budget.truncated = true
    return ''
  }
  if (points.length <= allowed) {
    budget.chars -= points.length
    return text
  }
  budget.truncated = true
  budget.chars -= allowed
  return `${points.slice(0, Math.max(0, allowed - 1)).join('')}…`
}

/** 行转文本：单元格逐个截断。 */
function rowOf(cells: readonly unknown[], budget: RenderBudget, limit: number): UiRenderRow {
  return { cells: cells.map((cell) => takeText(uiValueText(cell), limit, budget)) }
}

/** 列表 / 时间线 / 表格的行来源：永远是数组，标量当单行。 */
function itemsOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

/** 表格一行：对象按列名取，数组按位置取，标量放第一列。 */
function tableCells(item: unknown, columns: readonly string[]): unknown[] {
  if (Array.isArray(item)) return columns.map((_, index) => item[index])
  if (isRecord(item)) return columns.map((column) => item[column])
  return columns.map((_, index) => (index === 0 ? item : ''))
}

/** 时间线一行：对象认 at / text（或 title / label），其余按标量或 JSON。 */
function timelineCells(item: unknown): unknown[] {
  if (isRecord(item)) {
    const at = item['at'] ?? item['time'] ?? item['when']
    const text = item['text'] ?? item['title'] ?? item['label'] ?? item['message']
    if (at !== undefined || text !== undefined) return [at ?? '', text ?? '']
  }
  return [uiValueText(item)]
}

interface RenderContext {
  readonly limits: UiLimits
  readonly values: UiRenderValues
  readonly budget: RenderBudget
}

/** 一个数据组件的行与分页信息。 */
function renderRows(
  node: UiNode,
  ctx: RenderContext,
): { rows: UiRenderRow[]; page: UiPageInfo } {
  const source = node.binding?.source
  const name = node.binding?.name ?? ''
  const value = source === undefined ? undefined : source === 'panel' ? ctx.values.panel?.[name] : ctx.values.state?.[name]
  const columns = node.columns ?? []
  let items: unknown[] = itemsOf(value)
  let rows: UiRenderRow[]
  if (node.type === 'table') {
    rows = items.map((item) => rowOf(tableCells(item, columns), ctx.budget, ctx.limits.maxTextChars))
  } else if (node.type === 'timeline') {
    rows = items.map((item) => rowOf(timelineCells(item), ctx.budget, ctx.limits.maxTextChars))
  } else {
    rows = items.map((item) => rowOf([item], ctx.budget, ctx.limits.maxTextChars))
  }
  const total = rows.length
  const cap = Math.min(ctx.limits.maxListItems, rows.length)
  if (rows.length > cap) {
    rows = rows.slice(0, cap)
    ctx.budget.truncated = true
  }
  const pageSize = Math.min(node.pageSize ?? 10, ctx.limits.maxPageSize)
  return {
    rows,
    page: {
      pageSize,
      total,
      pages: Math.max(1, Math.ceil(total / pageSize)),
      capped: total > cap,
    },
  }
}

/** 单个节点。未知类型（防御：静态校验已拒绝）降级成占位说明，不抛错。 */
function renderNode(node: UiNode, ctx: RenderContext): UiRenderNode {
  const base = {
    type: node.type,
    ...(node.id === undefined ? {} : { id: node.id }),
    ...(node.title === undefined ? {} : { title: takeText(node.title, ctx.limits.maxLabelChars, ctx.budget) }),
  }
  switch (node.type) {
    case 'page':
    case 'grid':
    case 'card': {
      const children = (node.children ?? []).map((child) => renderNode(child, ctx))
      return {
        ...base,
        ...(node.gridColumns === undefined ? {} : { gridColumns: node.gridColumns }),
        ...(node.text === undefined
          ? {}
          : { text: takeText(node.text, ctx.limits.maxTextChars, ctx.budget) }),
        children,
      }
    }
    case 'tabs':
      return {
        ...base,
        tabs: (node.tabs ?? []).map((tab) => ({
          title: takeText(tab.label, ctx.limits.maxLabelChars, ctx.budget),
          children: tab.children.map((child) => renderNode(child, ctx)),
        })),
      }
    case 'accordion':
      return {
        ...base,
        sections: (node.sections ?? []).map((section) => ({
          title: takeText(section.title, ctx.limits.maxLabelChars, ctx.budget),
          children: section.children.map((child) => renderNode(child, ctx)),
        })),
      }
    case 'divider':
      return base
    case 'text':
    case 'badge': {
      const source = node.binding?.source
      const name = node.binding?.name ?? ''
      const value =
        source === undefined ? undefined : source === 'panel' ? ctx.values.panel?.[name] : ctx.values.state?.[name]
      return {
        ...base,
        ...(node.text === undefined
          ? {}
          : { text: takeText(node.text, ctx.limits.maxTextChars, ctx.budget) }),
        // 静态正文没有绑定：没有值可取，也就没有「值不可用」这回事。
        ...(node.binding === undefined
          ? {}
          : value === undefined
            ? { note: '值不可用' }
            : { valueText: takeText(uiValueText(value), ctx.limits.maxTextChars, ctx.budget) }),
        ...(node.tone === undefined ? {} : { tone: node.tone }),
      }
    }
    case 'progress': {
      const source = node.binding?.source
      const name = node.binding?.name ?? ''
      const raw =
        source === undefined ? undefined : source === 'panel' ? ctx.values.panel?.[name] : ctx.values.state?.[name]
      const max = node.max ?? 100
      const numeric = typeof raw === 'number' ? raw : Number(raw)
      const ok = raw !== undefined && Number.isFinite(numeric)
      const percent = ok ? Math.max(0, Math.min(100, Math.round((numeric / max) * 100))) : 0
      return {
        ...base,
        percent,
        valueText: ok ? `${numeric}/${max}` : '值不可用',
      }
    }
    case 'table':
    case 'timeline':
    case 'list': {
      const { rows, page } = renderRows(node, ctx)
      return { ...base, ...(node.columns === undefined ? {} : { columns: node.columns }), rows, page }
    }
    case 'button':
      return {
        ...base,
        ...(node.label === undefined ? {} : { text: takeText(node.label, ctx.limits.maxLabelChars, ctx.budget) }),
        ...(node.action === undefined ? {} : { action: node.action }),
        ...(node.variant === undefined ? {} : { variant: node.variant }),
      }
    case 'search':
      return {
        ...base,
        ...(node.target === undefined ? {} : { target: node.target }),
        ...(node.placeholder === undefined
          ? {}
          : { placeholder: takeText(node.placeholder, ctx.limits.maxLabelChars, ctx.budget) }),
      }
    case 'filter':
      return {
        ...base,
        ...(node.target === undefined ? {} : { target: node.target }),
        ...(node.field === undefined ? {} : { field: node.field }),
        options: (node.options ?? []).map((option) =>
          takeText(option, ctx.limits.maxLabelChars, ctx.budget),
        ),
      }
    case 'form':
      return {
        ...base,
        fields: node.fields ?? [],
        ...(node.action === undefined ? {} : { action: node.action }),
      }
    case 'confirmDialog':
      return {
        ...base,
        ...(node.text === undefined
          ? {}
          : { text: takeText(node.text, ctx.limits.maxTextChars, ctx.budget) }),
        ...(node.confirmLabel === undefined
          ? {}
          : { confirmLabel: takeText(node.confirmLabel, ctx.limits.maxLabelChars, ctx.budget) }),
        ...(node.action === undefined ? {} : { action: node.action }),
      }
    default: {
      // 类型是封闭联合：走到这里只可能是运行期被人塞进来的假节点。
      const unknownType = (node as { type?: unknown }).type
      return {
        type: 'text',
        text: `未知组件 ${JSON.stringify(unknownType)}，已降级`,
      }
    }
  }
}

/**
 * 从已校验的视图与已解析的值生成渲染模型。
 *
 * - 每个数据组件最多带 maxListItems 行（分页元数据另有总数与页数）；
 * - 所有文本按 maxTextChars 与全局 maxRenderChars 预算截断；
 * - 只做数据变换：不拼 HTML，不执行任何内容。
 */
export function buildUiRenderModel(
  view: UiView,
  values: UiRenderValues = {},
): UiRenderModel {
  const budget: RenderBudget = { chars: view.limits.maxRenderChars, truncated: false }
  const ctx: RenderContext = { limits: view.limits, values, budget }
  const root = renderNode(view.root, ctx)
  const notes: string[] = []
  if (budget.truncated) {
    notes.push(`渲染内容超过预算（${view.limits.maxRenderChars} 字符），已截断；完整内容请分页查看。`)
  }
  return {
    ...(view.title === undefined ? {} : { title: view.title }),
    root,
    notes,
  }
}

/** 模型里的节点数（客户端渲染前的防御性预算核对）。 */
export function uiRenderNodeCount(model: UiRenderModel): number {
  let count = 0
  const visit = (node: UiRenderNode): void => {
    count += 1
    for (const child of node.children ?? []) visit(child)
    for (const tab of node.tabs ?? []) for (const child of tab.children) visit(child)
    for (const section of node.sections ?? []) for (const child of section.children) visit(child)
  }
  visit(model.root)
  return count
}

/** 模型里所有动作 id（去重，按出现顺序）：运行期白名单只认它们。 */
export function uiRenderActions(model: UiRenderModel): string[] {
  const actions: string[] = []
  const visit = (node: UiRenderNode): void => {
    if (node.action !== undefined && !actions.includes(node.action)) actions.push(node.action)
    for (const child of node.children ?? []) visit(child)
    for (const tab of node.tabs ?? []) for (const child of tab.children) visit(child)
    for (const section of node.sections ?? []) for (const child of section.children) visit(child)
  }
  visit(model.root)
  return actions
}

/** 视图里出现的全部绑定（去重，按出现顺序）：壳按它逐项取已解析的值。 */
export function uiViewBindings(view: UiView): UiBinding[] {
  const bindings: UiBinding[] = []
  const add = (binding: UiBinding | undefined): void => {
    if (binding === undefined) return
    if (!bindings.some((item) => item.source === binding.source && item.name === binding.name)) {
      bindings.push(binding)
    }
  }
  const visit = (node: UiNode): void => {
    add(node.binding)
    for (const child of node.children ?? []) visit(child)
    for (const tab of node.tabs ?? []) for (const child of tab.children) visit(child)
    for (const section of node.sections ?? []) for (const child of section.children) visit(child)
  }
  visit(view.root)
  return bindings
}

/** 视图里声明的全部动作 id（去重，按出现顺序）：运行期只允许这些。 */
export function uiViewActions(view: UiView): string[] {
  const actions: string[] = []
  const visit = (node: UiNode): void => {
    if (node.action !== undefined && !actions.includes(node.action)) actions.push(node.action)
    for (const child of node.children ?? []) visit(child)
    for (const tab of node.tabs ?? []) for (const child of tab.children) visit(child)
    for (const section of node.sections ?? []) for (const child of section.children) visit(child)
  }
  visit(view.root)
  return actions
}
