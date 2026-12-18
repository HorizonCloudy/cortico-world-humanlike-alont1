/**
 * workshop_export：把一组包文件或草稿打成一个可分发的单文件。
 *
 * 管线与打包共用（见 bundle-pipeline.ts）：归一化 → 共享校验 → 未引用文件检查 →
 * 写署名 → 重校验 → 组 bundle → 目标守卫 → 原子写。这里只定制：
 * - out 是**文件路径**（可以是任意名字与位置；相对路径按导出目录解析）；
 * - 成功回执只给包身份、文件数、目标路径、格式版本与清单 sha256。
 *
 * 只写这一个 bundle 文件：不写设置、台账、待确认队列等任何运行时数据，也不写密钥。
 */
import { writeAtomically } from './bundle-files.ts'
import {
  prepareBundle,
  resolveBundleTarget,
  type PreparedBundle,
} from './bundle-pipeline.ts'
import { cancelledFailure, type BundleFailure } from './bundle.ts'
import type { PackFile } from 'humanlike-playbook-schema'
import type { PackMeta } from './pack-meta.ts'

export interface ExportPackOptions {
  readonly files: readonly PackFile[]
  /** 制作者身份；空字符串表示没填，导出前明确拒绝而不是编造一个。 */
  readonly author: string
  /** 目标文件路径：相对路径按导出目录解析；绝对路径视为用户明确给定。 */
  readonly out: string
  readonly overwrite: boolean
  readonly dataDir: string
  readonly signal?: AbortSignal
}

export interface ExportSuccess {
  readonly ok: true
  readonly id: string
  readonly version: string
  readonly files: number
  readonly out: string
  readonly digest: string
  readonly formatVersion: number
  /** 实际写进包根清单的制作者身份。 */
  readonly author: string
  /** 写出包的元信息（author / credits / license / homepage）。 */
  readonly meta: PackMeta
}

export type ExportResult = ExportSuccess | BundleFailure

/** 成功回执：导出与打包从同一份 prepared 数据拼，不各写一份。 */
export function exportSuccess(
  prepared: PreparedBundle,
  out: string,
): ExportSuccess {
  return {
    ok: true,
    id: prepared.bundle.pack.id,
    version: prepared.bundle.pack.version,
    files: prepared.bundle.files.length,
    out,
    digest: prepared.bundle.manifest.digest,
    formatVersion: prepared.bundle.formatVersion,
    author: prepared.author,
    meta: prepared.meta,
  }
}

/** 导出：先准备包，再解析目标并原子写一个文件。 */
export function exportPack(options: ExportPackOptions): ExportResult {
  if (options.signal?.aborted) return cancelledFailure()

  const preparedResult = prepareBundle({
    files: options.files,
    author: options.author,
    action: '导出',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!preparedResult.ok) return preparedResult
  const { prepared } = preparedResult

  const target = resolveBundleTarget({
    dataDir: options.dataDir,
    out: options.out,
    mode: 'file',
    overwrite: options.overwrite,
    label: '导出文件',
  })
  if (!target.ok) return target

  if (options.signal?.aborted) return target.fail(cancelledFailure())

  const writeProblem = writeAtomically(target.path, prepared.text, options.overwrite)
  if (writeProblem !== undefined) return target.fail(writeProblem)

  return exportSuccess(prepared, target.path)
}
