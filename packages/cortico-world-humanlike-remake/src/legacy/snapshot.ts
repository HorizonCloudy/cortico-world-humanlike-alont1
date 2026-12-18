/**
 * 导入快照、写入进度与路径守卫（#15）。
 *
 * 快照存在 `<dataDir>/humanlike-remake/import/snapshot.json`：
 * - 设置文件的原状态（是否存在；面板/模块逐键的导入前值）；
 * - 每个旧档副本的原字节与写入后的字节；
 * - `written`：已经成功的结构化写入记录。
 *
 * 「导入是否完成」只看 `written` 是否覆盖全部计划项，不拿「当前磁盘内容等于目标」反推：
 * 只导入文件时设置文件可以不存在；中途停下但目标值原本就相同，也不会被误判成完成。
 * 回滚只撤销快照里的键，不整份覆盖设置文件，导入后的其它设置变化因此保留。
 */
import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readJsonFile } from '../io.ts';
import { isInsideRoot, realOrUndefined, realTargetInside } from '../loader.ts';
import { isRecord, nonEmptyString, stableJson } from '../util.ts';
import type { LegacyWrittenRecord } from './types.ts';

/* ── 快照形状 ──────────────────────────────────────────────────── */

/** 面板键的导入前值：present=false 表示原本没有这个键（不是值为 null）。 */
export interface SnapshotValue {
  readonly present: boolean;
  readonly value?: unknown;
}

export interface SnapshotPanelEntry {
  readonly key: string;
  readonly before: SnapshotValue;
  /** 导入写入的值：幂等判断用它核对「导入结果是否仍未被改动」。 */
  readonly after: unknown;
}

/** 模块开关的导入前/后值：before 为 null 表示原本没有显式值。 */
export interface SnapshotModuleEntry {
  readonly key: string;
  readonly before: boolean | null;
  readonly after: boolean;
}

export interface SnapshotFileEntry {
  /** dataDir 相对路径，统一用 /。 */
  readonly rel: string;
  /** 写入前的原字节（base64）；null = 文件原本不存在。 */
  readonly before: string | null;
  /** 本次写入的字节（base64）。 */
  readonly after: string;
}

export interface ImportSnapshot {
  readonly version: 2;
  readonly importId: string;
  readonly createdAt: string;
  readonly packId: string;
  readonly fingerprint: string;
  readonly settings: {
    readonly rel: string;
    /** 导入前设置文件是否存在；不存在时回滚可能删掉它。 */
    readonly existed: boolean;
  };
  readonly panel: readonly SnapshotPanelEntry[];
  readonly modules: readonly SnapshotModuleEntry[];
  readonly files: readonly SnapshotFileEntry[];
  /** 已经成功的写入；导入每完成一步就追加并落盘。 */
  readonly written: readonly LegacyWrittenRecord[];
}

export type SnapshotRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly snapshot: ImportSnapshot }
  | { readonly kind: 'corrupt'; readonly reason: string };

/* ── 解析（校验器来自 util，不在这里另写一套类型判断） ─────────── */

function parseSnapshotValue(value: unknown): SnapshotValue | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value['present'] !== 'boolean') return undefined;
  if (!value['present']) return { present: false };
  if (!Object.hasOwn(value, 'value')) return undefined;
  return { present: true, value: value['value'] };
}

function parseWrittenRecord(value: unknown): LegacyWrittenRecord | undefined {
  if (!isRecord(value)) return undefined;
  switch (value['kind']) {
    case 'settings-init':
      return { kind: 'settings-init' };
    case 'panel': {
      const keys = value['keys'];
      if (!Array.isArray(keys) || keys.length === 0) return undefined;
      const parsed = keys.map((key) => nonEmptyString(key));
      if (parsed.some((key) => key === undefined)) return undefined;
      return { kind: 'panel', keys: parsed as string[] };
    }
    case 'module': {
      const key = nonEmptyString(value['key']);
      return key === undefined ? undefined : { kind: 'module', key };
    }
    case 'file': {
      const rel = nonEmptyString(value['rel']);
      return rel === undefined ? undefined : { kind: 'file', rel };
    }
    default:
      return undefined;
  }
}

export function parseSnapshot(value: unknown): ImportSnapshot | undefined {
  if (!isRecord(value) || value['version'] !== 2) return undefined;
  const importId = nonEmptyString(value['importId']);
  const createdAt = nonEmptyString(value['createdAt']);
  const packId = nonEmptyString(value['packId']);
  const fingerprint = nonEmptyString(value['fingerprint']);
  if (importId === undefined || createdAt === undefined) return undefined;
  if (packId === undefined || fingerprint === undefined) return undefined;

  const settings = value['settings'];
  if (!isRecord(settings)) return undefined;
  const settingsRel = nonEmptyString(settings['rel']);
  if (settingsRel === undefined || typeof settings['existed'] !== 'boolean') return undefined;

  const panelRaw = value['panel'];
  if (!Array.isArray(panelRaw)) return undefined;
  const panel: SnapshotPanelEntry[] = [];
  const panelKeys = new Set<string>();
  for (const item of panelRaw) {
    if (!isRecord(item)) return undefined;
    const key = nonEmptyString(item['key']);
    const before = parseSnapshotValue(item['before']);
    if (key === undefined || before === undefined || panelKeys.has(key)) return undefined;
    if (!Object.hasOwn(item, 'after')) return undefined;
    panelKeys.add(key);
    panel.push({ key, before, after: item['after'] });
  }

  const modulesRaw = value['modules'];
  if (!Array.isArray(modulesRaw)) return undefined;
  const modules: SnapshotModuleEntry[] = [];
  const moduleKeys = new Set<string>();
  for (const item of modulesRaw) {
    if (!isRecord(item)) return undefined;
    const key = nonEmptyString(item['key']);
    const before = item['before'];
    const after = item['after'];
    if (key === undefined || moduleKeys.has(key)) return undefined;
    if (before !== null && typeof before !== 'boolean') return undefined;
    if (typeof after !== 'boolean') return undefined;
    moduleKeys.add(key);
    modules.push({ key, before, after });
  }

  const filesRaw = value['files'];
  if (!Array.isArray(filesRaw)) return undefined;
  const files: SnapshotFileEntry[] = [];
  const fileRels = new Set<string>();
  for (const item of filesRaw) {
    if (!isRecord(item)) return undefined;
    const rel = nonEmptyString(item['rel']);
    const before = item['before'];
    const after = item['after'];
    if (rel === undefined || fileRels.has(rel)) return undefined;
    if (before !== null && typeof before !== 'string') return undefined;
    if (typeof after !== 'string') return undefined;
    fileRels.add(rel);
    files.push({ rel, before, after });
  }

  const writtenRaw = value['written'];
  if (!Array.isArray(writtenRaw)) return undefined;
  const written: LegacyWrittenRecord[] = [];
  for (const item of writtenRaw) {
    const record = parseWrittenRecord(item);
    if (record === undefined) return undefined;
    written.push(record);
  }

  return {
    version: 2,
    importId,
    createdAt,
    packId,
    fingerprint,
    settings: { rel: settingsRel, existed: settings['existed'] },
    panel,
    modules,
    files,
    written,
  };
}

export function readSnapshotFile(path: string): SnapshotRead {
  const read = readJsonFile(path);
  if (!read.ok) {
    return read.missing ? { kind: 'none' } : { kind: 'corrupt', reason: read.reason };
  }
  const parsed = parseSnapshot(read.value);
  return parsed === undefined
    ? { kind: 'corrupt', reason: `快照文件形状不对（或不是 version 2）：${path}` }
    : { kind: 'ok', snapshot: parsed };
}

/* ── 写入进度 ──────────────────────────────────────────────────── */

export const sameWrittenRecord = (a: LegacyWrittenRecord, b: LegacyWrittenRecord): boolean =>
  stableJson(a) === stableJson(b);

/** 这份快照计划写入的全部记录（由快照内容推导，不另存一份）。 */
export function plannedRecords(snapshot: ImportSnapshot): LegacyWrittenRecord[] {
  const planned: LegacyWrittenRecord[] = [];
  if (!snapshot.settings.existed && (snapshot.panel.length > 0 || snapshot.modules.length > 0)) {
    planned.push({ kind: 'settings-init' });
  }
  if (snapshot.panel.length > 0) {
    planned.push({ kind: 'panel', keys: snapshot.panel.map((entry) => entry.key).sort() });
  }
  for (const entry of snapshot.modules) planned.push({ kind: 'module', key: entry.key });
  for (const file of snapshot.files) planned.push({ kind: 'file', rel: file.rel });
  return planned;
}

/** 是否已完成：只看快照记录的写入进度，不看当前磁盘内容。 */
export function isSnapshotComplete(snapshot: ImportSnapshot): boolean {
  const planned = plannedRecords(snapshot);
  return planned.every((want) => snapshot.written.some((have) => sameWrittenRecord(have, want)));
}

/* ── 路径守卫 ──────────────────────────────────────────────────── */

/**
 * 目标必须真实落在 dataDir 内，且路径上（dataDir 以下）不能有符号链接/联接点。
 * 用于所有导入写入、快照 rel 解析与回滚写入：被放一个链接就拒绝，不跟着写到旧命名空间。
 */
export function assertInsideDataDir(dataDir: string, target: string, what: string): void {
  const lexicalRoot = resolve(dataDir);
  const targetAbs = resolve(target);
  if (!isInsideRoot(lexicalRoot, targetAbs)) {
    throw new Error(`${what}越出数据目录：${targetAbs}`);
  }
  const rootReal = realOrUndefined(lexicalRoot) ?? lexicalRoot;
  const planned = realTargetInside(rootReal, targetAbs);
  if (!planned.ok) {
    throw new Error(`${what}的真实路径越出数据目录（${planned.existing}）：${targetAbs}`);
  }
  let probe = targetAbs;
  while (probe !== lexicalRoot && isInsideRoot(lexicalRoot, probe)) {
    try {
      if (lstatSync(probe).isSymbolicLink()) {
        throw new Error(`${what}路径含符号链接/联接点，拒绝写入：${probe}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
}

/** 快照里的 dataDir 相对路径（/ 分隔）→ 绝对路径；越界、绝对路径与链接一律拒绝。 */
export function resolveSnapshotRel(dataDir: string, rel: string): string {
  if (
    rel === '' ||
    rel.includes('\0') ||
    rel.startsWith('/') ||
    rel.startsWith('\\') ||
    /^[A-Za-z]:/.test(rel)
  ) {
    throw new Error(`快照路径不是数据目录内的相对路径：${JSON.stringify(rel)}`);
  }
  const target = resolve(dataDir, ...rel.split('/'));
  assertInsideDataDir(dataDir, target, '快照路径');
  return target;
}
