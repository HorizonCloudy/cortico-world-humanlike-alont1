/**
 * 状态机（#58）在工坊：preview 与 simulate 都调用共享包的同一份纯解释器，
 * 同一输入得到同一计划；权限与包级判据与壳同形。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RULE_HARD_LIMITS,
  evaluateMachine,
  machineStateDeclaration,
  resolveStateValue,
  validatePack,
} from 'humanlike-playbook-schema'
import type { ModuleManifest, PackFile } from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { previewPack } from '../src/preview.ts'
import { simulateConversation } from '../src/simulate.ts'

const files = (): PackFile[] => [
  {
    path: 'playbook.yaml',
    text: [
      'id: machine-pack',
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
      '  - name: mood',
      '    type: enum',
      '    default: calm',
      '    values: [calm, tired]',
      'machine:',
      '  id: bond',
      '  initial: a',
      '  states: [a, b, c]',
      '  transitions:',
      '    - id: ab',
      '      from: a',
      '      to: b',
      '      when: always',
      '      actions:',
      '        - { type: set, state: mood, value: tired }',
      '    - id: bc',
      '      from: b',
      '      to: c',
      'machineLimits: {maxRounds: 1}',
      'tools:',
      '  - id: touch',
      '    implementation: builtin.clock_now',
      '    permissions: [session.read.clock, state.write.m1, prompt.inject.m1]',
      '',
    ].join('\n'),
  },
  { path: 'modules/m1/prompt.md', text: '状态机模块。\n' },
]

function modulesOf(): ModuleManifest[] {
  const result = validatePack({ files: files() }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  return [...result.modules]
}

const permissions = { m1: ['session.read.clock', 'state.write.m1', 'prompt.inject.m1'] }

test('预览：机器声明、保留状态名与共享解释器的示例计划都在', () => {
  const preview = previewPack(files(), { triggers: new Set(['always']) })
  assert.equal(preview.ok, true, preview.ok ? '' : JSON.stringify(preview.issues))
  if (!preview.ok) return
  const machine = preview.machine[0]
  assert.ok(machine !== undefined)
  assert.equal(machine.id, 'bond')
  assert.equal(machine.stateName, 'machine.bond')
  assert.deepEqual(machine.states, ['a', 'b', 'c'])
  assert.deepEqual(machine.limits, { ...RULE_HARD_LIMITS, maxRounds: 1 })
  assert.equal(machine.transitions[0]?.id, 'ab')
  assert.match(machine.transitions[0]?.when ?? '', /always/)
  assert.equal(machine.transitions[0]?.actions[0]?.permission, 'state.write.m1')

  // 机器状态是 #52 状态行，面板只读并标明归属。
  const row = preview.state.find((item) => item.name === 'machine.bond')
  assert.ok(row !== undefined)
  assert.equal(row.machine, 'bond')
  assert.equal(row.panel, false)

  // 同一输入同一结果：预览的计划就是直接调用共享解释器的结果。
  const module = modulesOf()[0]!
  const values: Record<string, unknown> = {}
  for (const declaration of module.state ?? []) {
    values[declaration.name] = resolveStateValue(declaration, undefined).value
  }
  const direct = evaluateMachine({
    machine: module.machine!,
    declarations: module.state ?? [],
    facts: new Set(['always']),
    values,
    limits: { ...RULE_HARD_LIMITS, maxRounds: 1 },
  })
  assert.deepEqual(machine.simulated.steps, direct.steps.map((step) => `${step.transitionId}: ${step.from} → ${step.to}`))
  assert.equal(machine.simulated.state, direct.state)
})

test('模拟：迁移按权限回放，机器状态写进同一份模拟状态', () => {
  const turns = simulateConversation({
    modules: modulesOf(),
    turns: [{ triggers: ['always'] }],
    permissions,
  })
  const turn = turns[0]!
  assert.deepEqual(
    turn.machineTransitions.map((item) => [item.transitionId, item.status]),
    [['ab', 'executed']],
  )
  assert.equal(turn.values['m1']?.['machine.bond'], 'b')
  assert.equal(turn.values['m1']?.['mood'], 'tired')
  assert.match(turn.limits.map((item) => item.reason).join(','), /propagation_limit/)
})

test('模拟：没有 state.write 权限时迁移被跳过并给原因', () => {
  const turns = simulateConversation({
    modules: modulesOf(),
    turns: [{ triggers: ['always'] }],
    permissions: { m1: ['session.read.clock'] },
  })
  const item = turns[0]?.machineTransitions[0]
  assert.equal(item?.status, 'skipped')
  assert.match(item?.reason ?? '', /未授权/)
  assert.equal(turns[0]?.values['m1']?.['machine.bond'], 'a')
})

test('同输入同结果：解释器是纯函数，重复求值不共享可变状态', () => {
  const module = modulesOf()[0]!
  const input = {
    machine: module.machine!,
    declarations: module.state ?? [],
    facts: new Set(['always']),
    values: Object.fromEntries(
      (module.state ?? []).map((declaration) => [
        declaration.name,
        resolveStateValue(declaration, undefined).value,
      ]),
    ),
  }
  const first = evaluateMachine(input)
  const second = evaluateMachine(input)
  assert.deepEqual(first, second)
  assert.notEqual(first.values, second.values)
  // 机器状态声明与状态表同一形状：enum、初始值、面板不可写。
  const declaration = machineStateDeclaration(module.machine!)
  assert.equal(declaration.type, 'enum')
  assert.equal(declaration.default, 'a')
  assert.equal(declaration.panel, false)
})
