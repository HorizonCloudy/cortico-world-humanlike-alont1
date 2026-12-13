/**
 * FFA Hub 内容分发接入（只做导入侧：列表、下载、预览、用量）。
 *
 * 流程遵循 FFA-CONTENT.md：
 * 1. 用服务 ID + 服务密钥（部署 secret）向 Hub 申请一次性票据；
 * 2. 票据放 Authorization 头访问目标地址，绝不写进日志或配置；
 * 3. 下载后若响应带 SHA-256 就校验。
 *
 * 服务凭据只在本机；fetchImpl 可注入，便于单测。
 */
import { createHash } from 'node:crypto'
import { assertSafeUrl } from './importers.ts'
import type { FfaEntry } from './types.ts'

export interface FfaOptions {
  hubUrl: string
  serviceId: string
  serviceSecret: string
  timeoutSec: number
  fetchImpl?: typeof fetch
}

interface FfaTicket { url: string; ticket: string; expiresAt?: string }

interface TicketReply {
  ok?: boolean
  message?: string
  error?: string
  result?: { url?: string; ticket?: string; expiresAt?: string }
}

function timeoutFetch(opts: FfaOptions, url: string, init: RequestInit): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(5, opts.timeoutSec) * 1000)
  timer.unref?.()
  return fetchImpl(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
}

/** 申请一张一次性票据；失败信息不含任何凭据。 */
export async function ffaTicket(opts: FfaOptions, action: string, args: Record<string, unknown>): Promise<FfaTicket> {
  if (!opts.serviceId || !opts.serviceSecret) throw new Error('FFA 服务 ID / 密钥未配置（放到部署 secret 或环境变量）')
  const hub = opts.hubUrl.replace(/\/+$/, '')
  await assertSafeUrl(hub, false).catch((error) => {
    // Hub 就是官方公网地址；被拒说明配置里被塞了内网地址。
    throw new Error(`FFA Hub 地址不可用：${String(error)}`)
  })
  const basic = Buffer.from(`${opts.serviceId}:${opts.serviceSecret}`).toString('base64')
  const res = await timeoutFetch(opts, `${hub}/v1/content/tickets`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Basic ${basic}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...args, action }),
  })
  const body = await res.json().catch(() => ({})) as TicketReply
  if (!res.ok || !body.ok || !body.result?.url || !body.result?.ticket) {
    throw new Error(`FFA ${action} 失败：${body.error || body.message || `HTTP ${res.status}`}`)
  }
  const url = new URL(body.result.url)
  if (url.protocol !== 'https:') throw new Error('FFA 返回的地址不是 HTTPS，已拒绝')
  return { url: url.toString(), ticket: body.result.ticket, ...(body.result.expiresAt ? { expiresAt: body.result.expiresAt } : {}) }
}

async function ffaGet(opts: FfaOptions, action: string, args: Record<string, unknown>): Promise<Response> {
  const grant = await ffaTicket(opts, action, args)
  const res = await timeoutFetch(opts, grant.url, {
    method: 'GET',
    redirect: 'error',
    headers: { authorization: `Bearer ${grant.ticket}` },
  })
  if (!res.ok) throw new Error(`FFA ${action} 失败：HTTP ${res.status}`)
  return res
}

/** 公开版本列表；对返回形状宽容，字段缺失就留空。 */
export async function ffaList(opts: FfaOptions, offset = 0): Promise<FfaEntry[]> {
  const res = await ffaGet(opts, 'list', { offset })
  const body = await res.json().catch(() => ({})) as Record<string, unknown>
  const result = body.result && typeof body.result === 'object' ? body.result as Record<string, unknown> : body
  const rows = Array.isArray(result.items) ? result.items
    : Array.isArray(body.items) ? body.items
      : Array.isArray(result) ? result
        : []
  return rows.slice(0, 200).map((row) => {
    const item = row && typeof row === 'object' ? row as Record<string, unknown> : {}
    return {
      item: String(item.item ?? item.id ?? ''),
      version: String(item.version ?? ''),
      title: String(item.title ?? item.name ?? ''),
      format: String(item.format ?? ''),
      bytes: Number(item.bytes ?? item.size ?? 0) || 0,
      sha256: String(item.sha256 ?? ''),
      visibility: String(item.visibility ?? 'public'),
      publishedAt: Number.isFinite(item.publishedAt) ? Number(item.publishedAt) : Date.parse(String(item.publishedAt ?? '')) || 0,
    }
  }).filter((entry) => entry.item && entry.version)
}

/** 下载（或审核预览）一个版本；带 SHA-256 时强制校验。 */
export async function ffaDownload(
  opts: FfaOptions,
  input: { item: string; version: string; subject?: string; mode?: 'download' | 'preview' },
): Promise<{ bytes: Uint8Array; name: string; sha256: string }> {
  const action = input.mode === 'preview' ? 'preview' : 'download'
  const res = await ffaGet(opts, action, {
    item: input.item,
    version: input.version,
    ...(input.subject ? { subject: input.subject } : {}),
  })
  const bytes = new Uint8Array(await res.arrayBuffer())
  const expected = (res.headers.get('sha256') ?? res.headers.get('x-sha256') ?? '').toLowerCase()
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (expected && expected !== actual) throw new Error('FFA 下载校验失败：SHA-256 与响应头不符')
  const disposition = res.headers.get('content-disposition') ?? ''
  let name = ''
  try {
    const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i)
    name = match ? decodeURIComponent(match[1]!) : ''
  } catch { name = '' }
  return { bytes, name: name || `${input.item}-${input.version}`, sha256: actual }
}

/** 项目用量（存储、当月下载、配额），面板只读展示。 */
export async function ffaUsage(opts: FfaOptions): Promise<Record<string, unknown>> {
  const res = await ffaGet(opts, 'usage', {})
  const body = await res.json().catch(() => ({})) as Record<string, unknown>
  return body.result && typeof body.result === 'object' ? body.result as Record<string, unknown> : body
}
