/**
 * 混搭只留上一次合并前的文件和映射。工作区与草稿目录分开，包里不存撤销信息。
 * 草稿仍走编辑器的校验、暂存、读回复核和换入流程。
 */
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  MAX_BUNDLE_BYTES,
  classifyFile,
  isPackFileKind,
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
  readonly pendingRaw?: string
  readonly promotePending: boolean
  readonly history: History
}

type Failure = { readonly ok: false; readonly reason: string; readonly archiveId?: string; readonly pending?: boolean }
export type MixHistoryResult =
  | Failure
  | { readonly ok: true; readonly canUndo: boolean; readonly mapping: readonly MixMapping[] }
export type MixWriteResult =
  | Failure
  | { readonly ok: true; readonly digest: string; readonly leftoverBackup?: string; readonly historyWarning?: string }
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

function readRecord(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('混搭记录不是独立的普通文件。')
  // 过大的记录也可以移走备份，但不能直接读进内存。
  return { stat, bytes: stat.size > MAX_BUNDLE_BYTES ? undefined : readFileSync(path) }
}

function sameRecord(path: string, expected: string | undefined): boolean {
  const record = readRecord(path)
  if (!record) return expected === undefined
  return expected !== undefined && record.bytes?.equals(Buffer.from(expected)) === true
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
      isPackFileKind(classifyFile(file.path, file.text))) &&
    before.digest === mixDigest(before.files) && before.digest !== value.digest
}

// 校验记录和对应草稿，避免同内容的其他草稿误用此快照。摘要只查错，换入前仍须通过正式包校验。
const checksum = (path: string, history: History): string =>
  createHash('sha256').update(path).update(JSON.stringify(history)).digest('hex')

function parseHistory(path: string, raw: string): History | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(value) || value.version !== 1 || !validHistory(value.history) ||
      value.checksum !== checksum(path, value.history)) {
    return undefined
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

function readSnapshot(path: string, pending: boolean, files: readonly PackFile[]):
  Failure | { raw?: string; saved?: History } {
  const entry = pending ? path + '.pending' : path
  const record = readRecord(entry)
  if (!record) return {}
  const raw = record.bytes?.toString('utf8')
  const saved = raw !== undefined && record.bytes?.equals(Buffer.from(raw)) ? parseHistory(path, raw) : undefined
  if (saved) return { raw, saved }
  // 确认绑定到当前草稿和当时看到的那份坏记录。链接、权限和读取错误不提供备份入口。
  const { dev, ino, size, ctimeMs, mtimeMs } = record.stat
  const archiveId = createHash('sha256')
    .update(JSON.stringify([entry, mixDigest(files), dev, ino, size, ctimeMs, mtimeMs]))
    .update(record.bytes ?? '').digest('hex')
  const kind = pending ? '待提交的混搭记录' : '混搭记录'
  const reason = raw === undefined ? `${kind}超过大小上限。` : `${kind}损坏或与当前草稿不符。`
  return { ok: false, reason, archiveId, pending }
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
  const committed = readSnapshot(path, false, current.files)
  if ('ok' in committed) return committed
  const pending = readSnapshot(path, true, current.files)
  if ('ok' in pending) return pending
  // 换入前退出，草稿仍对应已提交记录。换入后退出，按草稿摘要选待提交记录，读取时不改文件。
  const promotePending = pending.saved !== undefined && pending.saved.digest === mixDigest(current.files)
  const history = matchingHistory(promotePending ? pending.saved : committed.saved, current.files)
  return { paths, draft, files: current.files, path, history, raw: committed.raw, pendingRaw: pending.raw, promotePending }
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

/** 只备份刚确认过的坏记录。原样移到同一目录，不用旧快照写草稿。 */
export function archiveMixHistory(paths: WorkshopPaths, name: string, archiveId: unknown) {
  try {
    const draft = checkDraftName(name)
    if (typeof draft !== 'string') return draft
    const path = historyPath(paths, draft)
    if (typeof path !== 'string') return path
    const current = readMixHistory(paths, draft)
    if (current.ok) return failure('混搭记录已恢复，无需备份。')
    const entry = current.pending ? path + '.pending' : path
    const backup = entry + '.' + randomBytes(8).toString('hex') + '.bak'
    if (!current.archiveId || current.archiveId !== archiveId ||
        historyPath(paths, draft) !== path || lstatSync(backup, { throwIfNoEntry: false })) {
      return failure('混搭记录或草稿已变化，请刷新后再确认备份。')
    }
    renameSync(entry, backup)
    return { ok: true as const, backup: basename(backup) }
  } catch (error) {
    return failure(`无法备份混搭记录：${messageOf(error)}`)
  }
}

function promote(current: Loaded, old: string | undefined, pending: string): void {
  const { paths, draft, path } = current
  if (historyPath(paths, draft) !== path || !sameRecord(path, old) || !sameRecord(path + '.pending', pending)) {
    throw new Error('混搭记录在写入期间发生变化，请刷新检查。')
  }
  renameSync(path + '.pending', path)
}

function save(current: Loaded, next: readonly PackFile[], history: History): MixWriteResult {
  const { paths, draft, path, files } = current
  // 未通过校验的原稿不能留下一个无法恢复的快照。新稿由 commitDraft 正式校验。
  const check = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!check.ok) return failure('原稿未通过校验，请先修复后再混搭。')
  if (check.playbook.derived || readDerivationRecord(next).kind !== 'absent') {
    return failure('混搭只支持没有派生记录的普通包。')
  }
  // 撤销快照允许含代码 / 脚本 / 界面文件的草稿；二进制与未知类型仍不能进快照，撤销才不丢字节。
  if (![...files, ...next].every(file => isPackFileKind(classifyFile(file.path, file.text)))) {
    return failure('混搭只能保存文本文件；草稿含二进制或未知类型的文件。')
  }
  // 先保存撤销资料，防止记录写不进时草稿已经改过。新记录只对合并后的摘要生效。
  if (!validHistory(history)) return failure('混搭记录不完整，无法保存。')
  const record = { ...history, modules: moduleHashes(next) }
  const text = JSON.stringify({ version: 1, history: record, checksum: checksum(path, record) })
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) return failure('混搭记录超过大小上限。')
  if (historyPath(paths, draft) !== path) return failure('工坊目录发生变化，请重新预览。')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const pending = path + '.pending'
  if (historyPath(paths, draft) !== path || !sameRecord(path, current.raw) || !sameRecord(pending, current.pendingRaw)) {
    return failure('混搭记录在写入期间发生变化，请重新预览。')
  }
  // 上一次若已换入草稿但来不及提交记录，先把对应的撤销资料移到正式位置。
  if (current.promotePending && current.pendingRaw !== undefined) renameSync(pending, path)
  const previous = current.promotePending ? current.pendingRaw : current.raw
  const problem = writeAtomically(pending, text, !current.promotePending && current.pendingRaw !== undefined)
  if (problem) return problem
  let committed = false
  try {
    const written = commitDraft(paths, draft, files, next, current.history.digest)
    if (!written.ok) return written
    committed = true
    // 草稿已经落盘。记录换名失败时留待重开按摘要复核，不能误报为草稿保存失败。
    const result = {
      ok: true as const,
      digest: written.hash,
      ...(written.leftoverBackup ? { leftoverBackup: written.leftoverBackup } : {}),
    }
    try {
      promote(current, previous, text)
      return result
    } catch {
      return { ...result, historyWarning: '草稿已保存，混搭记录未完成换入，请刷新检查。' }
    }
  } finally {
    if (!committed && historyPath(paths, draft) === path && sameRecord(pending, text)) rmSync(pending)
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
