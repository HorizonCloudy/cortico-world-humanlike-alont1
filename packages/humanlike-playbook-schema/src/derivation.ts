/**
 * 派生记录（#62）：包根清单的可选字段 derived。
 *
 * 派生包记录父包身份与父包元信息快照，让「对比上游更新」不需要再猜父包是谁：
 * - parent.id / parent.version：父包身份；版本只认精确 semver，不接受区间。
 * - parent.digest：派生时父包内容的清单摘要（sha256，小写十六进制）。父包不可达或
 *   该版本已消失时，只能按它降级说明，不假装还能逐文件对比。
 * - parent.author / credits / license / homepage：派生时父包声明的元信息快照。
 *   它们只是事实记录，不构成再分发授权；是否还能派生由父包的许可与用户自己决定。
 *
 * 形状归属：
 * - 这是 playbook.yaml 的一个可选字段，不是 bundle 的新字段：单文件包的固定形状
 *   （format / formatVersion / pack / files / packMeta / manifest）不变，旧读取方不受影响。
 * - 不往 packMeta 塞额外字段：packMeta 只认 author / credits / license / homepage。
 * - 本记录不引用任何旁车文件，所以未引用文件检查（undeclaredPackFiles）不需要例外。
 *
 * 这里不写任何制作者名字：固定致谢（HorizonCloudy、ALonT1）属于本项目，留在工坊；
 * 本文件只定义通用的上限与形状。
 */
import { PACK_ID_PATTERN, SEMVER_PATTERN } from './constants.ts'
import {
  PACK_META_ITEM_MAX,
  PACK_META_LIST_MAX,
  dedupeStrings,
  metaTextLength,
  type PackMetaField,
} from './meta.ts'

/** 派生记录的格式版本；不兼容的变化才升它。 */
export const DERIVATION_FORMAT_VERSION = 1

/** 派生记录各字段的上限：元信息沿用包根同一口径。 */
export const DERIVATION_LIMITS = {
  /** parent.credits 快照的项数上限。 */
  maxCredits: PACK_META_LIST_MAX,
  /** parent.author / credits 单项、license、homepage 的字符上限。 */
  maxText: PACK_META_ITEM_MAX,
  /** note 的字符上限。 */
  maxNote: 2000,
} as const

/**
 * 父包身份与元信息快照。
 * 可选字段只在派生时有值时写入；空值不等于「父包没有声明」，读取方按缺失处理。
 */
export interface DerivationParent {
  /** 父包 id（小写字母、数字、点、下划线、连字符，1–64 位）。 */
  readonly id: string
  /** 父包版本：精确 semver。 */
  readonly version: string
  /** 派生时父包清单的 sha256（64 位小写十六进制）；用于父包不可达时的降级说明。 */
  readonly digest?: string
  /** 派生时父包声明的作者。 */
  readonly author?: PackMetaField
  /** 派生时父包声明的致谢（去重保序）。 */
  readonly credits?: readonly string[]
  /** 派生时父包声明的许可（原样记录，不代表已获授权）。 */
  readonly license?: string
  /** 派生时父包声明的主页。 */
  readonly homepage?: string
}

/** 包根清单的派生记录。 */
export interface DerivationRecord {
  readonly formatVersion: typeof DERIVATION_FORMAT_VERSION
  readonly parent: DerivationParent
  /** 可选说明：为什么派生、父包从哪来。有长度上限。 */
  readonly note?: string
}

/** 一条记录问题：字段路径 + 原因，调用方按自己的错误码上报。 */
export interface DerivationProblem {
  readonly field: string
  readonly message: string
}

export type DerivationRead =
  | { readonly ok: true; readonly record: DerivationRecord }
  | { readonly ok: false; readonly problems: readonly DerivationProblem[] }

const DIGEST_PATTERN = /^[0-9a-f]{64}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const unknownKeys = (record: Record<string, unknown>, allowed: readonly string[]): string[] =>
  Object.keys(record).filter((key) => !allowed.includes(key))

const DERIVATION_KEYS = ['formatVersion', 'parent', 'note'] as const
const PARENT_KEYS = ['id', 'version', 'digest', 'author', 'credits', 'license', 'homepage'] as const

/** 单项文本的长度与空值检查；返回规范化后的文本或问题。 */
function textValue(
  raw: unknown,
  field: string,
  problems: DerivationProblem[],
): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') {
    problems.push({ field, message: `${field} 必须是非空字符串` })
    return undefined
  }
  const text = raw.trim()
  if (metaTextLength(text) > DERIVATION_LIMITS.maxText) {
    problems.push({
      field,
      message: `${field} 超过 ${DERIVATION_LIMITS.maxText} 字符上限（不截断）`,
    })
    return undefined
  }
  return text
}

/** author / credits：单个字符串或字符串数组，去重保序，项数与单项长度都有上限。 */
function listValue(
  raw: unknown,
  field: string,
  problems: DerivationProblem[],
): string[] | undefined {
  if (typeof raw === 'string') {
    const single = textValue(raw, field, problems)
    return single === undefined ? undefined : [single]
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push({ field, message: `${field} 必须是非空字符串或非空字符串数组` })
    return undefined
  }
  if (raw.length > DERIVATION_LIMITS.maxCredits) {
    problems.push({
      field,
      message: `${field} 最多 ${DERIVATION_LIMITS.maxCredits} 项，现在有 ${raw.length} 项（不截断）`,
    })
    return undefined
  }
  const items: string[] = []
  let bad = false
  for (const [index, item] of raw.entries()) {
    const text = textValue(item, `${field}[${index}]`, problems)
    if (text === undefined) {
      bad = true
      continue
    }
    items.push(text)
  }
  return bad ? undefined : dedupeStrings(items)
}

/**
 * 读并校验一份派生记录（playbook.yaml 里 `derived` 的值）。
 * 全部问题一次收齐；通过时返回规范副本（数组已去重、文本已去空白）。
 */
export function readDerivation(raw: unknown): DerivationRead {
  const problems: DerivationProblem[] = []
  if (!isRecord(raw)) {
    return { ok: false, problems: [{ field: 'derived', message: 'derived 必须是对象' }] }
  }
  const extra = unknownKeys(raw, DERIVATION_KEYS)
  if (extra.length > 0) {
    problems.push({ field: 'derived', message: `derived 有未知字段：${extra.join('、')}` })
  }
  if (raw['formatVersion'] !== DERIVATION_FORMAT_VERSION) {
    problems.push({
      field: 'derived.formatVersion',
      message: `derived.formatVersion 必须是 ${DERIVATION_FORMAT_VERSION}，现在是 ${String(raw['formatVersion'])}`,
    })
  }

  const parentRaw = raw['parent']
  let parent: DerivationParent | undefined
  if (!isRecord(parentRaw)) {
    problems.push({ field: 'derived.parent', message: 'derived.parent 必须是对象' })
  } else {
    const parentExtra = unknownKeys(parentRaw, PARENT_KEYS)
    if (parentExtra.length > 0) {
      problems.push({
        field: 'derived.parent',
        message: `derived.parent 有未知字段：${parentExtra.join('、')}`,
      })
    }
    const id = parentRaw['id']
    if (typeof id !== 'string' || !PACK_ID_PATTERN.test(id)) {
      problems.push({
        field: 'derived.parent.id',
        message: 'derived.parent.id 必须是 1–64 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
      })
    }
    const version = parentRaw['version']
    if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) {
      problems.push({
        field: 'derived.parent.version',
        message: `derived.parent.version 必须是精确 semver（如 1.2.3），不接受区间：${String(version)}`,
      })
    }
    const digest = parentRaw['digest']
    if (digest !== undefined && (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest))) {
      problems.push({
        field: 'derived.parent.digest',
        message: 'derived.parent.digest 必须是 64 位小写十六进制 sha256',
      })
    }
    const author = parentRaw['author'] === undefined ? undefined : listValue(parentRaw['author'], 'derived.parent.author', problems)
    const credits = parentRaw['credits'] === undefined ? undefined : listValue(parentRaw['credits'], 'derived.parent.credits', problems)
    const license = parentRaw['license'] === undefined ? undefined : textValue(parentRaw['license'], 'derived.parent.license', problems)
    const homepage = parentRaw['homepage'] === undefined ? undefined : textValue(parentRaw['homepage'], 'derived.parent.homepage', problems)
    if (
      typeof id === 'string' &&
      PACK_ID_PATTERN.test(id) &&
      typeof version === 'string' &&
      SEMVER_PATTERN.test(version)
    ) {
      parent = {
        id,
        version,
        ...(digest === undefined ? {} : { digest: digest as string }),
        ...(author === undefined ? {} : { author }),
        ...(credits === undefined ? {} : { credits }),
        ...(license === undefined ? {} : { license }),
        ...(homepage === undefined ? {} : { homepage }),
      }
    }
  }

  let note: string | undefined
  if (raw['note'] !== undefined) {
    if (typeof raw['note'] !== 'string' || raw['note'].trim() === '') {
      problems.push({ field: 'derived.note', message: 'derived.note 必须是非空字符串' })
    } else if (metaTextLength(raw['note'].trim()) > DERIVATION_LIMITS.maxNote) {
      problems.push({
        field: 'derived.note',
        message: `derived.note 超过 ${DERIVATION_LIMITS.maxNote} 字符上限（不截断）`,
      })
    } else {
      note = raw['note'].trim()
    }
  }

  if (problems.length > 0 || parent === undefined) return { ok: false, problems }
  return {
    ok: true,
    record: {
      formatVersion: DERIVATION_FORMAT_VERSION,
      parent,
      ...(note === undefined ? {} : { note }),
    },
  }
}

/** 记录里的父包身份串：回执、对比与错误文案共用同一写法。 */
export function derivationParentLabel(parent: DerivationParent): string {
  return `${parent.id}@${parent.version}`
}
