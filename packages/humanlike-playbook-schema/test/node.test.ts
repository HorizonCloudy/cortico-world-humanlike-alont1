/**
 * 节点模型与节点改动：三类结构（条件树 / 状态机 / UI 布局）的往返保真、
 * 写回自检、整批拒绝，以及表单与节点两种视图的交叉往返。
 *
 * 断言只看外部行为：给出的 YAML 文本与改动进，读回的文本与结构出。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parse as parseYaml } from 'yaml'
import {
  applyFormEdits,
  applyNodeEdits,
  buildFormModel,
  buildNodeModel,
  previewNodeEdits,
} from '../src/index.ts'
import type { EditorNode, ImplementationInfo, NodeEdit, PackFile } from '../src/index.ts'
import { minimalPackFiles } from '../src/samples.ts'

const MODULE_FILE = 'modules/m1/module.yaml'

const moduleText = (): string =>
  [
    '# 模块注释：保留我',
    'id: m1',
    'when: [always, direct_request] # 行内注释',
    'unless: []',
    'inject: [turn_event]',
    'prompt: modules/m1/prompt.md',
    'x-unknown:',
    '  keep: me',
    'state:',
    '  - name: mood',
    '    type: enum',
    '    default: calm',
    '    values: [calm, tired]',
    'machine:',
    '  id: bond',
    '  initial: a',
    '  states: [a, b]',
    '  transitions:',
    '    - id: ab',
    '      from: a',
    '      to: b',
    '      when: { all: [always, { state: mood, op: eq, value: calm }] }',
    'uiView:',
    '  title: 面板',
    '  root:',
    '    type: page',
    '    title: 首页',
    '    children:',
    '      - { type: text, text: 你好 }',
    'rules:',
    '  - id: r1',
    '    when: { any: [scene_group, quoted_only] }',
    '    actions: []',
    'tools: []',
    '',
  ].join('\n')

const files = (): PackFile[] => [{ path: MODULE_FILE, text: moduleText() }]

const textOf = (result: PackFile[], path = MODULE_FILE): string => {
  const found = result.find((file) => file.path === path)
  assert.ok(found, `${path} 应存在`)
  return found.text
}

const recordOf = (result: PackFile[]): Record<string, unknown> =>
  parseYaml(textOf(result)) as Record<string, unknown>

const findNode = (root: EditorNode, predicate: (node: EditorNode) => boolean): EditorNode | undefined => {
  if (predicate(root)) return root
  for (const child of root.children) {
    const found = findNode(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

const allNodes = (root: EditorNode, out: EditorNode[] = []): EditorNode[] => {
  out.push(root)
  for (const child of root.children) allNodes(child, out)
  return out
}

const actionOf = (node: EditorNode, label: string) => {
  const action = node.actions.find((item) => item.label === label)
  assert.ok(action, `${node.label} 应有动作「${label}」；现有：${node.actions.map((item) => item.label).join('、')}`)
  return action
}

/* ── 模型 ─────────────────────────────────────────────────────── */

test('节点模型：条件树 / 状态机 / UI 布局都从现有形状读出，不另立格式', () => {
  const model = buildNodeModel(files())
  assert.equal(model.files.length, 1)
  const file = model.files[0]
  assert.ok(file)
  assert.equal(file.problem, undefined)
  assert.deepEqual(
    file.structures.map((node) => node.role),
    ['all', 'machine', 'view', 'any'],
  )

  const when = file.structures[0]
  assert.ok(when)
  assert.deepEqual(when.children.map((node) => node.role), ['token', 'token'])
  assert.equal(when.children[1]?.fields[0]?.value, 'direct_request')

  const machine = file.structures[1]
  assert.ok(machine)
  assert.equal(machine.fields.find((field) => field.key === 'initial')?.enumValues?.join(','), 'a,b')
  const transition = machine.children.find((node) => node.role === 'machine-transition')
  assert.ok(transition)
  assert.equal(transition.children[0]?.role, 'all')
  const stateLeaf = findNode(transition, (node) => node.role === 'state')
  assert.ok(stateLeaf)
  assert.equal(stateLeaf.fields.find((field) => field.key === 'state')?.value, 'mood')

  const view = file.structures[2]
  assert.ok(view)
  const page = view.children[0]
  assert.ok(page)
  assert.equal(page.role, 'page')
  assert.equal(page.children[0]?.role, 'text')
  assert.equal(page.children[0]?.fields.find((field) => field.key === 'text')?.value, '你好')

  const ruleCondition = file.structures[3]
  assert.ok(ruleCondition)
  assert.equal(ruleCondition.children.length, 2)
})

test('节点模型：坏 YAML 带 problem，不抛异常', () => {
  const model = buildNodeModel([{ path: MODULE_FILE, text: 'id: [unclosed\n' }])
  assert.equal(model.files[0]?.problem?.code, 'E_FORM_YAML')
  assert.deepEqual(model.files[0]?.structures, [])
})

/* ── 三类结构各自的往返 ───────────────────────────────────────── */

/**
 * parse → node → serialize → parse 等价：
 * 把节点模型里每个字段的当前值原样写回，重新解析后的文档语义必须与原来一致，
 * 再建的节点树也必须与原来同构（节点 id 集合一致）。
 */
function identityRoundTrip(role: string): void {
  const source = files()
  const model = buildNodeModel(source)
  const structure = model.files[0]?.structures.find((node) => node.role === role)
  assert.ok(structure, `应有 role=${role} 的结构`)
  const edits: NodeEdit[] = []
  const collect = (node: EditorNode): void => {
    for (const field of node.fields) {
      if (field.value === undefined) continue
      edits.push({ file: node.file, path: [...node.path, ...field.path], op: 'set', value: field.value })
    }
    for (const child of node.children) collect(child)
  }
  collect(structure)
  assert.ok(edits.length > 0, '结构里至少应有一个可写字段')

  const applied = applyNodeEdits(source, edits)
  assert.equal(applied.ok, true, applied.ok ? '' : JSON.stringify(applied.problems))
  if (!applied.ok) return

  assert.deepEqual(parseYaml(textOf(applied.files)), parseYaml(moduleText()))

  const again = buildNodeModel(applied.files).files[0]?.structures.find((node) => node.role === role)
  assert.ok(again)
  assert.deepEqual(
    allNodes(again).map((node) => node.id).sort(),
    allNodes(structure).map((node) => node.id).sort(),
  )
}

test('条件树：parse → node → serialize → parse 等价', () => identityRoundTrip('all'))

test('状态机：parse → node → serialize → parse 等价', () => identityRoundTrip('machine'))

test('UI 布局：parse → node → serialize → parse 等价', () => identityRoundTrip('view'))

test('条件树往返：parse → node → serialize → parse 等价，注释与未知字段保留', () => {
  const applied = applyNodeEdits(files(), [
    { file: MODULE_FILE, path: ['when', 1], op: 'set', value: 'quoted_only' },
  ])
  assert.equal(applied.ok, true, applied.ok ? '' : JSON.stringify(applied.problems))
  if (!applied.ok) return

  const record = recordOf(applied.files)
  assert.deepEqual(record['when'], ['always', 'quoted_only'])
  assert.deepEqual(record['x-unknown'], { keep: 'me' })
  const text = textOf(applied.files)
  assert.match(text, /# 模块注释：保留我/)
  assert.match(text, /# 行内注释/)
  // 键序不变：id 仍在 when 之前，x-unknown 仍在 machine 之前。
  assert.ok(text.indexOf('id: m1') < text.indexOf('when:'))
  assert.ok(text.indexOf('x-unknown:') < text.indexOf('machine:'))

  // 再建一次节点模型：同一个树读回来仍是两项，第二项是新值。
  const again = buildNodeModel(applied.files)
  const when = again.files[0]?.structures[0]
  assert.ok(when)
  assert.deepEqual(when.children.map((node) => node.fields[0]?.value), ['always', 'quoted_only'])
})

test('状态机往返：改初始状态、经动作加状态、删迁移', () => {
  const first = applyNodeEdits(files(), [
    { file: MODULE_FILE, path: ['machine', 'initial'], op: 'set', value: 'b' },
  ])
  assert.equal(first.ok, true, first.ok ? '' : JSON.stringify(first.problems))
  if (!first.ok) return
  assert.equal(recordOf(first.files)['machine'] instanceof Object, true)
  assert.equal((recordOf(first.files)['machine'] as Record<string, unknown>)['initial'], 'b')

  const model = buildNodeModel(first.files)
  const machine = model.files[0]?.structures.find((node) => node.role === 'machine')
  assert.ok(machine)

  const added = applyNodeEdits(first.files, [actionOf(machine, '添加状态').edit])
  assert.equal(added.ok, true, added.ok ? '' : JSON.stringify(added.problems))
  if (!added.ok) return
  assert.deepEqual((recordOf(added.files)['machine'] as Record<string, unknown>)['states'], ['a', 'b', 'state1'])

  const model2 = buildNodeModel(added.files)
  const machine2 = model2.files[0]?.structures.find((node) => node.role === 'machine')
  assert.ok(machine2)
  const transition = machine2.children.find((node) => node.role === 'machine-transition')
  assert.ok(transition)
  const removed = applyNodeEdits(added.files, [actionOf(transition, '删除此迁移').edit])
  assert.equal(removed.ok, true, removed.ok ? '' : JSON.stringify(removed.problems))
  if (!removed.ok) return
  assert.deepEqual((recordOf(removed.files)['machine'] as Record<string, unknown>)['transitions'], [])
  // 未编辑的部分原样保留。
  assert.equal(textOf(removed.files).includes('# 行内注释'), true)
})

test('UI 布局往返：改文本、插入子节点、上移', () => {
  const edited = applyNodeEdits(files(), [
    { file: MODULE_FILE, path: ['uiView', 'root', 'children', 0, 'text'], op: 'set', value: '再见' },
  ])
  assert.equal(edited.ok, true, edited.ok ? '' : JSON.stringify(edited.problems))
  if (!edited.ok) return
  assert.deepEqual(
    ((recordOf(edited.files)['uiView'] as Record<string, unknown>)['root'] as Record<string, unknown>)['children'],
    [{ type: 'text', text: '再见' }],
  )

  const model = buildNodeModel(edited.files)
  const view = model.files[0]?.structures.find((node) => node.role === 'view')
  assert.ok(view)
  const root = findNode(view, (node) => node.role === 'page')
  assert.ok(root)
  const inserted = applyNodeEdits(edited.files, [actionOf(root, '添加子节点').edit])
  assert.equal(inserted.ok, true, inserted.ok ? '' : JSON.stringify(inserted.problems))
  if (!inserted.ok) return
  const children = ((recordOf(inserted.files)['uiView'] as Record<string, unknown>)['root'] as Record<string, unknown>)[
    'children'
  ] as unknown[]
  assert.equal(children.length, 2)
  assert.deepEqual(children[1], { type: 'text', text: '' })

  const model2 = buildNodeModel(inserted.files)
  const view2 = model2.files[0]?.structures.find((node) => node.role === 'view')
  assert.ok(view2)
  const root2 = findNode(view2, (node) => node.role === 'page')
  assert.ok(root2)
  const second = root2.children[1]
  assert.ok(second)
  const moved = applyNodeEdits(inserted.files, [actionOf(second, '上移').edit])
  assert.equal(moved.ok, true, moved.ok ? '' : JSON.stringify(moved.problems))
  if (!moved.ok) return
  const ordered = ((recordOf(moved.files)['uiView'] as Record<string, unknown>)['root'] as Record<string, unknown>)[
    'children'
  ] as Array<Record<string, unknown>>
  assert.deepEqual(ordered[0], { type: 'text', text: '' })
  assert.deepEqual(ordered[1], { type: 'text', text: '再见' })
})

/* ── 表单 ↔ 节点交叉往返 ──────────────────────────────────────── */

test('form → node → form 交叉往返：同一份数据两种视图都读得回', () => {
  const source = minimalPackFiles()
  const form = buildFormModel(source)
  const section = form.sections.find((item) => item.file === 'modules/lookup/module.yaml')
  assert.ok(section)
  const when = section.groups.flatMap((group) => group.fields).find((field) => field.key === 'when')
  assert.deepEqual(when?.value, ['direct_request'])

  // 表单改：标量 when 变成两项列表。
  const viaForm = applyFormEdits(source, [
    { file: 'modules/lookup/module.yaml', key: 'when', value: ['always', 'quoted_only'] },
  ])
  assert.equal(viaForm.ok, true, viaForm.ok ? '' : JSON.stringify(viaForm.problems))
  if (!viaForm.ok) return

  // 节点视图看到的是同一棵树。
  const nodeModel = buildNodeModel(viaForm.files)
  const whenNode = nodeModel.files[0]?.structures.find((node) => node.role === 'all' && node.path[0] === 'when')
  assert.ok(whenNode)
  assert.deepEqual(whenNode.children.map((node) => node.fields[0]?.value), ['always', 'quoted_only'])

  // 节点改一项，再回表单读。
  const viaNode = applyNodeEdits(viaForm.files, [
    { file: 'modules/lookup/module.yaml', path: ['when', 1], op: 'set', value: 'scene_group' },
  ])
  assert.equal(viaNode.ok, true, viaNode.ok ? '' : JSON.stringify(viaNode.problems))
  if (!viaNode.ok) return
  const formAgain = buildFormModel(viaNode.files)
  const whenAgain = formAgain.sections
    .find((item) => item.file === 'modules/lookup/module.yaml')
    ?.groups.flatMap((group) => group.fields)
    .find((field) => field.key === 'when')
  assert.deepEqual(whenAgain?.value, ['always', 'scene_group'])
})

test('节点追加：标量操作数变成列表，原值保留在第一位', () => {
  const source = minimalPackFiles()
  const model = buildNodeModel(source)
  const whenNode = model.files[0]?.structures.find((node) => node.path[0] === 'when')
  assert.ok(whenNode)
  const applied = applyNodeEdits(source, [actionOf(whenNode, '添加触发词').edit])
  assert.equal(applied.ok, true, applied.ok ? '' : JSON.stringify(applied.problems))
  if (!applied.ok) return
  const module = parseYaml(textOf(applied.files, 'modules/lookup/module.yaml')) as Record<string, unknown>
  assert.deepEqual(module['when'], ['direct_request', 'always'])
})

/* ── 坏输入与整批拒绝 ─────────────────────────────────────────── */

test('坏路径 / 非模块文件 / 不存在的文件：结构化错误码', () => {
  const outOfRange = applyNodeEdits(files(), [
    { file: MODULE_FILE, path: ['machine', 'transitions', 9, 'to'], op: 'set', value: 'b' },
  ])
  assert.equal(outOfRange.ok, false)
  if (!outOfRange.ok) assert.equal(outOfRange.problems[0]?.code, 'E_NODE_PATH')

  const notModule = applyNodeEdits(files(), [{ file: 'playbook.yaml', path: ['id'], op: 'set', value: 'x' }])
  assert.equal(notModule.ok, false)
  if (!notModule.ok) assert.equal(notModule.problems[0]?.code, 'E_NODE_PATH')

  const missing = applyNodeEdits(files(), [{ file: 'modules/none/module.yaml', path: ['id'], op: 'set', value: 'x' }])
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.problems[0]?.code, 'E_NODE_PATH')

  const shape = applyNodeEdits(files(), [{ file: MODULE_FILE, path: [], op: 'set', value: 1 }])
  assert.equal(shape.ok, false)
  if (!shape.ok) assert.equal(shape.problems[0]?.code, 'E_NODE_PATH')
})

test('整批拒绝：一条坏改动不返回半套文件', () => {
  const applied = applyNodeEdits(files(), [
    { file: MODULE_FILE, path: ['machine', 'initial'], op: 'set', value: 'b' },
    { file: MODULE_FILE, path: ['machine', 'transitions', 9, 'to'], op: 'set', value: 'a' },
  ])
  assert.equal(applied.ok, false)
  assert.equal('files' in applied, false)
})

test('超上限：改动条数由 E_NODE_LIMIT 拒绝', () => {
  const many = Array.from({ length: 201 }, () => ({
    file: MODULE_FILE,
    path: ['machine', 'initial'],
    op: 'set' as const,
    value: 'a',
  }))
  const applied = applyNodeEdits(files(), many)
  assert.equal(applied.ok, false)
  if (!applied.ok) assert.equal(applied.problems[0]?.code, 'E_NODE_LIMIT')
})

/* ── 内存预览 ─────────────────────────────────────────────────── */

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

test('预览只在内存：合法改动通过，非法改动带共享校验问题，原数组不变', () => {
  const source = minimalPackFiles()
  const snapshot = JSON.stringify(source)

  const good = previewNodeEdits(
    source,
    [{ file: 'modules/lookup/module.yaml', path: ['when'], op: 'set', value: ['always'] }],
    { implementations: registry },
  )
  assert.equal(good.ok, true, JSON.stringify(good.issues))
  assert.equal(good.changed.length, 1)
  assert.deepEqual((parseYaml(good.changed[0]?.text ?? '') as Record<string, unknown>)['when'], ['always'])

  const bad = previewNodeEdits(
    source,
    [{ file: 'modules/lookup/module.yaml', path: ['when'], op: 'set', value: ['not_a_trigger'] }],
    { implementations: registry },
  )
  assert.equal(bad.ok, false)
  assert.ok(bad.issues.length > 0)

  assert.equal(JSON.stringify(source), snapshot)
})

test('条件同时写 all 与 any：两组都露出来，不再只认第一个', () => {
  const text = moduleText().replace(
    'when: [always, direct_request] # 行内注释',
    'when: { all: [always], any: [scene_group] }',
  )
  const model = buildNodeModel([{ path: MODULE_FILE, text }])
  const nodes = model.files[0]!.structures.flatMap((root) => allNodes(root))
  const when = nodes.find((node) => node.kind === 'condition' && node.path.join('.') === 'when')
  assert.ok(when, '模块级 when 应有节点')
  assert.deepEqual(when.children.map((child) => child.role).sort(), ['all', 'any'])
})

test('「添加绑定」只给允许绑定的组件：divider 与静态 text 不给', () => {
  const text = moduleText().replace(
    '      - { type: text, text: 你好 }',
    '      - { type: divider }\n      - { type: text, text: 你好 }',
  )
  const model = buildNodeModel([{ path: MODULE_FILE, text }])
  const nodes = model.files[0]!.structures.flatMap((root) => allNodes(root))
  for (const role of ['divider', 'text']) {
    const node = nodes.find((item) => item.kind === 'ui' && item.role === role)
    assert.ok(node, `${role} 应有节点`)
    assert.equal(node.actions.some((item) => item.label === '添加绑定'), false, role)
  }
})
