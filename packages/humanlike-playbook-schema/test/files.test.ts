/** 文件分类与清单：扩展名封闭、NUL 算二进制、哈希与 node:crypto 对照。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  classifyFile,
  fileManifestText,
  isPackFileKind,
  undeclaredPackFiles,
} from '../src/index.ts'
import { fileManifest, needsIsolationPrompt } from '../src/files.ts'
import type { ModuleManifest, Playbook } from '../src/index.ts'

test('classifyFile：数据、代码、脚本、UI、二进制与未知各归各类', () => {
  assert.equal(classifyFile('prompt.md'), 'data')
  assert.equal(classifyFile('module.yaml'), 'data')
  assert.equal(classifyFile('run.mjs'), 'code')
  assert.equal(classifyFile('run.js'), 'code')
  assert.equal(classifyFile('run.sh'), 'script')
  assert.equal(classifyFile('run.ps1'), 'script')
  assert.equal(classifyFile('view.html'), 'ui')
  assert.equal(classifyFile('icon.svg'), 'ui')
  assert.equal(classifyFile('app.exe'), 'binary')
  assert.equal(classifyFile('blob.bin'), 'binary')
  assert.equal(classifyFile('no-extension'), 'unknown')
  // 扩展名是 .js 但内容含 NUL：按二进制，不按扩展名放行。
  assert.equal(classifyFile('sneaky.js', 'a\u0000b'), 'binary')
  assert.equal(isPackFileKind('code'), true)
  assert.equal(isPackFileKind('binary'), false)
  assert.equal(needsIsolationPrompt('script'), true)
  assert.equal(needsIsolationPrompt('ui'), false)
})

test('fileManifest：按路径排序，sha256/大小与 node:crypto 独立对照', () => {
  const files = [
    { path: 'b.md', text: '中文\n' },
    { path: 'a.mjs', text: 'export const x = 1\n' },
  ]
  const manifest = fileManifest(files)
  assert.deepEqual(manifest.map((entry) => entry.path), ['a.mjs', 'b.md'])
  assert.equal(manifest[0]?.kind, 'code')
  assert.equal(manifest[1]?.kind, 'data')
  for (const [index, file] of [...files].sort((x, y) => (x.path < y.path ? -1 : 1)).entries()) {
    const entry = manifest[index]
    assert.equal(entry?.sha256, createHash('sha256').update(Buffer.from(file.text, 'utf8')).digest('hex'))
    assert.equal(entry?.size, Buffer.byteLength(file.text, 'utf8'))
  }
})

test('fileManifestText：固定字段顺序，逐行一项', () => {
  const manifest = fileManifest([
    { path: 'b.md', text: 'b' },
    { path: 'a.md', text: 'a' },
  ])
  const lines = fileManifestText(manifest).split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0] ?? '', /^a\.md\tdata\t[0-9a-f]{64}\t1$/)
  assert.match(lines[1] ?? '', /^b\.md\tdata\t[0-9a-f]{64}\t1$/)
})

test('undeclaredPackFiles：根清单 code/scripts/ui 与模块 code 都算已引用', () => {
  const playbook: Playbook = {
    id: 'pack-a',
    version: '0.1.0',
    schemaVersion: 1,
    hostApi: 6,
    modules: ['modules/a/module.yaml'],
    panel: 'panel/fields.yaml',
    tests: 'tests/cases.yaml',
    always: 'always.md',
    style: 'style/base.md',
    code: ['modules/a/run.mjs'],
    scripts: ['tools/run.sh'],
    ui: ['view.html'],
  }
  const modules: ModuleManifest[] = [
    {
      id: 'a',
      when: ['always'],
      unless: [],
      inject: ['static_prefix'],
      prompt: 'modules/a/prompt.md',
      code: 'modules/a/hook.mjs',
      tools: [],
    },
  ]
  const declared = [
    'playbook.yaml',
    'modules/a/module.yaml',
    'modules/a/prompt.md',
    'modules/a/run.mjs',
    'modules/a/hook.mjs',
    'tools/run.sh',
    'view.html',
    'panel/fields.yaml',
    'tests/cases.yaml',
    'always.md',
    'style/base.md',
  ].map((path) => ({ path }))
  assert.deepEqual(undeclaredPackFiles(declared, playbook, modules), [])
  // 顺序按码点排序，不是输入顺序。
  assert.deepEqual(undeclaredPackFiles([...declared, { path: 'settings.json' }, { path: 'a.tmp' }], playbook, modules), [
    'a.tmp',
    'settings.json',
  ])
})
