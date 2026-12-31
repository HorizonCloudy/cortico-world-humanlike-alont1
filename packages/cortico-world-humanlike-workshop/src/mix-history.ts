/**
 * 混搭只留上一次合并前的文件和映射。工作区与草稿目录分开，包里不存撤销信息。
 * 草稿仍走编辑器的校验、暂存、读回复核和换入流程。
 */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  MAX_BUNDLE_BYTES,
  classifyFile,
  isRecord,
  packContentHash,
  validatePack,
  type PackFile,
} from 'humanlike-playbook-schema'
import { guardImportTarget, writeAtomically } from './bundle-files.ts'
import { WORKSHOP_DATA_NAMESPACE, type WorkshopPaths } from './config.ts'
import { readDerivationRecord } from './derivation.ts'
import { readDraft } from './draft.ts'
import { checkDraftName, commitDraft } from './editor.ts'
import { messageOf } from './errors.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { findFile } from './pack-files.ts'
import { isInsideRoot, isUncOrDevicePath, realOrUndefined } from './paths.ts'

export interface MixMapping {
  readonly sourceId: string
  readonly sourceVersion: string
  readonly sourceDigest: string
  readonly kind: 'pack' | 'module'
  readonly from: string
  readonly to: string
}

export const mixDigest = packContentHash

interface Target {
  readonly paths: WorkshopPaths
  readonly draft: string
}

export interface CommitMixInput extends Target {
  readonly beforeDigest: string
  readonly files: readonly PackFile[]
  readonly mapping: readonly MixMapping[]
}

export interface UndoMixInput extends Target {
  readonly expectedDigest: string
}

interface Snapshot {
  readonly digest: string
  readonly mapping: readonly MixMapping[]
}

interface History extends Snapshot {
  readonly modules?: Readonly<Record<string, string>>
  readonly before?: Snapshot & { readonly files: readonly PackFile[] }
}

interface Loaded extends Target {
  readonly files: readonly PackFile[]
  readonly path: string
  readonly raw?: string
  readonly history: History
}

type Failure = { readonly ok: false; readonly reason: string }
export type MixHistoryResult =
  | Failure
  | { readonly ok: true; readonly canUndo: boolean; readonly mapping: readonly MixMapping[] }
export type MixWriteResult =
  | Failure
  | { readonly ok: true; readonly digest: string; readonly leftoverBackup?: string }
const failure = (reason: string): Failure => ({ ok: false, reason })

// 路径来自配置和已解析的草稿目录。记录文件名只取摘要，不能含草稿名里的路径分隔符。
function historyPath(paths: WorkshopPaths, draft: string): string | Failure {
  if (isUncOrDevicePath(paths.dataDir) || isUncOrDevicePath(paths.draftsRoot)) {
    return failure('工坊不支持网络或设备路径。')
  }
  const data = realOrUndefined(paths.dataDir)
  const root = realOrUndefined(paths.draftsRoot)
  if (!data || !root || (!paths.draftsRootIsUserAbsolute && !isInsideRoot(data, root))) {
    return failure('无法确认工坊数据目录或草稿根，请检查目录设置。')
  }
  const target = guardImportTarget(root, draft)
  if (!target.ok) return target
  if (!target.exists || resolve(root, draft) !== target.path) {
    return failure('混搭目标必须是现有草稿，不能经过目录链接。')
  }

  const dir = join(data, WORKSHOP_DATA_NAMESPACE, 'mix-history')
  if (isInsideRoot(root, dir) || isInsideRoot(dir, root)) return failure('混搭记录与草稿根不能相互包含。')
  for (const part of [dirname(dir), dir]) {
    const stat = lstatSync(part, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) return failure('混搭记录目录不能是文件或链接。')
  }
  const key = createHash('sha256').update(target.path).digest('hex')
  return join(dir, key + '.json')
}

function readRecord(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('混搭记录不是独立的普通文件。')
  if (stat.size > MAX_BUNDLE_BYTES) throw new Error('混搭记录超过大小上限。')
  return readFileSync(path, 'utf8')
}

function validMapping(value: unknown): value is MixMapping[] {
  return Array.isArray(value) && value.every(row =>
    isRecord(row) && (row.kind === 'module' || row.kind === 'pack') &&
    ['sourceId', 'sourceVersion', 'sourceDigest', 'from', 'to'].every(key =>
      typeof row[key] === 'string' && row[key].length > 0))
}

function validHistory(value: unknown): value is History {
  if (!isRecord(value) || typeof value.digest !== 'string' || !validMapping(value.mapping)) return false
  if (value.modules !== undefined &&
      (!isRecord(value.modules) || Object.values(value.modules).some(hash => typeof hash !== 'string'))) return false
  const before = value.before
  if (before === undefined) return true
  return isRecord(before) && validMapping(before.mapping) && Array.isArray(before.files) &&
    before.files.every(file => isRecord(file) && typeof file.path === 'string' && typeof file.text === 'string' &&
      classifyFile(file.path, file.text) === 'data') &&
    before.digest === mixDigest(before.files) && before.digest !== value.digest
}

// 校验记录和对应草稿，避免同内容的其他草稿误用此快照。摘要只查错，换入前仍须通过正式包校验。
const checksum = (path: string, history: History): string =>
  createHash('sha256').update(path).update(JSON.stringify(history)).digest('hex')

function parseHistory(path: string, raw: string): History {
  const value: unknown = JSON.parse(raw)
  if (!isRecord(value) || value.version !== 1 || !validHistory(value.history) ||
      value.checksum !== checksum(path, value.history)) {
    throw new Error('混搭记录损坏或与当前草稿不符，请先恢复对应记录。')
  }
  return value.history
}

/** 另改版本或无关模块只让撤销失效。按包 id、模块清单与提示词逐项核对，避免把来源贴到另一份包。 */
function moduleHashes(files: readonly PackFile[]): Readonly<Record<string, string>> {
  const checked = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!checked.ok) return {}
  const hashes = new Map<string, string>()
  checked.modules.forEach((module, index) => {
    const manifest = findFile(files, checked.playbook.modules[index])
    const prompt = findFile(files, module.prompt)
    if (manifest && prompt) hashes.set(module.id, checked.playbook.id + ':' + packContentHash([manifest, prompt]))
  })
  return Object.fromEntries(hashes)
}

function matchingHistory(saved: History | undefined, files: readonly PackFile[]): History {
  const digest = mixDigest(files)
  if (saved?.digest === digest) return saved
  if (!saved?.modules) return { digest, mapping: [] }
  const hashes = moduleHashes(files)
  const mapping = saved.mapping.filter(({ to }) => Object.hasOwn(hashes, to) && hashes[to] === saved.modules?.[to])
  return { digest, mapping }
}

function load(paths: WorkshopPaths, name: string): Loaded | Failure {
  const draft = checkDraftName(name)
  if (typeof draft !== 'string') return draft
  const path = historyPath(paths, draft)
  if (typeof path !== 'string') return path
  const current = readDraft(paths.draftsRoot, draft)
  if (!current.ok) return current
  // 快照表示普通 UTF-8 文件，不能把内部链接悄悄展开，或把坏字节换成替代字符。
  const directory = realOrUndefined(resolve(paths.draftsRoot, draft))
  if (!directory) return failure('草稿目录不可读。')
  for (const file of current.files) {
    const entry = join(directory, file.path)
    if (realOrUndefined(entry) !== entry || lstatSync(entry).nlink !== 1) {
      return failure('草稿含文件或目录链接，无法原样撤销。')
    }
    if (!readFileSync(entry).equals(Buffer.from(file.text))) {
      return failure('草稿内容有变化或无法按 UTF-8 原样保存。')
    }
  }
  const raw = readRecord(path)
  const saved = raw === undefined ? undefined : parseHistory(path, raw)
  const history = matchingHistory(saved, current.files)
  return { paths, draft, files: current.files, path, history, raw }
}

export function readMixHistory(paths: WorkshopPaths, draft: string): MixHistoryResult {
  try {
    const current = load(paths, draft)
    if ('ok' in current) return current
    return { ok: true, canUndo: current.history.before !== undefined, mapping: current.history.mapping }
  } catch (error) {
    return failure(`无法读取混搭记录：${messageOf(error)}`)
  }
}

function save(current: Loaded, next: readonly PackFile[], history: History): MixWriteResult {
  const { paths, draft, path, files } = current
  // 未通过校验的原稿不能留下一个无法恢复的快照。新稿由 commitDraft 正式校验。
  const check = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!check.ok) return failure('原稿未通过校验，请先修复后再混搭。')
  if (check.playbook.derived || readDerivationRecord(next).kind !== 'absent' ||
      [...files, ...next].some(file => classifyFile(file.path, file.text) !== 'data')) {
    return failure('混搭只支持没有派生记录的纯数据包。')
  }
  // 先保存撤销资料，防止记录写不进时草稿已经改过。新记录只对合并后的摘要生效。
  if (!validHistory(history)) return failure('混搭记录不完整，无法保存。')
  const record = { ...history, modules: moduleHashes(next) }
  const text = JSON.stringify({ version: 1, history: record, checksum: checksum(path, record) })
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) return failure('混搭记录超过大小上限。')
  if (historyPath(paths, draft) !== path) return failure('工坊目录发生变化，请重新预览。')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  if (historyPath(paths, draft) !== path || readRecord(path) !== current.raw) {
    return failure('混搭记录在写入期间发生变化，请重新预览。')
  }
  const problem = writeAtomically(path, text, true)
  if (problem) return problem
  let committed = false
  try {
    const written = commitDraft(paths, draft, files, next, current.history.digest)
    if (!written.ok) return written
    committed = true
    return {
      ok: true,
      digest: written.hash,
      ...(written.leftoverBackup ? { leftoverBackup: written.leftoverBackup } : {}),
    }
  } finally {
    // 校验、写入或最终复核失败时，保留用户上次的映射和撤销机会。
    if (!committed && historyPath(paths, draft) === path && readRecord(path) === text) {
      if (current.raw === undefined) rmSync(path)
      else {
        const error = writeAtomically(path, current.raw, true)
        if (error) throw new Error(`混搭记录恢复失败：${error.reason}`)
      }
    }
  }
}

export function commitMix(input: CommitMixInput): MixWriteResult {
  try {
    const current = load(input.paths, input.draft)
    if ('ok' in current) return current
    const { digest, mapping } = current.history
    if (input.beforeDigest !== digest) return failure('草稿已变化，请重新预览后再确认。')
    const after = mixDigest(input.files)
    if (after === digest) return failure('混搭未改变草稿，已保留原有撤销记录。')
    return save(current, input.files, {
      digest: after,
      mapping: [...mapping, ...input.mapping],
      before: { files: current.files, digest, mapping },
    })
  } catch (error) {
    return failure(`无法保存混搭草稿：${messageOf(error)}`)
  }
}

export function undoMix(input: UndoMixInput): MixWriteResult {
  try {
    const current = load(input.paths, input.draft)
    if ('ok' in current) return current
    if (input.expectedDigest !== current.history.digest) return failure('草稿已变化，不能覆盖后续修改。')
    const { before } = current.history
    if (!before) return failure('当前草稿没有可以撤销的合并。')
    return save(current, before.files, { digest: before.digest, mapping: before.mapping })
  } catch (error) {
    return failure(`无法撤销混搭：${messageOf(error)}`)
  }
}
