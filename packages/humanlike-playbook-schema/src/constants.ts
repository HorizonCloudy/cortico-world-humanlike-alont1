/** 共享常量：版本、路径规则、上限、封闭词表与错误码。壳与工坊必须引用同一份。 */

/** 当前设计的 World API 档位（宿主契约）。 */
export const WORLD_API = 6

/** 本 schema 声明兼容的 World API 集合。它是 WORLD_API 的唯一扩展点。 */
export const SUPPORTED_HOST_APIS: readonly number[] = [WORLD_API]

/** 清单格式版本。与 World API 版本、包版本是三件不同的事。 */
export const SCHEMA_VERSION = 1

/** 包根清单的固定文件名。 */
export const ROOT_FILE = 'playbook.yaml'

/** 包与模块 ID：小写字母或数字开头，允许点、下划线、连字符。 */
export const PACK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** 包版本必须是 semver。 */
export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** 面板键：点分小段，如 lookup.enabled。 */
export const PANEL_KEY_PATTERN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/

/** 单个包的文件数上限。 */
export const MAX_FILES = 256

/** 单个文件的字节上限。 */
export const MAX_FILE_BYTES = 512 * 1024

/**
 * 包内只允许数据类文件。用允许清单而不是可执行扩展名黑名单：
 * 黑名单永远漏（.mts、.node、无扩展名脚本），而包本来就不需要别的文件。
 */
export const ALLOWED_FILE_EXTENSIONS: readonly string[] = ['.md', '.markdown', '.txt', '.yaml', '.yml', '.json']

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
export const PANEL_FIELD_TYPES = ['boolean', 'string', 'number', 'enum'] as const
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
  UNKNOWN_IMPL: 'E_UNKNOWN_IMPL',
  PERMISSION_MISSING: 'E_PERMISSION_MISSING',
  PANEL_SHAPE: 'E_PANEL_SHAPE',
  PANEL_FIELD: 'E_PANEL_FIELD',
  PANEL_KEY: 'E_PANEL_KEY',
  TESTS_SHAPE: 'E_TESTS_SHAPE',
  DUP_TEST_ID: 'E_DUP_TEST_ID',
} as const
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]
