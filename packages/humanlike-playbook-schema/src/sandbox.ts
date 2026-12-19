/**
 * UI 沙箱（ADR 0006 / 契约硬约束四）。
 *
 * 包提供的 HTML/SVG/JS 只在 `iframe sandbox="allow-scripts"` + `srcdoc` 里运行：
 * - 不加 allow-same-origin（拿不到父页 DOM、cookie、storage），
 *   也不加 allow-top-navigation / allow-popups / allow-forms / allow-modals；
 * - srcdoc 自带 CSP（default-src 'none' …），挡掉网络、表单与外部资源；
 * - 两端用 postMessage 通信，校验 event.source 与消息 schema，**不按 origin 白名单**
 *   （sandbox 帧的 origin 是 opaque/null，按 origin 判等于自欺）。
 *
 * 本文件只生成字符串与做纯校验，不碰 DOM：浏览器端与测试共用同一份规则。
 */

/** iframe 的 sandbox 属性：只有 allow-scripts。 */
export const SANDBOX_IFRAME_SANDBOX = 'allow-scripts'

/** 明确禁止的 sandbox 令牌：出现任何一个都等于拆掉边界。 */
export const SANDBOX_FORBIDDEN_TOKENS = [
  'allow-same-origin',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-forms',
  'allow-modals',
  'allow-downloads',
] as const

/** 消息协议：type 固定，id 由父页生成，payload 由沙箱页返回。 */
export const SANDBOX_MESSAGE_TYPE = 'humanlike-sandbox'
export const SANDBOX_MESSAGE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

export interface SandboxMessage {
  readonly type: typeof SANDBOX_MESSAGE_TYPE
  readonly id: string
  readonly payload?: unknown
}

/**
 * CSP：默认全禁；只放行内联样式、data: 图片与带 nonce 的脚本。
 * 没有 nonce 时脚本也不放行（包只想显示静态 HTML/SVG 时这是正确默认）。
 * `navigate-to 'none'` 是纵深防御：支持的实现上禁止帧自我导航外带；
 * 目前主流浏览器还不支持它，真正挡住外带的是 sandbox 令牌与
 * connect-src / form-action / base-uri 全禁。
 */
export function sandboxCsp(options: { readonly nonce?: string } = {}): string {
  const script =
    options.nonce === undefined || !SANDBOX_MESSAGE_ID_PATTERN.test(options.nonce)
      ? "script-src 'none'"
      : `script-src 'nonce-${options.nonce}'`
  return [
    "default-src 'none'",
    "img-src data:",
    "style-src 'unsafe-inline'",
    script,
    "connect-src 'none'",
    "font-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "navigate-to 'none'",
  ].join('; ')
}

/** HTML 转义：把包内容当文本插入时用。 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 双引号属性值的转义：只处理会截断属性的字符，单引号原样保留（CSP 里全是单引号）。 */
function escapeAttribute(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export interface SandboxDocumentOptions {
  /** 包提供的 HTML 片段（原样放进 body；它运行在沙箱里）。 */
  readonly html?: string
  /** 包提供的 SVG（原样放进 body）。 */
  readonly svg?: string
  /** 包提供的脚本正文；只有给了 nonce 才会被 CSP 放行。 */
  readonly script?: string
  readonly style?: string
  /** 脚本 nonce；与 sandboxCsp 的 nonce 是同一个值。 */
  readonly nonce?: string
  readonly title?: string
}

/**
 * 组装 srcdoc：CSP meta 必须在任何内容之前。
 * 包内容原样进入 body（它的安全边界是 sandbox + CSP，不是转义）；
 * title 与 style 由父页控制，title 转义。
 */
export function sandboxDocument(options: SandboxDocumentOptions): string {
  const csp = sandboxCsp(options.nonce === undefined ? {} : { nonce: options.nonce })
  const nonceAttribute =
    options.nonce === undefined ? '' : ` nonce="${escapeHtml(options.nonce)}"`
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">`,
    `<title>${escapeHtml(options.title ?? '沙箱内容')}</title>`,
    ...(options.style === undefined ? [] : [`<style>${options.style}</style>`]),
    '</head>',
    '<body>',
    ...(options.html === undefined ? [] : [options.html]),
    ...(options.svg === undefined ? [] : [options.svg]),
    ...(options.script === undefined ? [] : [`<script${nonceAttribute}>${options.script}</script>`]),
    '</body>',
    '</html>',
  ].join('\n')
}

/** 消息 schema：只认 {type, id, payload?}，别的字段一律拒绝。 */
export function isSandboxMessage(value: unknown): value is SandboxMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const extra = Object.keys(record).filter((key) => !['type', 'id', 'payload'].includes(key))
  if (extra.length > 0) return false
  return (
    record['type'] === SANDBOX_MESSAGE_TYPE &&
    typeof record['id'] === 'string' &&
    SANDBOX_MESSAGE_ID_PATTERN.test(record['id'])
  )
}

export interface SandboxMessageCheck {
  /** event.source 是否就是那个 iframe 的 contentWindow（由调用方比较对象，不看 origin）。 */
  readonly sourceMatches: boolean
  /** 期望的消息 id；给了就要求完全一致，防别的帧重放。 */
  readonly expectedId?: string
}

export type SandboxMessageResult =
  | { readonly ok: true; readonly message: SandboxMessage }
  | { readonly ok: false; readonly reason: string }

/**
 * 收消息的唯一判据：来源窗口对、schema 对、id 对。
 * 刻意不看 event.origin：沙箱帧的 origin 是 opaque，按它放行没有意义。
 */
export function checkSandboxMessage(data: unknown, check: SandboxMessageCheck): SandboxMessageResult {
  if (!check.sourceMatches) return { ok: false, reason: '消息不是来自本沙箱帧，丢弃' }
  if (!isSandboxMessage(data)) return { ok: false, reason: '消息不符合沙箱协议，丢弃' }
  if (check.expectedId !== undefined && data.id !== check.expectedId) {
    return { ok: false, reason: '消息 id 不匹配，丢弃' }
  }
  return { ok: true, message: data }
}
