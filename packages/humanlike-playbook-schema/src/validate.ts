/**
 * Playbook 静态校验：只看文件集合的路径、大小、引用与声明，不执行包内任何内容。
 * 文件读取由调用方注入（壳用 node:fs，工坊用用户选择的目录/文件），本文件保持浏览器安全。
 */
import { parseDocument, type Document } from 'yaml'
import {
  DEFAULT_TEST_CASE_SYNTAX,
  TEST_CASE_SYNTAXES,
  checkTestCases,
  isTestCaseSyntax,
  type TestCaseSyntax,
} from './cases.ts'
import { isNonEmptyString, isRecord, isStringArray, isUnsafePanelKey } from './guards.ts'
import {
  CAPABILITY_LIMITS,
  normalizeDeclaredHost,
  type NetworkHostDeclaration,
} from './capability.ts'
import { PACK_IMPLEMENTATION } from './implementations.ts'
import type { ModuleRunMode } from './types.ts'
import { checkFields, checkNotes, unknownField } from './manifest-fields.ts'
import { readDerivation, type DerivationRecord } from './derivation.ts'
import {
  PACK_META_FIELDS,
  PACK_META_ITEM_MAX,
  PACK_META_LIST_MAX,
  dedupeStrings,
  metaTextLength,
  type PackMeta,
} from './meta.ts'
import { panelDefaults, panelEntries } from './panel.ts'
import {
  MACHINE_STATE_PREFIX,
  machineStateDeclaration,
  machineStateName,
  readMachineDeclaration,
  readMachineLimits,
} from './machine.ts'
import type { MachineDeclaration } from './machine.ts'
import {
  RULE_MAX_PER_MODULE,
  expressionStateRefs,
  readRuleDeclaration,
  readRuleLimits,
  ruleStateRefs,
} from './rules.ts'
import type { RuleAction, RuleDeclaration, RuleEmitContext, RuleLimits, RuleOperand } from './rules.ts'
import {
  EVENT_MAX_HANDLERS_PER_MODULE,
  EVENT_MAX_PER_MODULE,
  emitContextOf,
  readEventEmit,
  readEventHandler,
  readEventLimits,
  type EventEmitDeclaration,
  type EventHandlerDeclaration,
  type EventLimits,
} from './events.ts'
import { RUN_STATE_ACCESSES, RUN_STATE_KEYS, runStateReadPermission, runStateWritePermission } from './sdk.ts'
import { permissionCovered } from './rules.ts'
import { STATE_MAX_PER_MODULE, readStateDeclaration } from './state.ts'
import type { StateDeclaration } from './state.ts'
import { COLLECTION_MAX_PER_MODULE, readCollectionDeclaration } from './collections.ts'
import type { CollectionDeclaration } from './collections.ts'
import { UI_HARD_LIMITS, readUiLimits, readUiView } from './ui.ts'
import type { UiLimits } from './ui.ts'
import {
  DEFAULT_TOOL_CALLERS,
  TOOL_HARD_LIMITS,
  isDeclarativeTool,
  readDeclarativeTool,
  readToolCallers,
  readToolLimits,
  toolIdProblem,
  type ToolLimits,
} from './tools.ts'
import {
  TIME_HARD_LIMITS,
  TIME_MIN_INTERVAL_MINUTES,
  effectiveTimeLimits,
  readTimeLimits,
  readTimeRules,
} from './time.ts'
import type { TimeLimits, TimeRule } from './time.ts'
import {
  ERROR_CODES,
  INJECTION_CHANNELS,
  MAX_FILES,
  MAX_FILE_BYTES,
  PACK_ID_PATTERN,
  PANEL_FIELD_TYPES,
  PANEL_KEY_PATTERN,
  ROOT_FILE,
  RUN_TIMEOUT_MS,
  SCHEMA_VERSION,
  SEMVER_PATTERN,
  SUPPORTED_HOST_APIS,
  SUPPORTED_SCHEMA_VERSIONS,
  isTriggerToken,
} from './constants.ts'
import { classifyFile, isPackFileKind } from './files.ts'
import {
  MAX_TEMPLATES,
  isBuiltinTemplateName,
  isTemplateVersion,
  templateFingerprint,
  type TemplateDeclaration,
} from './templates.ts'
import type { ErrorCode, FileKind, InjectionChannel } from './constants.ts'
import { utf8Length } from './measure.ts'
import { startupGraphIssues, type ModuleStartup } from './startup.ts'
import type {
  HostApi,
  ImplementationInfo,
  JsonObject,
  ModuleManifest,
  ModuleTool,
  RunStateAccess,
  RunStateBinding,
  PackSource,
  Playbook,
  ToolBinding,
  ValidateOptions,
  ValidationIssue,
  ValidationResult,
  WhenExpr,
  WhenNode,
} from './types.ts'

type AddIssue = (code: ErrorCode, message: string, file?: string, field?: string) => void

interface Ctx {
  issues: ValidationIssue[]
  add: AddIssue
}

interface RootInfo {
  playbook: Playbook
  modulePaths: string[]
  panelKeys: Set<string>
  /** 面板键 → 字段 type：credentials 绑定与 reads 交叉核对用。 */
  panelTypes: ReadonlyMap<string, string>
  panelPath: string | undefined
  panelDefaultsMap: ReadonlyMap<string, unknown>
  codeFiles: Set<string>
  scriptFiles: Set<string>
  uiFiles: Set<string>
}

const createCtx = (): Ctx => {
  const issues: ValidationIssue[] = []
  return {
    issues,
    add: (code, message, file, field) => {
      issues.push({
        code,
        message,
        ...(file === undefined ? {} : { file }),
        ...(field === undefined ? {} : { field }),
      })
    },
  }
}

export type PathResult =
  | { ok: true; path: string }
  | { ok: false; code: ErrorCode; message: string }

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * 安全相对路径：只用 /、不以 / 或盘符开头、不跳出包根、不留 Windows 会折叠的段。
 * 校验器与预览共用这一份：预览不再自己写 canonicalPath。
 */
export function normalizePath(raw: string): PathResult {
  if (raw.includes('\\')) {
    return { ok: false, code: ERROR_CODES.PATH_BACKSLASH, message: '路径只能用 / 作分隔符' }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, code: ERROR_CODES.PATH_ABSOLUTE, message: '路径必须相对包根' }
  }
  const parts = raw.split('/')
  if (parts.some((part) => part === '..')) {
    return { ok: false, code: ERROR_CODES.PATH_ESCAPE, message: '路径不能跳出包根' }
  }
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (/[\u0000-\u001f]/.test(part) || /[. ]$/.test(part)) {
      return { ok: false, code: ERROR_CODES.PATH_UNSAFE, message: `路径段不安全：${part}` }
    }
    const head = part.split('.')[0] ?? ''
    if (WINDOWS_DEVICE.test(head)) {
      return { ok: false, code: ERROR_CODES.PATH_UNSAFE, message: `路径段用了 Windows 设备名：${part}` }
    }
  }
  const clean = parts.filter((part) => part !== '' && part !== '.').join('/')
  if (!clean) {
    return { ok: false, code: ERROR_CODES.PATH_EMPTY, message: '路径不能为空' }
  }
  return { ok: true, path: clean }
}

/** hostApi 接受 6、'6'、'>=6' 或 '>=6 <7'。 */
function hostApiSupported(value: unknown): boolean {
  if (typeof value === 'number') return SUPPORTED_HOST_APIS.includes(value)
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (/^\d+$/.test(text)) return SUPPORTED_HOST_APIS.includes(Number(text))
  const range = /^>=\s*(\d+)(?:\s*<\s*(\d+))?$/.exec(text)
  if (!range) return false
  const min = Number(range[1] ?? '')
  const max = range[2] === undefined ? Number.POSITIVE_INFINITY : Number(range[2])
  return SUPPORTED_HOST_APIS.some((api) => api >= min && api < max)
}

/**
 * 文件集合：路径归一化、去重、大小上限、内容分类。
 *
 * 只有 data / code / script / ui 四类内容能进包；二进制、程序与未知扩展名一律拒绝。
 * 代码、脚本与 UI 还必须由根清单显式声明（见 validateRoot / validateDeclaredFiles）：
 * 允许存在不等于允许悄悄存在。
 */
function collectFiles(source: PackSource, ctx: Ctx): Map<string, string> {
  const files = new Map<string, string>()
  for (const file of source.files) {
    const normalized = normalizePath(file.path)
    if (!normalized.ok) {
      ctx.add(normalized.code, normalized.message, file.path)
      continue
    }
    if (files.has(normalized.path)) {
      ctx.add(ERROR_CODES.DUP_FILE, '同一路径出现了两次', normalized.path)
      continue
    }
    if (utf8Length(file.text) > MAX_FILE_BYTES) {
      ctx.add(ERROR_CODES.FILE_SIZE, `文件超过 ${MAX_FILE_BYTES} 字节`, normalized.path)
      continue
    }
    const kind = classifyFile(normalized.path, file.text)
    if (!isPackFileKind(kind)) {
      ctx.add(
        ERROR_CODES.FILE_TYPE,
        kind === 'binary'
          ? '二进制或程序文件不能进包（只允许数据、代码、脚本与沙箱 UI）'
          : `未知文件类型：${normalized.path}（只允许数据、代码、脚本与沙箱 UI）`,
        normalized.path,
      )
    }
    files.set(normalized.path, file.text)
  }
  if (files.size > MAX_FILES) {
    ctx.add(ERROR_CODES.FILE_COUNT, `文件数 ${files.size} 超过上限 ${MAX_FILES}`)
  }
  return files
}

/** 文件集合里某一类的路径（按路径排序）。 */
function pathsOfKind(files: ReadonlyMap<string, string>, kind: FileKind): string[] {
  return [...files.entries()]
    .filter(([path, text]) => classifyFile(path, text) === kind)
    .map(([path]) => path)
    .sort()
}

function readYaml(
  files: Map<string, string>,
  path: string,
  ctx: Ctx,
): { value: unknown; doc: Document; text: string } | undefined {
  const text = files.get(path)
  if (text === undefined) return undefined
  try {
    const doc = parseDocument(text)
    if (doc.errors.length) throw doc.errors[0]
    return { value: doc.toJS(), doc, text }
  } catch (error) {
    ctx.add(ERROR_CODES.YAML_PARSE, error instanceof Error ? error.message : String(error), path)
    return undefined
  }
}

/** 归一化并确认引用存在；失败时按给定的形状错误码报告。 */
function resolveRef(
  raw: unknown,
  files: Map<string, string>,
  ctx: Ctx,
  owner: string,
  field: string,
  invalidCode: ErrorCode,
): string | undefined {
  if (typeof raw !== 'string') {
    ctx.add(invalidCode, `${field} 必须是路径字符串`, owner, field)
    return undefined
  }
  const normalized = normalizePath(raw)
  if (!normalized.ok) {
    ctx.add(normalized.code, normalized.message, owner, field)
    return undefined
  }
  if (!files.has(normalized.path)) {
    ctx.add(ERROR_CODES.REF_MISSING, `引用的文件不存在：${normalized.path}`, owner, field)
    return undefined
  }
  return normalized.path
}

function validateTriggerList(
  value: unknown,
  field: 'when' | 'unless',
  required: boolean,
  file: string,
  ctx: Ctx,
): string[] | undefined {
  if (value === undefined) {
    if (required) ctx.add(ERROR_CODES.TRIGGER_SHAPE, `${field} 必须声明（触发词或数组）`, file, field)
    return required ? undefined : []
  }
  const list = typeof value === 'string' ? [value] : isStringArray(value) ? value : undefined
  if (list === undefined) {
    ctx.add(ERROR_CODES.TRIGGER_SHAPE, `${field} 必须是触发词或触发词数组`, file, field)
    return undefined
  }
  if (required && list.length === 0) {
    ctx.add(ERROR_CODES.TRIGGER_SHAPE, `${field} 不能为空数组`, file, field)
  }
  for (const token of list) {
    if (!isTriggerToken(token)) {
      ctx.add(ERROR_CODES.TRIGGER_UNKNOWN, `未知触发词：${token}`, file, field)
    }
  }
  return list
}

/** 布尔树的操作数：触发词、数组（AND）或另一个节点；逐个原子核对封闭词表。 */
function validateWhenOperand(value: unknown, field: string, file: string, ctx: Ctx): void {
  if (typeof value === 'string') {
    if (!isTriggerToken(value)) {
      ctx.add(ERROR_CODES.TRIGGER_UNKNOWN, `未知触发词：${value}`, file, field)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) validateWhenOperand(item, field, file, ctx)
    return
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
    const unknown = keys.filter((key) => key !== 'all' && key !== 'any' && key !== 'none')
    if (unknown.length > 0) {
      ctx.add(
        ERROR_CODES.TRIGGER_SHAPE,
        `when 布尔树只认 all / any / none，未知键：${unknown.join('、')}`,
        file,
        field,
      )
    }
    if (keys.length === 0) {
      ctx.add(
        ERROR_CODES.TRIGGER_SHAPE,
        'when 布尔树节点不能为空；恒真写 { all: [] }，恒假写 { any: [] }',
        file,
        field,
      )
    }
    for (const key of ['all', 'any', 'none'] as const) {
      if (Object.hasOwn(value, key)) validateWhenOperand(value[key], field, file, ctx)
    }
    return
  }
  ctx.add(
    ERROR_CODES.TRIGGER_SHAPE,
    'when 的操作数必须是触发词、数组或 { all, any, none } 节点',
    file,
    field,
  )
}

/**
 * when：触发词、触发词数组，或 { all, any, none } 布尔树。
 * 字符串归一成单元素数组（旧语义）；布尔树原样返回。
 */
function validateWhen(value: unknown, file: string, ctx: Ctx): WhenExpr | undefined {
  if (value === undefined) {
    ctx.add(ERROR_CODES.TRIGGER_SHAPE, 'when 必须声明（触发词、数组或布尔树）', file, 'when')
    return undefined
  }
  if (typeof value === 'string') {
    if (!isTriggerToken(value)) {
      ctx.add(ERROR_CODES.TRIGGER_UNKNOWN, `未知触发词：${value}`, file, 'when')
    }
    return [value]
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      ctx.add(
        ERROR_CODES.TRIGGER_SHAPE,
        'when 不能为空数组；恒真写 { all: [] }，恒假写 { any: [] }',
        file,
        'when',
      )
    }
    const list: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') {
        ctx.add(
          ERROR_CODES.TRIGGER_SHAPE,
          'when 数组的每一项必须是触发词；嵌套条件请写成 { all, any, none } 节点',
          file,
          'when',
        )
        continue
      }
      if (!isTriggerToken(item)) {
        ctx.add(ERROR_CODES.TRIGGER_UNKNOWN, `未知触发词：${item}`, file, 'when')
      }
      list.push(item)
    }
    return list
  }
  if (isRecord(value)) {
    validateWhenOperand(value, 'when', file, ctx)
    return value as WhenNode
  }
  ctx.add(
    ERROR_CODES.TRIGGER_SHAPE,
    'when 必须是触发词、触发词数组或 { all, any, none } 布尔树',
    file,
    'when',
  )
  return undefined
}

function validateInject(value: unknown, file: string, ctx: Ctx): InjectionChannel[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(
      (item) => typeof item === 'string' && (INJECTION_CHANNELS as readonly string[]).includes(item),
    )
  ) {
    ctx.add(
      ERROR_CODES.INJECT_SHAPE,
      `inject 必须是非空数组，取值 ${INJECTION_CHANNELS.join('、')}`,
      file,
      'inject',
    )
    return []
  }
  return [...new Set(value as InjectionChannel[])]
}

function validatePanelField(field: JsonObject, file: string, key: string, ctx: Ctx): void {
  checkFields(field, 'panel', file, ctx.issues, key)
  if (field.default_reason !== undefined && !isNonEmptyString(field.default_reason)) {
    ctx.add(ERROR_CODES.PANEL_FIELD, 'default_reason 必须是非空字符串', file, `${key}.default_reason`)
  }
  const type = field.type
  if (typeof type !== 'string' || !(PANEL_FIELD_TYPES as readonly string[]).includes(type)) {
    ctx.add(ERROR_CODES.PANEL_FIELD, `type 必须是 ${PANEL_FIELD_TYPES.join('、')}`, file, key)
  }
  for (const required of ['label', 'description', 'storage', 'privacy', 'recover']) {
    if (!isNonEmptyString(field[required])) {
      ctx.add(ERROR_CODES.PANEL_FIELD, `必须写 ${required}`, file, key)
    }
  }
  if (field.dependsOn !== undefined && !isStringArray(field.dependsOn)) {
    ctx.add(ERROR_CODES.PANEL_FIELD, 'dependsOn 必须是字符串数组', file, key)
  }
  // credential（#124）：值由用户在面板填写并存宿主密钥，清单里不能有共享默认值或取值表。
  // dependsOn 的共享形状检查在上面已跑完：凭据分支提前返回也要保持同一契约。
  if (type === 'credential') {
    for (const banned of ['default', 'min', 'max', 'values'] as const) {
      if (field[banned] !== undefined) {
        ctx.add(
          ERROR_CODES.PANEL_FIELD,
          `credential 字段不能声明 ${banned}（凭据值由用户填写并存宿主密钥，不进清单）`,
          file,
          `${key}.${banned}`,
        )
      }
    }
    return
  }
  if (!('default' in field)) {
    ctx.add(ERROR_CODES.PANEL_FIELD, '必须写 default', file, key)
    return
  }
  if (type === 'boolean' && typeof field.default !== 'boolean') {
    ctx.add(ERROR_CODES.PANEL_FIELD, 'boolean 的 default 必须是布尔值', file, key)
  }
  if (type === 'string' && typeof field.default !== 'string') {
    ctx.add(ERROR_CODES.PANEL_FIELD, 'string 的 default 必须是字符串', file, key)
  }
  if (type === 'number') {
    // YAML 的 .nan / .inf 也是 typeof number：夹取时会把合法存量算成 NaN，必须挡在静态闸。
    const finite = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value)
    if (!finite(field.default)) ctx.add(ERROR_CODES.PANEL_FIELD, 'number 的 default 必须是有限数字', file, key)
    if (field.min !== undefined && !finite(field.min)) ctx.add(ERROR_CODES.PANEL_FIELD, 'min 必须是有限数字', file, key)
    if (field.max !== undefined && !finite(field.max)) ctx.add(ERROR_CODES.PANEL_FIELD, 'max 必须是有限数字', file, key)
    if (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) {
      ctx.add(ERROR_CODES.PANEL_FIELD, 'min 不能大于 max', file, key)
    }
  }
  if (type === 'enum') {
    const values = field.values
    if (!isStringArray(values) || values.length === 0) {
      ctx.add(ERROR_CODES.PANEL_FIELD, 'enum 必须有非空字符串 values', file, key)
    } else if (typeof field.default !== 'string' || !values.includes(field.default)) {
      ctx.add(ERROR_CODES.PANEL_FIELD, 'enum 的 default 必须是 values 里的字符串', file, key)
    }
  }
}

function validatePanel(files: Map<string, string>, path: string, ctx: Ctx): { keys: Set<string>; types: Map<string, string> } {
  const keys = new Set<string>()
  const types = new Map<string, string>()
  const entries = panelEntries(readYaml(files, path, ctx)?.value)
  if (entries === undefined) {
    ctx.add(ERROR_CODES.PANEL_SHAPE, '面板必须是「键 → 字段声明」的对象', path)
    return { keys, types }
  }
  for (const { key, field } of entries) {
    if (isUnsafePanelKey(key)) {
      ctx.add(ERROR_CODES.PANEL_KEY, `面板键不能含 __proto__ 段（会改对象原型）：${key}`, path, key)
      continue
    }
    if (!PANEL_KEY_PATTERN.test(key)) {
      ctx.add(ERROR_CODES.PANEL_FIELD, `面板键不合法：${key}`, path, key)
      continue
    }
    keys.add(key)
    if (!isRecord(field)) {
      ctx.add(ERROR_CODES.PANEL_FIELD, '字段声明必须是对象', path, key)
      continue
    }
    validatePanelField(field, path, key, ctx)
    if (typeof field.type === 'string') types.set(key, field.type)
  }
  // dependsOn 的引用检查：键集合已知后统一做，不假设字段声明本身一定合法。
  for (const { key, field } of entries) {
    if (!isRecord(field) || !Array.isArray(field.dependsOn)) continue
    for (const dep of field.dependsOn) {
      if (typeof dep === 'string' && !keys.has(dep)) {
        ctx.add(ERROR_CODES.PANEL_FIELD, `dependsOn 指向的面板键不存在：${dep}`, path, key)
      }
    }
  }
  return { keys, types }
}

/**
 * 测试用例文件：形状与词表由 cases.ts 的 checkTestCases 统一解释，
 * 方言来自包根清单（testsSyntax），不是调用方的开关。
 * 这里只把用例层的问题码映射成共享错误码。
 */
function validateTestCases(
  files: Map<string, string>,
  path: string,
  ctx: Ctx,
  syntax: TestCaseSyntax,
): void {
  const cases = readYaml(files, path, ctx)?.value
  if (!Array.isArray(cases)) {
    ctx.add(ERROR_CODES.TESTS_SHAPE, '测试用例必须是数组', path)
    return
  }
  const check = checkTestCases(cases, syntax)
  for (const issue of check.issues) {
    ctx.add(
      issue.code === 'duplicate_id' ? ERROR_CODES.DUP_TEST_ID : ERROR_CODES.TESTS_SHAPE,
      issue.message,
      path,
      issue.field,
    )
  }
}

/**
 * tools：模块的工具条目（#54 起是判别联合）。
 *
 * - 有 implementation 键：实现绑定，沿用原判据（预审实现、实现要求的权限、input/output 对象）；
 * - 没有 implementation 键：声明式工具，交给共享包的 readDeclarativeTool（动作序列、
 *   输入子集、结果模板、资源上限）。
 *
 * 两种条目共用同一个 pack 级 id 集合与同一套 id 规则：内层 id 不能占用
 * humanlike_list / humanlike_exec 的名字或 humanlike_ 前缀。
 */
/** runState 声明校验：位置、封闭键形状、互斥字段、本模块状态归属与声明权限。 */
function validateRunState(
  rawTool: Record<string, unknown>,
  permissions: readonly string[],
  implementation: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  moduleId: string,
  index: number,
  file: string,
  ctx: Ctx,
): RunStateBinding | undefined {
  if (!Object.hasOwn(rawTool, 'runState')) return undefined
  const baseField = `tools[${index}].runState`
  // fieldPath 会被工坊当成可删除的未知键。已知字段填错时只提供诊断位置。
  const report = (code: ErrorCode, message: string, subField?: string): void => {
    ctx.add(code, message, file, subField === undefined ? baseField : `${baseField}.${subField}`)
  }

  if (implementation !== PACK_IMPLEMENTATION) {
    report(ERROR_CODES.TOOL_SHAPE, `runState 只允许声明在 implementation: ${PACK_IMPLEMENTATION} 的工具绑定上`)
    return undefined
  }
  const raw = rawTool['runState']
  if (!isRecord(raw)) {
    report(ERROR_CODES.TOOL_SHAPE, 'runState 必须是对象 { name, access }，每个工具最多绑定一个状态')
    return undefined
  }
  const unknown = Object.keys(raw).filter((key) => !(RUN_STATE_KEYS as readonly string[]).includes(key))
  for (const key of unknown) {
    ctx.issues.push({
      ...unknownField(file, key, index),
      code: ERROR_CODES.TOOL_SHAPE,
      field: `${baseField}.${key}`,
      fieldPath: ['tools', index, 'runState', key],
      message: `runState 不支持字段「${key}」，只允许 name 和 access。`,
    })
  }
  const name = raw['name']
  const access = raw['access']
  let shapeOk = true
  if (typeof name !== 'string' || name.trim() === '') {
    report(ERROR_CODES.TOOL_SHAPE, 'runState.name 必须是非空字符串（本模块声明过的状态名）', 'name')
    shapeOk = false
  }
  if (access !== 'read' && access !== 'update') {
    report(ERROR_CODES.TOOL_SHAPE, `runState.access 只能是 read 或 update，现在是 ${JSON.stringify(access)}`, 'access')
    shapeOk = false
  }
  if (Object.hasOwn(rawTool, 'output')) {
    report(ERROR_CODES.TOOL_SHAPE, 'runState 与 output 不能同时声明：避免文本输出与状态替换两套约定混用', 'output')
    shapeOk = false
  }
  if (!shapeOk || typeof name !== 'string' || (access !== 'read' && access !== 'update')) return undefined

  if (!declarations.has(name)) {
    report(
      ERROR_CODES.STATE_NAME,
      `runState 绑定的状态 ${name} 未在本模块 state 中声明：只能绑定本模块已声明的状态，不能换名或跨模块`,
      'name',
    )
    return undefined
  }
  // 权限数组本身不合法时 PERMISSION_MISSING 已由上面报过，这里只在数组有效时查覆盖。
  if (isStringArray(rawTool['permissions'])) {
    const readPerm = runStateReadPermission(moduleId)
    if (!permissionCovered(permissions, readPerm)) {
      report(ERROR_CODES.PERMISSION_MISSING, `runState 读取状态需要声明权限 ${readPerm}（A 级），请在 permissions 中声明`)
    }
    if (access === 'update') {
      const writePerm = runStateWritePermission(moduleId)
      if (!permissionCovered(permissions, writePerm)) {
        report(ERROR_CODES.PERMISSION_MISSING, `runState access=update 需要声明权限 ${writePerm}（B 级），请在 permissions 中声明`)
      }
    }
  }
  return { name, access: access as RunStateAccess }
}

function validateTools(
  value: unknown,
  file: string,
  toolIds: Set<string>,
  implementations: ReadonlyMap<string, ImplementationInfo>,
  moduleCode: string | undefined,
  declarations: ReadonlyMap<string, StateDeclaration>,
  moduleId: string,
  limits: ToolLimits,
  emit: RuleEmitContext,
  ctx: Ctx,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): ModuleTool[] {
  const tools: ModuleTool[] = []
  const list = value === undefined ? [] : value
  if (!Array.isArray(list)) {
    ctx.add(ERROR_CODES.TOOL_SHAPE, 'tools 必须是数组（没有工具就写 []）', file, 'tools')
    return tools
  }
  if (list.length > limits.maxTools) {
    ctx.add(
      ERROR_CODES.TOOL_LIMIT,
      `一个模块最多 ${limits.maxTools} 个工具条目，现在有 ${list.length} 个`,
      file,
      'tools',
    )
  }
  for (const [index, entry] of list.entries()) {
    if (!isRecord(entry)) {
      ctx.add(ERROR_CODES.TOOL_SHAPE, '工具条目必须是对象', file, 'tools')
      continue
    }
    const raw = entry
    const hasImplementation = Object.hasOwn(raw, 'implementation')
    if (hasImplementation) {
      checkFields(raw, 'binding', file, ctx.issues, index)
      const declarativeOnly = ['description', 'actions', 'result'].filter((key) =>
        Object.hasOwn(raw, key),
      )
      if (declarativeOnly.length > 0) {
        ctx.add(
          ERROR_CODES.TOOL_SHAPE,
          `工具条目不能同时是实现绑定与声明式工具（声明式字段：${declarativeOnly.join('、')}）`,
          file,
          'tools',
        )
      }

      let id = ''
      const bindingIdProblem = isNonEmptyString(raw.id) ? toolIdProblem(raw.id) : undefined
      if (!isNonEmptyString(raw.id)) {
        ctx.add(ERROR_CODES.TOOL_SHAPE, '工具 id 必须是非空字符串', file, 'tools')
      } else if (bindingIdProblem !== undefined) {
        ctx.add(ERROR_CODES.TOOL_SHAPE, bindingIdProblem, file, 'tools')
      } else if (toolIds.has(raw.id)) {
        ctx.add(ERROR_CODES.DUP_TOOL_ID, `工具 id 重复：${raw.id}`, file, 'tools')
      } else {
        toolIds.add(raw.id)
        id = raw.id
      }

      let implementation = ''
      if (!isNonEmptyString(raw.implementation)) {
        ctx.add(ERROR_CODES.TOOL_SHAPE, 'implementation 必须是非空字符串', file, 'tools')
      } else {
        implementation = raw.implementation
        if (implementation === PACK_IMPLEMENTATION) {
          // 包自带实现：入口就是本模块的 code，没有 code 就没有实现可跑。
          if (moduleCode === undefined) {
            ctx.add(
              ERROR_CODES.UNKNOWN_IMPL,
              `${PACK_IMPLEMENTATION} 要本模块声明 code 入口，现在没有`,
              file,
              'tools',
            )
          }
        } else if (!implementations.has(implementation)) {
          ctx.add(ERROR_CODES.UNKNOWN_IMPL, `未登记的预审实现：${implementation}`, file, 'tools')
        }
      }

      let permissions: string[] = []
      if (!isStringArray(raw.permissions)) {
        ctx.add(ERROR_CODES.PERMISSION_MISSING, '必须声明 permissions 字符串数组', file, 'tools')
      } else {
        permissions = raw.permissions
        const required = implementations.get(implementation)?.permissions
        if (required !== undefined) {
          const missing = required.filter((permission) => !permissions.includes(permission))
          if (missing.length > 0) {
            ctx.add(ERROR_CODES.PERMISSION_MISSING, `缺少实现要求的权限：${missing.join('、')}`, file, 'tools')
          }
        }
      }

      for (const key of ['input', 'output'] as const) {
        if (raw[key] !== undefined && !isRecord(raw[key])) {
          ctx.add(ERROR_CODES.TOOL_SHAPE, `${key} 必须是对象`, file, 'tools')
        }
      }

      const callersResult = readToolCallers(raw.callers, `tools[${index}].callers`)
      for (const problem of callersResult.problems) {
        ctx.add(problem.code, problem.message, file, problem.field ?? 'tools')
      }

      const runState = validateRunState(
        raw,
        permissions,
        implementation,
        declarations,
        moduleId,
        index,
        file,
        ctx,
      )

      tools.push({
        id,
        implementation,
        permissions,
        callers: callersResult.callers ?? [...DEFAULT_TOOL_CALLERS],
        ...(isRecord(raw.input) ? { input: raw.input } : {}),
        ...(isRecord(raw.output) ? { output: raw.output } : {}),
        ...(runState === undefined ? {} : { runState }),
      })
      continue
    }

    const result = readDeclarativeTool(raw, toolIds, declarations, moduleId, limits, 'tools', emit, collections)
    for (const problem of result.problems) {
      if (problem.unknownKey !== undefined) {
        // 保留原有声明式工具的错误码，给普通表单同样的修复入口。
        ctx.issues.push({ ...unknownField(file, problem.unknownKey, index), code: problem.code, message: problem.message })
        continue
      }
      ctx.add(problem.code, problem.message, file, problem.field ?? 'tools')
    }
    if (result.tool !== undefined) tools.push(result.tool)
  }
  return tools
}

function validateModules(
  files: Map<string, string>,
  root: RootInfo,
  implementations: ReadonlyMap<string, ImplementationInfo>,
  ctx: Ctx,
): ModuleManifest[] {
  const { modulePaths: paths, panelKeys, panelTypes, codeFiles, uiFiles } = root
  const modules: ModuleManifest[] = []
  const moduleIds = new Set<string>()
  const moduleFiles: Record<string, string> = {}
  const toolIds = new Set<string>()
  // 凭据绑定跨模块唯一（#124）：一个 credential 面板键只能被一个模块绑定。
  const credentialOwners = new Map<string, string>()
  // 事件名跨模块唯一：同一包里任何一个模块声明过就不再允许重复。
  const eventNames = new Set<string>()
  // uiView 在全部模块读完后统一校验：跨模块 / 歧义名需要全包的命名空间。
  const pendingUi: Array<{
    index: number
    rawView: unknown
    limits: UiLimits | undefined
    path: string
  }> = []
  for (const path of paths) {
    const parsed = readYaml(files, path, ctx)
    if (!parsed || !isRecord(parsed.value)) {
      ctx.add(ERROR_CODES.MODULE_SHAPE, '模块声明必须是对象', path)
      continue
    }

    const doc = parsed.value
    checkFields(doc, 'module', path, ctx.issues)
    checkNotes(parsed.doc, doc, path, ctx.issues, parsed.text)
    let moduleId = ''
    if (typeof doc.id !== 'string' || !PACK_ID_PATTERN.test(doc.id)) {
      ctx.add(ERROR_CODES.ID_PATTERN, '模块 id 不合法', path, 'id')
    } else if (moduleIds.has(doc.id)) {
      ctx.add(ERROR_CODES.DUP_MODULE_ID, `模块 id 重复：${doc.id}`, path, 'id')
    } else {
      moduleIds.add(doc.id)
      moduleId = doc.id
    }

    const when = validateWhen(doc.when, path, ctx) ?? []
    const unless = validateTriggerList(doc.unless, 'unless', false, path, ctx) ?? []
    const inject = validateInject(doc.inject, path, ctx)

    if (doc.priority !== undefined && !Number.isInteger(doc.priority)) {
      ctx.add(ERROR_CODES.MODULE_FIELD, 'priority 必须是整数', path, 'priority')
    }
    if (doc.conflictGroup !== undefined && !isNonEmptyString(doc.conflictGroup)) {
      ctx.add(ERROR_CODES.MODULE_FIELD, 'conflictGroup 必须是非空字符串', path, 'conflictGroup')
    }

    const prompt = resolveRef(doc.prompt, files, ctx, path, 'prompt', ERROR_CODES.MODULE_FIELD) ?? ''

    let enabledBy: string | undefined
    if (doc.enabledBy !== undefined) {
      if (typeof doc.enabledBy !== 'string' || !panelKeys.has(doc.enabledBy)) {
        ctx.add(ERROR_CODES.PANEL_KEY, `enabledBy 指向的面板键不存在：${String(doc.enabledBy)}`, path, 'enabledBy')
      } else {
        enabledBy = doc.enabledBy
      }
    }

    const reads = validateReads(doc.reads, path, panelKeys, ctx)
    // 凭据不进 reads（#75：凭据另走「凭据」字段，不混进 context.panel）。
    for (const key of reads) {
      if (panelTypes.get(key) === 'credential') {
        ctx.add(
          ERROR_CODES.READS_KEY,
          `reads 不能包含凭据键 ${key}：凭据经 context.credential 交付，请在模块清单用 credentials 声明`,
          path,
          'reads',
        )
      }
    }
    // 凭据绑定（#124）：每个键必须是面板里 type=credential 的字段；一个键只给一个模块。
    const credentials = validateCredentials(doc.credentials, path, panelKeys, panelTypes, ctx)
    for (const key of credentials) {
      const owner = credentialOwners.get(key)
      if (owner !== undefined) {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          `credential 面板键 ${key} 已被模块 ${owner} 绑定：一个凭据只给声明它的那一个模块`,
          path,
          'credentials',
        )
      } else {
        credentialOwners.set(key, moduleId)
      }
    }
    validatePanelPlaceholders(files, prompt, reads, path, ctx)

    const authorState = validateState(doc.state, path, ctx)
    const authorDeclarations = new Map(authorState.map((item) => [item.name, item] as const))
    // 集合（#60）：工具、规则、事件处理器与迁移的动作只能引用本模块声明的集合。
    const collections = validateCollections(doc.collections, path, ctx)
    const collectionMap = new Map(collections.map((item) => [item.name, item] as const))

    // 模块事件（#57）：emit 先读（事件名跨模块唯一），规则与工具的动作才能引用它；
    // on 要等规则读完（它引用规则 id），未知事件名在全部模块读完后统一核对。
    const eventLimits = validateEventLimits(doc.eventLimits, path, ctx)
    const emits = validateEventEmits(doc.events, moduleId, eventNames, path, ctx)
    // 事件负载只认作者状态：机器状态是保留名，作者动作与负载都不引用它（#58）。
    const eventContext = emitContextOf(emits, authorDeclarations, eventLimits)

    // 状态机（#58）：读机器声明并把它当前状态并进本模块的 #52 状态表。
    // 机器状态计入 STATE_MAX_PER_MODULE，不另立存储或上限。
    const machine = validateMachine(doc.machine, path, authorDeclarations, eventContext, ctx, collectionMap)
    const machineLimits = validateMachineLimits(doc.machineLimits, path, ctx)
    const state = [
      ...authorState,
      ...(machine === undefined ? [] : [machineStateDeclaration(machine)]),
    ]
    if (state.length > STATE_MAX_PER_MODULE) {
      ctx.add(
        ERROR_CODES.STATE_SHAPE,
        `一个模块最多声明 ${STATE_MAX_PER_MODULE} 个状态变量（含状态机的当前状态），现在有 ${state.length} 个`,
        path,
        'state',
      )
    }
    const declarations = new Map(state.map((item) => [item.name, item] as const))

    const requires = validateIdList(doc.requires, 'requires', path, ERROR_CODES.REQUIRES_SHAPE, ctx)
    const usesIfActive =
      doc.usesIfActive === undefined
        ? []
        : validateIdList(doc.usesIfActive, 'usesIfActive', path, ERROR_CODES.REQUIRES_SHAPE, ctx)
    if (moduleId !== '') moduleFiles[moduleId] = path

    const startup = validateStartupSpec(
      doc.startup,
      enabledBy,
      root.panelDefaultsMap,
      path,
      root.panelPath,
      ctx,
    )
    let group: string | undefined
    if (doc.group !== undefined) {
      if (typeof doc.group !== 'string' || doc.group.trim() === '') {
        ctx.add(ERROR_CODES.GROUP_CONFLICT, 'group（同启停组）必须是非空字符串', path, 'group')
      } else {
        group = doc.group
      }
    }

    let moduleCode: string | undefined
    if (doc.code !== undefined) {
      if (typeof doc.code !== 'string') {
        ctx.add(ERROR_CODES.CODE_DECL, 'code 必须是包内代码文件路径', path, 'code')
      } else {
        const normalized = normalizePath(doc.code)
        if (!normalized.ok) {
          ctx.add(normalized.code, normalized.message, path, 'code')
        } else if (!codeFiles.has(normalized.path)) {
          ctx.add(
            ERROR_CODES.CODE_DECL,
            `模块代码 ${normalized.path} 没有在根清单 code 里声明（或文件不存在）`,
            path,
            'code',
          )
        } else {
          moduleCode = normalized.path
        }
      }
    }

    // 沙箱 UI：HTML/SVG 必须由根清单 ui 声明；.js UI 仍属 code 类，
    // 必须在根清单 code 里声明，但只内联进 srcdoc，不由世界进程 import。
    let moduleUi: string | undefined
    if (doc.ui !== undefined) {
      if (typeof doc.ui !== 'string') {
        ctx.add(ERROR_CODES.UI_DECL, 'ui 必须是包内 UI 文件路径（.html/.svg）', path, 'ui')
      } else {
        const normalized = normalizePath(doc.ui)
        if (!normalized.ok) {
          ctx.add(normalized.code, normalized.message, path, 'ui')
        } else if (!uiFiles.has(normalized.path)) {
          ctx.add(
            ERROR_CODES.UI_DECL,
            `模块 UI ${normalized.path} 没有在根清单 ui 里声明（或不是 .html/.svg）`,
            path,
            'ui',
          )
        } else {
          moduleUi = normalized.path
        }
      }
    }

    let moduleUiScript: string | undefined
    if (doc.uiScript !== undefined) {
      if (typeof doc.uiScript !== 'string') {
        ctx.add(ERROR_CODES.CODE_DECL, 'uiScript 必须是包内 .js/.mjs 路径', path, 'uiScript')
      } else {
        const normalized = normalizePath(doc.uiScript)
        if (!normalized.ok) {
          ctx.add(normalized.code, normalized.message, path, 'uiScript')
        } else if (!codeFiles.has(normalized.path)) {
          ctx.add(
            ERROR_CODES.CODE_DECL,
            `UI 脚本 ${normalized.path} 没有在根清单 code 里声明（或文件不存在）；它只进 srcdoc，不进世界进程`,
            path,
            'uiScript',
          )
        } else if (moduleCode !== undefined && moduleCode === normalized.path) {
          ctx.add(
            ERROR_CODES.CODE_DECL,
            `uiScript 不能与模块 code 是同一个文件：${normalized.path} 不能既进世界进程又进沙箱`,
            path,
            'uiScript',
          )
        } else {
          moduleUiScript = normalized.path
        }
      }
    }

    const toolLimits = validateToolLimits(doc.toolLimits, path, ctx)
    const limits = toolLimits ?? TOOL_HARD_LIMITS
    // 推荐运行时限（#124）：作者建议值，安装预览展示；只可缩短默认 10 秒（100–10000 毫秒）。
    let recommendedTimeoutMs: number | undefined
    if (doc.recommendedTimeoutMs !== undefined) {
      const value = doc.recommendedTimeoutMs
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < RUN_TIMEOUT_MS.minRecommendedMs ||
        value > RUN_TIMEOUT_MS.maxRecommendedMs
      ) {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          `recommendedTimeoutMs 必须是 ${RUN_TIMEOUT_MS.minRecommendedMs}–${RUN_TIMEOUT_MS.maxRecommendedMs} 的整数（毫秒）：作者推荐值只能缩短默认 ${RUN_TIMEOUT_MS.defaultMs} 毫秒时限，不能放宽`,
          path,
          'recommendedTimeoutMs',
        )
      } else {
        recommendedTimeoutMs = value
      }
    }
    // 运行模式（#124 / #75 §3）：once | resident；只允许带 code 的模块声明（没有代码就没有可运行的模式）。
    let run: ModuleRunMode | undefined
    if (doc.run !== undefined) {
      if (doc.run !== 'once' && doc.run !== 'resident') {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          'run 只能是 once 或 resident：不写时按启用检查里是否使用常驻能力自动判定',
          path,
          'run',
        )
      } else if (moduleCode === undefined) {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          'run 只能声明在带 code 的模块上：没有包内代码就没有运行模式',
          path,
          'run',
        )
      } else {
        run = doc.run
      }
    }
    // 模型与联网（#124 / #75）：可选能力、默认阻断。只允许带 code 的模块声明；
    // 联网必须逐主机写用途（给用户看，决定是否同意），模型只写 true。
    const network = validateNetworkDeclarations(doc.network, path, ctx)
    let model: true | undefined
    if (doc.model !== undefined) {
      if (doc.model !== true) {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          'model 只能写 true：不声明就是不使用模型代理',
          path,
          'model',
        )
      } else {
        model = true
      }
    }
    if (moduleCode === undefined) {
      if (doc.network !== undefined) {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          'network 只能声明在带 code 的模块上：没有包内代码就没有可受守卫的联网调用',
          path,
          'network',
        )
      }
      if (doc.model !== undefined) {
        ctx.add(
          ERROR_CODES.MODULE_FIELD,
          'model 只能声明在带 code 的模块上：没有包内代码就没有可受约束的模型调用',
          path,
          'model',
        )
      }
    }
    const tools = validateTools(
      doc.tools,
      path,
      toolIds,
      implementations,
      moduleCode,
      declarations,
      moduleId,
      limits,
      eventContext,
      ctx,
      collectionMap,
    )
    // 声明式工具也是工具：只靠工具回执注入的判据与规则载体判据都认它。
    if (tools.length === 0 && inject.length > 0 && inject.every((channel) => channel === 'tool_receipt')) {
      ctx.add(ERROR_CODES.INJECT_SHAPE, '没有绑定工具，不能只靠工具回执注入', path, 'inject')
    }
    // 规则在模块的工具被调用时由壳解释执行：没有工具就没有授权载体，规则永远跑不到。
    const rules = validateRules(doc.rules, path, declarations, tools.length > 0, eventContext, ctx, collectionMap)
    const ruleLimits = validateRuleLimits(doc.ruleLimits, path, ctx)
    // 时间规则（#59）：先读 timeLimits（只能降低），再按有效上限校验规则。
    const timeLimits = validateTimeLimits(doc.timeLimits, path, ctx)
    const timeRules = validateTimeRules(
      doc.timeRules,
      path,
      declarations,
      effectiveTimeLimits(timeLimits),
      ctx,
    )
    validateTimeAuthorization(timeRules, tools, path, ctx)
    const handlers = validateEventHandlers(
      doc.events,
      new Set(rules.map((rule) => rule.id)),
      declarations,
      eventContext,
      path,
      ctx,
      collectionMap,
    )
    // 状态机的迁移也在工具调用 / 事件处理器里执行：没有工具就没有授权载体。
    if (machine !== undefined && tools.length === 0) {
      ctx.add(
        ERROR_CODES.MACHINE_SHAPE,
        '声明了状态机就必须至少有一个工具：迁移在工具调用或事件处理器里执行，授权也按工具判定',
        path,
        'machine',
      )
    }
    // 保留名：作者规则、工具动作、事件内联动作与迁移动作都不能读写机器状态。
    // 机器状态只由解释器写；读它只允许出现在只读展示（UI 绑定、工具结果模板）。
    if (machine !== undefined) {
      checkMachineReserved(path, machine, rules, tools, handlers, ctx)
    }
    const uiLimits = validateUiLimits(doc.uiLimits, path, ctx)
    if (doc.uiView !== undefined) {
      pendingUi.push({ index: modules.length, rawView: doc.uiView, limits: uiLimits, path })
    }

    modules.push({
      id: moduleId,
      when,
      unless,
      inject,
      ...(typeof doc.priority === 'number' ? { priority: doc.priority } : {}),
      ...(typeof doc.conflictGroup === 'string' ? { conflictGroup: doc.conflictGroup } : {}),
      prompt,
      ...(enabledBy === undefined ? {} : { enabledBy }),
      ...(reads.length === 0 ? {} : { reads }),
      ...(credentials.length === 0 ? {} : { credentials }),
      ...(requires.length === 0 ? {} : { requires }),
      ...(usesIfActive.length === 0 ? {} : { usesIfActive }),
      ...(startup === undefined ? {} : { startup }),
      ...(group === undefined ? {} : { group }),
      ...(moduleCode === undefined ? {} : { code: moduleCode }),
      ...(moduleUi === undefined ? {} : { ui: moduleUi }),
      ...(moduleUiScript === undefined ? {} : { uiScript: moduleUiScript }),
      ...(state.length === 0 ? {} : { state }),
      ...(collections.length === 0 ? {} : { collections }),
      ...(rules.length === 0 ? {} : { rules }),
      ...(ruleLimits === undefined ? {} : { ruleLimits }),
      ...(machine === undefined ? {} : { machine }),
      ...(machineLimits === undefined ? {} : { machineLimits }),
      ...(emits.length === 0 && handlers.length === 0
        ? {}
        : { events: { emit: emits, on: handlers } }),
      ...(eventLimits === undefined ? {} : { eventLimits }),
      ...(timeRules === undefined ? {} : { timeRules }),
      ...(timeLimits === undefined ? {} : { timeLimits }),
      ...(toolLimits === undefined ? {} : { toolLimits }),
      ...(recommendedTimeoutMs === undefined ? {} : { recommendedTimeoutMs }),
      ...(run === undefined ? {} : { run }),
      ...(network.length === 0 ? {} : { network }),
      ...(model === undefined ? {} : { model }),
      ...(uiLimits === undefined ? {} : { uiLimits }),
      tools,
    })
  }

  // 事件处理器引用的事件必须由本包某个模块声明过：来源可核，不静默接一个永远不来的事件。
  for (const module of modules) {
    for (const handler of module.events?.on ?? []) {
      if (!eventNames.has(handler.event)) {
        ctx.add(
          ERROR_CODES.EVENT_HANDLER,
          `模块 ${module.id} 的处理器引用了本包没有声明的事件：${handler.event}`,
          paths[0],
          'events.on',
        )
      }
    }
  }

  // 依赖图在所有模块读完后统一判定：缺失、合并环（含组缩点）与组冲突都是包级错误，不留给运行期。
  for (const issue of startupGraphIssues(modules, {
    defaults: root.panelDefaultsMap,
    panelFile: root.panelPath,
    moduleFiles,
    ...(paths[0] === undefined ? {} : { defaultModuleFile: paths[0] }),
  })) {
    ctx.issues.push({
      code: issue.code,
      message: issue.message,
      ...(issue.file === undefined ? {} : { file: issue.file }),
      field: issue.field,
      severity: 'error',
      relatedIds: [...issue.moduleIds],
      remedy: issue.remedy,
    })
  }

  // 声明式 UI（#55）：全部模块读完后统一解析绑定。
  // 状态名与规则 id 都是模块命名空间内的名字：别的模块有同名项时按跨模块（歧义）拒绝。
  if (pendingUi.length > 0) {
    const namespaces = modules.map((module) => ({
      id: module.id,
      stateNames: new Set((module.state ?? []).map((item) => item.name)),
      ruleIds: new Set((module.rules ?? []).map((item) => item.id)),
    }))
    for (const pending of pendingUi) {
      const module = modules[pending.index]
      if (module === undefined) continue
      const result = readUiView(pending.rawView, {
        panelKeys,
        reads: module.reads ?? [],
        declarations: new Map((module.state ?? []).map((item) => [item.name, item] as const)),
        ruleIds: new Set((module.rules ?? []).map((item) => item.id)),
        otherModules: namespaces.filter((_, index) => index !== pending.index),
        ...(pending.limits === undefined ? {} : { limits: pending.limits }),
        field: 'uiView',
      })
      for (const problem of result.problems) {
        ctx.add(problem.code, problem.message, pending.path, problem.field ?? 'uiView')
      }
      if (result.view !== undefined) {
        modules[pending.index] = { ...module, uiView: result.view }
      }
    }
  }
  return modules
}

/** 可选字符串 id 列表（reads / credentials / requires / usesIfActive 共用）：去重、非空、报形状错误。 */
function validateIdList(
  value: unknown,
  field: 'reads' | 'credentials' | 'requires' | 'usesIfActive',
  file: string,
  shapeCode: ErrorCode,
  ctx: Ctx,
): string[] {
  if (value === undefined) return []
  if (!isStringArray(value)) {
    ctx.add(shapeCode, `${field} 必须是字符串数组`, file, field)
    return []
  }
  const out: string[] = []
  for (const item of value) {
    if (item.trim() === '') {
      ctx.add(shapeCode, `${field} 的每一项都必须是非空字符串`, file, field)
      continue
    }
    if (out.includes(item)) {
      ctx.add(shapeCode, `${field} 里有重复项：${item}`, file, field)
      continue
    }
    out.push(item)
  }
  return out
}

/**
 * startup 声明（#76）：封闭键表 mode / defaultEnabled；optional 的 defaultEnabled 省略时按 true。
 * 显式写出的 defaultEnabled 若与 enabledBy 面板 default 冲突，指出两处位置并拒包。
 */
function validateStartupSpec(
  value: unknown,
  enabledBy: string | undefined,
  panelDefaultsMap: ReadonlyMap<string, unknown>,
  file: string,
  panelFile: string | undefined,
  ctx: Ctx,
): ModuleStartup | undefined {
  if (value === undefined) return undefined
  const bad = (message: string, field: string): undefined => {
    ctx.issues.push({
      code: ERROR_CODES.STARTUP_SHAPE,
      message,
      file,
      field,
      severity: 'error',
      remedy: '写成 startup: { mode: required } 或 startup: { mode: optional, defaultEnabled: true/false }。',
    })
    return undefined
  }
  if (!isRecord(value)) return bad('startup 必须是对象', 'startup')
  for (const key of Object.keys(value)) {
    if (key !== 'mode' && key !== 'defaultEnabled') {
      return bad(`startup 不支持字段「${key}」，只接受 mode 与 defaultEnabled`, `startup.${key}`)
    }
  }
  if (value['mode'] !== 'required' && value['mode'] !== 'optional') {
    return bad('startup.mode 只能是 required（必启）或 optional（可选）', 'startup.mode')
  }
  if (value['mode'] === 'required') {
    if (value['defaultEnabled'] !== undefined && value['defaultEnabled'] !== true) {
      return bad('必启模块（mode: required）不能设置 defaultEnabled: false', 'startup.defaultEnabled')
    }
    return { mode: 'required' }
  }
  if (value['defaultEnabled'] !== undefined && typeof value['defaultEnabled'] !== 'boolean') {
    return bad('startup.defaultEnabled 必须是布尔值（true 或 false）', 'startup.defaultEnabled')
  }
  const defaultEnabled = value['defaultEnabled'] === undefined ? true : value['defaultEnabled']
  if (
    value['defaultEnabled'] !== undefined &&
    enabledBy !== undefined &&
    typeof panelDefaultsMap.get(enabledBy) === 'boolean' &&
    panelDefaultsMap.get(enabledBy) !== defaultEnabled
  ) {
    const panelLoc = `${panelFile ?? 'panel'} 的 ${enabledBy}.default`
    const moduleLoc = `${file} 的 startup.defaultEnabled`
    ctx.issues.push({
      code: ERROR_CODES.STARTUP_SHAPE,
      file,
      field: 'startup.defaultEnabled',
      severity: 'error',
      fieldPath: ['startup', 'defaultEnabled'],
      relatedIds: [`${file}#startup.defaultEnabled`, `${panelFile ?? 'panel'}#${enabledBy}.default`, enabledBy],
      message: `defaultEnabled（${String(defaultEnabled)}）与面板 default（${String(panelDefaultsMap.get(enabledBy))}）不一致：位置一 ${moduleLoc}，位置二 ${panelLoc}`,
      remedy: `把 ${moduleLoc} 与 ${panelLoc} 改成同一个布尔值（两者只能留一处说法，或改成一致）。`,
    })
    return { mode: 'optional', defaultEnabled }
  }
  return { mode: 'optional', defaultEnabled }
}

/** reads：每个键都必须存在，且必须是合法面板键。 */
function validateReads(
  value: unknown,
  file: string,
  panelKeys: ReadonlySet<string>,
  ctx: Ctx,
): string[] {
  const reads = validateIdList(value, 'reads', file, ERROR_CODES.READS_SHAPE, ctx)
  for (const key of reads) {
    if (!PANEL_KEY_PATTERN.test(key)) {
      ctx.add(ERROR_CODES.READS_KEY, `reads 的键不是合法面板键：${key}`, file, 'reads')
    } else if (!panelKeys.has(key)) {
      ctx.add(ERROR_CODES.READS_KEY, `reads 指向的面板键不存在：${key}`, file, 'reads')
    }
  }
  return reads
}

/** credentials（#124）：每个键都必须存在，且必须是面板里 type=credential 的字段。 */
function validateCredentials(
  value: unknown,
  file: string,
  panelKeys: ReadonlySet<string>,
  panelTypes: ReadonlyMap<string, string>,
  ctx: Ctx,
): string[] {
  const credentials = validateIdList(value, 'credentials', file, ERROR_CODES.MODULE_FIELD, ctx)
  for (const key of credentials) {
    if (!PANEL_KEY_PATTERN.test(key)) {
      ctx.add(ERROR_CODES.PANEL_KEY, `credentials 的键不是合法面板键：${key}`, file, 'credentials')
    } else if (!panelKeys.has(key) || panelTypes.get(key) !== 'credential') {
      ctx.add(
        ERROR_CODES.PANEL_KEY,
        `credentials 指向的面板键不存在或不是 credential 类型：${key}`,
        file,
        'credentials',
      )
    }
  }
  return credentials
}

/**
 * network（#124 / #75）：主机允许清单 + 每主机用途。
 * 只接受小写 DNS 主机名（不含协议、端口、路径、通配符或 IP）；每项只允许 host 与 purpose 两键；
 * 至少一个主机、最多 CAPABILITY_LIMITS.maxHostsPerModule 个、主机不得重复、用途非空且不超长。
 */
function validateNetworkDeclarations(
  value: unknown,
  file: string,
  ctx: Ctx,
): NetworkHostDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    ctx.add(ERROR_CODES.MODULE_FIELD, 'network 必须是主机声明列表：[{ host, purpose }]', file, 'network')
    return []
  }
  if (value.length === 0) {
    ctx.add(ERROR_CODES.MODULE_FIELD, 'network 至少要声明一个主机；不用联网就不要写 network', file, 'network')
    return []
  }
  if (value.length > CAPABILITY_LIMITS.maxHostsPerModule) {
    ctx.add(
      ERROR_CODES.MODULE_FIELD,
      `network 最多声明 ${CAPABILITY_LIMITS.maxHostsPerModule} 个主机，现在有 ${value.length} 个`,
      file,
      'network',
    )
    return []
  }
  const out: NetworkHostDeclaration[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw)) {
      ctx.add(ERROR_CODES.MODULE_FIELD, 'network 的每一项必须是 { host, purpose } 对象', file, 'network')
      continue
    }
    const extra = Object.keys(raw).filter((key) => key !== 'host' && key !== 'purpose')
    if (extra.length > 0) {
      ctx.add(
        ERROR_CODES.MODULE_FIELD,
        `network 的每一项只允许 host 与 purpose：多出 ${extra.join('、')}`,
        file,
        'network',
      )
    }
    const host = normalizeDeclaredHost(raw['host'])
    if (host === undefined) {
      // 非字符串值（如 YAML 对象 / 负数）不做字符串化：固定占位，避免诊断格式化本身抛错。
      const shown = typeof raw['host'] === 'string' ? raw['host'] : '（不是字符串）'
      ctx.add(
        ERROR_CODES.MODULE_FIELD,
        `network 的 host 不合法：${shown}（只接受 DNS 主机名，不含协议、端口、路径、通配符或 IP）`,
        file,
        'network',
      )
    } else if (seen.has(host)) {
      ctx.add(ERROR_CODES.MODULE_FIELD, `network 的主机重复：${host}`, file, 'network')
    } else {
      seen.add(host)
    }
    const purpose = raw['purpose']
    if (typeof purpose !== 'string' || purpose.trim() === '') {
      ctx.add(ERROR_CODES.MODULE_FIELD, 'network 的每个主机都要写 purpose（用途）', file, 'network')
      continue
    }
    const trimmed = purpose.trim()
    if (trimmed.length > CAPABILITY_LIMITS.maxPurposeChars) {
      ctx.add(
        ERROR_CODES.MODULE_FIELD,
        `network 的 purpose 最多 ${CAPABILITY_LIMITS.maxPurposeChars} 字，现在有 ${trimmed.length} 字`,
        file,
        'network',
      )
      continue
    }
    if (host !== undefined) out.push({ host, purpose: trimmed })
  }
  return out
}

/**
 * state：模块可声明自己的状态变量（#52）。
 * 每条声明由共享包的 readStateDeclaration 校验；这里有问题的声明整条丢弃并逐个报错
 * （fail-closed：坏声明不会被悄悄当成一个默认值）。
 */
function validateState(value: unknown, file: string, ctx: Ctx): StateDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    ctx.add(ERROR_CODES.STATE_SHAPE, 'state 必须是声明数组（没有状态就省略）', file, 'state')
    return []
  }
  if (value.length > STATE_MAX_PER_MODULE) {
    ctx.add(
      ERROR_CODES.STATE_SHAPE,
      `一个模块最多声明 ${STATE_MAX_PER_MODULE} 个状态变量，现在有 ${value.length} 个`,
      file,
      'state',
    )
  }
  const names = new Set<string>()
  const declarations: StateDeclaration[] = []
  value.forEach((raw, index) => {
    const field = `state[${index}]`
    // 保留前缀：机器状态由机器解释器维护，作者不能声明同名状态（#58）。
    if (isRecord(raw) && typeof raw['name'] === 'string' && raw['name'].startsWith(MACHINE_STATE_PREFIX)) {
      ctx.add(
        ERROR_CODES.MACHINE_RESERVED,
        `${MACHINE_STATE_PREFIX} 是状态机的保留前缀，作者不能声明状态 ${raw['name']}`,
        file,
        field,
      )
      return
    }
    const result = readStateDeclaration(raw, names, field)
    for (const problem of result.problems) {
      ctx.add(problem.code, problem.message, file, problem.field ?? field)
    }
    if (result.declaration !== undefined) declarations.push(result.declaration)
  })
  return declarations
}

/**
 * collections（#60）：模块可声明自己的数据集合。
 * 每条声明由共享包的 readCollectionDeclaration 校验；有问题的声明整条丢弃并逐个报错
 * （fail-closed：坏声明不会被悄悄当成一张空表）。
 */
function validateCollections(value: unknown, file: string, ctx: Ctx): CollectionDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    ctx.add(ERROR_CODES.COLLECTION_SHAPE, 'collections 必须是声明数组（没有集合就省略）', file, 'collections')
    return []
  }
  if (value.length > COLLECTION_MAX_PER_MODULE) {
    ctx.add(
      ERROR_CODES.COLLECTION_SHAPE,
      `一个模块最多声明 ${COLLECTION_MAX_PER_MODULE} 个集合，现在有 ${value.length} 个`,
      file,
      'collections',
    )
  }
  const names = new Set<string>()
  const declarations: CollectionDeclaration[] = []
  value.forEach((raw, index) => {
    const field = `collections[${index}]`
    const result = readCollectionDeclaration(raw, names, field)
    for (const problem of result.problems) {
      ctx.add(problem.code, problem.message, file, problem.field ?? field)
    }
    if (result.declaration !== undefined) declarations.push(result.declaration)
  })
  return declarations
}

/**
 * rules（#53）：模块可声明规则。
 * 每条规则由共享包的 readRuleDeclaration 校验：规则 id 唯一、动作只指向本模块声明的状态、
 * 类型匹配、条件里的状态也已声明。有问题的规则整条丢弃并逐个报错（fail-closed）。
 */
function validateRules(
  value: unknown,
  file: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  hasTools: boolean,
  emit: RuleEmitContext,
  ctx: Ctx,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): RuleDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    ctx.add(ERROR_CODES.RULE_SHAPE, 'rules 必须是规则数组（没有规则就省略）', file, 'rules')
    return []
  }
  if (value.length > RULE_MAX_PER_MODULE) {
    ctx.add(
      ERROR_CODES.RULE_SHAPE,
      `一个模块最多声明 ${RULE_MAX_PER_MODULE} 条规则，现在有 ${value.length} 条`,
      file,
      'rules',
    )
  }
  if (value.length > 0 && !hasTools) {
    ctx.add(
      ERROR_CODES.RULE_SHAPE,
      '声明了规则就必须至少有一个工具：规则在本模块工具被调用时执行，授权也按工具判定',
      file,
      'rules',
    )
  }
  const ids = new Set<string>()
  const rules: RuleDeclaration[] = []
  value.forEach((raw, index) => {
    const field = `rules[${index}]`
    const result = readRuleDeclaration(raw, ids, declarations, field, emit, collections === undefined ? {} : { collections })
    for (const problem of result.problems) {
      ctx.add(problem.code, problem.message, file, problem.field ?? field)
    }
    if (result.rule !== undefined) rules.push(result.rule)
  })
  return rules
}

/** toolLimits（#54）：包只能降低硬上限；非法值报错并保留硬上限（fail-closed）。 */
function validateToolLimits(value: unknown, file: string, ctx: Ctx): ToolLimits | undefined {
  const result = readToolLimits(value, 'toolLimits')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'toolLimits')
  }
  return result.limits
}

/** ruleLimits：包只能降低硬上限；非法值报错并保留硬上限（fail-closed）。 */
function validateRuleLimits(value: unknown, file: string, ctx: Ctx): RuleLimits | undefined {
  const result = readRuleLimits(value, 'ruleLimits')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'ruleLimits')
  }
  return result.limits
}

/** machine（#58）：图校验结果进模块；有问题的机器整台丢弃并逐个报错（fail-closed）。 */
function validateMachine(
  value: unknown,
  file: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  emit: RuleEmitContext,
  ctx: Ctx,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): MachineDeclaration | undefined {
  if (value === undefined) return undefined
  const result = readMachineDeclaration(value, declarations, 'machine', emit, collections)
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'machine')
  }
  return result.machine
}

/** machineLimits：与 ruleLimits 同一份判定，只能降低。 */
function validateMachineLimits(value: unknown, file: string, ctx: Ctx): RuleLimits | undefined {
  const result = readMachineLimits(value, 'machineLimits')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'machineLimits')
  }
  return result.limits
}

/** timeLimits（#59）：包只能降低硬上限；非法值报错并保留硬上限（fail-closed）。 */
function validateTimeLimits(value: unknown, file: string, ctx: Ctx): Partial<TimeLimits> | undefined {
  const result = readTimeLimits(value, 'timeLimits')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'timeLimits')
  }
  return result.limits
}

/**
 * timeRules（#59）：每天/每周/间隔/冷却/进入状态后多久。
 * 规则只产生意图，不执行动作；文本与去重键都按模块的有效上限校验。
 */
function validateTimeRules(
  value: unknown,
  file: string,
  declarations: ReadonlyMap<string, StateDeclaration>,
  limits: TimeLimits,
  ctx: Ctx,
): TimeRule[] | undefined {
  if (value === undefined) return undefined
  const result = readTimeRules(value, declarations, limits, 'timeRules')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'timeRules')
  }
  return result.rules
}

/**
 * 时间规则的授权载体：意图必须由一个声明了 proactive 权限的工具承载
 * （B 级、启用期范围），不新增授权路径。没有这样的工具就不接受 timeRules。
 */
function validateTimeAuthorization(
  timeRules: readonly TimeRule[] | undefined,
  tools: readonly ModuleTool[],
  file: string,
  ctx: Ctx,
): void {
  if (timeRules === undefined || timeRules.length === 0) return
  const canEnqueue = tools.some((tool) =>
    tool.permissions.some((permission) => permission.startsWith('proactive.')),
  )
  if (canEnqueue) return
  ctx.add(
    ERROR_CODES.TIME_RULE,
    '声明了 timeRules 就必须至少有一个声明 proactive 权限的工具（如 builtin.proactive_intent）：' +
      '意图要经主动联系调度器登记，授权仍按工具判定。',
    file,
    'timeRules',
  )
}

/**
 * 保留名判定（#58）：机器状态只由机器解释器写。
 * 作者规则（条件与动作）、声明式工具动作、事件处理器内联动作与迁移动作都不能读写它；
 * UI 状态绑定与工具结果模板是只读展示，允许引用。
 */
function checkMachineReserved(
  file: string,
  machine: MachineDeclaration,
  rules: readonly RuleDeclaration[],
  tools: readonly ModuleTool[],
  handlers: readonly EventHandlerDeclaration[],
  ctx: Ctx,
): void {
  const stateName = machineStateName(machine.id)
  const reject = (field: string, why: string): void => {
    ctx.add(
      ERROR_CODES.MACHINE_RESERVED,
      `${stateName} 属于状态机 ${machine.id}，只由机器解释器维护：${why}`,
      file,
      field,
    )
  }
  const checkActions = (actions: readonly RuleAction[], field: string): void => {
    actions.forEach((action, index) => {
      if (action.type === 'expression') {
        for (const name of expressionStateRefs(action.text)) {
          if (name === stateName) reject(`${field}[${index}]`, '表达不能引用它')
        }
        return
      }
      if (action.type === 'emit') return
      if (action.type === 'collection') {
        // 集合动作的值规格不能读机器状态：它同样是作者动作，不是只读展示。
        const specs = [
          action.id,
          action.cursor,
          action.limit,
          ...Object.values(action.value ?? {}),
        ]
        for (const spec of specs) {
          if (spec === undefined) continue
          if (typeof spec === 'object' && !Array.isArray(spec) && 'state' in spec && spec.state === stateName) {
            reject(`${field}[${index}]`, '集合动作不能引用它')
          }
          if (typeof spec === 'object' && !Array.isArray(spec) && 'template' in spec) {
            for (const name of expressionStateRefs(spec.template)) {
              if (name === stateName) reject(`${field}[${index}]`, '集合动作不能引用它')
            }
          }
        }
        return
      }
      if (action.state === stateName) reject(`${field}[${index}]`, '作者动作不能读写它')
    })
  }
  const checkCondition = (operand: RuleOperand | undefined, field: string): void => {
    if (operand === undefined) return
    for (const name of ruleStateRefs(operand)) {
      if (name === stateName) reject(field, '规则条件不能引用它')
    }
  }
  rules.forEach((rule, index) => {
    checkCondition(rule.when, `rules[${index}].when`)
    rule.unless.forEach((operand, unlessIndex) =>
      checkCondition(operand, `rules[${index}].unless[${unlessIndex}]`),
    )
    checkActions(rule.actions, `rules[${index}].actions`)
  })
  tools.forEach((tool, index) => {
    if (isDeclarativeTool(tool)) checkActions(tool.actions, `tools[${index}].actions`)
    else if (tool.runState?.access === 'update' && tool.runState.name === stateName) {
      reject(`tools[${index}].runState`, 'runState update 不能直接替换它（只由机器迁移写入）')
    }
  })
  handlers.forEach((handler, index) => {
    checkActions(handler.actions, `events.on[${index}].actions`)
  })
  machine.transitions.forEach((transition, index) => {
    checkActions(transition.actions, `machine.transitions[${index}].actions`)
  })
}

/** 事件上限（#57）：包只能降低硬上限；非法值报错并保留硬上限（fail-closed）。 */
function validateEventLimits(value: unknown, file: string, ctx: Ctx): EventLimits | undefined {
  const result = readEventLimits(value, 'eventLimits')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'eventLimits')
  }
  return result.limits
}

/**
 * events.emit（#57）：模块可以发出的事件与封闭字段集。
 * 事件名以本模块 id 开头、跨模块唯一、禁用宿主保留名；非法声明整条丢弃并逐个报错。
 */
function validateEventEmits(
  value: unknown,
  moduleId: string,
  names: Set<string>,
  file: string,
  ctx: Ctx,
): EventEmitDeclaration[] {
  if (value === undefined) return []
  if (!isRecord(value)) {
    ctx.add(ERROR_CODES.EVENT_SHAPE, 'events 必须是对象（没有事件就省略）', file, 'events')
    return []
  }
  for (const key of Object.keys(value).sort()) {
    if (key !== 'emit' && key !== 'on') {
      ctx.add(ERROR_CODES.EVENT_SHAPE, `events 不支持字段 ${key}`, file, 'events')
    }
  }
  const raw = value['emit']
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    ctx.add(ERROR_CODES.EVENT_SHAPE, 'events.emit 必须是数组', file, 'events.emit')
    return []
  }
  if (raw.length > EVENT_MAX_PER_MODULE) {
    ctx.add(
      ERROR_CODES.EVENT_SHAPE,
      `一个模块最多声明 ${EVENT_MAX_PER_MODULE} 个可发事件，现在有 ${raw.length} 个`,
      file,
      'events.emit',
    )
  }
  const emits: EventEmitDeclaration[] = []
  raw.forEach((item, index) => {
    const field = `events.emit[${index}]`
    const result = readEventEmit(item, moduleId, names, field)
    for (const problem of result.problems) {
      ctx.add(problem.code, problem.message, file, problem.field ?? field)
    }
    if (result.declaration !== undefined) emits.push(result.declaration)
  })
  return emits
}

/**
 * events.on（#57）：事件处理器。必须在规则读完以后调用（它引用规则 id）；
 * 事件名是否由本包声明由调用方在全部模块读完后统一核对。
 */
function validateEventHandlers(
  value: unknown,
  ruleIds: ReadonlySet<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  emit: RuleEmitContext,
  file: string,
  ctx: Ctx,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): EventHandlerDeclaration[] {
  if (!isRecord(value) || value['on'] === undefined) return []
  const raw = value['on']
  if (!Array.isArray(raw)) {
    ctx.add(ERROR_CODES.EVENT_HANDLER, 'events.on 必须是数组', file, 'events.on')
    return []
  }
  if (raw.length > EVENT_MAX_HANDLERS_PER_MODULE) {
    ctx.add(
      ERROR_CODES.EVENT_HANDLER,
      `一个模块最多声明 ${EVENT_MAX_HANDLERS_PER_MODULE} 个事件处理器，现在有 ${raw.length} 个`,
      file,
      'events.on',
    )
  }
  const handlers: EventHandlerDeclaration[] = []
  const seen = new Set<string>()
  raw.forEach((item, index) => {
    const field = `events.on[${index}]`
    const result = readEventHandler(item, ruleIds, declarations, emit, field, collections)
    for (const problem of result.problems) {
      ctx.add(problem.code, problem.message, file, problem.field ?? field)
    }
    if (result.handler === undefined) return
    if (seen.has(result.handler.event)) {
      ctx.add(
        ERROR_CODES.EVENT_HANDLER,
        `同一模块对同一事件只能有一个处理器：${result.handler.event}`,
        file,
        field,
      )
      return
    }
    seen.add(result.handler.event)
    handlers.push(result.handler)
  })
  return handlers
}

/** uiLimits（#55）：包只能降低硬上限；非法值报错并保留硬上限（fail-closed）。 */
function validateUiLimits(value: unknown, file: string, ctx: Ctx): UiLimits | undefined {
  const result = readUiLimits(value, 'uiLimits')
  for (const problem of result.problems) {
    ctx.add(problem.code, problem.message, file, problem.field ?? 'uiLimits')
  }
  return result.limits
}

/** 提示词模板里的 {{panel.key}} 必须在该模块的 reads 里声明。 */
function validatePanelPlaceholders(
  files: ReadonlyMap<string, string>,
  prompt: string,
  reads: readonly string[],
  file: string,
  ctx: Ctx,
): void {
  const text = files.get(prompt)
  if (text === undefined) return
  for (const match of text.matchAll(/\{\{\s*panel\.([A-Za-z0-9_.-]+)\s*\}\}/g)) {
    const key = match[1] ?? ''
    if (!reads.includes(key)) {
      ctx.add(
        ERROR_CODES.READS_KEY,
        `提示词引用了 {{panel.${key}}}，但模块没有在 reads 里声明它`,
        file,
        'reads',
      )
    }
  }
}

/** 包根的可选文件引用：字段缺省时返回 undefined，写了就必须是存在的包内路径。 */
function resolveOptionalRef(
  raw: unknown,
  files: Map<string, string>,
  ctx: Ctx,
  owner: string,
  field: string,
): string | undefined {
  if (raw === undefined) return undefined;
  return resolveRef(raw, files, ctx, owner, field, ERROR_CODES.ROOT_FIELD)
}

/**
 * 包根声明的代码 / 脚本 / UI 文件列表。
 * 列表里的每一项都必须是存在的包内路径、类别正确、不重复；类别不对的报对应错误码。
 */
function resolveDeclaredFiles(
  raw: unknown,
  field: 'code' | 'scripts' | 'ui',
  expected: FileKind,
  files: Map<string, string>,
  ctx: Ctx,
): Set<string> {
  const out = new Set<string>()
  if (raw === undefined) return out
  if (!isStringArray(raw)) {
    ctx.add(ERROR_CODES.ROOT_FIELD, `${field} 必须是路径字符串数组`, ROOT_FILE, field)
    return out
  }
  const code = field === 'ui' ? ERROR_CODES.UI_DECL : ERROR_CODES.CODE_DECL
  for (const ref of raw) {
    const path = resolveRef(ref, files, ctx, ROOT_FILE, field, ERROR_CODES.ROOT_FIELD)
    if (path === undefined) continue
    if (out.has(path)) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field} 里有重复路径：${path}`, ROOT_FILE, field)
      continue
    }
    const kind = classifyFile(path, files.get(path))
    if (kind !== expected) {
      ctx.add(code, `${field} 里的 ${path} 是 ${kind} 文件，应为 ${expected}`, ROOT_FILE, field)
      continue
    }
    out.add(path)
  }
  return out
}

/**
 * 包根的模板声明（版柜）。可选：读不到就当没有，不猜。
 *
 * 静态闸五条：名字合包 id 规则且不占内置名；version 是 semver；files 是非空路径数组、
 * 全部落在包内、去重、在上限内；每份文件的 classifyFile 必须是 data——带代码 / 脚本 /
 * 界面 / 二进制 / 未知扩展名的就不是模板，是包，走既有受审代码路径。
 * 指纹算声明的整份文件集合，不算声明本身。全程只读，不执行包内任何内容。
 */
function readRootTemplates(
  raw: unknown,
  files: Map<string, string>,
  ctx: Ctx,
): TemplateDeclaration[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    ctx.add(ERROR_CODES.ROOT_FIELD, 'templates 必须是声明数组', ROOT_FILE, 'templates')
    return []
  }
  if (raw.length > MAX_TEMPLATES) {
    ctx.add(ERROR_CODES.ROOT_FIELD, `templates 最多 ${MAX_TEMPLATES} 块版`, ROOT_FILE, 'templates')
    return []
  }
  const out: TemplateDeclaration[] = []
  const names = new Set<string>()
  for (const [index, item] of raw.entries()) {
    const field = `templates[${index}]`
    if (!isRecord(item)) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field} 必须是对象`, ROOT_FILE, field)
      continue
    }
    const extra = Object.keys(item).filter((key) => !['name', 'version', 'files'].includes(key))
    if (extra.length > 0) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field} 不接受字段：${extra.join('、')}`, ROOT_FILE, field)
      continue
    }
    const name = item['name']
    if (typeof name !== 'string' || !PACK_ID_PATTERN.test(name)) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.name 必须是 1–64 位小写字母、数字、点、下划线或连字符`, ROOT_FILE, `${field}.name`)
      continue
    }
    if (isBuiltinTemplateName(name)) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.name 不能用内置版名：${name} 随工坊分发，不可覆盖`, ROOT_FILE, `${field}.name`)
      continue
    }
    if (names.has(name)) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.name 重复：${name}`, ROOT_FILE, `${field}.name`)
      continue
    }
    if (!isTemplateVersion(item['version'])) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.version 必须是 semver（如 0.1.0）`, ROOT_FILE, `${field}.version`)
      continue
    }
    const declared = item['files']
    if (!isStringArray(declared) || declared.length === 0) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.files 必须是非空的路径数组`, ROOT_FILE, `${field}.files`)
      continue
    }
    if (declared.length > MAX_FILES) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.files 最多 ${MAX_FILES} 个文件`, ROOT_FILE, `${field}.files`)
      continue
    }
    const paths = new Set<string>()
    let bad = false
    for (const ref of declared) {
      const path = resolveRef(ref, files, ctx, ROOT_FILE, `${field}.files`, ERROR_CODES.ROOT_FIELD)
      if (path === undefined) {
        bad = true
        continue
      }
      if (paths.has(path)) {
        ctx.add(ERROR_CODES.ROOT_FIELD, `${field}.files 里有重复路径：${path}`, ROOT_FILE, `${field}.files`)
        bad = true
        continue
      }
      const kind = classifyFile(path, files.get(path))
      if (kind !== 'data') {
        ctx.add(
          ERROR_CODES.ROOT_FIELD,
          `${field}.files 里的 ${path} 是 ${kind} 文件；模板只能带 data 文件，带代码的走包的受审路径`,
          ROOT_FILE,
          `${field}.files`,
        )
        bad = true
        continue
      }
      paths.add(path)
    }
    if (bad || paths.size === 0) continue
    const ordered = [...paths].sort()
    names.add(name)
    out.push({
      name,
      version: item['version'] as string,
      files: ordered,
      fingerprint: templateFingerprint(ordered.map((path) => ({ path, text: files.get(path) ?? '' }))),
    })
  }
  return out
}

/**
 * 包根元信息（author / credits / license / homepage）。
 * 与 bundle 的 packMeta 用同一张字段表：author / credits 认字符串或非空字符串数组，
 * license / homepage 只认字符串；每项不超过上限、数组有项数上限。
 * 数组去重保序后带回；不合法的写法报 E_ROOT_FIELD，不悄悄丢掉。
 * 空字符串与空值（`author:` / `author: ""`）当作未声明：模板用它占位，不冒充一个名字。
 */
function readRootMeta(root: Record<string, unknown>, ctx: Ctx): PackMeta {
  const meta: { -readonly [K in keyof PackMeta]: PackMeta[K] } = {}
  for (const field of PACK_META_FIELDS) {
    const raw = root[field.key]
    if (raw === undefined || raw === null) continue
    const key = field.key

    const acceptText = (value: string): void => {
      const text = value.trim()
      if (text === '') return
      if (metaTextLength(text) > PACK_META_ITEM_MAX) {
        ctx.add(ERROR_CODES.ROOT_FIELD, `${key} 超过 ${PACK_META_ITEM_MAX} 字符上限`, ROOT_FILE, key)
        return
      }
      Object.assign(meta, { [key]: text })
    }

    if (field.kind === 'text' || typeof raw === 'string') {
      if (typeof raw !== 'string') {
        ctx.add(
          ERROR_CODES.ROOT_FIELD,
          `${key} 必须是字符串（${field.kind === 'text' ? '只认单值' : '也可以是字符串数组'}）`,
          ROOT_FILE,
          key,
        )
        continue
      }
      acceptText(raw)
      continue
    }
    if (!Array.isArray(raw)) {
      ctx.add(ERROR_CODES.ROOT_FIELD, `${key} 必须是非空字符串或非空字符串数组`, ROOT_FILE, key)
      continue
    }
    if (raw.length === 0) {
      // 空数组不算声明：与「没写」同义，不报错（bundle 的规范形状不写空数组）。
      continue
    }
    if (raw.length > PACK_META_LIST_MAX) {
      ctx.add(
        ERROR_CODES.ROOT_FIELD,
        `${key} 最多 ${PACK_META_LIST_MAX} 项，现在有 ${raw.length} 项`,
        ROOT_FILE,
        key,
      )
      continue
    }
    const items: string[] = []
    let problem: string | undefined
    for (const item of raw) {
      if (typeof item !== 'string' || item.trim() === '') {
        problem = `${key} 的每一项都必须是非空字符串`
        break
      }
      if (metaTextLength(item.trim()) > PACK_META_ITEM_MAX) {
        problem = `${key} 的每一项都不能超过 ${PACK_META_ITEM_MAX} 字符`
        break
      }
      items.push(item.trim())
    }
    if (problem !== undefined) {
      ctx.add(ERROR_CODES.ROOT_FIELD, problem, ROOT_FILE, key)
      continue
    }
    Object.assign(meta, { [key]: dedupeStrings(items) })
  }
  return meta
}

/**
 * 派生记录（#62）：playbook.yaml 的可选字段 derived。
 * 形状与上限由共享的 derivation.ts 定义；不合法逐条报 E_ROOT_FIELD，不悄悄丢弃。
 * 记录只说明来源，不引用任何旁车文件，也不改变 bundle 的固定形状。
 */
function readRootDerivation(root: Record<string, unknown>, ctx: Ctx): DerivationRecord | undefined {
  const raw = root['derived']
  if (raw === undefined || raw === null) return undefined
  const read = readDerivation(raw)
  if (!read.ok) {
    for (const problem of read.problems) {
      ctx.add(ERROR_CODES.ROOT_FIELD, problem.message, ROOT_FILE, problem.field)
    }
    return undefined
  }
  return read.record
}

function validateRoot(files: Map<string, string>, ctx: Ctx): RootInfo | undefined {
  if (!files.has(ROOT_FILE)) {
    ctx.add(ERROR_CODES.ROOT_MISSING, `包根必须有 ${ROOT_FILE}`, ROOT_FILE)
    return undefined
  }
  const parsed = readYaml(files, ROOT_FILE, ctx)
  if (!parsed || !isRecord(parsed.value)) {
    ctx.add(ERROR_CODES.ROOT_SHAPE, `${ROOT_FILE} 必须是对象`, ROOT_FILE)
    return undefined
  }

  // 清单格式版本先于根清单形状校验（文件收集与 YAML 解析之后）：已退役或未受支持的版本只报版本错误，不按当前形状逐字段报错。
  const root = parsed.value
  const schemaVersion = root.schemaVersion
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    ctx.add(ERROR_CODES.ROOT_FIELD, 'schemaVersion 必须是正整数', ROOT_FILE, 'schemaVersion')
    return undefined
  }
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(schemaVersion)) {
    const versionLabel =
      typeof root.version === 'string' && root.version !== '' ? root.version : '未知版本'
    if (schemaVersion < SCHEMA_VERSION) {
      ctx.add(
        ERROR_CODES.VERSION_SCHEMA,
        `清单格式第 ${schemaVersion} 版已退役；当前人味只支持清单格式第 ${SCHEMA_VERSION} 版（World API ${SUPPORTED_HOST_APIS.join('/')}）。包 ${versionLabel} 请升级到第 ${SCHEMA_VERSION} 版。`,
        ROOT_FILE,
        'schemaVersion',
      )
    } else {
      ctx.add(
        ERROR_CODES.VERSION_SCHEMA,
        `包 ${versionLabel} 按清单格式 ${schemaVersion} 写的，当前人味支持 ${SCHEMA_VERSION}（World API ${SUPPORTED_HOST_APIS.join('/')}）。先升级人味。`,
        ROOT_FILE,
        'schemaVersion',
      )
    }
    return undefined
  }

  const versionLabel =
    typeof root.version === 'string' && root.version !== '' ? root.version : '未知版本'

  // 宿主版本先于字段检查：未来版本或旧宿主不支持的包，先提示升级，不按当前字段表建议改拼写。
  if (!hostApiSupported(root.hostApi)) {
    ctx.add(
      ERROR_CODES.VERSION_HOST,
      `包 ${versionLabel} 要求 World API ${JSON.stringify(root.hostApi)}，当前支持 ${SUPPORTED_HOST_APIS.join('、')}（清单格式 ${SCHEMA_VERSION}）。请升级人味或改包。`,
      ROOT_FILE,
      'hostApi',
    )
  }

  checkFields(root, 'root', ROOT_FILE, ctx.issues)
  checkNotes(parsed.doc, root, ROOT_FILE, ctx.issues, parsed.text)
  if (typeof root.id !== 'string' || !PACK_ID_PATTERN.test(root.id)) {
    ctx.add(ERROR_CODES.ID_PATTERN, 'id 必须是 1–64 位小写字母、数字、点、下划线或连字符，且以字母或数字开头', ROOT_FILE, 'id')
  }

  const version = typeof root.version === 'string' ? root.version : ''
  if (!SEMVER_PATTERN.test(version)) {
    ctx.add(ERROR_CODES.VERSION_PACK, 'version 必须是 semver（如 0.1.0）', ROOT_FILE, 'version')
  }

  const modulePaths: string[] = []
  if (!isStringArray(root.modules) || root.modules.length === 0) {
    ctx.add(ERROR_CODES.ROOT_FIELD, 'modules 必须是非空的路径数组', ROOT_FILE, 'modules')
  } else {
    for (const ref of root.modules) {
      const path = resolveRef(ref, files, ctx, ROOT_FILE, 'modules', ERROR_CODES.ROOT_FIELD)
      if (path !== undefined && !modulePaths.includes(path)) modulePaths.push(path)
    }
  }

  const panelKeys = new Set<string>()
  const panelTypes = new Map<string, string>()
  let panelPath: string | undefined
  if (root.panel !== undefined) {
    panelPath = resolveRef(root.panel, files, ctx, ROOT_FILE, 'panel', ERROR_CODES.ROOT_FIELD)
    if (panelPath !== undefined) {
      const panel = validatePanel(files, panelPath, ctx)
      for (const key of panel.keys) panelKeys.add(key)
      for (const [key, type] of panel.types) panelTypes.set(key, type)
    }
  }

  // 用例方言是包自身的属性：根清单声明，缺省封闭语法；校验器与所有调用方都不再覆盖它。
  let testsSyntax: TestCaseSyntax = DEFAULT_TEST_CASE_SYNTAX
  if (root.testsSyntax !== undefined) {
    if (isTestCaseSyntax(root.testsSyntax)) {
      testsSyntax = root.testsSyntax
    } else {
      ctx.add(
        ERROR_CODES.ROOT_FIELD,
        `testsSyntax 只能是 ${TEST_CASE_SYNTAXES.join(' 或 ')}，现在是 ${JSON.stringify(root.testsSyntax)}`,
        ROOT_FILE,
        'testsSyntax',
      )
    }
  }

  let testsPath: string | undefined
  if (root.tests !== undefined) {
    testsPath = resolveRef(root.tests, files, ctx, ROOT_FILE, 'tests', ERROR_CODES.ROOT_FIELD)
    if (testsPath !== undefined) validateTestCases(files, testsPath, ctx, testsSyntax)
  }

  const alwaysPath = resolveOptionalRef(root.always, files, ctx, ROOT_FILE, 'always')

  // 基础语感：与 always 同样是可选的包内文件引用；只在壳按面板偏好取用时读取。
  const stylePath = resolveOptionalRef(root.style, files, ctx, ROOT_FILE, 'style')

  // 受审代码 / 脚本 / 沙箱 UI：根清单显式列出，包内不得有未声明的可执行或 UI 内容。
  const codeFiles = resolveDeclaredFiles(root.code, 'code', 'code', files, ctx)
  const scriptFiles = resolveDeclaredFiles(root.scripts, 'scripts', 'script', files, ctx)
  const uiFiles = resolveDeclaredFiles(root.ui, 'ui', 'ui', files, ctx)

  // 包元信息：author / credits 可以是字符串或字符串数组（去重），license / homepage 只认字符串。
  const meta = readRootMeta(root, ctx)

  // 模板版柜的声明：可选根键，只读校验，指纹算整份文件集合。
  const templates = readRootTemplates(root.templates, files, ctx)

  // 派生记录（#62）：只作为根清单的可选字段，不塞进 packMeta，也不改 bundle 形状。
  const derived = readRootDerivation(root, ctx)
  if (derived !== undefined && typeof root.id === 'string' && derived.parent.id === root.id) {
    ctx.add(
      ERROR_CODES.ROOT_FIELD,
      `派生记录的父包 id 不能与包自己的 id 相同（${root.id}）：同 id 会被替换/升级规则接管，成品必须用独立包 id`,
      ROOT_FILE,
      'derived.parent.id',
    )
  }

  const playbook: Playbook = {
    id: typeof root.id === 'string' ? root.id : '',
    version: versionLabel,
    schemaVersion,
    hostApi: root.hostApi as HostApi,
    modules: modulePaths,
    ...(panelPath === undefined ? {} : { panel: panelPath }),
    ...(testsPath === undefined ? {} : { tests: testsPath }),
    ...(alwaysPath === undefined ? {} : { always: alwaysPath }),
    ...(stylePath === undefined ? {} : { style: stylePath }),
    ...(codeFiles.size === 0 ? {} : { code: [...codeFiles] }),
    ...(scriptFiles.size === 0 ? {} : { scripts: [...scriptFiles] }),
    ...(uiFiles.size === 0 ? {} : { ui: [...uiFiles] }),
    ...meta,
    ...(derived === undefined ? {} : { derived }),
    ...(templates.length === 0 ? {} : { templates }),
    testsSyntax,
  }
  return {
    playbook,
    modulePaths,
    panelKeys,
    panelTypes,
    panelPath,
    panelDefaultsMap: panelDefaults(files, panelPath),
    codeFiles,
    scriptFiles,
    uiFiles,
  }
}

export function validatePack(source: PackSource, options: ValidateOptions): ValidationResult {
  const ctx = createCtx()
  const files = collectFiles(source, ctx)
  const root = validateRoot(files, ctx)
  if (root === undefined) {
    return { ok: false, issues: ctx.issues }
  }
  // 代码 / 脚本 / UI 必须由根清单显式声明：允许它们进包不等于允许悄悄进包。
  for (const [kind, declared, field] of [
    ['code', root.codeFiles, 'code'],
    ['script', root.scriptFiles, 'scripts'],
    ['ui', root.uiFiles, 'ui'],
  ] as const) {
    for (const path of pathsOfKind(files, kind)) {
      if (declared.has(path)) continue
      ctx.add(
        kind === 'ui' ? ERROR_CODES.UI_DECL : ERROR_CODES.CODE_DECL,
        `${path} 是 ${kind} 文件，但根清单没有在 ${field} 里声明`,
        path,
      )
    }
  }
  const modules = validateModules(files, root, options.implementations, ctx)
  if (ctx.issues.length > 0) {
    return { ok: false, issues: ctx.issues }
  }
  return { ok: true, playbook: root.playbook, modules }
}
