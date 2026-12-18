/**
 * 单文件包格式（工坊导出 / 导入共用，壳导入也用它）。
 *
 * 一个 bundle 是一份 JSON：
 * - `format` / `formatVersion`：格式身份与格式版本，导入时先核这两个；
 * - `createdWith`：导出方的工坊名与共享 schema / World API 版本，只作诊断信息，**不进摘要**；
 *   工坊升级后同一份包的摘要不变，导入方也不需要认识导出方版本；
 * - `pack`：包身份（id、version）与清单声明的 schemaVersion / hostApi，导入时与包根清单核对；
 * - `files`：相对包根的路径与原文，按路径码点严格排序且不得重复；
 * - `packMeta`（v2 起可选）：包根元信息（author / credits / license / homepage）的副本，进摘要；
 * - `manifest.digest`：对 `format`、`formatVersion`、`pack`、`files` 与可选 `packMeta`
 *   做固定形状序列化后的 sha256。
 *
 * 摘要不是对任意对象做「稳定 JSON」：只序列化上面这个固定形状，字段顺序写死，
 * 字符串走 JSON.stringify 的转义。这样既不受输入键序影响，也不会被整数样式的键、
 * `__proto__`、`undefined`、`Date`、`BigInt` 之类的东西悄悄改掉结果。
 *
 * 本文件只做格式与哈希，不碰磁盘、不执行包内代码；包内容仍交给 validatePack。
 * 哈希是手写的 sha256（不用 node:crypto），共享包在浏览器与 Node 里都能跑。
 */
import { MAX_FILES, MAX_FILE_BYTES, ROOT_FILE, SCHEMA_VERSION, WORLD_API } from './constants.ts'
import { utf8Length } from './measure.ts'
import {
  PACK_META_FIELDS,
  PACK_META_KEYS,
  canonicalPackMeta,
  packMetaDigestText,
  packMetaProblem,
  type PackMeta,
} from './meta.ts'
import { normalizePath } from './validate.ts'
import type { HostApi, ModuleManifest, PackFile, Playbook, ValidationIssue } from './types.ts'

export const BUNDLE_FORMAT = 'humanlike-workshop-bundle'
/**
 * 当前写出的格式版本。
 * - v1：没有 packMeta。
 * - v2：可选的 packMeta（包根元信息副本，进摘要）。
 * 读取仍接受 v1（旧 bundle 照常导入，摘要按它自己的版本重算）。
 */
export const BUNDLE_FORMAT_VERSION = 2
/** 仍能读的最低版本。 */
export const MIN_BUNDLE_FORMAT_VERSION = 1
export const BUNDLE_MANIFEST_ALGORITHM = 'sha256'
export const WORKSHOP_PACKAGE_NAME = 'cortico-world-humanlike-workshop'

/**
 * 单个 bundle 的读取上限。
 * 共享校验器允许最多 MAX_FILES 个文件、每个 MAX_FILE_BYTES，即 128 MiB 正文；
 * JSON 转义还会膨胀（换行变 2 倍，控制字符最多 6 倍），所以上限取正文的两倍留余量。
 * 极端病态内容（几乎全是控制字符）仍可能超过这里，导入会以 E_BUNDLE_LIMIT 拒绝；
 * README 写明了这一点，不假装它是无限。
 */
export const MAX_BUNDLE_BYTES = 2 * MAX_FILES * MAX_FILE_BYTES

/** 宿主放弃调用时的统一文案；带码的失败再各自套上 E_*。 */
export const BUNDLE_CANCELLED_MESSAGE = '已取消：宿主放弃了本次调用'

/** 自己的稳定错误码：调用方按码分支，不按 reason 文案分支。 */
export const BUNDLE_ERROR_CODES = {
  /** 文件不是合法 JSON。 */
  JSON: 'E_BUNDLE_JSON',
  /** 顶层或字段形状不对（缺字段、类型不对、未知字段、文件未排序或重复）。 */
  SHAPE: 'E_BUNDLE_SHAPE',
  /** format 不是 humanlike-workshop-bundle。 */
  FORMAT: 'E_BUNDLE_FORMAT',
  /** formatVersion 不是支持的版本。 */
  VERSION: 'E_BUNDLE_VERSION',
  /** 清单哈希与内容不符。 */
  HASH: 'E_BUNDLE_HASH',
  /** 包内容没通过共享校验器；issues 里是共享错误码。 */
  PACK: 'E_BUNDLE_PACK',
  /** 路径不合法（归一化失败）、越界、UNC/设备路径、符号链接越界或目标不是普通文件/目录。 */
  PATH: 'E_BUNDLE_PATH',
  /** 文件或目录不存在、不可读。 */
  NOT_FOUND: 'E_BUNDLE_NOT_FOUND',
  /** 超过读取上限。 */
  LIMIT: 'E_BUNDLE_LIMIT',
  /** 目标已存在，需要显式覆盖确认。 */
  TARGET: 'E_BUNDLE_TARGET',
  /** 来源类型还没支持。 */
  UNSUPPORTED: 'E_BUNDLE_UNSUPPORTED',
  /** 制作者身份为空：导出前必须填写 author，不编造。 */
  AUTHOR: 'E_BUNDLE_AUTHOR',
  /** 写盘失败。 */
  WRITE: 'E_BUNDLE_WRITE',
  /** 宿主放弃了本次调用。 */
  CANCELLED: 'E_BUNDLE_CANCELLED',
} as const

export type BundleErrorCode = (typeof BUNDLE_ERROR_CODES)[keyof typeof BUNDLE_ERROR_CODES]

/**
 * 失败结果。判别联合：只有 E_BUNDLE_PACK 带共享校验器的逐条 issues，
 * 其他码没有 issues 字段，调用方按 code 收窄。
 */
export type BundleFailure =
  | {
      readonly ok: false
      readonly code: typeof BUNDLE_ERROR_CODES.PACK
      readonly reason: string
      readonly issues: readonly ValidationIssue[]
    }
  | {
      readonly ok: false
      readonly code: Exclude<BundleErrorCode, typeof BUNDLE_ERROR_CODES.PACK>
      readonly reason: string
    }

export function bundleFailure(
  code: typeof BUNDLE_ERROR_CODES.PACK,
  reason: string,
  issues: readonly ValidationIssue[],
): BundleFailure
export function bundleFailure(
  code: Exclude<BundleErrorCode, typeof BUNDLE_ERROR_CODES.PACK>,
  reason: string,
): BundleFailure
export function bundleFailure(
  code: BundleErrorCode,
  reason: string,
  issues?: readonly ValidationIssue[],
): BundleFailure {
  if (code === BUNDLE_ERROR_CODES.PACK) {
    return { ok: false, code, reason, issues: issues ?? [] }
  }
  return { ok: false, code, reason }
}

/** 取消的失败结果：文案与码一处定义，导出 / 导入共用。 */
export const cancelledFailure = (): BundleFailure =>
  bundleFailure(BUNDLE_ERROR_CODES.CANCELLED, BUNDLE_CANCELLED_MESSAGE)

/* ── sha256：纯 TS，不依赖 node 或 DOM ─────────────────────────── */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const SHA256_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

/** 循环右移；bits 取 1–31。 */
const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits))

/**
 * UTF-8 编码，与 TextEncoder / Buffer 逐字节一致：
 * 合法代理对编码成 4 字节，落单的代理替换成 U+FFFD（不编出代理自身的 3 字节）。
 */
function utf8Bytes(text: string): Uint8Array {
  const out = new Uint8Array(utf8Length(text))
  let at = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        const point = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        out[at++] = 0xf0 | (point >> 18)
        out[at++] = 0x80 | ((point >> 12) & 0x3f)
        out[at++] = 0x80 | ((point >> 6) & 0x3f)
        out[at++] = 0x80 | (point & 0x3f)
        index += 1
        continue
      }
      out[at++] = 0xef
      out[at++] = 0xbf
      out[at++] = 0xbd
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out[at++] = 0xef
      out[at++] = 0xbf
      out[at++] = 0xbd
      continue
    }
    if (code <= 0x7f) {
      out[at++] = code
    } else if (code <= 0x7ff) {
      out[at++] = 0xc0 | (code >> 6)
      out[at++] = 0x80 | (code & 0x3f)
    } else {
      out[at++] = 0xe0 | (code >> 12)
      out[at++] = 0x80 | ((code >> 6) & 0x3f)
      out[at++] = 0x80 | (code & 0x3f)
    }
  }
  return out
}

/** sha256（UTF-8 输入，小写十六进制输出）。与 node:crypto 的 createHash('sha256') 同结果。 */
export function sha256Hex(text: string): string {
  const bytes = utf8Bytes(text)
  const bitLength = bytes.length * 8
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const data = new Uint8Array(paddedLength)
  data.set(bytes)
  data[bytes.length] = 0x80
  const view = new DataView(data.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000))
  view.setUint32(paddedLength - 4, bitLength >>> 0)

  const h = new Uint32Array(SHA256_H)
  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4)
    for (let index = 16; index < 64; index += 1) {
      const x = w[index - 15] ?? 0
      const y = w[index - 2] ?? 0
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)
      w[index] = ((w[index - 16] ?? 0) + s0 + (w[index - 7] ?? 0) + s1) >>> 0
    }
    let a = h[0] ?? 0
    let b = h[1] ?? 0
    let c = h[2] ?? 0
    let d = h[3] ?? 0
    let e = h[4] ?? 0
    let f = h[5] ?? 0
    let g = h[6] ?? 0
    let k = h[7] ?? 0
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (k + s1 + ch + (SHA256_K[index] ?? 0) + (w[index] ?? 0)) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      k = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h[0] = ((h[0] ?? 0) + a) >>> 0
    h[1] = ((h[1] ?? 0) + b) >>> 0
    h[2] = ((h[2] ?? 0) + c) >>> 0
    h[3] = ((h[3] ?? 0) + d) >>> 0
    h[4] = ((h[4] ?? 0) + e) >>> 0
    h[5] = ((h[5] ?? 0) + f) >>> 0
    h[6] = ((h[6] ?? 0) + g) >>> 0
    h[7] = ((h[7] ?? 0) + k) >>> 0
  }
  let hex = ''
  for (const word of h) hex += word.toString(16).padStart(8, '0')
  return hex
}

/* ── 类型 ───────────────────────────────────────────────────────── */

export interface BundleFile {
  readonly path: string
  readonly text: string
}

export interface BundlePack {
  readonly id: string
  readonly version: string
  readonly schemaVersion: number
  readonly hostApi: HostApi
}

export interface BundleCreatedWith {
  readonly workshop: string
  readonly schemaVersion: number
  readonly worldApi: number
}

/** bundle 里的内容：manifest 之外的全部字段。 */
export interface BundleContent {
  readonly format: typeof BUNDLE_FORMAT
  readonly formatVersion: number
  readonly createdWith: BundleCreatedWith
  readonly pack: BundlePack
  readonly files: readonly BundleFile[]
  /**
   * 包根元信息（author / credits / license / homepage）的副本。
   * 可选（v1 没有）：有则进摘要，导入时再与包根清单核对。
   */
  readonly packMeta?: PackMeta
}

export interface BundleManifest {
  readonly algorithm: typeof BUNDLE_MANIFEST_ALGORITHM
  readonly digest: string
}

export interface Bundle extends BundleContent {
  readonly manifest: BundleManifest
}

/* ── 排序与稳定序列化 ──────────────────────────────────────────── */

/** 按 Unicode 码点比较；跨平台稳定，不受 UTF-16 代理对影响。 */
export function compareCodePoints(a: string, b: string): number {
  const left = [...a]
  const right = [...b]
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0)
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  return left.length - right.length
}

/** 包文件按路径码点排序；导出与哈希都依赖这个顺序。 */
export function sortBundleFiles(files: readonly BundleFile[]): BundleFile[] {
  return [...files].sort((a, b) => compareCodePoints(a.path, b.path))
}

const quote = (value: string): string => JSON.stringify(value)

/**
 * 摘要覆盖的固定形状：format、formatVersion、pack、files，以及可选的 packMeta。
 * 字段顺序写死；createdWith 不进摘要（只是诊断元信息）。
 * packMeta 只在存在时追加在末尾，所以没有它的旧 bundle 摘要完全不变。
 */
function digestText(content: BundleContent): string {
  const files = content.files
    .map((file) => `{"path":${quote(file.path)},"text":${quote(file.text)}}`)
    .join(',')
  const pack =
    `{"id":${quote(content.pack.id)}` +
    `,"version":${quote(content.pack.version)}` +
    `,"schemaVersion":${JSON.stringify(content.pack.schemaVersion)}` +
    `,"hostApi":${JSON.stringify(content.pack.hostApi)}}`
  const packMeta =
    content.packMeta === undefined ? '' : `,"packMeta":${packMetaDigestText(content.packMeta)}`
  return (
    `{"format":${quote(content.format)}` +
    `,"formatVersion":${JSON.stringify(content.formatVersion)}` +
    `,"pack":${pack}` +
    `,"files":[${files}]${packMeta}}`
  )
}

/* ── 构建与摘要 ─────────────────────────────────────────────────── */

/** 内容对象：manifest 之外的全部字段。 */
export function bundleContentOf(
  files: readonly BundleFile[],
  pack: BundlePack,
  packMeta?: PackMeta,
): BundleContent {
  return {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_FORMAT_VERSION,
    createdWith: {
      workshop: WORKSHOP_PACKAGE_NAME,
      schemaVersion: SCHEMA_VERSION,
      worldApi: WORLD_API,
    },
    pack,
    files: sortBundleFiles(files),
    ...(packMeta === undefined ? {} : { packMeta: canonicalPackMeta(packMeta) }),
  }
}

/** 清单摘要：对固定形状做 sha256，小写十六进制。 */
export function bundleDigest(content: BundleContent): string {
  return sha256Hex(digestText(content))
}

/**
 * 组一份 bundle。这里不校验包内容：调用方（导出）先跑 validatePack；
 * 导入侧无论如何都会重新校验，低层函数留给测试构造坏包。
 * packMeta 可选：给了就进摘要，导入时再与包根清单核对。
 */
export function buildBundle(
  files: readonly BundleFile[],
  playbook: Playbook,
  packMeta?: PackMeta,
): Bundle {
  const content = bundleContentOf(
    files,
    {
      id: playbook.id,
      version: playbook.version,
      schemaVersion: playbook.schemaVersion,
      hostApi: playbook.hostApi,
    },
    packMeta,
  )
  return {
    ...content,
    manifest: { algorithm: BUNDLE_MANIFEST_ALGORITHM, digest: bundleDigest(content) },
  }
}

/** 落盘文本：两空格缩进 + 末尾换行；字段顺序由构建顺序固定，可逐字节复现。 */
export function bundleText(bundle: Bundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`
}

/* ── 解析与核验 ─────────────────────────────────────────────────── */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== ''

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const DIGEST_PATTERN = /^[0-9a-f]{64}$/

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(record).filter((key) => !allowed.includes(key))
}

type Verified = { readonly ok: true; readonly bundle: Bundle } | BundleFailure

type PackMetaRead = { readonly ok: true; readonly meta: PackMeta } | BundleFailure

type MutableMeta = { -readonly [K in keyof PackMeta]: PackMeta[K] }

/** packMeta 的形状：只认字段表里的键，取值规则也由字段表定义（空数组不算声明）。 */
function readBundlePackMeta(raw: unknown): PackMetaRead {
  if (!isRecord(raw)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'packMeta 必须是对象')
  const extra = unknownKeys(raw, PACK_META_KEYS)
  if (extra.length > 0) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `packMeta 有未知字段：${extra.join('、')}`)
  }

  const meta: MutableMeta = {}
  for (const field of PACK_META_FIELDS) {
    if (!Object.hasOwn(raw, field.key)) continue
    const value = raw[field.key]
    const problem = packMetaProblem(field.key, value)
    if (problem !== undefined) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, problem)
    Object.assign(meta, { [field.key]: Array.isArray(value) ? [...value] : value })
  }
  return { ok: true, meta }
}

/** 格式不变量：files 必须按路径码点严格排序，且不得有重复路径。 */
function filesInvariant(files: readonly BundleFile[]): BundleFailure | undefined {
  for (let index = 1; index < files.length; index += 1) {
    const previous = files[index - 1]
    const current = files[index]
    if (previous === undefined || current === undefined) continue
    const order = compareCodePoints(previous.path, current.path)
    if (order === 0) {
      return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `files 里有重复路径：${current.path}`)
    }
    if (order > 0) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `files 必须按路径码点排序：${previous.path} 不能排在 ${current.path} 之前`,
      )
    }
  }
  return undefined
}

/**
 * 核验一份已解析的 bundle：format → formatVersion → 形状 → 格式不变量 → 清单哈希。
 * 版本先于形状：更新的 bundle 带新字段时，旧读取方报的是版本错误，而不是「未知字段」。
 * 不做包内容校验（那需要共享实现表，由导入侧接着跑 validatePack）。
 */
export function verifyBundle(raw: unknown): Verified {
  if (!isRecord(raw)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'bundle 顶层必须是 JSON 对象')

  if (raw['format'] !== BUNDLE_FORMAT) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.FORMAT,
      `不认识的包文件格式：${String(raw['format'])}；本工坊只认 ${BUNDLE_FORMAT}`,
    )
  }
  const formatVersion = raw['formatVersion']
  if (
    typeof formatVersion !== 'number' ||
    !Number.isInteger(formatVersion) ||
    formatVersion < MIN_BUNDLE_FORMAT_VERSION ||
    formatVersion > BUNDLE_FORMAT_VERSION
  ) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.VERSION,
      `包文件格式版本 ${String(formatVersion)} 不兼容：本工坊支持 ${MIN_BUNDLE_FORMAT_VERSION}–${BUNDLE_FORMAT_VERSION}。请升级工坊，或让导出方按 ${BUNDLE_FORMAT_VERSION} 重新导出。`,
    )
  }

  const extra = unknownKeys(raw, [
    'format',
    'formatVersion',
    'createdWith',
    'pack',
    'files',
    'packMeta',
    'manifest',
  ])
  if (extra.length > 0) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `bundle 有未知字段：${extra.join('、')}`)
  }

  const createdWith = raw['createdWith']
  if (!isRecord(createdWith)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'createdWith 必须是对象')
  const createdExtra = unknownKeys(createdWith, ['workshop', 'schemaVersion', 'worldApi'])
  if (createdExtra.length > 0) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `createdWith 有未知字段：${createdExtra.join('、')}`)
  }
  if (!isNonEmptyString(createdWith['workshop'])) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'createdWith.workshop 必须是非空字符串')
  }
  if (!isNumber(createdWith['schemaVersion']) || !isNumber(createdWith['worldApi'])) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'createdWith.schemaVersion / worldApi 必须是数字')
  }

  const pack = raw['pack']
  if (!isRecord(pack)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'pack 必须是对象')
  const packExtra = unknownKeys(pack, ['id', 'version', 'schemaVersion', 'hostApi'])
  if (packExtra.length > 0) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `pack 有未知字段：${packExtra.join('、')}`)
  }
  if (!isNonEmptyString(pack['id']) || !isNonEmptyString(pack['version'])) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'pack.id / pack.version 必须是非空字符串')
  }
  if (!isNumber(pack['schemaVersion'])) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'pack.schemaVersion 必须是数字')
  }
  if (!isNumber(pack['hostApi']) && typeof pack['hostApi'] !== 'string') {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'pack.hostApi 必须是数字或字符串')
  }

  const files = raw['files']
  if (!Array.isArray(files)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'files 必须是数组')
  const parsedFiles: BundleFile[] = []
  for (const [index, item] of files.entries()) {
    if (!isRecord(item)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `files[${index}] 必须是对象`)
    const itemExtra = unknownKeys(item, ['path', 'text'])
    if (itemExtra.length > 0) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `files[${index}] 有未知字段：${itemExtra.join('、')}`,
      )
    }
    if (typeof item['path'] !== 'string' || typeof item['text'] !== 'string') {
      return bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `files[${index}] 必须是 {path: string, text: string}`,
      )
    }
    parsedFiles.push({ path: item['path'], text: item['text'] })
  }
  const invariant = filesInvariant(parsedFiles)
  if (invariant !== undefined) return invariant

  let packMeta: PackMeta | undefined
  if (Object.hasOwn(raw, 'packMeta')) {
    // packMeta 是 v2 才有的字段：v1 里出现它说明版本号被改错了，明确拒绝。
    if (formatVersion < 2) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `formatVersion ${formatVersion} 没有 packMeta 字段；带包元信息的 bundle 必须是 formatVersion 2 以上`,
      )
    }
    const readMeta = readBundlePackMeta(raw['packMeta'])
    if (!readMeta.ok) return readMeta
    packMeta = readMeta.meta
  }

  const manifest = raw['manifest']
  if (!isRecord(manifest)) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'manifest 必须是对象')
  const manifestExtra = unknownKeys(manifest, ['algorithm', 'digest'])
  if (manifestExtra.length > 0) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.SHAPE,
      `manifest 有未知字段：${manifestExtra.join('、')}`,
    )
  }
  if (manifest['algorithm'] !== BUNDLE_MANIFEST_ALGORITHM) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.SHAPE,
      `manifest.algorithm 必须是 ${BUNDLE_MANIFEST_ALGORITHM}，现在是 ${String(manifest['algorithm'])}`,
    )
  }
  if (typeof manifest['digest'] !== 'string' || !DIGEST_PATTERN.test(manifest['digest'])) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'manifest.digest 必须是 64 位小写十六进制 sha256')
  }

  const content: BundleContent = {
    format: BUNDLE_FORMAT,
    // 按文件自己声明的版本重算摘要：v1 旧包读进来摘要不变。
    formatVersion,
    createdWith: {
      workshop: createdWith['workshop'],
      schemaVersion: createdWith['schemaVersion'],
      worldApi: createdWith['worldApi'],
    },
    pack: {
      id: pack['id'],
      version: pack['version'],
      schemaVersion: pack['schemaVersion'],
      hostApi: pack['hostApi'] as HostApi,
    },
    files: parsedFiles,
    ...(packMeta === undefined ? {} : { packMeta: canonicalPackMeta(packMeta) }),
  }
  const actual = bundleDigest(content)
  if (actual !== manifest['digest']) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.HASH,
      `清单哈希不符：声明 ${manifest['digest']}，实算 ${actual}。包文件可能被改动或传坏了，请让导出方重新导出。`,
    )
  }

  return {
    ok: true,
    bundle: { ...content, manifest: { algorithm: BUNDLE_MANIFEST_ALGORITHM, digest: actual } },
  }
}

/** 解析 bundle 文本并核验；JSON 语法错误走 E_BUNDLE_JSON。 */
export function parseBundle(text: string): Verified {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.JSON,
      `不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return verifyBundle(raw)
}

/* ── 导出 / 导入共用的文件集合处理 ──────────────────────────────── */

export type NormalizedBundleFiles =
  | { readonly ok: true; readonly files: BundleFile[] }
  | BundleFailure

/**
 * 归一化包内路径并去重。导出与导入都走这一份：
 * 路径不合法是 E_BUNDLE_PATH，重复路径是格式不变量问题（E_BUNDLE_SHAPE）。
 */
export function normalizeBundleFiles(files: readonly BundleFile[]): NormalizedBundleFiles {
  const normalizedFiles: BundleFile[] = []
  const seen = new Set<string>()
  for (const file of files) {
    const normalized = normalizePath(file.path)
    if (!normalized.ok) {
      return bundleFailure(BUNDLE_ERROR_CODES.PATH, `包内路径不合法：${normalized.message}`)
    }
    if (seen.has(normalized.path)) {
      return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `同一路径出现了两次：${normalized.path}`)
    }
    seen.add(normalized.path)
    normalizedFiles.push({ path: normalized.path, text: file.text })
  }
  return { ok: true, files: normalizedFiles }
}

/** bundle 里的文件集合转成共享校验器的输入形状。 */
export function bundleFiles(bundle: Bundle): PackFile[] {
  return bundle.files.map((file) => ({ path: file.path, text: file.text }))
}

/**
 * 未被清单引用的文件。草稿目录或 bundle 里混进运行时数据（settings.json、pending.json 等）
 * 时，共享校验器不会报错（它只查引用），所以导出 / 导入自己再核一遍：
 * 一个包的文件集合应当正好是根清单与模块声明的那些。
 */
export function undeclaredPackFiles(
  files: readonly { readonly path: string }[],
  playbook: Playbook,
  modules: readonly ModuleManifest[],
): string[] {
  const declared = new Set<string>([
    ROOT_FILE,
    ...playbook.modules,
    ...modules.map((item) => item.prompt),
  ])
  for (const optional of [playbook.panel, playbook.tests, playbook.always, playbook.style]) {
    if (optional !== undefined) declared.add(optional)
  }
  declared.delete('')
  return files
    .map((file) => file.path)
    .filter((path) => !declared.has(path))
    .sort(compareCodePoints)
}
