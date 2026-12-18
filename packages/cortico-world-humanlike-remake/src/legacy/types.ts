/**
 * 旧配置与旧档导入的对外形状（#15）。
 *
 * 只放类型：读取在 source.ts，映射在 mapping.ts，快照与路径守卫在 snapshot.ts，
 * 编排在 legacy-importer.ts。面板与测试都从 index.ts 取这些类型，不从内部模块取。
 */
import type { PresetName } from '../presets.ts';
import type { RpBoostMode } from '../panel-settings.ts';

/* ── 来源与预览 ─────────────────────────────────────────────────── */

/** 旧配置或旧档的来源路径；预览原样报给操作者。 */
export interface LegacyImportSource {
  readonly botDir: string;
  readonly dataDir: string;
  readonly configPath: string;
  readonly legacyDataDir: string;
  readonly configPresent: boolean;
  readonly legacyDataDirPresent: boolean;
  /** 旧配置里有没有 worlds.humanlike 段（有 config.json 不等于有这一段）。 */
  readonly configSectionPresent: boolean;
  /** 本导入不读的旧位置（humanlike-lite / humanlike-legacy），连同是否存在。 */
  readonly unreadLocations: readonly LegacyUnreadLocation[];
}

/** 一个不读的旧位置；预览据此说明「为什么这里的数据不会进来」。 */
export interface LegacyUnreadLocation {
  readonly path: string;
  readonly present: boolean;
  readonly reason: string;
}

/** 一条配置的处置：导入（带目标与映射值）或跳过（带原因）。 */
export interface LegacyConfigItem {
  readonly key: string;
  readonly value: unknown;
  readonly action: 'import' | 'skip';
  readonly target?: string;
  readonly mapped?: unknown;
  readonly reason?: string;
  readonly conflict?: { readonly current: unknown; readonly incoming: unknown };
}

/** 将要导入的一个旧档文件。 */
export interface LegacyDataFile {
  readonly name: string;
  /** 文件来源目录：humanlike/ 或数据目录根（旧合并版的白名单位置）。 */
  readonly origin: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly summary: string;
}

/** 不会导入的一个旧档文件。 */
export interface LegacySkippedFile {
  readonly name: string;
  readonly origin: string;
  readonly bytes: number;
  readonly reason: string;
}

/** 新命名空间里已有同名副本、导入时会覆盖的一个文件。 */
export interface LegacyOverwrite {
  readonly name: string;
  readonly bytes: number;
  /** 现有副本与将写入的内容是否逐字节相同。 */
  readonly sameContent: boolean;
}

/** 导入后与导入前的模块选择。 */
export interface LegacyModuleSelection {
  readonly presetBefore: PresetName;
  readonly presetAfter: PresetName;
  /** 导入后预设的矩阵；custom 或非默认包为 null（完全按独立开关）。 */
  readonly matrix: readonly string[] | null;
  /** 设置文件里已有的显式开关（模块 id → 值）。 */
  readonly explicitBefore: Readonly<Record<string, boolean>>;
  /** 本次导入的显式开关，键是面板键（如 voice.enabled），含显式 false。 */
  readonly explicit: Readonly<Record<string, boolean>>;
  readonly effectiveBefore: Readonly<Record<string, boolean>>;
  readonly effectiveAfter: Readonly<Record<string, boolean>>;
}

/** 新设置里已有值、与旧档将要写入的值不同的一项。 */
export interface LegacyConflict {
  readonly target: string;
  readonly current: unknown;
  readonly incoming: unknown;
}

/** 上一次导入记录（还没回滚时）。 */
export interface LegacyPreviousImport {
  readonly importId: string;
  readonly createdAt: string;
  /** 快照记录的写入进度是否已覆盖全部计划项（不按当前磁盘内容推断）。 */
  readonly complete: boolean;
}

export interface LegacyImportPreview {
  readonly ok: true;
  readonly source: LegacyImportSource;
  readonly fingerprint: string;
  readonly configItems: readonly LegacyConfigItem[];
  readonly files: readonly LegacyDataFile[];
  readonly skippedFiles: readonly LegacySkippedFile[];
  /** 导入目录里已有、将被覆盖的副本（含内容相同的）。 */
  readonly overwrites: readonly LegacyOverwrite[];
  readonly conflicts: readonly LegacyConflict[];
  readonly modules: LegacyModuleSelection;
  readonly preset: PresetName;
  readonly rpBoost: RpBoostMode | null;
  readonly customPrompt: string | null;
  readonly notes: readonly string[];
  readonly previousImport?: LegacyPreviousImport;
  readonly summary: string;
  readonly token: string;
  readonly expiresAt: string;
}

export interface LegacyImportError {
  readonly ok: false;
  readonly error: string;
}

/** 预览结果：成功（带令牌）或明确的错误。 */
export type LegacyPreviewResult = LegacyImportPreview | LegacyImportError;

/* ── 导入结果 ──────────────────────────────────────────────────── */

/**
 * 一次已完成的写入，结构化记录而不是 `panel:a,b` 这样的前缀字符串。
 * 快照把它当作写入进度：只有全部计划项都记上，才算导入完成。
 */
export type LegacyWrittenRecord =
  | { readonly kind: 'settings-init' }
  | { readonly kind: 'panel'; readonly keys: readonly string[] }
  | { readonly kind: 'module'; readonly key: string }
  | { readonly kind: 'file'; readonly rel: string };

export interface LegacyImportDone {
  readonly ok: true;
  readonly importId: string;
  readonly alreadyImported: boolean;
  readonly written: readonly LegacyWrittenRecord[];
  readonly snapshotPath: string;
  readonly text: string;
}

/** 已开始写入后停下来：不回滚，现场与快照都保留，可回滚。判别式只有 ok=false。 */
export interface LegacyImportStopped {
  readonly ok: false;
  readonly importId: string;
  readonly reason: string;
  readonly written: readonly LegacyWrittenRecord[];
  readonly snapshotPath: string;
  readonly rollbackAvailable: true;
  readonly text: string;
}

export type LegacyImportResult = LegacyImportDone | LegacyImportStopped;

/* ── 回滚结果 ──────────────────────────────────────────────────── */

/** 回滚恢复的一项。 */
export type LegacyRestoredRecord =
  | { readonly kind: 'panel'; readonly key: string }
  | { readonly kind: 'module'; readonly key: string }
  | { readonly kind: 'file'; readonly rel: string }
  | { readonly kind: 'settings-file'; readonly action: 'removed' };

export interface LegacyRollbackDone {
  readonly ok: true;
  readonly importId: string;
  readonly restored: readonly LegacyRestoredRecord[];
  readonly text: string;
}

/** 回滚中途失去写权或写盘失败：快照保留，可重试。判别式同样只有 ok=false。 */
export interface LegacyRollbackStopped {
  readonly ok: false;
  readonly importId: string;
  readonly reason: string;
  readonly restored: readonly LegacyRestoredRecord[];
  readonly snapshotPath: string;
  readonly text: string;
}

export type LegacyRollbackResult = LegacyRollbackDone | LegacyRollbackStopped;
