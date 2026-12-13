/**
 * 人味健康自检（humanlike_doctor）：
 * 汇总子模块开关、数据文件完整性、节律闸门、自主性快照、跨 World 事件流及最终前缀体积。
 * 独立于 HumanlikeWorld 生命周期，只读不写任何状态。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { World, WorldHost } from 'cortico/core/types.ts'

import type { AgencyEngine } from './agency.ts'
import type { HumanlikeModuleName } from './config.ts'
import type { CrossWorldAggregator } from './cross-world.ts'
import type { CustomStore } from './custom-store.ts'
import type { RhythmScheduler } from './rhythm.ts'
import { readConsent } from './safety/consent-ledger.ts'

const APPROX_BYTES_PER_TOKEN = 2.2

export interface DoctorContext {
  dataDir: string
  moduleDataDir: string
  envPromptFile: string
  host: WorldHost | null
  modules: ReadonlyArray<{ id: HumanlikeModuleName; world: World }>
  custom: CustomStore
  rhythm: RhythmScheduler
  agency: AgencyEngine
  crossWorld: CrossWorldAggregator
  envPromptVars: () => Promise<Record<string, string>>
  renderModuleSection: (id: HumanlikeModuleName, vars: Record<string, string>) => string
}

export async function buildDoctorSnapshot(ctx: DoctorContext): Promise<Record<string, unknown>> {
  const moduleIds: HumanlikeModuleName[] = ['affinity', 'life', 'together', 'mind', 'pulse', 'learn', 'clock', 'real', 'voice', 'feeling', 'memory', 'social']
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
    { owner: 'memory', file: join(ctx.moduleDataDir, 'memory', 'manifest.json') },
    { owner: 'memory', file: join(ctx.moduleDataDir, 'memory', 'state.json') },
    { owner: 'memory', file: join(ctx.moduleDataDir, 'memory', 'relations.json') },
    { owner: 'memory', file: join(ctx.moduleDataDir, 'memory', 'records.jsonl') },
    { owner: 'social', file: join(ctx.moduleDataDir, 'social', 'social.json') },
    { owner: 'custom', file: join(ctx.moduleDataDir, 'custom.json') },
    { owner: 'rhythm', file: join(ctx.moduleDataDir, 'rhythm.json') },
    { owner: 'agency', file: join(ctx.moduleDataDir, 'agency.json') },
    { owner: 'real', file: join(ctx.dataDir, 'usage.jsonl') },
  ]
  let entries: string[] = []
  try { entries = readdirSync(ctx.moduleDataDir) } catch { /* first run may not have created the directory */ }
  const corruptBackups = entries.filter((entry) => entry.includes('.corrupt-'))
  const fileHealth = fileSpecs.map(({ owner, file }) => {
    if (!existsSync(file)) return { owner, file: file.split(/[\\/]/).pop(), status: 'missing' }
    try {
      const raw = readFileSync(file, 'utf8')
      if (file.endsWith('.jsonl')) {
        for (const line of raw.split(/\r?\n/).filter(Boolean)) JSON.parse(line)
      } else JSON.parse(raw)
      return { owner, file: file.split(/[\\/]/).pop(), status: 'healthy' }
    } catch {
      return { owner, file: file.split(/[\\/]/).pop(), status: 'invalid' }
    }
  })

  const prefixVars = await ctx.envPromptVars()
  const segments: Array<{ name: string; bytes: number; approxTokens: number }> = []
  const addSegment = (name: string, text: string) => {
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes) segments.push({ name, bytes, approxTokens: Math.round(bytes / APPROX_BYTES_PER_TOKEN) })
  }
  addSegment('rpBoost', prefixVars['humanlike.rpBoost'] ?? '')
  for (const mod of ctx.modules) {
    const values = await mod.world.envPromptVars()
    addSegment(mod.id, ctx.renderModuleSection(mod.id, values ?? {}))
  }
  addSegment('customModules', ctx.custom.renderEnabledModules().join('\n\n'))
  // 总量按最终模板渲染计算：segments 只做模块细分，不再与聚合段 humanlike.sections 重复累加。
  let doctorTpl = readFileSync(ctx.envPromptFile, 'utf8')
  for (const [k, v] of Object.entries(prefixVars)) doctorTpl = doctorTpl.replaceAll(`{{${k}}}`, v)
  const totalBytes = Buffer.byteLength(doctorTpl.trim(), 'utf8')

  const trace = await ctx.crossWorld.today(ctx.host)
  return {
    modules: enabled,
    dataFiles: fileHealth,
    corruptBackups,
    consentLedger: readConsent(ctx.moduleDataDir, 10),
    rhythm: ctx.rhythm.status(),
    agency: ctx.agency.snapshot(),
    crossWorld: {
      available: trace.available,
      day: trace.day,
      eventCount: trace.timeline.length,
      qqGroupMessages: trace.qq.groupMessages,
      qqPrivateMessages: trace.qq.privateMessages,
    },
    prefix: {
      segments,
      bytes: totalBytes,
      approxTokens: Math.round(totalBytes / APPROX_BYTES_PER_TOKEN),
    },
  }
}
