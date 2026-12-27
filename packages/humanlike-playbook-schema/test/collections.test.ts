/**
 * 数据集合（#60）：声明校验、上限合并、行值规则与动作里的值规格。
 * - 非法声明 fail-closed，按错误码拒绝；
 * - 包只能降低六项硬上限；
 * - 行值未知字段拒绝、类型/范围/枚举/长度逐项核对；
 * - 集合动作只能引用本模块声明的集合与已声明的状态 / 工具输入。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COLLECTION_HARD_LIMITS,
  COLLECTION_LIMIT_KEYS,
  ERROR_CODES,
  checkCollectionRow,
  collectionFieldValueProblem,
  collectionLimitsOf,
  collectionRowBytes,
  collectionTemplateRefs,
  minimalPackFiles,
  readCollectionDeclaration,
  readCollectionValueSpec,
  validatePack,
} from '../src/index.ts'
import type {
  CollectionDeclaration,
  CollectionFieldDeclaration,
  ErrorCode,
  ImplementationInfo,
  PackFile,
  ValidationResult,
} from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const run = (files: PackFile[]): ValidationResult => validatePack({ files }, { implementations: registry })

const codes = (result: ValidationResult): ErrorCode[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

const withModuleYaml = (yaml: string): PackFile[] =>
  minimalPackFiles().map((file) =>
    file.path === 'modules/lookup/module.yaml' ? { ...file, text: `${file.text}${yaml}` } : file,
  )

const decl = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'notes',
  fields: [{ name: 'title', type: 'string' }],
  ...over,
})

const read = (raw: unknown): { declaration?: CollectionDeclaration; codes: ErrorCode[] } => {
  const result = readCollectionDeclaration(raw, new Set(), 'collections[0]')
  return {
    ...(result.declaration === undefined ? {} : { declaration: result.declaration }),
    codes: result.problems.map((problem) => problem.code),
  }
}

test('合法声明：缺省操作全开、面板可见、有效上限等于硬上限', () => {
  const result = read(decl())
  assert.deepEqual(result.codes, [])
  assert.deepEqual(result.declaration?.operations, ['add', 'get', 'update', 'remove', 'list'])
  assert.equal(result.declaration?.panel, true)
  assert.deepEqual(collectionLimitsOf(result.declaration!), COLLECTION_HARD_LIMITS)
})

test('表驱动：非法声明按错误码拒绝', () => {
  const cases: Array<{ name: string; raw: unknown; code: ErrorCode }> = [
    { name: '不是对象', raw: 'notes', code: ERROR_CODES.COLLECTION_SHAPE },
    { name: '未知字段', raw: decl({ sql: 'select 1' }), code: ERROR_CODES.COLLECTION_SHAPE },
    { name: '名字大写', raw: decl({ name: 'Notes' }), code: ERROR_CODES.COLLECTION_NAME },
    { name: '名字含斜杠', raw: decl({ name: 'a/b' }), code: ERROR_CODES.COLLECTION_NAME },
    { name: '名字太长', raw: decl({ name: 'a'.repeat(25) }), code: ERROR_CODES.COLLECTION_NAME },
    { name: 'fields 不是数组', raw: decl({ fields: {} }), code: ERROR_CODES.COLLECTION_SHAPE },
    { name: 'fields 为空', raw: decl({ fields: [] }), code: ERROR_CODES.COLLECTION_SHAPE },
    {
      name: '字段不是对象',
      raw: decl({ fields: ['title'] }),
      code: ERROR_CODES.COLLECTION_FIELD,
    },
    {
      name: '字段未知键',
      raw: decl({ fields: [{ name: 'title', type: 'string', index: true }] }),
      code: ERROR_CODES.COLLECTION_FIELD,
    },
    {
      name: '字段名重复',
      raw: decl({ fields: [{ name: 'title', type: 'string' }, { name: 'title', type: 'number' }] }),
      code: ERROR_CODES.COLLECTION_FIELD,
    },
    {
      name: '字段类型未知',
      raw: decl({ fields: [{ name: 'title', type: 'date' }] }),
      code: ERROR_CODES.COLLECTION_TYPE,
    },
    {
      name: 'required 不是布尔',
      raw: decl({ fields: [{ name: 'title', type: 'string', required: 'yes' }] }),
      code: ERROR_CODES.COLLECTION_FIELD,
    },
    {
      name: 'string 带 min',
      raw: decl({ fields: [{ name: 'title', type: 'string', min: 0 }] }),
      code: ERROR_CODES.COLLECTION_FIELD,
    },
    {
      name: 'number 带 maxLength',
      raw: decl({ fields: [{ name: 'score', type: 'number', maxLength: 3 }] }),
      code: ERROR_CODES.COLLECTION_FIELD,
    },
    {
      name: 'enum 缺 values',
      raw: decl({ fields: [{ name: 'mood', type: 'enum' }] }),
      code: ERROR_CODES.COLLECTION_TYPE,
    },
    {
      name: '非 enum 带 values',
      raw: decl({ fields: [{ name: 'title', type: 'string', values: ['a'] }] }),
      code: ERROR_CODES.COLLECTION_TYPE,
    },
    { name: 'operations 不是数组', raw: decl({ operations: 'add' }), code: ERROR_CODES.COLLECTION_OP },
    { name: 'operations 为空', raw: decl({ operations: [] }), code: ERROR_CODES.COLLECTION_OP },
    {
      name: 'operations 未知项',
      raw: decl({ operations: ['add', 'drop'] }),
      code: ERROR_CODES.COLLECTION_OP,
    },
    { name: 'panel 不是布尔', raw: decl({ panel: 'yes' }), code: ERROR_CODES.COLLECTION_SHAPE },
    { name: 'retentionDays 为 0', raw: decl({ retentionDays: 0 }), code: ERROR_CODES.COLLECTION_SHAPE },
    {
      name: 'retentionDays 超上限',
      raw: decl({ retentionDays: 3651 }),
      code: ERROR_CODES.COLLECTION_SHAPE,
    },
    { name: 'limits 不是对象', raw: decl({ limits: 10 }), code: ERROR_CODES.COLLECTION_LIMIT },
    {
      name: 'limits 未知键',
      raw: decl({ limits: { maxFiles: 10 } }),
      code: ERROR_CODES.COLLECTION_LIMIT,
    },
    {
      name: 'limits 高于硬上限',
      raw: decl({ limits: { maxRows: COLLECTION_HARD_LIMITS.maxRows + 1 } }),
      code: ERROR_CODES.COLLECTION_LIMIT,
    },
    {
      name: 'limits 非正整数',
      raw: decl({ limits: { maxPageSize: 0 } }),
      code: ERROR_CODES.COLLECTION_LIMIT,
    },
  ]
  for (const item of cases) {
    const result = read(item.raw)
    assert.equal(result.declaration, undefined, `${item.name}：坏声明不能归一化成声明`)
    assert.ok(result.codes.includes(item.code), `${item.name}：期望 ${item.code}，得到 ${result.codes.join(',')}`)
  }
})

test('重复集合名在同一模块里被拒绝', () => {
  const names = new Set<string>()
  const first = readCollectionDeclaration(decl(), names, 'collections[0]')
  assert.deepEqual(first.problems, [])
  const second = readCollectionDeclaration(decl(), names, 'collections[1]')
  assert.deepEqual(
    second.problems.map((problem) => problem.code),
    [ERROR_CODES.DUP_COLLECTION_NAME],
  )
})

test('包只能降低上限：声明值低于硬上限时取声明值，其它项保持硬上限', () => {
  const result = read(decl({ limits: { maxRows: 50, maxPageSize: 10 } }))
  assert.deepEqual(result.codes, [])
  const effective = collectionLimitsOf(result.declaration!)
  assert.equal(effective.maxRows, 50)
  assert.equal(effective.maxPageSize, 10)
  assert.equal(effective.maxTotalBytes, COLLECTION_HARD_LIMITS.maxTotalBytes)
  for (const key of COLLECTION_LIMIT_KEYS) assert.ok(effective[key] > 0)
})

const field = (over: Record<string, unknown> = {}): CollectionFieldDeclaration => ({
  name: 'title',
  type: 'string',
  required: false,
  ...over,
})

test('行值：按码点计算字符串上限，超长时仍报告完整长度', () => {
  const title = field({ maxLength: 5 })
  const atLimit = '中文🙂e\u0301'
  assert.equal(collectionFieldValueProblem(title, atLimit), undefined)
  assert.equal(collectionFieldValueProblem(title, atLimit + '𠮷'.repeat(4096)), 'title 不能超过 5 字符（现在 4101）')
})

test('行值：合法行只保留声明字段，未知字段与类型错误逐项拒绝', () => {
  const declaration: CollectionDeclaration = {
    name: 'notes',
    operations: ['add'],
    panel: true,
    fields: [
      field({ name: 'title', required: true, maxLength: 5 }),
      field({ name: 'score', type: 'number', min: 0, max: 10 }),
      field({ name: 'mood', type: 'enum', values: ['calm', 'tired'] }),
      field({ name: 'pinned', type: 'boolean' }),
    ],
  }
  const ok = checkCollectionRow(declaration, {
    title: 'hello',
    score: 3,
    mood: 'calm',
    pinned: true,
  })
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual(ok.value, { title: 'hello', score: 3, mood: 'calm', pinned: true })

  const cases: Array<{ name: string; raw: unknown; hint: string }> = [
    { name: '不是对象', raw: 'hello', hint: '一行必须是对象' },
    { name: '未知字段', raw: { title: 'ok', secret: 'x' }, hint: '未知字段' },
    { name: '缺必填', raw: {}, hint: '缺少必填字段' },
    { name: '字符串超长', raw: { title: 'toolong' }, hint: '不能超过 5' },
    { name: '数字越界', raw: { title: 'ok', score: 11 }, hint: '不能大于 10' },
    { name: '枚举非法', raw: { title: 'ok', mood: 'angry' }, hint: '必须是' },
    { name: '布尔类型不对', raw: { title: 'ok', pinned: 'true' }, hint: '必须是布尔值' },
    { name: '嵌套对象', raw: { title: { text: 'x' } }, hint: '必须是字符串' },
    { name: 'null', raw: { title: null }, hint: '必须是字符串' },
    { name: '数组', raw: { title: ['x'] }, hint: '必须是字符串' },
  ]
  for (const item of cases) {
    const result = checkCollectionRow(declaration, item.raw)
    assert.equal(result.ok, false, item.name)
    if (!result.ok) {
      assert.ok(
        result.problems.some((problem) => problem.includes(item.hint)),
        `${item.name}：期望包含「${item.hint}」，得到 ${result.problems.join('；')}`,
      )
    }
  }
})

test('行字节数按稳定键序计算，与键顺序无关', () => {
  const a = collectionRowBytes({ title: 'x', score: 1 })
  const b = collectionRowBytes({ score: 1, title: 'x' })
  assert.equal(a, b)
  assert.ok(a > 0)
})

test('值规格：模板引用、输入引用与字面量类型', () => {
  const context = { stateNames: new Set(['energy']), inputNames: new Set(['title']) }
  assert.deepEqual(collectionTemplateRefs('{{state.energy}}/{{input.title}}'), {
    states: ['energy'],
    inputs: ['title'],
  })
  const ok = readCollectionValueSpec({ input: 'title' }, field(), 'v', context)
  assert.deepEqual(ok.problems, [])
  const badInput = readCollectionValueSpec({ input: 'other' }, field(), 'v', context)
  assert.deepEqual(
    badInput.problems.map((problem) => problem.code),
    [ERROR_CODES.COLLECTION_VALUE],
  )
  const noTool = readCollectionValueSpec({ input: 'title' }, field(), 'v', { stateNames: new Set() })
  assert.deepEqual(
    noTool.problems.map((problem) => problem.code),
    [ERROR_CODES.COLLECTION_VALUE],
  )
  const badState = readCollectionValueSpec({ state: 'mood' }, field(), 'v', context)
  assert.deepEqual(
    badState.problems.map((problem) => problem.code),
    [ERROR_CODES.COLLECTION_VALUE],
  )
  const mixed = readCollectionValueSpec({ input: 'title', state: 'energy' }, field(), 'v', context)
  assert.deepEqual(
    mixed.problems.map((problem) => problem.code),
    [ERROR_CODES.COLLECTION_VALUE],
  )
  const wrongLiteral = readCollectionValueSpec(5, field(), 'v', context)
  assert.deepEqual(
    wrongLiteral.problems.map((problem) => problem.code),
    [ERROR_CODES.COLLECTION_VALUE],
  )
  const okLiteral = readCollectionValueSpec('hi', field(), 'v', context)
  assert.equal(okLiteral.spec, 'hi')
})

test('包级：模块声明集合合法时进入清单，非法声明整条丢弃', () => {
  const ok = run(
    withModuleYaml(
      ['collections:', '  - name: notes', '    fields:', '      - {name: title, type: string}', ''].join('\n'),
    ),
  )
  assert.deepEqual(codes(ok), [])
  assert.equal(ok.ok && ok.modules[0]?.collections?.[0]?.name, 'notes')

  const bad = run(
    withModuleYaml(['collections:', '  - name: notes', '    fields: []', ''].join('\n')),
  )
  assert.ok(codes(bad).includes(ERROR_CODES.COLLECTION_SHAPE))
})

test('包级：声明式工具里的集合动作引用本模块集合与工具输入', () => {
  const yaml = [
    'collections:',
    '  - name: notes',
    '    fields:',
    '      - {name: title, type: string, required: true}',
    '    operations: [add, list]',
    '  - name: private_notes',
    '    fields:',
    '      - {name: body, type: string}',
    '    operations: [add]',
    '    panel: false',
    '',
  ].join('\n')
  const tool = [
    '  - id: notes_add',
    '    description: 记一条',
    '    permissions: [collection.write.lookup, collection.read.lookup]',
    '    input:',
    '      type: object',
    '      properties:',
    '        title: {type: string}',
    '      required: [title]',
    '      additionalProperties: false',
    '    actions:',
    '      - {type: collection, collection: notes, op: add, value: {title: {input: title}}}',
    '      - {type: collection, collection: notes, op: list, limit: 5}',
    '',
  ].join('\n')
  const result = run(withModuleYaml(`${tool}${yaml}`))
  assert.deepEqual(codes(result), [])
})

test('包级：集合动作的错误引用被拒绝（未声明集合 / 未声明输入 / 操作未允许 / 未知字段）', () => {
  const base = [
    'collections:',
    '  - name: notes',
    '    fields:',
    '      - {name: title, type: string, required: true}',
    '    operations: [add]',
    '',
  ].join('\n')
  const tool = (action: string): string =>
    [
      '  - id: notes_add',
      '    description: 记一条',
      '    permissions: [collection.write.lookup, collection.read.lookup]',
      '    input:',
      '      type: object',
      '      properties:',
      '        title: {type: string}',
      '      required: [title]',
      '      additionalProperties: false',
      '    actions:',
      `      - ${action}`,
      '',
    ].join('\n')

  const unknownCollection = run(
    withModuleYaml(`${tool('{type: collection, collection: others, op: add, value: {title: hi}}')}${base}`),
  )
  assert.ok(codes(unknownCollection).includes(ERROR_CODES.COLLECTION_ACTION))

  const unknownInput = run(
    withModuleYaml(`${tool('{type: collection, collection: notes, op: add, value: {title: {input: body}}}')}${base}`),
  )
  assert.ok(codes(unknownInput).includes(ERROR_CODES.COLLECTION_VALUE))

  const disallowedOp = run(
    withModuleYaml(`${tool('{type: collection, collection: notes, op: list}')}${base}`),
  )
  assert.ok(codes(disallowedOp).includes(ERROR_CODES.COLLECTION_ACTION))

  const unknownField = run(
    withModuleYaml(`${tool('{type: collection, collection: notes, op: add, value: {title: hi, body: x}}')}${base}`),
  )
  assert.ok(codes(unknownField).includes(ERROR_CODES.COLLECTION_ACTION))
})

test('字段叫 constructor：没写就是没写，不查原型上的函数', () => {
  const declaration: CollectionDeclaration = {
    name: 'notes',
    operations: ['add'],
    panel: true,
    fields: [field({ name: 'constructor' })],
  }
  const ok = checkCollectionRow(declaration, {})
  assert.equal(ok.ok, true, JSON.stringify(ok))
})
