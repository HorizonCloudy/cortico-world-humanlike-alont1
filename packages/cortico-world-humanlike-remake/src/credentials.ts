/**
 * 凭据仓（#124）：「凭据」面板字段的宿主侧存储。
 *
 * 边界（#75 §1.2 裁决）：
 * - 值不进 settings.json（那是配置基线的明文段），单独落盘并整体 HMAC 签名；
 * - 静态加密：AES-256-GCM，子密钥从完整性主密钥域分离派生
 *   （HMAC(master, 'humanlike-remake/credential/v1')）；
 * - 主密钥缺失时 fail-closed：拒绝写入、拒绝读取（configured 为 false 并带原因），
 *   不落明文回退；
 * - 文件不随包导出：导出面（导出审计、包内档案）从不涉及本文件。
 *
 * 明文只在两个方向流动：面板写入进来（立即加密），经 context.credential
 * 交给声明模块的受审代码（B 级授权，由调用方核对）。其余任何路径都只见配置状态。
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_NAMESPACE } from './identity.ts';
import { integrityError, type RecordIntegrity } from './integrity.ts';
import { readJsonFile, writeJsonFile } from './io.ts';
import { isRecord } from './util.ts';

export const CREDENTIALS_FILE = 'credentials.json';

/** 单条凭据的格式版本。 */
const CREDENTIAL_VERSION = 1;

/** 一条加密凭据：明文与密钥都不落盘。 */
export interface CredentialEntry {
  readonly v: typeof CREDENTIAL_VERSION;
  /** AES-256-GCM 随机 IV（base64）。 */
  readonly iv: string;
  /** GCM 认证标签（base64）：密文或密钥被改过时解密失败。 */
  readonly tag: string;
  /** 密文（base64）。 */
  readonly cipher: string;
}

interface CredentialFile {
  version: 1;
  credentials: Record<string, Record<string, CredentialEntry>>;
  integrity?: { version: 1; algorithm: 'hmac-sha256' };
  mac?: string;
}

export interface CredentialKey {
  readonly key: Buffer | undefined;
  readonly source: 'host-secret' | 'local-file' | 'absent';
}

/** 从完整性主密钥域分离派生凭据子密钥；主密钥缺失时保留 undefined（调用方 fail-closed）。 */
export function deriveCredentialKey(master: Buffer | undefined, source: 'host-secret' | 'local-file'): CredentialKey {
  if (master === undefined) return { key: undefined, source: 'absent' };
  return {
    key: createHmac('sha256', master).update('humanlike-remake/credential/v1').digest(),
    source,
  };
}

export interface CredentialStoreOptions {
  readonly dataDir: string;
  readonly key: CredentialKey;
  /** 台账完整性：给了就签名并在读取时核签。 */
  readonly integrity?: RecordIntegrity;
}

export class CredentialStore {
  readonly path: string;
  private readonly key: Buffer | undefined;
  private readonly keySource: CredentialKey['source'];
  private readonly integrity: RecordIntegrity | undefined;
  private readonly dataDir: string;

  constructor(options: CredentialStoreOptions) {
    this.dataDir = options.dataDir;
    this.key = options.key.key;
    this.keySource = options.key.source;
    this.integrity = options.integrity;
    this.path = join(options.dataDir, DATA_NAMESPACE, CREDENTIALS_FILE);
  }

  /** 凭据仓不可用的原因（没有主密钥）；可用时 undefined。 */
  problem(): string | undefined {
    if (this.key === undefined) {
      return '凭据仓不可用：没有主密钥。请先在部署里配置宿主 secret（HUMANLIKE_INTEGRITY_KEY）后重启。';
    }
    return undefined;
  }

  /* ── 加密 ─────────────────────────────────────────────────────── */

  private encrypt(plain: string): CredentialEntry {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.requireKey(), iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return {
      v: CREDENTIAL_VERSION,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      cipher: enc.toString('base64'),
    };
  }

  private decrypt(entry: CredentialEntry): string | undefined {
    if (this.key === undefined) return undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(entry.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(entry.cipher, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return undefined;
    }
  }

  private requireKey(): Buffer {
    if (this.key === undefined) {
      throw new Error(this.problem() ?? '凭据仓不可用');
    }
    return this.key;
  }

  /* ── 文件 ─────────────────────────────────────────────────────── */

  private readFile(): { readonly credentials: Record<string, Record<string, CredentialEntry>>; readonly problem?: string } {
    const stat = statSync(this.path, { throwIfNoEntry: false });
    if (stat === undefined) return { credentials: {} };
    const read = readJsonFile(this.path);
    if (!read.ok) {
      return read.missing
        ? { credentials: {} }
        : { credentials: {}, problem: `凭据仓不可读：${read.reason}` };
    }
    const value = read.value;
    if (!isRecord(value) || value['version'] !== 1) {
      return { credentials: {}, problem: '凭据仓格式不合法（顶层必须是 version 1 的对象）' };
    }
    if (this.integrity !== undefined) {
      const verdict = this.integrity.verify(value);
      if (verdict !== 'ok') {
        return {
          credentials: {},
          problem: integrityError(
            '凭据仓的签名不符（文件被改过）',
            '凭据只能由面板重新填写；不要手工编辑 credentials.json',
          ),
        };
      }
    }
    const credentials: Record<string, Record<string, CredentialEntry>> = {};
    const raw = value['credentials'];
    if (!isRecord(raw)) return { credentials: {}, problem: '凭据仓的 credentials 段不合法' };
    for (const [packId, perPack] of Object.entries(raw)) {
      if (!isRecord(perPack)) continue;
      const entries: Record<string, CredentialEntry> = {};
      for (const [key, entry] of Object.entries(perPack)) {
        if (
          isRecord(entry) &&
          entry['v'] === CREDENTIAL_VERSION &&
          typeof entry['iv'] === 'string' &&
          typeof entry['tag'] === 'string' &&
          typeof entry['cipher'] === 'string'
        ) {
          entries[key] = entry as unknown as CredentialEntry;
        }
      }
      credentials[packId] = entries;
    }
    return { credentials };
  }

  private writeFile(credentials: Record<string, Record<string, CredentialEntry>>): void {
    const body: CredentialFile = { version: 1, credentials };
    const value =
      this.integrity === undefined
        ? body
        : (this.integrity.sign(body as unknown as Record<string, unknown>) as unknown as CredentialFile);
    writeJsonFile(this.path, value as unknown as Record<string, unknown>);
  }

  /* ── 对外 ─────────────────────────────────────────────────────── */

  /** 写入成功后，只有替换了旧值才返回 true。主密钥缺失或文件损坏时抛错。 */
  set(packId: string, key: string, plain: string): boolean {
    const file = this.readFile();
    if (file.problem !== undefined) throw new Error(file.problem);
    const previous = file.credentials[packId]?.[key];
    const replaced = previous !== undefined && this.decrypt(previous) !== plain;
    const perPack = { ...(file.credentials[packId] ?? {}), [key]: this.encrypt(plain) };
    this.writeFile({ ...file.credentials, [packId]: perPack });
    return replaced;
  }

  /** 删除一条凭据（恢复「未配置」）；本来就没有时不落盘。 */
  clear(packId: string, key: string): boolean {
    const file = this.readFile();
    if (file.problem !== undefined) throw new Error(file.problem);
    const perPack = file.credentials[packId];
    if (perPack === undefined || !Object.hasOwn(perPack, key)) return false;
    const next = { ...perPack };
    delete next[key];
    const credentials = { ...file.credentials };
    if (Object.keys(next).length === 0) delete credentials[packId];
    else credentials[packId] = next;
    this.writeFile(credentials);
    return true;
  }

  /** 读一条凭据明文；未配置、主密钥缺失或解密失败都返回 undefined。 */
  get(packId: string, key: string): string | undefined {
    const file = this.readFile();
    if (file.problem !== undefined) return undefined;
    const entry = file.credentials[packId]?.[key];
    if (entry === undefined) return undefined;
    return this.decrypt(entry);
  }

  /** 是否已配置（设置视图唯一可见的事实）。 */
  configured(packId: string, key: string): boolean {
    const file = this.readFile();
    if (file.problem !== undefined) return false;
    return file.credentials[packId]?.[key] !== undefined;
  }

  /** 本包全部凭据键的配置状态（设置视图批量用）。 */
  configuredKeys(packId: string): Record<string, boolean> {
    const file = this.readFile();
    if (file.problem !== undefined) return {};
    return Object.fromEntries(
      Object.keys(file.credentials[packId] ?? {}).map((key) => [key, true] as const),
    );
  }
}
