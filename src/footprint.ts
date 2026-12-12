import type { ToolDef } from 'cortico/core/types.ts'
import type { HumanlikeConfigSection } from './config.ts'
import type { PromptReport } from './prompt.ts'
import {
  MODULE_NAMES,
  isPreset,
  selectedModules,
  type Footprint,
  type Preferences,
  type CostKey,
  type Cost,
} from './scenes.ts'

const cost = (): Cost => ({
  prefix: { bytes: 0, approxTokens: 0 },
  tools: { count: 0, bytes: 0, approxTokens: 0 },
})
export function preferences(cfg: HumanlikeConfigSection): Preferences {
  return {
    reach: cfg.life.reachOut === true,
    nudge: cfg.feeling.nudgeAfterHours > 0,
    collect: cfg.voice.learn.enabled === true,
    buffer: cfg.voice.learn.bufferCap,
  }
}
/**
 * Count the actual selected prompt and declarations in memory. Do not send
 * snippets, tool defaults, paths, contact or session identifiers to this RPC.
 */
export function measureFootprint(
  cfg: HumanlikeConfigSection,
  prefs: Preferences,
  builtin: boolean,
  report: PromptReport,
  tools: readonly Pick<ToolDef, 'name' | 'description' | 'parameters'>[],
  owners: ReadonlyMap<string, CostKey>,
): Footprint {
  const rows = Object.fromEntries([...MODULE_NAMES, 'base'].map((key) => [key, cost()])) as Record<
    CostKey,
    Cost
  >
  const total = cost()
  for (const part of report.segments) {
    const key = MODULE_NAMES.find((id) => id === part.name) ?? 'base'
    rows[key].prefix.bytes += part.bytes
  }
  for (const { name, description, parameters } of tools) {
    const row = rows[owners.get(name) ?? 'base'].tools
    const size = Buffer.byteLength(JSON.stringify({ name, description, parameters }))
    row.bytes += size
    row.count++
    total.tools.bytes += size
    total.tools.count++
  }
  total.prefix.bytes = report.bytes
  for (const row of [total, ...Object.values(rows)]) {
    row.prefix.approxTokens = Math.round(row.prefix.bytes / 2.2)
    row.tools.approxTokens = Math.round(row.tools.bytes / 2.2)
  }
  const preset = isPreset(cfg.preset) ? cfg.preset : 'custom'
  return {
    preset,
    custom: selectedModules('custom', cfg.modules),
    live: selectedModules(preset, cfg.modules),
    prefs,
    total,
    rows,
    builtin,
  }
}
