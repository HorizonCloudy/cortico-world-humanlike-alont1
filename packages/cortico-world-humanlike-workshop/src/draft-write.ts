/**
 * 派生工具的目录落盘：staging 副本 → 复核 → 换入（旧草稿先备份，失败回滚）。
 *
 * 与 workshop_import 同一套守卫与顺序（bundle-files.ts），但不直接写壳的 packs/：
 * 只在草稿根内落盘，路径逐段 realpath 复核，UNC / 设备路径在解析前拒绝。
 * 换入用同目录 rename：读者要么看到旧草稿，要么看到完整的新草稿，不会读到半套。
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { PackFile } from 'humanlike-playbook-schema'
import {
  BUNDLE_ERROR_CODES,
  bundleFailure,
  cancelledFailure,
  type BundleFailure,
} from './bundle.ts'
import {
  ensureDraftsRoot,
  ensureParentInside,
  entryExists,
  guardImportTarget,
  isSameOrInside,
  pruneEmptyDirs,
  realTargetInside,
} from './bundle-files.ts'
import type { WorkshopPaths } from './config.ts'
import { messageOf } from './errors.ts'
import { isInsideRoot, realOrUndefined } from './paths.ts'

export interface WriteDraftOptions {
  readonly paths: WorkshopPaths
  readonly name: string
  readonly files: readonly PackFile[]
  readonly overwrite: boolean
  readonly signal?: AbortSignal
  /**
   * 换入前复核 staging 副本（例如逐字节读回、再跑共享校验器）。
   * 返回失败就整批放弃并清掉 staging，目标草稿保持原样。
   */
  readonly verify?: (stagingDir: string) => BundleFailure | undefined
  /**
   * 换入前最后一次确认（例如乐观并发的读时哈希是否仍是当前内容）。
   * 返回失败就整批放弃并清掉 staging，目标草稿保持原样。
   */
  readonly confirm?: () => BundleFailure | undefined
}

export interface WriteDraftSuccess {
  readonly ok: true
  readonly path: string
  readonly replaced: boolean
  /** 旧草稿清理失败时旧副本还在磁盘上：如实回传，不假装已清理。 */
  readonly leftoverBackup?: string
}

export type WriteDraftResult = WriteDraftSuccess | BundleFailure

function cleanup(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    // 清理失败不掩盖原始错误。
  }
}

/**
 * 把文件集合写成一个草稿目录。
 * - 目标已存在且没有 overwrite：拒绝（同 id 覆盖必须显式确认）；
 * - 写入 staging 后按文件逐字节复核，再换入；
 * - 任何失败都回滚，旧草稿保持原样。
 */
export function writeDraft(options: WriteDraftOptions): WriteDraftResult {
  const signal = options.signal
  if (signal?.aborted) return cancelledFailure()
  if (options.files.length === 0) {
    return bundleFailure(BUNDLE_ERROR_CODES.SHAPE, '派生草稿没有任何文件，拒绝写入')
  }

  const draftsRoot = ensureDraftsRoot(options.paths)
  if (!draftsRoot.ok) return draftsRoot
  const draftsRootReal = draftsRoot.path

  const target = guardImportTarget(draftsRootReal, options.name)
  if (!target.ok) return target
  if (target.exists && !options.overwrite) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.TARGET,
      `草稿已存在：${target.path}；要覆盖请显式传 overwrite: true`,
    )
  }

  const targetParent = dirname(target.path)
  const parentExisted = entryExists(targetParent)
  const settle = (failure: BundleFailure): BundleFailure => {
    if (!parentExisted) pruneEmptyDirs(targetParent, draftsRootReal)
    return failure
  }

  const parentProblem = ensureParentInside(target, draftsRootReal)
  if (parentProblem !== undefined) return settle(parentProblem)
  if (signal?.aborted) return settle(cancelledFailure())

  const staging = resolve(draftsRootReal, `.write-${randomBytes(6).toString('hex')}`)
  const stagingInside = realTargetInside(draftsRootReal, staging)
  if (!stagingInside.ok) {
    return settle(bundleFailure(BUNDLE_ERROR_CODES.PATH, `staging 目录越出草稿根：${staging}`))
  }
  try {
    mkdirSync(staging, { recursive: true })
  } catch (error) {
    return settle(bundleFailure(BUNDLE_ERROR_CODES.WRITE, `staging 目录不可建：${messageOf(error)}`))
  }
  const stagingReal = realOrUndefined(staging)
  if (stagingReal === undefined || !isInsideRoot(draftsRootReal, stagingReal)) {
    cleanup(staging)
    return settle(
      bundleFailure(BUNDLE_ERROR_CODES.PATH, `staging 目录不在草稿根内，拒绝写入：${staging}`),
    )
  }

  // 写 staging：每个路径都必须落在 staging 真实路径内。
  for (const file of options.files) {
    if (signal?.aborted) {
      cleanup(stagingReal)
      return settle(cancelledFailure())
    }
    const destination = resolve(stagingReal, file.path)
    if (!isInsideRoot(stagingReal, destination)) {
      cleanup(stagingReal)
      return settle(
        bundleFailure(BUNDLE_ERROR_CODES.PATH, `包内路径越出 staging 目录：${file.path}`),
      )
    }
    try {
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, file.text, 'utf8')
    } catch (error) {
      cleanup(stagingReal)
      return settle(bundleFailure(BUNDLE_ERROR_CODES.WRITE, `写 staging 副本失败：${messageOf(error)}`))
    }
  }

  // 复核 staging：换入前确认目标与 staging 都在草稿根内。
  if (!isSameOrInside(draftsRootReal, target.path) || !isSameOrInside(draftsRootReal, stagingReal)) {
    cleanup(stagingReal)
    return settle(
      bundleFailure(
        BUNDLE_ERROR_CODES.PATH,
        `换入前复核失败：目标或 staging 已不在草稿根内，拒绝提交（${target.path}）`,
      ),
    )
  }

  // 内容级复核（可选）：读回 staging、再跑校验器；失败不碰目标。
  const verifyProblem = options.verify?.(stagingReal)
  if (verifyProblem !== undefined) {
    cleanup(stagingReal)
    return settle(verifyProblem)
  }

  const nowExists = entryExists(target.path)
  if (nowExists && !options.overwrite) {
    cleanup(stagingReal)
    return settle(
      bundleFailure(
        BUNDLE_ERROR_CODES.TARGET,
        `草稿在写入过程中出现了：${target.path}；要覆盖请显式传 overwrite: true`,
      ),
    )
  }

  // 最后一次确认（可选）：在备份 / rename 之前再核一次读时条件；失败不碰目标。
  const confirmProblem = options.confirm?.()
  if (confirmProblem !== undefined) {
    cleanup(stagingReal)
    return settle(confirmProblem)
  }

  const backupPath = nowExists
    ? `${target.path}.backup-${randomBytes(6).toString('hex')}`
    : undefined
  let movedOld = false
  try {
    if (backupPath !== undefined) {
      renameSync(target.path, backupPath)
      movedOld = true
    }
    renameSync(stagingReal, target.path)
  } catch (error) {
    const problems: string[] = []
    if (movedOld && backupPath !== undefined) {
      try {
        renameSync(backupPath, target.path)
      } catch (restoreError) {
        problems.push(`恢复旧草稿失败（旧内容仍在 ${backupPath}）：${messageOf(restoreError)}`)
      }
    }
    cleanup(stagingReal)
    if (problems.length > 0) {
      return settle(
        bundleFailure(
          BUNDLE_ERROR_CODES.WRITE,
          `写入失败且回滚也失败：${messageOf(error)}；${problems.join('；')}。请手工恢复。`,
        ),
      )
    }
    return settle(
      bundleFailure(BUNDLE_ERROR_CODES.WRITE, `写入失败：${messageOf(error)}（已回滚，旧草稿未改动）`),
    )
  }

  if (backupPath === undefined) return { ok: true, path: target.path, replaced: false }
  try {
    rmSync(backupPath, { recursive: true, force: true })
    return { ok: true, path: target.path, replaced: true }
  } catch {
    return { ok: true, path: target.path, replaced: true, leftoverBackup: backupPath }
  }
}
