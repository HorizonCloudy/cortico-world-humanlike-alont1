/**
 * 只读前缀体检：读一份 custom.json，按养成台同口径渲染自定义段并输出体检结果。
 * 用法：npx tsx scripts/check-prefix-health.ts <custom.json> [real,clock]
 */
import { readFileSync } from 'node:fs'
import { auditPromptHealth } from '../src/prompt-health.ts'
import type { HumanlikeModuleName } from '../src/config.ts'

const file = process.argv[2]
if (!file) {
  console.error('用法：npx tsx scripts/check-prefix-health.ts <custom.json> [real,clock]')
  process.exit(2)
}

interface CustomFile {
  customPrompt?: string
  modules?: Array<{ title: string; content: string; enabled?: boolean; scope?: string }>
}

const data = JSON.parse(readFileSync(file, 'utf8')) as CustomFile
const scopeTag = (scope?: string): string =>
  scope === 'private' ? '（仅私聊生效）' : scope === 'group' ? '（仅群聊生效）' : ''
const sections = (data.modules ?? [])
  .filter((m) => m.enabled !== false && m.content)
  .map((m) => `## ${m.title}${scopeTag(m.scope)}\n${m.content}`)
const combined = `${data.customPrompt ?? ''}\n${sections.join('\n\n')}`.trim()
const enabledIds = (process.argv[3] ?? '').split(',').filter(Boolean) as HumanlikeModuleName[]

console.log(`启用模块：${sections.length}，渲染长度：${combined.length}`)
const warnings = auditPromptHealth({
  customPrompt: data.customPrompt ?? '',
  customSections: sections.join('\n\n'),
  enabledIds,
})
if (!warnings.length) console.log('无警示')
for (const warning of warnings) console.log(`⚠ ${warning}`)
