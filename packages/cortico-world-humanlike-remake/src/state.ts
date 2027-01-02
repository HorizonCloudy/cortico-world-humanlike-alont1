/**
 * 模块状态存储：预审实现唯一可写的持久化位置。
 *
 * 位置：<dataDir>/humanlike-remake/state/<包 id>/<模块 id>/<名>.json。
 * - 按包 id（不含版本）分层：包升级沿用同一份档案，卸载包也不删档（规范的数据布局）。
 * - 每个实现只拿到自己模块的命名空间，读不到别的包或别的模块的状态。
 * - 写入前过写权守卫（旧世界持有时拒绝），且由调用方把中止信号并进守卫：
 *   中止后不再产生副作用。
 * - 文件名是固定的小写标识（如 bonds、mind），实现不拿用户输入拼路径。
 *
 * #117：原 memory / social / emotion / corpus / humanizer 五个家族包并入默认包
 * humanlike-default。新键在 default 命名空间；新文件不存在时回读旧家族包命名空间
 * （只读兜底，新文件存在时绝不读旧）；写入只写新键；删除同时清掉新旧两处，
 * 避免删除后旧键复活。旧档由 migrateLegacyFamilyState 在基线确认后一次性复制到新键，
 * 旧文件一律保留不删。
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PACK_ID_PATTERN } from 'humanlike-playbook-schema';
import { readJsonFile, writeJsonFile } from './io.ts';
import { DEFAULT_PACK_ID } from './presets.ts';

/** 五个并入默认包的家族模块 → 原家族包 id（同名模块目录）。 */
export const LEGACY_FAMILY_PACK_IDS: Readonly<Record<string, string>> = {
  memory: 'humanlike-memory',
  social: 'humanlike-social',
  emotion: 'humanlike-emotion',
  corpus: 'humanlike-corpus',
  humanizer: 'humanlike-humanizer',
};

/** 旧家族包状态一次性迁移的完成标记（放在 state/ 根目录下，不进入任何模块命名空间）。 */
export const LEGACY_FAMILY_STATE_MARKER = '.legacy-family-state-migrated.json';

/** 旧家族包模块在旧命名空间里的 `<包 id>/<模块 id>`；不属于这五个模块时 undefined。 */
export function legacyFamilyNamespaceOf(packId: string, moduleId: string): string | undefined {
  if (packId !== DEFAULT_PACK_ID || !Object.hasOwn(LEGACY_FAMILY_PACK_IDS, moduleId)) return undefined;
  return `${LEGACY_FAMILY_PACK_IDS[moduleId]}/${moduleId}`;
}

/**
 * 模块状态命名空间：<包 id>/<模块 id>。
 * 两段都复用共享的 PACK_ID_PATTERN（与包、模块 id 的校验同一条规则），
 * 不另写一份字符集；不合法就抛错，不让实现拿到带路径分隔符的命名空间。
 */
export function moduleNamespace(packId: string, moduleId: string): string {
  for (const [what, value] of [
    ['包 id', packId],
    ['模块 id', moduleId],
  ] as const) {
    if (!PACK_ID_PATTERN.test(value)) {
      throw new Error(`模块状态命名空间的${what}不合法：${JSON.stringify(value)}`);
    }
  }
  return `${packId}/${moduleId}`;
}

/**
 * 交给实现的状态面：只读/写自己的命名空间，不暴露目录与宿主。
 * read 在文件不存在时返回 undefined；文件损坏时抛出原因，不静默当作空。
 */
export interface ImplementationState {
  read(name: string): unknown;
  write(name: string, value: unknown): void;
  /** 删除一份状态（可选：只读视图不实现它，按作用域视图据此判断能不能真删）。 */
  remove?(name: string): void;
}

/** 写状态前的守卫：返回原因即拒写（写权不在本世界、调用已中止时由壳传入）。 */
export type StateWriteGuard = () => string | undefined;

/** 需要裁剪时返回一份新档案；其余场合返回原值，保留旧 JSON 的字节。 */
export type LegacyRecovery = (value: unknown) => unknown;

/** 宿主只给需要核对的旧档提供恢复检查。独立存储与集合沿用纯路径。 */
export interface ModuleStateRoot {
  readonly directory: string;
  readonly recoveryFor: (moduleId: string, name: string) => LegacyRecovery | undefined;
  /** 是否允许读旧兜底：由壳按基线是否已确认判定。缺省放行（供直接传目录的纯存储场景）。 */
  readonly allowLegacyRead?: () => boolean;
}

export class ModuleStateStore implements ImplementationState {
  /** 本模块的状态目录；只用于诊断与测试断言，不交给实现。 */
  private readonly dir: string;
  /** #117：默认包五个并入模块的旧命名空间目录；只在读兜底与删除时使用。 */
  private readonly legacyDir: string | undefined;
  private readonly guard: StateWriteGuard;
  private readonly recoveryFor?: (name: string) => LegacyRecovery | undefined;
  private readonly allowLegacyRead?: () => boolean;

  constructor(root: string | ModuleStateRoot, packId: string, moduleId: string, guard: StateWriteGuard) {
    const rootDir = typeof root === 'string' ? root : root.directory;
    if (typeof root !== 'string') this.recoveryFor = (name) => root.recoveryFor(moduleId, name);
    if (typeof root !== 'string' && root.allowLegacyRead !== undefined) {
      this.allowLegacyRead = root.allowLegacyRead;
    }
    this.dir = join(rootDir, ...moduleNamespace(packId, moduleId).split('/'));
    const legacy = legacyFamilyNamespaceOf(packId, moduleId);
    this.legacyDir = legacy === undefined ? undefined : join(rootDir, ...legacy.split('/'));
    this.guard = guard;
  }

  private pathOf(name: string): string {
    if (!PACK_ID_PATTERN.test(name)) {
      throw new Error(`模块状态名不合法：${JSON.stringify(name)}`);
    }
    return join(this.dir, `${name}.json`);
  }

  private legacyPathOf(name: string): string | undefined {
    if (this.legacyDir === undefined) return undefined;
    if (!PACK_ID_PATTERN.test(name)) {
      throw new Error(`模块状态名不合法：${JSON.stringify(name)}`);
    }
    return join(this.legacyDir, `${name}.json`);
  }

  read(name: string): unknown {
    const read = readJsonFile(this.pathOf(name));
    if (read.ok) return read.value;
    if (!read.missing) throw new Error(read.reason);
    // #117：新键缺值时兜底读旧家族包命名空间；新文件存在时绝不读旧。
    const legacyPath = this.legacyPathOf(name);
    if (legacyPath === undefined) return undefined;
    // 没有旧键就无需核验恢复。只查文件是否存在，避免确认前解析旧正文或暴露坏档错误。
    if (this.recoveryFor && !statSync(legacyPath, { throwIfNoEntry: false })) return undefined;
    // 基线缺失、损坏或删除记录不可验证仍须显式拒绝，不能当作尚未确认。
    const recover = this.recoveryFor?.(name);
    if (this.allowLegacyRead !== undefined && !this.allowLegacyRead()) return undefined;
    const legacy = readJsonFile(legacyPath);
    if (!legacy.ok) {
      if (legacy.missing) return undefined;
      throw new Error(legacy.reason);
    }
    return recover === undefined ? legacy.value : recover(legacy.value);
  }

  write(name: string, value: unknown): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`写模块状态被拒：${blocked}`);
    writeJsonFile(this.pathOf(name), value);
  }

  /** 删除一份状态：与写入同一道守卫；文件不存在不算失败；新旧两处一起清，避免旧键复活。 */
  remove(name: string): void {
    // 先清旧档再删新键：旧档删不掉时异常抛出，新键仍在，读路径不会回退到旧值。
    const legacyPath = this.legacyPathOf(name);
    if (legacyPath !== undefined) this.removeFile(legacyPath);
    this.removeFile(this.pathOf(name));
  }

  private removeFile(path: string): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`删除模块状态被拒：${blocked}`);
    rmSync(path, { force: true });
  }
}

/** #117 旧家族包状态迁移结果；migrated / skipped 的条目形如 `<模块>/<文件名>`。 */
export interface LegacyFamilyStateMigrationResult {
  /** 之前已经迁移过（标记文件存在），本次直接跳过。 */
  readonly alreadyMigrated: boolean;
  /** 本次复制到默认包新键的文件（目标原本不存在）。 */
  readonly migrated: readonly string[];
  /** 本次跳过的新键（目标已存在，新键优先，不覆盖）。 */
  readonly skipped: readonly string[];
  /** 写权守卫拒绝时的原因：立即停止、不写标记；已完整发布的新键保留，重跑可续做。 */
  readonly blocked?: string;
}

const isoTimeOf = (now: Date | number): string => {
  const date = typeof now === 'number' ? new Date(now) : now;
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
};

/**
 * 把五个旧家族包模块的状态文件一次性复制进默认包 humanlike-default 的新键。
 *
 * 规则（#117）：
 * - 只在基线已确认后由 World 调用；本函数自身不读写 config、不更新基线；
 * - 目标新文件已存在时不覆盖（新键优先）；除需按删除记录裁剪的旧资料外，保留原始字节；
 * - 原子发布：先写目标目录下的唯一临时文件，再用 linkSync 原子创建目标硬链接；
 *   目标已存在（含并发竞争）得到 EEXIST，按 skipped 处理、绝不覆盖；临时文件在
 *   finally 里清理，进程中途终止也不会留下截断的目标文件冒充完成；
 * - 旧文件一律保留不删；没有旧状态时不写标记、不建任何目录；
 * - 发现旧状态才写一次性标记 `state/.legacy-family-state-migrated.json`
 *   （版本与迁移时间）；标记存在后直接跳过；
 * - 写权守卫（可选）在每个写点前复核：mkdir/临时文件写入/link/写标记前；被拒时立即
 *   停止并返回当前已完整发布的结果，不写标记；已发布的文件下次重跑成为 skipped；
 * - 中途失败不写标记，下次可续做且幂等（已复制的目标成为 skipped）。
 */
export function migrateLegacyFamilyState(
  root: string | ModuleStateRoot,
  now: Date | number = Date.now(),
  guard?: StateWriteGuard,
): LegacyFamilyStateMigrationResult {
  const stateRoot = typeof root === 'string' ? root : root.directory;
  const markerPath = join(stateRoot, LEGACY_FAMILY_STATE_MARKER);
  if (existsSync(markerPath)) {
    return { alreadyMigrated: true, migrated: [], skipped: [] };
  }
  const migrated: string[] = [];
  const skipped: string[] = [];
  const stopped = (blocked: string): LegacyFamilyStateMigrationResult => ({
    alreadyMigrated: false,
    migrated: [...migrated],
    skipped: [...skipped],
    blocked,
  });
  let foundLegacy = false;
  for (const [moduleId, legacyPackId] of Object.entries(LEGACY_FAMILY_PACK_IDS)) {
    const legacyDir = join(stateRoot, legacyPackId, moduleId);
    let entries;
    try {
      entries = readdirSync(legacyDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
    if (files.length === 0) continue;
    foundLegacy = true;
    const targetDir = join(stateRoot, DEFAULT_PACK_ID, moduleId);
    for (const file of files) {
      const label = `${moduleId}/${file}`;
      const target = join(targetDir, file);
      if (existsSync(target)) {
        skipped.push(label);
        continue;
      }
      const blockedBeforeMkdir = guard?.();
      if (blockedBeforeMkdir !== undefined) return stopped(blockedBeforeMkdir);
      mkdirSync(targetDir, { recursive: true });
      const temp = join(
        targetDir,
        `.${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        const blockedBeforeCopy = guard?.();
        if (blockedBeforeCopy !== undefined) return stopped(blockedBeforeCopy);
        copyFileSync(join(legacyDir, file), temp);
        // 标记和新档一起缺失时也会进入这里。核对将要发布的临时副本，
        // 避免补迁移绕开读旧兜底时的删除保护。无需裁剪时保留原始字节。
        const recover = typeof root === 'string'
          ? undefined
          : root.recoveryFor(moduleId, file.slice(0, -'.json'.length));
        if (recover !== undefined) {
          const copied = readJsonFile(temp);
          if (!copied.ok) throw new Error(copied.reason);
          const checked = recover(copied.value);
          if (checked !== copied.value) {
            const blockedBeforeFilter = guard?.();
            if (blockedBeforeFilter !== undefined) return stopped(blockedBeforeFilter);
            writeJsonFile(temp, checked);
          }
        }
        const blockedBeforeLink = guard?.();
        if (blockedBeforeLink !== undefined) return stopped(blockedBeforeLink);
        try {
          linkSync(temp, target);
          migrated.push(label);
        } catch (error) {
          // 目标已存在（并发迁移或外部写入）：不覆盖，按 skipped 处理。
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            skipped.push(label);
          } else {
            throw error;
          }
        }
      } finally {
        try {
          rmSync(temp, { force: true });
        } catch {
          // 清不掉临时文件也不掩盖原始错误。
        }
      }
    }
  }
  if (!foundLegacy) {
    return { alreadyMigrated: false, migrated, skipped };
  }
  const blockedBeforeMarker = guard?.();
  if (blockedBeforeMarker !== undefined) return stopped(blockedBeforeMarker);
  writeJsonFile(markerPath, {
    version: 1,
    migratedAt: isoTimeOf(now),
    migrated,
    skipped,
  });
  return { alreadyMigrated: false, migrated, skipped };
}
