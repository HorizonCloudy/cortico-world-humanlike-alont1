/**
 * 工坊的模块事件（#57）：预览声明与内存回放。
 *
 * 只验证纯函数：不执行包内代码、不读写存档、不碰授权。
 * - previewPack 列出每模块的 emit / on 与字段范围；
 * - simulateEventChain 用共享解释器回放，处理器动作只落在内存状态表上；
 * - 循环与上限截断如实显示，每步带作用域；
 * - 同一输入得到同一结果（确定性）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validatePack, type ModuleManifest, type PackFile, type ScopeDescriptor } from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { previewPack } from '../src/preview.ts'
import { renderPreview } from '../src/preview-render.ts'
import { simulateEventChain } from '../src/events.ts'

const REQUEST: ScopeDescriptor = {
  pack: 'event-pack',
  location: { kind: 'private', id: 'u-a' },
  session: 'sess-a',
  subject: 'u-a',
}

const file = (path: string, text: string): PackFile => ({ path, text })

function moduleFile(id: string, lines: readonly string[]): PackFile {
  return file(
    `modules/${id}/module.yaml`,
    [
      `id: ${id}`,
      'when: [always]',
      'unless: []',
      'inject: [tool_receipt]',
      `prompt: modules/${id}/prompt.md`,
      ...lines,
      '',
    ].join('\n'),
  )
}

function packFiles(modules: Readonly<Record<string, readonly string[]>>): PackFile[] {
  const ids = Object.keys(modules)
  return [
    file(
      'playbook.yaml',
      [
        'id: event-pack',
        "version: '0.1.0'",
        'schemaVersion: 1',
        'hostApi: 6',
        `modules: [${ids.map((id) => `modules/${id}/module.yaml`).join(', ')}]`,
        '',
      ].join('\n'),
    ),
    ...ids.map((id) => moduleFile(id, modules[id] ?? [])),
    ...ids.map((id) => file(`modules/${id}/prompt.md`, `模块 ${id} 的提示词。\n`)),
  ]
}

function modulesOf(files: readonly PackFile[]): readonly ModuleManifest[] {
  const result = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  return result.ok ? result.modules : []
}

const deliveryPack = (): PackFile[] =>
  packFiles({
    m1: [
      'state:',
      '  - name: mood',
      '    type: string',
      "    default: calm",
      'events:',
      '  emit:',
      '    - name: m1.ping',
      '      fields:',
      '        note: { type: string, maxLength: 20, required: true }',
      'tools:',
      '  - id: send',
      '    description: 发事件',
      '    permissions: [event.emit.m1]',
      '    actions:',
      '      - { type: emit, event: m1.ping, payload: { note: { state: mood } } }',
    ],
    m2: [
      'state:',
      '  - name: seen',
      '    type: string',
      "    default: ''",
      '  - name: count',
      '    type: number',
      '    default: 0',
      '    min: 0',
      '    max: 100',
      'events:',
      '  on:',
      '    - event: m1.ping',
      '      rules: [record]',
      'rules:',
      '  - id: record',
      '    actions:',
      "      - { type: set, state: seen, value: got }",
      '      - { type: increase, state: count, by: 1 }',
      "      - { type: expression, text: '收到 {{event.note}}' }",
      'tools:',
      '  - id: read',
      '    description: 接收方载体',
      '    permissions: [state.write.m2, prompt.inject.m2]',
      '    actions:',
      "      - { type: set, state: seen, value: carrier }",
    ],
  })

test('预览：列出 emit / on 声明与字段范围，并排版出来', () => {
  const files = deliveryPack()
  const result = previewPack(files, { triggers: new Set(['always']) })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  const m1 = result.events.find((item) => item.moduleId === 'm1')
  assert.ok(m1 !== undefined)
  assert.equal(m1.emits.length, 1)
  assert.equal(m1.emits[0]!.name, 'm1.ping')
  assert.deepEqual(
    m1.emits[0]!.fields.map((field) => [field.name, field.type, field.required, field.detail]),
    [['note', 'string', true, 'string≤20']],
  )
  const m2 = result.events.find((item) => item.moduleId === 'm2')
  assert.deepEqual(m2?.handlers, [{ event: 'm1.ping', rules: ['record'], actions: 0 }])

  const text = renderPreview(result)
  assert.ok(text.includes('模块事件（2 个模块'), text)
  assert.ok(text.includes('m1 发出 m1.ping'), text)
  assert.ok(text.includes('m2 接收 m1.ping'), text)
})

test('回放：事件投递、命中、每步作用域与内存状态', () => {
  const modules = modulesOf(deliveryPack())
  const result = simulateEventChain({
    modules,
    request: REQUEST,
    speakers: ['u-a'],
    seed: [{ moduleId: 'm1', event: 'm1.ping', payload: { note: 'hi' } }],
    callPermissions: ['event.emit.m1', 'state.write.m2', 'prompt.inject.m2'],
  })
  assert.equal(result.emitted, 1)
  assert.equal(result.handled, 1, result.text)
  assert.equal(result.truncated, undefined)
  assert.equal(result.steps.length, 1)
  const step = result.steps[0]!
  assert.equal(step.moduleId, 'm2')
  assert.deepEqual(step.hits, ['record'])
  assert.ok(step.scope.includes('pack:event-pack'), step.scope)
  assert.equal(result.values['m2']?.['seen'], 'got')
  assert.equal(result.values['m2']?.['count'], 1)
  assert.ok(result.text.includes('处理 m1.ping → m2'), result.text)
  assert.ok(result.text.includes('范围 pack:event-pack'), result.text)
})

test('回放：循环被截断并显示原因；同一输入结果确定', () => {
  const files = packFiles({
    m1: [
      'events:',
      '  emit:',
      '    - name: m1.ping',
      '      fields: {}',
      '  on:',
      '    - event: m2.pong',
      '      rules: [bounce]',
      'rules:',
      '  - id: bounce',
      '    actions:',
      '      - { type: emit, event: m1.ping }',
      'tools:',
      '  - id: m1_carrier',
      '    description: 载体',
      '    permissions: [event.emit.m1, state.write.m1]',
      '    actions:',
      "      - { type: set, state: seen, value: x }",
      'state:',
      '  - name: seen',
      '    type: string',
      "    default: ''",
    ],
    m2: [
      'events:',
      '  emit:',
      '    - name: m2.pong',
      '      fields: {}',
      '  on:',
      '    - event: m1.ping',
      '      rules: [relay]',
      'rules:',
      '  - id: relay',
      '    actions:',
      '      - { type: emit, event: m2.pong }',
      'tools:',
      '  - id: m2_carrier',
      '    description: 载体',
      '    permissions: [event.emit.m2, state.write.m2]',
      '    actions:',
      "      - { type: set, state: note, value: x }",
      'state:',
      '  - name: note',
      '    type: string',
      "    default: ''",
    ],
  })
  const modules = modulesOf(files)
  const options = {
    modules,
    request: REQUEST,
    speakers: ['u-a'],
    seed: [{ moduleId: 'm1', event: 'm1.ping' }],
    callPermissions: ['event.emit.m1', 'event.emit.m2'],
    facts: ['always'],
  } as const
  const first = simulateEventChain(options)
  assert.equal(first.truncated?.reason, 'loop')
  assert.ok(first.text.includes('截断'), first.text)
  const second = simulateEventChain(options)
  assert.deepEqual(first, second)
})
