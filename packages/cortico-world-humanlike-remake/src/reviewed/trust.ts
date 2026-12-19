/**
 * 作者公钥的 TOFU 信任锚：存在壳自己的数据目录里，不从包里取。
 *
 * 规则：
 * - 第一次见到某个包的公钥：用户确认后固定（pin）；
 * - 之后必须一致；
 * - 公钥变了：拒绝，除非用户显式重确认（replace），并且面板给出醒目警告。
 *
 * 文件坏掉时当作没有锚（重新询问），绝不把坏数据当成已信任。
 */
import { createPublicKey } from 'node:crypto';
import { join } from 'node:path';
import { changedKeyWarning, pemPublicKeyProblem, trustDecision } from 'humanlike-playbook-schema';
import type { TrustAnchors, TrustDecision } from 'humanlike-playbook-schema';
import { DATA_NAMESPACE } from '../identity.ts';
import { readJsonObject, writeJsonFile } from '../io.ts';
import type { RecordIntegrity } from '../integrity.ts';

export const TRUST_FILE = 'reviewed-trust.json';

export interface PinResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly anchors: TrustAnchors;
}

/** 一个包的信任锚文件；路径固定在 <dataDir>/humanlike-remake/。 */
export interface TrustStoreOptions {
  /** 记录完整性：给了就写签名，并在读取时核签。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线把 reviewed-trust.json 的新哈希记进去）。 */
  readonly onWrite?: () => void;
}

export class TrustStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;

  constructor(dataDir: string, options: TrustStoreOptions = {}) {
    this.path = join(dataDir, DATA_NAMESPACE, TRUST_FILE);
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
  }

  /**
   * 当前锚；文件缺失、坏掉或签名不符都返回空表。
   * 条目必须是结构完整的 PEM，且真的能被 node:crypto 解析：畸形 PEM 不当成已固定的锚。
   */
  anchors(): TrustAnchors {
    const raw = readJsonObject(this.path);
    if (raw === undefined) return {};
    // 签名不符：当作没有锚（重新 TOFU），不把被改过的信任当已确认。
    if (this.integrity !== undefined && this.integrity.verify(raw) === 'invalid') return {};
    const out: Record<string, string> = {};
    for (const [packId, key] of Object.entries(raw)) {
      if (pemPublicKeyProblem(key) !== undefined) continue;
      try {
        createPublicKey(key as string);
      } catch {
        continue;
      }
      out[packId] = key as string;
    }
    return out;
  }

  /** 只判定，不写。 */
  decide(packId: string, publicKey: string): TrustDecision {
    return trustDecision(this.anchors(), packId, publicKey);
  }

  /**
   * 固定公钥。已有不同的键时默认拒绝（返回 ok:false 与变键警告）；
   * 用户显式重确认后才传 replace: true。
   */
  pin(packId: string, publicKey: string, options: { readonly replace?: boolean } = {}): PinResult {
    const anchors = this.anchors();
    // 畸形 PEM 不写进信任锚：先验结构，再让 node:crypto 真的解析一次。
    const shape = pemPublicKeyProblem(publicKey);
    if (shape !== undefined) return { ok: false, reason: `公钥不合法：${shape}`, anchors };
    try {
      createPublicKey(publicKey);
    } catch (error) {
      return {
        ok: false,
        reason: `公钥无法解析：${error instanceof Error ? error.message : String(error)}`,
        anchors,
      };
    }
    const decision = trustDecision(anchors, packId, publicKey);
    if (decision.kind === 'trusted') return { ok: true, anchors };
    if (decision.kind === 'changed' && options.replace !== true) {
      return {
        ok: false,
        reason: changedKeyWarning(packId, decision.previous, publicKey),
        anchors,
      };
    }
    const next = { ...anchors, [packId]: publicKey };
    this.persist(next);
    return { ok: true, anchors: next };
  }

  /** 删掉一个包的锚（变键重确认时先删再固定）。 */
  remove(packId: string): TrustAnchors {
    const anchors = { ...this.anchors() };
    delete anchors[packId];
    this.persist(anchors);
    return anchors;
  }

  private persist(anchors: TrustAnchors): void {
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? anchors
        : this.integrity.sign(anchors as Record<string, unknown>),
    );
    this.onWrite?.();
  }
}
