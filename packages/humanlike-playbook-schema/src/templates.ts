/**
 * 模板版柜的共享口径：版号形态、内置版名单与文件集合指纹。
 *
 * 认版靠指纹，不靠名字：版号只给人看，同一块版的判据是整份文件集合的内容哈希。
 * 这里只放纯口径，不读盘、不执行包内任何内容；声明的读取与校验在 validate.ts，
 * 版柜的登记与钉版在壳里。
 *
 * 分隔符例外只给模板引用：`<包 id>:<模板名>` 两段各按既有名字规则。
 * ui.ts 的组件名与属性名规则一个字不改，斜杠与 @ 仍然拒绝。
 */
import { PACK_ID_PATTERN, SEMVER_PATTERN } from './constants.ts'
import { fileManifest, fileManifestText } from './files.ts'
import { sha256Hex } from './hash.ts'

/** 版号分隔符。只在模板引用里有意义，不参与组件名或属性名。 */
export const TEMPLATE_REF_SEPARATOR = ':'

/** 内置起稿模板：随工坊分发，不可被版柜登记覆盖。 */
export const BUILTIN_TEMPLATE_KINDS = ['minimal', 'family'] as const

export type BuiltinTemplateKind = (typeof BUILTIN_TEMPLATE_KINDS)[number]

export function isBuiltinTemplateName(value: unknown): value is BuiltinTemplateKind {
  return typeof value === 'string' && (BUILTIN_TEMPLATE_KINDS as readonly string[]).includes(value)
}

/** 一个包最多声明多少块版。与文件上限一样是静态闸，不靠运行时截断。 */
export const MAX_TEMPLATES = 32

/** 包根 templates 的一条声明。files 是包内相对路径，已去重并稳定排序。 */
export interface TemplateDeclaration {
  readonly name: string
  readonly version: string
  readonly files: readonly string[]
  /** 整份文件集合的内容哈希（路径与正文都进哈希）。 */
  readonly fingerprint: string
}

/** 解析后的模板引用。packId 为 null 表示内置版。 */
export interface TemplateRef {
  readonly packId: string | null
  readonly name: string
}

/**
 * 模板引用：内置版写裸名，自定义版写 `<包 id>:<模板名>`。
 * 只收这一种形态：多一个分隔符、带斜杠或 @、任一段不合名字规则都返回 undefined。
 */
export function parseTemplateRef(value: unknown): TemplateRef | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  if (value.includes('/') || value.includes('\\') || value.includes('@')) return undefined
  if (isBuiltinTemplateName(value)) return { packId: null, name: value }
  const parts = value.split(TEMPLATE_REF_SEPARATOR)
  if (parts.length !== 2) return undefined
  const [packId, name] = parts
  if (packId === undefined || name === undefined) return undefined
  if (!PACK_ID_PATTERN.test(packId) || !PACK_ID_PATTERN.test(name)) return undefined
  // 内置名不给带前缀：内置版不属于任何包，也不许被某个包冒充。
  if (isBuiltinTemplateName(name)) return undefined
  return { packId, name }
}

/** 版号文本。内置版不带前缀。 */
export function templateRefText(packId: string | null, name: string): string {
  return packId === null ? name : `${packId}${TEMPLATE_REF_SEPARATOR}${name}`
}

/**
 * 一块版的指纹：对声明的整份文件集合算内容哈希。
 * 路径、类别、每份正文的 sha256 与字节数都进哈希，顺序按路径码点固定。
 */
export function templateFingerprint(
  files: readonly { readonly path: string; readonly text: string }[],
): string {
  return sha256Hex(fileManifestText(fileManifest(files)))
}

/** 版号是不是合法形态（登记与钉版共用）。 */
export function isTemplateRef(value: unknown): boolean {
  return parseTemplateRef(value) !== undefined
}

/** 声明里的 version 必须是 semver：版号给人看，但写法仍按包的规矩。 */
export function isTemplateVersion(value: unknown): value is string {
  return typeof value === 'string' && SEMVER_PATTERN.test(value)
}