import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERROR_CODES,
  UI_HARD_LIMITS,
  buildUiRenderModel,
  readStateDeclaration,
  readUiLimits,
  readUiView,
  uiRenderActions,
  uiRenderNodeCount,
  validatePack,
} from '../src/index.ts'
import type {
  ErrorCode,
  ImplementationInfo,
  PackFile,
  StateDeclaration,
  UiOtherModule,
  UiView,
} from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>()

const declaration = (name: string, over: Record<string, unknown> = {}): StateDeclaration => {
  const result = readStateDeclaration(
    { name, type: 'number', default: 50, min: 0, max: 100, ...over },
    new Set(),
    `state.${name}`,
  )
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.declaration!
}

const declarationsOf = (...items: StateDeclaration[]): Map<string, StateDeclaration> =>
  new Map(items.map((item) => [item.name, item] as const))

const others = (...modules: UiOtherModule[]): UiOtherModule[] => modules

const context = (over: Partial<Parameters<typeof readUiView>[1]> = {}) => ({
  panelKeys: new Set(['card.scene', 'card.mode']),
  reads: ['card.scene'],
  declarations: declarationsOf(declaration('energy')),
  ruleIds: new Set(['boost']),
  otherModules: others(),
  ...over,
})

const page = (children: unknown[]): Record<string, unknown> => ({ type: 'page', children })

const read = (
  raw: unknown,
  over: Partial<Parameters<typeof readUiView>[1]> = {},
): { view?: UiView; problems: ReturnType<typeof readUiView>['problems'] } =>
  readUiView(raw, context(over))

const codesOf = (problems: readonly { code: ErrorCode }[]): string[] =>
  problems.map((item) => item.code)

/* ── 组件与属性（封闭） ───────────────────────────────────────── */

test('组件类型封闭：未知组件被拒绝，并列出可用类型', () => {
  const result = read({ root: page([{ type: 'iframe' }]) })
  assert.equal(result.view, undefined)
  assert.ok(codesOf(result.problems).includes(ERROR_CODES.UI_COMPONENT))
  assert.match(result.problems[0]?.message ?? '', /未知组件/)
})

test('未知属性按组件逐个拒绝：同一个键在别的组件上合法也没用', () => {
  const result = read({
    root: page([
      { type: 'text', text: 'hi', columns: ['a'] },
      { type: 'divider', title: '不许有标题' },
      { type: 'progress', binding: { source: 'state', name: 'energy' }, tone: 'ok' },
    ]),
  })
  assert.equal(result.view, undefined)
  const messages = result.problems.map((item) => item.message).join('\n')
  assert.match(messages, /text 不支持属性 columns/)
  assert.match(messages, /divider 不支持属性 title/)
  assert.match(messages, /progress 不支持属性 tone/)
})

test('根声明形状：未知字段与缺 root 都拒绝', () => {
  assert.ok(codesOf(read({ root: page([{ type: 'divider' }]), style: 'x' }).problems).includes(ERROR_CODES.UI_SHAPE))
  assert.ok(codesOf(read({}).problems).includes(ERROR_CODES.UI_SHAPE))
})

/* ── 绑定：一次解析 ───────────────────────────────────────────── */

const textBound = (source: string, name: string): Record<string, unknown> => ({
  type: 'text',
  binding: { source, name },
})

test('面板绑定：必须存在且在模块 reads 里', () => {
  const ok = read({ root: page([textBound('panel', 'card.scene')]) })
  assert.deepEqual(ok.problems, [])
  assert.deepEqual(ok.view?.root.children?.[0]?.binding, { source: 'panel', name: 'card.scene' })

  const notRead = read({ root: page([textBound('panel', 'card.mode')]) })
  assert.ok(codesOf(notRead.problems).includes(ERROR_CODES.UI_BINDING))
  assert.match(notRead.problems[0]?.message ?? '', /reads/)

  const missing = read({ root: page([textBound('panel', 'other.pack.key')]) })
  assert.ok(codesOf(missing.problems).includes(ERROR_CODES.UI_BINDING))
  assert.match(missing.problems[0]?.message ?? '', /面板键不存在/)
})

test('状态绑定：本模块声明可用，跨模块 / 歧义 / 未知都拒绝', () => {
  const ok = read({ root: page([textBound('state', 'energy')]) })
  assert.deepEqual(ok.problems, [])

  const crossModule = read(
    { root: page([textBound('state', 'mood')]) },
    { otherModules: others({ id: 'other', stateNames: new Set(['mood']), ruleIds: new Set() }) },
  )
  assert.ok(codesOf(crossModule.problems).includes(ERROR_CODES.UI_BINDING))
  assert.match(crossModule.problems[0]?.message ?? '', /跨模块引用.*other/)

  const ambiguous = read(
    { root: page([textBound('state', 'mood')]) },
    {
      otherModules: others(
        { id: 'a', stateNames: new Set(['mood']), ruleIds: new Set() },
        { id: 'b', stateNames: new Set(['mood']), ruleIds: new Set() },
      ),
    },
  )
  assert.match(ambiguous.problems[0]?.message ?? '', /跨模块歧义名.*a、b/)

  const unknown = read({ root: page([textBound('state', 'ghost')]) })
  assert.match(unknown.problems[0]?.message ?? '', /状态未声明/)
})

test('动作绑定：必须是本模块声明的规则 id；跨模块与未声明拒绝', () => {
  const ok = read({ root: page([{ type: 'button', label: '加油', action: 'boost' }]) })
  assert.deepEqual(ok.problems, [])

  const crossModule = read(
    { root: page([{ type: 'button', label: 'x', action: 'other-rule' }]) },
    { otherModules: others({ id: 'other', stateNames: new Set(), ruleIds: new Set(['other-rule']) }) },
  )
  assert.match(crossModule.problems[0]?.message ?? '', /跨模块引用.*other-rule/)

  const unknown = read({ root: page([{ type: 'button', label: 'x', action: 'ghost' }]) })
  assert.match(unknown.problems[0]?.message ?? '', /动作未声明/)
})

test('跨包引用：带 : / @ 的名字明确拒绝', () => {
  for (const name of ['other-pack:energy', 'other/energy', 'other@1.0.0']) {
    const result = read({ root: page([textBound('state', name)]) })
    assert.match(result.problems[0]?.message ?? '', /跨包引用/, name)
  }
})

test('binding 只认 source / name 两个字段', () => {
  const result = read({ root: page([{ type: 'text', binding: { source: 'state', name: 'energy', pack: 'x' } }]) })
  assert.match(result.problems[0]?.message ?? '', /不支持字段 pack/)
})

/* ── search / filter 目标 ─────────────────────────────────────── */

test('search / filter 的 target 必须指向已声明的数据组件', () => {
  const ok = read({
    root: page([
      { type: 'list', id: 'items', binding: { source: 'state', name: 'energy' } },
      { type: 'search', target: 'items' },
      { type: 'filter', target: 'items', options: ['a', 'b'] },
    ]),
  })
  assert.deepEqual(ok.problems, [])

  const missing = read({ root: page([{ type: 'search', target: 'ghost' }]) })
  assert.match(missing.problems[0]?.message ?? '', /节点不存在/)

  const wrongType = read({
    root: page([{ type: 'card', id: 'box', children: [{ type: 'divider' }] }, { type: 'search', target: 'box' }]),
  })
  assert.match(wrongType.problems[0]?.message ?? '', /必须指向数据组件/)
})

/* ── 资源上限 ─────────────────────────────────────────────────── */

test('uiLimits：只能降低，不能高于硬上限', () => {
  const lowered = readUiLimits({ maxListItems: 5 })
  assert.equal(lowered.limits?.maxListItems, 5)
  assert.equal(lowered.limits?.maxNodes, UI_HARD_LIMITS.maxNodes)

  const tooHigh = readUiLimits({ maxListItems: UI_HARD_LIMITS.maxListItems + 1 })
  assert.ok(codesOf(tooHigh.problems).includes(ERROR_CODES.UI_LIMIT))
  const unknown = readUiLimits({ maxDom: 1 })
  assert.ok(codesOf(unknown.problems).includes(ERROR_CODES.UI_LIMIT))
})

test('节点数与深度受上限约束', () => {
  const many = read(
    { root: page(Array.from({ length: 4 }, () => ({ type: 'divider' }))) },
    { limits: { ...UI_HARD_LIMITS, maxNodes: 3 } },
  )
  assert.ok(codesOf(many.problems).includes(ERROR_CODES.UI_LIMIT))

  const deep = read(
    {
      root: page([
        {
          type: 'card',
          children: [{ type: 'card', children: [{ type: 'card', children: [{ type: 'divider' }] }] }],
        },
      ]),
    },
    { limits: { ...UI_HARD_LIMITS, maxDepth: 2 } },
  )
  assert.ok(codesOf(deep.problems).includes(ERROR_CODES.UI_LIMIT))
})

/* ── 渲染模型 ─────────────────────────────────────────────────── */

const viewOf = (raw: Record<string, unknown>, over: Partial<Parameters<typeof readUiView>[1]> = {}): UiView => {
  const result = read(raw, over)
  assert.deepEqual(result.problems, [])
  assert.ok(result.view)
  return result.view
}

test('渲染模型：列表带分页元数据，最多 maxListItems 行', () => {
  const view = viewOf(
    {
      title: '清单',
      root: page([
        { type: 'list', id: 'items', binding: { source: 'state', name: 'energy' }, pageSize: 5 },
      ]),
    },
    { limits: { ...UI_HARD_LIMITS, maxListItems: 7 } },
  )
  const items = Array.from({ length: 20 }, (_, index) => `第 ${index} 项`)
  const model = buildUiRenderModel(view, { state: { energy: items } })
  const node = model.root.children?.[0]
  assert.equal(node?.rows?.length, 7)
  assert.deepEqual(node?.rows?.[0], { cells: ['第 0 项'] })
  assert.equal(node?.page?.total, 20)
  assert.equal(node?.page?.pageSize, 5)
  assert.equal(node?.page?.pages, 4)
  assert.equal(node?.page?.capped, true)
  assert.match(model.notes.join('\n'), /超过预算|截断/)
})

test('渲染模型：表格按列取值，对象和标量都成行', () => {
  const view = viewOf(
    {
      root: page([
        { type: 'table', binding: { source: 'panel', name: 'card.scene' }, columns: ['名称', '数量'] },
      ]),
    },
    { reads: ['card.scene'] },
  )
  const model = buildUiRenderModel(view, {
    panel: {
      'card.scene': [
        { 名称: '苹果', 数量: 3 },
        ['香蕉', 5],
        '橘子',
      ],
    },
  })
  assert.deepEqual(model.root.children?.[0]?.rows, [
    { cells: ['苹果', '3'] },
    { cells: ['香蕉', '5'] },
    { cells: ['橘子', ''] },
  ])
})

test('渲染模型：progress 夹到 0–100，缺值给说明；badge 带色调', () => {
  const view = viewOf({
    root: page([
      { type: 'progress', binding: { source: 'state', name: 'energy' }, max: 200 },
      { type: 'progress', binding: { source: 'state', name: 'energy' } },
      { type: 'badge', binding: { source: 'state', name: 'energy' }, tone: 'warn' },
    ]),
  })
  const model = buildUiRenderModel(view, { state: { energy: 150 } })
  const [first, second, badge] = model.root.children ?? []
  assert.equal(first?.percent, 75)
  assert.equal(first?.valueText, '150/200')
  assert.equal(second?.percent, 100)
  assert.equal(badge?.valueText, '150')
  assert.equal(badge?.tone, 'warn')

  const empty = buildUiRenderModel(view, {})
  assert.equal(empty.root.children?.[0]?.valueText, '值不可用')
  assert.equal(empty.root.children?.[0]?.note, undefined)
})

test('渲染模型：全局文本预算截断并给出说明', () => {
  const view = viewOf(
    { root: page([{ type: 'text', text: 'x'.repeat(50) }, { type: 'text', text: 'y'.repeat(50) }]) },
    { limits: { ...UI_HARD_LIMITS, maxRenderChars: 60, maxTextChars: 50 } },
  )
  const model = buildUiRenderModel(view)
  assert.match(model.notes.join('\n'), /渲染内容超过预算/)
  const total = [...(model.root.children ?? [])]
    .map((node) => [...(node.text ?? '')].length)
    .reduce((sum, length) => sum + length, 0)
  assert.ok(total <= 60, `总长 ${total} 不应超过预算`)
})

test('节点计数与动作清单：只来自模型，按出现顺序去重', () => {
  const view = viewOf({
    root: page([
      { type: 'button', id: 'b1', label: '一', action: 'boost' },
      { type: 'button', id: 'b2', label: '二', action: 'boost' },
      { type: 'card', children: [{ type: 'confirmDialog', title: 't', text: 'x', action: 'boost' }] },
    ]),
  })
  const model = buildUiRenderModel(view)
  assert.equal(uiRenderNodeCount(model), 5)
  assert.deepEqual(uiRenderActions(model), ['boost'])
})

/* ── 与包校验器的衔接 ─────────────────────────────────────────── */

const packWith = (moduleLines: readonly string[]): PackFile[] => [
  {
    path: 'playbook.yaml',
    text: [
      'id: ui-pack',
      "version: '0.1.0'",
      'schemaVersion: 1',
      'hostApi: 6',
      'modules: [modules/m1/module.yaml, modules/m2/module.yaml]',
      'panel: panel.yaml',
      '',
    ].join('\n'),
  },
  {
    path: 'panel.yaml',
    text: ['card.scene:', '  type: string', '  default: daily', '  label: 场景', '  description: 场景', '  storage: pack', '  privacy: pack', '  recover: 默认'].join('\n'),
  },
  {
    path: 'modules/m1/module.yaml',
    text: [
      'id: m1',
      'when: always',
      'unless: []',
      'inject: [static_prefix]',
      'prompt: modules/m1/prompt.md',
      'reads: [card.scene]',
      ...moduleLines,
      '',
    ].join('\n'),
  },
  {
    path: 'modules/m2/module.yaml',
    text: ['id: m2', 'when: always', 'unless: []', 'inject: [static_prefix]', 'prompt: modules/m1/prompt.md', 'state:', '  - {name: mood, type: string, default: happy}', ''].join('\n'),
  },
  { path: 'modules/m1/prompt.md', text: '测试模块。\n' },
]

test('包校验：合法 uiView 挂到模块上，uiLimits 一并归一化', () => {
  const result = validatePack(
    {
      files: packWith([
        'state:',
        '  - {name: energy, type: number, default: 50}',
        'rules:',
        '  - id: boost',
        '    when: always',
        '    actions:',
        "      - {type: expression, text: '加油'}",
        'tools:',
        '  - id: pet',
        '    description: 摸摸头',
        '    permissions: [prompt.inject.m1]',
        '    actions:',
        "      - {type: expression, text: '摸'}",
        'uiLimits: {maxListItems: 20}',
        'uiView:',
        '  title: 卡片',
        '  root:',
        '    type: page',
        '    children:',
        '      - {type: text, binding: {source: panel, name: card.scene}}',
        '      - {type: progress, binding: {source: state, name: energy}}',
        '      - {type: button, label: 加油, action: boost}',
      ]),
    },
    { implementations: registry },
  )
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  const module = result.modules[0]!
  assert.equal(module.uiView?.title, '卡片')
  assert.equal(module.uiView?.limits.maxListItems, 20)
  assert.equal(module.uiView?.root.children?.length, 3)
})

test('包校验：跨模块状态名在整包视角下被拒绝', () => {
  const result = validatePack(
    {
      files: packWith([
        'uiView:',
        '  root:',
        '    type: page',
        '    children:',
        '      - {type: text, binding: {source: state, name: mood}}',
      ]),
    },
    { implementations: registry },
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  const issue = result.issues.find((item) => item.code === ERROR_CODES.UI_BINDING)
  assert.ok(issue, JSON.stringify(result.issues))
  assert.match(issue.message, /跨模块引用.*m2/)
})

test('包校验：uiLimits 高于硬上限被拒绝', () => {
  const result = validatePack(
    { files: packWith([`uiLimits: {maxNodes: ${UI_HARD_LIMITS.maxNodes + 1}}`]) },
    { implementations: registry },
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.issues.some((item) => item.code === ERROR_CODES.UI_LIMIT))
})


test('静态正文没有绑定：不报「值不可用」，也不给 valueText', () => {
  const result = read({ root: page([{ type: 'text', text: '一段静态说明' }]) })
  assert.ok(result.view, JSON.stringify(result.problems))
  const model = buildUiRenderModel(result.view)
  const text = model.root.children?.[0]
  assert.ok(text)
  assert.equal(text.text, '一段静态说明')
  assert.equal(Object.hasOwn(text, 'note'), false)
  assert.equal(Object.hasOwn(text, 'valueText'), false)
})

test('表单选项超长：读取时就拒绝，不靠渲染截断改掉提交值', () => {
  const result = read({
    root: page([
      {
        type: 'form',
        fields: [{ name: 'pick', label: '选一个', type: 'enum', options: ['x'.repeat(5000)] }],
      },
    ]),
  })
  assert.equal(result.view, undefined)
  assert.ok(
    result.problems.some((item) => item.message.includes('options 的每一项最多')),
    JSON.stringify(result.problems),
  )
})
