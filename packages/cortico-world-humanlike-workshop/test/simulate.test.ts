/**
 * 工坊的规则模拟（#53）：共享解释器 + 内存状态，与壳同一套权限/包级判据。
 *
 * 只验证纯函数：不执行包内代码、不读写存档。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validatePack } from 'humanlike-playbook-schema'
import type { ModuleManifest, PackFile } from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { renderSimulation, simulateConversation } from '../src/simulate.ts'

const files = (): PackFile[] => [
  {
    path: 'playbook.yaml',
    text: [
      'id: sim-pack',
      "version: '0.1.0'",
      'schemaVersion: 1',
      'hostApi: 6',
      'modules: [modules/m1/module.yaml]',
      '',
    ].join('\n'),
  },
  {
    path: 'modules/m1/module.yaml',
    text: [
      'id: m1',
      'when: always',
      'unless: []',
      'inject: [turn_event]',
      'prompt: modules/m1/prompt.md',
      'state:',
      '  - name: energy',
      '    type: number',
      '    default: 50',
      '    min: 0',
      '    max: 100',
      '  - name: mood',
      '    type: enum',
      '    default: calm',
      '    values: [calm, tired]',
      '  - name: global_note',
      '    type: string',
      "    default: ''",
      '    scope: [pack]',
      'rules:',
      '  - id: cheer',
      '    when:',
      '      all:',
      '        - direct_request',
      '        - { state: mood, op: eq, value: calm }',
      '    actions:',
      '      - { type: increase, state: energy, by: 5 }',
      '      - { type: set, state: mood, value: tired }',
      "      - { type: expression, text: '精力 {{state.energy}}' }",
      '  - id: stamp',
      "    when: { state: global_note, op: eq, value: '' }",
      '    actions:',
      '      - { type: set, state: global_note, value: x }',
      'tools:',
      '  - id: touch',
      '    implementation: builtin.clock_now',
      '    permissions: [session.read.clock, state.write.m1, prompt.inject.m1]',
      '',
    ].join('\n'),
  },
  { path: 'modules/m1/prompt.md', text: '模拟模块。\n' },
]

function modulesOf(): ModuleManifest[] {
  const result = validatePack({ files: files() }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  return [...result.modules]
}

const permissions = { m1: ['session.read.clock', 'state.write.m1', 'prompt.inject.m1'] }

test('模拟：命中规则、执行动作、生成表达', () => {
  const turns = simulateConversation({
    modules: modulesOf(),
    turns: [{ triggers: ['direct_request'] }],
    permissions,
  })
  assert.equal(turns.length, 1)
  const turn = turns[0]!
  assert.deepEqual(turn.mounted, ['m1'])
  assert.deepEqual(turn.hits.map((hit) => hit.ruleId), ['cheer', 'stamp'])
  assert.deepEqual(turn.actions.map((action) => `${action.ruleId}#${action.actionIndex}`), [
    'cheer#0',
    'cheer#1',
  ])
  assert.deepEqual(turn.expressions, [{ moduleId: 'm1', ruleId: 'cheer', text: '精力 55' }])
  // 包级动作被跳过，不写值。
  assert.deepEqual(turn.skips.map((skip) => skip.ruleId), ['stamp'])
  assert.ok(turn.skips[0]?.reason.includes('包级范围只读'))
  assert.equal(turn.values['m1']?.['energy'], 55)
  assert.equal(turn.values['m1']?.['mood'], 'tired')
  assert.equal(turn.values['m1']?.['global_note'], '')
})

test('模拟：权限未覆盖时跳过，并显示需要的权限', () => {
  const turns = simulateConversation({
    modules: modulesOf(),
    turns: [{ triggers: ['direct_request'] }],
    permissions: { m1: ['session.read.clock'] },
  })
  const turn = turns[0]!
  assert.equal(turn.actions.length, 0)
  assert.ok(turn.skips.length >= 2)
  assert.ok(turn.skips.every((skip) => skip.permission === 'state.write.m1'))
  assert.ok(turn.skips[0]?.reason.includes('未授权'))
  assert.equal(turn.values['m1']?.['energy'], 50)
})

test('模拟：多轮状态延续，停用模块不执行', () => {
  const turns = simulateConversation({
    modules: modulesOf(),
    turns: [
      { triggers: ['direct_request'] },
      { triggers: ['direct_request'] },
      { triggers: ['direct_request'], disabled: ['m1'] },
    ],
    permissions,
  })
  // 第一轮 mood 变 tired，第二轮 cheer 不再命中。
  assert.deepEqual(turns[1]?.hits.map((hit) => hit.ruleId), ['stamp'])
  assert.equal(turns[1]?.values['m1']?.['energy'], 55)
  assert.deepEqual(turns[2]?.mounted, [])
  assert.equal(turns[2]?.values['m1']?.['energy'], 55)
})

test('模拟：结果确定，报告含命中与终态', () => {
  const options = { modules: modulesOf(), turns: [{ triggers: ['direct_request'] }], permissions }
  assert.deepEqual(simulateConversation(options), simulateConversation(options))
  const text = renderSimulation(simulateConversation(options))
  assert.ok(text.includes('模拟对话（1 轮）'))
  assert.ok(text.includes('命中 m1/cheer'))
  assert.ok(text.includes('执行 m1/cheer#0'))
  assert.ok(text.includes('表达 m1/cheer：精力 55'))
  assert.ok(text.includes('最终状态：'))
})

test('模拟：初始状态来自调用方，缺省按声明默认值', () => {
  const turns = simulateConversation({
    modules: modulesOf(),
    turns: [{ triggers: [] }],
    state: { m1: { mood: 'tired', energy: 10 } },
    permissions,
  })
  // cheer 条件不满足（mood 已是 tired）；stamp 命中但包级跳过。
  assert.deepEqual(turns[0]?.hits.map((hit) => hit.ruleId), ['stamp'])
  assert.equal(turns[0]?.values['m1']?.['energy'], 10)
})
