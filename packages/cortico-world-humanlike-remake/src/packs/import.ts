/**
 * Playbook 包的四种导入来源（#29）：本地目录/文件、粘贴文本、网址、FFA 信封。
 *
 * 四源只负责「取到一组包文件」；之后的校验、身份核对、同 id 覆盖策略、预览、
 * 确认令牌与安装都在 PackManager 的同一条管线上，拒绝路径不写任何文件。
 *
 * 安全口径：
 * - 本地只读普通文件或目录（目录沿用 loader 的 realpath 前缀守卫）；
 * - 粘贴 / FFA / bundle 文件先核字节上限，再走共享 parseBundle；
 * - 网址复用 corpus 的网址守卫（只 http/https、拒内网与 localhost、解析后再核、
 *   逐跳复核重定向、超时、字节上限、不重试），并且：
 *   1. 必须先拿到 B 级授权（authorizeImport 端口，缺省 fail-closed，不发请求）；
 *   2. 先核当前会话的私人原话（privateLeakCheck 端口，缺省 fail-closed，不发请求）；
 *   3. fetch 端口由入口注入，本文件不摸全局 fetch。
 * - FFA 只取文本、核信封自带的 sha256，不联网、不碰凭据。
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import {
  MAX_BUNDLE_BYTES,
  normalizeBundleFiles,
  parseBundle,
  utf8Length,
} from 'humanlike-playbook-schema'
import type { Bundle, PackFile } from 'humanlike-playbook-schema'
import { readPackDirectory } from '../loader.ts'
import type { FetchPort } from '../registry.ts'
import { messageOf } from '../util.ts'
import { parseFfaBundle, verifyFfaSha } from '../implementations/corpus/ffa.ts'
import { fetchCorpusUrl, maskedUrl, type ResolveHost } from '../implementations/corpus/url.ts'

/** 来源类型；提案与测试按它分支。 */
export type PackImportSourceKind = 'local' | 'paste' | 'url' | 'ffa'

/** 四选一的来源。local 可以是目录（原有行为）或单文件 bundle。 */
export type PackImportSource =
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'paste'; readonly text: string }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'ffa'; readonly envelope: string | Record<string, unknown> }

/** 网址导入的授权请求：只给来源类型与脱敏前的网址，由入口去做 B 级判定。 */
export interface PackImportAuthorizationRequest {
  readonly kind: 'url'
  readonly url: string
}

/** 授权结果：拒绝时必须给原因，回执原样显示。 */
export type PackImportAuthorization =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * B 级授权端口。PackManager 不持有授权服务（包还没装，没有工具身份可判），
 * 由面板 RPC 在调用前完成 B 级确认并把结果传进来；缺省视为未授权。
 */
export type PackImportAuthorizer = (
  request: PackImportAuthorizationRequest,
) => PackImportAuthorization

/** 取来源时的注入端口；全部可选，缺省一律 fail-closed。 */
export interface PackImportPorts {
  /** 网络端口：只有网址导入用；缺省时网址导入明确失败，不发请求。 */
  readonly fetch?: FetchPort
  /** B 级授权核对：缺省时网址导入明确失败，不发请求。 */
  readonly authorizeImport?: PackImportAuthorizer
  /**
   * 私人原话核对：返回原因即拒绝。缺省时网址导入明确失败（无法核对就不发）。
   * 生产把当轮上下文里的 privateLeakOf 包成这个端口，不另写一套核对。
   */
  readonly privateLeakCheck?: (text: string) => string | undefined
  /** @internal 测试缝：网址守卫的 DNS 解析；缺省用真实解析。 */
  readonly resolveHost?: ResolveHost
  readonly signal?: AbortSignal
}

/** 取来源失败的原因码；PackManager 转成 PackRejectCode。 */
export type PackImportCode =
  | 'no-source'
  | 'too-large'
  | 'invalid-bundle'
  | 'unauthorized'
  | 'network-unavailable'
  | 'fetch-failed'

export type PackImportRead =
  | {
      readonly ok: true
      readonly files: readonly PackFile[]
      /** 只有单文件 bundle 来源才有：身份与 packMeta 之后由 PackManager 核对。 */
      readonly bundle?: Bundle
    }
  | { readonly ok: false; readonly code: PackImportCode; readonly reason: string }

const tooLarge = (what: string, bytes: number): PackImportRead => ({
  ok: false,
  code: 'too-large',
  reason: `${what} ${bytes} 字节，超过 ${MAX_BUNDLE_BYTES} 字节上限`,
})

/** 一份 bundle 文本：先核字节上限，再走共享的 parseBundle（格式、版本、形状、哈希）。 */
function readBundleText(text: string, what: string): PackImportRead {
  const bytes = utf8Length(text)
  if (bytes > MAX_BUNDLE_BYTES) return tooLarge(what, bytes)
  const parsed = parseBundle(text)
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'invalid-bundle',
      reason: `${what}：${parsed.code} ${parsed.reason}`,
    }
  }
  // 路径归一化一次：预览看到的路径与之后 staging 落盘的路径必须一致。
  const normalized = normalizeBundleFiles(parsed.bundle.files)
  if (!normalized.ok) {
    return {
      ok: false,
      code: 'invalid-bundle',
      reason: `${what}：${normalized.code} ${normalized.reason}`,
    }
  }
  // 签名清单盖的是原始路径：非规范路径（./、重复斜杠）会让预览与安装复核对不上，
  // 这里直接拒绝，请作者重新导出，不在两条路径口径之间猜。
  const nonCanonical = parsed.bundle.files.find(
    (file, index) => file.path !== normalized.files[index]?.path,
  )
  if (nonCanonical !== undefined) {
    return {
      ok: false,
      code: 'invalid-bundle',
      reason: `${what}：包内路径不是规范形式（${nonCanonical.path}），请让作者重新导出`,
    }
  }
  return { ok: true, files: normalized.files, bundle: parsed.bundle }
}

/** 本地来源：目录沿用 loader；单文件必须普通文件，先核大小再读。 */
function readLocal(path: string): PackImportRead {
  let real: string
  try {
    real = realpathSync(path)
  } catch (error) {
    return { ok: false, code: 'no-source', reason: `来源不可读：${messageOf(error)}` }
  }
  let stats
  try {
    stats = statSync(real)
  } catch (error) {
    return { ok: false, code: 'no-source', reason: `来源不可读：${messageOf(error)}` }
  }
  if (stats.isDirectory()) {
    try {
      return { ok: true, files: readPackDirectory(real) }
    } catch (error) {
      return { ok: false, code: 'no-source', reason: `读不了来源包：${messageOf(error)}` }
    }
  }
  if (!stats.isFile()) {
    return { ok: false, code: 'no-source', reason: '来源必须是包目录或普通文件' }
  }
  if (stats.size > MAX_BUNDLE_BYTES) return tooLarge('bundle 文件', stats.size)
  let text: string
  try {
    text = readFileSync(real, 'utf8')
  } catch (error) {
    return { ok: false, code: 'no-source', reason: `bundle 文件不可读：${messageOf(error)}` }
  }
  return readBundleText(text, 'bundle 文件')
}

/**
 * 网址来源：授权 → 私人原话核对 → 复用 corpus 的守卫与抓取 → parseBundle。
 * 任何一步失败都不发请求或立即停止，不重试。
 */
async function readUrl(url: string, ports: PackImportPorts): Promise<PackImportRead> {
  if (ports.fetch === undefined) {
    return {
      ok: false,
      code: 'network-unavailable',
      reason: '网址导入在当前入口不可用：没有网络端口，未发出任何请求。',
    }
  }
  const authorization = ports.authorizeImport?.({ kind: 'url', url })
  if (authorization === undefined) {
    return {
      ok: false,
      code: 'unauthorized',
      reason: '网址导入需要 B 级授权：当前入口没有授权核对，未发出任何请求。',
    }
  }
  if (!authorization.ok) {
    return {
      ok: false,
      code: 'unauthorized',
      reason: `网址导入未获授权：${authorization.reason}。未发出任何请求。`,
    }
  }
  if (ports.privateLeakCheck === undefined) {
    return {
      ok: false,
      code: 'unauthorized',
      reason: '无法核对是否含当前会话的私人原话，不把它发出去；未发出任何请求。',
    }
  }
  const leak = ports.privateLeakCheck(url)
  if (leak !== undefined) {
    return { ok: false, code: 'unauthorized', reason: leak }
  }
  try {
    const fetched = await fetchCorpusUrl(url, {
      port: ports.fetch,
      maxBytes: MAX_BUNDLE_BYTES,
      ...(ports.signal === undefined ? {} : { signal: ports.signal }),
      ...(ports.resolveHost === undefined ? {} : { resolve: ports.resolveHost }),
    })
    const finalUrl = new URL(fetched.finalUrl)
    return readBundleText(fetched.text, `网址 ${maskedUrl(finalUrl)}`)
  } catch (error) {
    return {
      ok: false,
      code: 'fetch-failed',
      reason: `网址导入失败：${messageOf(error)}。只试了一次，没有重试。`,
    }
  }
}

/** FFA 来源：只取文本、核信封 sha256；对象信封先序列化。 */
function readFfa(envelope: string | Record<string, unknown>): PackImportRead {
  let raw: string
  if (typeof envelope === 'string') {
    raw = envelope
  } else {
    try {
      raw = JSON.stringify(envelope)
    } catch (error) {
      return { ok: false, code: 'invalid-bundle', reason: `FFA 信封无法序列化：${messageOf(error)}` }
    }
  }
  const bytes = utf8Length(raw)
  if (bytes > MAX_BUNDLE_BYTES) return tooLarge('FFA 信封', bytes)
  let content
  try {
    content = parseFfaBundle(raw)
  } catch (error) {
    return { ok: false, code: 'invalid-bundle', reason: messageOf(error) }
  }
  try {
    verifyFfaSha(content.text, content.sha256)
  } catch (error) {
    return { ok: false, code: 'invalid-bundle', reason: messageOf(error) }
  }
  return readBundleText(content.text, `FFA 信封（${content.origin}）`)
}

/** 取来源：四源统一入口，结果都交给 PackManager 的同一条管线。 */
export async function readPackImportSource(
  source: PackImportSource,
  ports: PackImportPorts = {},
): Promise<PackImportRead> {
  switch (source.kind) {
    case 'local':
      return readLocal(source.path)
    case 'paste':
      return readBundleText(source.text, '粘贴的包文本')
    case 'url':
      return readUrl(source.url, ports)
    case 'ffa':
      return readFfa(source.envelope)
    default: {
      const unreachable: never = source
      throw new Error(`未知导入来源：${JSON.stringify(unreachable)}`)
    }
  }
}
