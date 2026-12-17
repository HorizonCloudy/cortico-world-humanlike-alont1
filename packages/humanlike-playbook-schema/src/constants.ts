/** 共享常量：版本、路径规则、上限与封闭词表。壳与工坊必须引用同一份。 */

/** 清单格式版本。与 World API 版本、包版本是三件不同的事。 */
export const SCHEMA_VERSION = 1

/** 当前设计的 World API 档位（宿主契约）。 */
export const WORLD_API = 6

/** 本 schema 声明兼容的 World API 集合。 */
export const SUPPORTED_HOST_APIS: readonly number[] = [6]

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

/** 包内一律拒绝的扩展名：宿主或浏览器可能执行它们。 */
export const EXECUTABLE_EXTENSIONS: readonly string[] = [
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte',
  '.sh', '.bash', '.zsh', '.ksh', '.fish', '.ps1', '.bat', '.cmd', '.vbs',
  '.py', '.rb', '.php', '.lua', '.pl', '.exe', '.dll', '.so', '.dylib', '.wasm',
  '.html', '.htm', '.svg',
]

/** 触发词表：封闭枚举。包只能引用这里列出的词。 */
export const TRIGGER_VOCABULARY: readonly string[] = [
  'always',
  'direct_request',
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

/** 面板字段类型。 */
export const PANEL_FIELD_TYPES = ['boolean', 'string', 'number', 'enum'] as const

export type PanelFieldType = (typeof PANEL_FIELD_TYPES)[number]
