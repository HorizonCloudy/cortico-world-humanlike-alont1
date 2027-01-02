/**
 * 自动流程运行包代码的事前明示持久表（#122、ADR 0009）。
 *
 * 与隔离选择同一套形状：按「包 id + 内容哈希」保存；包内容一变旧确认自动失效；
 * 可随时撤销。文件坏掉或签名不符时当作没有确认（fail-closed，重新询问），
 * 签名与其它台账共用同一套 RecordIntegrity。
 */
import { join } from 'node:path';
import {
  flowPackRunConsentFor,
  parseFlowPackRunConsentBook,
  recordFlowPackRunConsent,
  revokeFlowPackRunConsent,
  type FlowPackRunConsentBook,
  type FlowPackRunConsentLookup,
} from 'humanlike-playbook-schema';
import { DATA_NAMESPACE } from '../identity.ts';
import { readJsonObject, writeJsonFile } from '../io.ts';
import type { RecordIntegrity } from '../integrity.ts';

export const FLOW_CONSENT_FILE = 'flow-consent.json';

interface FlowConsentStoreOptions {
  /** 记录完整性：给了就写签名，并在读取时核签。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线把 flow-consent.json 的新哈希记进去）。 */
  readonly onWrite?: () => void;
}

/**
 * 事前明示的持久表；签名不符或形状不对时当作没确认过。
 * 读不懂的安全确认不能当成用户的同意。
 */
export class FlowConsentStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;

  constructor(dataDir: string, options: FlowConsentStoreOptions = {}) {
    this.path = join(dataDir, DATA_NAMESPACE, FLOW_CONSENT_FILE);
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
  }

  book(): FlowPackRunConsentBook {
    const raw = readJsonObject(this.path);
    if (raw === undefined) return {};
    // 有校验器时只认签名有效的记录：缺签名或签名不符一律当作没有确认（fail-closed）。
    if (this.integrity !== undefined && this.integrity.verify(raw) !== 'ok') return {};
    return parseFlowPackRunConsentBook(raw);
  }

  lookup(packId: string, hash: string): FlowPackRunConsentLookup {
    return flowPackRunConsentFor(this.book(), packId, hash);
  }

  /** 记下当前包内容的坚持运行确认；包内容一变旧确认就不再匹配。 */
  grant(packId: string, hash: string, grantedAt: string): FlowPackRunConsentBook {
    const next = recordFlowPackRunConsent(this.book(), packId, hash, grantedAt);
    this.save(next);
    return next;
  }

  /** 撤销一个包的事前明示（随时可撤）。 */
  revoke(packId: string): FlowPackRunConsentBook {
    const next = revokeFlowPackRunConsent(this.book(), packId);
    this.save(next);
    return next;
  }

  private save(book: FlowPackRunConsentBook): void {
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? book
        : this.integrity.sign(book as unknown as Record<string, unknown>),
    );
    this.onWrite?.();
  }
}
