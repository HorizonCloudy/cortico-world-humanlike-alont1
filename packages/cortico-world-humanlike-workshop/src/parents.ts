/**
 * 父包查找（#62）：只走显式来源，不猜、不静默取第一个。
 *
 * 允许的来源（契约硬约束一）：
 * - 显式 allowedRoots：用户配置的目录白名单，每个根下按 `<root>/<父包 id>/` 找包目录，
 *   也接受根本身就是一个包目录，以及根下直接的 .json 单文件包；
 * - 用户导入的 bundle：显式 parentBundle（路径）或已导入的草稿 parentDraft；
 * - 壳物化到共享 dataDir 的包：文档化默认 `<dataDir>/humanlike-remake/packs`
 *   （壳的 packsRoot 可配置而工坊看不到壳配置；配了别的目录就把那里加进 allowedRoots）。
 *
 * 同一 id 有多个候选时列候选并要求显式选择（parentVersion 精确 semver 或 parentPath）；
 * 解析不到就报「父包来源不可达」并给导入办法，绝不猜。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { PACK_ID_PATTERN, SEMVER_PATTERN, validatePack } from 'humanlike-playbook-schema'
import type { PackFile, Playbook } from 'humanlike-playbook-schema'
import {
  BUNDLE_ERROR_CODES,
  MAX_BUNDLE_BYTES,
  buildBundle,
  bundleFailure,
  bundleFiles,
  parseBundle,
  type BundleFailure,
} from './bundle.ts'
import { resolveBundleReadPath } from './bundle-files.ts'
import { readDraft } from './draft.ts'
import { messageOf } from './errors.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { readPackMeta, type PackMeta } from './pack-meta.ts'
import { isInsideRoot, isUncOrDevicePath, realOrUndefined } from './paths.ts'

/** 父包候选从哪来：回执里原样显示，选择时也按它区分。 */
export type ParentSource = 'allowed-root' | 'data-default' | 'bundle' | 'draft'

export const PARENT_SOURCE_LABELS: Record<ParentSource, string> = {
  'allowed-root': 'allowedRoots',
  'data-default': '数据目录默认包根',
  bundle: 'bundle 文件',
  draft: '草稿',
}

/** 一个已通过共享校验器的父包候选。 */
export interface ParentCandidate {
  readonly id: string
  readonly version: string
  readonly source: ParentSource
  /** 包目录或 bundle 文件的真实路径。 */
  readonly path: string
  readonly files: readonly PackFile[]
  readonly playbook: Playbook
  readonly meta: PackMeta
  /** 内容清单摘要（bundle 用自己的清单哈希；目录用同一份 buildBundle 算出）。 */
  readonly digest: string
}

/** 一个同 id 但读不出 / 校验不过的来源：列出来说明原因，不静默丢掉。 */
export interface ParentRejected {
  readonly source: ParentSource
  readonly path: string
  readonly reason: string
}

export interface ParentLookupReport {
  /** 实际查找过的根与显式来源。 */
  readonly searched: readonly string[]
  readonly candidates: readonly ParentCandidate[]
  readonly rejected: readonly ParentRejected[]
}

export type ParentLookup =
  | { readonly ok: true; readonly candidate: ParentCandidate; readonly report: ParentLookupReport }
  | { readonly ok: false; readonly reason: string; readonly report: ParentLookupReport }

export interface ParentLookupOptions {
  readonly dataDir: string
  readonly allowedRoots: readonly string[]
  /** 要查找的父包 id。 */
  readonly parentId: string
  /** 只接受精确 semver；由调用方先给用户回执，这里再核一次。 */
  readonly parentVersion?: string
  /** 候选真实路径（回执里列出的那个）；用于同 id 同版本时消歧。 */
  readonly parentPath?: string
  /** 单文件包路径：相对路径按导出目录解析，绝对路径视为用户明确给定。 */
  readonly parentBundle?: string
  /** 已导入的草稿名（草稿根下的相对路径）。 */
  readonly parentDraft?: string
  /** parentDraft 用；没有草稿根时不能给 parentDraft。 */
  readonly draftsRoot?: string
  readonly signal?: AbortSignal
}

/** 候选的一行回执：id@version [来源] 路径。 */
export function parentCandidateLabel(candidate: ParentCandidate): string {
  return `${candidate.id}@${candidate.version} [${PARENT_SOURCE_LABELS[candidate.source]}] ${candidate.path}`
}

const flatten = (files: readonly PackFile[]): PackFile[] => [...files]

type CandidateRead =
  | { readonly ok: true; readonly candidate: ParentCandidate }
  | { readonly ok: false; readonly rejected: ParentRejected }

/** 一组包文件 → 候选：共享校验器 + 元信息 + 内容摘要，三者都从同一份文件算。 */
function candidateFromFiles(
  files: readonly PackFile[],
  source: ParentSource,
  path: string,
): CandidateRead {
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!validation.ok) {
    return {
      ok: false,
      rejected: {
        source,
        path,
        reason: `包校验失败（${validation.issues.length} 处）：${validation.issues
          .slice(0, 3)
          .map((issue) => `${issue.code}${issue.file === undefined ? '' : ` ${issue.file}`}：${issue.message}`)
          .join('；')}${validation.issues.length > 3 ? '…' : ''}`,
      },
    }
  }
  const meta = readPackMeta(files)
  return {
    ok: true,
    candidate: {
      id: validation.playbook.id,
      version: validation.playbook.version,
      source,
      path,
      files: flatten(files),
      playbook: validation.playbook,
      meta,
      digest: buildBundle(files, validation.playbook, meta).manifest.digest,
    },
  }
}

/** 读一个包目录（绝对路径）：readDraft 以它自身为边界，逐项 realpath 守卫。 */
function candidateFromDir(dir: string, source: ParentSource): CandidateRead | undefined {
  const real = realOrUndefined(dir)
  if (real === undefined) return undefined;
  const read = readDraft(real, real)
  if (!read.ok) {
    return {
      ok: false,
      rejected: { source, path: real, reason: `目录不可读：[${read.code}] ${read.reason}` },
    }
  }
  return candidateFromFiles(read.files, source, real)
}

/**
 * 读一个单文件包（路径已经过守卫）：先核大小，再解析、共享校验。
 * strict=false 用于目录扫描：同一目录里无关的 .json 静默忽略，
 * 只有「看起来是单文件包」的坏文件才列进 rejected，避免把整个临时目录的杂项都报出来。
 */
function candidateFromBundle(path: string, source: ParentSource, strict = true): CandidateRead | undefined {
  let text: string
  try {
    const size = statSync(path).size
    if (size > MAX_BUNDLE_BYTES) {
      return strict
        ? { ok: false, rejected: { source, path, reason: `bundle 有 ${size} 字节，超过 ${MAX_BUNDLE_BYTES} 字节上限` } }
        : undefined
    }
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { ok: false, rejected: { source, path, reason: `bundle 不可读：${messageOf(error)}` } }
  }
  const parsed = parseBundle(text)
  if (!parsed.ok) {
    const noise =
      parsed.code === BUNDLE_ERROR_CODES.FORMAT || parsed.code === BUNDLE_ERROR_CODES.JSON
    if (!strict && noise) return undefined
    return { ok: false, rejected: { source, path, reason: `[${parsed.code}] ${parsed.reason}` } }
  }
  return candidateFromFiles(bundleFiles(parsed.bundle), source, path)
}

const isJsonFile = (name: string): boolean => name.toLowerCase().endsWith('.json')

/** 一个根下的条目数上限：防止误把巨大的目录当包根扫。 */
const MAX_ROOT_ENTRIES = 200

/** 扫一个根：`<root>/<id>/` 包目录、根本身是包、根下直接的 .json 单文件包。 */
function scanRoot(
  root: string,
  source: ParentSource,
  parentId: string,
  report: { candidates: ParentCandidate[]; rejected: ParentRejected[] },
  seen: Set<string>,
): void {
  const real = realOrUndefined(root)
  if (real === undefined) return

  const add = (read: CandidateRead | undefined): void => {
    if (read === undefined) return
    if (!read.ok) {
      report.rejected.push(read.rejected)
      return
    }
    if (read.candidate.id !== parentId) return
    if (seen.has(read.candidate.path)) return
    seen.add(read.candidate.path)
    report.candidates.push(read.candidate)
  }

  // 根本身就是一个包目录（只认包根有 playbook.yaml 的目录：不把任意目录当包递归读）。
  if (existsSync(join(real, 'playbook.yaml'))) add(candidateFromDir(real, source))
  // <root>/<id>/：子目录的真实路径必须还在这个根里，junction 指出去的一律不收。
  const child = join(real, parentId)
  const childReal = realOrUndefined(child)
  if (childReal !== undefined && isInsideRoot(real, childReal)) {
    add(candidateFromDir(child, source))
  }

  let entries: string[]
  try {
    entries = readdirSync(real).sort()
  } catch {
    return
  }
  for (const name of entries.slice(0, MAX_ROOT_ENTRIES)) {
    if (!isJsonFile(name)) continue
    const file = join(real, name)
    const fileReal = realOrUndefined(file)
    if (fileReal === undefined || !isInsideRoot(real, fileReal)) continue
    add(candidateFromBundle(fileReal, source, false))
  }
}

const unreachableReason = (
  options: ParentLookupOptions,
  report: ParentLookupReport,
): string => {
  const wanted = options.parentVersion === undefined ? options.parentId : `${options.parentId}@${options.parentVersion}`;
  const lines = [`父包来源不可达：没有找到 ${wanted}。`]
  if (report.candidates.length > 0) {
    lines.push('同名 id 的现有候选（版本不同）：')
    for (const candidate of report.candidates) lines.push(`  - ${parentCandidateLabel(candidate)}`)
  }
  lines.push(
    report.searched.length === 0
      ? '已查找：无（没有显式来源）。'
      : `已查找：${report.searched.join('；')}。`,
  )
  for (const rejected of report.rejected) {
    lines.push(`  读不出：${rejected.path}（${rejected.reason}）`)
  }
  lines.push(
    '导入办法：',
    '  1) 用 workshop_import 导入父包的单文件包，再用 parentDraft=<草稿名> 指定它；',
    '  2) 把父包所在目录加进 worlds.humanlike-workshop.allowedRoots（或本次直接放进已配置的目录）；',
    '  3) 内置包：把壳的 packs 目录加进 allowedRoots（壳不会把 packsRoot 配置暴露给工坊）；',
    '  4) 或者直接传 parentBundle=<单文件包路径>。',
  )
  return lines.join('\n')
}

const ambiguousReason = (candidates: readonly ParentCandidate[], parentId: string): string => {
  const lines = [
    `父包 ${parentId} 有 ${candidates.length} 个候选，必须显式选择（不静默取第一个）：`,
  ]
  candidates.forEach((candidate, index) => {
    lines.push(`  ${index + 1}. ${parentCandidateLabel(candidate)}`)
  })
  lines.push(
    '用 parentVersion=<精确 semver> 选版本；版本也相同就再给 parentPath=<上面某个路径>。',
  )
  return lines.join('\n')
}

/**
 * 查找父包。显式来源全部先收集，再按 id / 版本 / 路径过滤，最后要求唯一候选。
 * parentVersion 不是精确 semver 时直接失败：区间永远不猜。
 */
export function lookupParent(options: ParentLookupOptions): ParentLookup {
  const report: {
    searched: string[]
    candidates: ParentCandidate[]
    rejected: ParentRejected[]
  } = { searched: [], candidates: [], rejected: [] }
  const seen = new Set<string>()

  // parentId 直接拼进路径：先按包 id 白名单挡掉 ../ 与绝对路径，再扫任何目录。
  if (!PACK_ID_PATTERN.test(options.parentId)) {
    return {
      ok: false,
      reason: `父包 id 不合法（只接受字母数字与 - _ .）：${options.parentId}`,
      report,
    }
  }
  if (options.parentVersion !== undefined && !SEMVER_PATTERN.test(options.parentVersion)) {
    return {
      ok: false,
      reason: `父包版本只接受精确 semver（如 1.2.3），不接受区间或标签：${options.parentVersion}`,
      report,
    }
  }
  if (options.signal?.aborted) {
    return { ok: false, reason: '已取消：宿主放弃了本次调用', report }
  }

  // 文档化默认：壳的用户包根（packsRoot 留空时的位置）。
  const dataRoot = join(resolve(options.dataDir), 'humanlike-remake', 'packs')
  report.searched.push(`${dataRoot}（数据目录默认包根）`)
  scanRoot(dataRoot, 'data-default', options.parentId, report, seen)

  const roots = [...new Set(options.allowedRoots.map((item) => resolve(item.trim())).filter((item) => item !== ''))]
  for (const root of roots) {
    report.searched.push(`${root}（allowedRoots）`)
    scanRoot(root, 'allowed-root', options.parentId, report, seen)
  }

  if (options.parentBundle !== undefined) {
    const guarded = resolveBundleReadPath(options.dataDir, options.parentBundle)
    if (!guarded.ok) {
      report.rejected.push({ source: 'bundle', path: options.parentBundle, reason: guarded.reason })
    } else {
      report.searched.push(`${guarded.path}（parentBundle）`)
      const read = candidateFromBundle(guarded.path, 'bundle')
      if (read === undefined) {
        report.rejected.push({ source: 'bundle', path: guarded.path, reason: '不是可读的单文件包' })
      } else if (!read.ok) {
        report.rejected.push(read.rejected)
      } else if (read.candidate.id === options.parentId && !seen.has(read.candidate.path)) {
        seen.add(read.candidate.path)
        report.candidates.push(read.candidate)
      }
    }
  }

  if (options.parentDraft !== undefined) {
    // parentDraft 说的是草稿根下的相对路径：绝对路径会让 readDraft 拿它自己当边界，读到根外。
    if (isAbsolute(options.parentDraft) || isUncOrDevicePath(options.parentDraft)) {
      report.rejected.push({
        source: 'draft',
        path: options.parentDraft,
        reason: 'parentDraft 只能是草稿根下的相对路径，不接受绝对路径或 UNC 路径',
      })
    } else if (options.draftsRoot === undefined) {
      report.rejected.push({
        source: 'draft',
        path: options.parentDraft,
        reason: '没有草稿根（工坊未启用），不能按草稿查找父包',
      })
    } else {
      const read = readDraft(options.draftsRoot, options.parentDraft, options.signal)
      if (!read.ok) {
        report.rejected.push({
          source: 'draft',
          path: options.parentDraft,
          reason: `[${read.code}] ${read.reason}`,
        })
      } else {
        const real = realOrUndefined(resolve(options.draftsRoot, options.parentDraft)) ?? options.parentDraft
        report.searched.push(`${real}（parentDraft）`)
        const candidate = candidateFromFiles(read.files, 'draft', real)
        if (!candidate.ok) report.rejected.push(candidate.rejected)
        else if (candidate.candidate.id === options.parentId && !seen.has(candidate.candidate.path)) {
          seen.add(candidate.candidate.path)
          report.candidates.push(candidate.candidate)
        }
      }
    }
  }

  const byVersion =
    options.parentVersion === undefined
      ? report.candidates
      : report.candidates.filter((candidate) => candidate.version === options.parentVersion)
  const selected =
    options.parentPath === undefined
      ? byVersion
      : byVersion.filter((candidate) => {
          const target = realOrUndefined(resolve(options.parentPath as string))
          if (target === undefined) return false
          return isInsideRoot(candidate.path, target) && isInsideRoot(target, candidate.path)
        })

  if (selected.length === 1) {
    const candidate = selected[0] as ParentCandidate
    return { ok: true, candidate, report }
  }
  if (selected.length === 0) {
    if (byVersion.length > 0) {
      return {
        ok: false,
        reason: `没有路径为 ${options.parentPath ?? ''} 的候选；现有候选：\n${ambiguousReason(byVersion, options.parentId)}`,
        report,
      }
    }
    return { ok: false, reason: unreachableReason(options, report), report }
  }
  return { ok: false, reason: ambiguousReason(selected, options.parentId), report }
}

/** 父包查找失败包成稳定的 bundle 错误码：来源找不到归 NOT_FOUND，歧义与选择不当归 SHAPE。 */
export function parentLookupFailure(reason: string, ambiguous: boolean): BundleFailure {
  return ambiguous
    ? bundleFailure(BUNDLE_ERROR_CODES.SHAPE, reason)
    : bundleFailure(BUNDLE_ERROR_CODES.NOT_FOUND, reason)
}
