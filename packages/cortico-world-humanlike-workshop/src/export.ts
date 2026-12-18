/**
 * workshop_export：把一组包文件或草稿打成一个可分发的单文件。
 *
 * 顺序是固定的（与下面代码一致）：
 * 1. 制作者身份：author 为空就明确拒绝（E_BUNDLE_AUTHOR），不编造。
 * 2. 路径归一化、去重、按码点排序（不合法就 E_BUNDLE_PATH，不写任何东西）。
 * 3. 跑共享 validatePack；不通过就拒绝，什么都不写。
 * 4. 未被清单引用的文件检查（运行时数据不打包）。
 * 5. 把 author 写进包根清单，credits 归一为 [HorizonCloudy, ALonT1, …源包作者与致谢]。
 * 6. 重校验改写后的包，再组 bundle、算清单 sha256、核字节上限。
 * 7. 目标路径走守卫（相对路径落在导出目录，绝对路径视为用户明确给定）；
 *    目标已存在时必须显式 overwrite。
 * 8. 提交前再复核一次，写同目录临时文件后 rename。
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
  exportsRootOf,
  guardWritableFile,
  pruneEmptyDirs,
} from './bundle-files.ts';
import { messageOf } from './errors.ts';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';
import { mergeCredits, readPackMeta, writePackMeta, type PackMeta } from './pack-meta.ts';

export interface ExportPackOptions {
  readonly files: readonly PackFile[];
  /** 制作者身份；空字符串表示没填，导出前明确拒绝而不是编造一个。 */
  readonly author: string;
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
  /** 实际写进包根清单的制作者身份。 */
  readonly author: string;
  /** 写出包的元信息（author / credits / license / homepage）。 */
  readonly meta: PackMeta;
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

/** 导出：先归一化并校验，再写作者信息、重校验、打包，最后原子写一个文件。 */
export function exportPack(options: ExportPackOptions): ExportResult {
  if (options.signal?.aborted) return cancelledFailure();

  const author = options.author.trim();
  if (author === '') {
    return bundleFailure(
      BUNDLE_ERROR_CODES.AUTHOR,
      '作者未填写：请在 worlds.humanlike-workshop.author 填你的 GitHub / FFA handle 后再导出（不编造一个名字）',
    );
  }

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

  // 作者与致谢写进包根清单：author 是制作者身份，credits 固定叠加 ALonT1 与源包声明。
  const sourceMeta = readPackMeta(normalized.files);
  const credits = mergeCredits(author, sourceMeta);
  const attributed = writePackMeta(normalized.files, { author, credits });
  if (!attributed.ok) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `写包根元信息失败：${attributed.reason}`);
  }

  // 改写后再校验一次：不假设「只是加了两行」就一定合法。
  const revalidation = validatePack(
    { files: attributed.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  );
  if (!revalidation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `写入作者信息后包校验失败（${revalidation.issues.length} 处），拒绝导出`,
      revalidation.issues,
    );
  }

  const meta = readPackMeta(attributed.files);
  const bundle = buildBundle(attributed.files, revalidation.playbook, meta);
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
  let createdParent: string | undefined;
  let settle = (failure: BundleFailure): BundleFailure => failure;
  if (relative) {
    const exportsPath = exportsRootOf(options.dataDir);
    const exportsExisted = entryExists(exportsPath);
    const exportsRoot = ensureExportsRoot(options.dataDir);
    if (!exportsRoot.ok) return exportsRoot;
    root = exportsRoot.path;
    // 拒绝路径不留空目录：这次调用建出的导出目录 / 子目录在失败时回收。
    settle = (failure) => {
      if (createdParent !== undefined) pruneEmptyDirs(createdParent, resolve(options.dataDir));
      if (!exportsExisted) pruneEmptyDirs(root, resolve(options.dataDir));
      return failure;
    };
  } else {
    root = dirname(resolve(out));
  }

  const target = guardWritableFile(relative ? resolve(root, out) : resolve(out), root, '导出文件');
  if (!target.ok) return settle(target);
  if (target.exists && !options.overwrite) {
    return settle(
      bundleFailure(
        BUNDLE_ERROR_CODES.TARGET,
        `导出文件已存在：${target.path}；要覆盖请显式传 overwrite: true`,
      ),
    );
  }

  if (options.signal?.aborted) return settle(cancelledFailure());

  // 绝对路径不替用户建目录；相对路径允许在导出目录内建子目录。
  if (relative) {
    const parent = dirname(target.path);
    if (!entryExists(parent)) createdParent = parent;
    const parentProblem = ensureParentInside(target, root);
    if (parentProblem !== undefined) return settle(parentProblem);
  }

  const writeProblem = writeAtomically(target.path, text, options.overwrite);
  if (writeProblem !== undefined) return settle(writeProblem);

  return {
    ok: true,
    id: bundle.pack.id,
    version: bundle.pack.version,
    files: bundle.files.length,
    out: target.path,
    digest: bundle.manifest.digest,
    formatVersion: bundle.formatVersion,
    author,
    meta,
  };
}
