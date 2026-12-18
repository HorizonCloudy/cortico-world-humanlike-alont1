/** 共享类型：清单、模块、面板、测试用例与校验结果。 */
import type { ErrorCode, InjectionChannel, PanelFieldType } from './constants.ts'
import type { PackMeta } from './meta.ts'

/** hostApi 接受数字或范围字符串（'6'、'>=6'、'>=6 <7'），语法见 validate。 */
export type HostApi = number | string

export type JsonObject = Record<string, unknown>

/**
 * 根清单的声明。
 * author / credits / license / homepage 是包元信息（见 meta.ts）：校验器原样带回，
 * 数组已去重；没声明就没有对应键。
 */
export interface Playbook extends PackMeta {
  id: string
  version: string
  schemaVersion: number
  hostApi: HostApi
  modules: readonly string[]
  panel?: string
  tests?: string
  always?: string
  /**
   * 基础语感文件：包提供的内置表达风格。
   * 壳决定是否注入、以及它与其它提示词如何合并；没有这个字段的包不提供基础语感。
   */
  style?: string
  /**
   * 测试用例语法方言（根清单的可选字段 testsSyntax）。
   * 缺省是封闭语法（closed）；旧包显式写 legacy 才退回只查 id。
   */
  testsSyntax?: 'closed' | 'legacy'
}

export interface ToolBinding {
  id: string
  implementation: string
  permissions: readonly string[]
  input?: JsonObject
  output?: JsonObject
}

export interface ModuleManifest {
  id: string
  when: readonly string[]
  unless: readonly string[]
  /** 注入通道：static_prefix 固定前缀、turn_event 当轮事件附注、tool_receipt 工具回执。 */
  inject: readonly InjectionChannel[]
  priority?: number
  conflictGroup?: string
  prompt: string
  enabledBy?: string
  tools: readonly ToolBinding[]
}

/** 面板字段。校验器强制 label/description/storage/privacy/recover/default 都在。 */
export interface PanelField {
  type: PanelFieldType
  default: unknown
  label: string
  description: string
  storage: string
  privacy: string
  recover: string
  min?: number
  max?: number
  values?: readonly string[]
  dependsOn?: readonly string[]
}

/** 一个包文件：相对包根的路径与原文。 */
export interface PackFile {
  path: string
  text: string
}

export interface PackSource {
  files: readonly PackFile[]
}

/**
 * 实现目录的一项，键是实现 id。permissions 是实现真正需要的权限；
 * 宿主按实现核定，包自报的权限不作数。
 */
export interface ImplementationInfo {
  permissions?: readonly string[]
}

export interface ValidateOptions {
  /** 预审实现目录。必填：不传就无从判断未知实现与必备权限，宁可编译期报错也不 fail-open。 */
  implementations: ReadonlyMap<string, ImplementationInfo>
}

export interface ValidationIssue {
  code: ErrorCode
  message: string
  file?: string
  field?: string
}

export type ValidationResult =
  | { ok: true; playbook: Playbook; modules: readonly ModuleManifest[] }
  | { ok: false; issues: readonly ValidationIssue[] }
