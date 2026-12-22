/**
 * YAML 源码编辑（开发者模式）：Document API 保真写回、行/字段定位、上限与往返。
 *
 * 断言只看外部行为：给出的文本与改动进，读回的文本与问题出。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SOURCE_ERROR_CODES,
  applySourceEdits,
  lineOfPath,
  parseSourceDocument,
  positionAt,
  replaceSourceText,
  sourceOutline,
  sourcePathProblem,
} from '../src/index.ts'
import type { PackFile } from '../src/index.ts'

const ANNOTATED = [
  '# 顶部注释：包说明',
  'id: demo # 行内注释：id',
  "version: '0.1.0'",
  'schemaVersion: 1',
  'hostApi: 6',
  'modules: # 模块列表',
  '  - modules/a/module.yaml # 引用 a',
  'x-unknown:',
  '  keep: me # 未知字段也要保留',
  'when:',
  '  - always',
  '',
].join('\n')

const fileSet = (text: string): PackFile[] => [{ path: 'playbook.yaml', text }]

test('positionAt：偏移换算成 1 起的行/列，越界夹到文本范围', () => {
  const text = 'ab\ncd\nef'
  assert.deepEqual(positionAt(text, 0), { line: 1, column: 1 })
  assert.deepEqual(positionAt(text, 4), { line: 2, column: 2 })
  assert.deepEqual(positionAt(text, text.length), { line: 3, column: 3 })
  assert.deepEqual(positionAt(text, 999), { line: 3, column: 3 })
})

test('解析：语法错误带行/列，重复键带字段路径与行号', () => {
  const bad = parseSourceDocument('playbook.yaml', 'a: [1')
  assert.equal(bad.ok, false)
  if (!bad.ok) {
    assert.equal(bad.problem.code, SOURCE_ERROR_CODES.YAML)
    assert.equal(bad.problem.line, 1)
    assert.equal(typeof bad.problem.column, 'number')
  }

  const duplicate = parseSourceDocument('playbook.yaml', 'a: 1\nb:\n  c: 2\n  c: 3\n')
  assert.equal(duplicate.ok, false)
  if (!duplicate.ok) {
    assert.equal(duplicate.problem.code, SOURCE_ERROR_CODES.DUP_KEY)
    assert.equal(duplicate.problem.field, 'b.c')
    assert.equal(duplicate.problem.line, 4)
  }
})

test('大纲：路径、行号、摘要与截断标记', () => {
  const outline = sourceOutline('playbook.yaml', ANNOTATED)
  assert.equal(outline.problem, undefined)
  const id = outline.nodes.find((node) => node.pathText === 'id')
  assert.ok(id)
  assert.equal(id.line, 2)
  assert.equal(id.summary, 'demo')
  const moduleRef = outline.nodes.find((node) => node.pathText === 'modules[0]')
  assert.ok(moduleRef)
  assert.equal(moduleRef.line, 7)
  const unknown = outline.nodes.find((node) => node.pathText === 'x-unknown.keep')
  assert.ok(unknown)
  assert.equal(unknown.summary, 'me')
  assert.equal(outline.truncated, false)
})

test('lineOfPath：路径定位到行；坏文件与不存在的路径给 undefined', () => {
  assert.deepEqual(lineOfPath(ANNOTATED, ['x-unknown', 'keep']), { line: 9, column: 9 })
  assert.equal(lineOfPath(ANNOTATED, ['nope']), undefined)
  assert.equal(lineOfPath('a: [1', ['a']), undefined)
})

test('结构化改动：set / remove / insert 保留注释、键序与未知字段', () => {
  const applied = applySourceEdits(fileSet(ANNOTATED), [
    { file: 'playbook.yaml', path: ['id'], op: 'set', value: 'renamed' },
    { file: 'playbook.yaml', path: ['when', 0], op: 'insert', value: 'tick' },
    { file: 'playbook.yaml', path: ['modules', 0], op: 'remove' },
  ])
  assert.equal(applied.ok, true)
  if (!applied.ok) return
  const text = applied.files[0]?.text ?? ''
  assert.match(text, /^# 顶部注释：包说明/m)
  assert.match(text, /id: renamed # 行内注释：id/)
  assert.match(text, /# 未知字段也要保留/)
  assert.match(text, /x-unknown:/)
  assert.match(text, /when:\n  - tick\n  - always/)
  assert.doesNotMatch(text, /modules\/a\/module\.yaml/)
  // 键序：id 仍在 version 之前，x-unknown 仍在 when 之前。
  assert.ok(text.indexOf('id:') < text.indexOf('version:'))
  assert.ok(text.indexOf('x-unknown:') < text.indexOf('when:'))
})

test('结构化改动：写回后逐路径自检，未编辑路径一字不差', () => {
  const applied = applySourceEdits(fileSet(ANNOTATED), [
    { file: 'playbook.yaml', path: ['hostApi'], op: 'set', value: 7 },
  ])
  assert.equal(applied.ok, true)
  if (!applied.ok) return
  const text = applied.files[0]?.text ?? ''
  const before = parseSourceDocument('playbook.yaml', ANNOTATED)
  const after = parseSourceDocument('playbook.yaml', text)
  assert.equal(before.ok && after.ok, true)
  if (!before.ok || !after.ok) return
  const left = before.doc.toJS()
  const right = after.doc.toJS()
  assert.deepEqual({ ...left, hostApi: 7 }, right)
})

test('结构化改动：非法路径 / 操作 / 值整批拒绝并带码', () => {
  const cases: Array<[Parameters<typeof applySourceEdits>[1], string]> = [
    [[{ file: 'playbook.yaml', path: [], op: 'set', value: 1 }], SOURCE_ERROR_CODES.PATH],
    [[{ file: 'missing.yaml', path: ['a'], op: 'set', value: 1 }], SOURCE_ERROR_CODES.PATH],
    [[{ file: 'playbook.yaml', path: ['nope'], op: 'remove' }], SOURCE_ERROR_CODES.PATH],
    [[{ file: 'playbook.yaml', path: ['id'], op: 'move' as 'set', value: 1 }], SOURCE_ERROR_CODES.OP],
    [[{ file: 'playbook.yaml', path: ['id'], op: 'set', value: undefined }], SOURCE_ERROR_CODES.VALUE],
  ]
  for (const [edits, code] of cases) {
    const applied = applySourceEdits(fileSet(ANNOTATED), edits)
    assert.equal(applied.ok, false)
    if (!applied.ok) assert.equal(applied.problems[0]?.code, code)
  }
})

test('结构化改动：insert 的父路径必须是列表且下标不越界', () => {
  const applied = applySourceEdits(fileSet(ANNOTATED), [
    { file: 'playbook.yaml', path: ['when', 9], op: 'insert', value: 'x' },
  ])
  assert.equal(applied.ok, false)
  if (!applied.ok) assert.equal(applied.problems[0]?.code, SOURCE_ERROR_CODES.OP)
})

test('原文替换：合法原文逐字保留；坏 YAML 拒绝并带行/列', () => {
  const edited = ANNOTATED.replace('hostApi: 6', 'hostApi: 6\nnewKey: kept # 新注释')
  const replaced = replaceSourceText(fileSet(ANNOTATED), 'playbook.yaml', edited)
  assert.equal(replaced.ok, true)
  if (replaced.ok) assert.equal(replaced.files[0]?.text, edited)

  const broken = replaceSourceText(fileSet(ANNOTATED), 'playbook.yaml', 'a: [1\n')
  assert.equal(broken.ok, false)
  if (!broken.ok) {
    assert.equal(broken.problems[0]?.code, SOURCE_ERROR_CODES.YAML)
    assert.equal(typeof broken.problems[0]?.line, 'number')
  }

  const missing = replaceSourceText(fileSet(ANNOTATED), 'nope.yaml', 'a: 1\n')
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.problems[0]?.code, SOURCE_ERROR_CODES.PATH)
})

test('路径形状：段数与段类型都有上限', () => {
  assert.equal(sourcePathProblem(['a', 0]), undefined)
  assert.match(sourcePathProblem([]) ?? '', /至少一段/)
  assert.match(sourcePathProblem(['a', -1]) ?? '', /非负整数/)
  assert.match(sourcePathProblem(new Array(65).fill('a')) ?? '', /最多/)
})


test('值字节上限按整批算：两个文件各半份也超限', () => {
  const half = 'x'.repeat(200 * 1024)
  const files = [
    { path: 'a.yaml', text: 'value: 1\n' },
    { path: 'b.yaml', text: 'value: 1\n' },
  ]
  const result = applySourceEdits(files, [
    { file: 'a.yaml', op: 'set', path: ['value'], value: half },
    { file: 'b.yaml', op: 'set', path: ['value'], value: half },
  ])
  assert.equal(result.ok, false, '总量超过上限必须整批拒绝')
  assert.ok(result.problems.some((item) => item.code === SOURCE_ERROR_CODES.LIMIT))
  // 单份半量仍然通过。
  const single = applySourceEdits(files, [{ file: 'a.yaml', op: 'set', path: ['value'], value: half }])
  assert.equal(single.ok, true, single.ok ? '' : JSON.stringify(single.problems))
})
