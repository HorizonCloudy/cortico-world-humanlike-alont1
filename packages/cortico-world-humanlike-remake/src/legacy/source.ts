/**
 * 旧来源的只读读取（#15）。
 *
 * 读三处，全部只读：
 * - `<botDir>/config.json` 的 `worlds.humanlike` 段；
 * - `<dataDir>/humanlike/` 下的旧状态文件；
 * - `<dataDir>/` 根上的旧合并版文件，只认旧 migrate.ts 的白名单，且 humanlike/ 已有同名文件时以 humanlike/ 为准
 *   （旧 migrate 只在新目录缺文件时复制，这里沿用同一优先级）。
 *
 * 更早的 `humanlike-lite/`、`humanlike-legacy/` 不读：只在预览的来源清单里列出是否存在，
 * 由操作者决定要不要先手工挪进 humanlike/。旧 migrate.ts 在仓根，不归本包改，白名单在这里同步一份。
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { byCodePoints, isRecord, messageOf, sha256, stableJson } from '../util.ts';
import { LEGACY_WORLD_ID } from '../writer.ts';
import type { LegacyUnreadLocation } from './types.ts';

/**
 * 旧合并版散落在数据目录根的模块文件名。
 * 与仓根 `src/migrate.ts` 的 `MODULE_FILES` 逐字同步；那边不由本包维护，改动时两边一起改。
 */
export const LEGACY_ROOT_FILES = [
  'affinity.json',
  'learn.json',
  'life.json',
  'together.json',
  'mind.json',
  'real.json',
  'pulse.json',
  'custom.json',
] as const;

/** 更早的旧位置：本导入不读，只在预览里列出。 */
export const LEGACY_UNREAD_DIRS = ['humanlike-lite', 'humanlike-legacy'] as const;

const UNREAD_REASON = '本导入不读：更早的旧位置；需要时先手工移到 humanlike/';

export interface SourceEntry {
  readonly name: string;
  readonly origin: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

/** 旧目录里不是普通文件的项（目录、链接等）：不跟、不读。 */
export interface NonFileEntry {
  readonly name: string;
  readonly origin: string;
  readonly reason: string;
}

export interface LegacySource {
  readonly section: Record<string, unknown>;
  readonly sectionPresent: boolean;
  readonly botDir: string;
  readonly dataDir: string;
  readonly configPath: string;
  readonly legacyDataDir: string;
  readonly configPresent: boolean;
  readonly legacyDataDirPresent: boolean;
  readonly entries: readonly SourceEntry[];
  readonly nonFileEntries: readonly NonFileEntry[];
  readonly unreadLocations: readonly LegacyUnreadLocation[];
  readonly fingerprint: string;
}

export interface LegacySourceInput {
  readonly botDir: string;
  readonly dataDir: string;
  readonly packId: string;
}

export type LegacySourceRead =
  | { readonly ok: true; readonly source: LegacySource }
  | { readonly ok: false; readonly error: string };

function readConfig(input: {
  readonly configPath: string;
}):
  | {
      readonly ok: true;
      readonly configPresent: boolean;
      readonly sectionPresent: boolean;
      readonly section: Record<string, unknown>;
    }
  | { readonly ok: false; readonly error: string } {
  const { configPath } = input;
  if (!existsSync(configPath)) {
    return { ok: true, configPresent: false, sectionPresent: false, section: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
  } catch (error) {
    return { ok: false, error: `旧配置读不了或不是合法 JSON（${configPath}）：${messageOf(error)}` };
  }
  if (!isRecord(parsed)) return { ok: false, error: `旧配置顶层不是对象：${configPath}` };
  const worlds = parsed['worlds'];
  if (worlds !== undefined && !isRecord(worlds)) {
    return { ok: false, error: `旧配置的 worlds 不是对象：${configPath}` };
  }
  const legacy = isRecord(worlds) ? worlds[LEGACY_WORLD_ID] : undefined;
  if (legacy === undefined) {
    return { ok: true, configPresent: true, sectionPresent: false, section: {} };
  }
  if (!isRecord(legacy)) {
    return { ok: false, error: `旧配置的 worlds.${LEGACY_WORLD_ID} 不是对象：${configPath}` };
  }
  return { ok: true, configPresent: true, sectionPresent: true, section: legacy };
}

function readBytes(path: string): Buffer | { readonly error: string } {
  try {
    return readFileSync(path);
  } catch (error) {
    return { error: `读不到旧档文件 ${path}：${messageOf(error)}` };
  }
}

/** 读旧来源；任何读失败都返回 ok:false，不抛给面板。 */
export function readLegacySource(input: LegacySourceInput): LegacySourceRead {
  const configPath = join(input.botDir, 'config.json');
  const legacyDataDir = join(input.dataDir, LEGACY_WORLD_ID);

  const config = readConfig({ configPath });
  if (!config.ok) return config;

  let legacyDataDirPresent = false;
  const entries: SourceEntry[] = [];
  const nonFileEntries: NonFileEntry[] = [];
  if (existsSync(legacyDataDir)) {
    try {
      if (!lstatSync(legacyDataDir).isDirectory()) {
        return { ok: false, error: `旧档路径不是目录：${legacyDataDir}` };
      }
    } catch (error) {
      return { ok: false, error: `旧档目录不可读（${legacyDataDir}）：${messageOf(error)}` };
    }
    legacyDataDirPresent = true;
    let items;
    try {
      items = readdirSync(legacyDataDir, { withFileTypes: true });
    } catch (error) {
      return { ok: false, error: `读不到旧档目录（${legacyDataDir}）：${messageOf(error)}` };
    }
    for (const item of [...items].sort((a, b) => byCodePoints(a.name, b.name))) {
      // 只认普通文件：目录、符号链接之类一律不跟，免得把别处的文件读进来。
      if (!item.isFile()) {
        nonFileEntries.push({
          name: item.name,
          origin: legacyDataDir,
          reason: '不是普通文件（目录或链接）：不导入',
        });
        continue;
      }
      const path = join(legacyDataDir, item.name);
      const bytes = readBytes(path);
      if (!Buffer.isBuffer(bytes)) return { ok: false, error: bytes.error };
      entries.push({ name: item.name, origin: legacyDataDir, bytes, sha256: sha256(bytes) });
    }
  }

  // 数据目录根：只认旧 migrate 的白名单；humanlike/ 已有同名文件时不读根上的旧副本。
  const seen = new Set(entries.map((entry) => entry.name));
  for (const name of LEGACY_ROOT_FILES) {
    if (seen.has(name)) continue;
    const path = join(input.dataDir, name);
    if (!existsSync(path)) continue;
    let isFile = false;
    try {
      isFile = lstatSync(path).isFile();
    } catch (error) {
      return { ok: false, error: `读不到数据目录根上的旧档 ${path}：${messageOf(error)}` };
    }
    if (!isFile) {
      nonFileEntries.push({
        name,
        origin: input.dataDir,
        reason: '数据目录根上的同名项不是普通文件：不导入',
      });
      continue;
    }
    const bytes = readBytes(path);
    if (!Buffer.isBuffer(bytes)) return { ok: false, error: bytes.error };
    entries.push({ name, origin: input.dataDir, bytes, sha256: sha256(bytes) });
    seen.add(name);
  }

  const unreadLocations: LegacyUnreadLocation[] = LEGACY_UNREAD_DIRS.map((name) => {
    const path = join(input.dataDir, name);
    return { path, present: existsSync(path), reason: UNREAD_REASON };
  });

  if (!config.configPresent && entries.length === 0 && nonFileEntries.length === 0) {
    return {
      ok: false,
      error:
        `没有可导入的旧配置或旧档：既没有 ${configPath}，也没有 ${legacyDataDir}/ ` +
        '或数据目录根上的旧白名单文件',
    };
  }

  const fingerprint = sha256(
    stableJson({
      packId: input.packId,
      sectionPresent: config.sectionPresent,
      section: config.section,
      files: entries.map((entry) => [entry.name, entry.sha256, entry.origin]),
      nonFileEntries: nonFileEntries.map((entry) => [entry.name, entry.origin]),
    }),
  );

  return {
    ok: true,
    source: {
      section: config.section,
      sectionPresent: config.sectionPresent,
      botDir: input.botDir,
      dataDir: input.dataDir,
      configPath,
      legacyDataDir,
      configPresent: config.configPresent,
      legacyDataDirPresent,
      entries,
      nonFileEntries,
      unreadLocations,
      fingerprint,
    },
  };
}
