import { PACK_ID_PATTERN, SEMVER_PATTERN } from './constants.ts'
import { sha256Hex, sortBundleFiles } from './hash.ts'
import { utf8Length } from './measure.ts'
import type { PackFile } from './types.ts'

export const BUILTIN_TEMPLATE_KINDS = ['minimal', 'family'] as const
export type BuiltinTemplateKind = (typeof BUILTIN_TEMPLATE_KINDS)[number]
export const MAX_TEMPLATES = 32
export const TEMPLATE_REF_SEPARATOR = ':'

export interface TemplateDeclaration {
  readonly name: string
  readonly version: string
  readonly files: readonly string[]
  /** 文件名和原文共同决定内容身份，声明版本只供展示。 */
  readonly fingerprint: string
}

export type TemplateRef =
  | { readonly packId: null; readonly name: BuiltinTemplateKind }
  | { readonly packId: string; readonly name: string }

export function isBuiltinTemplateName(value: unknown): value is BuiltinTemplateKind {
  return typeof value === 'string' && BUILTIN_TEMPLATE_KINDS.some((name) => name === value)
}

export function isTemplateVersion(value: unknown): value is string {
  return typeof value === 'string' && SEMVER_PATTERN.test(value)
}

export function parseTemplateRef(value: unknown): TemplateRef | undefined {
  if (isBuiltinTemplateName(value)) return { packId: null, name: value }
  if (typeof value !== 'string') return undefined
  const parts = value.split(TEMPLATE_REF_SEPARATOR)
  if (parts.length !== 2) return undefined
  const [packId, name] = parts
  if (!packId || !name || !PACK_ID_PATTERN.test(packId) || !PACK_ID_PATTERN.test(name) || isBuiltinTemplateName(name)) {
    return undefined
  }
  return { packId, name }
}

export function isTemplateRef(value: unknown): value is string {
  return parseTemplateRef(value) !== undefined
}

export function templateRefText(ref: TemplateRef): string {
  return ref.packId === null ? ref.name : ref.packId + TEMPLATE_REF_SEPARATOR + ref.name
}

/** 与执行壳的包内容指纹保持相同的路径顺序和 UTF-8 长度口径。 */
export function templateFingerprint(files: readonly PackFile[]): string {
  const body = sortBundleFiles(files).map(({ path, text }) => `${path}\0${utf8Length(text)}\0${text}\0`)
  return sha256Hex(body.join(''))
}
