/**
 * 导出 / 打包共用的管线：校验 → 署名 → 重校验 → 组 bundle → 解析目标。
 *
 * 两份工具曾经各抄一份，后来在「相对 out、空 out、错误措辞、out 的含义」上分叉。
 * 现在只有这一份：
 * - prepareBundle：与工具无关的包处理，动作名只影响文案（导出 / 打包）；
 * - resolveBundleTarget：目标解析与守卫，file 模式把 out 当文件路径，
 *   directory 模式把 out 当目录并用调用方给的固定文件名。
 *
 * 只写目标文件；不写设置、台账、待确认队列等运行时数据，也不写密钥。
 */
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { classifyFile, utf8Length, validatePack } from 'humanlike-playbook-schema'
import type { ModuleManifest, PackFile, Playbook } from 'humanlike-playbook-schema'
import {
  BUNDLE_ERROR_CODES,
  MAX_BUNDLE_BYTES,
  buildBundle,
  bundleFailure,
  bundleText,
  cancelledFailure,
  normalizeBundleFiles,
  undeclaredPackFiles,
  type Bundle,
  type BundleFailure,
} from './bundle.ts'
import {
  ensureExportsRoot,
  ensureParentInside,
  entryExists,
  exportsRootOf,
  guardWritableFile,
  pruneEmptyDirs,
} from './bundle-files.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { isUncOrDevicePath } from './paths.ts'
import { mergeCredits, readPackMeta, writePackMeta, type PackMeta } from './pack-meta.ts'

/* ── 无签名出口的闸 ─────────────────────────────────────────────── */

/** 混搭导出与 workshop_pack / workshop_export 共用的拒绝文案。 */
export const UNSIGNED_EXPORT_REFUSAL =
  '草稿含代码、脚本或界面文件，不能无签名导出。请到「开发者模式 → 签名」用「签名并打包」导出；还没配置签名密钥的，先在该页配置。'

/**
 * 无签名出口的判定：任一文件是 code / script / ui 类就拒绝。
 * binary / unknown 不归这道闸管（文案不该说它们「含代码」），交给校验器按 E_FILE_TYPE 拒。
 * verbatim 只读备份是豁免的只读出口，不走这里。
 */
export function unsignedExportRefusal(files: readonly PackFile[]): string | undefined {
  const reviewed: readonly string[] = ['code', 'script', 'ui']
  const hasReviewedFile = files.some((file) => reviewed.includes(classifyFile(file.path, file.text)))
  return hasReviewedFile ? UNSIGNED_EXPORT_REFUSAL : undefined
}

/* ── 包处理 ─────────────────────────────────────────────────────── */

export interface PrepareBundleOptions {
  readonly files: readonly PackFile[]
  /** 制作者身份；空字符串表示没填，明确拒绝而不是编造。 */
  readonly author: string
  /** 文案里的动作名：导出 / 打包。 */
  readonly action: string
  readonly signal?: AbortSignal
}

export interface PreparedBundle {
  /** 已写进 author / credits 的文件集合。 */
  readonly files: readonly PackFile[]
  readonly playbook: Playbook
  readonly modules: readonly ModuleManifest[]
  readonly bundle: Bundle
  readonly text: string
  readonly bytes: number
  readonly author: string
  readonly meta: PackMeta
}

export type PrepareBundleResult =
  | { readonly ok: true; readonly prepared: PreparedBundle }
  | BundleFailure

/**
 * 归一化 → 共享校验 → 未引用文件检查 → 写署名 → 重校验 → 组 bundle。
 * 方言由包根清单决定，这里不传任何用例语法开关。
 */
export function prepareBundle(options: PrepareBundleOptions): PrepareBundleResult {
  if (options.signal?.aborted) return cancelledFailure()

  const author = options.author.trim()
  if (author === '') {
    return bundleFailure(
      BUNDLE_ERROR_CODES.AUTHOR,
      `作者未填写：请在 worlds.humanlike-workshop.author 填你的 GitHub / FFA handle 后再${options.action}（不编造一个名字）`,
    )
  }

  const normalized = normalizeBundleFiles(options.files)
  if (!normalized.ok) return normalized

  const validation = validatePack(
    { files: normalized.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  )
  if (!validation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `包校验失败（${validation.issues.length} 处），拒绝${options.action}`,
      validation.issues,
    )
  }

  const undeclared = undeclaredPackFiles(normalized.files, validation.playbook, validation.modules)
  if (undeclared.length > 0) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `包里有 ${undeclared.length} 个未被清单引用的文件（运行时数据或杂项不该打进包）：${undeclared.join('、')}`,
      [],
    )
  }

  if (options.signal?.aborted) return cancelledFailure()

  const sourceMeta = readPackMeta(normalized.files)
  const credits = mergeCredits(author, sourceMeta)
  const attributed = writePackMeta(normalized.files, { author, credits })
  if (!attributed.ok) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `写包根元信息失败：${attributed.reason}`)
  }

  // 改写后再校验一次：不假设「只是加了两行」就一定合法。
  const revalidation = validatePack(
    { files: attributed.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  )
  if (!revalidation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `写入作者信息后包校验失败（${revalidation.issues.length} 处），拒绝${options.action}`,
      revalidation.issues,
    )
  }

  const meta = readPackMeta(attributed.files)
  const bundle = buildBundle(attributed.files, revalidation.playbook, meta)
  const text = bundleText(bundle)
  const bytes = utf8Length(text)
  if (bytes > MAX_BUNDLE_BYTES) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.LIMIT,
      `${options.action}的包文件有 ${bytes} 字节，超过 ${MAX_BUNDLE_BYTES} 字节上限`,
    )
  }

  return {
    ok: true,
    prepared: {
      files: attributed.files,
      playbook: revalidation.playbook,
      modules: revalidation.modules,
      bundle,
      text,
      bytes,
      author,
      meta,
    },
  }
}

/* ── 目标解析 ───────────────────────────────────────────────────── */

/** file：out 是文件路径；directory：out 是目录，文件用 fileName。 */
export type BundleTargetMode = 'file' | 'directory'

export interface BundleTargetOptions {
  readonly dataDir: string
  /** 调用方给的 out；directory 模式允许空字符串（= 导出目录）。 */
  readonly out: string
  readonly mode: BundleTargetMode
  /** directory 模式的固定文件名。 */
  readonly fileName?: string
  readonly overwrite: boolean
  /** 错误文案里的名字：导出文件 / 分发文件。 */
  readonly label: string
}

export interface BundleTarget {
  readonly ok: true
  /** 真实路径；写入用它，避免符号链接歧义。 */
  readonly path: string
  /** 允许写入的边界目录。 */
  readonly root: string
  /** 是否相对路径（落在工坊导出目录下）。 */
  readonly relative: boolean
  /** 失败收尾：回收本次调用新建的空目录，再原样返回失败。 */
  fail(failure: BundleFailure): BundleFailure
}

export type BundleTargetResult = BundleTarget | BundleFailure

/**
 * 解析 out 并守卫落点：
 * - 相对（或空）out：落在工坊导出目录下，相对路径先建目录再复核；
 * - 绝对 out：用户明确给定的位置，file 模式以父目录为边界、directory 模式以目录自身
 *   为边界（必须已存在），不替用户建目录。
 * 目标已存在且没有 overwrite 时拒绝。
 */
export function resolveBundleTarget(options: BundleTargetOptions): BundleTargetResult {
  const out = options.out.trim()
  if (options.mode === 'file' && out === '') {
    return bundleFailure(BUNDLE_ERROR_CODES.PATH, 'out 不能为空')
  }
  // POSIX 上 UNC 形状不是绝对路径，会被当成带反斜杠的普通文件名收下：先按原样拒。
  if (isUncOrDevicePath(out)) {
    return bundleFailure(BUNDLE_ERROR_CODES.PATH, `不支持 UNC 或设备路径：${out}`)
  }
  const relative = out === '' || !isAbsolute(out)
  const existsFailure = (path: string): BundleFailure =>
    bundleFailure(
      BUNDLE_ERROR_CODES.TARGET,
      `${options.label}已存在：${path}；要覆盖请显式传 overwrite: true`,
    )

  if (!relative) {
    const root = options.mode === 'directory' ? resolve(out) : dirname(resolve(out))
    const target = options.mode === 'directory' ? join(root, options.fileName ?? '') : resolve(out)
    const guarded = guardWritableFile(target, root, options.label)
    if (!guarded.ok) return guarded
    if (guarded.exists && !options.overwrite) return existsFailure(guarded.path)
    return {
      ok: true,
      path: guarded.path,
      root,
      relative: false,
      fail: (failure) => failure,
    }
  }

  const exportsPath = exportsRootOf(options.dataDir)
  const exportsExisted = entryExists(exportsPath)
  const exportsRoot = ensureExportsRoot(options.dataDir)
  if (!exportsRoot.ok) return exportsRoot
  const root = exportsRoot.path
  const targetDir =
    options.mode === 'directory' ? resolve(root, out) : dirname(resolve(root, out))
  const target =
    options.mode === 'directory' ? join(targetDir, options.fileName ?? '') : resolve(root, out)
  const targetDirExisted = entryExists(targetDir)

  // 拒绝路径不留空目录：这次调用建出的子目录 / 导出目录在失败时回收。
  const fail = (failure: BundleFailure): BundleFailure => {
    if (!targetDirExisted) pruneEmptyDirs(targetDir, resolve(options.dataDir))
    if (!exportsExisted) pruneEmptyDirs(root, resolve(options.dataDir))
    return failure
  }

  const guarded = guardWritableFile(target, root, options.label)
  if (!guarded.ok) return fail(guarded)
  if (guarded.exists && !options.overwrite) return fail(existsFailure(guarded.path))

  const parentProblem = ensureParentInside(guarded, root)
  if (parentProblem !== undefined) return fail(parentProblem)

  return { ok: true, path: guarded.path, root, relative: true, fail }
}
