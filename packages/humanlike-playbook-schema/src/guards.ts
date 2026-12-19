/** 校验器与用例语法共用的形状判定：只做类型收窄，不读磁盘、不认识宿主类型。 */
import type { JsonObject } from './types.ts'

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
