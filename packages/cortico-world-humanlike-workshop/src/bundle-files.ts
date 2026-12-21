/**
 * 导出 / 导入的文件路径守卫。
 *
 * 规矩与草稿读取一致，不放宽：
 * - 相对路径只在工坊自己的目录（数据目录下的 humanlike-workshop 前缀或草稿根）里解析，
 *   先词法前缀、再 realpath 前缀；
 * - 绝对路径是用户明确给定的位置，以它的父目录为边界，目标经符号链接跑到父目录之外就拒绝；
 * - UNC 与设备路径在解析前拒绝，避免 realpath 触发网络访问；
 * - 建目录前先守卫落点，建完再核一次真实路径；
 * - 不跟随符号链接写文件；
 * - 落盘统一走 writeAtomically（同目录临时文件 + rename）：读者要么看到旧文件，
 *   要么看到完整的新文件，不会读到半份；overwrite=false 时提交前再核一次目标是否存在。
 */
import { lstatSync, mkdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { WORKSHOP_DATA_NAMESPACE, type WorkshopPaths } from './config.ts';
import {
  BUNDLE_ERROR_CODES,
  bundleFailure,
  type BundleFailure,
} from './bundle.ts';
import { messageOf } from './errors.ts';
import { isInsideRoot, isUncOrDevicePath, realOrUndefined } from './paths.ts';

export interface GuardedTarget {
  readonly ok: true;
  /** 真实路径（realpath）；写入用它，避免符号链接歧义。 */
  readonly path: string;
  readonly exists: boolean;
}

export type Guarded = GuardedTarget | BundleFailure;

const pathFailure = (reason: string): BundleFailure =>
  bundleFailure(BUNDLE_ERROR_CODES.PATH, reason);
const notFound = (reason: string): BundleFailure =>
  bundleFailure(BUNDLE_ERROR_CODES.NOT_FOUND, reason);
const writeFailure = (reason: string): BundleFailure =>
  bundleFailure(BUNDLE_ERROR_CODES.WRITE, reason);

/**
 * realpath 成功不代表紧接着的 stat / lstat 还能成功：文件可能在两步之间被删掉。
 * 这里把这类错误折成 undefined，由调用方给出带码的失败结果，而不是让 ENOENT 逃出 handler。
 */
function statOrUndefined(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** 路径上是否有条目（不跟随符号链接；悬空链接也算存在）。 */
export function entryExists(path: string): boolean {
  return lstatOrUndefined(path) !== undefined;
}

/** 工坊导出目录：<dataDir>/humanlike-workshop/exports。 */
export function exportsRootOf(dataDir: string): string {
  return join(resolve(dataDir), WORKSHOP_DATA_NAMESPACE, 'exports');
}

/**
 * target 可能尚不存在：先 realpath 最近的存在祖先，再拼上剩余段。
 * 与壳 loader 的 realTargetInside 同一判据（两包独立，不互相 import）。
 */
export function realTargetInside(
  rootReal: string,
  target: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly existing: string } {
  let probe = resolve(target);
  const tail: string[] = [];
  for (;;) {
    const real = realOrUndefined(probe);
    if (real !== undefined) {
      const assembled = tail.length === 0 ? real : join(real, ...tail.reverse());
      return isInsideRoot(rootReal, assembled)
        ? { ok: true, path: assembled }
        : { ok: false, existing: probe };
    }
    const parent = dirname(probe);
    if (parent === probe) return { ok: false, existing: probe };
    tail.push(basename(probe));
    probe = parent;
  }
}

/**
 * 建出导出目录并核对它真的在数据目录内。
 * 顺序是「先守卫落点、再建目录、建后复核」：不能先 mkdir 再检查，
 * 那样目录可能已经在根外建好了。
 */
export function ensureExportsRoot(dataDir: string): Guarded {
  const dataAbs = resolve(dataDir);
  try {
    mkdirSync(dataAbs, { recursive: true });
  } catch (error) {
    return writeFailure(`数据目录不可建：${dataAbs}（${messageOf(error)}）`);
  }
  const dataReal = realOrUndefined(dataAbs);
  if (dataReal === undefined) return notFound(`数据目录不存在或不可读：${dataAbs}`);

  const root = exportsRootOf(dataAbs);
  const pre = realTargetInside(dataReal, root);
  if (!pre.ok) return pathFailure(`导出目录落点越出数据目录，拒绝创建：${root}`);
  try {
    mkdirSync(root, { recursive: true });
  } catch (error) {
    return writeFailure(`导出目录不可建：${root}（${messageOf(error)}）`);
  }
  const rootReal = realOrUndefined(root);
  if (rootReal === undefined) return notFound(`导出目录不存在或不可读：${root}`);
  if (!isInsideRoot(dataReal, rootReal)) {
    return pathFailure(`导出目录经符号链接指到数据目录之外，拒绝使用：${root}`);
  }
  return { ok: true, path: rootReal, exists: true };
}

/**
 * 建出草稿根并核对边界。
 * - 相对 / 缺省草稿根：先守卫落点，再建目录，建后复核必须仍在数据目录内；
 * - 用户明确给定的绝对草稿根：以自身为边界，不做数据目录检查。
 */
export function ensureDraftsRoot(paths: WorkshopPaths): Guarded {
  const draftsAbs = resolve(paths.draftsRoot);
  let dataReal: string | undefined;
  if (!paths.draftsRootIsUserAbsolute) {
    const dataAbs = resolve(paths.dataDir);
    try {
      mkdirSync(dataAbs, { recursive: true });
    } catch (error) {
      return writeFailure(`数据目录不可建：${dataAbs}（${messageOf(error)}）`);
    }
    dataReal = realOrUndefined(dataAbs);
    if (dataReal === undefined) return notFound(`数据目录不存在或不可读：${dataAbs}`);
    const pre = realTargetInside(dataReal, draftsAbs);
    if (!pre.ok) return pathFailure(`草稿根落点越出数据目录，拒绝创建：${draftsAbs}`);
  }

  try {
    mkdirSync(draftsAbs, { recursive: true });
  } catch (error) {
    return writeFailure(`草稿根不可建：${draftsAbs}（${messageOf(error)}）`);
  }
  const draftsReal = realOrUndefined(draftsAbs);
  if (draftsReal === undefined) return notFound(`草稿根不存在或不可读：${draftsAbs}`);
  if (dataReal !== undefined && !isInsideRoot(dataReal, draftsReal)) {
    return pathFailure(`草稿根经符号链接指到数据目录之外，拒绝写入：${draftsAbs}`);
  }
  return { ok: true, path: draftsReal, exists: true };
}

/** 读一个已存在的普通文件：边界是它必须落在的目录。 */
export function guardReadFile(target: string, boundary: string, what: string): Guarded {
  if (isUncOrDevicePath(target) || isUncOrDevicePath(boundary)) {
    return pathFailure(`不支持 UNC 或设备路径：${target}`);
  }
  const boundaryReal = realOrUndefined(resolve(boundary));
  if (boundaryReal === undefined) return notFound(`${what}所在目录不存在或不可读：${boundary}`);
  const targetReal = realOrUndefined(resolve(target));
  if (targetReal === undefined) return notFound(`${what}不存在或不可读：${target}`);
  if (!isInsideRoot(boundaryReal, targetReal)) {
    return pathFailure(`${what}经符号链接指向允许目录之外，拒绝读取：${target}`);
  }
  const stats = statOrUndefined(targetReal);
  if (stats === undefined) return notFound(`${what}在检查时消失或不可读：${target}`);
  if (!stats.isFile()) return pathFailure(`${what}不是普通文件：${target}`);
  return { ok: true, path: targetReal, exists: true };
}

/**
 * 守卫一个可写文件：目标（或它最近的已存在祖先）必须落在 root 之内。
 * 已存在的目标不能是符号链接，也不能是目录。
 */
export function guardWritableFile(target: string, root: string, what: string): Guarded {
  if (isUncOrDevicePath(target) || isUncOrDevicePath(root)) {
    return pathFailure(`不支持 UNC 或设备路径：${target}`);
  }
  const rootAbs = resolve(root);
  const targetAbs = resolve(target);
  if (!isInsideRoot(rootAbs, targetAbs)) {
    return pathFailure(`${what}越出允许目录，拒绝写入：${targetAbs}`);
  }
  const rootReal = realOrUndefined(rootAbs);
  if (rootReal === undefined) return notFound(`${what}所在目录不存在或不可读：${rootAbs}`);

  const existingReal = realOrUndefined(targetAbs);
  if (existingReal !== undefined) {
    const link = lstatOrUndefined(targetAbs);
    if (link === undefined) return notFound(`${what}在检查时消失或不可读：${targetAbs}`);
    if (link.isSymbolicLink()) {
      return pathFailure(`${what}是符号链接，拒绝写入：${targetAbs}`);
    }
    const stats = statOrUndefined(existingReal);
    if (stats === undefined) return notFound(`${what}在检查时消失或不可读：${targetAbs}`);
    if (!stats.isFile()) {
      return pathFailure(`${what}已存在但不是普通文件：${targetAbs}`);
    }
    if (!isInsideRoot(rootReal, existingReal)) {
      return pathFailure(`${what}经符号链接指向允许目录之外，拒绝写入：${targetAbs}`);
    }
    return { ok: true, path: existingReal, exists: true };
  }

  const inside = realTargetInside(rootReal, targetAbs);
  if (!inside.ok) {
    return pathFailure(`${what}落点越出允许目录，拒绝写入：${targetAbs}`);
  }
  return { ok: true, path: inside.path, exists: false };
}

/** 读 bundle 的路径：相对名按导出目录解析；绝对路径以父目录为边界。 */
export function resolveBundleReadPath(dataDir: string, raw: string): Guarded {
  const trimmed = raw.trim();
  if (trimmed === '') return pathFailure('bundle 路径不能为空');
  if (isUncOrDevicePath(trimmed)) return pathFailure(`不支持 UNC 或设备路径：${trimmed}`);

  if (isAbsolute(trimmed)) {
    const target = resolve(trimmed);
    return guardReadFile(target, dirname(target), 'bundle 文件');
  }

  const exportsRoot = exportsRootOf(dataDir);
  const target = resolve(exportsRoot, trimmed);
  if (!isInsideRoot(resolve(exportsRoot), target)) {
    return pathFailure(`bundle 路径越出导出目录，拒绝读取：${trimmed}`);
  }
  // 边界用数据目录：导出根自己可能是指向外部的 junction（写入侧已经这样拒）。
  return guardReadFile(target, dataDir, 'bundle 文件');
}

/**
 * 导入目标草稿：必须是草稿根下的相对路径；已存在时只接受目录，且真实路径不能越出草稿根。
 */
export function guardImportTarget(draftsRoot: string, name: string): Guarded {
  const trimmed = name.trim();
  if (trimmed === '') return pathFailure('导入的草稿名不能为空');
  if (isUncOrDevicePath(trimmed)) return pathFailure(`不支持 UNC 或设备路径：${trimmed}`);
  if (isAbsolute(trimmed)) {
    return pathFailure(`导入目标必须是草稿根下的相对路径，不接受绝对路径：${trimmed}`);
  }

  const rootAbs = resolve(draftsRoot);
  const targetAbs = resolve(rootAbs, trimmed);
  if (!isInsideRoot(rootAbs, targetAbs)) {
    return pathFailure(`导入目标越出草稿根，拒绝写入：${trimmed}`);
  }
  if (targetAbs === rootAbs) {
    return pathFailure(`导入目标不能是草稿根本身：${trimmed}`);
  }
  const rootReal = realOrUndefined(rootAbs);
  if (rootReal === undefined) return notFound(`草稿根不存在或不可读：${rootAbs}`);

  const existingReal = realOrUndefined(targetAbs);
  if (existingReal !== undefined) {
    if (!isInsideRoot(rootReal, existingReal)) {
      return pathFailure(`导入目标经符号链接指向草稿根之外，拒绝写入：${targetAbs}`);
    }
    const stats = statOrUndefined(existingReal);
    if (stats === undefined) return notFound(`导入目标在检查时消失或不可读：${targetAbs}`);
    if (!stats.isDirectory()) {
      return pathFailure(`导入目标已存在但不是目录：${targetAbs}`);
    }
    return { ok: true, path: existingReal, exists: true };
  }

  const inside = realTargetInside(rootReal, targetAbs);
  if (!inside.ok) return pathFailure(`导入目标落点越出草稿根，拒绝写入：${targetAbs}`);
  return { ok: true, path: inside.path, exists: false };
}

/**
 * 建出目标的父目录（只在 root 以内）并复核真实路径。
 * 目标本身已存在时父目录必然存在，直接返回。
 */
export function ensureParentInside(target: GuardedTarget, root: string): BundleFailure | undefined {
  const parent = dirname(target.path);
  if (realOrUndefined(parent) !== undefined) return undefined;
  try {
    mkdirSync(parent, { recursive: true });
  } catch (error) {
    return writeFailure(`目标目录不可建：${parent}（${messageOf(error)}）`);
  }
  const rootReal = realOrUndefined(resolve(root));
  const parentReal = realOrUndefined(parent);
  if (rootReal === undefined || parentReal === undefined || !isInsideRoot(rootReal, parentReal)) {
    return pathFailure(`目标目录经符号链接指到允许目录之外，拒绝写入：${parent}`);
  }
  return undefined;
}

/**
 * target 是否仍落在 root 之内（含相等）。导入换入前用它复核目标与 staging，
 * 不只是建目录时查一次。target 可能尚不存在：按最近的存在祖先判。
 */
export function isSameOrInside(root: string, target: string): boolean {
  const rootReal = realOrUndefined(resolve(root));
  if (rootReal === undefined) return false;
  return realTargetInside(rootReal, target).ok;
}

/**
 * 回收本次调用新建的空目录：从 start 往上删到 stop（不含 stop）。
 * 目录非空或删除失败就停下，绝不删别人的内容；用于「拒绝路径不留空目录」。
 */
export function pruneEmptyDirs(start: string, stop: string): void {
  const boundary = realOrUndefined(resolve(stop)) ?? resolve(stop);
  let current = resolve(start);
  while (current !== boundary && isInsideRoot(boundary, current)) {
    try {
      rmdirSync(current);
    } catch {
      return;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function cleanupTemp(path: string): void {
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
 *
 * 导出与打包共用这一份，不各写一遍。
 */
export function writeAtomically(
  target: string,
  text: string,
  overwrite: boolean,
): BundleFailure | undefined {
  const temp = join(dirname(target), `.${basename(target)}.tmp-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    return writeFailure(`写目标文件失败：${messageOf(error)}`);
  }
  try {
    if (!overwrite && entryExists(target)) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.TARGET,
        `目标文件在写入前出现了：${target}；要覆盖请显式传 overwrite: true`,
      );
    }
    renameSync(temp, target);
    return undefined;
  } catch (error) {
    return writeFailure(`写目标文件失败：${messageOf(error)}`);
  } finally {
    cleanupTemp(temp);
  }
}
