/**
 * 派生、对比、更新与展开（#62）。
 *
 * 四个动作都只做纯数据加工，不执行父包或派生包里的任何代码：
 * - derive：从父包生成派生草稿；写派生记录，credits 固定致谢在前、只追加去重；
 * - diff：派生包与父包（当前版本）逐文件对比；能拿到派生时的基线版本就做三方判定，
 *   拿不到就明确降级，不假装知道谁改了什么；
 * - update：三方合并上游更新；同文件冲突必须显式报告，绝不自动覆盖；
 * - expand：去掉派生记录、换成独立包 id，产出一个不依赖父包的成品单文件包。
 *
 * 许可与 credits 只记录事实：任何回执都不写「已获授权」。
 * 签名：工坊没有可用的密钥来源，所以 expand 只产出纯数据成品；含 code / scripts / ui
 * 的派生包会被明确拒绝（壳拒装未签名代码包，ADR 0006），不假装签过。
 */
import { parse } from 'yaml'
import { statSync } from 'node:fs'
import {
  PACK_ID_PATTERN,
  SEMVER_PATTERN,
  isRecord,
  listOf,
  validatePack,
  type DerivationRecord,
  type PackFile,
  type Playbook,
} from 'humanlike-playbook-schema'
import {
  BUNDLE_ERROR_CODES,
  bundleFailure,
  cancelledFailure,
  compareCodePoints,
  type BundleFailure,
} from './bundle.ts'
import type { WorkshopPaths } from './config.ts'
import {
  creditsProblem,
  licenseWarnings,
  readDerivationRecord,
  writeDerivationRecord,
  writePackIdentity,
} from './derivation.ts'
import { writeDraft } from './draft-write.ts'
import { exportPack } from './export.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { ROOT_FILE_PATH, mergeCredits, readPackMeta, writePackMeta, type PackMeta } from './pack-meta.ts'
import {
  lookupParent,
  parentCandidateLabel,
  type ParentCandidate,
  type ParentLookupReport,
} from './parents.ts'
import { packFileName } from './pack.ts'

/* ── 公共上下文 ────────────────────────────────────────────────── */

/** 父包来源选择：版本 / 路径 / 显式 bundle / 草稿，用于同 id 多候选时消歧。 */
export interface ParentSelector {
  readonly parentVersion?: string
  readonly parentPath?: string
  readonly parentBundle?: string
  readonly parentDraft?: string
}

/** 带父包 id 的选择（derive 用）。 */
export interface ParentSelection extends ParentSelector {
  readonly parent: string
}

export interface DerivationContext {
  readonly paths: WorkshopPaths
  readonly allowedRoots: readonly string[]
  /** 本次制作者身份；空字符串表示没填，写包前明确拒绝。 */
  readonly author: string
  readonly signal?: AbortSignal
}

type ResolvedParent =
  | { readonly ok: true; readonly parent: ParentCandidate; readonly report: ParentLookupReport }
  | { readonly ok: false; readonly failure: BundleFailure }

/**
 * 按显式来源查父包。失败时把候选与查找过的根一并带上：
 * 调用方只需要原样回传，不再自己拼一份提示。
 */
function resolveParent(selection: ParentSelection, context: DerivationContext): ResolvedParent {
  const lookup = lookupParent({
    dataDir: context.paths.dataDir,
    allowedRoots: context.allowedRoots,
    parentId: selection.parent,
    ...(selection.parentVersion === undefined ? {} : { parentVersion: selection.parentVersion }),
    ...(selection.parentPath === undefined ? {} : { parentPath: selection.parentPath }),
    ...(selection.parentBundle === undefined ? {} : { parentBundle: selection.parentBundle }),
    ...(selection.parentDraft === undefined ? {} : { parentDraft: selection.parentDraft }),
    draftsRoot: context.paths.draftsRoot,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
  if (!lookup.ok) {
    const ambiguous = lookup.report.candidates.length > 1
    return {
      ok: false,
      failure: bundleFailure(
        ambiguous ? BUNDLE_ERROR_CODES.SHAPE : BUNDLE_ERROR_CODES.NOT_FOUND,
        lookup.reason,
      ),
    }
  }
  return { ok: true, parent: lookup.candidate, report: lookup.report }
}

/** 父包元信息快照：只记录事实；没有声明的字段不出现。 */
function parentSnapshot(parent: ParentCandidate): DerivationRecord['parent'] {
  const meta = parent.meta
  const credits = listOf(meta.credits)
  return {
    id: parent.id,
    version: parent.version,
    digest: parent.digest,
    ...(meta.author === undefined ? {} : { author: meta.author }),
    ...(credits.length === 0 ? {} : { credits }),
    ...(meta.license === undefined ? {} : { license: meta.license }),
    ...(meta.homepage === undefined ? {} : { homepage: meta.homepage }),
  }
}

/** 父包身份 + 快照 + 一句来源说明；note 由工具生成，同一父包永远同一段文本。 */
function noteFor(parent: ParentCandidate): string {
  return `派生自 ${parent.id}@${parent.version}（来源：${parentCandidateLabel(parent)}）。credits 只追加去重，不删除来源致谢；许可以父包声明为准。`
}

function derivedRecordOf(parent: ParentCandidate): DerivationRecord {
  return {
    formatVersion: 1,
    parent: parentSnapshot(parent),
    note: noteFor(parent),
  }
}

/** 未签名的纯数据成品说明：不冒充签过名。 */
const UNSIGNED_NOTE =
  '未签名：纯数据包不需要签名；工坊没有可用的签名密钥来源，所以不产出签名，也不写任何密钥。'

/* ── derive ───────────────────────────────────────────────────── */

export interface DeriveOptions extends ParentSelection {
  readonly context: DerivationContext
  /** 派生包自己的 id；省略 = `<父包 id>-derived`。必须与父包不同。 */
  readonly id?: string
  /** 派生包版本；省略 0.1.0。 */
  readonly version?: string
  /** 草稿名（草稿根下的相对路径）；省略 = 派生包 id。 */
  readonly name?: string
  readonly overwrite: boolean
}

export interface DeriveSuccess {
  readonly ok: true
  readonly id: string
  readonly version: string
  /** 落盘的草稿真实路径。 */
  readonly draft: string
  readonly parent: ParentCandidate
  readonly record: DerivationRecord
  readonly credits: readonly string[]
  /** 许可与来源事实（含警告）；永远没有「已获授权」。 */
  readonly warnings: readonly string[]
}

export type DeriveResult = DeriveSuccess | BundleFailure

const authorFailure = (): BundleFailure =>
  bundleFailure(
    BUNDLE_ERROR_CODES.AUTHOR,
    '作者未填写：请在 worlds.humanlike-workshop.author 填你的 GitHub / FFA handle 后再派生（不编造一个名字）',
  )

/** 派生包 id：必须合法且与父包不同；同 id 会被壳的替换/升级规则接管。 */
function independentId(proposed: string, parentId: string): string | undefined {
  const id = proposed.trim()
  if (id === parentId) return undefined
  if (!PACK_ID_PATTERN.test(id)) return undefined
  return id
}

/** 从父包生成派生草稿：拷贝全部文件，只改身份字段、元信息与派生记录。 */
export function derivePack(options: DeriveOptions): DeriveResult {
  const context = options.context
  if (context.signal?.aborted) return cancelledFailure()
  const author = context.author.trim()
  if (author === '') return authorFailure()

  const resolved = resolveParent({ ...options, parent: options.parent.trim() }, context)
  if (!resolved.ok) return resolved.failure
  const parent = resolved.parent

  const id = independentId(options.id ?? `${parent.id}-derived`, parent.id)
  if (id === undefined) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.SHAPE,
      `派生包必须用独立包 id（且符合小写字母、数字、点、下划线、连字符规则）：` +
        `${(options.id ?? `${parent.id}-derived`).trim()} 与父包 ${parent.id} 相同或不合法。` +
        '同 id 会被壳的替换/升级规则接管，不写同 id。',
    )
  }
  const version = (options.version ?? '0.1.0').trim()
  if (!SEMVER_PATTERN.test(version)) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `派生包版本必须是 semver：${version}`)
  }

  const credits = mergeCredits(author, parent.meta)
  const creditProblem = creditsProblem(credits)
  if (creditProblem !== undefined) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, creditProblem)

  const record = derivedRecordOf(parent)
  let files: readonly PackFile[] = parent.files
  const identity = writePackIdentity(files, id, version)
  if (!identity.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, identity.reason)
  files = identity.files
  const metaWrite = writePackMeta(files, { author, credits })
  if (!metaWrite.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `写包根元信息失败：${metaWrite.reason}`)
  files = metaWrite.files
  const recordWrite = writeDerivationRecord(files, record)
  if (!recordWrite.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, recordWrite.reason)
  files = recordWrite.files

  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!validation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `派生草稿校验失败（${validation.issues.length} 处），拒绝写入`,
      validation.issues,
    )
  }

  const name = (options.name ?? id).trim()
  const written = writeDraft({
    paths: context.paths,
    name,
    files,
    overwrite: options.overwrite,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
  if (!written.ok) return written

  return {
    ok: true,
    id,
    version,
    draft: written.path,
    parent,
    record,
    credits,
    warnings: licenseWarnings(parent.meta),
  }
}

/* ── diff ─────────────────────────────────────────────────────── */

export type FileDiffStatus = 'added' | 'removed' | 'changed' | 'unchanged'

export interface FileDiff {
  readonly path: string
  /** 派生包相对父包的状态。 */
  readonly status: FileDiffStatus
  /** 派生包与父包都相对基线改过，且结果不同。 */
  readonly conflict: boolean
  readonly reason?: string
}

export interface DiffOptions extends ParentSelector {
  /** 派生包文件（草稿或调用方给的文件集合）。 */
  readonly files: readonly PackFile[]
  readonly context: DerivationContext
}

export interface DiffSuccess {
  readonly ok: true
  readonly child: { readonly id: string; readonly version: string }
  readonly record: DerivationRecord
  readonly parent: ParentCandidate
  /** 派生时记录的基线版本是否还能拿到。 */
  readonly baseAvailable: boolean
  readonly baseVersion: string
  readonly baseReason?: string
  readonly entries: readonly FileDiff[]
  readonly conflicts: readonly FileDiff[]
}

export type DiffResult = DiffSuccess | BundleFailure

const fileMap = (files: readonly PackFile[]): Map<string, string> =>
  new Map(files.map((file) => [file.path, file.text] as const))

/**
 * 对比用的文件表：根清单去掉派生工具自己管理的字段（id / version / author / credits /
 * derived），否则「换了身份字段」会被误判成派生包改过根清单。
 */
function comparableMap(files: readonly PackFile[]): Map<string, string> {
  const map = fileMap(files)
  const root = rootObject(files)
  if (root !== undefined) map.set(ROOT_FILE_PATH, rootWithoutManaged(root))
  return map
}

const sortedUnion = (...maps: ReadonlyArray<Map<string, string>>): string[] => {
  const paths = new Set<string>()
  for (const map of maps) for (const path of map.keys()) paths.add(path)
  return [...paths].sort(compareCodePoints)
}

/**
 * 三方判定：
 * - 基线存在：派生包与父包都相对基线改过、且结果不同 → 冲突；
 * - 基线不存在（新文件）：两边都新增了同名文件且内容不同 → 冲突。
 */
function judge(
  path: string,
  base: string | undefined,
  child: string | undefined,
  parent: string | undefined,
  baseAvailable: boolean,
): FileDiff {
  const status: FileDiffStatus =
    child === parent
      ? 'unchanged'
      : parent === undefined
        ? 'added'
        : child === undefined
          ? 'removed'
          : 'changed'
  if (!baseAvailable) return { path, status, conflict: false }
  const childChanged = child !== base
  const parentChanged = parent !== base
  if (childChanged && parentChanged && child !== parent) {
    return {
      path,
      status,
      conflict: true,
      reason:
        base === undefined
          ? '派生包与父包都新增了这个文件，内容不同'
          : child === undefined
            ? '派生包删除了它，父包又改过它'
            : parent === undefined
              ? '父包删除了它，派生包又改过它'
              : '派生包与父包都改过它，内容不同',
    }
  }
  return { path, status, conflict: false }
}

/** 读派生包自己的身份与记录；不是派生包就失败。 */
function childRecord(
  files: readonly PackFile[],
): { readonly ok: true; readonly record: DerivationRecord; readonly playbook: Playbook } | { readonly ok: false; readonly failure: BundleFailure } {
  const read = readDerivationRecord(files)
  if (read.kind === 'absent') {
    return {
      ok: false,
      failure: bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        '不是派生包：包根清单没有 derived 记录；先用 workshop_derive 从父包派生。',
      ),
    }
  }
  if (read.kind === 'invalid') {
    return {
      ok: false,
      failure: bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `派生记录不合法：${read.problem}`),
    }
  }
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!validation.ok) {
    return {
      ok: false,
      failure: bundleFailure(
        BUNDLE_ERROR_CODES.PACK,
        `派生包校验失败（${validation.issues.length} 处）`,
        validation.issues,
      ),
    }
  }
  return { ok: true, record: read.record, playbook: validation.playbook }
}

/** 按记录里的基线版本再查一次；查不到只降级说明，不让整个 diff 失败。 */
function lookupBase(
  record: DerivationRecord,
  context: DerivationContext,
): { readonly candidate?: ParentCandidate; readonly reason?: string } {
  const lookup = lookupParent({
    dataDir: context.paths.dataDir,
    allowedRoots: context.allowedRoots,
    parentId: record.parent.id,
    parentVersion: record.parent.version,
    draftsRoot: context.paths.draftsRoot,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
  return lookup.ok
    ? { candidate: lookup.candidate }
    : { reason: `基线版本 ${record.parent.id}@${record.parent.version} 不可达：对比只能做两方判定` }
}

/**
 * 与父包当前版本逐文件对比。
 * 父包按 id 查；有多个候选时列候选并要求 parentVersion / parentPath 显式选择。
 */
export function diffPack(options: DiffOptions): DiffResult {
  const context = options.context
  if (context.signal?.aborted) return cancelledFailure()
  const child = childRecord(options.files)
  if (!child.ok) return child.failure

  const resolved = resolveParent(
    { ...options, parent: child.record.parent.id },
    context,
  )
  if (!resolved.ok) return resolved.failure
  const parent = resolved.parent

  // 基线：记录里的版本。当前父包恰好就是它时直接复用，不再查一次。
  let base: ParentCandidate | undefined
  let baseReason: string | undefined
  if (parent.version === child.record.parent.version) {
    base = parent
    // 同 id 同版本本应内容不变；摘要对不上说明上游重发过同版本，三方判定可能不准。
    if (
      child.record.parent.digest !== undefined &&
      child.record.parent.digest !== parent.digest
    ) {
      baseReason =
        '父包同版本的内容摘要与派生记录不同（上游可能重发过同版本）：三方判定可能不准'
    }
  } else {
    const found = lookupBase(child.record, context)
    base = found.candidate
    baseReason = found.reason
  }
  const baseAvailable = base !== undefined

  const childMap = comparableMap(options.files)
  const parentMap = comparableMap(parent.files)
  const baseMap = base === undefined ? new Map<string, string>() : comparableMap(base.files)
  const entries = sortedUnion(baseMap, childMap, parentMap).map((path) =>
    judge(path, baseMap.get(path), childMap.get(path), parentMap.get(path), baseAvailable),
  )
  return {
    ok: true,
    child: { id: child.playbook.id, version: child.playbook.version },
    record: child.record,
    parent,
    baseAvailable,
    baseVersion: child.record.parent.version,
    ...(baseReason === undefined ? {} : { baseReason }),
    entries,
    conflicts: entries.filter((entry) => entry.conflict),
  }
}

/* ── update（三方合并） ────────────────────────────────────────── */

export type MergeAction = 'keep-child' | 'take-parent' | 'remove' | 'add-from-parent' | 'conflict'

export interface MergeEntry {
  readonly path: string
  readonly action: MergeAction
  readonly reason?: string
}

export interface UpdateOptions extends ParentSelector {
  /** 派生包文件（草稿或调用方给的文件集合）。 */
  readonly files: readonly PackFile[]
  /** apply=true 时必须给：写回的草稿名（草稿根下的相对路径）。 */
  readonly draft?: string
  readonly context: DerivationContext
  /** false（默认）= 只报告；true = 没有冲突时写回草稿。 */
  readonly apply: boolean
}

export interface UpdateSuccess {
  readonly ok: true
  readonly applied: boolean
  readonly child: { readonly id: string; readonly version: string }
  readonly record: DerivationRecord
  readonly parent: ParentCandidate
  readonly merged: readonly MergeEntry[]
  readonly conflicts: readonly MergeEntry[]
  /** 合并后（apply=false 时只是预览）的派生记录。 */
  readonly nextRecord: DerivationRecord
  readonly credits: readonly string[]
  readonly warnings: readonly string[]
}

export type UpdateResult = UpdateSuccess | BundleFailure

const MANAGED_ROOT_KEYS: readonly string[] = ['id', 'version', 'author', 'credits', 'derived']

/** 根清单解析成对象；坏 YAML 由调用方先经共享校验器拒绝，这里只防御性返回 undefined。 */
function rootObject(files: readonly PackFile[]): Record<string, unknown> | undefined {
  const root = files.find((file) => file.path === ROOT_FILE_PATH)
  if (root === undefined) return undefined
  try {
    const document = parse(root.text)
    return isRecord(document) ? document : undefined
  } catch {
    return undefined
  }
}

/** 去掉派生工具自己管理的字段后的规范文本：用来判断「用户是否真的改过根清单」。 */
function rootWithoutManaged(root: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(root)) {
    if (MANAGED_ROOT_KEYS.includes(key)) continue
    copy[key] = value
  }
  return stableText(copy)
}

/** 递归按键排序的稳定文本：只用于相等判断，不落盘。 */
function stableText(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareCodePoints)
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableText(record[key])}`).join(',')}}`
}

/** 子包已有致谢在前、父包新增在后，固定致谢永远开头；只追加去重。 */
function updateCredits(author: string, childMeta: PackMeta, parentMeta: PackMeta): string[] {
  return mergeCredits(author, {
    author: [...listOf(childMeta.author), ...listOf(parentMeta.author)],
    credits: [...listOf(childMeta.credits), ...listOf(parentMeta.credits)],
  })
}

/** 父包在记录里的身份换新；工具生成的 note 跟着重写，用户自己写的 note 原样保留。 */
function refreshedRecord(record: DerivationRecord, parent: ParentCandidate): DerivationRecord {
  const generated = record.note === undefined || record.note.startsWith('派生自 ')
  return {
    formatVersion: 1,
    parent: parentSnapshot(parent),
    ...(generated ? { note: noteFor(parent) } : { note: record.note as string }),
  }
}

/**
 * 对比上游更新并三方合并。
 * 冲突（同文件两边都改）必须显式报告：apply=true 时只要有冲突就整批拒绝，绝不自动覆盖。
 */
export function updatePack(options: UpdateOptions): UpdateResult {
  const context = options.context
  if (context.signal?.aborted) return cancelledFailure()
  const child = childRecord(options.files)
  if (!child.ok) return child.failure

  const draftName = options.draft?.trim()
  if (options.apply && (draftName === undefined || draftName === '')) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, 'apply=true 时必须给 draft：写回哪个草稿目录')
  }

  const resolved = resolveParent({ ...options, parent: child.record.parent.id }, context)
  if (!resolved.ok) return resolved.failure
  const parent = resolved.parent

  // 基线必须可达，否则无法判断谁改了什么。
  let base: ParentCandidate
  if (parent.version === child.record.parent.version) {
    base = parent
  } else {
    const found = lookupBase(child.record, context)
    if (found.candidate === undefined) {
      return bundleFailure(
        BUNDLE_ERROR_CODES.NOT_FOUND,
        `${found.reason ?? '父包基线版本不可达'}。合并需要基线：请先导入 ${child.record.parent.id}@${child.record.parent.version}，或显式 parentVersion=${child.record.parent.version} 指到它。`,
      )
    }
    base = found.candidate
  }
  // 同版本重发布过：版本号一样但内容不是派生时那份，合并结论会全错。
  if (child.record.parent.digest !== undefined && base.digest !== child.record.parent.digest) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.SHAPE,
      `父包基线内容对不上：${child.record.parent.id}@${child.record.parent.version} 已被同版本重发布（digest 不同）。请先导入原来那份基线，或显式 parentVersion 指到它。`,
    )
  }

  const childMap = fileMap(options.files)
  const parentMap = fileMap(parent.files)
  const baseMap = fileMap(base.files)
  const merged: MergeEntry[] = []
  const next = new Map(childMap)

  for (const path of sortedUnion(baseMap, childMap, parentMap)) {
    if (path === ROOT_FILE_PATH) continue
    const baseText = baseMap.get(path)
    const childText = childMap.get(path)
    const parentText = parentMap.get(path)
    if (childText === baseText) {
      if (parentText === undefined) {
        next.delete(path)
        merged.push({ path, action: 'remove', reason: '父包删除了它，派生包没改过' })
      } else if (parentText !== childText) {
        next.set(path, parentText)
        merged.push({ path, action: childText === undefined ? 'add-from-parent' : 'take-parent', reason: '上游更新，派生包没改过' })
      }
      continue
    }
    if (parentText === baseText) {
      merged.push({ path, action: 'keep-child', reason: '派生包改过，父包没改过' })
      continue
    }
    if (childText === parentText) {
      merged.push({ path, action: 'keep-child', reason: '两边改成了同一份内容' })
      continue
    }
    merged.push({
      path,
      action: 'conflict',
      reason:
        baseText === undefined
          ? '派生包与父包都新增了它，内容不同'
          : childText === undefined
            ? '派生包删除了它，父包又改过它'
            : parentText === undefined
              ? '父包删除了它，派生包又改过它'
              : '派生包与父包都改过它，内容不同',
    })
  }

  // 根清单单独处理：身份/元信息/派生记录是工具自己写的，不算用户的改动。
  const conflicts = merged.filter((entry) => entry.action === 'conflict')
  const childRoot = rootObject(options.files)
  const parentRoot = rootObject(parent.files)
  const baseRoot = rootObject(base.files)
  let rootChoice: 'keep-child' | 'take-parent' | 'conflict' = 'keep-child'
  let rootReason = '父包根清单没有结构性变化：保留派生包的根清单'
  if (childRoot !== undefined && parentRoot !== undefined && baseRoot !== undefined) {
    const childStripped = rootWithoutManaged(childRoot)
    const parentStripped = rootWithoutManaged(parentRoot)
    const baseStripped = rootWithoutManaged(baseRoot)
    if (childStripped !== baseStripped && parentStripped !== baseStripped) {
      rootChoice = 'conflict'
      rootReason = '派生包与父包都改过根清单的同名字段：需要人工合并'
    } else if (childStripped === baseStripped && parentStripped !== baseStripped) {
      rootChoice = 'take-parent'
      rootReason = '上游改了根清单、派生包没改：采用父包根清单并重新写入派生身份'
    }
  }
  merged.push({
    path: ROOT_FILE_PATH,
    action: rootChoice === 'conflict' ? 'conflict' : rootChoice === 'take-parent' ? 'take-parent' : 'keep-child',
    reason: rootReason,
  })
  if (rootChoice === 'conflict') {
    conflicts.push({
      path: ROOT_FILE_PATH,
      action: 'conflict',
      reason: rootReason,
    })
  }

  // 冲突先于任何合并 / 校验结果：不自动覆盖，也不写任何文件。
  if (conflicts.length > 0) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.SHAPE,
      `有 ${conflicts.length} 个同文件冲突，未写入任何文件（不自动覆盖）：\n` +
        conflicts.map((entry) => `  ! ${entry.path}：${entry.reason ?? '冲突'}`).join('\n') +
        '\n请先手工解决这些文件，再重跑 workshop_update。',
    )
  }

  const childMeta = readPackMeta(options.files)
  const childAuthor = listOf(childMeta.author)[0] ?? context.author.trim()
  if (childAuthor === '') return authorFailure()
  const credits = updateCredits(childAuthor, childMeta, parent.meta)
  const creditProblem = creditsProblem(credits)
  if (creditProblem !== undefined) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, creditProblem)

  const nextRecord = refreshedRecord(child.record, parent)

  // 根清单：需要时换成父包原文，再统一重写身份、元信息与派生记录。
  let rootFiles = [...next].map(([path, text]) => ({ path, text }))
  if (rootChoice === 'take-parent') {
    const parentRootFile = parent.files.find((file) => file.path === ROOT_FILE_PATH)
    if (parentRootFile === undefined) {
      return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, '父包没有 playbook.yaml，无法合并根清单')
    }
    rootFiles = rootFiles.map((file) =>
      file.path === ROOT_FILE_PATH ? { path: file.path, text: parentRootFile.text } : file,
    )
    const identity = writePackIdentity(rootFiles, child.playbook.id, child.playbook.version)
    if (!identity.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, identity.reason)
    rootFiles = identity.files
  }
  const metaWrite = writePackMeta(rootFiles, { author: childAuthor, credits })
  if (!metaWrite.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, `写包根元信息失败：${metaWrite.reason}`)
  rootFiles = metaWrite.files
  const recordWrite = writeDerivationRecord(rootFiles, nextRecord)
  if (!recordWrite.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, recordWrite.reason)
  rootFiles = recordWrite.files

  const validation = validatePack({ files: rootFiles }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!validation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `合并结果校验失败（${validation.issues.length} 处），未写入`,
      validation.issues,
    )
  }

  let applied = false
  if (options.apply) {
    const written = writeDraft({
      paths: context.paths,
      name: draftName as string,
      files: rootFiles,
      overwrite: true,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    })
    if (!written.ok) return written
    applied = true
  }

  return {
    ok: true,
    applied,
    child: { id: child.playbook.id, version: child.playbook.version },
    record: child.record,
    parent,
    merged,
    conflicts,
    nextRecord,
    credits,
    warnings: licenseWarnings(parent.meta),
  }
}

/* ── expand ──────────────────────────────────────────────────── */

export interface ExpandOptions {
  readonly files: readonly PackFile[]
  readonly context: DerivationContext
  /** 目标文件路径；空 = 导出目录下的分发命名 `<id>-<version>.humanlike.json`。 */
  readonly out: string
  readonly overwrite: boolean
}

export interface ExpandSuccess {
  readonly ok: true
  readonly id: string
  readonly version: string
  readonly out: string
  readonly digest: string
  readonly bytes: number
  readonly parentId: string
  readonly parentVersion: string
  readonly warnings: readonly string[]
  readonly unsigned: string
}

export type ExpandResult = ExpandSuccess | BundleFailure

/**
 * 展开成独立成品：删掉派生记录、确认包 id 独立，再走导出管线落盘。
 * 运行时不读父包：记录只是数据，删掉后连来源引用都没有；provenance 仍留在 credits。
 * 含 code / scripts / ui 时拒绝：没有签名密钥，壳会拒装未签名代码包。
 */
export function expandPack(options: ExpandOptions): ExpandResult {
  const context = options.context
  if (context.signal?.aborted) return cancelledFailure()

  const child = childRecord(options.files)
  if (!child.ok) return child.failure
  const record = child.record

  // 成品沿用派生包自己的作者；没有才退回本次制作者身份。
  const author = listOf(readPackMeta(options.files).author)[0] ?? context.author.trim()
  if (author === '') return authorFailure()

  if (child.playbook.id === record.parent.id) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.SHAPE,
      `成品必须用独立包 id：${child.playbook.id} 与父包相同，会被替换/升级规则接管。请先改 id 再展开。`,
    )
  }

  const declared = [
    ...(child.playbook.code ?? []).map((path) => `code ${path}`),
    ...(child.playbook.scripts ?? []).map((path) => `scripts ${path}`),
    ...(child.playbook.ui ?? []).map((path) => `ui ${path}`),
  ]
  if (declared.length > 0) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.UNSUPPORTED,
      `含受审代码 / 脚本 / UI（${declared.join('、')}）：工坊没有可用的签名密钥来源，只能产出纯数据成品包；` +
        '未签名代码包会被壳拒装（ADR 0006）。请移除这些文件，或改用壳的受审代码流程。',
    )
  }

  const stripped = writeDerivationRecord(options.files, undefined)
  if (!stripped.ok) return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, stripped.reason)

  const out = options.out.trim() === '' ? packFileName(child.playbook.id, child.playbook.version) : options.out
  const exported = exportPack({
    files: stripped.files,
    author,
    out,
    overwrite: options.overwrite,
    dataDir: context.paths.dataDir,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
  if (!exported.ok) return exported

  let bytes = 0
  try {
    bytes = statSync(exported.out).size
  } catch {
    // 文件刚写完就读不到：回执如实给 0，不编一个数字。
  }

  const recordWarnings = licenseWarnings({
    ...(record.parent.license === undefined ? {} : { license: record.parent.license }),
    ...(record.parent.homepage === undefined ? {} : { homepage: record.parent.homepage }),
  })

  return {
    ok: true,
    id: exported.id,
    version: exported.version,
    out: exported.out,
    digest: exported.digest,
    bytes,
    parentId: record.parent.id,
    parentVersion: record.parent.version,
    warnings: recordWarnings,
    unsigned: UNSIGNED_NOTE,
  }
}
