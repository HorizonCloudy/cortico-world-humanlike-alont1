/** 校验器与用例语法共用的形状判定：只做类型收窄，不读磁盘、不认识宿主类型。 */
import type { ErrorCode } from './constants.ts'
import type { JsonObject } from './types.ts'

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 记录里不在允许清单中的键，按对象键顺序返回。 */
export function unknownKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): string[] {
  return Object.keys(record).filter((key) => !allowed.includes(key))
}

export const DIGEST_PATTERN = /^[0-9a-f]{64}$/

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== ''

/**
 * 键里任何一段是 __proto__：普通对象赋值会改原型而不是写一个属性。
 * 面板校验拒绝它；运行期读面板也跳过它（双重防线）。
 */
export function isUnsafePanelKey(key: string): boolean {
  return key.split('.').includes('__proto__')
}

/**
 * PEM 公钥的形状：完整的 BEGIN/END PUBLIC KEY 包裹，正文是合法 base64。
 * 只做结构判定（浏览器安全）；真正的密钥解析由壳用 node:crypto 做。
 * 畸形 PEM 不能被当成「已固定的锚」或「有效签名」。
 */
export function pemPublicKeyProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return '公钥必须是 PEM 文本'
  const match =
    /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END PUBLIC KEY-----\s*$/.exec(
      value.trim(),
    )
  if (match === null) return '公钥不是完整的 PEM（BEGIN/END PUBLIC KEY）'
  const body = (match[1] ?? '').replace(/\s+/g, '')
  if (body === '' || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    return '公钥 PEM 正文不是合法 base64'
  }
  return undefined
}

/** 支持的签名算法。 */
export const SIGNATURE_ALGORITHM = 'ed25519' as const

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** 签名对象形状：算法固定、公钥像 PEM、签名像 base64。manifest 形态还拒绝未知键。 */
export function signatureProblem(value: unknown, scope?: 'manifest'): string | undefined {
  if (!isRecord(value)) return scope === 'manifest' ? 'manifest.signature 必须是对象' : '签名必须是对象'
  if (scope === 'manifest') {
    const extra = unknownKeys(value, ['algorithm', 'publicKey', 'signature'])
    if (extra.length > 0) return `manifest.signature 有未知字段：${extra.join('、')}`
  }
  if (value['algorithm'] !== SIGNATURE_ALGORITHM) {
    return scope === 'manifest'
      ? `manifest.signature.algorithm 必须是 ${SIGNATURE_ALGORITHM}`
      : `签名算法必须是 ${SIGNATURE_ALGORITHM}`
  }
  const keyProblem = pemPublicKeyProblem(value['publicKey'])
  if (keyProblem !== undefined) {
    return scope === 'manifest'
      ? `manifest.signature.publicKey 不合法：${keyProblem}`
      : `签名公钥不合法：${keyProblem}`
  }
  if (typeof value['signature'] !== 'string' || !BASE64.test(value['signature'])) {
    return scope === 'manifest'
      ? 'manifest.signature.signature 必须是 base64 文本'
      : '签名必须是 base64 文本'
  }
  return undefined
}

/** 声明里的一个问题：错误码、原因与字段。 */
export interface LimitProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
}

/**
 * 读取包声明的资源上限：对象形状、未知键与整数范围只在这里判一次。
 * full 预填硬上限，partial 只返回声明项。sorted 按输入键码点顺序逐个处理，否则先报未知键再按声明顺序校验。
 */
export function readDeclaredLimits<K extends string, M extends 'full' | 'partial'>(
  raw: unknown,
  options: {
    readonly field: string
    readonly code: ErrorCode
    readonly keys: readonly K[]
    readonly hardLimits: Readonly<Record<K, number>>
    readonly objectMessage: string
    readonly unknownMessage: (key: string) => string
    readonly mode: M
    readonly sorted?: boolean
  },
): {
  limits?: M extends 'full' ? Record<K, number> : Partial<Record<K, number>>
  problems: LimitProblem[]
} {
  if (raw === undefined) return { problems: [] }
  if (!isRecord(raw)) {
    return {
      problems: [{ code: options.code, message: options.objectMessage, field: options.field }],
    }
  }
  const problems: LimitProblem[] = []
  const limits: Record<string, number> = options.mode === 'full' ? { ...options.hardLimits } : {}
  const keys = Object.keys(raw).sort()
  const allowed: readonly string[] = options.keys
  const check = (key: K, value: unknown): void => {
    const hard = options.hardLimits[key]
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > hard) {
      problems.push({
        code: options.code,
        message: `${key} 必须是 1–${hard} 的整数（包只能降低壳的硬上限）`,
        field: options.field,
      })
    } else {
      limits[key] = value as number
    }
  }
  if (options.sorted === true) {
    for (const key of keys) {
      if (!allowed.includes(key)) {
        problems.push({ code: options.code, message: options.unknownMessage(key), field: options.field })
        continue
      }
      check(key as K, raw[key])
    }
  } else {
    for (const key of keys) {
      if (!allowed.includes(key)) {
        problems.push({ code: options.code, message: options.unknownMessage(key), field: options.field })
      }
    }
    for (const key of options.keys) {
      if (!Object.hasOwn(raw, key)) continue
      check(key, raw[key])
    }
  }
  return problems.length === 0
    ? {
        limits: limits as M extends 'full' ? Record<K, number> : Partial<Record<K, number>>,
        problems,
      }
    : { problems }
}
