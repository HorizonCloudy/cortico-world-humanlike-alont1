/**
 * 导出审计：每次导出都留下「谁、何时、按什么范围、导出了哪些段」。
 *
 * 位置：<dataDir>/humanlike-remake/export-audit.json，与其它台账共用 RecordIntegrity。
 * 只记元数据，不记正文；条目只追加，保留最近 EXPORT_AUDIT_LIMIT 条。
 * 读失败不缓存、不当空账本：审计读不了时导出本身仍可继续（导出不是写），
 * 但面板会如实显示原因，不假装「没有记录」。
 */
import { integrityError, type RecordIntegrity } from './integrity.ts';
import { readJsonFile, writeJsonFile } from './io.ts';
import { isRecord } from './util.ts';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';

export const EXPORT_AUDIT_LIMIT = 500;

export interface ExportAuditEntry {
  /** 导出时刻（ISO）。 */
  readonly at: string;
  /** 操作者（当前发言人 / 面板操作者）。 */
  readonly operator: string;
  readonly scope: ScopeDescriptor;
  readonly sections: readonly { readonly name: string; readonly count: number }[];
  /** 记录总条数：段计数之外的一个总数，便于对照。 */
  readonly records: number;
  /** 是否是对包级范围的导出（必须二次确认）。 */
  readonly confirmedPack: boolean;
}

interface AuditFile {
  version: 1;
  entries: ExportAuditEntry[];
  integrity?: { version: 1; algorithm: 'hmac-sha256' };
  mac?: string;
}

export interface ExportAuditStoreOptions {
  readonly path: string;
  readonly integrity?: RecordIntegrity;
  readonly now?: () => Date;
  readonly onWrite?: () => void;
}

export class ExportAuditStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly now: () => Date;
  private readonly onWrite: (() => void) | undefined;

  constructor(options: ExportAuditStoreOptions) {
    this.path = options.path;
    this.integrity = options.integrity;
    this.now = options.now ?? (() => new Date());
    this.onWrite = options.onWrite;
  }

  /** 读全部条目；文件缺失是空表，损坏/签名不符是错误（不返回空表冒充「没有记录」）。 */
  load(): { readonly ok: true; readonly entries: readonly ExportAuditEntry[] } | { readonly ok: false; readonly reason: string } {
    const read = readJsonFile(this.path);
    if (!read.ok) {
      return read.missing
        ? { ok: true, entries: [] }
        : { ok: false, reason: `导出审计不可读：${read.reason}` };
    }
    const value = read.value;
    if (!isRecord(value)) return { ok: false, reason: '导出审计顶层必须是对象' };
    if (value['version'] !== 1) {
      return { ok: false, reason: `导出审计版本不受支持：${String(value['version'])}` };
    }
    const rawEntries = value['entries'];
    if (!Array.isArray(rawEntries)) return { ok: false, reason: '导出审计的 entries 必须是数组' };
    if (this.integrity !== undefined) {
      const verdict = this.integrity.verify(value);
      if (verdict === 'invalid') {
        return {
          ok: false,
          reason: integrityError('导出审计的签名不符（文件被改过）', '恢复备份；或删除 export-audit.json 重建'),
        };
      }
      if (verdict === 'missing' && rawEntries.length > 0) {
        return { ok: false, reason: integrityError('导出审计没有签名', '恢复备份；或删除 export-audit.json 重建') };
      }
    }
    const entries: ExportAuditEntry[] = [];
    for (const item of rawEntries) {
      const entry = this.parseEntry(item);
      if (entry === undefined) return { ok: false, reason: '导出审计里有损坏的条目：整份拒绝' };
      entries.push(entry);
    }
    return { ok: true, entries };
  }

  private parseEntry(value: unknown): ExportAuditEntry | undefined {
    if (!isRecord(value)) return undefined;
    const at = value['at'];
    const operator = value['operator'];
    const scope = value['scope'];
    const records = value['records'];
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return undefined;
    if (typeof operator !== 'string' || operator === '') return undefined;
    if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return undefined;
    if (typeof records !== 'number' || !Number.isSafeInteger(records) || records < 0) return undefined;
    const sections: { name: string; count: number }[] = [];
    for (const item of Array.isArray(value['sections']) ? value['sections'] : []) {
      if (!isRecord(item)) return undefined;
      const name = item['name'];
      const count = item['count'];
      if (typeof name !== 'string' || name === '') return undefined;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return undefined;
      sections.push({ name, count });
    }
    return {
      at,
      operator,
      scope: scope as ScopeDescriptor,
      sections,
      records,
      confirmedPack: value['confirmedPack'] === true,
    };
  }

  /** 追加一条并落盘；返回落盘的条目。写失败抛错（调用方如实回执）。 */
  append(input: Omit<ExportAuditEntry, 'at'>): ExportAuditEntry {
    const loaded = this.load();
    if (!loaded.ok) throw new Error(loaded.reason);
    const entry: ExportAuditEntry = { at: this.now().toISOString(), ...input };
    const entries = [...loaded.entries, entry].slice(-EXPORT_AUDIT_LIMIT);
    const body = { version: 1 as const, entries };
    const value =
      this.integrity === undefined
        ? body
        : this.integrity.sign({
            ...body,
            integrity: { version: 1 as const, algorithm: 'hmac-sha256' as const },
          });
    writeJsonFile(this.path, value);
    this.onWrite?.();
    return entry;
  }

  /** 面板只读：最近的条目，新的在前。 */
  recent(limit = 20): ExportAuditEntry[] {
    const loaded = this.load();
    if (!loaded.ok) throw new Error(loaded.reason);
    return [...loaded.entries].slice(-Math.max(1, limit)).reverse();
  }
}
