/**
 * 表单模型：把 Playbook 的 YAML 文档读成「分组字段」，并把改动写回原文档。
 *
 * 两条铁律：
 * - 字段表从共享 schema 的常量派生（触发词表、注入通道、包元信息字段表、id / 版本正则…），
 *   不另写一份词表；validate.ts 里新出现的顶层键由测试抓出来（加字段不会静默丢）。
 * - 往返用 yaml 的 Document API：只改被编辑的节点，注释、键序与未知字段原样保留；
 *   写回后再解析一遍逐项核对，防止静默丢字段。
 *
 * 本文件不碰文件系统，也不执行包内内容：World 进程与任何纯 TS 调用方共用。
 */
import { isMap, isNode, isScalar, isSeq, parseDocument } from 'yaml'
import { INJECTION_CHANNELS, MAX_FILES, MAX_FILE_BYTES, PACK_ID_PATTERN, PANEL_KEY_PATTERN, ROOT_FILE, SCHEMA_VERSION, SEMVER_PATTERN, TRIGGER_VOCABULARY, WORLD_API } from './constants.ts'
import { sha256Hex, sortBundleFiles } from './hash.ts'
import { utf8Length } from './measure.ts'
import { hasAliasCycle, writeEditedYaml } from './yaml-write.ts'
import { PACK_META_FIELDS, PACK_META_ITEM_MAX, PACK_META_LIST_MAX } from './meta.ts'
import type { PackMeta } from './meta.ts'
import { normalizePath, validatePack } from './validate.ts'
import type { PackFile, ValidateOptions, ValidationIssue } from './types.ts'

/* ── 错误码与问题形状 ───────────────────────────────────────────── */

/** 表单层的稳定错误码：调用方按码分支，不按 reason 文案分支。 */
export const FORM_ERROR_CODES = {
  /** YAML 解析失败。 */
  YAML: 'E_FORM_YAML',
  /** 同一映射里出现重复键。 */
  DUP_KEY: 'E_FORM_DUP_KEY',
  /** 文本或改动数超过上限（含别名展开上限）。 */
  LIMIT: 'E_FORM_LIMIT',
  /** 文件路径或字段路径不合法。 */
  PATH: 'E_FORM_PATH',
  /** 字段表里没有这个字段，或普通模式不覆盖它。 */
  UNKNOWN_FIELD: 'E_FORM_UNKNOWN_FIELD',
  /** 值的类型不对。 */
  TYPE: 'E_FORM_TYPE',
  /** 值不在封闭取值里。 */
  ENUM: 'E_FORM_ENUM',
  /** 必填字段为空。 */
  REQUIRED: 'E_FORM_REQUIRED',
  /** 值不匹配字段格式。 */
  PATTERN: 'E_FORM_PATTERN',
  /** 数值越界。 */
  RANGE: 'E_FORM_RANGE',
  /** 文本超长。 */
  LENGTH: 'E_FORM_LENGTH',
  /** 列表项数不足 / 超出，或某项非法。 */
  ITEMS: 'E_FORM_ITEMS',
} as const
export type FormErrorCode = (typeof FORM_ERROR_CODES)[keyof typeof FORM_ERROR_CODES]

/** 一处字段级问题：码 + 人话原因 + 定位。 */
export interface FormProblem {
  readonly code: FormErrorCode
  readonly reason: string
  readonly file?: string
  readonly field?: string
}

/* ── 字段值与字段表 ─────────────────────────────────────────────── */

/** 表单字段的取值：YAML 标量或字符串列表。复杂结构留给进阶模式。 */
export type FormValue = string | number | boolean | readonly string[]

/** 普通模式支持编辑的控件类型。 */
export const FORM_FIELD_TYPES = ['text', 'textarea', 'number', 'boolean', 'enum', 'list'] as const
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number]

/** 一个字段的声明：控件类型、默认值、封闭取值与形状约束。 */
export interface FormFieldSpec {
  /** 文档内的顶层键（点分路径留给以后）。 */
  readonly key: string
  readonly label: string
  readonly description: string
  readonly type: FormFieldType
  /** 键必须存在且非空。 */
  readonly required: boolean
  /** 普通模式是否覆盖；false 只读显示，编辑留给进阶模式。 */
  readonly covered: boolean
  readonly default?: FormValue
  readonly enumValues?: readonly string[]
  /** 列表每一项的封闭取值。 */
  readonly itemEnum?: readonly string[]
  /** 列表每一项要匹配的正则源文本。 */
  readonly itemPattern?: string
  readonly placeholder?: string
  /** 正则源文本；客户端不解释，校验在共享包。 */
  readonly pattern?: string
  /** 字符串是包内相对路径：按 normalizePath 校验。 */
  readonly path?: boolean
  /** 列表项是包内相对路径。 */
  readonly itemPath?: boolean
  readonly min?: number
  readonly max?: number
  readonly minItems?: number
  readonly maxItems?: number
  readonly maxLength?: number
  /** 列表只有一个元素时写成标量（author / credits 的常见写法）。 */
  readonly collapseSingle?: boolean
  readonly integer?: boolean
  /** 文本字段接受数字并按字符串显示（hostApi 常写成 6）。 */
  readonly numericText?: boolean
}

/** 一组字段（UI 上的一个分区）。 */
export interface FormGroupSpec {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly fields: readonly FormFieldSpec[]
}

/** 一个文件的面单声明。 */
export interface FormSectionSpec {
  readonly kind: 'root' | 'module'
  readonly label: string
  readonly description: string
  readonly groups: readonly FormGroupSpec[]
}

type FieldInput = Omit<FormFieldSpec, 'required' | 'covered'> & {
  required?: boolean
  covered?: boolean
}

/** 声明一个字段；required / covered 缺省为 false / true。 */
const field = (input: FieldInput): FormFieldSpec => ({
  required: false,
  covered: true,
  ...input,
})

/** 包元信息字段表是唯一来源：共享包加一个元信息字段，表单自动多一个。 */
const META_DESCRIPTIONS: Record<keyof PackMeta, string> = {
  author: '包的作者（GitHub / FFA handle），字符串或字符串数组。',
  credits: '致谢名单，字符串或字符串数组；导出时工坊会归一到固定致谢之后。',
  homepage: '包的主页网址。',
  license: '许可证名称（如 MIT）。',
}

const META_FIELDS: readonly FormFieldSpec[] = PACK_META_FIELDS.map((meta) =>
  field({
    key: meta.key,
    label: meta.label,
    description: META_DESCRIPTIONS[meta.key],
    type: meta.kind === 'text-or-list' ? 'list' : 'text',
    maxLength: PACK_META_ITEM_MAX,
    ...(meta.kind === 'text-or-list'
      ? { maxItems: PACK_META_LIST_MAX, collapseSingle: true }
      : {}),
  }),
)

const ID_FIELD = field({
  key: 'id',
  label: '包 id',
  description: '小写字母、数字、点、下划线或连字符；以字母或数字开头，最长 64。',
  type: 'text',
  required: true,
  pattern: PACK_ID_PATTERN.source,
  maxLength: 64,
})

const VERSION_FIELD = field({
  key: 'version',
  label: '版本',
  description: 'semver，如 0.1.0。',
  type: 'text',
  required: true,
  pattern: SEMVER_PATTERN.source,
})

const SCHEMA_VERSION_FIELD = field({
  key: 'schemaVersion',
  label: '清单格式版本',
  description: `当前支持 ${SCHEMA_VERSION}；第 1 版已退役，更大的版本要先升级人味。`,
  type: 'number',
  required: true,
  default: SCHEMA_VERSION,
  min: SCHEMA_VERSION,
  integer: true,
})

const HOST_API_FIELD = field({
  key: 'hostApi',
  label: 'World API',
  description: `宿主契约档位：数字或范围字符串（如 ${WORLD_API}、>=${WORLD_API} <${WORLD_API + 1}）。`,
  type: 'text',
  required: true,
  default: WORLD_API,
  numericText: true,
  placeholder: `${WORLD_API} 或 >=${WORLD_API} <${WORLD_API + 1}`,
  pattern: '^\\s*(?:\\d+|>=\\s*\\d+(?:\\s*<\\s*\\d+)?)\\s*$',
})

const MODULES_FIELD = field({
  key: 'modules',
  label: '模块清单',
  description: '包内模块清单文件的相对路径，每行一个；至少一个。',
  type: 'list',
  required: true,
  itemPath: true,
  minItems: 1,
  maxItems: MAX_FILES,
})

const ROOT_PATH_FIELDS: readonly FormFieldSpec[] = [
  field({ key: 'panel', label: '面板字段文件', description: '面板字段声明的包内路径（可选）。', type: 'text', path: true }),
  field({ key: 'tests', label: '测试用例文件', description: 'tests/cases.yaml 之类；封闭语法由共享包解释（可选）。', type: 'text', path: true }),
  field({ key: 'always', label: '常驻提示词', description: '每轮都注入的固定提示词文件路径（可选）。', type: 'text', path: true }),
  field({ key: 'style', label: '基础语感文件', description: '包提供的内置表达风格文件路径（可选）。', type: 'text', path: true }),
]

const ROOT_CAPABILITY_FIELDS: readonly FormFieldSpec[] = [
  field({ key: 'code', label: '受审代码', description: '包内 .js/.mjs 代码文件，每行一个；必须显式声明。', type: 'list', itemPath: true, maxItems: MAX_FILES }),
  field({ key: 'scripts', label: '脚本文件', description: '包内 .sh/.ps1/.py 等脚本文件，每行一个；按脚本包处理。', type: 'list', itemPath: true, maxItems: MAX_FILES }),
  field({ key: 'ui', label: '沙箱 UI 文件', description: '包内 .html/.svg，只在 iframe 沙箱里显示，每行一个。', type: 'list', itemPath: true, maxItems: MAX_FILES }),
]

const TESTS_SYNTAX_FIELD = field({
  key: 'testsSyntax',
  label: '测试用例方言',
  description: 'closed = 封闭语法（默认）；legacy = 只查 id 的旧方言。',
  type: 'enum',
  enumValues: ['closed', 'legacy'],
})

const DERIVED_FIELD = field({
  key: 'derived',
  label: '派生记录',
  description: '父包 id、版本与元信息快照；由派生工具写入。',
  type: 'textarea',
  covered: false,
})

const TEMPLATES_FIELD = field({
  key: 'templates',
  label: '模板版柜声明',
  description: '这个包自带的起稿版，每块写 name、version 与 files；文件只能是 data，指纹由共享包算。登记在壳的「内容 › 模板版柜」。',
  type: 'textarea',
  covered: false,
})

/** 包根清单的表单声明。 */
export const ROOT_FORM_SECTION: FormSectionSpec = {
  kind: 'root',
  label: '包根清单（playbook.yaml）',
  description: '包的身份、结构与元信息。未覆盖的字段原样保留，只在进阶模式编辑。',
  groups: [
    {
      id: 'identity',
      label: '包身份',
      fields: [ID_FIELD, VERSION_FIELD, SCHEMA_VERSION_FIELD, HOST_API_FIELD],
    },
    {
      id: 'structure',
      label: '结构与引用',
      fields: [MODULES_FIELD, ...ROOT_PATH_FIELDS],
    },
    {
      id: 'capabilities',
      label: '代码与界面',
      description: '只有显式声明的代码 / 脚本 / UI 文件才能进包。',
      fields: ROOT_CAPABILITY_FIELDS,
    },
    {
      id: 'meta',
      label: '包元信息',
      fields: META_FIELDS,
    },
    {
      id: 'advanced',
      label: '进阶字段',
      fields: [TESTS_SYNTAX_FIELD, DERIVED_FIELD, TEMPLATES_FIELD],
    },
  ],
}

const MODULE_ID_FIELD = field({
  key: 'id',
  label: '模块 id',
  description: '小写字母、数字、点、下划线或连字符；在同一包内唯一。',
  type: 'text',
  required: true,
  pattern: PACK_ID_PATTERN.source,
  maxLength: 64,
})

const WHEN_FIELD = field({
  key: 'when',
  label: '触发条件',
  description: '触发词列表（全部满足）；每行一个。空列表不合法：恒真请用布尔树 { all: [] }（进阶模式）。',
  type: 'list',
  required: true,
  itemEnum: TRIGGER_VOCABULARY,
  minItems: 1,
})

const UNLESS_FIELD = field({
  key: 'unless',
  label: '排除条件',
  description: '出现这些触发词时不挂载；每行一个。',
  type: 'list',
  itemEnum: TRIGGER_VOCABULARY,
})

const INJECT_FIELD = field({
  key: 'inject',
  label: '注入通道',
  description: '至少一条；prompt 与通道内容如何投递由壳决定。',
  type: 'list',
  required: true,
  itemEnum: INJECTION_CHANNELS,
  minItems: 1,
})

/**
 * 模块清单里普通模式覆盖的字段与只读展示的进阶字段。
 * covered:false 的字段也会进模型（存在时列在「未覆盖字段」里），不会静默消失。
 */
const MODULE_ADVANCED_FIELDS: readonly FormFieldSpec[] = [
  field({ key: 'startup', label: '启动策略', description: '必启或可选默认开关：{ mode: required } 或 { mode: optional, defaultEnabled: true/false }。', type: 'textarea', covered: false }),
  field({ key: 'state', label: '声明式状态', description: '状态变量声明。', type: 'textarea', covered: false }),
  field({ key: 'collections', label: '数据集合', description: '表结构、操作与保留期。', type: 'textarea', covered: false }),
  field({ key: 'rules', label: '声明式规则', description: '条件命中时执行的动作序列。', type: 'textarea', covered: false }),
  field({ key: 'ruleLimits', label: '规则上限', description: '只能低于壳的硬上限。', type: 'textarea', covered: false }),
  field({ key: 'machine', label: '状态机', description: '初始状态、状态集合与迁移图。', type: 'textarea', covered: false }),
  field({ key: 'machineLimits', label: '状态机上限', description: '只能低于壳的硬上限。', type: 'textarea', covered: false }),
  field({ key: 'events', label: '模块事件', description: '能发与能收的事件。', type: 'textarea', covered: false }),
  field({ key: 'eventLimits', label: '事件上限', description: '只能低于壳的硬上限。', type: 'textarea', covered: false }),
  field({ key: 'timeRules', label: '时间规则', description: '每天 / 每周 / 间隔 / 冷却。', type: 'textarea', covered: false }),
  field({ key: 'timeLimits', label: '时间规则上限', description: '只能低于壳的硬上限。', type: 'textarea', covered: false }),
  field({ key: 'toolLimits', label: '工具上限', description: '只能低于壳的硬上限。', type: 'textarea', covered: false }),
  field({ key: 'recommendedTimeoutMs', label: '推荐运行时限（毫秒）', description: '作者建议的 pack.run 运行时限，只能缩短默认 10 秒；安装预览展示，不强制。', type: 'number', integer: true, covered: false }),
  field({ key: 'run', label: '运行模式', description: 'once = 一次调用一个执行环境；resident = 常驻实例（壳启动时建立并保留，停用/换包/崩溃即销毁，重启重新来）。不写时按启用检查里是否使用常驻能力（如注册计时器等）自动判定。', type: 'enum', enumValues: ['once', 'resident'], covered: false }),
  field({ key: 'network', label: '联网声明', description: '可选能力，默认阻断：主机允许清单与每主机用途（[{host, purpose}]）。需用户在授权面板显式允许。', type: 'textarea', covered: false }),
  field({ key: 'model', label: '模型代理', description: '可选能力，默认阻断：写 true 表示要经宿主模型端口调用；需用户在授权面板显式允许。', type: 'boolean', covered: false }),
  field({ key: 'tools', label: '工具条目', description: '实现绑定与声明式工具。', type: 'textarea', covered: false }),
  field({ key: 'uiView', label: '声明式 UI', description: '组件树。', type: 'textarea', covered: false }),
  field({ key: 'uiLimits', label: 'UI 上限', description: '只能低于壳的硬上限。', type: 'textarea', covered: false }),
]

/** 模块清单的表单声明。 */
export const MODULE_FORM_SECTION: FormSectionSpec = {
  kind: 'module',
  label: '模块清单（module.yaml）',
  description: '模块的身份、触发与注入。复杂声明（状态、规则、工具、事件、UI）留给进阶模式。',
  groups: [
    {
      id: 'identity',
      label: '模块身份',
      fields: [
        MODULE_ID_FIELD,
        field({ key: 'priority', label: '优先级', description: '整数；越大越先规划。', type: 'number', integer: true }),
        field({ key: 'conflictGroup', label: '冲突组', description: '同组模块同一轮只能挂一个。', type: 'text' }),
        field({ key: 'group', label: '同启停组', description: '同组模块共用一份开关意愿、同开同关；与互斥的冲突组不同。', type: 'text' }),
        field({ key: 'enabledBy', label: '启用开关', description: '面板字段键；它关闭时本模块不挂载。', type: 'text', pattern: PANEL_KEY_PATTERN.source }),
      ],
    },
    {
      id: 'trigger',
      label: '触发与注入',
      fields: [
        WHEN_FIELD,
        UNLESS_FIELD,
        INJECT_FIELD,
        field({ key: 'prompt', label: '提示词文件', description: '模块提示词的包内路径。', type: 'text', required: true, path: true }),
      ],
    },
    {
      id: 'bindings',
      label: '依赖与文件',
      fields: [
        field({ key: 'reads', label: '读取的面板键', description: '模块读取的面板字段键，每行一个。', type: 'list', itemPattern: PANEL_KEY_PATTERN.source }),
        field({ key: 'credentials', label: '凭据字段', description: '模块要读的凭据面板键（type=credential），每行一个；一个键只给一个模块。', type: 'list', itemPattern: PANEL_KEY_PATTERN.source }),
        field({ key: 'requires', label: '依赖模块', description: '必须先挂载的模块 id，每行一个。', type: 'list', itemPattern: PACK_ID_PATTERN.source }),
        field({ key: 'usesIfActive', label: '弱关联模块', description: '对方本轮已挂载时配合使用；不在时本模块照常挂载、不自动拉起，每行一个模块 id。', type: 'list', itemPattern: PACK_ID_PATTERN.source }),
        field({ key: 'code', label: '代码入口', description: '包内 .js/.mjs，必须在根清单 code 里声明。', type: 'text', path: true }),
        field({ key: 'ui', label: '沙箱 UI', description: '包内 .html/.svg，必须在根清单 ui 里声明。', type: 'text', path: true }),
        field({ key: 'uiScript', label: 'UI 脚本', description: '包内 .js/.mjs，必须在根清单 code 里声明。', type: 'text', path: true }),
      ],
    },
    {
      id: 'advanced',
      label: '进阶字段（未覆盖）',
      fields: MODULE_ADVANCED_FIELDS,
    },
  ],
}

/* ── 文件与字段定位 ─────────────────────────────────────────────── */

/** 模块清单的路径形状：modules 下任意深度的 module.yaml。 */
export const MODULE_FILE_PATTERN = /^modules\/(?:.*\/)?module\.ya?ml$/

/**
 * 根清单 modules 声明的模块清单路径。校验器按声明认模块，文件名不一定叫
 * module.yaml；编辑面必须跟着声明走，否则会出现「表单说能改、写回说不认识」。
 */
export function declaredModulePaths(files: readonly PackFile[]): string[] {
  const root = files.find((file) => file.path === ROOT_FILE)
  if (root === undefined) return []
  const parsed = parseFormDocument(root.path, root.text)
  if (!parsed.ok) return []
  const read = documentRecord(parsed.doc, root.path)
  if (!read.ok) return []
  const modules = read.record['modules']
  if (!Array.isArray(modules)) return []
  const paths: string[] = []
  for (const item of modules) {
    if (typeof item !== 'string') continue
    const normalized = normalizePath(item)
    if (normalized.ok && !paths.includes(normalized.path)) paths.push(normalized.path)
  }
  return paths
}

/** 是不是模块清单：按文件名形状，或根清单确实声明了它。 */
export function isModuleFile(file: string, declared: readonly string[] = []): boolean {
  return MODULE_FILE_PATTERN.test(file) || declared.includes(file)
}

/** 一个文件适用的表单声明；不是包根或模块清单时返回 undefined。 */
export function formSectionSpec(
  file: string,
  declared: readonly string[] = [],
): FormSectionSpec | undefined {
  if (file === ROOT_FILE) return ROOT_FORM_SECTION
  return isModuleFile(file, declared) ? MODULE_FORM_SECTION : undefined
}

/** 字段表里的一项；文件或字段不认识时返回 undefined。 */
export function formFieldSpec(
  file: string,
  key: string,
  declared: readonly string[] = [],
): FormFieldSpec | undefined {
  const section = formSectionSpec(file, declared)
  if (section === undefined) return undefined
  for (const group of section.groups) {
    const found = group.fields.find((item) => item.key === key)
    if (found !== undefined) return found
  }
  return undefined
}

/* ── YAML Document：解析、保真写回 ──────────────────────────────── */

/** 一次最多提交的字段改动数（面板 RPC 的自设上限）。 */
export const FORM_EDIT_LIMIT = 200

/** 一次改动里所有值的字节上限（面板 RPC 的自设上限）。 */
export const FORM_VALUE_BYTES = 256 * 1024

/** 别名最多展开几次：防 billion laughs；显式写上，不依赖库的默认值。 */
export const MAX_ALIAS_COUNT = 100

export type ParsedDocument = ReturnType<typeof parseDocument>

export type ParseResult =
  | { readonly ok: true; readonly doc: ParsedDocument }
  | { readonly ok: false; readonly problem: FormProblem }

/** 带头行号的一行原因。 */
const oneLine = (text: string): string => text.split('\n')[0]?.trim() ?? text

/**
 * 递归找重复键。yaml 默认遇重复键就报错，但那是库的文案；这里关掉库检查、
 * 自己判，错误码与原因由我们定，不受库版本影响。
 */
function duplicateKeyProblem(node: unknown): string | undefined {
  if (isMap(node)) {
    const seen = new Set<string>()
    for (const pair of node.items) {
      const key = pair.key
      if (isScalar(key) && typeof key.value !== 'object') {
        const text = String(key.value)
        if (seen.has(text)) return `重复键：${text}`
        seen.add(text)
      }
      const nested = duplicateKeyProblem(pair.value)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  if (isSeq(node)) {
    for (const item of node.items) {
      const nested = duplicateKeyProblem(item)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** 解析一份 YAML：大小上限、语法错误与重复键都在这里统一成带码的问题。 */
export function parseFormDocument(file: string, text: string): ParseResult {
  if (utf8Length(text) > MAX_FILE_BYTES) {
    return {
      ok: false,
      problem: {
        code: FORM_ERROR_CODES.LIMIT,
        reason: `文件超过 ${MAX_FILE_BYTES} 字节上限`,
        file,
      },
    }
  }
  const doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false })
  const first = doc.errors[0]
  if (first !== undefined) {
    return {
      ok: false,
      problem: { code: FORM_ERROR_CODES.YAML, reason: oneLine(first.message), file },
    }
  }
  if (text.includes('*') && hasAliasCycle(doc)) {
    return { ok: false, problem: { code: FORM_ERROR_CODES.LIMIT, reason: 'YAML 别名不能形成循环引用', file } }
  }
  const duplicate = duplicateKeyProblem(doc.contents)
  if (duplicate !== undefined) {
    return {
      ok: false,
      problem: { code: FORM_ERROR_CODES.DUP_KEY, reason: duplicate, file },
    }
  }
  return { ok: true, doc }
}

export type RecordResult =
  | { readonly ok: true; readonly record: Record<string, unknown> }
  | { readonly ok: false; readonly problem: FormProblem }

/** 文档顶层必须是映射；空文档当空映射（表单从零填）。别名展开超限折成 LIMIT。 */
export function documentRecord(doc: ParsedDocument, file: string): RecordResult {
  let value: unknown
  try {
    value = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT })
  } catch (error) {
    return {
      ok: false,
      problem: {
        code: FORM_ERROR_CODES.LIMIT,
        reason: `YAML 别名展开失败（超过 ${MAX_ALIAS_COUNT} 次或成环）：${oneLine(error instanceof Error ? error.message : String(error))}`,
        file,
      },
    }
  }
  if (value === null || value === undefined) return { ok: true, record: {} }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      problem: { code: FORM_ERROR_CODES.TYPE, reason: '文档顶层必须是映射（键 → 值）', file },
    }
  }
  return { ok: true, record: value as Record<string, unknown> }
}

/** 值的一句话形状名，用于「普通模式不支持」的原因。 */
function shapeOf(value: unknown): string {
  if (Array.isArray(value)) return '数组'
  if (value === null) return '空值'
  if (typeof value === 'object') return '对象'
  return typeof value === 'string' ? '字符串' : typeof value === 'number' ? '数字' : typeof value === 'boolean' ? '布尔值' : typeof value
}

/** 未覆盖字段的一行摘要：截断到 160 字符，避免把整棵规则树塞进面板。 */
function textOfValue(value: unknown, raw?: string): string {
  if (value === undefined) return '（未声明）'
  let text: string
  try {
    text = raw ?? JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

/** 深比较：表单写回后的自检用它核对「除了被改的键，其它值一字不差」。 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  // YAML 的 .nan 读出来是 NaN：自相等为假，但两份同样的值应当算一致。
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true
  if (typeof a !== typeof b) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => sameValue(item, b[index]))
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    const keys = Object.keys(left)
    if (keys.length !== Object.keys(right).length) return false
    return keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
  }
  return false
}

/** 已解析值的表单形状：能编辑就给值，编辑不了就给原因。 */
interface ValueRead {
  readonly value?: FormValue
  readonly compatible: boolean
  readonly note?: string
}

function formValueOf(spec: FormFieldSpec, raw: unknown): ValueRead {
  if (raw === undefined || raw === null) return { compatible: true }
  if (spec.type === 'list') {
    if (typeof raw === 'string') {
      return raw === '' ? { value: [], compatible: true } : { value: [raw], compatible: true }
    }
    if (Array.isArray(raw) && raw.every((item) => typeof item === 'string')) {
      return { value: [...raw] as string[], compatible: true }
    }
    return {
      compatible: false,
      note: `当前是${shapeOf(raw)}，普通模式只编辑字符串列表；请在进阶模式里改。`,
    }
  }
  if (spec.type === 'number') {
    if (typeof raw === 'number' && Number.isFinite(raw)) return { value: raw, compatible: true }
    return { compatible: false, note: `当前是${shapeOf(raw)}，普通模式只编辑数字。` }
  }
  if (spec.type === 'boolean') {
    if (typeof raw === 'boolean') return { value: raw, compatible: true }
    return { compatible: false, note: `当前是${shapeOf(raw)}，普通模式只编辑布尔值。` }
  }
  if (typeof raw === 'string') return { value: raw, compatible: true }
  if (spec.numericText && typeof raw === 'number' && Number.isFinite(raw)) {
    return { value: String(raw), compatible: true }
  }
  return {
    compatible: false,
    note: `当前是${shapeOf(raw)}，普通模式只编辑文本。`,
  }
}

/* ── 字段校验 ───────────────────────────────────────────────────── */

const patternOf = (source: string): RegExp | undefined => {
  try {
    return new RegExp(source)
  } catch {
    return undefined
  }
}

/**
 * 单个字段值的校验：必填、类型、封闭取值、正则、范围、长度、列表项与路径。
 * 与校验器同一口径的地方直接引用共享常量 / normalizePath，不另写一份规则。
 */
export function validateFormValue(
  spec: FormFieldSpec,
  value: FormValue | undefined,
): FormProblem | undefined {
  const fail = (code: FormErrorCode, reason: string): FormProblem => ({
    code,
    reason,
    field: spec.key,
  })

  if (value === undefined) {
    return spec.required ? fail(FORM_ERROR_CODES.REQUIRED, `${spec.label}必须填写`) : undefined
  }

  if (spec.type === 'list') {
    if (!Array.isArray(value)) return fail(FORM_ERROR_CODES.TYPE, `${spec.label}必须是字符串列表`)
    const list = value as readonly string[]
    if (spec.required && list.length === 0) {
      return fail(FORM_ERROR_CODES.REQUIRED, `${spec.label}不能为空`)
    }
    if (spec.minItems !== undefined && list.length < spec.minItems) {
      return fail(FORM_ERROR_CODES.ITEMS, `${spec.label}至少 ${spec.minItems} 项`)
    }
    if (spec.maxItems !== undefined && list.length > spec.maxItems) {
      return fail(FORM_ERROR_CODES.ITEMS, `${spec.label}最多 ${spec.maxItems} 项，现在有 ${list.length} 项`)
    }
    for (const [index, item] of list.entries()) {
      if (typeof item !== 'string') {
        return fail(FORM_ERROR_CODES.TYPE, `${spec.label}第 ${index + 1} 项必须是字符串`)
      }
      const text = item.trim()
      if (text === '') return fail(FORM_ERROR_CODES.ITEMS, `${spec.label}第 ${index + 1} 项不能为空`)
      if (spec.itemEnum !== undefined && !spec.itemEnum.includes(text)) {
        return fail(
          FORM_ERROR_CODES.ENUM,
          `${spec.label}第 ${index + 1} 项不在允许的取值里：${text}（可选：${spec.itemEnum.join('、')}）`,
        )
      }
      if (spec.itemPattern !== undefined) {
        const pattern = patternOf(spec.itemPattern)
        if (pattern !== undefined && !pattern.test(text)) {
          return fail(FORM_ERROR_CODES.PATTERN, `${spec.label}第 ${index + 1} 项格式不对：${text}`)
        }
      }
      if (spec.itemPath) {
        const normalized = normalizePath(text)
        if (!normalized.ok) {
          return fail(FORM_ERROR_CODES.PATH, `${spec.label}第 ${index + 1} 项：${normalized.message}`)
        }
      }
    }
    return undefined
  }

  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fail(FORM_ERROR_CODES.TYPE, `${spec.label}必须是数字`)
    }
    if (spec.integer === true && !Number.isInteger(value)) {
      return fail(FORM_ERROR_CODES.TYPE, `${spec.label}必须是整数`)
    }
    if (spec.min !== undefined && value < spec.min) {
      return fail(FORM_ERROR_CODES.RANGE, `${spec.label}不能小于 ${spec.min}`)
    }
    if (spec.max !== undefined && value > spec.max) {
      return fail(FORM_ERROR_CODES.RANGE, `${spec.label}不能大于 ${spec.max}`)
    }
    return undefined
  }

  if (spec.type === 'boolean') {
    return typeof value === 'boolean'
      ? undefined
      : fail(FORM_ERROR_CODES.TYPE, `${spec.label}必须是布尔值`)
  }

  if (typeof value !== 'string') {
    return fail(FORM_ERROR_CODES.TYPE, `${spec.label}必须是字符串`)
  }
  if (spec.required && value.trim() === '') {
    return fail(FORM_ERROR_CODES.REQUIRED, `${spec.label}不能为空`)
  }
  if (spec.maxLength !== undefined && [...value].length > spec.maxLength) {
    return fail(FORM_ERROR_CODES.LENGTH, `${spec.label}超过 ${spec.maxLength} 字符上限`)
  }
  if (spec.type === 'enum' && spec.enumValues !== undefined && !spec.enumValues.includes(value)) {
    return fail(FORM_ERROR_CODES.ENUM, `${spec.label}必须是 ${spec.enumValues.join('、')} 之一`)
  }
  if (spec.pattern !== undefined) {
    const pattern = patternOf(spec.pattern)
    if (pattern !== undefined && !pattern.test(value)) {
      return fail(FORM_ERROR_CODES.PATTERN, `${spec.label}格式不对（应匹配 ${spec.pattern}）`)
    }
  }
  if (spec.path) {
    const normalized = normalizePath(value)
    if (!normalized.ok) return fail(FORM_ERROR_CODES.PATH, `${spec.label}：${normalized.message}`)
  }
  return undefined
}

/* ── 表单状态（模型 + 当前值） ──────────────────────────────────── */

/** 字段在文档里的当前值：值、是否存在、能否编辑。 */
export interface FormFieldState {
  readonly key: string
  readonly label: string
  readonly description: string
  readonly type: FormFieldType
  readonly required: boolean
  readonly covered: boolean
  readonly present: boolean
  readonly editable: boolean
  readonly value?: FormValue
  readonly default?: FormValue
  readonly enumValues?: readonly string[]
  readonly itemEnum?: readonly string[]
  readonly min?: number
  readonly max?: number
  readonly maxItems?: number
  readonly placeholder?: string
  readonly note?: string
}

export interface FormGroupState {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly fields: readonly FormFieldState[]
}

/** 文档里存在、但普通模式不编辑的字段：原样保留，只读展示。 */
export interface FormUncoveredState {
  readonly key: string
  readonly label: string
  readonly valueText: string
  readonly reason: 'advanced' | 'unknown'
}

export interface FormSectionState {
  readonly file: string
  readonly kind: 'root' | 'module'
  readonly label: string
  readonly description: string
  readonly groups: readonly FormGroupState[]
  readonly uncovered: readonly FormUncoveredState[]
  /** 这个文件的 YAML 读不了时给出问题；此时 groups 为空。 */
  readonly problem?: FormProblem
}

/** 一份草稿的表单模型：按文件分节，每节分组。 */
export interface FormModel {
  readonly sections: readonly FormSectionState[]
}

function fieldState(spec: FormFieldSpec, record: Record<string, unknown>): FormFieldState {
  const raw = record[spec.key]
  const read = formValueOf(spec, raw)
  const base = {
    key: spec.key,
    label: spec.label,
    description: spec.description,
    type: spec.type,
    required: spec.required,
    covered: spec.covered,
    present: raw !== undefined,
    ...(read.value === undefined ? {} : { value: read.value }),
    ...(spec.default === undefined ? {} : { default: spec.default }),
    ...(spec.enumValues === undefined ? {} : { enumValues: spec.enumValues }),
    ...(spec.itemEnum === undefined ? {} : { itemEnum: spec.itemEnum }),
    ...(spec.min === undefined ? {} : { min: spec.min }),
    ...(spec.max === undefined ? {} : { max: spec.max }),
    ...(spec.maxItems === undefined ? {} : { maxItems: spec.maxItems }),
    ...(spec.placeholder === undefined ? {} : { placeholder: spec.placeholder }),
  }
  if (!spec.covered) {
    return { ...base, editable: false, note: '进阶字段：普通模式不覆盖，原样保留。' }
  }
  if (!read.compatible) {
    return { ...base, editable: false, note: read.note ?? '当前值的形状不受普通模式支持。' }
  }
  return { ...base, editable: true }
}

function sectionState(file: PackFile, spec: FormSectionSpec): FormSectionState {
  const base = {
    file: file.path,
    kind: spec.kind,
    label: spec.label,
    description: spec.description,
  }
  const parsed = parseFormDocument(file.path, file.text)
  if (!parsed.ok) {
    return { ...base, groups: [], uncovered: [], problem: parsed.problem }
  }
  const read = documentRecord(parsed.doc, file.path)
  if (!read.ok) {
    return { ...base, groups: [], uncovered: [], problem: read.problem }
  }
  const record = read.record
  const label =
    spec.kind === 'module' && typeof record['id'] === 'string'
      ? `模块 ${record['id']}（${file.path}）`
      : spec.label
  const groups = spec.groups.map((group) => ({
    id: group.id,
    label: group.label,
    ...(group.description === undefined ? {} : { description: group.description }),
    fields: group.fields.map((item) => fieldState(item, record)),
  }))
  const specs = new Map(spec.groups.flatMap((group) => group.fields).map((item) => [item.key, item] as const))
  const uncovered: FormUncoveredState[] = []
  for (const key of Object.keys(record)) {
    const declared = specs.get(key)
    if (declared !== undefined && declared.covered) continue
    const note = key.startsWith('x-')
    const node = note ? parsed.doc.get(key, true) : undefined
    const raw = isNode(node) && node.range ? file.text.slice(node.range[0], node.range[1]) : undefined
    uncovered.push({
      key,
      label: note ? '备注，仅随包保存' : declared?.label ?? key,
      valueText: textOfValue(record[key], raw),
      reason: declared === undefined ? 'unknown' : 'advanced',
    })
  }
  return { ...base, label, groups, uncovered }
}

/**
 * 一份草稿的表单模型。包根清单总是第一节（存在时）；模块清单按根清单 modules
 * 引用的顺序，再补上 modules/ 下没被引用但存在的 module.yaml。
 */
export function buildFormModel(files: readonly PackFile[]): FormModel {
  const byPath = new Map(files.map((file) => [file.path, file] as const))
  const sections: FormSectionState[] = []
  const modulePaths = declaredModulePaths(files)

  const rootFile = byPath.get(ROOT_FILE)
  if (rootFile !== undefined) {
    sections.push(sectionState(rootFile, ROOT_FORM_SECTION))
  }

  for (const file of files) {
    if (MODULE_FILE_PATTERN.test(file.path) && !modulePaths.includes(file.path)) {
      modulePaths.push(file.path)
    }
  }
  modulePaths.sort()
  for (const path of modulePaths) {
    const file = byPath.get(path)
    if (file !== undefined) sections.push(sectionState(file, MODULE_FORM_SECTION))
  }
  return { sections }
}

/* ── 改动与写回 ─────────────────────────────────────────────────── */

/** 一次字段改动：文件、文档内键与新的表单值。 */
export interface FormEdit {
  readonly file: string
  readonly key: string
  readonly value: FormValue
}

export type FormApplyResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly problems: readonly FormProblem[] }

/** 列表字段的就地写法：保留能对上的旧元素的注释，只增删尾部。 */
function setSequence(
  doc: ParsedDocument,
  path: readonly string[],
  values: readonly string[],
): void {
  const node = doc.getIn(path, true)
  if (isSeq(node)) {
    const items = node.items
    const common = Math.min(items.length, values.length)
    for (let index = 0; index < common; index += 1) {
      const item = items[index]
      const next = values[index] ?? ''
      if (isScalar(item)) item.value = next
      else items[index] = doc.createNode(next)
    }
    if (items.length > values.length) items.splice(values.length)
    for (let index = items.length; index < values.length; index += 1) {
      items.push(doc.createNode(values[index] ?? ''))
    }
    return
  }
  doc.setIn(path, [...values])
}

/** 把一个合法值写进文档：标量就地写（保留行内注释），列表尽量就地改。 */
function writeField(doc: ParsedDocument, spec: FormFieldSpec, value: FormValue): void {
  const path = spec.key.split('.')
  if (spec.type !== 'list') {
    doc.setIn(path, value)
    return
  }
  const list = Array.isArray(value) ? [...value] : [String(value)]
  if (spec.collapseSingle === true && list.length <= 1) {
    doc.setIn(path, list[0] ?? '')
    return
  }
  setSequence(doc, path, list)
}

/** 普通模式对当前值的判定：形状不兼容的字段拒绝覆盖，避免把布尔树改成列表。 */
function coverageProblem(
  spec: FormFieldSpec,
  record: Record<string, unknown>,
  file: string,
): FormProblem | undefined {
  const raw = record[spec.key]
  if (raw === undefined) return undefined
  const read = formValueOf(spec, raw)
  if (read.compatible) return undefined
  return {
    code: FORM_ERROR_CODES.TYPE,
    reason: `${spec.label}：${read.note ?? '当前值的形状不受普通模式支持'}；请在进阶模式里改。`,
    file,
    field: spec.key,
  }
}

/**
 * 把一组字段改动写回文件集合：
 * - 每个文件只解析一次，改完再序列化；未改的文件原样返回；
 * - 普通模式不支持的字段、非法值与写回后自检失败都整批拒绝（不做半套）。
 */
export function applyFormEdits(
  files: readonly PackFile[],
  edits: readonly FormEdit[],
): FormApplyResult {
  if (edits.length > FORM_EDIT_LIMIT) {
    return {
      ok: false,
      problems: [
        {
          code: FORM_ERROR_CODES.LIMIT,
          reason: `一次最多提交 ${FORM_EDIT_LIMIT} 个字段改动`,
        },
      ],
    }
  }

  const byFile = new Map<string, FormEdit[]>()
  for (const edit of edits) {
    const list = byFile.get(edit.file)
    if (list === undefined) byFile.set(edit.file, [edit])
    else list.push(edit)
  }

  const output = [...files]
  const declared = declaredModulePaths(files)
  const problems: FormProblem[] = []

  for (const [file, fileEdits] of byFile) {
    const index = output.findIndex((item) => item.path === file)
    if (index === -1) {
      problems.push({
        code: FORM_ERROR_CODES.PATH,
        reason: `草稿里没有这个文件：${file}`,
        file,
      })
      continue
    }
    const spec = formSectionSpec(file, declared)
    if (spec === undefined) {
      problems.push({
        code: FORM_ERROR_CODES.PATH,
        reason: `这个文件不是包根或模块清单，普通模式不编辑：${file}`,
        file,
      })
      continue
    }
    const source = output[index]
    if (source === undefined) continue
    const parsed = parseFormDocument(file, source.text)
    if (!parsed.ok) {
      problems.push(parsed.problem)
      continue
    }
    const read = documentRecord(parsed.doc, file)
    if (!read.ok) {
      problems.push(read.problem)
      continue
    }
    const original = read.record
    const doc = parsed.doc
    let fileFailed = false

    for (const edit of fileEdits) {
      const fieldSpec = formFieldSpec(file, edit.key, declared)
      if (fieldSpec === undefined || !fieldSpec.covered) {
        problems.push({
          code: FORM_ERROR_CODES.UNKNOWN_FIELD,
          reason: `普通模式不编辑这个字段：${edit.key}`,
          file,
          field: edit.key,
        })
        fileFailed = true
        continue
      }
      const valueProblem = validateFormValue(fieldSpec, edit.value)
      if (valueProblem !== undefined) {
        problems.push({ ...valueProblem, file })
        fileFailed = true
        continue
      }
      const coverage = coverageProblem(fieldSpec, original, file)
      if (coverage !== undefined) {
        problems.push(coverage)
        fileFailed = true
        continue
      }
      writeField(doc, fieldSpec, edit.value)
    }
    if (fileFailed) continue

    const written = writeEditedYaml(source.text, doc, fileEdits.map(edit => ({ path: [edit.key], op: 'set' })))
    if (!written.ok) {
      problems.push({
        code: FORM_ERROR_CODES.YAML,
        reason: `写回失败：${written.reason}，已放弃`,
        file,
      })
      continue
    }
    const text = written.text
    if (utf8Length(text) > MAX_FILE_BYTES) {
      problems.push({
        code: FORM_ERROR_CODES.LIMIT,
        reason: `写回后超过 ${MAX_FILE_BYTES} 字节上限`,
        file,
      })
      continue
    }

    // 写回自检：重新解析，逐项确认只有被改的键变了，其它键（含未知字段）一字不差。
    const check = parseFormDocument(file, text)
    if (!check.ok) {
      problems.push({ ...check.problem, reason: `写回后无法重新解析：${check.problem.reason}` })
      continue
    }
    const checkRead = documentRecord(check.doc, file)
    if (!checkRead.ok) {
      problems.push(checkRead.problem)
      continue
    }
    const editedKeys = new Set(fileEdits.map((edit) => edit.key))
    let fidelityProblem: FormProblem | undefined
    for (const key of new Set([...Object.keys(original), ...Object.keys(checkRead.record)])) {
      if (editedKeys.has(key)) continue
      if (!sameValue(original[key], checkRead.record[key])) {
        fidelityProblem = {
          code: FORM_ERROR_CODES.YAML,
          reason: `写回自检失败：未编辑的字段 ${key} 变了形，已放弃`,
          file,
          field: key,
        }
        break
      }
    }
    if (fidelityProblem === undefined) {
      for (const edit of fileEdits) {
        const fieldSpec = formFieldSpec(file, edit.key, declared)
        if (fieldSpec === undefined) continue
        const expected = formValueOf(fieldSpec, edit.value).value
        const actual = formValueOf(fieldSpec, checkRead.record[edit.key]).value
        if (!sameValue(expected, actual)) {
          fidelityProblem = {
            code: FORM_ERROR_CODES.YAML,
            reason: `写回自检失败：字段 ${edit.key} 读回来与提交的值不一致，已放弃`,
            file,
            field: edit.key,
          }
          break
        }
      }
    }
    if (fidelityProblem !== undefined) {
      problems.push(fidelityProblem)
      continue
    }
    output[index] = { path: file, text }
  }

  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, files: output }
}

/* ── 预览与内容哈希 ─────────────────────────────────────────────── */

/** 内存预览：改动后的校验问题与真正变了的文件（不落盘）。 */
export interface FormPreview {
  readonly ok: boolean
  readonly problems: readonly FormProblem[]
  readonly issues: readonly ValidationIssue[]
  readonly changed: readonly PackFile[]
}

/**
 * 只在内存里应用改动并跑共享校验器：不写任何文件。
 * issues 来自 validatePack，与壳、工坊保存前用的是同一份规则。
 */
export function previewFormEdits(
  files: readonly PackFile[],
  edits: readonly FormEdit[],
  options: ValidateOptions,
): FormPreview {
  const applied = applyFormEdits(files, edits)
  if (!applied.ok) {
    return { ok: false, problems: applied.problems, issues: [], changed: [] }
  }
  const validation = validatePack({ files: applied.files }, options)
  const issues = validation.ok ? [] : validation.issues
  const before = new Map(files.map((file) => [file.path, file.text] as const))
  const changed = applied.files.filter((file) => before.get(file.path) !== file.text)
  return { ok: issues.length === 0, problems: [], issues, changed }
}

/**
 * 草稿内容哈希：按路径排序后逐文件取 sha256，再对整段取 sha256。
 * 顺序无关、对任何字节变化敏感；保存时用它做乐观并发（读时哈希 ≠ 现在哈希就冲突）。
 */
export function packContentHash(files: readonly PackFile[]): string {
  const lines = sortBundleFiles(files).map((file) => `${file.path}\t${sha256Hex(file.text)}`)
  return sha256Hex(lines.join('\n'))
}
