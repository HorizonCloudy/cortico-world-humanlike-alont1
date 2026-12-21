/**
 * 时间规则（#59）在工坊：注入时钟的内存回放。
 *
 * 与壳同一份共享解释器（evaluateTimeRules）：同一份规则、同一串时刻得到同一份计划。
 * 断言命中规则、意图、occurrence 与被硬限制挡住的原因；不执行包内代码、不读写存档。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validatePack, type ModuleManifest, type PackFile } from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { localPartsOf, renderSimulation, simulateConversation } from '../src/simulate.ts'

function files(moduleYaml: string): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: time-pack',
        "version: '0.1.0'",
        'schemaVersion: 1',
        'hostApi: 6',
        'modules: [modules/m1/module.yaml]',
        '',
      ].join('\n'),
    },
    { path: 'modules/m1/module.yaml', text: moduleYaml },
    { path: 'modules/m1/prompt.md', text: '时间规则模块。\n' },
  ]
}

const moduleYaml = (extra: string): string =>
  [
    'id: m1',
    'when: [always]',
    'unless: []',
    'inject: [turn_event]',
    'prompt: modules/m1/prompt.md',
    'state:',
    '  - name: mood',
    '    type: enum',
    '    default: calm',
    '    values: [calm, close]',
    extra,
    'tools:',
    '  - id: nudge',
    '    implementation: builtin.proactive_intent',
    '    permissions: [proactive.contact]',
    '',
  ].join('\n')

function modulesOf(extra: string): ModuleManifest[] {
  // 工坊用同一份校验器（WORKSHOP_IMPLEMENTATIONS 是共享内置实现表）。
  const result = validatePack(
    { files: files(moduleYaml(extra)) },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  )
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  return result.ok ? [...result.modules] : []
}

const DAILY = [
  'timeRules:',
  '  - id: morning',
  "    every: daily",
  "    at: '09:00'",
  '    text: 早上好',
  '    action: contact',
].join('\n')

const AFTER_STATE = [
  'timeRules:',
  '  - id: bond',
  '    every: after-state',
  '    state: mood',
  '    value: close',
  '    minutes: 10',
  '    text: 关系近了十分钟',
  '    action: celebrate',
].join('\n')

test('每天：注入时钟逐轮回放，到点只命中一次', () => {
  const turns = simulateConversation({
    modules: modulesOf(DAILY),
    timezone: 'UTC',
    turns: [
      { triggers: ['always'], at: '2026-01-05T08:59:00Z' },
      { triggers: ['always'], at: '2026-01-05T09:00:00Z' },
      { triggers: ['always'], at: '2026-01-05T18:00:00Z' },
      { triggers: ['always'], at: '2026-01-06T09:00:00Z' },
    ],
  })
  assert.equal(turns[0]?.time?.intents.length, 0)
  assert.equal(turns[1]?.time?.intents.length, 1)
  assert.equal(turns[1]?.time?.intents[0]?.eventKey, 'morning:d:2026-01-05')
  assert.equal(turns[2]?.time?.intents.length, 0)
  assert.equal(turns[3]?.time?.intents.length, 1)
  // occurrence 跨轮保留，去重键是本地日期。
  assert.equal(turns[1]?.time?.occurrences['m1']?.['morning']?.lastKey, 'd:2026-01-05')
})

test('时区用注入的本地部件：同一绝对时刻在 Asia/Shanghai 是 09:00', () => {
  const turns = simulateConversation({
    modules: modulesOf(DAILY),
    timezone: 'Asia/Shanghai',
    turns: [{ triggers: ['always'], at: '2026-01-05T01:00:00Z' }],
  })
  assert.equal(turns[0]?.time?.intents.length, 1)
})

test('after-state：状态在目标值时起算，满十分钟命中一次', () => {
  const turns = simulateConversation({
    modules: modulesOf(AFTER_STATE),
    timezone: 'UTC',
    state: { m1: { mood: 'close' } },
    turns: [
      { triggers: ['always'], at: '2026-01-05T09:00:00Z' },
      { triggers: ['always'], at: '2026-01-05T09:09:00Z' },
      { triggers: ['always'], at: '2026-01-05T09:10:00Z' },
      { triggers: ['always'], at: '2026-01-05T09:20:00Z' },
    ],
  })
  assert.equal(turns[0]?.time?.occurrences['m1']?.['bond']?.armedAt, Date.parse('2026-01-05T09:00:00Z'))
  assert.equal(turns[1]?.time?.intents.length, 0)
  assert.equal(turns[2]?.time?.intents.length, 1)
  assert.equal(turns[3]?.time?.intents.length, 0)
})

test('硬限制：maxIntentsPerTick 挡住第二条并给出原因', () => {
  const rules = [
    'timeRules:',
    '  - id: a',
    "    every: daily",
    "    at: '00:00'",
    '    text: A',
    '  - id: b',
    "    every: daily",
    "    at: '00:00'",
    '    text: B',
    'timeLimits:',
    '  maxIntentsPerTick: 1',
  ].join('\n')
  const turns = simulateConversation({
    modules: modulesOf(rules),
    timezone: 'UTC',
    turns: [{ triggers: ['always'], at: '2026-01-05T12:00:00Z' }],
  })
  assert.equal(turns[0]?.time?.intents.length, 1)
  assert.ok(turns[0]?.time?.blocked.some((block) => block.code === 'intent_limit'))
})

test('时区不合法：fail-closed，显示被挡原因而不是编造命中', () => {
  const turns = simulateConversation({
    modules: modulesOf(DAILY),
    timezone: 'Not/AZone',
    turns: [{ triggers: ['always'], at: '2026-01-05T09:00:00Z' }],
  })
  assert.equal(turns[0]?.time?.intents.length, 0)
  assert.ok(turns[0]?.time?.blocked.some((block) => block.code === 'timezone'))
})

test('报告文本包含意图、被挡原因与 occurrence', () => {
  const turns = simulateConversation({
    modules: modulesOf(DAILY),
    timezone: 'UTC',
    turns: [{ triggers: ['always'], at: '2026-01-05T09:00:00Z' }],
  })
  const text = renderSimulation(turns)
  assert.match(text, /时间 2026-01-05T09:00:00\.000Z（UTC）/)
  assert.match(text, /意图 m1\/morning（morning:d:2026-01-05）：早上好/)
  assert.match(text, /occurrence m1\/morning：lastKey=d:2026-01-05/)
})

test('localPartsOf：合法时区给部件，非法时区 undefined', () => {
  const parts = localPartsOf(Date.parse('2026-01-05T01:00:00Z'), 'Asia/Shanghai')
  assert.deepEqual(parts, { dayKey: '2026-01-05', minutes: 9 * 60, weekday: 1 })
  assert.equal(localPartsOf(Date.parse('2026-01-05T01:00:00Z'), 'Not/AZone'), undefined)
})

test('时间回放用无上下文计划：at-only 轮也触发，direct_request 模块不被时间触发（审查 M52）', () => {
  // 壳的时间 tick 按 always / speaker_unknown 挂载，与当轮触发词无关。
  const unknownModules = modulesOf(DAILY).map((module) => ({ ...module, when: ['speaker_unknown'] }))
  const atOnly = simulateConversation({
    modules: unknownModules,
    timezone: 'UTC',
    turns: [{ triggers: [], at: '2026-01-05T09:00:00Z' }],
  })
  assert.equal(atOnly[0]?.time?.intents.length, 1, '壳会触发它，模拟也要触发')

  const requestModules = modulesOf(DAILY).map((module) => ({ ...module, when: ['direct_request'] }))
  const requested = simulateConversation({
    modules: requestModules,
    timezone: 'UTC',
    turns: [{ triggers: ['direct_request'], at: '2026-01-05T09:00:00Z' }],
  })
  assert.deepEqual(requested[0]?.mounted, ['m1'], '当轮规则仍按当轮计划挂载')
  assert.equal(requested[0]?.time?.intents.length, 0, '壳的时间 tick 不挂载它，模拟也不能触发')
})

test('时钟回拨：这一轮不触发、状态不变，锚点不跟着退', () => {
  const turns = simulateConversation({
    modules: modulesOf(DAILY),
    timezone: 'UTC',
    turns: [
      { triggers: ['always'], at: '2026-01-06T09:00:00Z' },
      { triggers: ['always'], at: '2026-01-05T09:30:00Z' },
      { triggers: ['always'], at: '2026-01-06T09:30:00Z' },
    ],
  })
  assert.equal(turns[0]?.time?.intents.length, 1)
  assert.equal(turns[1]?.time?.intents.length, 0)
  assert.equal(turns[1]?.time?.blocked.some((block) => block.code === 'rollback'), true)
  // 回拨那一轮不改 occurrence：去重键仍是 01-06。
  assert.equal(turns[1]?.time?.occurrences['m1']?.['morning']?.lastKey, 'd:2026-01-06')
  // 时钟追平后也不重复触发同一天。
  assert.equal(turns[2]?.time?.intents.length, 0)
})
