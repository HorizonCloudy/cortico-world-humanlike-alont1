/**
 * 每包 data 空间（#123）：包内模块互通，按当前作用域分命名空间隔离。
 *
 * 落盘位置与状态目录分开：`<dataDir>/humanlike-remake/data-space/<包 id>/scope-<hash>.json`。
 * - 每个命名空间只存一份作用域（scope 与文件名哈希对应），记录里带写入模块 `writtenBy` 与时间 `at`。
 * - 读取严格：文件损坏、scope 不符、签名缺失或不符都抛错，绝不静默当空命名空间继续写。
 * - 写入分两阶段：先在内存副本上 `planOps` 做全部权限 / 上限 / 值预检，再由 `saveScope` 原子落盘一次。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  SDK_DATA_LIMITS,
  formatScope,
  parseScopeObject,
  type ScopeDescriptor,
} from 'humanlike-playbook-schema';
import { sameScope } from '../implementations/panel-args.ts';
import { writeJsonFile, readJsonFile } from '../io.ts';
import type { RecordIntegrity } from '../integrity.ts';
import { isRecord } from '../util.ts';

export const DATA_SPACE_VERSION = 1;
export const DATA_SPACE_DIR_NAME = 'data-space';

export interface DataRecord {
  readonly value: unknown;
  /** 最近一次写入该档案的模块 id。 */
  readonly writtenBy: string;
  readonly at: number;
}

export interface DataNamespace {
  readonly scope: ScopeDescriptor;
  readonly records: Map<string, DataRecord>;
}

export type DataOp =
  | { readonly op: 'set'; readonly key: string; readonly value: unknown }
  | { readonly op: 'delete'; readonly key: string };

export type DataPlanResult =
  | {
      readonly ok: true;
      readonly nextRecords: Map<string, DataRecord>;
      readonly written: number;
      readonly deleted: number;
    }
  | { readonly ok: false; readonly reason: string };

const badSpace = (reason: string): Error => new Error(`包 data 空间不可用：${reason}`);

export function dataScopeFileName(scope: ScopeDescriptor): string {
  const hash = createHash('sha256').update(formatScope(scope)).digest('hex').slice(0, 24);
  return `scope-${hash}`;
}

const cloneValue = (value: unknown): unknown =>
  value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);

export function isPlainJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null) return true;
  const kind = typeof value;
  if (kind === 'boolean' || kind === 'string') return true;
  if (kind === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isPlainJsonValue(item, depth + 1));
  if (kind !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') return false;
    if (!isPlainJsonValue((value as Record<string, unknown>)[key], depth + 1)) return false;
  }
  return true;
}

export function dataValueBytes(value: unknown): number {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

/**
 * 命名空间条目的计费字节：沙箱 `data.set` 预检与壳 `planOps` 用同一公式
 * JSON.stringify([key, value]) 的 UTF-8 字节数，保证两边在同一条目触发同一个上限。
 */
export function dataEntryBytes(key: string, value: unknown): number {
  return Buffer.byteLength(JSON.stringify([key, value]), 'utf8');
}

export function keyProblem(key: unknown, maxKeyLength: number = SDK_DATA_LIMITS.maxKeyLength): string | undefined {
  if (typeof key !== 'string' || key.length === 0 || key.length > maxKeyLength || key.includes('\u0000')) {
    return `data 键必须是 1–${maxKeyLength} 字符的非空字符串且不含 NUL`;
  }
  return undefined;
}

export interface DataSpaceLimits {
  readonly maxKeyLength: number;
  readonly maxValueBytes: number;
  readonly maxEntriesPerScope: number;
  readonly maxBytesPerScope: number;
  readonly maxOpsPerRun: number;
}

export interface DataPlanOptions {
  readonly moduleId: string;
  readonly now: number;
  readonly canWrite: boolean;
  readonly canDelete: boolean;
  /** 作用域/工作场景判定：返回 undefined 表示放行，否则返回拒绝原因。 */
  readonly decide: (action: 'write' | 'delete', at?: number) => string | undefined;
  readonly limits?: DataSpaceLimits;
}

export class PackDataSpaceStore {
  private readonly rootDir: string;
  private readonly packId: string;
  private readonly guard: () => string | undefined;
  private readonly integrity: RecordIntegrity | undefined;

  constructor(options: {
    readonly rootDir: string;
    readonly packId: string;
    readonly guard: () => string | undefined;
    readonly integrity?: RecordIntegrity;
  }) {
    this.rootDir = options.rootDir;
    this.packId = options.packId;
    this.guard = options.guard;
    this.integrity = options.integrity;
  }

  private fileOf(scope: ScopeDescriptor): string {
    if (scope.pack !== this.packId) throw badSpace(`作用域属于别的包：${scope.pack}（本包 ${this.packId}）`);
    return join(this.rootDir, this.packId, `${dataScopeFileName(scope)}.json`);
  }

  /** 严格读一个作用域命名空间：返回全新 Map 副本（调用方可先在内存里改，未 save 不落盘）。 */
  readScope(scope: ScopeDescriptor): DataNamespace {
    const file = this.fileOf(scope);
    const read = readJsonFile(file);
    if (!read.ok) {
      if (read.missing) return { scope, records: new Map() };
      throw badSpace(read.reason);
    }
    const raw = read.value;
    if (!isRecord(raw) || raw['version'] !== DATA_SPACE_VERSION || !Array.isArray(raw['records'])) {
      throw badSpace('data 命名空间文件不是合法的 v1 结构');
    }
    const parsed = parseScopeObject(raw['scope']);
    if (!parsed.ok || !sameScope(parsed.scope, scope) || parsed.scope.pack !== this.packId) {
      throw badSpace(`data 命名空间作用域与请求不符：${parsed.ok ? formatScope(parsed.scope) : parsed.reason}`);
    }
    if (this.integrity !== undefined) {
      const verdict = this.integrity.verify(raw as Record<string, unknown>);
      if (verdict !== 'ok') throw badSpace(`data 命名空间签名校验未通过（${verdict}）`);
    }
    const records = new Map<string, DataRecord>();
    for (const item of raw['records']) {
      if (!isRecord(item) || typeof item['key'] !== 'string' || keyProblem(item['key']) !== undefined) {
        throw badSpace('data 命名空间里有不合法的记录键');
      }
      if (!Object.hasOwn(item, 'value') || typeof item['writtenBy'] !== 'string' || typeof item['at'] !== 'number') {
        throw badSpace(`data 记录 ${String(item['key'])} 缺少必要字段`);
      }
      if (records.has(item['key'])) throw badSpace(`data 命名空间记录键重复：${item['key']}`);
      records.set(item['key'], { value: item['value'], writtenBy: item['writtenBy'], at: item['at'] });
    }
    return { scope: parsed.scope, records };
  }

  /** 纯内存规划：不碰磁盘；全部操作与最终/逐步上限通过才返回 nextRecords。 */
  planOps(base: DataNamespace, ops: readonly DataOp[], options: DataPlanOptions): DataPlanResult {
    const limits = options.limits ?? SDK_DATA_LIMITS;
    if (ops.length > limits.maxOpsPerRun) {
      return { ok: false, reason: `一次调用提交的 data 操作超过 ${limits.maxOpsPerRun} 条上限` };
    }
    const nextRecords = new Map<string, DataRecord>();
    for (const [key, record] of base.records) nextRecords.set(key, { ...record });
    // 计费字节只累计 dataEntryBytes（key + value 编码），与沙箱增量公式完全一致。
    let totalBytes = 0;
    for (const [key, record] of nextRecords) totalBytes += dataEntryBytes(key, record.value);

    let written = 0;
    let deleted = 0;
    for (const op of ops) {
      const kp = keyProblem(op.key, limits.maxKeyLength);
      if (kp !== undefined) return { ok: false, reason: kp };
      if (op.op === 'set') {
        if (!options.canWrite) {
          return { ok: false, reason: '未授权：data.set 需要 state.write 权限与 B 级有效授权' };
        }
        if (typeof op.value !== 'string' && !isPlainJsonValue(op.value)) {
          return { ok: false, reason: `data 档案 ${op.key} 的值必须是文本或纯 JSON（不能含函数、NaN 或超深嵌套）` };
        }
        const bytes = dataValueBytes(op.value);
        if (bytes > limits.maxValueBytes) {
          return { ok: false, reason: `data 档案 ${op.key} 超过单条字节上限（${bytes} > ${limits.maxValueBytes}）` };
        }
        const prev = nextRecords.get(op.key);
        if (prev === undefined && nextRecords.size + 1 > limits.maxEntriesPerScope) {
          return { ok: false, reason: `data 条数超过当前作用域上限 ${limits.maxEntriesPerScope}` };
        }
        const nextTotal = totalBytes - (prev === undefined ? 0 : dataEntryBytes(op.key, prev.value)) + dataEntryBytes(op.key, op.value);
        if (nextTotal > limits.maxBytesPerScope) {
          return { ok: false, reason: `data 当前作用域总字节超过上限（${nextTotal} > ${limits.maxBytesPerScope}）` };
        }
        const denied = options.decide('write', prev?.at);
        if (denied !== undefined) return { ok: false, reason: `写 data 被作用域判定拒绝：${denied}` };
        nextRecords.set(op.key, { value: cloneValue(op.value), writtenBy: options.moduleId, at: options.now });
        totalBytes = nextTotal;
        written += 1;
      } else if (op.op === 'delete') {
        if (!options.canDelete) {
          return { ok: false, reason: '未授权：data.delete 需要 data.delete 权限与 C 级每次确认' };
        }
        const prev = nextRecords.get(op.key);
        const denied = options.decide('delete', prev?.at);
        if (denied !== undefined) return { ok: false, reason: `删 data 被作用域判定拒绝：${denied}` };
        if (nextRecords.delete(op.key)) {
          deleted += 1;
          if (prev !== undefined) totalBytes -= dataEntryBytes(op.key, prev.value);
        }
      } else {
        return { ok: false, reason: '不支持的 data 操作（只允许 set / delete）' };
      }
    }

    const bodyBytes = totalBytes;
    if (bodyBytes > limits.maxBytesPerScope) {
      return { ok: false, reason: `data 当前作用域总字节超过上限（${bodyBytes} > ${limits.maxBytesPerScope}）` };
    }
    return { ok: true, nextRecords, written, deleted };
  }

  /** 原子落盘一个命名空间（先过写权守卫，再签名写临时文件并 rename）。 */
  saveScope(scope: ScopeDescriptor, records: ReadonlyMap<string, DataRecord>): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`写包 data 空间被拒：${blocked}`);
    const list = [...records.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, record]) => ({ key, value: record.value, writtenBy: record.writtenBy, at: record.at }));
    const body: Record<string, unknown> = { version: DATA_SPACE_VERSION, scope, records: list };
    const signed = this.integrity === undefined ? body : this.integrity.sign(body);
    writeJsonFile(this.fileOf(scope), signed);
  }
}
