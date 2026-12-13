/**
 * 人味健康自检（humanlike_doctor）：
 * 汇总子模块开关、数据文件完整性、节律闸门、自主性快照、跨 World 事件流及最终前缀体积。
 * 独立于 HumanlikeWorld 生命周期，只读不写任何状态。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { World, WorldHost } from 'cortico/core/types.ts'

import type { AgencyEngine } from './agency.ts'
import type { HumanlikeModuleName } from './config.ts'
import type { CrossWorldAggregator } from './cross-world.ts'
import type { RhythmScheduler } from './rhythm.ts'
import { readConsent } from './safety/consent-ledger.ts'

import type { PromptReport } from './prompt.ts'

export interface DoctorContext {
  dataDir: string
  moduleDataDir: string
  host: WorldHost | null
  modules: ReadonlyArray<{ id: HumanlikeModuleName; world: World }>
  rhythm: RhythmScheduler
  agency: AgencyEngine
  crossWorld: CrossWorldAggregator
  promptReport: () => Promise<PromptReport>
}

const USAGE_WINDOW = 64 * 1024

/** 固定打开时的大小，只读账本末尾。先定位完整行再解码，避免截断多字节字符。 */
async function usageHealth(file: string) {
  const report = { sampled: false, bytesRead: 0, skippedFirstLine: false, checkedLines: 0 }
  try {
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      report.sampled = size > USAGE_WINDOW
      const length = Math.min(size, USAGE_WINDOW)
      const buf = Buffer.alloc(length)
      while (report.bytesRead < length) {
        const offset = report.bytesRead
        const { bytesRead } = await handle.read(buf, offset, length - offset, size - length + offset)
        if (!bytesRead) return { ...report, status: 'unverified', reason: 'file-changed' }
        report.bytesRead += bytesRead
      }
      // 不能判断窗口外前一字节是否为换行。保守跳过首个换行及之前的片段。
      const lf = report.sampled ? buf.indexOf(0x0a) : -1
      report.skippedFirstLine = report.sampled && lf !== 0
      const start = report.sampled && lf < 0 ? length : lf + 1
      for (const line of buf.toString('utf8', start).split(/\r?\n/)) {
        if (!line) continue
        JSON.parse(line)
        report.checkedLines++
      }
      if (report.sampled && !report.checkedLines) {
        return { ...report, status: 'unverified', reason: 'no-complete-line' }
      }
      return { ...report, status: 'healthy' }
    } finally { await handle.close() }
  } catch {
    return { ...report, status: 'invalid' }
  }
}

export async function buildDoctorSnapshot(ctx: DoctorContext): Promise<Record<string, unknown>> {
  const moduleIds: HumanlikeModuleName[] = ['affinity', 'life', 'together', 'mind', 'pulse', 'learn', 'clock', 'real', 'voice', 'feeling']
  const enabled = Object.fromEntries(moduleIds.map((id) => [id, ctx.modules.some((mod) => mod.id === id)]))
  const fileSpecs: Array<{ owner: string; file: string }> = [
    { owner: 'affinity', file: join(ctx.moduleDataDir, 'affinity.json') },
    { owner: 'life', file: join(ctx.moduleDataDir, 'life.json') },
    { owner: 'together', file: join(ctx.moduleDataDir, 'together.json') },
    { owner: 'mind', file: join(ctx.moduleDataDir, 'mind.json') },
    { owner: 'pulse', file: join(ctx.moduleDataDir, 'pulse.json') },
    { owner: 'feeling', file: join(ctx.moduleDataDir, 'feeling.json') },
    { owner: 'learn', file: join(ctx.moduleDataDir, 'learn.json') },
    { owner: 'voice', file: join(ctx.moduleDataDir, 'voice.json') },
    { owner: 'custom', file: join(ctx.moduleDataDir, 'custom.json') },
    { owner: 'rhythm', file: join(ctx.moduleDataDir, 'rhythm.json') },
    { owner: 'agency', file: join(ctx.moduleDataDir, 'agency.json') },
    { owner: 'real', file: join(ctx.dataDir, 'usage.jsonl') },
  ]
  let entries: string[] = []
  try { entries = readdirSync(ctx.moduleDataDir) } catch { /* first run may not have created the directory */ }
  const corruptBackups = entries.filter((entry) => entry.includes('.corrupt-'))
  const fileHealth = await Promise.all(fileSpecs.map(async ({ owner, file }) => {
    const info = { owner, file: basename(file) }
    if (!existsSync(file)) return { ...info, status: 'missing' }
    if (file.endsWith('.jsonl')) return { ...info, ...await usageHealth(file) }
    try {
      JSON.parse(readFileSync(file, 'utf8'))
      return { ...info, status: 'healthy' }
    } catch {
      return { ...info, status: 'invalid' }
    }
  }))

  const { bytes, approxTokens, segments } = await ctx.promptReport()
  const trace = await ctx.crossWorld.today(ctx.host)
  return {
    modules: enabled,
    dataFiles: fileHealth,
    corruptBackups,
    consentLedger: readConsent(ctx.moduleDataDir, 10),
    rhythm: ctx.rhythm.status(),
    agency: ctx.agency.modelStatus(),
    crossWorld: {
      available: trace.available,
      day: trace.day,
      eventCount: trace.timeline.length,
      qqGroupMessages: trace.qq.groupMessages,
      qqPrivateMessages: trace.qq.privateMessages,
    },
    prefix: {
      segments,
      bytes,
      approxTokens,
    },
  }
}
