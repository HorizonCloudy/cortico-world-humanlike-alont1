/**
 * 台账完整性：每条落盘记录一个 HMAC-SHA256。
 *
 * 覆盖 settings.json / pending.json / receipts.json，以及防护计数与启动基线。
 * 被改过、被换过、被混入的记录一律拒绝，文案统一以
 * 「[WL-GUARD] 台账完整性异常」开头。
 *
 * 密钥来源（按序，绝不落进包、日志或导出）：
 * 1. 宿主 secret：ctx.secret(HUMANLIKE_INTEGRITY_KEY)。
 * 2. 拿不到时退回本地密钥文件 <dataDir>/humanlike-remake/integrity.key（0600），
 *    并明确告警：能读这个文件的人可以伪造签名。
 *
 * 不假装：同一账户下能改文件的人通常也能读密钥文件；完整性保护让篡改可见，
 * 不是密码学上的隔离。真正的边界在 OS 账户与 ACL（见 docs/security）。
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { DATA_NAMESPACE } from './identity.ts';
import { isRecord, stableJson } from './util.ts';

/** 宿主 secret 名；部署 .env 里配置它。 */
export const INTEGRITY_SECRET_NAME = 'HUMANLIKE_INTEGRITY_KEY';

/** 记录上的签名字段。 */
export const INTEGRITY_FIELD = 'mac';

export const INTEGRITY_ALGORITHM = 'hmac-sha256';

/** 本地密钥文件名（只在拿不到宿主 secret 时创建）。 */
export const INTEGRITY_KEY_FILE = 'integrity.key';

/** 完整性异常的统一开头；面板与拒绝文案都从这里取。 */
export const GUARD_INTEGRITY_PREFIX = '[WL-GUARD] 台账完整性异常';

/** 一条完整性异常文案：原因 + 人工操作建议。 */
export function integrityError(detail: string, hint?: string): string {
  return `${GUARD_INTEGRITY_PREFIX}：${detail}${hint === undefined ? '' : `；人工操作建议：${hint}`}`;
}

/** 密钥解析结果。key 只留在内存；path/warning 可以给人看。 */
export interface IntegrityKey {
  readonly key: Buffer;
  readonly source: 'host-secret' | 'local-file';
  /** 本地密钥文件路径（仅 local-file）；不是密钥本身。 */
  readonly path?: string;
  /** 需要写进日志/面板的告警（不含密钥）。 */
  readonly warning?: string;
}

/**
 * 取签名密钥：宿主 secret 优先；没有就用 0600 本地密钥文件（缺失时生成）。
 * 读文件失败也退回新生成的密钥，但这意味着旧签名会全部失效（下次写入重新签名）。
 */
export function resolveIntegrityKey(options: {
  readonly dataDir: string;
  readonly secret?: (name: string) => string;
}): IntegrityKey {
  let hosted = '';
  try {
    hosted = (options.secret?.(INTEGRITY_SECRET_NAME) ?? '').trim();
  } catch {
    hosted = '';
  }
  if (hosted !== '') {
    // 域分离：宿主 secret 可能被别的组件复用，派生只属于本壳的密钥。
    const key = createHmac('sha256', Buffer.from(hosted, 'utf8'))
      .update('humanlike-remake/integrity/v1')
      .digest();
    return { source: 'host-secret', key };
  }

  const path = join(options.dataDir, DATA_NAMESPACE, INTEGRITY_KEY_FILE);
  let text = '';
  try {
    text = readFileSync(path, 'utf8').trim();
  } catch {
    text = '';
  }
  let hex = /^[0-9a-f]{64}$/.test(text) ? text : '';
  if (hex === '') {
    hex = randomBytes(32).toString('hex');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${hex}\n`, { encoding: 'utf8', mode: 0o600 });
  } else {
    // 已有文件也收紧权限；Windows 上 mode 不生效，靠目录 ACL。
    try {
      chmodSync(path, 0o600);
    } catch {
      // 改不了权限不掩盖继续可用的密钥。
    }
  }
  return {
    source: 'local-file',
    key: Buffer.from(hex, 'hex'),
    path,
    warning:
      `人味·重制：宿主没有提供 ${INTEGRITY_SECRET_NAME}，改用本地密钥文件 ${path}（0600）。` +
      '能读这个文件的人可以伪造台账签名；请在部署 .env 里配置该 secret 后重启。',
  };
}

/** 判定一条记录：签名对、缺签名、或签名不对。 */
export type IntegrityVerdict = 'ok' | 'missing' | 'invalid';

/** 去掉顶层的签名字段：签名不覆盖自己。 */
function withoutMac(record: Record<string, unknown>): Record<string, unknown> {
  const { [INTEGRITY_FIELD]: _mac, ...rest } = record;
  return rest;
}

/**
 * 一条记录一个 HMAC：对「去掉 mac 后的稳定 JSON」签名。
 * 键顺序不影响结果；记录里增删任何字段都会让旧签名失效。
 */
export class RecordIntegrity {
  readonly source: IntegrityKey['source'];
  /** 本地密钥文件路径（仅 local-file）；给面板提示用。 */
  readonly keyPath: string | undefined;
  /** 需要告警的话（不含密钥）。 */
  readonly warning: string | undefined;
  private readonly key: Buffer;

  constructor(resolved: IntegrityKey) {
    this.source = resolved.source;
    this.keyPath = resolved.path;
    this.warning = resolved.warning;
    this.key = resolved.key;
  }

  /** 记录的 HMAC（十六进制）。 */
  mac(record: unknown): string {
    const body = isRecord(record) ? withoutMac(record) : record;
    return createHmac('sha256', this.key).update(stableJson(body)).digest('hex');
  }

  /** 给记录加上签名；已有的 mac 被替换，不会嵌套签名。 */
  sign<T extends Record<string, unknown>>(record: T): T & { mac: string } {
    return { ...withoutMac(record), [INTEGRITY_FIELD]: this.mac(record) } as T & { mac: string };
  }

  /** 核一条记录；常数时间比较，不因前几位相同而提前返回。 */
  verify(record: Record<string, unknown>): IntegrityVerdict {
    const mac = record[INTEGRITY_FIELD];
    if (mac === undefined) return 'missing';
    if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return 'invalid';
    const expected = Buffer.from(this.mac(record), 'hex');
    const given = Buffer.from(mac, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected) ? 'ok' : 'invalid';
  }
}

/** 文件里的完整性标记：有它表示「这份文件是签名过的」。 */
export interface IntegrityMarker {
  version: 1;
  algorithm: 'hmac-sha256';
}

export const INTEGRITY_MARKER: IntegrityMarker = { version: 1, algorithm: INTEGRITY_ALGORITHM };

export function isIntegrityMarker(value: unknown): value is IntegrityMarker {
  return (
    isRecord(value) &&
    value['version'] === 1 &&
    value['algorithm'] === INTEGRITY_ALGORITHM
  );
}
