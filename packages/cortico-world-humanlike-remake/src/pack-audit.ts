/**
 * 受审代码工具调用审计（#124/#75 §1.3）：不给 SDK 日志接口，由壳统一生成。
 *
 * 每次 pack.run 工具调用结束（成功、执行前被拒、启动后结果未知）落一条：
 * 结果码、耗时、包与工具标识、必要回执引用（会话 + 操作号）。
 * 不记参数、输出、凭据或任何正文；只在本地审计与用户面板查看。
 *
 * 位置：<dataDir>/humanlike-remake/pack-audit.json，与其它台账共用 RecordIntegrity。
 * 条目只追加，保留最近 PACK_AUDIT_LIMIT 条；读失败不缓存、不当空账本。
 */
import { integrityError, type RecordIntegrity } from './integrity.ts';
import { readJsonFile, writeJsonFile } from './io.ts';
import { isRecord } from './util.ts';

export const PACK_AUDIT_LIMIT = 500;

/**
 * 结果码（与回执状态同构，规格的失败两分）：
 * - succeeded：运行完成并已落成功回执；
 * - refused：执行前被拒（隔离未确认、未授权、参数不合法、宿主无剩余等），确定失败、未启动；
 * - unknown：启动后失败（抛错、超时、中止）或回执没写成的兜底。
 */
export const PACK_AUDIT_OUTCOMES = ['succeeded', 'refused', 'unknown'] as const;
export type PackAuditOutcome = (typeof PACK_AUDIT_OUTCOMES)[number];

export interface PackAuditEntry {
  /** 调用结束时刻（ISO）。 */
  readonly at: string;
  readonly packId: string;
  readonly packVersion: string;
  readonly toolId: string;
  readonly moduleId?: string;
  readonly outcome: PackAuditOutcome;
  /** 本次调用耗时（毫秒，单调时钟差值，≥0 的整数）。 */
  readonly durationMs: number;
  /** 回执引用：会话 id + 操作号。 */
  readonly sessionId: string;
  readonly operationId: string;
}

export type PackAuditInput = Omit<PackAuditEntry, 'at'>;

export interface PackAuditStoreOptions {
  readonly path: string;
  readonly integrity?: RecordIntegrity;
  readonly now?: () => Date;
}

const isOutcome = (value: unknown): value is PackAuditOutcome =>
  typeof value === 'string' && (PACK_AUDIT_OUTCOMES as readonly string[]).includes(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

export class PackAuditStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly now: () => Date;

  constructor(options: PackAuditStoreOptions) {
    this.path = options.path;
    this.integrity = options.integrity;
    this.now = options.now ?? (() => new Date());
  }

  /** 读全部条目；文件缺失是空表，损坏/签名不符是错误（不返回空表冒充「没有记录」）。 */
  load():
    | { readonly ok: true; readonly entries: readonly PackAuditEntry[] }
    | { readonly ok: false; readonly reason: string } {
    const read = readJsonFile(this.path);
    if (!read.ok) {
      return read.missing
        ? { ok: true, entries: [] }
        : { ok: false, reason: `受审代码审计不可读：${read.reason}` };
    }
    const value = read.value;
    if (!isRecord(value)) return { ok: false, reason: '受审代码审计顶层必须是对象' };
    if (value['version'] !== 1) {
      return { ok: false, reason: `受审代码审计版本不受支持：${String(value['version'])}` };
    }
    const rawEntries = value['entries'];
    if (!Array.isArray(rawEntries)) return { ok: false, reason: '受审代码审计的 entries 必须是数组' };
    if (this.integrity !== undefined) {
      const verdict = this.integrity.verify(value);
      if (verdict === 'invalid') {
        return {
          ok: false,
          reason: integrityError('受审代码审计的签名不符（文件被改过）', '恢复备份；或删除 pack-audit.json 重建'),
        };
      }
      if (verdict === 'missing' && rawEntries.length > 0) {
        return {
          ok: false,
          reason: integrityError('受审代码审计没有签名', '恢复备份；或删除 pack-audit.json 重建'),
        };
      }
    }
    const entries: PackAuditEntry[] = [];
    for (const item of rawEntries) {
      const entry = this.parseEntry(item);
      if (entry === undefined) return { ok: false, reason: '受审代码审计里有损坏的条目：整份拒绝' };
      entries.push(entry);
    }
    return { ok: true, entries };
  }

  private parseEntry(value: unknown): PackAuditEntry | undefined {
    if (!isRecord(value)) return undefined;
    const at = value['at'];
    const packId = value['packId'];
    const packVersion = value['packVersion'];
    const toolId = value['toolId'];
    const moduleId = value['moduleId'];
    const outcome = value['outcome'];
    const durationMs = value['durationMs'];
    const sessionId = value['sessionId'];
    const operationId = value['operationId'];
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return undefined;
    if (!isNonEmptyString(packId) || !isNonEmptyString(packVersion) || !isNonEmptyString(toolId)) return undefined;
    if (moduleId !== undefined && !isNonEmptyString(moduleId)) return undefined;
    if (!isOutcome(outcome)) return undefined;
    if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) return undefined;
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(operationId)) return undefined;
    return {
      at,
      packId,
      packVersion,
      toolId,
      ...(moduleId === undefined ? {} : { moduleId }),
      outcome,
      durationMs,
      sessionId,
      operationId,
    };
  }

  /** 追加一条并落盘；返回落盘的条目。写失败抛错（调用方决定吞掉还是回执）。 */
  append(input: PackAuditInput): PackAuditEntry {
    const loaded = this.load();
    if (!loaded.ok) throw new Error(loaded.reason);
    const entry: PackAuditEntry = { at: this.now().toISOString(), ...input };
    const entries = [...loaded.entries, entry].slice(-PACK_AUDIT_LIMIT);
    const body = { version: 1 as const, entries };
    const value =
      this.integrity === undefined
        ? body
        : this.integrity.sign({
            ...body,
            integrity: { version: 1 as const, algorithm: 'hmac-sha256' as const },
          });
    writeJsonFile(this.path, value);
    return entry;
  }

  /** 最近的条目，新的在前；读失败抛错（面板如实显示原因）。 */
  recent(limit = 20): PackAuditEntry[] {
    const loaded = this.load();
    if (!loaded.ok) throw new Error(loaded.reason);
    return [...loaded.entries].slice(-Math.max(1, limit)).reverse();
  }
}
