import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { readJsonSafe, writeJsonAtomic } from './store-util.ts'
import { assertPathWithin } from './safety/path-guard.ts'

export interface ReloadableModule {
  reload?: () => void
  flushPending?: () => void
}

export interface BackupFeelingModule {
  importState: (raw: unknown) => Promise<void>
  importLinks: (raw: unknown) => void
}

export interface BackupContext {
  moduleDataDir: string
  feeling?: BackupFeelingModule
  entries: ReadonlyArray<{
    key: string
    file: string
    enabled?: boolean
    target?: ReloadableModule
  }>
}

/** 导出 12 份人味模块状态为统一备份对象。 */
export function exportWorldBackup(moduleDataDir: string) {
  const readJson = (name: string) => readJsonSafe<unknown>(join(moduleDataDir, name), () => null, name)
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    files: {
      affinity: readJson('affinity.json'),
      pulse: readJson('pulse.json'),
      feeling: readJson('feeling.json'),
      feelingLinks: readJson('feeling-links.json'),
      custom: readJson('custom.json'),
      learn: readJson('learn.json'),
      life: readJson('life.json'),
      together: readJson('together.json'),
      mind: readJson('mind.json'),
      voice: readJson('voice.json'),
      agency: readJson('agency.json'),
      rhythm: readJson('rhythm.json'),
      // 记忆只备份可读的元数据/关系/清单；向量二进制与原文用养成台「导出记忆」单独打包。
      memoryState: readJson('memory/state.json'),
      memoryRelations: readJson('memory/relations.json'),
      memoryManifest: readJson('memory/manifest.json'),
    },
  }
}

/** 从备份对象恢复模块状态，并即时重载已启用的内存实例。 */
export async function importWorldBackup(
  ctx: BackupContext,
  payload: Record<string, unknown>,
): Promise<{ message: string; restored: string[] }> {
  const raw = payload.backup && typeof payload.backup === 'object' ? payload.backup as Record<string, unknown> : null
  const files = raw?.files && typeof raw.files === 'object' ? raw.files as Record<string, unknown> : null
  if (!files) throw new Error('备份格式不正确：缺少 files 字段')
  mkdirSync(ctx.moduleDataDir, { recursive: true })
  const ts = Date.now()
  const restored: string[] = []
  const reloaded: string[] = []

  if (ctx.feeling && files.feeling && typeof files.feeling === 'object') {
    await ctx.feeling.importState(files.feeling)
    restored.push('feeling.json')
    reloaded.push('feeling.json')
  }
  if (ctx.feeling && files.feelingLinks && typeof files.feelingLinks === 'object') {
    ctx.feeling.importLinks(files.feelingLinks)
    restored.push('feeling-links.json')
    reloaded.push('feeling-links.json')
  }

  for (const entry of ctx.entries) {
    const content = files[entry.key]
    if (!content || typeof content !== 'object') continue
    if (entry.enabled !== false) entry.target?.flushPending?.()
    const targetPath = assertPathWithin(join(ctx.moduleDataDir, entry.file), [ctx.moduleDataDir])
    if (existsSync(targetPath)) {
      copyFileSync(targetPath, `${targetPath}.bak-${ts}`)
    }
    writeJsonAtomic(targetPath, content, 2)
    restored.push(entry.file)
    if (entry.target?.reload && entry.enabled !== false) {
      entry.target.reload()
      reloaded.push(entry.file)
    }
  }
  if (!restored.length) throw new Error('备份里没有可恢复的数据文件')
  const suffix = reloaded.length < restored.length ? '（未启用的模块文件已落盘，启用后生效）' : ''
  return { message: `已恢复 ${restored.join('、')} 并已即时生效${suffix}。`, restored }
}

/** 列出 `<dataDir>/humanlike/` 下被隔离的 `.corrupt-` 损坏备份。 */
export function listCorruptBackups(moduleDataDir: string): Array<{ name: string }> {
  let entries: string[] = []
  try { entries = readdirSync(moduleDataDir) } catch { return [] }
  return entries.filter((name) => name.includes('.corrupt-')).map((name) => ({ name }))
}

/** 从指定 `.corrupt-` 文件恢复状态，恢复前保留 `.before-restore-` 快照。 */
export function recoverCorruptBackup(
  ctx: BackupContext,
  payload: Record<string, unknown>,
): { message: string; name: string } {
  const name = String(payload.name ?? '')
  if (!name.includes('.corrupt-') || name.split(/[\\/]/).pop() !== name || !name) {
    throw new Error('无效的损坏备份名')
  }
  const originalName = name.replace(/\.corrupt-\d+$/, '')
  if (!originalName || originalName === name) throw new Error('无效的损坏备份名')
  mkdirSync(ctx.moduleDataDir, { recursive: true })
  const backupPath = assertPathWithin(join(ctx.moduleDataDir, name), [ctx.moduleDataDir])
  const targetPath = assertPathWithin(join(ctx.moduleDataDir, originalName), [ctx.moduleDataDir])
  if (!existsSync(backupPath)) throw new Error(`找不到损坏备份：${name}`)

  if (existsSync(targetPath)) {
    const snap = join(ctx.moduleDataDir, `${originalName}.before-restore-${Date.now()}`)
    copyFileSync(targetPath, snap)
  }
  if (existsSync(targetPath)) unlinkSync(targetPath)
  renameSync(backupPath, targetPath)

  const entry = ctx.entries.find((e) => e.file === originalName)
  try { entry?.target?.reload?.() } catch { /* 未启用或重载失败时保留磁盘结果 */ }
  return {
    message: `已从 ${name} 恢复到 ${originalName}（恢复前状态已另存 before-restore 快照，仅供人工核对）。`,
    name: originalName,
  }
}
