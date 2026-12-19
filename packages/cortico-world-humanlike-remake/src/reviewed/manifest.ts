/**
 * 受审代码清单：从 bundle 文本到「可安装的已审内容」。
 *
 * 顺序（每一步失败都拒绝，fail-closed）：
 * 1. parseBundle：格式、版本、摘要、manifest.files 与内容逐项一致；
 * 2. 有代码或脚本时必须有签名，且签名有效；
 * 3. 公钥必须已被 TOFU 固定（新键由调用方弹窗确认；变键一律拒绝，除非显式重确认）；
 * 4. 返回逐文件清单，调用方在真正导入/执行前用 recheckBundleFiles 再核一次哈希。
 *
 * 本文件不执行包内代码，也不读 process.env 或密钥。
 */
import { createHash, verify } from 'node:crypto';
import {
  BUILTIN_IMPLEMENTATIONS,
  bundleManifestText,
  changedKeyWarning,
  fileManifestText,
  manifestEntriesOf,
  parseBundle,
  trustDecision,
  validatePack,
  verifyBundleSignature,
} from 'humanlike-playbook-schema';
import type {
  Bundle,
  BundleSignature,
  FileManifestEntry,
  ImplementationInfo,
  SignatureVerifier,
  TrustAnchors,
} from 'humanlike-playbook-schema';

/** 受审内容的问题码：调用方按码分支，不按文案。 */
export const REVIEW_ERROR_CODES = {
  /** bundle 本身不合法（格式、版本、摘要、清单）。 */
  BUNDLE: 'E_REVIEW_BUNDLE',
  /** 包内容没通过共享校验器（含根清单 code/scripts/ui 与模块 code 引用）。 */
  PACK: 'E_REVIEW_PACK',
  /** 有代码/脚本但没有签名。 */
  UNSIGNED: 'E_REVIEW_UNSIGNED',
  /** 签名无效（内容或签名被改过）。 */
  SIGNATURE: 'E_REVIEW_SIGNATURE',
  /** 作者公钥第一次出现：需要用户确认 TOFU。 */
  TRUST_NEW: 'E_REVIEW_TRUST_NEW',
  /** 公钥与固定值不同：必须醒目重确认。 */
  TRUST_CHANGED: 'E_REVIEW_TRUST_CHANGED',
  /** 验证后复核哈希不一致（TOCTOU）。 */
  HASH: 'E_REVIEW_HASH',
  /** 内容里有二进制/程序或未知类型。 */
  FILE_TYPE: 'E_REVIEW_FILE_TYPE',
} as const;

export type ReviewErrorCode = (typeof REVIEW_ERROR_CODES)[keyof typeof REVIEW_ERROR_CODES];

export interface ReviewFailure {
  readonly ok: false;
  readonly code: ReviewErrorCode;
  readonly reason: string;
}

/** 已核验的受审内容；文件条目来自 bundle 的 manifest.files。 */
export interface ReviewedContent {
  readonly bundle: Bundle;
  readonly files: readonly FileManifestEntry[];
  readonly codeFiles: readonly FileManifestEntry[];
  readonly scriptFiles: readonly FileManifestEntry[];
  readonly uiFiles: readonly FileManifestEntry[];
  readonly dataFiles: readonly FileManifestEntry[];
  /** 规范化清单文本；签名覆盖它。 */
  readonly manifestText: string;
  /**
   * valid：作者签名已验过；not_required：纯数据包没有代码/脚本，不需要签名。
   * 不再把「没有签名」写成 valid。
   */
  readonly signature: 'valid' | 'not_required';
  /**
   * new：首次见到的公钥，本轮经过显式确认（acceptNewKey）后才返回；
   * trusted：与固定锚一致；not_required：纯数据包，没有签名也没有信任锚。
   */
  readonly trust: 'new' | 'trusted' | 'not_required';
  /** 只在有签名时出现；纯数据包没有公钥可谈。 */
  readonly publicKey?: string;
  /** 签名原文（base64）：apply 在写盘前重验时用它，不只看一遍 ok。 */
  readonly signatureText?: string;
}

export type ReviewResult =
  | { readonly ok: true; readonly reviewed: ReviewedContent }
  | ReviewFailure;

/** 生产验签：node:crypto 的 Ed25519。公钥是 PEM（SPKI），签名是 base64。 */
export const ed25519Verifier: SignatureVerifier = (message, signature, publicKey) => {
  try {
    return verify(
      null,
      Buffer.from(message, 'utf8'),
      publicKey,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
};

/** 需要隔离级别弹窗的文件类型：代码或脚本。 */
const isRunnable = (entry: FileManifestEntry): boolean =>
  entry.kind === 'code' || entry.kind === 'script';

/**
 * 审一份 bundle 文本。
 * anchors 是 TOFU 信任锚（包 id → 公钥）；新键默认拒绝，只有调用方在用户确认后
 * 传 acceptNewKey: true 才返回 trust: 'new'（安装时再固定）。
 * implementations 缺省用共享预审表；壳传入自己的实现目录（同一份判定）。
 */
export interface ReviewOptions {
  readonly verifier?: SignatureVerifier;
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>;
  /**
   * 用户已确认首次见到的公钥（TOFU）。默认 false：新键返回 E_REVIEW_TRUST_NEW，
   * 只看 ok 的调用方不会静默安装新键包。
   */
  readonly acceptNewKey?: boolean;
}

/** 公钥指纹：只在原因里显示前 16 位，不打印整份 PEM。 */
export function keyFingerprint(publicKey: string): string {
  return createHash('sha256').update(publicKey, 'utf8').digest('hex').slice(0, 16);
}

export function reviewBundle(
  text: string,
  anchors: TrustAnchors,
  options: ReviewOptions = {},
): ReviewResult {
  const parsed = parseBundle(text);
  if (!parsed.ok) {
    return { ok: false, code: REVIEW_ERROR_CODES.BUNDLE, reason: parsed.reason };
  }
  const bundle = parsed.bundle;

  // 与安装走同一个门禁：共享校验器判定引用、声明与权限，
  // 包括根清单 code/scripts/ui 与模块 code 必须被声明。这里不再另判一半。
  const validation = validatePack(
    { files: bundle.files },
    { implementations: options.implementations ?? BUILTIN_IMPLEMENTATIONS },
  );
  if (!validation.ok) {
    const first = validation.issues.slice(0, 5).map((issue) => `${issue.code}: ${issue.message}`);
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.PACK,
      reason: `包校验失败（${validation.issues.length} 处）：${first.join('；')}`,
    };
  }
  const playbook = validation.playbook;
  if (bundle.pack.id !== playbook.id || bundle.pack.version !== playbook.version) {
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.BUNDLE,
      reason: `包身份不一致：bundle 声明 ${bundle.pack.id}@${bundle.pack.version}，包根清单是 ${playbook.id}@${playbook.version}`,
    };
  }

  const files = bundle.manifest.files ?? manifestEntriesOf(bundle.files);
  const bad = files.find((entry) => entry.kind === 'binary' || entry.kind === 'unknown');
  if (bad !== undefined) {
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.FILE_TYPE,
      reason: `${bad.path} 是 ${bad.kind} 文件：二进制、程序与未知类型不能安装`,
    };
  }

  const codeFiles = files.filter((entry) => entry.kind === 'code');
  const scriptFiles = files.filter((entry) => entry.kind === 'script');
  const uiFiles = files.filter((entry) => entry.kind === 'ui');
  const dataFiles = files.filter((entry) => entry.kind === 'data');
  const runnable = [...codeFiles, ...scriptFiles];

  const signature: BundleSignature | undefined = bundle.manifest.signature;
  const verifier = options.verifier ?? ed25519Verifier;
  const verdict = verifyBundleSignature(bundle, signature, verifier);
  if (runnable.length > 0 && verdict === 'unsigned') {
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.UNSIGNED,
      reason: '这个包含代码或脚本但没有作者签名：默认拒绝。请让作者签名后再导入。',
    };
  }
  if (verdict === 'invalid') {
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.SIGNATURE,
      reason: '作者签名无效：内容可能被改过。不要安装，请让作者重新导出并签名。',
    };
  }
  if (signature === undefined) {
    // 纯数据包：保持旧行为，不需要签名与信任锚；字段说 not_required，不冒充「已验证」。
    return {
      ok: true,
      reviewed: {
        bundle,
        files,
        codeFiles,
        scriptFiles,
        uiFiles,
        dataFiles,
        manifestText: bundleManifestText(bundle),
        signature: 'not_required',
        trust: 'not_required',
      },
    };
  }

  const decision = trustDecision(anchors, bundle.pack.id, signature.publicKey);
  if (decision.kind === 'changed') {
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.TRUST_CHANGED,
      reason: changedKeyWarning(bundle.pack.id, decision.previous, signature.publicKey),
    };
  }
  if (decision.kind === 'new' && options.acceptNewKey !== true) {
    return {
      ok: false,
      code: REVIEW_ERROR_CODES.TRUST_NEW,
      reason:
        `包 ${bundle.pack.id} 的作者公钥第一次出现（指纹 ${keyFingerprint(signature.publicKey)}）：` +
        '确认它确实来自作者后，勾选「信任这个作者的公钥」并重新预览；不确认就取消。',
    };
  }
  return {
    ok: true,
    reviewed: {
      bundle,
      files,
      codeFiles,
      scriptFiles,
      uiFiles,
      dataFiles,
      manifestText: bundleManifestText(bundle),
      signature: 'valid',
      trust: decision.kind,
      publicKey: signature.publicKey,
      signatureText: signature.signature,
    },
  };
}

/**
 * 验证后复核哈希（防 TOCTOU）：对磁盘上的同一份文件重新算 sha256 与大小。
 * files 的键是包内相对路径，textOf 返回磁盘上的当前原文（读不到返回 undefined）。
 */
export function recheckBundleFiles(
  entries: readonly FileManifestEntry[],
  textOf: (path: string) => string | undefined,
): ReviewFailure | undefined {
  for (const entry of entries) {
    const text = textOf(entry.path);
    if (text === undefined) {
      return { ok: false, code: REVIEW_ERROR_CODES.HASH, reason: `复核时读不到文件：${entry.path}` };
    }
    const sha256 = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
    if (sha256 !== entry.sha256 || Buffer.byteLength(text, 'utf8') !== entry.size) {
      return {
        ok: false,
        code: REVIEW_ERROR_CODES.HASH,
        reason: `文件在验证后又被改过：${entry.path}。拒绝安装，请重新导入。`,
      };
    }
  }
  return undefined;
}

/** 一个包内容的哈希（包 id + 内容哈希用于隔离选择）：只含文件清单，不含时间或路径。 */
export function contentHashOf(files: readonly { readonly path: string; readonly text: string }[]): string {
  return createHash('sha256').update(fileManifestText(manifestEntriesOf(files)), 'utf8').digest('hex');
}
