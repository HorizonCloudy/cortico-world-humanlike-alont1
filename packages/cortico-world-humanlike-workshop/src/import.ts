/**
 * workshop_import：读一个单文件包，核验后写进草稿目录。
 *
 * 顺序是固定的：
 * 1. 读 bundle 文件（路径守卫 + 字节上限）。
 * 2. 核 format / formatVersion / 形状 / 格式不变量 / 清单 sha256（见 bundle.ts）。
 * 3. 再跑共享 validatePack，并核 bundle 里的包身份与包根清单一致。
 * 4. 目标草稿已存在时必须显式 overwrite（同 id 覆盖尤其要确认）。
 * 5. 先写 staging 副本并复核，再换入目标目录；失败回滚，不留半套。
 *
 * 只写草稿目录，不直接写壳的 packs/，也不写任何运行时数据。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { utf8Length, validatePack } from 'humanlike-playbook-schema';
import type { HostApi, Playbook } from 'humanlike-playbook-schema';
import {
  BUNDLE_ERROR_CODES,
  MAX_BUNDLE_BYTES,
  bundleFailure,
  bundleFiles,
  cancelledFailure,
  normalizeBundleFiles,
  parseBundle,
  sortBundleFiles,
  undeclaredPackFiles,
  type Bundle,
  type BundleFailure,
  type BundleFile,
} from './bundle.ts';
import {
  ensureDraftsRoot,
  ensureParentInside,
  entryExists,
  guardImportTarget,
  isSameOrInside,
  realTargetInside,
  resolveBundleReadPath,
  type GuardedTarget,
} from './bundle-files.ts';
import type { WorkshopPaths } from './config.ts';
import { readDraft } from './draft.ts';
import { messageOf } from './errors.ts';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';
import { isInsideRoot, realOrUndefined } from './paths.ts';

export interface ImportBundleOptions {
  /** bundle 文件：相对路径按导出目录解析；绝对路径视为用户明确给定。 */
  readonly bundlePath: string;
  /** 目标草稿名（草稿根下的相对路径）；省略用包 id。 */
  readonly name?: string;
  readonly overwrite: boolean;
  readonly paths: WorkshopPaths;
  readonly signal?: AbortSignal;
}

/** 覆盖导入时旧草稿备份的去向；removed=false 时 path 仍在磁盘上，需要人工清理。 */
export interface ImportBackup {
  readonly path: string;
  readonly removed: boolean;
}

export interface ImportSuccess {
  readonly ok: true;
  readonly id: string;
  readonly version: string;
  readonly files: number;
  readonly draft: string;
  readonly digest: string;
  readonly formatVersion: number;
  /** 是否替换了已存在的同路径草稿。 */
  readonly replaced: boolean;
  /** 仅在覆盖导入时出现：旧草稿备份是否已清掉。 */
  readonly backup?: ImportBackup;
}

export type ImportResult = ImportSuccess | BundleFailure;

function cleanup(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // 清理失败不掩盖原始错误。
  }
}

/** 已存在草稿的人话标签：能校验就写 id@version，否则只说不认识。 */
function existingDraftLabel(draftsRoot: string, name: string): string {
  const read = readDraft(draftsRoot, name);
  if (!read.ok) return '内容不可读的草稿';
  const validated = validatePack({ files: read.files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  return validated.ok
    ? `${validated.playbook.id}@${validated.playbook.version}`
    : `校验不通过的草稿（${validated.issues.length} 处）`;
}

/** 读 bundle 文件本身：路径守卫、大小上限、UTF-8 文本。 */
function readBundleText(
  bundlePath: string,
  dataDir: string,
  signal: AbortSignal | undefined,
): { readonly ok: true; readonly text: string } | BundleFailure {
  const readPath = resolveBundleReadPath(dataDir, bundlePath);
  if (!readPath.ok) return readPath;

  let size: number;
  try {
    size = statSync(readPath.path).size;
  } catch (error) {
    return bundleFailure(BUNDLE_ERROR_CODES.NOT_FOUND, `bundle 文件不可读：${messageOf(error)}`);
  }
  if (size > MAX_BUNDLE_BYTES) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.LIMIT,
      `bundle 文件有 ${size} 字节，超过 ${MAX_BUNDLE_BYTES} 字节上限`,
    );
  }
  let text: string;
  try {
    text = readFileSync(readPath.path, 'utf8');
  } catch (error) {
    return bundleFailure(BUNDLE_ERROR_CODES.NOT_FOUND, `bundle 文件不可读：${messageOf(error)}`);
  }
  if (signal?.aborted) return cancelledFailure();
  // 文件可能在 stat 之后变大：按真正读到的字节再核一次。
  if (utf8Length(text) > MAX_BUNDLE_BYTES) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.LIMIT,
      `bundle 文件超过 ${MAX_BUNDLE_BYTES} 字节上限`,
    );
  }
  return { ok: true, text };
}

/** hostApi 的数值写法归一：6 与 '6' 视为同一个，'>=6' 原样保留。 */
function hostApiKey(value: HostApi): string {
  if (typeof value === 'number') return String(value);
  const text = value.trim();
  return /^\d+$/.test(text) ? String(Number(text)) : text;
}

/** bundle 头声明的身份必须与包根清单完全一致：id、version、schemaVersion、hostApi。 */
function checkIdentity(bundle: Bundle, playbook: Playbook): BundleFailure | undefined {
  const mismatches: string[] = [];
  if (bundle.pack.id !== playbook.id) mismatches.push(`id ${bundle.pack.id} ≠ ${playbook.id}`);
  if (bundle.pack.version !== playbook.version) {
    mismatches.push(`version ${bundle.pack.version} ≠ ${playbook.version}`);
  }
  if (bundle.pack.schemaVersion !== playbook.schemaVersion) {
    mismatches.push(`schemaVersion ${bundle.pack.schemaVersion} ≠ ${playbook.schemaVersion}`);
  }
  if (hostApiKey(bundle.pack.hostApi) !== hostApiKey(playbook.hostApi)) {
    mismatches.push(`hostApi ${String(bundle.pack.hostApi)} ≠ ${String(playbook.hostApi)}`);
  }
  if (mismatches.length === 0) return undefined;
  return bundleFailure(
    BUNDLE_ERROR_CODES.SHAPE,
    `包身份不一致：bundle 声明 ${bundle.pack.id}@${bundle.pack.version}，包根清单是 ${playbook.id}@${playbook.version}（${mismatches.join('；')}）`,
  );
}

/** 草稿名：草稿根下的相对路径，先做词法检查，明显不合法的目标不该先建出草稿根。 */
function draftNameOf(name: string | undefined, bundle: Bundle): string {
  return (name ?? bundle.pack.id).trim();
}

type Staged = { readonly ok: true; readonly written: BundleFile[] } | BundleFailure;

/** 把 bundle 文件写进 staging 副本；任何失败都清掉半套 staging。 */
function stageFiles(bundle: Bundle, stagingReal: string, signal: AbortSignal | undefined): Staged {
  const normalized = normalizeBundleFiles(bundle.files);
  if (!normalized.ok) {
    cleanup(stagingReal);
    return normalized;
  }

  const written: BundleFile[] = [];
  for (const file of normalized.files) {
    if (signal?.aborted) {
      cleanup(stagingReal);
      return cancelledFailure();
    }
    const destination = resolve(stagingReal, file.path);
    if (!isInsideRoot(stagingReal, destination)) {
      cleanup(stagingReal);
      return bundleFailure(BUNDLE_ERROR_CODES.PATH, `包内路径越出 staging 目录：${file.path}`);
    }
    try {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, file.text, 'utf8');
    } catch (error) {
      cleanup(stagingReal);
      return bundleFailure(BUNDLE_ERROR_CODES.WRITE, `写 staging 副本失败：${messageOf(error)}`);
    }
    written.push({ path: file.path, text: file.text });
  }
  return { ok: true, written };
}

/** 复核落盘副本：逐字节与 bundle 一致，且仍能通过共享校验器与包身份。 */
function verifyStaged(
  stagingReal: string,
  written: readonly BundleFile[],
  bundle: Bundle,
): BundleFailure | undefined {
  const readBack = readDraft(dirname(stagingReal), basename(stagingReal));
  if (!readBack.ok) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, `落盘副本不可读：${readBack.reason}`);
  }
  const expected = sortBundleFiles(written);
  const actual = sortBundleFiles(readBack.files);
  const sameBytes =
    expected.length === actual.length &&
    expected.every(
      (file, index) => file.path === actual[index]?.path && file.text === actual[index]?.text,
    );
  if (!sameBytes) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, '落盘副本与 bundle 内容不一致，已放弃');
  }
  const recheck = validatePack(
    { files: readBack.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  );
  if (
    !recheck.ok ||
    recheck.playbook.id !== bundle.pack.id ||
    recheck.playbook.version !== bundle.pack.version
  ) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, '落盘副本再次校验失败，已放弃');
  }
  return undefined;
}

type Committed =
  | { readonly ok: true; readonly replaced: boolean; readonly backup?: ImportBackup }
  | BundleFailure;

/**
 * 换入目标：有旧草稿先备份，失败回滚。
 * 换入前真正调用 isSameOrInside 复核目标与 staging 仍在草稿根内，不只依赖建目录时的一次检查。
 */
function commitDraft(
  target: GuardedTarget,
  stagingReal: string,
  draftsRootReal: string,
  overwrite: boolean,
): Committed {
  if (
    !isSameOrInside(draftsRootReal, target.path) ||
    !isSameOrInside(draftsRootReal, stagingReal)
  ) {
    cleanup(stagingReal);
    return bundleFailure(
      BUNDLE_ERROR_CODES.PATH,
      `换入前复核失败：目标或 staging 已不在草稿根内，拒绝提交（${target.path}）`,
    );
  }

  const nowExists = entryExists(target.path);
  if (nowExists && !overwrite) {
    cleanup(stagingReal);
    return bundleFailure(
      BUNDLE_ERROR_CODES.TARGET,
      `草稿在导入过程中出现了：${target.path}；要覆盖请显式传 overwrite: true`,
    );
  }

  const backupPath = nowExists
    ? `${target.path}.backup-${randomBytes(6).toString('hex')}`
    : undefined;
  let movedOld = false;
  try {
    if (backupPath !== undefined) {
      renameSync(target.path, backupPath);
      movedOld = true;
    }
    renameSync(stagingReal, target.path);
  } catch (error) {
    const problems: string[] = [];
    if (movedOld && backupPath !== undefined) {
      try {
        renameSync(backupPath, target.path);
      } catch (restoreError) {
        problems.push(`恢复旧草稿失败（旧内容仍在 ${backupPath}）：${messageOf(restoreError)}`);
      }
    }
    cleanup(stagingReal);
    if (problems.length > 0) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.WRITE,
        `导入失败且回滚也失败：${messageOf(error)}；${problems.join('；')}。请手工恢复。`,
      );
    }
    return bundleFailure(
      BUNDLE_ERROR_CODES.WRITE,
      `导入失败：${messageOf(error)}（已回滚，旧草稿未改动）`,
    );
  }

  if (backupPath === undefined) return { ok: true, replaced: false };
  try {
    rmSync(backupPath, { recursive: true, force: true });
    return { ok: true, replaced: true, backup: { path: backupPath, removed: true } };
  } catch {
    // 旧副本清理失败不影响新草稿；把真实状态回传给调用方，不假装已清理。
    return { ok: true, replaced: true, backup: { path: backupPath, removed: false } };
  }
}

/** 导入：读、核、写草稿。任何失败都保证目标草稿不被半途改坏。 */
export function importBundle(options: ImportBundleOptions): ImportResult {
  const signal = options.signal;
  const paths = options.paths;
  if (signal?.aborted) return cancelledFailure();

  /* 1. 读 bundle 文件 ─────────────────────────────────────────── */
  const read = readBundleText(options.bundlePath, paths.dataDir, signal);
  if (!read.ok) return read;

  /* 2. 格式、版本、形状、不变量与清单哈希 ─────────────────────── */
  const parsed = parseBundle(read.text);
  if (!parsed.ok) return parsed;
  const bundle = parsed.bundle;

  /* 3. 包内容：共享校验器 + 身份一致 ──────────────────────────── */
  const validation = validatePack(
    { files: bundleFiles(bundle) },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  );
  if (!validation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `包校验失败（${validation.issues.length} 处），拒绝导入`,
      validation.issues,
    );
  }
  const identityProblem = checkIdentity(bundle, validation.playbook);
  if (identityProblem !== undefined) return identityProblem;

  const undeclared = undeclaredPackFiles(bundle.files, validation.playbook, validation.modules);
  if (undeclared.length > 0) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `包里有 ${undeclared.length} 个未被清单引用的文件（运行时数据或杂项不该写进草稿）：${undeclared.join('、')}`,
      [],
    );
  }

  /* 4. 草稿根与目标 ──────────────────────────────────────────── */
  const name = draftNameOf(options.name, bundle);
  if (name === '') return bundleFailure(BUNDLE_ERROR_CODES.PATH, '导入的草稿名不能为空');

  const draftsRoot = ensureDraftsRoot(paths);
  if (!draftsRoot.ok) return draftsRoot;
  const draftsRootReal = draftsRoot.path;

  const target = guardImportTarget(draftsRootReal, name);
  if (!target.ok) return target;

  if (target.exists && !options.overwrite) {
    const label = existingDraftLabel(draftsRootReal, name);
    return bundleFailure(
      BUNDLE_ERROR_CODES.TARGET,
      `草稿已存在：${label} → ${target.path}；导入的是 ${bundle.pack.id}@${bundle.pack.version}。` +
        '同 id 覆盖必须显式确认：要覆盖请传 overwrite: true。',
    );
  }

  // 嵌套草稿名（a/b）的父目录可能还不存在：在草稿根内建好并复核。
  const parentProblem = ensureParentInside(target, draftsRootReal);
  if (parentProblem !== undefined) return parentProblem;

  if (signal?.aborted) return cancelledFailure();

  /* 5. staging 副本与复核 ────────────────────────────────────── */
  const staging = resolve(
    draftsRootReal,
    `.import-${bundle.pack.id}-${randomBytes(6).toString('hex')}`,
  );
  const stagingInside = realTargetInside(draftsRootReal, staging);
  if (!stagingInside.ok) {
    return bundleFailure(BUNDLE_ERROR_CODES.PATH, `staging 目录越出草稿根：${staging}`);
  }
  try {
    mkdirSync(staging, { recursive: true });
  } catch (error) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, `staging 目录不可建：${messageOf(error)}`);
  }
  const stagingReal = realOrUndefined(staging);
  if (stagingReal === undefined || !isInsideRoot(draftsRootReal, stagingReal)) {
    cleanup(staging);
    return bundleFailure(BUNDLE_ERROR_CODES.PATH, `staging 目录不在草稿根内，拒绝写入：${staging}`);
  }

  const staged = stageFiles(bundle, stagingReal, signal);
  if (!staged.ok) return staged;

  const stagedProblem = verifyStaged(stagingReal, staged.written, bundle);
  if (stagedProblem !== undefined) {
    cleanup(stagingReal);
    return stagedProblem;
  }

  if (signal?.aborted) {
    cleanup(stagingReal);
    return cancelledFailure();
  }

  /* 6. 换入目标（有旧草稿先备份，失败回滚） ───────────────────── */
  const committed = commitDraft(target, stagingReal, draftsRootReal, options.overwrite);
  if (!committed.ok) return committed;

  return {
    ok: true,
    id: bundle.pack.id,
    version: bundle.pack.version,
    files: staged.written.length,
    draft: target.path,
    digest: bundle.manifest.digest,
    formatVersion: bundle.formatVersion,
    replaced: committed.replaced,
    ...(committed.backup === undefined ? {} : { backup: committed.backup }),
  };
}
