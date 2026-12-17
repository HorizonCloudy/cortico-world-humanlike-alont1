/**
 * 内置包替换台账：<dataDir>/humanlike-remake/overrides.json。
 *
 * 只有用户显式确认过替换、且内容指纹与批准时一致的用户包，才允许盖过同 id 的内置包。
 * 记录同时绑定批准时的内置包内容戳（版本 + 指纹）：内置包随壳升级后内容一变，
 * 旧批准就不再代表用户看过的那一份，必须重新预览确认。
 *
 * 文件坏掉时加载器按「没有替换」处理（内置包优先，fail-closed）；管理器则拒绝写入，
 * 不拿一份看不懂的台账去覆盖别人的记录。
 */
import { join } from 'node:path';
import { readJsonFile, writeJsonFile } from '../io.ts';
import { DATA_NAMESPACE } from '../identity.ts';
import { isRecord } from '../util.ts';
import { isFingerprint, type PackStamp } from './fingerprint.ts';
import { isSemver } from './semver.ts';

export interface PackOverrideRecord {
  readonly id: string;
  /** 被批准的用户包版本；只供人读，生效判据是 fingerprint。 */
  readonly packVersion: string;
  /** 批准时的用户包内容指纹（sha256 十六进制）。 */
  readonly fingerprint: string;
  readonly approvedAt: string;
  /** 批准时的内置包内容戳；内置包一变就要重新预览。 */
  readonly builtin: PackStamp;
}

export interface PackOverridesFile {
  /** 文件格式版本；与包版本（packVersion）是两件事。 */
  formatVersion: 1;
  overrides: Record<string, PackOverrideRecord>;
}

export interface OverridesSnapshot {
  readonly overrides: Readonly<Record<string, PackOverrideRecord>>;
  /** 文件存在但读不懂时的原因；加载器忽略记录，管理器拒绝写入。 */
  readonly error?: string;
}

export function overridesPath(dataDir: string): string {
  return join(dataDir, DATA_NAMESPACE, 'overrides.json');
}

function isStamp(id: string, value: unknown): value is PackStamp {
  if (!isRecord(value)) return false;
  return (
    value['id'] === id &&
    isSemver(value['version']) &&
    isFingerprint(value['fingerprint'])
  );
}

function isOverrideRecord(id: string, value: unknown): value is PackOverrideRecord {
  if (!isRecord(value)) return false;
  return (
    value['id'] === id &&
    isSemver(value['packVersion']) &&
    isFingerprint(value['fingerprint']) &&
    typeof value['approvedAt'] === 'string' &&
    value['approvedAt'] !== '' &&
    isStamp(id, value['builtin'])
  );
}

/** 读替换台账；任何一条记录坏掉都按整份不可用处理（不猜哪条可信）。 */
export function readOverrides(dataDir: string): OverridesSnapshot {
  const read = readJsonFile(overridesPath(dataDir));
  if (!read.ok) {
    return read.missing
      ? { overrides: {} }
      : { overrides: {}, error: `替换台账不可读：${read.reason}` };
  }
  if (!isRecord(read.value)) {
    return { overrides: {}, error: '替换台账不是对象' };
  }
  if (read.value['formatVersion'] !== undefined && read.value['formatVersion'] !== 1) {
    return {
      overrides: {},
      error: `替换台账的格式版本不受支持：${String(read.value['formatVersion'])}（当前只认 1）`,
    };
  }
  const raw = read.value['overrides'];
  if (raw === undefined) return { overrides: {} };
  if (!isRecord(raw)) return { overrides: {}, error: '替换台账的 overrides 必须是对象' };

  const overrides: Record<string, PackOverrideRecord> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isOverrideRecord(id, value)) {
      return { overrides: {}, error: `替换台账里有损坏的记录：${id}` };
    }
    overrides[id] = value;
  }
  return { overrides };
}

/** 写替换台账；调用方必须已确认没有读错误，否则会覆盖看不懂的旧内容。 */
export function writeOverrides(
  dataDir: string,
  overrides: Readonly<Record<string, PackOverrideRecord>>,
): void {
  const body: PackOverridesFile = { formatVersion: 1, overrides: { ...overrides } };
  writeJsonFile(overridesPath(dataDir), body);
}
