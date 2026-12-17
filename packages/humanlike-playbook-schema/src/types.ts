/** 共享类型：清单、模块、面板、测试用例与校验结果。 */

export interface Playbook {
  id: string
  version: string
  schemaVersion: number
  hostApi: number | string
  modules: readonly string[]
  panel?: string
  tests?: string
  always?: string
}

export interface ToolBinding {
  id: string
  implementation: string
  permissions: readonly string[]
  input?: Record<string, unknown>
  output?: Record<string, unknown>
}

export interface ModuleManifest {
  id: string
  when: readonly string[]
  unless: readonly string[]
  priority?: number
  conflictGroup?: string
  prompt: string
  enabledBy?: string
  tools: readonly ToolBinding[]
}

export interface PanelField {
  type: 'boolean' | 'string' | 'number' | 'enum'
  default?: unknown
  min?: number
  max?: number
  values?: readonly string[]
  label?: string
  description?: string
  dependsOn?: readonly string[]
  storage?: string
  privacy?: string
  recover?: string
}

export interface TestCase {
  id: string
  [key: string]: unknown
}

/** 一个包文件：相对包根的路径与原文。 */
export interface PackFile {
  path: string
  text: string
}

export interface PackSource {
  files: readonly PackFile[]
}

/** 实现目录的一项：预审实现的 id 与它真正需要的权限。 */
export interface ImplementationInfo {
  id: string
  permissions?: readonly string[]
}

export interface ValidateOptions {
  /** 当前支持的清单格式版本，默认 SCHEMA_VERSION。 */
  supportedSchemaVersion?: number
  /** 当前支持的 World API 集合，默认 SUPPORTED_HOST_APIS。 */
  supportedHostApis?: readonly number[]
  /** 实现目录；不传则跳过「未知实现」与「必备权限」检查。 */
  implementations?: ReadonlyMap<string, ImplementationInfo>
  /** 触发词表，默认 TRIGGER_VOCABULARY。 */
  triggerVocabulary?: readonly string[]
  maxFileBytes?: number
  maxFiles?: number
}

export interface ValidationIssue {
  severity: 'error'
  code: string
  file?: string
  field?: string
  message: string
}

export interface ValidationResult {
  ok: boolean
  issues: readonly ValidationIssue[]
  playbook?: Playbook
  modules?: readonly ModuleManifest[]
}
