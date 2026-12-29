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
  'schemaVersion: 2',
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

test('删除映射键按原文切除：列表首键、行内映射与混合换行都不重排兄弟节点', () => {
  const first = applySourceEdits(fileSet([
    'tools:',
    '  - permisions: []',
    '    id: lookup_local',
    '    permissions: [dictionary.read_current_session] # 注释留着',
    '    input: {term: string, example: 9007199254740993}',
    '',
  ].join('\n')), [{ file: 'playbook.yaml', path: ['tools', 0, 'permisions'], op: 'remove' }])
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.ok ? first.files[0]?.text : '', [
    'tools:',
    '  - id: lookup_local',
    '    permissions: [dictionary.read_current_session] # 注释留着',
    '    input: {term: string, example: 9007199254740993}',
    '',
  ].join('\n'), '长整数、行内注释与缩进必须逐字节留着')

  const middle = applySourceEdits(fileSet([
    'tools:',
    '  - id: a',
    '    permisions: []',
    '    input: {x: 9007199254740993}',
    '',
  ].join('\n')), [{ file: 'playbook.yaml', path: ['tools', 0, 'permisions'], op: 'remove' }])
  assert.equal(middle.ok, true, JSON.stringify(middle))
  assert.equal(middle.ok ? middle.files[0]?.text : '', 'tools:\n  - id: a\n    input: {x: 9007199254740993}\n')

  const flow = applySourceEdits(fileSet('input: {term: string, example: 9007199254740993, extra: 1}\nkeep:   spaced\n'),
    [{ file: 'playbook.yaml', path: ['input', 'extra'], op: 'remove' }])
  assert.equal(flow.ok, true, JSON.stringify(flow))
  assert.equal(flow.ok ? flow.files[0]?.text : '', 'input: {term: string, example: 9007199254740993}\nkeep:   spaced\n')

  const flowFirst = applySourceEdits(fileSet('{a: 1, extra: 2, b: 3}\n'), [{ file: 'playbook.yaml', path: ['extra'], op: 'remove' }])
  assert.equal(flowFirst.ok, true, JSON.stringify(flowFirst))
  assert.equal(flowFirst.ok ? flowFirst.files[0]?.text : '', '{a: 1, b: 3}\n')

  const crlf = applySourceEdits(fileSet('id: demo\r\nextra: 1\r\nkeep: 2\r\n'), [{ file: 'playbook.yaml', path: ['extra'], op: 'remove' }])
  assert.equal(crlf.ok, true, JSON.stringify(crlf))
  assert.equal(crlf.ok ? crlf.files[0]?.text : '', 'id: demo\r\nkeep: 2\r\n')
})

test('无法无损删除时整条拒绝，不重排整块', () => {
  const only = applySourceEdits(fileSet('tools:\n  - permisions: []\n  - id: ok\n'),
    [{ file: 'playbook.yaml', path: ['tools', 0, 'permisions'], op: 'remove' }])
  assert.equal(only.ok, false)
  assert.match(only.ok ? '' : only.problems[0]?.reason ?? '', /不重排原文/)

  const mixed = applySourceEdits(fileSet('tools:\n  - permisions: []\n    id: a\nmodules: [m.yaml]\n'), [
    { file: 'playbook.yaml', path: ['tools', 0, 'permisions'], op: 'remove' },
    { file: 'playbook.yaml', path: ['modules'], op: 'set', value: ['x.yaml', 'y.yaml'] },
  ])
  assert.equal(mixed.ok, false, '映射删除与结构性改动混在一批时必须整条拒绝，不能重排')
})

test('删除键让别名改指未编辑路径：自检拒绝；绑定不变时照常通过', () => {
  const moved = applySourceEdits(fileSet('id: &t always\nextra: &t direct_request\nwhen: *t\n'),
    [{ file: 'playbook.yaml', path: ['extra'], op: 'remove' }])
  assert.equal(moved.ok, false, 'when 的取值被这次删除改掉了')
  if (moved.ok) return
  assert.equal(moved.problems[0]?.code, SOURCE_ERROR_CODES.CHECK)
  assert.equal(moved.problems[0]?.field, 'when')

  const stable = applySourceEdits(fileSet('id: &t always\nwhen: *t\nextra: &t direct_request\n'),
    [{ file: 'playbook.yaml', path: ['extra'], op: 'remove' }])
  assert.equal(stable.ok, true, JSON.stringify(stable))
})

test('删除数字键、空键与带分隔符的键：按原文键定位，只删选中那一项', () => {
  const longKey = 'k'.repeat(600)
  const cases: Array<[string, string, string]> = [
    ['数字键', 'id: demo\n2026: extra\n', 'id: demo\n'],
    ['空字符串键', 'id: demo\n"": blank\n', 'id: demo\n'],
    ['带点键', 'id: demo\na.b: 1\n', 'id: demo\n'],
    ['带方括号键', 'id: demo\na[0]: 1\n', 'id: demo\n'],
    ['超长键', `id: demo\n${longKey}: 1\n`, 'id: demo\n'],
  ]
  for (const [name, text, expected] of cases) {
    const segment = name === '数字键' ? '2026' : name === '空字符串键' ? ''
      : name === '带点键' ? 'a.b' : name === '带方括号键' ? 'a[0]' : longKey
    const result = applySourceEdits(fileSet(text), [{ file: 'playbook.yaml', path: [segment], op: 'remove' }])
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`)
    assert.equal(result.ok ? result.files[0]?.text : '', expected, name)
  }

  // 数字键与同名文本键同时存在时不猜：按重复键拒绝。
  const ambiguous = applySourceEdits(fileSet('a: 1\n42: n\n"42": s\n'), [{ file: 'playbook.yaml', path: ['42'], op: 'remove' }])
  assert.equal(ambiguous.ok, false)

  // 带引号的数字键照常能删，不影响别的键。
  const quoted = applySourceEdits(fileSet('id: demo\n"2026": quoted\n'), [{ file: 'playbook.yaml', path: ['2026'], op: 'remove' }])
  assert.equal(quoted.ok, true, JSON.stringify(quoted))
  assert.equal(quoted.ok ? quoted.files[0]?.text : '', 'id: demo\n')

  // 路径段现在收空串，但仍只收字符串与非负整数。
  assert.equal(sourcePathProblem(['']), undefined)
  assert.match(sourcePathProblem([null]) ?? '', /字符串或非负整数/)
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
  assert.equal(single.ok, true, JSON.stringify(single))
})
