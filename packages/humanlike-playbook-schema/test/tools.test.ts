import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERROR_CODES,
  TOOL_HARD_LIMITS,
  argsBytesProblem,
  checkToolArgs,
  isFlowOnlyTool,
  permissionProblem,
  readDeclarativeTool,
  readStateDeclaration,
  readToolCallers,
  readToolInput,
  readToolLimits,
  readToolResult,
  renderToolResult,
  toolCallableBy,
  toolIdProblem,
  validatePack,
} from '../src/index.ts'
import type {
  DeclarativeTool,
  ErrorCode,
  ImplementationInfo,
  PackFile,
  StateDeclaration,
  ToolLimits,
} from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>()

const declaration = (over: Record<string, unknown> = {}): StateDeclaration => {
  const result = readStateDeclaration(
    { name: 'energy', type: 'number', default: 50, min: 0, max: 100, ...over },
    new Set(),
    'state[0]',
  )
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.declaration!
}

const declarationsOf = (...items: StateDeclaration[]): Map<string, StateDeclaration> =>
  new Map(items.map((item) => [item.name, item] as const))

const codesOf = (problems: readonly { code: ErrorCode }[]): string[] =>
  problems.map((problem) => problem.code)

/* ── id 与权限 ─────────────────────────────────────────────────── */

test('工具 id：字符集与保留命名空间', () => {
  assert.equal(toolIdProblem('pet'), undefined)
  assert.equal(toolIdProblem('feed-2.head'), undefined)
  assert.match(toolIdProblem('') ?? '', /不合法/)
  assert.match(toolIdProblem('有 空格') ?? '', /不合法/)
  for (const reserved of ['humanlike_list', 'humanlike_exec']) {
    assert.match(toolIdProblem(reserved) ?? '', /同名/)
  }
  assert.match(toolIdProblem('humanlike_extra') ?? '', /前缀/)
})

test('权限名：非空、不是裸前缀、至少两段', () => {
  assert.equal(permissionProblem('state.write.m1'), undefined)
  assert.equal(permissionProblem('session.read.affinity'), undefined)
  for (const bad of ['', ' state.write.m1', 'state.write', 'prompt.inject', 'state.write.', 'State.write.m1']) {
    assert.notEqual(permissionProblem(bad), undefined, bad)
  }
})

/* ── 输入子集 ─────────────────────────────────────────────────── */

test('input：合法子集归一化（属性只留 type/description）', () => {
  const result = readToolInput(
    {
      type: 'object',
      properties: {
        amount: { type: 'number', description: '幅度' },
        note: { type: 'string|null' },
      },
      required: ['amount'],
      additionalProperties: false,
    },
    'input',
  )
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.input, {
    type: 'object',
    properties: {
      amount: { type: 'number', description: '幅度' },
      note: { type: 'string|null' },
    },
    required: ['amount'],
    additionalProperties: false,
  })
})

test('input：子集外关键字与未知 type 名静态拒绝', () => {
  const cases: Array<[string, unknown, string]> = [
    ['顶层 enum', { type: 'object', properties: {}, enum: ['a'] }, ERROR_CODES.TOOL_INPUT],
    ['顶层 pattern', { type: 'object', pattern: '^x' }, ERROR_CODES.TOOL_INPUT],
    ['属性 items', { properties: { list: { type: 'array', items: { type: 'string' } } } }, ERROR_CODES.TOOL_INPUT],
    ['属性 enum', { properties: { mood: { type: 'string', enum: ['calm'] } } }, ERROR_CODES.TOOL_INPUT],
    ['属性 min', { properties: { n: { type: 'number', min: 1 } } }, ERROR_CODES.TOOL_INPUT],
    ['未知类型', { properties: { n: { type: 'decimal' } } }, ERROR_CODES.TOOL_INPUT],
    ['联合里有未知类型', { properties: { n: { type: 'number|decimal' } } }, ERROR_CODES.TOOL_INPUT],
    ['空联合成员', { properties: { n: { type: 'number|' } } }, ERROR_CODES.TOOL_INPUT],
    ['顶层 type 不是 object', { type: 'array', properties: {} }, ERROR_CODES.TOOL_INPUT],
    ['required 指向未声明属性', { properties: { a: { type: 'string' } }, required: ['b'] }, ERROR_CODES.TOOL_INPUT],
    ['required 重复', { properties: { a: { type: 'string' } }, required: ['a', 'a'] }, ERROR_CODES.TOOL_INPUT],
    ['additionalProperties 非布尔', { properties: {}, additionalProperties: 'no' }, ERROR_CODES.TOOL_INPUT],
    ['参数名不合法', { properties: { '有空格': { type: 'string' } } }, ERROR_CODES.TOOL_INPUT],
  ]
  for (const [name, raw, code] of cases) {
    const result = readToolInput(raw, 'input')
    assert.ok(result.problems.length > 0, name)
    assert.ok(codesOf(result.problems).includes(code), `${name}：${JSON.stringify(result.problems)}`)
  }
})

test('input：字节、键数与深度按上限拒绝', () => {
  const limits: ToolLimits = { ...TOOL_HARD_LIMITS, maxSchemaBytes: 20, maxSchemaKeys: 3, maxSchemaDepth: 2 }
  const result = readToolInput(
    { type: 'object', properties: { long: { type: 'string', description: '说明' } } },
    'input',
    limits,
  )
  const codes = codesOf(result.problems)
  assert.equal(codes.filter((code) => code === ERROR_CODES.TOOL_INPUT).length >= 2, true, JSON.stringify(result.problems))
})

/* ── 上限 ─────────────────────────────────────────────────────── */

test('toolLimits：包只能降低，不能高于硬常量', () => {
  const lowered = readToolLimits({ maxActions: 2, maxListChars: 100 })
  assert.deepEqual(lowered.problems, [])
  assert.equal(lowered.limits?.maxActions, 2)
  assert.equal(lowered.limits?.maxTools, TOOL_HARD_LIMITS.maxTools)

  for (const raw of [
    { maxActions: TOOL_HARD_LIMITS.maxActions + 1 },
    { maxActions: 0 },
    { maxActions: 1.5 },
    { unknownKey: 1 },
  ]) {
    const result = readToolLimits(raw)
    assert.ok(result.problems.some((problem) => problem.code === ERROR_CODES.TOOL_LIMIT), JSON.stringify(raw))
  }
})

/* ── 结果模板 ─────────────────────────────────────────────────── */

test('result：只引用已声明状态与已声明输入', () => {
  const declarations = declarationsOf(declaration())
  const input = readToolInput(
    { properties: { amount: { type: 'number' } } },
    'input',
  ).input!
  const ok = readToolResult('精力 {{state.energy}}，幅度 {{input.amount}}', declarations, input, 'result')
  assert.deepEqual(ok.problems, [])
  assert.equal(ok.result, '精力 {{state.energy}}，幅度 {{input.amount}}')

  for (const [name, template] of [
    ['未知状态', '{{state.mood}}'],
    ['未知输入', '{{input.other}}'],
    ['无法识别', '{{panel.energy}}'],
    ['空占位符', '{{ }}'],
  ] as const) {
    const result = readToolResult(template, declarations, input, 'result')
    assert.ok(
      result.problems.some((problem) => problem.code === ERROR_CODES.TOOL_RESULT),
      `${name}：${JSON.stringify(result.problems)}`,
    )
  }

  const tooLong = readToolResult('x'.repeat(20), declarations, input, 'result', {
    ...TOOL_HARD_LIMITS,
    maxTemplateChars: 10,
  })
  assert.ok(tooLong.problems.some((problem) => problem.code === ERROR_CODES.TOOL_RESULT))
})

test('result 渲染：状态按声明取值，输入原样，未知引用保留', () => {
  const declarations = declarationsOf(declaration())
  const text = renderToolResult(
    '精力 {{state.energy}}，备注 {{input.note}}，未知 {{state.mood}}',
    declarations,
    { energy: 120 },
    { note: '好' },
  )
  // number 越界按读路径夹到 max=100；未知状态原样保留。
  assert.equal(text, '精力 100，备注 好，未知 {{state.mood}}')
})

/* ── 运行时参数 ──────────────────────────────────────────────── */

test('checkToolArgs：required、类型、未知键与扁平类型表', () => {
  const input = {
    properties: { amount: { type: 'number' }, note: { type: 'string|null' } },
    required: ['amount'],
  }
  assert.equal(checkToolArgs(input, { amount: 1 }), undefined)
  assert.match(checkToolArgs(input, {}) ?? '', /缺少必填字段：amount/)
  assert.match(checkToolArgs(input, { amount: 'x' }) ?? '', /类型应为 number/)
  assert.match(checkToolArgs(input, { amount: 1, extra: true }) ?? '', /未声明字段：extra/)
  assert.equal(checkToolArgs({ ...input, additionalProperties: true }, { amount: 1, extra: true }), undefined)
  assert.equal(checkToolArgs({ term: 'string' }, { term: 'x' }), undefined)
  assert.match(checkToolArgs({ term: 'string' }, {}) ?? '', /缺少必填字段/)
  // 原型链上的键不算已声明。
  assert.match(checkToolArgs({}, { toString: 'x' }) ?? '', /未声明字段/)
})

test('args 字节上限', () => {
  assert.equal(argsBytesProblem({ a: 'x' }, 100), undefined)
  assert.match(argsBytesProblem({ a: 'x'.repeat(100) }, 10) ?? '', /超过上限/)
})

/* ── 完整声明 ─────────────────────────────────────────────────── */

const readTool = (
  raw: Record<string, unknown>,
  options: {
    ids?: Set<string>
    declarations?: Map<string, StateDeclaration>
    limits?: ToolLimits
  } = {},
): { tool?: DeclarativeTool; problems: ReturnType<typeof readDeclarativeTool>['problems'] } =>
  readDeclarativeTool(
    raw,
    options.ids ?? new Set(),
    options.declarations ?? declarationsOf(declaration()),
    'm1',
    options.limits ?? TOOL_HARD_LIMITS,
    'tools[0]',
  )

const validTool = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'pet',
  description: '摸摸头',
  permissions: ['state.write.m1'],
  input: { properties: { amount: { type: 'number' } }, required: ['amount'] },
  actions: [{ type: 'increase', state: 'energy', by: 1 }],
  result: '精力 {{state.energy}} / {{input.amount}}',
  ...over,
})

test('声明式工具：合法声明归一化', () => {
  const result = readTool(validTool())
  assert.deepEqual(result.problems, [])
  assert.equal(result.tool?.id, 'pet')
  assert.equal(result.tool?.description, '摸摸头')
  assert.deepEqual(result.tool?.permissions, ['state.write.m1'])
  assert.deepEqual(result.tool?.actions, [{ type: 'increase', state: 'energy', by: 1 }])
  assert.deepEqual(result.tool?.input?.required, ['amount'])
})

test('声明式工具：非法声明逐类拒绝', () => {
  const cases: Array<[string, Record<string, unknown>, string, Set<string>?]> = [
    ['缺 id', validTool({ id: undefined }), ERROR_CODES.TOOL_SHAPE],
    ['保留 id', validTool({ id: 'humanlike_list' }), ERROR_CODES.TOOL_SHAPE],
    ['id 重复', validTool(), ERROR_CODES.DUP_TOOL_ID, new Set(['pet'])],
    ['缺说明', validTool({ description: '' }), ERROR_CODES.TOOL_SHAPE],
    ['未知字段', validTool({ implementation: 'builtin.x' }), ERROR_CODES.TOOL_SHAPE],
    ['缺权限', validTool({ permissions: [] }), ERROR_CODES.PERMISSION_MISSING],
    ['裸前缀权限', validTool({ permissions: ['state.write'] }), ERROR_CODES.PERMISSION_MISSING],
    ['动作引用未声明状态', validTool({ actions: [{ type: 'set', state: 'mood', value: 'x' }] }), ERROR_CODES.RULE_TARGET],
    ['动作类型不匹配', validTool({ actions: [{ type: 'increase', state: 'energy', by: -1 }] }), ERROR_CODES.RULE_ACTION],
    [
      '动作权限未声明',
      validTool({ permissions: ['prompt.inject.m1'], actions: [{ type: 'increase', state: 'energy', by: 1 }] }),
      ERROR_CODES.TOOL_ACTION,
    ],
    ['空动作序列', validTool({ actions: [] }), ERROR_CODES.RULE_ACTION],
    ['模板引用未知输入', validTool({ result: '{{input.other}}' }), ERROR_CODES.TOOL_RESULT],
  ]
  for (const [name, raw, code, ids] of cases) {
    const result = readTool(raw, ids === undefined ? {} : { ids })
    assert.ok(
      result.problems.some((problem) => problem.code === code),
      `${name}：期望 ${code}，实际 ${codesOf(result.problems).join(',')} ${JSON.stringify(result.problems)}`,
    )
  }
})

test('声明式工具：动作数受模块上限约束', () => {
  const result = readTool(
    validTool({
      actions: [
        { type: 'increase', state: 'energy', by: 1 },
        { type: 'increase', state: 'energy', by: 1 },
      ],
    }),
    { limits: { ...TOOL_HARD_LIMITS, maxActions: 1 } },
  )
  assert.ok(result.problems.some((problem) => problem.code === ERROR_CODES.RULE_ACTION))
})

/* ── 与包校验器的衔接 ─────────────────────────────────────────── */

const packWith = (moduleLines: readonly string[]): PackFile[] => [
  {
    path: 'playbook.yaml',
    text: [
      'id: tools-pack',
      "version: '0.1.0'",
      'schemaVersion: 2',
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
      'inject: [tool_receipt]',
      'prompt: modules/m1/prompt.md',
      ...moduleLines,
      '',
    ].join('\n'),
  },
  { path: 'modules/m1/prompt.md', text: '测试模块。\n' },
]

const declarativeLines = [
  'state:',
  '  - {name: energy, type: number, default: 50, min: 0, max: 100}',
  'tools:',
  '  - id: pet',
  '    description: 摸摸头',
  '    permissions: [state.write.m1]',
  '    input: {properties: {amount: {type: number}}, required: [amount]}',
  '    actions:',
  '      - {type: increase, state: energy, by: 1}',
  "    result: '精力 {{state.energy}} / {{input.amount}}'",
]

test('callers：缺省归一化为显式 [model]，合法词表 model / flow 按原样归一化', () => {
  assert.deepEqual(readToolCallers(undefined, 'callers'), { callers: ['model'], problems: [] })
  for (const [raw, expected] of [
    [['model'], ['model']],
    [['flow'], ['flow']],
    [['model', 'flow'], ['model', 'flow']],
    [['flow', 'model'], ['flow', 'model']],
  ] as const) {
    const result = readToolCallers([...raw], 'callers')
    assert.deepEqual(result.problems, [])
    assert.deepEqual(result.callers, expected)
  }
})

test('callers：非数组、空数组、未知值、重复值都报 E_TOOL_SHAPE', () => {
  for (const bad of ['flow', null, 1, {}, [], [1], [null], ['tool'], ['model', 'model'], ['flow', 'flow'], ['model', 'flow', 'model']]) {
    const result = readToolCallers(bad, 'tools[0].callers')
    assert.ok(result.callers === undefined, JSON.stringify(bad))
    assert.ok(
      result.problems.some((problem) => problem.code === ERROR_CODES.TOOL_SHAPE),
      `${JSON.stringify(bad)} → ${JSON.stringify(result.problems)}`,
    )
    assert.equal(result.problems[0]?.field, 'tools[0].callers')
  }
})

test('toolCallableBy：带调用方参数的纯谓词，未声明 callers 按只对模型开放', () => {
  assert.equal(toolCallableBy({}, 'model'), true)
  assert.equal(toolCallableBy({}, 'flow'), false)
  assert.equal(toolCallableBy({ callers: ['model'] }, 'model'), true)
  assert.equal(toolCallableBy({ callers: ['model'] }, 'flow'), false)
  assert.equal(toolCallableBy({ callers: ['flow'] }, 'model'), false)
  assert.equal(toolCallableBy({ callers: ['flow'] }, 'flow'), true)
  assert.equal(toolCallableBy({ callers: ['model', 'flow'] }, 'model'), true)
  assert.equal(toolCallableBy({ callers: ['model', 'flow'] }, 'flow'), true)
  assert.equal(isFlowOnlyTool({ callers: ['flow'] }), true)
  assert.equal(isFlowOnlyTool({ callers: ['model', 'flow'] }), false)
  assert.equal(isFlowOnlyTool({}), false)
})

test('声明式工具：callers 缺省归一化为 [model]，显式声明保留', () => {
  const defaults = readTool(validTool())
  assert.deepEqual(defaults.problems, [])
  assert.deepEqual(defaults.tool?.callers, ['model'])

  const flowOnly = readTool(validTool({ callers: ['flow'] }))
  assert.deepEqual(flowOnly.problems, [])
  assert.deepEqual(flowOnly.tool?.callers, ['flow'])

  const both = readTool(validTool({ callers: ['model', 'flow'] }))
  assert.deepEqual(both.problems, [])
  assert.deepEqual(both.tool?.callers, ['model', 'flow'])
})

test('声明式工具：callers 形状错误报 E_TOOL_SHAPE 且不产出工具', () => {
  for (const value of ['flow', [], ['tool'], ['model', 'model']]) {
    const result = readTool(validTool({ callers: value }))
    assert.equal(result.tool, undefined, JSON.stringify(value))
    assert.ok(
      result.problems.some((problem) => problem.code === ERROR_CODES.TOOL_SHAPE),
      JSON.stringify(result.problems),
    )
  }
})

const bindingLines = (callers?: string): string[] => [
  'tools:',
  '  - id: lookup_local',
  '    implementation: builtin.local_dictionary',
  '    permissions: []',
  ...(callers === undefined ? [] : ['    callers: ' + callers]),
]

test('包校验：两类工具的 callers 都归一化为显式数组，形状错误报 E_TOOL_SHAPE', () => {
  const implementations = new Map([['builtin.local_dictionary', { permissions: [] }]])

  // 缺省：两类工具都归一化为 ['model']。
  const defaults = validatePack(
    {
      files: packWith([
        ...declarativeLines,
        '  - id: lookup_local',
        '    implementation: builtin.local_dictionary',
        '    permissions: []',
      ]),
    },
    { implementations },
  )
  assert.equal(defaults.ok, true, defaults.ok ? '' : JSON.stringify(defaults.issues))
  if (!defaults.ok) return
  assert.deepEqual(defaults.modules[0]?.tools.map((tool) => tool.callers), [['model'], ['model']])

  // 显式：声明式与实现绑定都保留声明的调用方。
  for (const callers of [['flow'], ['model', 'flow']] as const) {
    const result = validatePack(
      {
        files: packWith([
          ...declarativeLines,
          '    callers: ' + JSON.stringify(callers),
          '  - id: lookup_local',
          '    implementation: builtin.local_dictionary',
          '    permissions: []',
          '    callers: ' + JSON.stringify(callers),
        ]),
      },
      { implementations },
    )
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
    if (!result.ok) continue
    assert.deepEqual(result.modules[0]?.tools.map((tool) => tool.callers), [callers, callers])
  }

  // 形状错误：实现绑定与声明式都报 E_TOOL_SHAPE。
  for (const value of ['[flow, flow]', '[]', '[tool]', 'flow', '[model, model]']) {
    const binding = validatePack({ files: packWith(bindingLines(value)) }, { implementations })
    assert.equal(binding.ok, false, `绑定 ${value}`)
    if (!binding.ok) {
      assert.ok(
        binding.issues.some((issue) => issue.code === ERROR_CODES.TOOL_SHAPE && issue.field === 'tools[0].callers'),
        JSON.stringify(binding.issues),
      )
    }

    const declarative = validatePack(
      { files: packWith([...declarativeLines, '    callers: ' + value]) },
      { implementations },
    )
    assert.equal(declarative.ok, false, `声明式 ${value}`)
    if (!declarative.ok) {
      assert.ok(
        declarative.issues.some((issue) => issue.code === ERROR_CODES.TOOL_SHAPE && (issue.field ?? '').endsWith('callers')),
        JSON.stringify(declarative.issues),
      )
    }
  }
})

test('包校验：只有声明式工具的模块仍算「有工具」（回执注入与规则载体都认）', () => {
  const ok = validatePack(
    { files: packWith([...declarativeLines, 'rules:', '  - id: r1', '    when: always', '    actions:', '      - {type: set, state: energy, value: 60}']) },
    { implementations: registry },
  )
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))
  if (!ok.ok) return
  const module = ok.modules[0]!
  assert.equal(module.tools.length, 1)
  assert.equal('implementation' in module.tools[0]!, false)
})

test('包校验：声明式工具的非法声明进同一个 issues 列表', () => {
  const result = validatePack(
    {
      files: packWith([
        'state:',
        '  - {name: energy, type: number, default: 50}',
        'tools:',
        '  - id: pet',
        '    description: 摸摸头',
        '    permissions: [state.write.m1]',
        '    input: {properties: {amount: {type: decimal}}}',
        '    actions:',
        '      - {type: increase, state: energy, by: 1}',
      ]),
    },
    { implementations: registry },
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.issues.some((issue) => issue.code === ERROR_CODES.TOOL_INPUT), JSON.stringify(result.issues))
})

test('包校验：toolLimits 高于硬上限被拒绝', () => {
  const result = validatePack(
    {
      files: packWith([
        ...declarativeLines,
        `toolLimits: {maxActions: ${TOOL_HARD_LIMITS.maxActions + 1}}`,
      ]),
    },
    { implementations: registry },
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.issues.some((issue) => issue.code === ERROR_CODES.TOOL_LIMIT), JSON.stringify(result.issues))
})

test('宽数组与深嵌套的 input：返回上限问题，不把调用栈打爆', () => {
  // 15 万项的 required 数组：旧写法用参数展开算深度，会抛 RangeError。
  const wide = { type: 'object', required: Array.from({ length: 150_000 }, () => 'a') }
  const wideResult = readToolInput(wide, 'input')
  assert.ok(wideResult.problems.length > 0, '宽 schema 应当被上限拒绝')

  let deep: Record<string, unknown> = { type: 'string' }
  for (let index = 0; index < 20_000; index += 1) deep = { nested: deep }
  const deepResult = readToolInput(deep, 'input')
  assert.ok(deepResult.problems.length > 0, '深 schema 应当被上限拒绝')
  assert.ok(
    deepResult.problems.some((problem) => problem.code === ERROR_CODES.TOOL_INPUT),
    JSON.stringify(deepResult.problems).slice(0, 200),
  )
})


test('类型名不认原型链上的名字：hasOwnProperty / valueOf / constructor 都当未知类型', () => {
  const input = { type: 'object', properties: { term: { type: 'string' } }, required: ['term'] }
  // 正常类型仍然判。
  assert.equal(checkToolArgs(input, { term: 'x' }), undefined)
  assert.notEqual(checkToolArgs(input, { term: 1 }), undefined)
  // 原型名既不崩也不放行一切：按未知类型处理（交给实现）。
  for (const name of ['hasOwnProperty', 'valueOf', '__proto__', 'constructor', 'toString']) {
    const spec = { type: 'object', properties: { term: { type: name } }, required: ['term'] }
    assert.equal(checkToolArgs(spec, { term: 'x' }), undefined, `未知类型名 ${name} 不该抛错`)
  }
})

test('参数名 __proto__：直接拒绝，不让声明凭空消失', () => {
  const raw = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')
  const result = readToolInput(raw, 'input')
  assert.ok(codesOf(result.problems).includes(ERROR_CODES.TOOL_INPUT), JSON.stringify(result.problems))
})
