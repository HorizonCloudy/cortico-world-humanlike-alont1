/**
 * 凭据面板字段（#124）：字段类型校验与模块 credentials 绑定。
 * 纯文件集合进 validatePack，不读磁盘。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validatePack } from '../src/index.ts'
import { BUILTIN_IMPLEMENTATIONS } from '../src/implementations.ts'
import { minimalPackFiles } from '../src/samples.ts'
import type { PackFile } from '../src/files.ts'

const registry = BUILTIN_IMPLEMENTATIONS

const run = (files: PackFile[]) => validatePack({ files }, { implementations: registry })

const edit = (files: PackFile[], path: string, from: string, to: string): PackFile[] =>
  files.map((file) => (file.path === path ? { ...file, text: file.text.replace(from, to) } : file))

const codes = (result: ReturnType<typeof run>): string[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

/** 最小合法凭据包：面板加一个 credential 字段，模块绑定它。 */
function credentialPack(): PackFile[] {
  const files = edit(
    minimalPackFiles(),
    'panel/fields.yaml',
    'lookup.enabled:',
    [
      'lookup.apiKey:',
      '  type: credential',
      '  label: 词典服务密钥',
      '  description: 调用词典服务用的密钥',
      '  storage: 宿主密钥存储',
      '  privacy: 不回显、不进提示词与回执',
      '  recover: 在面板里重新填写即可',
      'lookup.enabled:',
    ].join('\n'),
  )
  return edit(
    files,
    'modules/lookup/module.yaml',
    'enabledBy: lookup.enabled',
    'enabledBy: lookup.enabled\ncredentials: [lookup.apiKey]',
  )
}

test('credential 字段与 credentials 绑定：合法包通过', () => {
  const result = run(credentialPack())
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.deepEqual(result.modules[0]?.credentials, ['lookup.apiKey'])
})

test('credential 字段不能带 default / min / max / values（值不进清单）', () => {
  const withDefault = edit(
    credentialPack(),
    'panel/fields.yaml',
    '  label: 词典服务密钥',
    '  default: "内置密钥"\n  label: 词典服务密钥',
  )
  assert.ok(codes(run(withDefault)).includes('E_PANEL_FIELD'), 'default 应被拒绝')

  const withValues = edit(
    credentialPack(),
    'panel/fields.yaml',
    '  label: 词典服务密钥',
    '  values: [a, b]\n  label: 词典服务密钥',
  )
  assert.ok(codes(run(withValues)).includes('E_PANEL_FIELD'), 'values 应被拒绝')

  const withMinMax = edit(
    credentialPack(),
    'panel/fields.yaml',
    '  label: 词典服务密钥',
    '  min: 1\n  max: 2\n  label: 词典服务密钥',
  )
  assert.ok(codes(run(withMinMax)).includes('E_PANEL_FIELD'), 'min/max 应被拒绝')
})

test('credentials 绑定必须指向 credential 类型字段', () => {
  const bad = edit(
    credentialPack(),
    'modules/lookup/module.yaml',
    'credentials: [lookup.apiKey]',
    'credentials: [lookup.enabled]',
  )
  const result = run(bad)
  assert.equal(result.ok, false)
  assert.ok(
    result.issues.some((issue) => issue.message.includes('不是 credential 类型')),
    JSON.stringify(result.issues),
  )
})

test('credentials 绑定指向不存在的面板键：拒绝', () => {
  const bad = edit(
    credentialPack(),
    'modules/lookup/module.yaml',
    'credentials: [lookup.apiKey]',
    'credentials: [lookup.missing]',
  )
  assert.equal(run(bad).ok, false)
})

test('reads 不能包含凭据键（凭据另走「凭据」字段，不混进 context.panel）', () => {
  const bad = edit(
    credentialPack(),
    'modules/lookup/module.yaml',
    'enabledBy: lookup.enabled',
    'enabledBy: lookup.enabled\nreads: [lookup.apiKey]',
  )
  const result = run(bad)
  assert.equal(result.ok, false)
  assert.ok(
    result.issues.some((issue) => issue.message.includes('reads 不能包含凭据键')),
    JSON.stringify(result.issues),
  )
})

test('同一个凭据键不能被两个模块绑定', () => {
  const files = credentialPack()
  const secondModule = {
    path: 'modules/other/module.yaml',
    text: [
      'id: other',
      'when: always',
      'unless: []',
      'inject: [turn_event]',
      'priority: 20',
      'credentials: [lookup.apiKey]',
      'prompt: modules/other/prompt.md',
      'tools: []',
      '',
    ].join('\n'),
  }
  const prompt = { path: 'modules/other/prompt.md', text: '第二个模块。\n' }
  const withSecond: PackFile[] = [
    ...files,
    secondModule,
    prompt,
  ]
  const bound = edit(withSecond, 'playbook.yaml', 'modules: [modules/lookup/module.yaml]', 'modules: [modules/lookup/module.yaml, modules/other/module.yaml]')
  const result = run(bound)
  assert.equal(result.ok, false)
  assert.ok(
    result.issues.some((issue) => issue.message.includes('一个凭据只给声明它的那一个模块')),
    JSON.stringify(result.issues),
  )
})
