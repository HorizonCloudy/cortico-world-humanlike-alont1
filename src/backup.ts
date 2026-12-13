import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { stripVoiceCandidates } from './modules/voice/learn.ts'
import { writeJsonAtomic } from './store-util.ts'
import { projectJson } from './safety/json-safe.ts'
import { assertPathWithin } from './safety/path-guard.ts'

export interface ReloadableModule {
  reload?: (options?: { readOnly?: boolean }) => void
  flushPending?: () => void
}

export interface BackupFeelingModule {
  flushPending?: () => void
  importState: (raw: unknown) => Promise<void>
  importLinks: (raw: unknown) => void
}

export interface BackupContext {
  moduleDataDir: string
  omitVoiceCandidates?: boolean
  feeling?: BackupFeelingModule
  entries: ReadonlyArray<{
    key: string
    file: string
    enabled?: boolean
    target?: ReloadableModule
  }>
}

const FILES = {
  affinity: 'affinity.json', pulse: 'pulse.json', feeling: 'feeling.json',
  feelingLinks: 'feeling-links.json', custom: 'custom.json', learn: 'learn.json',
  life: 'life.json', together: 'together.json', mind: 'mind.json', voice: 'voice.json',
  agency: 'agency.json', rhythm: 'rhythm.json',
} as const

type Entry = BackupContext['entries'][number]
type Data = Record<string, unknown>
const isObject = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v)
const list = (v: unknown): boolean => Array.isArray(v) && v.every(isObject)
const optionalList = (v: unknown): boolean => v === undefined || list(v)

// 检查各模块的核心结构。兼容旧版缺少附加字段、无顶层版本号及只含部分模块的备份。
const shapes: Record<string, (v: Data) => boolean> = {
  affinity: v => isObject(v.people) && Object.values(v.people).every(isObject),
  pulse: v => list(v.notes) && optionalList(v.obsessions) && optionalList(v.milestones),
  feeling: v => isObject(v.axes) && Object.values(v.axes).every(isObject) && optionalList(v.notes),
  feelingLinks: v => list(v.entries),
  custom: v => (typeof v.customPrompt === 'string' || list(v.modules)) && optionalList(v.modules),
  learn: v => list(v.notes),
  life: v => typeof v.activity === 'string' && typeof v.mood === 'string' && optionalList(v.events),
  together: v => list(v.moments) && optionalList(v.threads),
  mind: v => list(v.items) && optionalList(v.recent),
  voice: v => isObject(v.scenes) && Object.values(v.scenes).every(s => isObject(s) && Array.isArray(s.samples))
    && (v.learn === undefined || (isObject(v.learn) && isObject(v.learn.scenes)
      && Object.values(v.learn.scenes).every(s => isObject(s) && optionalList(s.candidates) && optionalList(s.examples)))),
  agency: v => list(v.ideas) && list(v.pocket) && optionalList(v.recentTopics),
  rhythm: v => typeof v.day === 'string' && Number.isFinite(v.pushesToday),
}

function validate(key: string, raw: unknown): Data {
  const data = projectJson(raw)
  if (!isObject(data) || !shapes[key]?.(data)) throw new Error('备份中的 ' + key + ' 数据结构不正确')
  return data
}

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error('备份仅支持普通状态文件')
  return !!stat
}

function readState(path: string, name: string): unknown {
  if (!regularFile(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw new Error(name + ' 读取失败或 JSON 损坏，原文件保持不变') }
}

const busy = new Set<string>()
function ensureIdle(dir: string): void {
  if (busy.has(resolve(dir))) throw new Error('正在恢复此目录的备份，请稍后再试。')
}

/** 备份只读，不调用会隔离坏文件的运行时加载器。 */
export function exportWorldBackup(moduleDataDir: string, ctx?: BackupContext) {
  ensureIdle(moduleDataDir)
  for (const entry of ctx?.entries ?? []) if (entry.enabled !== false) entry.target?.flushPending?.()
  ctx?.feeling?.flushPending?.()
  const files = Object.fromEntries(Object.entries(FILES).map(([key, name]) =>
    [key, readState(join(moduleDataDir, name), name)])) as Record<keyof typeof FILES, unknown>
  if (ctx?.omitVoiceCandidates && files.voice !== null) {
    files.voice = validate('voice', files.voice)
    stripVoiceCandidates(files.voice)
  }
  return { version: 1, exportedAt: new Date().toISOString(), files }
}

interface Change {
  entry: Entry
  path: string
  data: Data
  snapshot?: string
}

function prepare(ctx: BackupContext, entry: Entry, value: unknown): Change {
  const path = assertPathWithin(join(ctx.moduleDataDir, entry.file), [ctx.moduleDataDir])
  regularFile(path)
  const data = validate(entry.key, value)
  // validate 返回独立副本。仅统计模式同样适用于停用模块和隔离文件恢复。
  if (entry.key === 'voice' && ctx.omitVoiceCandidates) stripVoiceCandidates(data)
  return { entry, path, data }
}

function snapshot(change: Change, suffix: string): void {
  if (!regularFile(change.path)) return
  const dest = change.path + suffix
  copyFileSync(change.path, dest, constants.COPYFILE_EXCL)
  change.snapshot = dest
}

function restoreDisk(change: Change): void {
  if (!change.snapshot) {
    if (existsSync(change.path)) unlinkSync(change.path)
    return
  }
  const tmp = change.path + '.rollback-' + randomUUID()
  copyFileSync(change.snapshot, tmp, constants.COPYFILE_EXCL)
  try { renameSync(tmp, change.path) }
  finally { if (existsSync(tmp)) unlinkSync(tmp) }
}

function active(entry: Entry) {
  return entry.enabled !== false ? entry.target : undefined
}

/** 全量预检、刷新旧缓冲、拍快照，之后再落盘。异步的情绪引擎最后重建。 */
export async function importWorldBackup(
  ctx: BackupContext,
  payload: Record<string, unknown>,
  snapshotKind: 'bak' | 'before-restore' = 'bak',
): Promise<{ message: string; restored: string[] }> {
  const dir = resolve(ctx.moduleDataDir)
  ensureIdle(dir)
  const raw = payload.backup
  if (!isObject(raw) || !isObject(raw.files)) throw new Error('备份格式不正确，缺少 files 字段')
  if (raw.version !== undefined && raw.version !== 1) throw new Error('不支持此备份版本')
  const entries: Entry[] = [
    ...ctx.entries,
    { key: 'feelingLinks', file: FILES.feelingLinks, enabled: !!ctx.feeling },
    { key: 'feeling', file: FILES.feeling, enabled: !!ctx.feeling },
  ]
  const changes: Change[] = []
  for (const entry of entries) {
    const value = raw.files[entry.key]
    if (value !== null && value !== undefined) changes.push(prepare(ctx, entry, value))
  }
  if (!changes.length) throw new Error('备份里没有可恢复的数据文件')
  mkdirSync(dir, { recursive: true })
  busy.add(dir)
  const touched: Change[] = []
  try {
    for (const { entry } of changes) active(entry)?.flushPending?.()
    ctx.feeling?.flushPending?.()
    const suffix = '.' + snapshotKind + '-' + Date.now() + '-' + randomUUID()
    for (const change of changes) snapshot(change, suffix)
    for (const change of changes) {
      const { entry, path, data } = change
      touched.push(change)
      if (entry.key === 'feeling' && ctx.feeling) await ctx.feeling.importState(data)
      else if (entry.key === 'feelingLinks' && ctx.feeling) ctx.feeling.importLinks(data)
      else {
        writeJsonAtomic(path, data, 2)
        active(entry)?.reload?.()
      }
    }
  } catch (error) {
    const failed: string[] = []
    for (const change of touched.reverse()) {
      const { entry } = change
      try {
        // 某些 reload 会在内存中推进时间并产生新的延时写，回退前先清掉。
        try { active(entry)?.flushPending?.() } finally { restoreDisk(change) }
        if (ctx.feeling && (entry.key === 'feeling' || entry.key === 'feelingLinks')) {
          const old = readState(change.path, entry.file)
          try {
            if (entry.key === 'feeling') await ctx.feeling.importState(old ?? { version: 1, axes: {}, notes: [] })
            else ctx.feeling.importLinks(old ?? { version: 1, entries: [] })
          } finally { restoreDisk(change) }
        } else active(entry)?.reload?.({ readOnly: true })
      } catch { failed.push(entry.file) }
    }
    if (failed.length) throw new Error('恢复失败，请核对快照及以下模块的状态：' + failed.join('、'), { cause: error })
    throw error
  } finally { busy.delete(dir) }
  const restored = changes.map(c => c.entry.file)
  const suffix = changes.some(c => c.entry.enabled === false) ? '（停用的模块将在启用后生效）' : ''
  return { message: '已恢复 ' + restored.join('、') + suffix + '。', restored }
}

function originalOf(name: string): string | undefined {
  const match = /^([a-z-]+\.json)\.corrupt-\d+$/.exec(name)
  return match && Object.values<string>(FILES).includes(match[1]) ? match[1] : undefined
}

export function listCorruptBackups(moduleDataDir: string): Array<{ name: string }> {
  try {
    return readdirSync(moduleDataDir, { withFileTypes: true })
      .filter(f => f.isFile() && originalOf(f.name)).map(f => ({ name: f.name }))
  } catch { return [] }
}

/** 仅恢复修复过且可解析的隔离文件。读不出的副本不能替换当前有效状态。 */
export function recoverCorruptBackup(
  ctx: BackupContext,
  payload: Record<string, unknown>,
): { message: string; name: string } {
  ensureIdle(ctx.moduleDataDir)
  const name = String(payload.name ?? '')
  const original = originalOf(name)
  const entry = ctx.entries.find(e => e.file === original)
  if (!original || !entry) throw new Error('无效的损坏备份名')
  const backupPath = assertPathWithin(join(ctx.moduleDataDir, name), [ctx.moduleDataDir])
  const change = prepare(ctx, entry, readState(backupPath, name))
  active(entry)?.flushPending?.()
  snapshot(change, '.before-restore-' + Date.now() + '-' + randomUUID())
  try {
    writeJsonAtomic(change.path, change.data)
    active(entry)?.reload?.()
  } catch (error) {
    try { active(entry)?.flushPending?.() } finally { restoreDisk(change) }
    active(entry)?.reload?.({ readOnly: true })
    throw error
  }
  unlinkSync(backupPath)
  return { message: '已从 ' + name + ' 恢复到 ' + original + '。', name: original }
}

/** 情绪引擎需要异步重建，面板走与整包导入相同的恢复路径。 */
export async function recoverForStudio(ctx: BackupContext, payload: Record<string, unknown>) {
  const name = String(payload.name ?? '')
  const original = originalOf(name)
  if (original !== FILES.feeling && original !== FILES.feelingLinks) return recoverCorruptBackup(ctx, payload)
  const path = assertPathWithin(join(ctx.moduleDataDir, name), [ctx.moduleDataDir])
  const key = original === FILES.feeling ? 'feeling' : 'feelingLinks'
  const data = readState(path, name)
  await importWorldBackup(ctx, { backup: { files: { [key]: data } } }, 'before-restore')
  unlinkSync(path)
  return { message: '已从 ' + name + ' 恢复到 ' + original + '。', name: original }
}
