/**
 * 包根元信息（author / credits / license / homepage）的共享口径。
 *
 * 壳的校验器、工坊的读写与单文件 bundle 都用这一份：
 * - 字段表是唯一来源：键序（author、credits、homepage、license）也是摘要的规范键序；
 * - author / credits 允许单个字符串或字符串数组，license / homepage 只认字符串；
 * - 每项有长度上限、数组有项数上限，数组去重保序（先出现的写法胜出）；
 * - 空串、空白项、超出上限的写法一律不合法，调用方按各自的口径报错或当作未声明。
 *
 * 这里不写任何制作者名字：固定致谢（HorizonCloudy、ALonT1）属于本项目，留在工坊。
 */
import { compareCodePoints } from './hash.ts'
import { codePointLength } from './measure.ts'

/** author / credits 的取值：单个字符串或字符串数组。 */
export type PackMetaField = string | readonly string[]

/** 包根清单的元信息字段；全部可选。 */
export interface PackMeta {
  readonly author?: PackMetaField
  readonly credits?: PackMetaField
  readonly license?: string
  readonly homepage?: string
}

/** 字段的取值种类：text 只认字符串，text-or-list 还认字符串数组。 */
export type PackMetaValueKind = 'text' | 'text-or-list'

export interface PackMetaFieldSpec {
  readonly key: keyof PackMeta
  readonly kind: PackMetaValueKind
  /** 回执里显示的中文名。 */
  readonly label: string
}

/** 单个元信息字符串的长度上限（按码点计）。 */
export const PACK_META_ITEM_MAX = 500
/** author / credits 数组的项数上限。 */
export const PACK_META_LIST_MAX = 32

/**
 * 元信息字段的唯一描述表：读取、写入、摘要、规范形状、根清单校验与 bundle 校验
 * 都从这张表出发。顺序也是规范键序。
 */
export const PACK_META_FIELDS: readonly PackMetaFieldSpec[] = [
  { key: 'author', kind: 'text-or-list', label: '包作者' },
  { key: 'credits', kind: 'text-or-list', label: '致谢' },
  { key: 'homepage', kind: 'text', label: '主页' },
  { key: 'license', kind: 'text', label: '许可' },
]

/** 由字段表派生的键集合：bundle 与根清单校验未知键时用，不再另写一份。 */
export const PACK_META_KEYS: readonly (keyof PackMeta)[] = PACK_META_FIELDS.map((field) => field.key)

/** 字符串按码点计长：代理对算一个字，与文件字节上限无关。 */
export const metaTextLength = codePointLength

/** 去空白、去空串、去重保序。 */
export function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const value = raw.trim()
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/** 单值或数组统一成去空白、去空串、去重的字符串数组（保留首次出现的顺序）。 */
export function listOf(value: PackMetaField | undefined): string[] {
  if (value === undefined) return []
  return dedupeStrings(typeof value === 'string' ? [value] : value)
}

/** 比较用的归一形状：author / credits 变去重数组，license / homepage 去空白。 */
export interface NormalizedPackMeta {
  readonly author: string[]
  readonly credits: string[]
  readonly license?: string
  readonly homepage?: string
}

export function normalizePackMeta(meta: PackMeta): NormalizedPackMeta {
  const license = meta.license?.trim()
  const homepage = meta.homepage?.trim()
  return {
    author: listOf(meta.author),
    credits: listOf(meta.credits),
    ...(license === undefined || license === '' ? {} : { license }),
    ...(homepage === undefined || homepage === '' ? {} : { homepage }),
  }
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index])

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((item) => right.has(item))
}

/**
 * 两份元信息是否等价。
 * author 按归一后的顺序逐项比较；credits 是按集合比较（致谢的顺序不影响含义）；
 * license / homepage 去空白后比较。
 */
export function samePackMeta(a: PackMeta, b: PackMeta): boolean {
  const left = normalizePackMeta(a)
  const right = normalizePackMeta(b)
  return (
    sameList(left.author, right.author) &&
    sameSet(left.credits, right.credits) &&
    left.license === right.license &&
    left.homepage === right.homepage
  )
}

/** 回执里的一行人话；没有声明的字段直接不出现，不写「未知」。字段顺序来自字段表。 */
export function formatPackMeta(meta: PackMeta): string {
  const parts: string[] = []
  for (const field of PACK_META_FIELDS) {
    const value = meta[field.key]
    if (value === undefined) continue
    if (field.kind === 'text') {
      const text = typeof value === 'string' ? value.trim() : ''
      if (text !== '') parts.push(`${field.label}：${text}`)
      continue
    }
    const list = listOf(Array.isArray(value) ? value : typeof value === 'string' ? value : undefined)
    if (list.length > 0) parts.push(`${field.label}：${list.join('、')}`)
  }
  return parts.join('；')
}

/** 只在有值时保留键，并按字段表的规范键序重建：写文件与摘要都走这一份。 */
export function canonicalPackMeta(meta: PackMeta): PackMeta {
  const out: { -readonly [K in keyof PackMeta]: PackMeta[K] } = {}
  for (const field of PACK_META_FIELDS) {
    const value = meta[field.key]
    if (value === undefined) continue
    Object.assign(out, {
      [field.key]: Array.isArray(value) ? dedupeStrings(value) : value,
    })
  }
  return out
}

/** packMeta 的固定键序文本：同一份元信息永远同一段序列化结果。 */
export function packMetaDigestText(meta: PackMeta): string {
  const parts: string[] = []
  for (const field of PACK_META_FIELDS) {
    const value = meta[field.key]
    if (value === undefined) continue
    parts.push(`${JSON.stringify(field.key)}:${JSON.stringify(value)}`)
  }
  return `{${parts.join(',')}}`
}

/**
 * 规范化 JSON 文本：对象键按码点排序、数组保序、原始值走 JSON.stringify。
 * 签名覆盖的文本用它编码：同一份值不因键的插入顺序不同而得到不同签名。
 * 只接受 JSON 值（undefined / 函数 / 符号按 JSON 语义丢弃或变 null）。
 */
export function stableJsonText(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonText(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareCodePoints)
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJsonText(record[key])}`).join(',')}}`
}

/**
 * 单个元信息字段的校验；合法返回 undefined，否则返回带字段名的原因。
 * 根清单校验与 bundle 的 packMeta 校验共用它，两条入口不会各定一套规则。
 */
export function packMetaProblem(key: keyof PackMeta, value: unknown): string | undefined {
  const spec = PACK_META_FIELDS.find((field) => field.key === key)
  if (spec === undefined) return `packMeta 有未知字段：${String(key)}`

  const checkText = (text: string): string | undefined =>
    metaTextLength(text) > PACK_META_ITEM_MAX
      ? `packMeta.${key} 超过 ${PACK_META_ITEM_MAX} 字符上限`
      : undefined

  if (spec.kind === 'text') {
    if (typeof value !== 'string' || value.trim() === '') {
      return `packMeta.${key} 必须是非空字符串`
    }
    return checkText(value.trim())
  }
  if (typeof value === 'string') {
    if (value.trim() === '') return `packMeta.${key} 不能是空字符串`
    return checkText(value.trim())
  }
  if (!Array.isArray(value) || value.length === 0) {
    return `packMeta.${key} 必须是非空字符串数组`
  }
  if (value.length > PACK_META_LIST_MAX) {
    return `packMeta.${key} 最多 ${PACK_META_LIST_MAX} 项，现在有 ${value.length} 项`
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      return `packMeta.${key} 的每一项都必须是非空字符串`
    }
    const problem = checkText(item.trim())
    if (problem !== undefined) return problem
  }
  return undefined
}

/**
 * 把一个已解析的 YAML 值收敛成元信息字段；读不懂、超限就是 undefined（当作未声明）。
 * 工坊读包根清单用它，与共享校验器的判定口径一致。
 */
export function metaValueOf(key: keyof PackMeta, raw: unknown): PackMetaField | undefined {
  if (raw === undefined || raw === null) return undefined
  const spec = PACK_META_FIELDS.find((field) => field.key === key)
  if (spec === undefined) return undefined
  if (spec.kind === 'text') {
    return typeof raw === 'string' && raw.trim() !== '' && metaTextLength(raw.trim()) <= PACK_META_ITEM_MAX
      ? raw.trim()
      : undefined
  }
  if (typeof raw === 'string') {
    return raw.trim() !== '' && metaTextLength(raw.trim()) <= PACK_META_ITEM_MAX ? raw.trim() : undefined
  }
  if (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.length <= PACK_META_LIST_MAX &&
    raw.every(
      (item) =>
        typeof item === 'string' &&
        item.trim() !== '' &&
        metaTextLength(item.trim()) <= PACK_META_ITEM_MAX,
    )
  ) {
    return dedupeStrings(raw as string[])
  }
  return undefined
}
