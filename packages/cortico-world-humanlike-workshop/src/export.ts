/**
 * workshop_export：把一组包文件或草稿打成一个可分发的单文件。
 *
 * 管线与打包共用（见 bundle-pipeline.ts）：归一化 → 共享校验 → 未引用文件检查 →
 * 写署名 → 重校验 → 组 bundle → 目标守卫 → 原子写。这里只定制：
 * - out 是**文件路径**（可以是任意名字和位置；相对路径按导出目录解析）；
 * - 成功回执只给包身份、文件数、目标路径、格式版本与清单 sha256；
 * - verbatim=true 只用于清单格式版本不受支持的包：不写署名、不重签、不跑
 *   prepareBundle，按输入原文组只读备份 bundle。
 *
 * 只写这一个 bundle 文件：不写设置、台账、待确认队列等任何运行时数据，也不写密钥。
 */
import { parse } from 'yaml'
import {
  ERROR_CODES,
  MAX_BUNDLE_BYTES,
  buildBundle,
  bundleFailure,
  bundleText,
  isRecord,
  normalizeBundleFiles,
  utf8Length,
  validatePack,
  type HostApi,
  type PackFile,
  type Playbook,
} from 'humanlike-playbook-schema'
import { writeAtomically } from './bundle-files.ts'
import {
  prepareBundle,
  resolveBundleTarget,
  type PreparedBundle,
} from './bundle-pipeline.ts'
import {
  BUNDLE_ERROR_CODES,
  cancelledFailure,
  type BundleFailure,
} from './bundle.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { ROOT_FILE_PATH, readPackMeta, type PackMeta } from './pack-meta.ts'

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

export interface VerbatimExportOptions {
  readonly files: readonly PackFile[]
  /** 目标文件路径：相对路径按导出目录解析；绝对路径视为用户明确给定。 */
  readonly out: string
  readonly overwrite: boolean
  readonly dataDir: string
  readonly signal?: AbortSignal
}

export interface VerbatimExportSuccess {
  readonly ok: true
  readonly verbatim: true
  readonly id: string
  readonly version: string
  readonly schemaVersion: number
  readonly files: number
  readonly out: string
  readonly digest: string
  readonly formatVersion: number
}

export type VerbatimExportResult = VerbatimExportSuccess | BundleFailure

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

/** 读原样另存所需的根清单顶层字段；不写回、不改写任何文件。 */
function readVerbatimPlaybook(
  files: readonly PackFile[],
): { readonly ok: true; readonly playbook: Playbook } | { readonly ok: false; readonly failure: BundleFailure } {
  const root = files.find((file) => file.path === ROOT_FILE_PATH)
  if (root === undefined) {
    return {
      ok: false,
      failure: bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `原样另存需要根清单 ${ROOT_FILE_PATH}，包里没有这个文件`,
      ),
    }
  }
  let raw: unknown
  try {
    raw = parse(root.text)
  } catch (error) {
    return {
      ok: false,
      failure: bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `原样另存读不了根清单 ${ROOT_FILE_PATH}：${error instanceof Error ? error.message : String(error)}`,
      ),
    }
  }
  if (!isRecord(raw)) {
    return {
      ok: false,
      failure: bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `原样另存需要根清单 ${ROOT_FILE_PATH} 是对象`,
      ),
    }
  }
  const id = raw['id']
  const version = raw['version']
  const schemaVersion = raw['schemaVersion']
  const hostApi = raw['hostApi']
  const missing: string[] = []
  if (typeof id !== 'string' || id.trim() === '') missing.push('id')
  if (typeof version !== 'string' || version.trim() === '') missing.push('version')
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    missing.push('schemaVersion')
  }
  if (
    !(typeof hostApi === 'number' && Number.isFinite(hostApi)) &&
    !(typeof hostApi === 'string' && hostApi.trim() !== '')
  ) {
    missing.push('hostApi')
  }
  if (missing.length > 0) {
    return {
      ok: false,
      failure: bundleFailure(
        BUNDLE_ERROR_CODES.SHAPE,
        `原样另存需要根清单 ${ROOT_FILE_PATH} 顶层可用的 id、version、schemaVersion、hostApi；读不到可用的 ${missing.join('、')}`,
      ),
    }
  }
  return {
    ok: true,
    playbook: {
      id: id as string,
      version: version as string,
      schemaVersion: schemaVersion as number,
      hostApi: hostApi as HostApi,
      modules: [],
    },
  }
}

/**
 * 原样另存：只对清单格式版本不受支持的包（校验只报 E_VERSION_SCHEMA）生效。
 * 不写署名、不重签、不改写任何文件文本；只按原文组 bundle 并原子写目标文件。
 */
export function exportVerbatimPack(options: VerbatimExportOptions): VerbatimExportResult {
  if (options.signal?.aborted) return cancelledFailure()

  const validation = validatePack(
    { files: options.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  )
  if (validation.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      '原样另存只用于清单格式版本不受支持的包；当前版本的包请用普通导出（会校验并写入署名）',
      [],
    )
  }
  const versionOnly =
    validation.issues.length > 0 &&
    validation.issues.every((issue) => issue.code === ERROR_CODES.VERSION_SCHEMA)
  if (!versionOnly) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      '原样另存只用于清单格式版本不受支持的包；这个包还有别的问题，先用 workshop_validate 查看并修复',
      validation.issues,
    )
  }

  const normalized = normalizeBundleFiles(options.files)
  if (!normalized.ok) return normalized
  const header = readVerbatimPlaybook(normalized.files)
  if (!header.ok) return header.failure
  const meta = readPackMeta(normalized.files)
  const bundle = buildBundle(normalized.files, header.playbook, meta)
  const text = bundleText(bundle)
  const bytes = utf8Length(text)
  if (bytes > MAX_BUNDLE_BYTES) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.LIMIT,
      `原样另存的包文件有 ${bytes} 字节，超过 ${MAX_BUNDLE_BYTES} 字节上限`,
    )
  }

  const target = resolveBundleTarget({
    dataDir: options.dataDir,
    out: options.out,
    mode: 'file',
    overwrite: options.overwrite,
    label: '导出文件',
  })
  if (!target.ok) return target
  if (options.signal?.aborted) return target.fail(cancelledFailure())
  const writeProblem = writeAtomically(target.path, text, options.overwrite)
  if (writeProblem !== undefined) return target.fail(writeProblem)

  return {
    ok: true,
    verbatim: true,
    id: bundle.pack.id,
    version: bundle.pack.version,
    schemaVersion: bundle.pack.schemaVersion,
    files: bundle.files.length,
    out: target.path,
    digest: bundle.manifest.digest,
    formatVersion: bundle.formatVersion,
  }
}
