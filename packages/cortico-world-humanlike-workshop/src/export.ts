/**
 * workshop_export：把一组包文件或草稿打成一个可分发的单文件。
 *
 * 顺序是固定的：
 * 1. 路径归一化、去重、按码点排序（不合法就 E_BUNDLE_PATH，不写任何东西）。
 * 2. 跑共享 validatePack；不通过就拒绝，什么都不写。
 * 3. 组 bundle 并算清单 sha256，核字节上限。
 * 4. 目标路径走守卫（相对路径落在导出目录，绝对路径视为用户明确给定）。
 * 5. 目标已存在时必须显式 overwrite；提交前再复核一次，写同目录临时文件后 rename。
 *
 * 只写这一个 bundle 文件：不写设置、台账、待确认队列等任何运行时数据，也不写密钥。
 */
import { randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { utf8Length, validatePack } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  BUNDLE_ERROR_CODES,
  MAX_BUNDLE_BYTES,
  buildBundle,
  bundleFailure,
  bundleText,
  cancelledFailure,
  normalizeBundleFiles,
  undeclaredPackFiles,
  type BundleFailure,
} from './bundle.ts';
import {
  ensureExportsRoot,
  ensureParentInside,
  entryExists,
  guardWritableFile,
} from './bundle-files.ts';
import { messageOf } from './errors.ts';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';

export interface ExportPackOptions {
  readonly files: readonly PackFile[];
  /** 目标文件路径：相对路径按导出目录解析；绝对路径视为用户明确给定。 */
  readonly out: string;
  readonly overwrite: boolean;
  readonly dataDir: string;
  readonly signal?: AbortSignal;
}

export interface ExportSuccess {
  readonly ok: true;
  readonly id: string;
  readonly version: string;
  readonly files: number;
  readonly out: string;
  readonly digest: string;
  readonly formatVersion: number;
}

export type ExportResult = ExportSuccess | BundleFailure;

function cleanup(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // 临时文件清理失败不掩盖原始错误；rename 成功后它本来也已不存在。
  }
}

/**
 * 同目录临时文件 + rename：读者要么看到旧文件，要么看到完整的新文件，不会读到半份。
 * overwrite=false 时在提交前再核一次目标是否存在，把守卫与提交之间的窗口缩到最小；
 * 两步之间仍有极短竞态（没有跨平台的「不覆盖 rename」），这是已知且接受的残余。
 */
function writeAtomically(target: string, text: string, overwrite: boolean): BundleFailure | undefined {
  const temp = join(dirname(target), `.${basename(target)}.tmp-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, `写导出文件失败：${messageOf(error)}`);
  }
  try {
    if (!overwrite && entryExists(target)) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.TARGET,
        `导出文件在写入前出现了：${target}；要覆盖请显式传 overwrite: true`,
      );
    }
    renameSync(temp, target);
    return undefined;
  } catch (error) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, `写导出文件失败：${messageOf(error)}`);
  } finally {
    cleanup(temp);
  }
}

/** 导出：先归一化并校验，再打包，最后原子写一个文件。 */
export function exportPack(options: ExportPackOptions): ExportResult {
  if (options.signal?.aborted) return cancelledFailure();

  const normalized = normalizeBundleFiles(options.files);
  if (!normalized.ok) return normalized;

  const validation = validatePack(
    { files: normalized.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  );
  if (!validation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `包校验失败（${validation.issues.length} 处），拒绝导出`,
      validation.issues,
    );
  }

  const undeclared = undeclaredPackFiles(normalized.files, validation.playbook, validation.modules);
  if (undeclared.length > 0) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `包里有 ${undeclared.length} 个未被清单引用的文件（运行时数据或杂项不该打进包）：${undeclared.join('、')}`,
      [],
    );
  }

  if (options.signal?.aborted) return cancelledFailure();

  const bundle = buildBundle(normalized.files, validation.playbook);
  const text = bundleText(bundle);
  const size = utf8Length(text);
  if (size > MAX_BUNDLE_BYTES) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.LIMIT,
      `导出的包文件有 ${size} 字节，超过 ${MAX_BUNDLE_BYTES} 字节上限`,
    );
  }

  const out = options.out.trim();
  if (out === '') return bundleFailure(BUNDLE_ERROR_CODES.PATH, 'out 不能为空');

  // 相对路径写进工坊自己的导出目录；绝对路径是用户明确给定的位置。
  const relative = !isAbsolute(out);
  let root: string;
  if (relative) {
    const exportsRoot = ensureExportsRoot(options.dataDir);
    if (!exportsRoot.ok) return exportsRoot;
    root = exportsRoot.path;
  } else {
    root = dirname(resolve(out));
  }

  const target = guardWritableFile(relative ? resolve(root, out) : resolve(out), root, '导出文件');
  if (!target.ok) return target;
  if (target.exists && !options.overwrite) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.TARGET,
      `导出文件已存在：${target.path}；要覆盖请显式传 overwrite: true`,
    );
  }

  if (options.signal?.aborted) return cancelledFailure();

  // 绝对路径不替用户建目录；相对路径允许在导出目录内建子目录。
  if (relative) {
    const parentProblem = ensureParentInside(target, root);
    if (parentProblem !== undefined) return parentProblem;
  }

  const writeProblem = writeAtomically(target.path, text, options.overwrite);
  if (writeProblem !== undefined) return writeProblem;

  return {
    ok: true,
    id: bundle.pack.id,
    version: bundle.pack.version,
    files: bundle.files.length,
    out: target.path,
    digest: bundle.manifest.digest,
    formatVersion: bundle.formatVersion,
  };
}
