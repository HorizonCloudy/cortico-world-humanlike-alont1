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

import { utf8Length } from './measure.ts'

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
  /** 多段脚本（桥引导 + 包声明的 .js UI）；每段各一个带 nonce 的 script 标签。 */
  readonly scripts?: readonly string[]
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
  // 单段 script 与多段 scripts 共用同一条出口：每段都带同一个 nonce。
  const scripts = [
    ...(options.script === undefined ? [] : [options.script]),
    ...(options.scripts ?? []),
  ]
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
    ...scripts.map((text) => `<script${nonceAttribute}>${text}</script>`),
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

/* ── 动作桥：帧只发请求，父页按白名单转发，壳在服务端复核 ───────────── */

/**
 * 负载协议（信封仍是 {type, id, payload}）：
 * - ready：帧加载完成；
 * - action：帧内按钮请求一个动作，args 只放显示/查询所需的最小参数；
 * - reply：父页对某条 action 的回应（同 id），成功带 result，失败带 error。
 */
export const SANDBOX_PAYLOAD_KINDS = ['ready', 'action', 'reply'] as const

/** 动作名：小写字母开头，只含小写字母、数字、点、下划线、连字符。 */
export const SANDBOX_ACTION_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/

/**
 * 桥永远不转发的动作：授权确认、拒绝、授予、撤销只能由壳自己绘制并处理。
 * 父页白名单与壳服务端各自硬拒一次，不依赖对方。
 */
export const SANDBOX_FORBIDDEN_ACTIONS = [
  'confirm',
  'deny',
  'grant',
  'revoke',
  'authorize',
  'approve',
  'reject',
] as const

/** 单向消息上限：帧与父页两侧同一条口径。 */
export const SANDBOX_MAX_MESSAGE_BYTES = 64 * 1024

export interface SandboxReadyPayload {
  readonly kind: 'ready'
}

export interface SandboxActionPayload {
  readonly kind: 'action'
  readonly action: string
  readonly args: readonly unknown[]
}

export interface SandboxReplyPayload {
  readonly kind: 'reply'
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

export type SandboxPayload = SandboxReadyPayload | SandboxActionPayload | SandboxReplyPayload

const isRecordValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** ready 只认 {kind}，不带别的字段。 */
export function isSandboxReadyPayload(value: unknown): value is SandboxReadyPayload {
  return isRecordValue(value) && Object.keys(value).length === 1 && value['kind'] === 'ready'
}

/** action 只认 {kind, action, args?}；args 缺省当作空数组。 */
export function isSandboxActionPayload(value: unknown): value is SandboxActionPayload {
  if (!isRecordValue(value)) return false
  const extra = Object.keys(value).filter((key) => !['kind', 'action', 'args'].includes(key))
  if (extra.length > 0) return false
  if (value['kind'] !== 'action' || typeof value['action'] !== 'string') return false
  if (!SANDBOX_ACTION_PATTERN.test(value['action'])) return false
  return value['args'] === undefined || Array.isArray(value['args'])
}

/** reply 只认 {kind, ok, result? | error?}。 */
export function isSandboxReplyPayload(value: unknown): value is SandboxReplyPayload {
  if (!isRecordValue(value)) return false
  const extra = Object.keys(value).filter(
    (key) => !['kind', 'ok', 'result', 'error'].includes(key),
  )
  if (extra.length > 0) return false
  if (value['kind'] !== 'reply' || typeof value['ok'] !== 'boolean') return false
  return value['error'] === undefined || typeof value['error'] === 'string'
}

/** 授权类动作一律拒绝：帧不能借桥碰真实授权入口。 */
export function isForbiddenSandboxAction(action: string): boolean {
  return (SANDBOX_FORBIDDEN_ACTIONS as readonly string[]).includes(action)
}

export type SandboxActionMessage = SandboxMessage & { readonly payload: SandboxActionPayload }
export type SandboxActionCheck =
  | { readonly ok: true; readonly message: SandboxActionMessage }
  | { readonly ok: false; readonly reason: string }

/**
 * 父页收帧内请求的唯一判据：来源窗口、信封 schema、负载 schema、动作白名单、
 * 授权类动作硬拒、参数体积上限。不看 origin。
 */
export function checkSandboxAction(
  data: unknown,
  check: { readonly sourceMatches: boolean; readonly allowedActions: readonly string[] },
): SandboxActionCheck {
  if (!check.sourceMatches) return { ok: false, reason: '消息不是来自本沙箱帧，丢弃' }
  if (!isSandboxMessage(data)) return { ok: false, reason: '消息不符合沙箱协议，丢弃' }
  if (!isSandboxActionPayload(data.payload)) return { ok: false, reason: '负载不是合法的动作请求，丢弃' }
  if (isForbiddenSandboxAction(data.payload.action)) {
    return { ok: false, reason: `动作 ${data.payload.action} 属于授权入口，桥不转发` }
  }
  if (!check.allowedActions.includes(data.payload.action)) {
    return { ok: false, reason: `动作 ${data.payload.action} 不在白名单，丢弃` }
  }
  // args 缺省补成空数组：类型说它必填，桥这边就先补齐再量体积。
  const payload = { ...data.payload, args: data.payload.args ?? [] }
  let encoded: string
  try {
    encoded = JSON.stringify(payload)
  } catch {
    // BigInt、循环引用这类结构化克隆能过、JSON 不能过的负载：拒绝，不抛到宿主。
    return { ok: false, reason: '动作请求不能序列化成 JSON，丢弃' }
  }
  if (utf8Length(encoded) > SANDBOX_MAX_MESSAGE_BYTES) {
    return { ok: false, reason: '动作请求超过上限，丢弃' }
  }
  return { ok: true, message: { ...data, payload } as SandboxActionMessage }
}

/**
 * 帧内收父页回应的唯一判据：来源必须是父页窗口、信封 schema、reply 负载、
 * id 必须是本帧发过且未完成的请求。不看 origin。
 */
export function checkSandboxReply(
  data: unknown,
  check: { readonly sourceMatches: boolean; readonly pendingIds?: ReadonlySet<string> },
): SandboxMessageResult {
  if (!check.sourceMatches) return { ok: false, reason: '消息不是来自父页，丢弃' }
  if (!isSandboxMessage(data)) return { ok: false, reason: '消息不符合沙箱协议，丢弃' }
  if (!isSandboxReplyPayload(data.payload)) return { ok: false, reason: '负载不是合法的回应，丢弃' }
  if (check.pendingIds !== undefined && !check.pendingIds.has(data.id)) {
    return { ok: false, reason: '回应没有对应的待处理请求，丢弃' }
  }
  return { ok: true, message: data }
}

/**
 * 把值写成可安全内联进 <script> 的 JSON：
 * 转义 <、>、& 与 U+2028/U+2029，防止包内容提前闭合脚本或断行。
 */
export function sandboxScriptJson(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error('值不能序列化为 JSON')
  return text
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * 每次挂载一个帧用的 CSP nonce：16 字节安全随机数的十六进制（32 字符）。
 * 没有安全随机源时抛错，不退回 Math.random（nonce 可猜等于没有）。
 */
export function sandboxNonce(
  randomBytes: (length: number) => Uint8Array = (length) => {
    // 不依赖 DOM lib 的类型：只取需要的 getRandomValues。
    const crypto = (
      globalThis as {
        crypto?: { getRandomValues?: (bytes: Uint8Array) => Uint8Array }
      }
    ).crypto
    if (crypto?.getRandomValues === undefined) throw new Error('没有可用的安全随机源，拒绝生成 nonce')
    const bytes = new Uint8Array(length)
    crypto.getRandomValues(bytes)
    return bytes
  },
): string {
  const bytes = randomBytes(16)
  if (bytes.length !== 16) throw new Error('nonce 需要 16 字节随机数')
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 帧内桥引导脚本：只负责 postMessage 收发，不暴露 ctx、invoke 或 ui。
 * 父页是唯一的转发者与白名单持有者；帧自己不做授权判断。
 */
export function sandboxBridgeScript(): string {
  return [
    '(function () {',
    "  'use strict';",
    '  var parentWindow = window.parent;',
    '  var pending = new Map();',
    '  var seq = 0;',
    '  function randomPart() {',
    '    var bytes = new Uint8Array(8);',
    "    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {",
    '      window.crypto.getRandomValues(bytes);',
    '    } else {',
    '      for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);',
    '    }',
    "    var text = '';",
    '    for (var j = 0; j < bytes.length; j += 1) text += bytes[j].toString(16).padStart(2, "0");',
    '    return text;',
    '  }',
    '  function nextId() {',
    "    seq += 1;",
    "    return 'f' + seq.toString(36) + '-' + randomPart();",
    '  }',
    '  function send(payload) {',
    "    parentWindow.postMessage({ type: 'humanlike-sandbox', id: nextId(), payload: payload }, '*');",
    '  }',
    '  function action(name, args) {',
    '    return new Promise(function (resolve, reject) {',
    "      if (typeof name !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(name)) {",
    "        reject(new Error('动作名不合法'));",
    '        return;',
    '      }',
    '      var id = nextId();',
    '      pending.set(id, { resolve: resolve, reject: reject });',
    "      parentWindow.postMessage({ type: 'humanlike-sandbox', id: id, payload: { kind: 'action', action: name, args: Array.isArray(args) ? args : [] } }, '*');",
    '    });',
    '  }',
    "  window.addEventListener('message', function (event) {",
    '    if (event.source !== parentWindow) return;',
    '    var data = event.data;',
    '    if (!data || typeof data !== "object" || Array.isArray(data)) return;',
    '    if (data.type !== "humanlike-sandbox" || typeof data.id !== "string") return;',
    '    if (!/^[A-Za-z0-9._-]{1,64}$/.test(data.id)) return;',
    '    var payload = data.payload;',
    '    if (!payload || typeof payload !== "object" || payload.kind !== "reply") return;',
    '    var entry = pending.get(data.id);',
    '    if (!entry) return;',
    '    pending.delete(data.id);',
    '    if (payload.ok === true) entry.resolve(payload.result);',
    '    else entry.reject(new Error(typeof payload.error === "string" ? payload.error : "请求失败"));',
    '  });',
    '  Object.defineProperty(window, "humanlike", {',
    '    value: Object.freeze({ action: action }),',
    '    writable: false,',
    '    configurable: false,',
    '  });',
    "  send({ kind: 'ready' });",
    '})();',
  ].join('\n')
}

