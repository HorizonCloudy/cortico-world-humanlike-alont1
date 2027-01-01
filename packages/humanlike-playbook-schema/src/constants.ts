/** 共享常量：版本、路径规则、上限、封闭词表与错误码。壳与工坊必须引用同一份。 */

/** 当前设计的 World API 档位（宿主契约）。 */
export const WORLD_API = 6

/** 本 schema 声明兼容的 World API 集合。它是 WORLD_API 的唯一扩展点。 */
export const SUPPORTED_HOST_APIS: readonly number[] = [WORLD_API]

/** 清单格式版本。与 World API 版本、包版本是三件不同的事。 */
export const SCHEMA_VERSION = 2

/** 本 schema 支持校验的清单格式版本集合。第 1 版已退役，不在支持列表里。 */
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [SCHEMA_VERSION]

/** 包根清单的固定文件名。 */
export const ROOT_FILE = 'playbook.yaml'

/** 包与模块 ID：小写字母或数字开头，允许点、下划线、连字符。 */
export const PACK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** 包版本必须是 semver。 */
export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * pack.run 受审代码的运行时限（#124）：
 * - 默认取 min(宿主剩余, 10 秒)；用户可在壳配置里调（packCodeTimeoutMs）；
 * - 作者可在模块清单写 recommendedTimeoutMs 推荐值，安装预览展示；
 *   包只能缩短自己的时限：推荐值上限 10 秒，不能放宽，也不高于用户设置。
 */
export const RUN_TIMEOUT_MS = {
  defaultMs: 10_000,
  minRecommendedMs: 100,
  maxRecommendedMs: 10_000,
} as const

/** 面板键：点分小段，如 lookup.enabled。 */
export const PANEL_KEY_PATTERN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/

/** 单个包的文件数上限。 */
export const MAX_FILES = 256

/** 单个文件的字节上限。 */
export const MAX_FILE_BYTES = 512 * 1024

/** 文件类别（ADR 0006）：
 * - data：提示词、清单、面板等纯数据；
 * - code：可被壳加载的 JS 代码（.js/.mjs），必须带清单与签名；
 * - script：脚本类内容（.sh/.ps1/.py…），按脚本包处理；
 * - ui：只能在 iframe 沙箱里显示的 HTML/SVG；
 * - binary：二进制或可执行程序，一律拒绝；
 * - unknown：不在任何清单里的扩展名，同样拒绝。
 */
export const FILE_KINDS = ['data', 'code', 'script', 'ui', 'binary', 'unknown'] as const
export type FileKind = (typeof FILE_KINDS)[number]

/** 数据类文件：校验器、加载器与工坊都按这一份判定。 */
export const DATA_FILE_EXTENSIONS: readonly string[] = ['.md', '.markdown', '.txt', '.yaml', '.yml', '.json']

/** 受审代码：只有这两种扩展名算「代码」。 */
export const CODE_FILE_EXTENSIONS: readonly string[] = ['.js', '.mjs']

/** 脚本类内容：独立分类，按脚本包选择隔离级别。 */
export const SCRIPT_FILE_EXTENSIONS: readonly string[] = ['.sh', '.bash', '.ps1', '.py', '.cmd', '.bat']

/** UI 内容：只在 iframe 沙箱里运行。 */
export const UI_FILE_EXTENSIONS: readonly string[] = ['.html', '.svg']

/** 已知的二进制/程序扩展名：不是「未知」，而是明确拒绝。 */
export const BINARY_FILE_EXTENSIONS: readonly string[] = [
  '.exe',
  '.dll',
  '.node',
  '.so',
  '.dylib',
  '.wasm',
  '.bin',
  '.class',
  '.jar',
  '.msi',
  '.com',
  '.scr',
  '.zip',
  '.gz',
  '.tar',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.mp3',
  '.mp4',
  '.wav',
  '.pdf',
  '.db',
  '.sqlite',
]

/** 触发词表：封闭枚举。包只能引用这里列出的词。 */
export const TRIGGER_VOCABULARY: readonly string[] = [
  'always',
  'direct_request',
  // 本轮本人正文与时间/时段/日期有关；由壳的当轮归一化判定，纯提示词包不依赖它。
  'time_related',
  'quoted_only',
  'forwarded_only',
  'history_only',
  'scene_private',
  'scene_group',
  'scene_shared',
  'scene_work',
  'module_disabled',
  'no_authorization',
  'speaker_known',
  'speaker_unknown',
  'pack_disabled',
  'quiet_hours',
]

/** 词表成员判定。校验器与规划器共用同一个谓词。 */
export function isTriggerToken(token: string): boolean {
  return TRIGGER_VOCABULARY.includes(token)
}

/** 面板字段类型。 */
// credential（#124）：凭据字段——不回显、存宿主密钥、只给声明模块，值不进清单（无 default）。
export const PANEL_FIELD_TYPES = ['boolean', 'string', 'number', 'enum', 'credential'] as const
export type PanelFieldType = (typeof PANEL_FIELD_TYPES)[number]

/** 注入通道。模块至少声明一条；纯提示词模块不能只靠工具回执。 */
export const INJECTION_CHANNELS = ['static_prefix', 'turn_event', 'tool_receipt'] as const
export type InjectionChannel = (typeof INJECTION_CHANNELS)[number]

/**
 * 每条注入通道的投递方式：auto 随本轮自动进入，on_demand 只在调用工具时返回。
 * 壳与工坊共用这一份映射，不各写一遍 `channel === 'tool_receipt'`。
 */
export const INJECTION_DELIVERY: Record<InjectionChannel, 'auto' | 'on_demand'> = {
  static_prefix: 'auto',
  turn_event: 'auto',
  tool_receipt: 'on_demand',
}
export type InjectionDelivery = (typeof INJECTION_DELIVERY)[InjectionChannel]

/** 稳定错误码。壳与工坊按它分支，不按 message 分支。 */
export const ERROR_CODES = {
  YAML_PARSE: 'E_YAML_PARSE',
  FILE_TYPE: 'E_FILE_TYPE',
  FILE_SIZE: 'E_FILE_SIZE',
  FILE_COUNT: 'E_FILE_COUNT',
  DUP_FILE: 'E_DUP_FILE',
  PATH_BACKSLASH: 'E_PATH_BACKSLASH',
  PATH_ABSOLUTE: 'E_PATH_ABSOLUTE',
  PATH_ESCAPE: 'E_PATH_ESCAPE',
  PATH_EMPTY: 'E_PATH_EMPTY',
  PATH_UNSAFE: 'E_PATH_UNSAFE',
  ROOT_MISSING: 'E_ROOT_MISSING',
  ROOT_SHAPE: 'E_ROOT_SHAPE',
  ROOT_FIELD: 'E_ROOT_FIELD',
  UNKNOWN_FIELD: 'E_UNKNOWN_FIELD',
  NOTE_DATA: 'E_NOTE_DATA',
  ID_PATTERN: 'E_ID_PATTERN',
  VERSION_PACK: 'E_VERSION_PACK',
  VERSION_SCHEMA: 'E_VERSION_SCHEMA',
  VERSION_HOST: 'E_VERSION_HOST',
  REF_MISSING: 'E_REF_MISSING',
  MODULE_SHAPE: 'E_MODULE_SHAPE',
  MODULE_FIELD: 'E_MODULE_FIELD',
  DUP_MODULE_ID: 'E_DUP_MODULE_ID',
  TRIGGER_SHAPE: 'E_TRIGGER_SHAPE',
  TRIGGER_UNKNOWN: 'E_TRIGGER_UNKNOWN',
  INJECT_SHAPE: 'E_INJECT_SHAPE',
  DUP_TOOL_ID: 'E_DUP_TOOL_ID',
  TOOL_SHAPE: 'E_TOOL_SHAPE',
  // 声明式工具（#54）：输入子集、动作序列、结果模板与资源上限。
  TOOL_INPUT: 'E_TOOL_INPUT',
  TOOL_ACTION: 'E_TOOL_ACTION',
  TOOL_RESULT: 'E_TOOL_RESULT',
  TOOL_LIMIT: 'E_TOOL_LIMIT',
  UNKNOWN_IMPL: 'E_UNKNOWN_IMPL',
  PERMISSION_MISSING: 'E_PERMISSION_MISSING',
  PANEL_SHAPE: 'E_PANEL_SHAPE',
  PANEL_FIELD: 'E_PANEL_FIELD',
  PANEL_KEY: 'E_PANEL_KEY',
  TESTS_SHAPE: 'E_TESTS_SHAPE',
  DUP_TEST_ID: 'E_DUP_TEST_ID',
  READS_SHAPE: 'E_READS_SHAPE',
  READS_KEY: 'E_READS_KEY',
  REQUIRES_SHAPE: 'E_REQUIRES_SHAPE',
  REQUIRES_MISSING: 'E_REQUIRES_MISSING',
  REQUIRES_CYCLE: 'E_REQUIRES_CYCLE',
  STARTUP_SHAPE: 'E_STARTUP_SHAPE',
  GROUP_CONFLICT: 'E_GROUP_CONFLICT',
  CODE_DECL: 'E_CODE_DECL',
  UI_DECL: 'E_UI_DECL',
  // 声明式状态（#52）：形状、名字、重复、类型、默认值、范围/枚举、作用域。
  STATE_SHAPE: 'E_STATE_SHAPE',
  STATE_NAME: 'E_STATE_NAME',
  DUP_STATE_NAME: 'E_DUP_STATE_NAME',
  STATE_TYPE: 'E_STATE_TYPE',
  STATE_DEFAULT: 'E_STATE_DEFAULT',
  STATE_RANGE: 'E_STATE_RANGE',
  STATE_ENUM: 'E_STATE_ENUM',
  STATE_SCOPE: 'E_STATE_SCOPE',
  // 声明式动作与规则（#53）：形状、id、重复、动作、目标、类型、条件、上限与表达。
  RULE_SHAPE: 'E_RULE_SHAPE',
  RULE_ID: 'E_RULE_ID',
  DUP_RULE_ID: 'E_DUP_RULE_ID',
  RULE_ACTION: 'E_RULE_ACTION',
  RULE_TARGET: 'E_RULE_TARGET',
  RULE_TYPE: 'E_RULE_TYPE',
  RULE_CONDITION: 'E_RULE_CONDITION',
  RULE_LIMIT: 'E_RULE_LIMIT',
  RULE_EXPRESSION: 'E_RULE_EXPRESSION',
  // 声明式 UI（#55）：形状、组件词表、属性、绑定解析与资源上限。
  UI_SHAPE: 'E_UI_SHAPE',
  UI_COMPONENT: 'E_UI_COMPONENT',
  UI_PROP: 'E_UI_PROP',
  UI_BINDING: 'E_UI_BINDING',
  UI_LIMIT: 'E_UI_LIMIT',
  // 模块事件（#57）：形状、事件名、重复、负载字段、处理器、上限与作用域。
  EVENT_SHAPE: 'E_EVENT_SHAPE',
  EVENT_NAME: 'E_EVENT_NAME',
  DUP_EVENT_NAME: 'E_DUP_EVENT_NAME',
  EVENT_FIELD: 'E_EVENT_FIELD',
  EVENT_PAYLOAD: 'E_EVENT_PAYLOAD',
  EVENT_HANDLER: 'E_EVENT_HANDLER',
  EVENT_LIMIT: 'E_EVENT_LIMIT',
  EVENT_SCOPE: 'E_EVENT_SCOPE',
  // 状态机（#58）：形状、id、状态集合/迁移图、上限与保留状态。
  MACHINE_SHAPE: 'E_MACHINE_SHAPE',
  MACHINE_ID: 'E_MACHINE_ID',
  MACHINE_STATE: 'E_MACHINE_STATE',
  MACHINE_TRANSITION: 'E_MACHINE_TRANSITION',
  MACHINE_LIMIT: 'E_MACHINE_LIMIT',
  MACHINE_RESERVED: 'E_MACHINE_RESERVED',
  // 数据集合（#60）：形状、名字、重复、字段/类型、操作、上限与行值。
  COLLECTION_SHAPE: 'E_COLLECTION_SHAPE',
  COLLECTION_NAME: 'E_COLLECTION_NAME',
  DUP_COLLECTION_NAME: 'E_DUP_COLLECTION_NAME',
  COLLECTION_FIELD: 'E_COLLECTION_FIELD',
  COLLECTION_TYPE: 'E_COLLECTION_TYPE',
  COLLECTION_OP: 'E_COLLECTION_OP',
  COLLECTION_LIMIT: 'E_COLLECTION_LIMIT',
  COLLECTION_VALUE: 'E_COLLECTION_VALUE',
  COLLECTION_ACTION: 'E_COLLECTION_ACTION',
  // 时间规则（#59）：形状、单条规则与上限。
  TIME_SHAPE: 'E_TIME_SHAPE',
  TIME_RULE: 'E_TIME_RULE',
  TIME_LIMIT: 'E_TIME_LIMIT',
} as const
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]
