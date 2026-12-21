/**
 * 旧配置与旧档的一次性导入（#15）：只做编排。
 *
 * 只读旧世界，一个字节都不写回旧命名空间：
 * - 旧配置：<botDir>/config.json 的 worlds.humanlike 段（只读）；
 * - 旧数据：<dataDir>/humanlike/ 与数据目录根上的旧白名单文件（只读）。
 *
 * 所有写入只落在新命名空间：
 * - 设置：<dataDir>/humanlike-remake/settings.json 的 panel 段与 modules 段；
 * - 旧档副本：<dataDir>/humanlike-remake/import/humanlike/<原文件名>；
 * - 回滚快照：<dataDir>/humanlike-remake/import/snapshot.json。
 *
 * 三步固定流程：
 * 1. preview：只读。读取与映射在 legacy/source.ts、legacy/mapping.ts；
 * 2. import(token)：令牌一次性，绑定来源指纹、包 id 与新侧设置快照。先写快照，再逐项写；
 *    每个写点前复读写权。写入进度记进快照（written），完成与否不靠当前磁盘内容反推。
 * 3. rollback：按快照逐键撤销本次导入的设置，并恢复旧档副本的原字节；
 *    导入后对其它键的改动不受影响。每个写点前复读写权，失去写权时停止并保留现场。
 *
 * 中途失去写权或写盘失败：停止，不回滚，保留现场（已写入的部分 + 快照），
 * 返回带原因与已写清单的结果；写权恢复后可回滚，不会自动重试。
 *
 * 幂等：同一来源且导入结果未被改动时直接返回「已导入过」；来源变了、
 * 导入结果被改过或预览后设置变了则明确拒绝，先回滚再导入。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Clock } from './clock.ts';
import { SYSTEM_CLOCK } from './clock.ts';
import { DATA_NAMESPACE } from './identity.ts';
import { readBytesOrNull, writeJsonFile } from './io.ts';
import type { AuthorizationLedger } from './ledger.ts';
import { MODULE_IDS } from './presets.ts';
import { messageOf, sha256, stableJson } from './util.ts';
import { buildLegacyPlan, type LegacyPlan } from './legacy/mapping.ts';
import { readLegacySource } from './legacy/source.ts';
import {
  assertInsideDataDir,
  isSnapshotComplete,
  readSnapshotFile,
  resolveSnapshotRel,
  sameWrittenRecord,
  type ImportSnapshot,
} from './legacy/snapshot.ts';
import type {
  LegacyImportResult,
  LegacyPreviewResult,
  LegacyRestoredRecord,
  LegacyRollbackResult,
  LegacyWrittenRecord,
} from './legacy/types.ts';

export type {
  LegacyConfigItem,
  LegacyConflict,
  LegacyDataFile,
  LegacyImportDone,
  LegacyImportError,
  LegacyImportPreview,
  LegacyImportResult,
  LegacyImportSource,
  LegacyImportStopped,
  LegacyModuleSelection,
  LegacyOverwrite,
  LegacyPreviousImport,
  LegacyPreviewResult,
  LegacyRestoredRecord,
  LegacyRollbackDone,
  LegacyRollbackResult,
  LegacyRollbackStopped,
  LegacySkippedFile,
  LegacyUnreadLocation,
  LegacyWrittenRecord,
} from './legacy/types.ts';

/* ── 常量 ───────────────────────────────────────────────────────── */

/** 预览令牌的寿命：确认前可改主意，过期必须重新预览。 */
const PREVIEW_TTL_MS = 5 * 60 * 1000;

/** 新命名空间里放导入件与快照的子目录。 */
const IMPORT_DIR = 'import';
const IMPORTED_SUBDIR = 'humanlike';
const SNAPSHOT_NAME = 'snapshot.json';
const SETTINGS_NAME = 'settings.json';

/* ── 选项与令牌 ─────────────────────────────────────────────────── */

export interface LegacyImporterOptions {
  readonly botDir: string;
  readonly dataDir: string;
  /** 面板设置写入的包 id；随挂载包变化，用函数取。 */
  readonly packId: () => string;
  readonly ledger: AuthorizationLedger;
  /**
   * 写权守卫：返回原因即拒写（生产传壳的 writerBlocked('panel')）。
   * 参数是写点阶段名，测试据此按阶段断言，不数第几次调用。
   */
  readonly guard: (what?: string) => string | undefined;
  /** @internal 测试缝：时间来源。 */
  readonly clock?: Clock;
  /** 生产依赖：当前包的模块表（world 挂载包时传入）；缺省用默认包那十个。 */
  readonly moduleIds?: () => readonly string[];
  /** 生产依赖：当前包的面板默认值，用来算有效选择；缺省为空。 */
  readonly moduleDefaults?: () => ReadonlyMap<string, unknown>;
  /** 生产依赖：不占预设名额的零工具模块（与壳的有效选择同一判据）；缺省没有例外。 */
  readonly exemptModuleIds?: () => readonly string[];
  /** 回滚删掉设置文件后通知入口：这一笔不经台账，基线要单独记。 */
  readonly onSettingsRemoved?: () => void;
}

interface PreviewToken {
  readonly fingerprint: string;
  readonly packId: string;
  /** 预览时新侧 panel/modules 的快照摘要：预览后改过设置就拒绝。 */
  readonly settingsFingerprint: string;
  readonly expiresAt: number;
}

/* ── 服务 ───────────────────────────────────────────────────────── */

export class LegacyImporter {
  private readonly opts: LegacyImporterOptions;
  private readonly clock: Clock;
  /** 一次性预览令牌：preview 放，import 取走；只在本进程内存里。 */
  private readonly tokens = new Map<string, PreviewToken>();

  constructor(options: LegacyImporterOptions) {
    this.opts = options;
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  /* ── 路径 ─────────────────────────────────────────────────────── */

  private get settingsPath(): string {
    return join(this.opts.dataDir, DATA_NAMESPACE, SETTINGS_NAME);
  }

  private get importRoot(): string {
    return join(this.opts.dataDir, DATA_NAMESPACE, IMPORT_DIR);
  }

  private get importedRoot(): string {
    return join(this.importRoot, IMPORTED_SUBDIR);
  }

  private get snapshotPath(): string {
    return join(this.importRoot, SNAPSHOT_NAME);
  }

  private packId(): string {
    return this.opts.packId();
  }

  /** dataDir 相对路径（/ 分隔）：快照不存绝对路径，数据目录搬家也能回滚。 */
  private relOf(path: string): string {
    return relative(this.opts.dataDir, path).split(sep).join('/');
  }

  /** 写点前的统一断言：写权不在本世界就抛错，由 import/rollback 转成「停止并保留现场」。 */
  private assertWritable(what: string): void {
    const blocked = this.opts.guard(what);
    if (blocked !== undefined) throw new Error(`${what}被拒：写权不在本世界：${blocked}`);
  }

  /** 目标必须真实落在数据目录内且路径上没有链接；被放链接时拒绝，不跟过去写。 */
  private assertSafeTarget(target: string, what: string): void {
    assertInsideDataDir(this.opts.dataDir, target, what);
  }

  private settingsFingerprint(): string {
    const packId = this.packId();
    this.opts.ledger.refresh(this.clock.wallNow());
    return sha256(
      stableJson({
        panel: this.opts.ledger.panelValues(packId),
        modules: this.opts.ledger.moduleSettings(packId),
      }),
    );
  }

  /* ── 生成计划 ─────────────────────────────────────────────────── */

  private buildPlan(): { ok: true; plan: LegacyPlan } | { ok: false; error: string } {
    const read = readLegacySource({
      botDir: this.opts.botDir,
      dataDir: this.opts.dataDir,
      packId: this.packId(),
    });
    if (!read.ok) return read;
    return buildLegacyPlan({
      source: read.source,
      packId: this.packId(),
      ledger: this.opts.ledger,
      moduleIds: this.opts.moduleIds?.() ?? MODULE_IDS,
      moduleDefaults: this.opts.moduleDefaults?.() ?? new Map<string, unknown>(),
      exemptModuleIds: this.opts.exemptModuleIds?.() ?? [],
      readImported: (name) => {
        const target = join(this.importedRoot, name);
        this.assertSafeTarget(target, '导入目录里的旧档副本');
        return readBytesOrNull(target);
      },
      now: this.clock.wallNow(),
    });
  }

  /* ── 预览 ─────────────────────────────────────────────────────── */

  /** 只读预览：不改任何文件；返回一次性令牌给 import。 */
  preview(): LegacyPreviewResult {
    try {
      const built = this.buildPlan();
      if (!built.ok) return built;
      const plan = built.plan;
      this.pruneTokens();
      const token = randomBytes(24).toString('hex');
      const expiresAt = this.clock.wallNow().getTime() + PREVIEW_TTL_MS;
      this.tokens.set(token, {
        fingerprint: plan.fingerprint,
        packId: this.packId(),
        settingsFingerprint: this.settingsFingerprint(),
        expiresAt,
      });
      const previous = readSnapshotFile(this.snapshotPath);
      const previousImport =
        previous.kind === 'ok'
          ? {
              importId: previous.snapshot.importId,
              createdAt: previous.snapshot.createdAt,
              complete: isSnapshotComplete(previous.snapshot),
            }
          : undefined;
      return {
        ok: true,
        source: plan.source,
        fingerprint: plan.fingerprint,
        configItems: plan.configItems,
        files: plan.files.map(({ content: _content, ...file }) => file),
        skippedFiles: plan.skippedFiles,
        overwrites: plan.overwrites,
        conflicts: plan.conflicts,
        modules: plan.modules,
        preset: plan.preset,
        rpBoost: plan.rpBoost,
        customPrompt: plan.customPrompt,
        notes: plan.notes,
        ...(previousImport === undefined ? {} : { previousImport }),
        summary: plan.summary,
        token,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    } catch (error) {
      return { ok: false, error: `预览失败：${messageOf(error)}` };
    }
  }

  private pruneTokens(): void {
    const now = this.clock.wallNow().getTime();
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt <= now) this.tokens.delete(token);
    }
  }

  /* ── 导入 ─────────────────────────────────────────────────────── */

  /**
   * 确认导入：令牌一次性、绑定来源指纹、包 id 与预览时的设置快照。
   * 正常返回 done；开始写入后出问题返回 stopped（不回滚、保留现场）。
   * 写任何文件前就能判定的拒绝一律抛错，此时保证没有文件被改动。
   */
  import(token: string): LegacyImportResult {
    const entry = this.tokens.get(token);
    this.tokens.delete(token);
    if (entry === undefined) throw new Error('确认令牌无效或已使用：请先预览，再带同一个令牌导入');
    if (entry.expiresAt <= this.clock.wallNow().getTime()) throw new Error('预览已过期：请重新预览');
    if (entry.packId !== this.packId()) {
      throw new Error(`预览时的包是 ${entry.packId}，当前挂载的是 ${this.packId()}：请重新预览`);
    }

    const built = this.buildPlan();
    if (!built.ok) throw new Error(built.error);
    const plan = built.plan;
    if (plan.fingerprint !== entry.fingerprint) {
      throw new Error('旧配置或旧档在预览后已变化：请重新预览，确认后再导入');
    }
    if (this.settingsFingerprint() !== entry.settingsFingerprint) {
      throw new Error('预览后新设置（面板或模块开关）已变化：请重新预览，确认后再导入');
    }

    const existing = readSnapshotFile(this.snapshotPath);
    if (existing.kind === 'corrupt') throw new Error(`导入快照不可读：${existing.reason}`);
    if (existing.kind === 'ok') {
      if (
        existing.snapshot.fingerprint === plan.fingerprint &&
        existing.snapshot.packId === this.packId() &&
        isSnapshotComplete(existing.snapshot)
      ) {
        if (this.matchesImportedState(existing.snapshot)) {
          return {
            ok: true,
            importId: existing.snapshot.importId,
            alreadyImported: true,
            written: [],
            snapshotPath: this.snapshotPath,
            text: `这份旧档已经导入过（记录 ${existing.snapshot.importId}），没有做任何改动。要重来请先回滚。`,
          };
        }
        throw new Error(
          `已有一次导入记录（${existing.snapshot.importId}），但导入后的设置或旧档副本已被改动：先回滚再重新导入`,
        );
      }
      throw new Error(
        `已有一次未回滚的导入记录（${existing.snapshot.importId}，${isSnapshotComplete(existing.snapshot) ? '已完成但来源或设置已变' : '未完成'}）：先回滚再重新导入`,
      );
    }

    // 先把所有写点核一遍（写权 + 路径），这里被拒时一个文件都没动。
    this.assertWritable('写导入快照');
    this.assertSafeTarget(this.snapshotPath, '导入快照');
    this.assertSafeTarget(this.settingsPath, '设置文件');
    for (const file of plan.files) {
      this.assertSafeTarget(join(this.importedRoot, file.name), '旧档副本');
    }

    const now = this.clock.wallNow();
    const importId = randomBytes(8).toString('hex');
    this.opts.ledger.refresh(now);
    const panelBefore = this.opts.ledger.panelValues(this.packId());
    const settingsExisted = readBytesOrNull(this.settingsPath) !== null;
    const targets = plan.files.map((file) => {
      const target = join(this.importedRoot, file.name);
      return {
        rel: this.relOf(target),
        before: readBytesOrNull(target),
        after: file.content,
      };
    });
    let snapshot: ImportSnapshot = {
      version: 2,
      importId,
      createdAt: now.toISOString(),
      packId: this.packId(),
      fingerprint: plan.fingerprint,
      settings: { rel: this.relOf(this.settingsPath), existed: settingsExisted },
      panel: Object.entries(plan.panel).map(([key, after]) => ({
        key,
        before: Object.hasOwn(panelBefore, key)
          ? { present: true, value: panelBefore[key] }
          : { present: false },
        after,
      })),
      modules: Object.entries(plan.moduleSwitches).map(([key, after]) => ({
        key,
        before: this.opts.ledger.moduleSetting(this.packId(), key) ?? null,
        after,
      })),
      files: targets.map((target) => ({
        rel: target.rel,
        before: target.before === null ? null : target.before.toString('base64'),
        after: target.after.toString('base64'),
      })),
      written: [],
    };
    this.writeSnapshot(snapshot);

    const written: LegacyWrittenRecord[] = [];
    /** 先记进度、再落盘：快照更新失败时，已写的那一步仍出现在返回的清单里。 */
    const mark = (record: LegacyWrittenRecord): void => {
      written.push(record);
      snapshot = { ...snapshot, written: [...written] };
      this.writeSnapshot(snapshot);
    };

    try {
      // 台账的写方法要求设置文件已存在；首次导入时由台账自己落最小骨架。
      // 这一步也在快照之后：回滚时按「原本不存在」处理。
      if (Object.keys(plan.panel).length > 0 || Object.keys(plan.moduleSwitches).length > 0) {
        this.assertWritable('初始化设置文件');
        if (this.opts.ledger.ensureSettingsFile(now)) mark({ kind: 'settings-init' });
      }
      if (Object.keys(plan.panel).length > 0) {
        this.assertWritable('写面板设置');
        this.opts.ledger.setPanelValues(this.packId(), plan.panel, now);
        mark({ kind: 'panel', keys: Object.keys(plan.panel).sort() });
      }
      for (const [key, enabled] of Object.entries(plan.moduleSwitches)) {
        this.assertWritable('写模块开关');
        this.opts.ledger.setModule(this.packId(), key, enabled, now);
        mark({ kind: 'module', key });
      }
      for (const file of plan.files) {
        this.assertWritable('写旧档副本');
        const target = join(this.importedRoot, file.name);
        this.assertSafeTarget(target, '旧档副本');
        mkdirSync(dirname(target), { recursive: true });
        // 建目录后再核一次：目录可能刚被换成链接。
        this.assertSafeTarget(target, '旧档副本');
        writeFileSync(target, file.content);
        mark({ kind: 'file', rel: this.relOf(target) });
      }
    } catch (error) {
      const reason = messageOf(error);
      return {
        ok: false,
        importId,
        reason,
        written,
        snapshotPath: this.snapshotPath,
        rollbackAvailable: true,
        text:
          `导入中途停止：${reason}。已写入 ${written.length} 项，现场与快照都保留（${this.snapshotPath}）：` +
          '不自动回滚、不重试；写权恢复后可在面板回滚，再重新导入。',
      };
    }

    return {
      ok: true,
      importId,
      alreadyImported: false,
      written,
      snapshotPath: this.snapshotPath,
      text:
        `已导入：面板 ${Object.keys(plan.panel).length} 项、模块开关 ${Object.keys(plan.moduleSwitches).length} 个、` +
        `旧档文件 ${plan.files.length} 个。快照：${this.snapshotPath}；可在面板回滚。旧世界的配置与数据没有改动。`,
    };
  }

  private writeSnapshot(snapshot: ImportSnapshot): void {
    this.assertSafeTarget(this.snapshotPath, '导入快照');
    this.assertWritable('写导入快照');
    writeJsonFile(this.snapshotPath, snapshot);
  }

  /**
   * 当前设置与旧档副本是否仍是导入后的样子。
   * 只用于「已导入过」的幂等判断，不用于判断导入是否完成（那个看快照的 written）。
   */
  private matchesImportedState(snapshot: ImportSnapshot): boolean {
    this.opts.ledger.refresh(this.clock.wallNow());
    const panel = this.opts.ledger.panelValues(snapshot.packId);
    for (const entry of snapshot.panel) {
      if (!Object.hasOwn(panel, entry.key)) return false;
      if (stableJson(panel[entry.key]) !== stableJson(entry.after)) return false;
    }
    for (const entry of snapshot.modules) {
      if (this.opts.ledger.moduleSetting(snapshot.packId, entry.key) !== entry.after) return false;
    }
    for (const file of snapshot.files) {
      let target: string;
      try {
        target = resolveSnapshotRel(this.opts.dataDir, file.rel);
      } catch {
        return false;
      }
      const bytes = readBytesOrNull(target);
      if (bytes === null || bytes.toString('base64') !== file.after) return false;
    }
    return true;
  }

  /* ── 回滚 ─────────────────────────────────────────────────────── */

  /**
   * 回滚：逐键撤销本次导入写过的设置，恢复旧档副本的原字节，最后才删快照。
   * 不整份覆盖设置文件：导入后对 costPreview 等其它键的改动保留。
   * 每个写点前复读写权；失去写权或写盘失败时停止，快照保留，可重试。
   */
  rollback(): LegacyRollbackResult {
    const existing = readSnapshotFile(this.snapshotPath);
    if (existing.kind === 'none') throw new Error('没有可回滚的导入记录');
    if (existing.kind === 'corrupt') throw new Error(`导入快照不可读，无法回滚：${existing.reason}`);
    const snapshot = existing.snapshot;

    // 先核所有路径：任何一条越界或是链接都不动现场。
    try {
      const settingsTarget = resolveSnapshotRel(this.opts.dataDir, snapshot.settings.rel);
      if (settingsTarget !== this.settingsPath) {
        throw new Error(`快照的设置文件路径与当前数据目录不一致：${settingsTarget}`);
      }
      for (const file of snapshot.files) resolveSnapshotRel(this.opts.dataDir, file.rel);
      this.assertSafeTarget(this.snapshotPath, '导入快照');
    } catch (error) {
      throw new Error(`快照路径不可用，未做任何恢复：${messageOf(error)}`);
    }

    const now = this.clock.wallNow();
    const restored: LegacyRestoredRecord[] = [];
    // 只撤销这次真的写下去的那些：半途停住的导入没碰过的键与文件，之后别人的改动要留住。
    // shortcut: 写成功但快照进度没落盘的极窄窗口仍按「没写」处理，等 mark 改成先记后写再收口。
    const wrote = (record: LegacyWrittenRecord): boolean =>
      snapshot.written.some((have) => sameWrittenRecord(have, record));
    const panelEntries = wrote({ kind: 'panel', keys: snapshot.panel.map((entry) => entry.key).sort() })
      ? snapshot.panel
      : [];
    const moduleEntries = snapshot.modules.filter((entry) => wrote({ kind: 'module', key: entry.key }));
    const fileEntries = snapshot.files.filter((entry) => wrote({ kind: 'file', rel: entry.rel }));
    try {
      this.assertWritable('回滚导入');
      // 上一次回滚可能在恢复完键之后、删快照之前把设置文件删掉了：
      // 还有要恢复的键时先补回最小骨架，重试才能把原值写回去。
      if (
        !existsSync(this.settingsPath) &&
        (panelEntries.some((entry) => entry.before.present) ||
          moduleEntries.some((entry) => entry.before !== null))
      ) {
        this.assertWritable('重建设置文件');
        this.opts.ledger.ensureSettingsFile(now);
      }
      for (const entry of panelEntries) {
        this.assertWritable('回滚面板设置');
        if (entry.before.present) {
          this.opts.ledger.setPanelValues(snapshot.packId, { [entry.key]: entry.before.value }, now);
        } else {
          this.opts.ledger.clearPanelValue(snapshot.packId, entry.key, now);
        }
        restored.push({ kind: 'panel', key: entry.key });
      }
      for (const entry of moduleEntries) {
        this.assertWritable('回滚模块开关');
        if (entry.before === null) this.opts.ledger.clearModule(snapshot.packId, entry.key, now);
        else this.opts.ledger.setModule(snapshot.packId, entry.key, entry.before, now);
        restored.push({ kind: 'module', key: entry.key });
      }
      for (const file of fileEntries) {
        this.assertWritable('回滚旧档副本');
        const target = resolveSnapshotRel(this.opts.dataDir, file.rel);
        this.assertSafeTarget(target, '旧档副本');
        if (file.before === null) {
          rmSync(target, { force: true });
        } else {
          mkdirSync(dirname(target), { recursive: true });
          this.assertSafeTarget(target, '旧档副本');
          writeFileSync(target, Buffer.from(file.before, 'base64'));
        }
        restored.push({ kind: 'file', rel: file.rel });
      }
      if (!snapshot.settings.existed && wrote({ kind: "settings-init" })) {
        this.assertWritable('删除设置文件');
        this.opts.ledger.refresh(now);
        const error = this.opts.ledger.error();
        if (error !== undefined) {
          // 读不了的设置文件不删：宁可留着快照，也不误删别人的内容。
          throw new Error(`设置文件不可读，未删除：${error}`);
        }
        if (this.opts.ledger.isEmpty()) {
          rmSync(this.settingsPath, { force: true });
          this.opts.onSettingsRemoved?.();
          restored.push({ kind: 'settings-file', action: 'removed' });
        }
      }
      // 全部恢复成功后才删快照：删了就不能再回滚。
      this.assertWritable('删除导入快照');
      rmSync(this.snapshotPath, { force: true });
      this.assertWritable('清理导入目录');
      this.pruneEmptyDirs();
    } catch (error) {
      const reason = messageOf(error);
      return {
        ok: false,
        importId: snapshot.importId,
        reason,
        restored,
        snapshotPath: this.snapshotPath,
        text:
          `回滚中途停止：${reason}。已恢复 ${restored.length} 项，快照保留在 ${this.snapshotPath}，` +
          '现场未清理；写权恢复后可重试回滚（不会自动重试）。',
      };
    }

    this.opts.ledger.refresh(now);
    return {
      ok: true,
      importId: snapshot.importId,
      restored,
      text:
        `已回滚导入 ${snapshot.importId}：撤销 ${panelEntries.length} 项面板设置、` +
        `${moduleEntries.length} 个模块开关，恢复 ${fileEntries.length} 个旧档副本。`,
    };
  }

  /** 回滚后清掉导入目录里的空壳；只动本服务自己的真实目录，不碰链接。 */
  private pruneEmptyDirs(): void {
    for (const dir of [this.importedRoot, this.importRoot]) {
      try {
        const stat = lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        rmdirSync(dir);
      } catch {
        // 非空或不存在：留着。
      }
    }
  }
}
