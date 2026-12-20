/**
 * 行为调试器在工坊侧的测试（#56）：
 * - 共享解释器 + 内存回放 + 注入时钟：同一输入同一输出，有上限；
 * - 非法包 fail-closed，返回校验原因；
 * - 与壳一致：同一份包/事实/状态/时刻，经壳的 humanlike_debug 与工坊的 workshop_debug
 *   得到逐字相同的共享分节（跨包往返一条）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEBUG_REDACTION_OPEN,
  deriveStateScope,
  resolveStateValue,
  validatePack,
  type ModuleManifest,
  type PackFile,
} from 'humanlike-playbook-schema'
import { debugWorkshopPack } from '../src/debug.ts'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { TOOL_DEBUG, HUMANLIKE_WORKSHOP } from '../src/world.ts'
import { runDebug, type DebugPorts } from '../../cortico-world-humanlike-remake/src/debug.ts'
import { call, callContext, harness, textOf } from './helpers/harness.ts'

const PACK = 'debug-parity'
const AT = Date.parse('2026-01-06T09:00:00Z')

const files = (): PackFile[] => [
  {
    path: 'playbook.yaml',
    text: [
      `id: ${PACK}`,
      "version: '0.1.0'",
      'schemaVersion: 1',
      'hostApi: 6',
      'modules: [modules/m1/module.yaml, modules/m2/module.yaml]',
      '',
    ].join('\n'),
  },
  {
    path: 'modules/m1/module.yaml',
    text: [
      'id: m1',
      'when: [direct_request]',
      'unless: []',
      'inject: [tool_receipt]',
      'prompt: modules/m1/prompt.md',
      'state:',
      '  - name: energy',
      '    type: number',
      '    default: 50',
      '    min: 0',
      '    max: 100',
      '    scope: [pack]',
      '  - name: note',
      '    type: string',
      "    default: calm",
      '    scope: [pack]',
      'rules:',
      '  - id: drain',
      '    when: { state: energy, op: gte, value: 60 }',
      '    actions:',
      '      - { type: decrease, state: energy, by: 10 }',
      '  - id: stamp',
      '    when: direct_request',
      '    actions:',
      '      - { type: set, state: note, value: calm }',
      'timeRules:',
      '  - { id: morning, every: daily, at: "08:00", text: 早安, action: contact }',
      '  - { id: cooldown, every: cooldown, minutes: 30, text: 歇一会, action: checkin }',
      'tools:',
      '  - id: read',
      '    implementation: builtin.local_dictionary',
      '    permissions: [dictionary.read_current_session]',
      '  - id: nudge',
      '    implementation: builtin.local_dictionary',
      '    permissions: [proactive.contact, dictionary.read_current_session]',
      '',
    ].join('\n'),
  },
  {
    path: 'modules/m2/module.yaml',
    text: [
      'id: m2',
      'when: [scene_group]',
      'unless: []',
      'inject: [turn_event]',
      'prompt: modules/m2/prompt.md',
      'tools: []',
      '',
    ].join('\n'),
  },
  { path: 'modules/m1/prompt.md', text: '模块一。\n' },
  { path: 'modules/m2/prompt.md', text: '模块二。\n' },
]

function modulesOf(): ModuleManifest[] {
  const result = validatePack({ files: files() }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  return [...result.modules]
}

/** 从文本里取一节（到下一个 `## ` 为止），用来逐节比对壳与工坊。 */
function sectionOf(text: string, title: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === `## ${title}`)
  if (start < 0) return ''
  const body: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.startsWith('## ')) break
    body.push(line)
  }
  return body.join('\n')
}

test('工坊调试：挂载、逐原子触发树、作用域、规则与时间都在同一份回放里', () => {
  const result = debugWorkshopPack({
    files: files(),
    moduleId: 'm1',
    triggers: ['direct_request'],
    state: { m1: { energy: 80, note: 'calm' } },
    at: AT,
    timezone: 'UTC',
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  const text = result.document.text
  assert.match(text, /- m1：挂载/)
  assert.match(text, /- m2：跳过（when_unmatched/)
  assert.match(text, /direct_request = true/)
  assert.match(text, /结论：放行/)
  assert.match(text, /- drain：when = true/)
  assert.match(text, /morning（每天 08:00）：到期/)
  assert.ok(result.document.chars <= 8192)
})

test('工坊调试：同一输入同一输出；上限可降低并显式截断', () => {
  const input = {
    files: files(),
    moduleId: 'm1',
    triggers: ['direct_request'],
    state: { m1: { energy: 80, note: 'calm' } },
    at: AT,
    timezone: 'UTC',
  }
  const first = debugWorkshopPack(input)
  const second = debugWorkshopPack(input)
  assert.deepEqual(first, second)
  const capped = debugWorkshopPack({ ...input, maxChars: 120 })
  assert.equal(capped.ok, true)
  if (!capped.ok) return
  assert.ok(capped.document.chars <= 120)
  assert.equal(capped.document.truncated, true)
  assert.match(capped.document.text, /\[truncated: 输出超过 120 字符上限\]/)
})

test('工坊调试：非法包 fail-closed，返回校验原因', () => {
  const result = debugWorkshopPack({
    files: [{ path: 'playbook.yaml', text: 'id: broken\n' }],
    at: AT,
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.text, /playbook|schemaVersion|version/)
})

test('工坊调试：工具已登记，参数面只读且能跑通', async (t) => {
  const h = await harness(t)
  const tool = h.world.tools().find((item) => item.name === TOOL_DEBUG)
  assert.ok(tool)
  assert.deepEqual(tool.tags, ['read'])
  const outcome = await call(
    h.world,
    TOOL_DEBUG,
    { files: files(), triggers: ['direct_request'], at: new Date(AT).toISOString() },
    callContext(),
  )
  assert.match(textOf(outcome), /挂载计划/)
  assert.equal(HUMANLIKE_WORKSHOP.describe?.tools.some((item) => item.name === TOOL_DEBUG), true)
})

test('跨包往返：同一份输入，壳与工坊得到逐字相同的共享分节', () => {
  const modules = modulesOf()
  const triggers = new Set(['direct_request'])
  const values: Record<string, unknown> = { energy: 80, note: 'calm' }
  const declarations = modules.find((module) => module.id === 'm1')?.state ?? []

  const workshop = debugWorkshopPack({
    files: files(),
    moduleId: 'm1',
    triggers: [...triggers],
    state: { m1: values },
    at: AT,
    timezone: 'UTC',
  })
  assert.equal(workshop.ok, true)
  if (!workshop.ok) return

  const ports: DebugPorts = {
    now: () => AT,
    timezone: () => 'UTC',
    packs: () => [{ id: PACK, version: '0.1.0', modules }],
    failures: () => [],
    session: () => 'sess-parity',
    facts: () => ({ triggers }),
    evaluable: () => new Set(['always', 'direct_request', 'scene_group', 'speaker_known', 'speaker_unknown']),
    unevaluable: () => [],
    states: (_pack, _moduleId, request) => ({
      states: declarations.map((declaration) => {
        const derived = deriveStateScope(declaration, request)
        const value = resolveStateValue(declaration, values[declaration.name]).value
        return {
          declaration,
          scope: derived.scope,
          packLevel: derived.packLevel,
          missing: derived.missing,
          visible: true,
          ...(derived.missing.length === 0 ? { value } : {}),
        }
      }),
    }),
    scope: (pack) => ({
      request: { pack: pack.id },
      facts: {
        action: 'read',
        now: AT,
        speakers: new Set<string>(),
        workScene: false,
        scene: 'default',
        plane: 'management',
      },
    }),
    occurrences: () => ({ occurrences: {} }),
    grants: () => [],
    levelRanks: { A: 0, B: 1, C: 2 },
    enablement: () => false,
    history: () => [],
    record: () => {},
    maxChars: () => 8192,
  }

  const run = (args: Record<string, unknown>): string =>
    runDebug(args, undefined, ports, { redaction: DEBUG_REDACTION_OPEN })
  const at = new Date(AT).toISOString()

  assert.equal(sectionOf(run({ kind: 'plan' }), '挂载计划'), sectionOf(workshop.document.text, '挂载计划'))
  assert.equal(
    sectionOf(run({ kind: 'when', moduleId: 'm1' }), '触发树'),
    sectionOf(workshop.document.text, '触发树'),
  )
  assert.equal(
    sectionOf(run({ kind: 'rules', moduleId: 'm1' }), '规则求值'),
    sectionOf(workshop.document.text, '规则求值'),
  )
  assert.equal(
    sectionOf(run({ kind: 'time', moduleId: 'm1', at }), '时间规则'),
    sectionOf(workshop.document.text, '时间规则'),
  )
  // 作用域：壳的输出分成「声明」与「判定」两节，工坊只有「作用域」一节；比对判定正文。
  assert.equal(
    sectionOf(run({ kind: 'scope', moduleId: 'm1' }), '判定 m1.energy'),
    sectionOf(workshop.document.text, '作用域 m1.energy'),
  )
})
