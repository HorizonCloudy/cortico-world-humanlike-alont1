/**
 * 入库前的规范化与脱敏。
 *
 * 复用 voice 的 stripChatNoise（去 @ 码、回复引用），再抹掉网址、邮箱、手机号、
 * 证件号、长数字与密钥样式串。原文永远不离开本机，但能不存就不存。
 */
import { stripChatNoise, textHash } from '../voice/learn.ts'

export interface RedactOptions {
  redactUrls?: boolean
}

const SECRET_RE = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const URL_RE = /https?:\/\/[^\s<>"']+|www\.[^\s<>"']+/gi
const ID_RE = /\b\d{17}[\dXx]\b/g
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g
const LONG_NUM_RE = /(?<!\d)\d{5,}(?!\d)/g

function domainOf(raw: string): string {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    return new URL(withScheme).hostname.replace(/^www\./i, '')
  } catch {
    return '链接'
  }
}

/** 只保留可读的标点与文字；换行压成空格，长度截断由调用方负责。 */
export function normalizeMemoryText(raw: string): string {
  return stripChatNoise(String(raw ?? ''))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[ \t\u00a0]{2,}/g, ' ')
    .trim()
}

/** 脱敏后的文本；顺序重要：先密钥、再邮箱/网址，最后数字类。 */
export function redactMemoryText(raw: string, opts: RedactOptions = {}): string {
  let out = normalizeMemoryText(raw)
  out = out.replace(SECRET_RE, '[密钥]')
  out = out.replace(EMAIL_RE, '[邮箱]')
  out = out.replace(URL_RE, (match) => (opts.redactUrls === false ? match : `[链接:${domainOf(match)}]`))
  out = out.replace(ID_RE, '[证件号]')
  out = out.replace(PHONE_RE, '[手机号]')
  out = out.replace(LONG_NUM_RE, '[数字]')
  return out.replace(/\s{2,}/g, ' ').trim()
}

export function memoryHash(text: string): string {
  return textHash(text)
}

/** 竖线分隔的黑名单：账号或群号任一命中就跳过。 */
export function isOptedOut(ids: ReadonlyArray<string | undefined>, optOut: string): boolean {
  if (!optOut.trim()) return false
  const blocked = new Set(optOut.split('|').map((s) => s.trim()).filter(Boolean))
  return ids.some((id) => id && blocked.has(id))
}

/** 截断到 n 个字符，尽量不把代理对切一半。 */
export function clipText(text: string, n: number): string {
  if (text.length <= n) return text
  let cut = text.slice(0, n)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut}…`
}
