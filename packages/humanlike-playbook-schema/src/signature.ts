/**
 * 受审代码的作者签名（ADR 0006 / 契约硬约束一）。
 *
 * 签名覆盖「规范化清单」：格式与版本、包 id 与版本、清单格式、宿主 API、文件清单
 * （路径、类型、sha256、大小）、包元信息与内容摘要。签名不覆盖它自己。
 *
 * 本文件保持浏览器安全：只拼规范化文本、只校验签名对象的形状；真正的 Ed25519
 * 验签由调用方注入端口（壳用 node:crypto，工坊服务端用自己的实现，浏览器不验签）。
 *
 * 公钥信任锚不在包内：TOFU 固定或独立通道导入。本文件只给「新键 / 已信任 / 键变了」
 * 的纯判定，存哪里由壳决定。
 */
import { BUNDLE_FORMAT, bundleDigest, readManifestEntries, type BundleContent, type BundleFile } from './bundle.ts'
import { PACK_ID_PATTERN, SEMVER_PATTERN } from './constants.ts'
import { fileManifest, fileManifestText, type FileManifestEntry } from './files.ts'
import { pemPublicKeyProblem } from './guards.ts'
import { stableJsonText } from './meta.ts'

/** 支持的签名算法。 */
export const SIGNATURE_ALGORITHM = 'ed25519' as const

/**
 * bundle 里的签名对象。publicKey 是 PEM（SPKI）文本，signature 是 base64。
 * 私钥绝不进包、仓库或日志：这里只有公钥与签名。
 */
export interface BundleSignature {
  readonly algorithm: typeof SIGNATURE_ALGORITHM
  readonly publicKey: string
  readonly signature: string
}

/** 验签端口：浏览器安全层不 import node:crypto。 */
export type SignatureVerifier = (
  message: string,
  signature: string,
  publicKey: string,
) => boolean

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** 签名对象形状：算法固定、公钥像 PEM、签名像 base64。 */
export function signatureProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return '签名必须是对象'
  const record = value as Record<string, unknown>
  if (record['algorithm'] !== SIGNATURE_ALGORITHM) {
    return `签名算法必须是 ${SIGNATURE_ALGORITHM}`
  }
  const keyProblem = pemPublicKeyProblem(record['publicKey'])
  if (keyProblem !== undefined) return `签名公钥不合法：${keyProblem}`
  if (typeof record['signature'] !== 'string' || !BASE64.test(record['signature'])) {
    return '签名必须是 base64 文本'
  }
  return undefined
}

/**
 * 规范化清单文本：逐行固定字段，不含自由文本。
 * 同一份包在任何机器上得到同一串；字段顺序变化不影响结果。
 */
export function bundleSignedText(
  content: BundleContent,
  digest: string,
  entries: readonly FileManifestEntry[],
): string {
  const pack = content.pack
  const meta = content.packMeta === undefined ? '' : stableJsonText(content.packMeta)
  return [
    'humanlike-reviewed-code-v1',
    `${BUNDLE_FORMAT}@${content.formatVersion}`,
    `${pack.id}@${pack.version}`,
    `schema=${pack.schemaVersion}`,
    `hostApi=${JSON.stringify(pack.hostApi)}`,
    `digest=${digest}`,
    `packMeta=${meta}`,
    fileManifestText(entries),
  ].join('\n')
}

/** 一份 bundle 内容对应的规范化清单文本；调用方先核验摘要再签名/验签。 */
export function bundleManifestText(content: BundleContent): string {
  const entries = fileManifest(content.files)
  return bundleSignedText(content, bundleDigest(content), entries)
}

/** 清单的文件条目是否与 files 逐项一致（路径、类型、哈希、大小）。 */
export function manifestFilesProblem(
  files: readonly BundleFile[],
  entries: readonly unknown[],
): string | undefined {
  const read = readManifestEntries(entries, files)
  return typeof read === 'string' ? read : undefined
}

/** 签名判定：没有签名、签名有效、签名无效（调用方按后者拒绝）。 */
export type SignatureVerdict = 'unsigned' | 'valid' | 'invalid'

/**
 * 验签：先核形状，再核规范化清单文本。
 * 不在这里判定公钥是否被信任：那是 TOFU 信任锚的事。
 */
export function verifyBundleSignature(
  content: BundleContent,
  signature: BundleSignature | undefined,
  verifier: SignatureVerifier,
): SignatureVerdict {
  if (signature === undefined) return 'unsigned'
  if (signatureProblem(signature) !== undefined) return 'invalid'
  const message = bundleManifestText(content)
  try {
    return verifier(message, signature.signature, signature.publicKey) ? 'valid' : 'invalid'
  } catch {
    return 'invalid'
  }
}

/* ── 公钥信任锚（TOFU） ─────────────────────────────────────────── */

/** 一条已固定的作者公钥：包 id → 公钥。 */
export type TrustAnchors = Readonly<Record<string, string>>

export type TrustDecision =
  /** 首次见到这个包的公钥：可以固定（TOFU）。 */
  | { readonly kind: 'new' }
  /** 与固定的公钥一致。 */
  | { readonly kind: 'trusted' }
  /** 公钥变了：必须醒目重确认，不能静默替换。 */
  | { readonly kind: 'changed'; readonly previous: string }

/** 判定一个包的公钥是否已信任；不做任何写入。 */
export function trustDecision(
  anchors: TrustAnchors,
  packId: string,
  publicKey: string,
): TrustDecision {
  const previous = Object.hasOwn(anchors, packId) ? anchors[packId] : undefined
  if (previous === undefined) return { kind: 'new' }
  if (previous === publicKey) return { kind: 'trusted' }
  return { kind: 'changed', previous }
}

/** 公钥变了的确认文案：说清旧键、新键与选择。 */
export function changedKeyWarning(packId: string, previous: string, next: string): string {
  return (
    `包 ${packId} 的作者公钥变了：\n旧公钥：${previous}\n新公钥：${next}\n` +
    '如果不是作者主动换钥，不要继续：这可能是有人在替换代码。' +
    '确认是作者换钥后，在设置里删除旧信任记录并重新固定新公钥。'
  )
}

/** 包身份的形状检查（签名清单里也有 id 与版本）。 */
export function packIdentityProblem(id: string, version: string): string | undefined {
  if (!PACK_ID_PATTERN.test(id)) return `包 id 不合法：${id}`
  if (!SEMVER_PATTERN.test(version)) return `包版本不是 semver：${version}`
  return undefined
}
