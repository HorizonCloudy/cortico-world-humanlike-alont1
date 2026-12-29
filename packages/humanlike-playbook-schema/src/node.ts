/**
 * 节点编辑器（#64 / 18b）：条件树、状态机与 UI 布局的节点视图，以及节点改动的保真写回。
 *
 * 三条铁律：
 * - 节点图只是 rules.ts / machine.ts / ui.ts 现有形状的视图：不另立格式、不复制词表；
 * - 改动写回用 yaml 的 Document API：只动被编辑的节点，注释、键序与未知字段原样保留；
 * - 写回后逐个节点路径自检，再整份重新解析比对：未编辑的部分必须一字不差。
 *
 * 本文件不碰文件系统：World 进程与任何纯 TS 调用方共用。节点上的结构动作
 * （加子条件、加状态、加迁移、加 UI 子节点、删除、上移 / 下移）由这里预先算成
 * 一条可直接提交的 NodeEdit；浏览器端只渲染与收集意图，不懂 YAML 形状。
 */
import { isAlias, isMap, isScalar, isSeq } from 'yaml'
import { MAX_FILE_BYTES, TRIGGER_VOCABULARY } from './constants.ts'
import {
  MAX_ALIAS_COUNT,
  declaredModulePaths,
  documentRecord,
  isModuleFile,
  parseFormDocument,
  sameValue,
} from './form.ts'
import type { FormProblem, ParsedDocument } from './form.ts'
import { isRecord } from './guards.ts'
import { MACHINE_STATE_VALUE_PATTERN } from './machine.ts'
import { utf8Length } from './measure.ts'
import { writeEditedYaml } from './yaml-write.ts'
import { RULE_COMPARE_OPS, RULE_ID_PATTERN } from './rules.ts'
import {
  UI_BADGE_TONES,
  UI_BINDING_SOURCES,
  UI_BUTTON_VARIANTS,
  UI_COMPONENT_TYPES,
  UI_CONTAINER_TYPES,
  UI_FORM_FIELD_TYPES,
  componentAllowsBinding,
} from './ui.ts'
import type { PackFile, ValidateOptions, ValidationIssue } from './types.ts'
import { validatePack } from './validate.ts'

/* ── 上限、错误码与问题形状 ─────────────────────────────────────── */

/** 一次最多提交的节点改动数（面板 RPC 的自设上限）。 */
export const NODE_EDIT_LIMIT = 200

/** 一次改动里所有值的字节上限（面板 RPC 的自设上限）。 */
export const NODE_VALUE_BYTES = 256 * 1024

/** 一个文件最多建多少个节点；超出的子树不再展开（防止大文件拖垮面板）。 */
export const NODE_MAX_PER_FILE = 1000

/** 节点最大嵌套深度。 */
export const NODE_MAX_DEPTH = 32

/** 一条路径最多多少段。 */
export const NODE_PATH_MAX = 64

/** 节点层的稳定错误码：调用方按码分支，不按 reason 文案分支。 */
export const NODE_ERROR_CODES = {
  /** YAML 解析或写回失败。 */
  YAML: 'E_NODE_YAML',
  /** 路径不指向可编辑的位置。 */
  PATH: 'E_NODE_PATH',
  /** 操作或操作数不合法（op / from / to / value）。 */
  OP: 'E_NODE_OP',
  /** 值不是可序列化的 JSON，或缺 value。 */
  VALUE: 'E_NODE_VALUE',
  /** 改动数或字节超过上限。 */
  LIMIT: 'E_NODE_LIMIT',
  /** 写回自检失败：读回来与预期不一致，整批放弃。 */
  CHECK: 'E_NODE_CHECK',
} as const
export type NodeErrorCode = (typeof NODE_ERROR_CODES)[keyof typeof NODE_ERROR_CODES]

/** 一处节点级问题：码 + 人话原因 + 定位（field 是路径文本，与表单问题同形）。 */
export interface NodeProblem {
  readonly code: NodeErrorCode
  readonly reason: string
  readonly file?: string
  readonly field?: string
}

/* ── 路径 ───────────────────────────────────────────────────────── */

/** 文档内的一步：映射键或列表下标。 */
export type NodePathSegment = string | number

/** 文档内的一条路径：与 yaml 的 getIn / setIn / deleteIn 同一口径。 */
export type NodePath = readonly NodePathSegment[]

/** 路径的一行文本形式：`machine.transitions[0].to`。 */
export function nodePathText(path: NodePath): string {
  let text = ''
  for (const segment of path) {
    if (typeof segment === 'number') text += `[${segment}]`
    else text += text === '' ? segment : `.${segment}`
  }
  return text
}

/** 节点 id：文件 + 路径的 JSON，天然无歧义（路径里出现点号也不撞）。 */
function nodeIdOf(file: string, path: NodePath): string {
  return `${file}#${JSON.stringify(path)}`
}

function isPathSegment(value: unknown): value is NodePathSegment {
  return (
    (typeof value === 'string' && value !== '' && value.length <= 512) ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  )
}

function isNodePath(value: unknown): value is NodePath {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= NODE_PATH_MAX &&
    value.every(isPathSegment)
  )
}

/* ── 节点模型 ───────────────────────────────────────────────────── */

/** 节点图对应的三类现有结构。 */
export type NodeStructureKind = 'condition' | 'machine' | 'ui'

/** 字段控件类型：与表单同一组，不新造控件。 */
export type NodeFieldType = 'text' | 'textarea' | 'number' | 'boolean' | 'enum' | 'list'

/** 一个可编辑字段：路径相对所属节点。 */
export interface NodeField {
  readonly key: string
  readonly label: string
  /** 相对节点 path 的文档路径；空数组表示改节点本身。 */
  readonly path: NodePath
  readonly type: NodeFieldType
  readonly value?: string | number | boolean | readonly string[]
  readonly enumValues?: readonly string[]
  readonly placeholder?: string
}

/** 节点改动的一种操作。 */
export type NodeEditOp = 'set' | 'remove' | 'insert' | 'move'

/**
 * 一条节点改动（绝对路径）。
 * - set：把 path 处的值换成 value；
 * - remove：删掉 path 处的节点；
 * - insert：在 path（父列表 + 下标）处插入 value；
 * - move：把 path 列表里 from 处的项移到 to。
 */
export interface NodeEdit {
  readonly file: string
  readonly path: NodePath
  readonly op: NodeEditOp
  readonly value?: unknown
  readonly from?: number
  readonly to?: number
}

/** 一个预计算好的结构动作：点一下就能直接提交。 */
export interface NodeAction {
  readonly id: string
  readonly label: string
  readonly edit: NodeEdit
}

/** 节点图里的一个节点。 */
export interface EditorNode {
  readonly id: string
  readonly file: string
  readonly kind: NodeStructureKind
  /** 语义角色：all / any / none / token / state / machine / machine-state / transition / tab / section / UI 组件名… */
  readonly role: string
  readonly label: string
  readonly summary?: string
  readonly path: NodePath
  readonly fields: readonly NodeField[]
  readonly children: readonly EditorNode[]
  readonly actions: readonly NodeAction[]
}

/** 一个文件的节点结构；YAML 读不了时带 problem。 */
export interface NodeFileModel {
  readonly file: string
  readonly structures: readonly EditorNode[]
  readonly problem?: FormProblem
  readonly truncated?: boolean
}

/** 一份草稿的节点模型。 */
export interface NodeModel {
  readonly files: readonly NodeFileModel[]
}

interface NodeBudget {
  count: number
  readonly max: number
  truncated: boolean
}

interface BuildContext {
  readonly file: string
  readonly budget: NodeBudget
}

const newNodeBudget = (): NodeBudget => ({ count: 0, max: NODE_MAX_PER_FILE, truncated: false })

/** 记一个节点；超过上限返回 false，调用方给一个截断节点。 */
function takeNode(budget: NodeBudget): boolean {
  if (budget.count >= budget.max) {
    budget.truncated = true
    return false
  }
  budget.count += 1
  return true
}

function truncatedNode(
  ctx: BuildContext,
  kind: NodeStructureKind,
  label: string,
  path: NodePath,
): EditorNode {
  ctx.budget.truncated = true
  return {
    id: nodeIdOf(ctx.file, path),
    file: ctx.file,
    kind,
    role: 'truncated',
    label,
    summary: `超过每文件 ${NODE_MAX_PER_FILE} 个节点或深度 ${NODE_MAX_DEPTH} 的上限，未展开`,
    path,
    fields: [],
    children: [],
    actions: [],
  }
}

/* ── 字段与动作小工具 ───────────────────────────────────────────── */

/** 原始 YAML 值能进字段控件的形状：标量或字符串列表。 */
function fieldValueOf(raw: unknown): NodeField['value'] | undefined {
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw
  if (Array.isArray(raw) && raw.every((item) => typeof item === 'string')) return raw as string[]
  return undefined
}

/** 一个标量 / 列表字段；控件类型按值推导，闭集由调用方补 enumValues。 */
function scalarField(
  key: string,
  label: string,
  path: NodePath,
  raw: unknown,
  extra: { readonly type?: NodeFieldType; readonly enumValues?: readonly string[]; readonly placeholder?: string } = {},
): NodeField {
  const type =
    extra.type ??
    (Array.isArray(raw) ? 'list' : typeof raw === 'number' ? 'number' : typeof raw === 'boolean' ? 'boolean' : 'text')
  const value = fieldValueOf(raw)
  return {
    key,
    label,
    path,
    type,
    ...(value === undefined ? {} : { value }),
    ...(extra.enumValues === undefined ? {} : { enumValues: extra.enumValues }),
    ...(extra.placeholder === undefined ? {} : { placeholder: extra.placeholder }),
  }
}

/** 删除节点的动作；根结构（路径只有一段）也能删，等于删掉整个键。 */
function removeActions(file: string, path: NodePath, label = '删除节点'): NodeAction[] {
  if (path.length === 0) return []
  return [
    {
      id: `remove:${JSON.stringify(path)}`,
      label,
      edit: { file, path, op: 'remove' },
    },
  ]
}

/** 同一个列表里的上移 / 下移。 */
function moveActions(file: string, path: NodePath, length: number): NodeAction[] {
  const index = path[path.length - 1]
  if (typeof index !== 'number') return []
  const parent = path.slice(0, -1)
  const actions: NodeAction[] = []
  if (index > 0) {
    actions.push({
      id: `up:${JSON.stringify(path)}`,
      label: '上移',
      edit: { file, path: parent, op: 'move', from: index, to: index - 1 },
    })
  }
  if (index + 1 < length) {
    actions.push({
      id: `down:${JSON.stringify(path)}`,
      label: '下移',
      edit: { file, path: parent, op: 'move', from: index, to: index + 1 },
    })
  }
  return actions
}

/** 往列表 / 单值位置追加一项：列表就地插入，单值改成两项列表，缺失就新建列表。 */
function appendEdit(file: string, target: NodePath, current: unknown, value: unknown): NodeEdit {
  if (Array.isArray(current)) {
    return { file, path: [...target, current.length], op: 'insert', value }
  }
  if (current === undefined) return { file, path: target, op: 'set', value: [value] }
  return { file, path: target, op: 'set', value: [current, value] }
}

/** 一个「追加」动作。 */
function appendAction(
  file: string,
  target: NodePath,
  current: unknown,
  label: string,
  value: unknown,
  id: string,
): NodeAction {
  return { id, label, edit: appendEdit(file, target, current, value) }
}

/** 不重复的名字：base1、base2…（用于新增状态 / 迁移 / 表单字段）。 */
function uniqueName(taken: readonly string[], base: string): string {
  const used = new Set(taken)
  for (let index = 1; index < 1000; index += 1) {
    const name = `${base}${index}`
    if (!used.has(name)) return name
  }
  return `${base}999`
}

/* ── 条件树：RuleOperand 的节点视图 ────────────────────────────── */

const CONDITION_GROUP_KEYS = ['all', 'any', 'none'] as const

const GROUP_LABELS: Readonly<Record<(typeof CONDITION_GROUP_KEYS)[number], string>> = {
  all: '全部满足',
  any: '任一满足',
  none: '都不满足',
}

interface InsertOption {
  readonly id: string
  readonly label: string
  readonly value: unknown
}

function conditionInsertOptions(): readonly InsertOption[] {
  return [
    { id: 'token', label: '触发词', value: TRIGGER_VOCABULARY[0] ?? 'always' },
    { id: 'state', label: '状态比较', value: { state: '', op: 'eq', value: '' } },
    { id: 'group', label: '布尔组', value: { all: [] } },
  ]
}

/** 比较值的控件：按现有值的类型选，不把布尔 / 数字硬改成文本。 */
function compareValueField(value: unknown): NodeField {
  const base = { key: 'value', label: '比较值', path: ['value'] as NodePath }
  if (Array.isArray(value)) {
    return {
      ...base,
      type: 'list',
      value: value.filter((item): item is string => typeof item === 'string'),
    }
  }
  if (typeof value === 'boolean') return { ...base, type: 'boolean', value }
  if (typeof value === 'number') return { ...base, type: 'number', value }
  return { ...base, type: 'text', ...(typeof value === 'string' ? { value } : {}) }
}

/** 读一个条件操作数：字符串 / 数组（AND）/ 布尔树 / 状态比较叶子。 */
function readCondition(
  raw: unknown,
  path: NodePath,
  label: string,
  ctx: BuildContext,
  depth: number,
): EditorNode {
  if (depth > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'condition', label, path)
  }
  const id = nodeIdOf(ctx.file, path)

  if (typeof raw === 'string') {
    return {
      id,
      file: ctx.file,
      kind: 'condition',
      role: 'token',
      label: `触发词：${raw === '' ? '（空）' : raw}`,
      path,
      fields: [
        {
          key: 'token',
          label: '触发词',
          path: [],
          type: 'enum',
          value: raw,
          enumValues: TRIGGER_VOCABULARY,
        },
      ],
      children: [],
      actions: [
        ...conditionInsertOptions().map((option) =>
          appendAction(ctx.file, path, raw, `添加${option.label}`, option.value, `${id}:add:${option.id}`),
        ),
        ...removeActions(ctx.file, path, '删除此条件'),
      ],
    }
  }

  if (Array.isArray(raw)) {
    const children = raw.map((item, index) =>
      readCondition(item, [...path, index], `条件 ${index + 1}`, ctx, depth + 1),
    )
    const actions = conditionInsertOptions().map((option) =>
      appendAction(
        ctx.file,
        path,
        raw,
        `添加${option.label}`,
        option.value,
        `${id}:add:${option.id}`,
      ),
    )
    return {
      id,
      file: ctx.file,
      kind: 'condition',
      role: 'all',
      label: `全部满足（列表，${raw.length} 项）`,
      path,
      fields: [],
      children,
      actions: [...actions, ...removeActions(ctx.file, path, '删除整个条件列表')],
    }
  }

  if (isRecord(raw)) {
    const stateKey = typeof raw['state'] === 'string' ? raw['state'] : undefined
    if (Object.hasOwn(raw, 'state')) {
      const op = typeof raw['op'] === 'string' ? raw['op'] : undefined
      return {
        id,
        file: ctx.file,
        kind: 'condition',
        role: 'state',
        label: `状态比较：${stateKey ?? '（未选状态）'} ${op ?? 'eq'} ${
          Array.isArray(raw['value']) ? raw['value'].join('、') : String(raw['value'] ?? '')
        }`,
        path,
        fields: [
          scalarField('state', '状态名', ['state'], raw['state']),
          scalarField('op', '比较符', ['op'], raw['op'], { enumValues: RULE_COMPARE_OPS }),
          compareValueField(raw['value']),
        ],
        children: [],
        actions: [
          ...conditionInsertOptions().map((option) =>
            appendAction(ctx.file, path, raw, `添加${option.label}`, option.value, `${id}:add:${option.id}`),
          ),
          ...removeActions(ctx.file, path),
        ],
      }
    }

    // all / any / none 可以同时写（求值器按 AND 全算）：每一组都要露出来，不能只认第一个。
    const keys = CONDITION_GROUP_KEYS.filter((item) => Object.hasOwn(raw, item))
    if (keys.length > 0) {
      const groupNode = (
        nodeId: string,
        key: (typeof CONDITION_GROUP_KEYS)[number],
        nodePath: NodePath,
      ): EditorNode => {
        const operand = raw[key]
        const operandPath = [...path, key]
        const children: EditorNode[] = []
        if (Array.isArray(operand)) {
          operand.forEach((item, index) =>
            children.push(
              readCondition(item, [...operandPath, index], `${GROUP_LABELS[key]} ${index + 1}`, ctx, depth + 1),
            ),
          )
        } else if (operand !== undefined) {
          children.push(readCondition(operand, operandPath, GROUP_LABELS[key], ctx, depth + 1))
        }
        const actions = conditionInsertOptions().map((option) =>
          appendAction(
            ctx.file,
            operandPath,
            operand,
            `添加${option.label}`,
            option.value,
            `${nodeId}:add:${option.id}`,
          ),
        )
        return {
          id: nodeId,
          file: ctx.file,
          kind: 'condition',
          role: key,
          label: `${GROUP_LABELS[key]}（${key}）`,
          path: nodePath,
          fields: [],
          children,
          actions: [...actions, ...removeActions(ctx.file, nodePath)],
        }
      }
      const only = keys[0]!
      if (keys.length === 1) return groupNode(id, only, path)
      return {
        id,
        file: ctx.file,
        kind: 'condition',
        role: 'all',
        label: `同时满足：${keys.map((key) => GROUP_LABELS[key]).join(' + ')}`,
        path,
        fields: [],
        children: keys.map((key) => groupNode(`${id}:${key}`, key, [...path, key])),
        actions: removeActions(ctx.file, path),
      }
    }
  }

  return {
    id,
    file: ctx.file,
    kind: 'condition',
    role: 'unknown',
    label,
    summary: '无法识别的条件形状（校验器会报错）',
    path,
    fields: [],
    children: [],
    actions: removeActions(ctx.file, path),
  }
}

/* ── 状态机：MachineDeclaration 的节点视图 ─────────────────────── */

/** 读一个状态机声明：根节点带 id / initial / label，子节点是状态与迁移。 */
function readMachine(raw: unknown, path: NodePath, ctx: BuildContext, depth: number): EditorNode {
  if (depth > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'machine', '状态机', path)
  }
  const id = nodeIdOf(ctx.file, path)
  if (!isRecord(raw)) {
    return {
      id,
      file: ctx.file,
      kind: 'machine',
      role: 'machine',
      label: '状态机',
      summary: 'machine 必须是对象',
      path,
      fields: [],
      children: [],
      actions: [],
    }
  }

  const states = Array.isArray(raw['states'])
    ? raw['states'].filter((item): item is string => typeof item === 'string')
    : []
  const transitions = Array.isArray(raw['transitions']) ? raw['transitions'] : []
  const fields: NodeField[] = [
    scalarField('id', '机器 id', ['id'], raw['id']),
    scalarField('initial', '初始状态', ['initial'], raw['initial'], { enumValues: states }),
    scalarField('label', '标题', ['label'], raw['label']),
    scalarField('description', '说明', ['description'], raw['description'], { type: 'textarea' }),
  ]

  const children: EditorNode[] = []
  states.forEach((name, index) => {
    children.push({
      id: nodeIdOf(ctx.file, [...path, 'states', index]),
      file: ctx.file,
      kind: 'machine',
      role: 'machine-state',
      label: `状态：${name}`,
      summary: index === 0 ? '（首个状态）' : undefined,
      path: [...path, 'states', index],
      fields: [],
      children: [],
      actions: [
        ...moveActions(ctx.file, [...path, 'states', index], states.length),
        ...removeActions(ctx.file, [...path, 'states', index], '删除此状态'),
      ],
    })
  })

  transitions.forEach((transition, index) => {
    const item = isRecord(transition) ? transition : {}
    const transitionPath = [...path, 'transitions', index]
    const when = item['when']
    const actionCount = Array.isArray(item['actions']) ? item['actions'].length : 0
    children.push({
      id: nodeIdOf(ctx.file, transitionPath),
      file: ctx.file,
      kind: 'machine',
      role: 'machine-transition',
      label: `迁移：${typeof item['from'] === 'string' ? item['from'] : '?'} → ${
        typeof item['to'] === 'string' ? item['to'] : '?'
      }`,
      summary: `${typeof item['id'] === 'string' ? item['id'] : `#${index + 1}`} · 动作 ${actionCount} 条`,
      path: transitionPath,
      fields: [
        scalarField('id', '迁移 id', ['id'], item['id']),
        scalarField('from', '从', ['from'], item['from'], { enumValues: states }),
        scalarField('to', '到', ['to'], item['to'], { enumValues: states }),
      ],
      children:
        when === undefined ? [] : [readCondition(when, [...transitionPath, 'when'], '迁移条件', ctx, depth + 1)],
      actions: [
        ...(when === undefined
          ? [
              {
                id: `when:${JSON.stringify(transitionPath)}`,
                label: '添加条件',
                edit: {
                  file: ctx.file,
                  path: [...transitionPath, 'when'],
                  op: 'set' as const,
                  value: [TRIGGER_VOCABULARY[0] ?? 'always'],
                },
              },
            ]
          : []),
        ...moveActions(ctx.file, transitionPath, transitions.length),
        ...removeActions(ctx.file, transitionPath, '删除此迁移'),
      ],
    })
  })

  const stateName = uniqueName(states, 'state')
  const transitionIds = transitions
    .map((item) => (isRecord(item) && typeof item['id'] === 'string' ? item['id'] : ''))
    .filter((item) => item !== '')
  const initial =
    typeof raw['initial'] === 'string' && raw['initial'] !== ''
      ? raw['initial']
      : (states[0] ?? '')
  const actions: NodeAction[] = [
    Array.isArray(raw['states'])
      ? {
          id: `${id}:add-state`,
          label: '添加状态',
          edit: { file: ctx.file, path: [...path, 'states', states.length], op: 'insert', value: stateName },
        }
      : {
          id: `${id}:add-state`,
          label: '添加状态',
          edit: { file: ctx.file, path: [...path, 'states'], op: 'set', value: [stateName] },
        },
    Array.isArray(raw['transitions'])
      ? {
          id: `${id}:add-transition`,
          label: '添加迁移',
          edit: {
            file: ctx.file,
            path: [...path, 'transitions', transitions.length],
            op: 'insert',
            value: { id: uniqueName(transitionIds, 't'), from: initial, to: initial },
          },
        }
      : {
          id: `${id}:add-transition`,
          label: '添加迁移',
          edit: {
            file: ctx.file,
            path: [...path, 'transitions'],
            op: 'set',
            value: [{ id: uniqueName(transitionIds, 't'), from: initial, to: initial }],
          },
        },
  ]

  return {
    id,
    file: ctx.file,
    kind: 'machine',
    role: 'machine',
    label: `状态机${typeof raw['id'] === 'string' ? `：${raw['id']}` : ''}`,
    summary: `${states.length} 个状态 · ${transitions.length} 条迁移`,
    path,
    fields,
    children,
    actions: [...actions, ...removeActions(ctx.file, path, '删除整个状态机')],
  }
}

/* ── UI 布局：UiNode 的节点视图 ─────────────────────────────────── */

const UI_CONTAINERS = new Set<string>(UI_CONTAINER_TYPES)
const STRUCTURED_UI_KEYS = new Set(['binding', 'children', 'tabs', 'sections', 'fields'])

/** 一个新子节点的默认值：能过形状校验的最小骨架，内容留给字段编辑。 */
function defaultUiChild(type: string): Record<string, unknown> {
  if (type === 'text') return { type, text: '' }
  if (type === 'button') return { type, label: '', action: '' }
  if (type === 'form') return { type, title: '', fields: [] }
  if (type === 'filter') return { type, target: '', field: '', options: [] }
  if (type === 'search') return { type, target: '' }
  if (type === 'confirmDialog') return { type, title: '', text: '', action: '' }
  return { type }
}

/** 一个 UI 节点的通用字段：标量属性逐个列出，binding 拆成来源与名字。 */
function uiFieldsOf(raw: Record<string, unknown>): NodeField[] {
  const fields: NodeField[] = []
  for (const [key, value] of Object.entries(raw)) {
    if (STRUCTURED_UI_KEYS.has(key)) continue
    if (isRecord(value)) continue
    const enumValues =
      key === 'type'
        ? UI_COMPONENT_TYPES
        : key === 'variant'
          ? UI_BUTTON_VARIANTS
          : key === 'tone'
            ? UI_BADGE_TONES
            : undefined
    const field = scalarField(key, key, [key], value, enumValues === undefined ? {} : { enumValues })
    fields.push(enumValues === undefined ? field : { ...field, type: 'enum' })
  }
  const binding = raw['binding']
  if (isRecord(binding)) {
    fields.push(
      scalarField('binding.source', '绑定来源', ['binding', 'source'], binding['source'], {
        type: 'enum',
        enumValues: UI_BINDING_SOURCES,
      }),
      scalarField('binding.name', '绑定名', ['binding', 'name'], binding['name']),
    )
  }
  return fields
}

/** 递归读一个 UI 节点：children / tabs / sections / fields 各成一类子节点。 */
function readUi(raw: unknown, path: NodePath, label: string, ctx: BuildContext, depth: number): EditorNode {
  if (depth > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'ui', label, path)
  }
  const id = nodeIdOf(ctx.file, path)
  if (!isRecord(raw)) {
    return {
      id,
      file: ctx.file,
      kind: 'ui',
      role: 'unknown',
      label,
      summary: 'UI 节点必须是映射',
      path,
      fields: [],
      children: [],
      actions: removeActions(ctx.file, path),
    }
  }

  const type = typeof raw['type'] === 'string' ? raw['type'] : ''
  const title = typeof raw['title'] === 'string' ? raw['title'] : ''
  const children: EditorNode[] = []

  if (Array.isArray(raw['children'])) {
    const list = raw['children']
    list.forEach((item, index) => {
      const childPath = [...path, 'children', index]
      const node = readUi(item, childPath, `子节点 ${index + 1}`, ctx, depth + 1)
      // 子节点在同一列表里可上移 / 下移；其它结构动作由各自 reader 补。
      children.push({ ...node, actions: [...moveActions(ctx.file, childPath, list.length), ...node.actions] })
    })
  }
  if (Array.isArray(raw['tabs'])) {
    raw['tabs'].forEach((item, index) => {
      children.push(readUiTab(item, [...path, 'tabs', index], index, raw['tabs'] as unknown[], ctx, depth))
    })
  }
  if (Array.isArray(raw['sections'])) {
    raw['sections'].forEach((item, index) => {
      children.push(readUiSection(item, [...path, 'sections', index], index, raw['sections'] as unknown[], ctx, depth))
    })
  }
  if (Array.isArray(raw['fields'])) {
    raw['fields'].forEach((item, index) => {
      children.push(readUiFormField(item, [...path, 'fields', index], index, raw['fields'] as unknown[], ctx, depth))
    })
  }

  const actions: NodeAction[] = []
  if (type === 'tabs') {
    actions.push(
      appendAction(ctx.file, [...path, 'tabs'], raw['tabs'], '添加标签页', { label: '新标签', children: [] }, `${id}:add-tab`),
    )
  } else if (type === 'accordion') {
    actions.push(
      appendAction(ctx.file, [...path, 'sections'], raw['sections'], '添加分段', { title: '新分段', children: [] }, `${id}:add-section`),
    )
  } else if (UI_CONTAINERS.has(type)) {
    actions.push(
      appendAction(ctx.file, [...path, 'children'], raw['children'], '添加子节点', defaultUiChild('text'), `${id}:add-child`),
    )
  }
  if (type === 'form') {
    const names = Array.isArray(raw['fields'])
      ? raw['fields']
          .map((item) => (isRecord(item) && typeof item['name'] === 'string' ? item['name'] : ''))
          .filter((item) => item !== '')
      : []
    actions.push(
      appendAction(
        ctx.file,
        [...path, 'fields'],
        raw['fields'],
        '添加表单字段',
        { name: uniqueName(names, 'field'), label: '字段', type: 'string', required: false },
        `${id}:add-field`,
      ),
    )
  }
  if (type === 'filter') {
    actions.push(
      appendAction(ctx.file, [...path, 'options'], raw['options'], '添加选项', '新选项', `${id}:add-option`),
    )
  }
  if (type === 'table') {
    actions.push(
      appendAction(ctx.file, [...path, 'columns'], raw['columns'], '添加列', '新列', `${id}:add-column`),
    )
  }
  // 只有封闭表允许 binding 的组件才给这个动作；静态 text 与 binding 二选一，也不给。
  if (
    raw['binding'] === undefined &&
    componentAllowsBinding(type) &&
    !(type === 'text' && raw['text'] !== undefined)
  ) {
    actions.push({
      id: `${id}:add-binding`,
      label: '添加绑定',
      edit: { file: ctx.file, path: [...path, 'binding'], op: 'set', value: { source: 'panel', name: '' } },
    })
  }
  actions.push(...removeActions(ctx.file, path, depth === 0 ? '删除整个视图' : '删除节点'))

  return {
    id,
    file: ctx.file,
    kind: 'ui',
    role: type === '' ? 'unknown' : type,
    label: title === '' ? label : `${label}：${title}`,
    ...(type === '' ? { summary: '缺少 type' } : {}),
    path,
    fields: uiFieldsOf(raw),
    children,
    actions,
  }
}

/** 标签页：label 字段 + children 子树。 */
function readUiTab(
  raw: unknown,
  path: NodePath,
  index: number,
  siblings: readonly unknown[],
  ctx: BuildContext,
  depth: number,
): EditorNode {
  if (depth + 1 > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'ui', `标签页 ${index + 1}`, path)
  }
  const record = isRecord(raw) ? raw : {}
  const children: EditorNode[] = []
  if (Array.isArray(record['children'])) {
    record['children'].forEach((item, childIndex) => {
      children.push(
        readUi(item, [...path, 'children', childIndex], `标签页 ${index + 1} / 子节点 ${childIndex + 1}`, ctx, depth + 1),
      )
    })
  }
  return {
    id: nodeIdOf(ctx.file, path),
    file: ctx.file,
    kind: 'ui',
    role: 'tab',
    label: `标签页：${typeof record['label'] === 'string' ? record['label'] : index + 1}`,
    path,
    fields: [scalarField('label', '标签', ['label'], record['label'])],
    children,
    actions: [
      appendAction(ctx.file, [...path, 'children'], record['children'], '添加子节点', defaultUiChild('text'), `${nodeIdOf(ctx.file, path)}:add-child`),
      ...moveActions(ctx.file, path, siblings.length),
      ...removeActions(ctx.file, path, '删除此标签页'),
    ],
  }
}

/** 手风琴分段：title 字段 + children 子树。 */
function readUiSection(
  raw: unknown,
  path: NodePath,
  index: number,
  siblings: readonly unknown[],
  ctx: BuildContext,
  depth: number,
): EditorNode {
  if (depth + 1 > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'ui', `分段 ${index + 1}`, path)
  }
  const record = isRecord(raw) ? raw : {}
  const children: EditorNode[] = []
  if (Array.isArray(record['children'])) {
    record['children'].forEach((item, childIndex) => {
      children.push(
        readUi(item, [...path, 'children', childIndex], `分段 ${index + 1} / 子节点 ${childIndex + 1}`, ctx, depth + 1),
      )
    })
  }
  return {
    id: nodeIdOf(ctx.file, path),
    file: ctx.file,
    kind: 'ui',
    role: 'section',
    label: `分段：${typeof record['title'] === 'string' ? record['title'] : index + 1}`,
    path,
    fields: [scalarField('title', '标题', ['title'], record['title'])],
    children,
    actions: [
      appendAction(ctx.file, [...path, 'children'], record['children'], '添加子节点', defaultUiChild('text'), `${nodeIdOf(ctx.file, path)}:add-child`),
      ...moveActions(ctx.file, path, siblings.length),
      ...removeActions(ctx.file, path, '删除此分段'),
    ],
  }
}

/** 表单字段：name / label / type / required / options。 */
function readUiFormField(
  raw: unknown,
  path: NodePath,
  index: number,
  siblings: readonly unknown[],
  ctx: BuildContext,
  depth: number,
): EditorNode {
  if (depth + 1 > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'ui', `表单字段 ${index + 1}`, path)
  }
  const record = isRecord(raw) ? raw : {}
  const name = typeof record['name'] === 'string' ? record['name'] : `#${index + 1}`
  return {
    id: nodeIdOf(ctx.file, path),
    file: ctx.file,
    kind: 'ui',
    role: 'form-field',
    label: `表单字段：${name}`,
    path,
    fields: [
      scalarField('name', '名字', ['name'], record['name']),
      scalarField('label', '标签', ['label'], record['label']),
      scalarField('type', '类型', ['type'], record['type'], { type: 'enum', enumValues: UI_FORM_FIELD_TYPES }),
      scalarField('required', '必填', ['required'], record['required']),
      scalarField('options', '选项', ['options'], record['options'], { type: 'list' }),
    ],
    children: [],
    actions: [...moveActions(ctx.file, path, siblings.length), ...removeActions(ctx.file, path, '删除此字段')],
  }
}

/** UI 视图：title 字段 + root 子树（UiView 的现有形状）。 */
function readUiView(raw: unknown, path: NodePath, ctx: BuildContext, depth: number): EditorNode {
  if (depth > NODE_MAX_DEPTH || !takeNode(ctx.budget)) {
    return truncatedNode(ctx, 'ui', 'UI 视图', path)
  }
  const id = nodeIdOf(ctx.file, path)
  if (!isRecord(raw)) {
    return {
      id,
      file: ctx.file,
      kind: 'ui',
      role: 'view',
      label: 'UI 视图',
      summary: 'uiView 必须是映射',
      path,
      fields: [],
      children: [],
      actions: removeActions(ctx.file, path, '删除整个视图'),
    }
  }
  const children: EditorNode[] =
    raw['root'] === undefined ? [] : [readUi(raw['root'], [...path, 'root'], '根节点', ctx, depth + 1)]
  return {
    id,
    file: ctx.file,
    kind: 'ui',
    role: 'view',
    label: `UI 视图${typeof raw['title'] === 'string' ? `：${raw['title']}` : ''}`,
    path,
    fields: [scalarField('title', '标题', ['title'], raw['title'])],
    children,
    actions: removeActions(ctx.file, path, '删除整个视图'),
  }
}

/* ── 模型入口 ──────────────────────────────────────────────────── */

/**
 * 一份草稿的节点模型：只读模块清单（module.yaml / module.yml，或根清单 modules
 * 声明的路径）里的 when / unless / rules 条件、machine 与 uiView；别的文件不产生节点。
 */
export function buildNodeModel(files: readonly PackFile[]): NodeModel {
  const out: NodeFileModel[] = []
  const declared = declaredModulePaths(files)
  for (const file of files) {
    if (!isModuleFile(file.path, declared)) continue
    const parsed = parseFormDocument(file.path, file.text)
    if (!parsed.ok) {
      out.push({ file: file.path, structures: [], problem: parsed.problem })
      continue
    }
    const read = documentRecord(parsed.doc, file.path)
    if (!read.ok) {
      out.push({ file: file.path, structures: [], problem: read.problem })
      continue
    }
    const record = read.record
    const ctx: BuildContext = { file: file.path, budget: newNodeBudget() }
    const moduleName = typeof record['id'] === 'string' ? record['id'] : file.path
    const structures: EditorNode[] = []

    for (const key of Object.keys(record)) {
      const value = record[key]
      if (key === 'when') {
        structures.push(readCondition(value, ['when'], `模块 ${moduleName} 的触发条件`, ctx, 0))
      } else if (key === 'unless') {
        if (Array.isArray(value)) {
          value.forEach((item, index) => {
            structures.push(
              readCondition(item, ['unless', index], `模块 ${moduleName} 的排除条件 ${index + 1}`, ctx, 0),
            )
          })
        } else {
          structures.push(readCondition(value, ['unless'], `模块 ${moduleName} 的排除条件`, ctx, 0))
        }
      } else if (key === 'machine') {
        structures.push(readMachine(value, ['machine'], ctx, 0))
      } else if (key === 'uiView') {
        structures.push(readUiView(value, ['uiView'], ctx, 0))
      } else if (key === 'rules' && Array.isArray(value)) {
        value.forEach((rule, index) => {
          if (!isRecord(rule)) return
          const ruleId = typeof rule['id'] === 'string' ? rule['id'] : `#${index + 1}`
          if (Object.hasOwn(rule, 'when')) {
            structures.push(
              readCondition(rule['when'], ['rules', index, 'when'], `规则 ${ruleId} 的条件`, ctx, 0),
            )
          }
          if (Array.isArray(rule['unless'])) {
            rule['unless'].forEach((item, unlessIndex) => {
              structures.push(
                readCondition(
                  item,
                  ['rules', index, 'unless', unlessIndex],
                  `规则 ${ruleId} 的排除条件 ${unlessIndex + 1}`,
                  ctx,
                  0,
                ),
              )
            })
          }
        })
      }
    }

    out.push({
      file: file.path,
      structures,
      ...(ctx.budget.truncated ? { truncated: true } : {}),
    })
  }
  return { files: out }
}

/* ── 节点改动：Document 写回 + 自检 ───────────────────────────── */

export type NodeApplyResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly problems: readonly NodeProblem[] }

const isFiniteIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

/** 一条改动的形状检查：路径、操作与操作数。 */
function editProblem(edit: NodeEdit): NodeProblem | undefined {
  const file = typeof edit.file === 'string' ? edit.file : ''
  if (file.trim() === '') {
    return { code: NODE_ERROR_CODES.PATH, reason: 'file 必须是非空字符串' }
  }
  if (!isNodePath(edit.path)) {
    return {
      code: NODE_ERROR_CODES.PATH,
      reason: `path 必须是 1–${NODE_PATH_MAX} 段、每段是非空字符串或非负整数`,
      file,
    }
  }
  const where = nodePathText(edit.path)
  if (edit.op === 'set' || edit.op === 'insert') {
    if (edit.value === undefined) {
      return { code: NODE_ERROR_CODES.VALUE, reason: `${edit.op} 必须给出 value`, file, field: where }
    }
    try {
      if (JSON.stringify(edit.value) === undefined) {
        return { code: NODE_ERROR_CODES.VALUE, reason: 'value 必须是可序列化的 JSON 值', file, field: where }
      }
    } catch {
      return { code: NODE_ERROR_CODES.VALUE, reason: 'value 不能含循环引用', file, field: where }
    }
  }
  if (edit.op === 'move') {
    if (!isFiniteIndex(edit.from) || !isFiniteIndex(edit.to)) {
      return { code: NODE_ERROR_CODES.OP, reason: 'move 需要非负整数 from 与 to', file, field: where }
    }
  }
  if (edit.op !== 'set' && edit.op !== 'remove' && edit.op !== 'insert' && edit.op !== 'move') {
    return { code: NODE_ERROR_CODES.OP, reason: `未知操作：${String(edit.op)}`, file, field: where }
  }
  return undefined
}

/** 文档节点的值：标量取值，集合转 JS（别名有上限）。 */
function documentValueAt(doc: ParsedDocument, path: NodePath): unknown {
  const node = doc.getIn(path, true)
  if (node === undefined) return undefined
  if (isScalar(node)) return node.value
  if (isAlias(node) || isMap(node) || isSeq(node)) {
    return (node as { toJS(doc: ParsedDocument, options: { maxAliasCount: number }): unknown }).toJS(doc, {
      maxAliasCount: MAX_ALIAS_COUNT,
    })
  }
  return node
}

/** 把一条改动写进 YAML Document；返回一句原因或 undefined。 */
function editDocument(doc: ParsedDocument, edit: NodeEdit): string | undefined {
  try {
    if (edit.op === 'set') {
      doc.setIn(edit.path, edit.value)
      return undefined
    }
    if (edit.op === 'remove') {
      return doc.deleteIn(edit.path) ? undefined : `路径不存在：${nodePathText(edit.path)}`
    }
    if (edit.op === 'insert') {
      const index = edit.path[edit.path.length - 1]
      const parent = edit.path.slice(0, -1)
      if (!isFiniteIndex(index)) return '插入路径的最后一段必须是非负整数下标'
      const seq = doc.getIn(parent, true)
      if (!isSeq(seq)) return `插入的父节点不是列表：${nodePathText(parent)}`
      if (index > seq.items.length) return `下标 ${index} 越界（0–${seq.items.length}）`
      seq.items.splice(index, 0, doc.createNode(edit.value))
      return undefined
    }
    const seq = doc.getIn(edit.path, true)
    if (!isSeq(seq)) return `移动的父节点不是列表：${nodePathText(edit.path)}`
    const from = edit.from ?? -1
    const to = edit.to ?? -1
    if (from < 0 || from >= seq.items.length) return `from ${from} 越界（0–${seq.items.length - 1}）`
    if (to < 0 || to >= seq.items.length) return `to ${to} 越界（0–${seq.items.length - 1}）`
    const [item] = seq.items.splice(from, 1)
    seq.items.splice(to, 0, item)
    return undefined
  } catch (error) {
    const text = error instanceof Error ? (error.message.split('\n')[0] ?? error.message) : String(error)
    return `YAML 节点操作失败：${text}`
  }
}

/** 深拷贝普通 JSON 值。 */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = cloneValue(item)
    return out
  }
  return value
}

type ParentRef =
  | { readonly ok: true; readonly parent: Record<string, unknown> | unknown[]; readonly key: NodePathSegment }
  | { readonly ok: false; readonly reason: string }

/**
 * 期望值的父容器。与 yaml 的 setIn 同一建键口径：缺的映射键按下一段类型建
 * 映射或列表；但列表下标必须在界内（yaml 对越界 set 会补 null，这里不允许）。
 */
function parentRef(root: Record<string, unknown>, path: NodePath): ParentRef {
  if (path.length === 0) return { ok: false, reason: '路径不能为空' }
  let current: unknown = root
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index]
    const next = path[index + 1]
    if (segment === undefined) return { ok: false, reason: '路径不能含空段' }
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return { ok: false, reason: `${segment} 的父不是列表` }
      if (segment < 0 || segment >= current.length) return { ok: false, reason: `下标 ${segment} 越界` }
      current = current[segment]
      continue
    }
    if (!isRecord(current)) return { ok: false, reason: `${segment} 的父不是映射` }
    if (!Object.hasOwn(current, segment)) {
      current[segment] = typeof next === 'number' ? [] : {}
    }
    current = current[segment]
  }
  const key = path[path.length - 1]
  if (key === undefined) return { ok: false, reason: '路径不能为空' }
  if (typeof key === 'number') {
    if (!Array.isArray(current)) return { ok: false, reason: `${key} 的父不是列表` }
    return { ok: true, parent: current, key }
  }
  if (!isRecord(current)) return { ok: false, reason: `${key} 的父不是映射` }
  return { ok: true, parent: current, key }
}

/** 在期望值上执行一条改动；返回一句原因或 undefined。 */
function editValue(root: Record<string, unknown>, edit: NodeEdit): string | undefined {
  // move 的 path 指向列表本身，先按整条路径取值。
  if (edit.op === 'move') {
    const target = valueAtPath(root, edit.path)
    if (!target.found || !Array.isArray(target.value)) return '移动的父节点不是列表'
    const list = target.value
    const from = edit.from ?? -1
    const to = edit.to ?? -1
    if (from < 0 || from >= list.length) return `from ${from} 越界`
    if (to < 0 || to >= list.length) return `to ${to} 越界`
    const [item] = list.splice(from, 1)
    list.splice(to, 0, item)
    return undefined
  }

  const ref = parentRef(root, edit.path)
  if (!ref.ok) return ref.reason
  const { parent, key } = ref

  if (edit.op === 'set') {
    if (Array.isArray(parent)) {
      if (!isFiniteIndex(key) || key >= parent.length) {
        return `下标 ${String(key)} 越界（0–${parent.length - 1}）`
      }
      parent[key] = cloneValue(edit.value)
      return undefined
    }
    parent[key as string] = cloneValue(edit.value)
    return undefined
  }

  if (edit.op === 'remove') {
    if (Array.isArray(parent)) {
      if (!isFiniteIndex(key) || key >= parent.length) return `下标 ${String(key)} 越界`
      parent.splice(key, 1)
      return undefined
    }
    if (!Object.hasOwn(parent, key as string)) return `键不存在：${String(key)}`
    delete parent[key as string]
    return undefined
  }

  if (edit.op === 'insert') {
  if (!Array.isArray(parent)) return '插入的父节点不是列表'
  if (!isFiniteIndex(key) || key > parent.length) return `下标 ${String(key)} 越界（0–${parent.length}）`
  parent.splice(key, 0, cloneValue(edit.value))
  return undefined
}

/** 按路径取值（只读；不建键）。 */
function valueAtPath(root: unknown, path: NodePath): { readonly found: boolean; readonly value: unknown } {
  let current: unknown = root
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) {
        return { found: false, value: undefined }
      }
      current = current[segment]
      continue
    }
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return { found: false, value: undefined }
    }
    current = current[segment]
  }
  return { found: true, value: current }
}

  if (!Array.isArray(parent)) return '移动的父节点不是列表'
  const from = edit.from ?? -1
  const to = edit.to ?? -1
  if (from < 0 || from >= parent.length) return `from ${from} 越界`
  if (to < 0 || to >= parent.length) return `to ${to} 越界`
  const [item] = parent.splice(from, 1)
  parent.splice(to, 0, item)
  return undefined
}

/** 两棵树的第一处差异路径；完全一致返回 undefined。 */
function firstDiff(expected: unknown, actual: unknown, path: NodePath): NodePath | undefined {
  if (sameValue(expected, actual)) return undefined
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const common = Math.min(expected.length, actual.length)
    for (let index = 0; index < common; index += 1) {
      const nested = firstDiff(expected[index], actual[index], [...path, index])
      if (nested !== undefined) return nested
    }
    return [...path, common]
  }
  if (
    expected !== null &&
    actual !== null &&
    typeof expected === 'object' &&
    typeof actual === 'object' &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    const left = expected as Record<string, unknown>
    const right = actual as Record<string, unknown>
    for (const key of Object.keys(left)) {
      if (!Object.hasOwn(right, key)) return [...path, key]
      const nested = firstDiff(left[key], right[key], [...path, key])
      if (nested !== undefined) return nested
    }
    for (const key of Object.keys(right)) {
      if (!Object.hasOwn(left, key)) return [...path, key]
    }
    return [...path]
  }
  return path
}

/** 共享表单问题转节点问题：码保留，原因前缀标明来源。 */
function fromFormProblem(problem: FormProblem): NodeProblem {
  return {
    code: NODE_ERROR_CODES.YAML,
    reason: `YAML 读取失败：${problem.reason}`,
    ...(problem.file === undefined ? {} : { file: problem.file }),
    ...(problem.field === undefined ? {} : { field: problem.field }),
  }
}

/**
 * 把一组节点改动写回文件集合：
 * - 每个文件只解析一次；未改的文件原样返回；
 * - 每条改动先写进期望值，再写进 Document，写完立刻按节点路径核对；
 * - 最后整份重新解析与期望值比对：注释 / 键序 / 未知字段的语义保真由它兜底；
 * - 任何一条失败都整批拒绝（不做半套）。
 */
export function applyNodeEdits(files: readonly PackFile[], edits: readonly NodeEdit[]): NodeApplyResult {
  if (edits.length > NODE_EDIT_LIMIT) {
    return {
      ok: false,
      problems: [
        {
          code: NODE_ERROR_CODES.LIMIT,
          reason: `一次最多提交 ${NODE_EDIT_LIMIT} 个节点改动`,
        },
      ],
    }
  }

  const byFile = new Map<string, NodeEdit[]>()
  for (const edit of edits) {
    const problem = editProblem(edit)
    if (problem !== undefined) return { ok: false, problems: [problem] }
    const list = byFile.get(edit.file)
    if (list === undefined) byFile.set(edit.file, [edit])
    else list.push(edit)
  }

  const output = [...files]
  const declared = declaredModulePaths(files)
  const problems: NodeProblem[] = []

  for (const [file, fileEdits] of byFile) {
    const index = output.findIndex((item) => item.path === file)
    if (index === -1) {
      problems.push({ code: NODE_ERROR_CODES.PATH, reason: `草稿里没有这个文件：${file}`, file })
      continue
    }
    if (!isModuleFile(file, declared)) {
      problems.push({
        code: NODE_ERROR_CODES.PATH,
        reason: `节点编辑器只编辑模块清单（modules/**/module.yaml 或根清单 modules 声明的路径）：${file}`,
        file,
      })
      continue
    }
    const source = output[index]
    if (source === undefined) continue
    const parsed = parseFormDocument(file, source.text)
    if (!parsed.ok) {
      problems.push(fromFormProblem(parsed.problem))
      continue
    }
    const read = documentRecord(parsed.doc, file)
    if (!read.ok) {
      problems.push(fromFormProblem(read.problem))
      continue
    }

    const expected = cloneValue(read.record) as Record<string, unknown>
    const doc = parsed.doc
    let failed = false

    for (const edit of fileEdits) {
      const where = nodePathText(edit.path)
      const expectedProblem = editValue(expected, edit)
      if (expectedProblem !== undefined) {
        problems.push({ code: NODE_ERROR_CODES.PATH, reason: expectedProblem, file, field: where })
        failed = true
        break
      }
      const documentProblem = editDocument(doc, edit)
      if (documentProblem !== undefined) {
        problems.push({ code: NODE_ERROR_CODES.OP, reason: documentProblem, file, field: where })
        failed = true
        break
      }
      // 节点路径自检：写完立刻读回来，与提交的值逐项核对。
      if (edit.op === 'set' || edit.op === 'insert') {
        const actual = documentValueAt(doc, edit.path)
        if (!sameValue(actual, edit.value)) {
          problems.push({
            code: NODE_ERROR_CODES.CHECK,
            reason: `写回自检失败：${where} 读回来与提交的值不一致，已放弃`,
            file,
            field: where,
          })
          failed = true
          break
        }
      }
    }
    if (failed) continue

    const written = writeEditedYaml(source.text, doc, fileEdits)
    if (!written.ok) {
      problems.push({ code: NODE_ERROR_CODES.CHECK, reason: `写回失败：${written.reason}，已放弃`, file })
      continue
    }
    const text = written.text
    if (utf8Length(text) > MAX_FILE_BYTES) {
      problems.push({ code: NODE_ERROR_CODES.LIMIT, reason: `写回后超过 ${MAX_FILE_BYTES} 字节上限`, file })
      continue
    }
    const check = parseFormDocument(file, text)
    if (!check.ok) {
      problems.push({ ...fromFormProblem(check.problem), reason: `写回后无法重新解析：${check.problem.reason}` })
      continue
    }
    const checkRead = documentRecord(check.doc, file)
    if (!checkRead.ok) {
      problems.push(fromFormProblem(checkRead.problem))
      continue
    }
    const diff = firstDiff(expected, checkRead.record, [])
    if (diff !== undefined) {
      problems.push({
        code: NODE_ERROR_CODES.CHECK,
        reason: `写回自检失败：${nodePathText(diff)} 与预期不一致，已放弃`,
        file,
        field: nodePathText(diff),
      })
      continue
    }
    output[index] = { path: file, text }
  }

  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, files: output }
}

/* ── 预览 ──────────────────────────────────────────────────────── */

/** 内存预览：改动后的校验问题与真正变了的文件（不落盘）。 */
export interface NodePreview {
  readonly ok: boolean
  readonly problems: readonly NodeProblem[]
  readonly issues: readonly ValidationIssue[]
  readonly changed: readonly PackFile[]
}

/** 只在内存里应用节点改动并跑共享校验器：不写任何文件。 */
export function previewNodeEdits(
  files: readonly PackFile[],
  edits: readonly NodeEdit[],
  options: ValidateOptions,
): NodePreview {
  const applied = applyNodeEdits(files, edits)
  if (!applied.ok) {
    return { ok: false, problems: applied.problems, issues: [], changed: [] }
  }
  const validation = validatePack({ files: applied.files }, options)
  const issues = validation.ok ? [] : validation.issues
  const before = new Map(files.map((file) => [file.path, file.text] as const))
  const changed = applied.files.filter((file) => before.get(file.path) !== file.text)
  return { ok: issues.length === 0, problems: [], issues, changed }
}
