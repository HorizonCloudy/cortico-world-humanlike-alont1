/**
 * 声明式状态（#52）：声明校验与取值规则。
 * - 非法声明 fail-closed，按错误码拒绝；
 * - 默认值必须满足类型与范围；
 * - 读取沿用 reads 规则（number 夹取、enum/类型非法退回默认值）；
 * - 作用域推导只复制请求里真实存在的轴，绝不放宽。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_STATE_SCOPE,
  ERROR_CODES,
  coerceStateValue,
  deriveStateScope,
  minimalPackFiles,
  readStateDeclaration,
  resolveStateValue,
  validatePack,
} from '../src/index.ts'
import type {
  ErrorCode,
  ImplementationInfo,
  PackFile,
  StateDeclaration,
  ValidationResult,
} from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const run = (files: PackFile[]): ValidationResult => validatePack({ files }, { implementations: registry })

const codes = (result: ValidationResult): ErrorCode[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

const withState = (yaml: string): PackFile[] =>
  minimalPackFiles().map((file) =>
    file.path === 'modules/lookup/module.yaml' ? { ...file, text: `${file.text}${yaml}` } : file,
  )

const decl = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'energy',
  type: 'number',
  default: 50,
  min: 0,
  max: 100,
  ...over,
})

const read = (raw: unknown): { declaration?: StateDeclaration; codes: ErrorCode[] } => {
  const result = readStateDeclaration(raw, new Set(), 'state[0]')
  return {
    ...(result.declaration === undefined ? {} : { declaration: result.declaration }),
    codes: result.problems.map((problem) => problem.code),
  }
}

test('合法声明：缺省作用域是最小（五词全要），面板默认可见', () => {
  const result = read(decl())
  assert.deepEqual(result.codes, [])
  assert.deepEqual(result.declaration?.scope, DEFAULT_STATE_SCOPE)
  assert.equal(result.declaration?.panel, true)
  assert.equal(result.declaration?.default, 50)
})

test('表驱动：非法声明按错误码拒绝', () => {
  const cases: Array<{ name: string; raw: unknown; code: ErrorCode }> = [
    { name: '不是对象', raw: 'energy', code: ERROR_CODES.STATE_SHAPE },
    { name: '未知字段', raw: decl({ secret: true }), code: ERROR_CODES.STATE_SHAPE },
    { name: '名字大写', raw: decl({ name: 'Energy' }), code: ERROR_CODES.STATE_NAME },
    { name: '名字含斜杠', raw: decl({ name: 'a/b' }), code: ERROR_CODES.STATE_NAME },
    { name: '名字太长', raw: decl({ name: 'a'.repeat(25) }), code: ERROR_CODES.STATE_NAME },
    { name: '类型未知', raw: decl({ type: 'date' }), code: ERROR_CODES.STATE_TYPE },
    { name: '缺默认值', raw: { name: 'energy', type: 'number' }, code: ERROR_CODES.STATE_DEFAULT },
    { name: '默认值类型不对', raw: decl({ default: '50' }), code: ERROR_CODES.STATE_DEFAULT },
    { name: '默认值越界', raw: decl({ default: 200 }), code: ERROR_CODES.STATE_DEFAULT },
    { name: 'min 不是数字', raw: decl({ min: '0' }), code: ERROR_CODES.STATE_RANGE },
    { name: 'min 大于 max', raw: decl({ min: 10, max: 1 }), code: ERROR_CODES.STATE_RANGE },
    { name: 'boolean 带 min', raw: decl({ type: 'boolean', default: true }), code: ERROR_CODES.STATE_RANGE },
    { name: 'enum 缺 values', raw: decl({ type: 'enum', default: 'calm' }), code: ERROR_CODES.STATE_ENUM },
    {
      name: 'enum 默认值不在 values',
      raw: decl({ type: 'enum', default: 'angry', values: ['calm', 'tired'] }),
      code: ERROR_CODES.STATE_DEFAULT,
    },
    {
      name: '非 enum 带 values',
      raw: decl({ values: ['a'] }),
      code: ERROR_CODES.STATE_ENUM,
    },
    { name: '作用域未知词', raw: decl({ scope: ['pack', 'planet'] }), code: ERROR_CODES.STATE_SCOPE },
    { name: '作用域重复', raw: decl({ scope: ['pack', 'pack'] }), code: ERROR_CODES.STATE_SCOPE },
    { name: '作用域空数组', raw: decl({ scope: [] }), code: ERROR_CODES.STATE_SCOPE },
  ]
  for (const item of cases) {
    assert.ok(read(item.raw).codes.includes(item.code), `${item.name}：应报 ${item.code}`)
  }
})

test('模块内重名被拒绝；不同模块可以同名（命名空间各自独立）', () => {
  const names = new Set<string>()
  assert.equal(readStateDeclaration(decl(), names, 'state[0]').problems.length, 0)
  const duplicate = readStateDeclaration(decl(), names, 'state[1]')
  assert.deepEqual(
    duplicate.problems.map((problem) => problem.code),
    [ERROR_CODES.DUP_STATE_NAME],
  )
  assert.equal(readStateDeclaration(decl(), new Set(), 'state[0]').problems.length, 0)
})

test('整包校验：坏声明让包被拒绝，合法声明进模块清单', () => {
  const bad = run(withState('state:\n  - name: energy\n    type: number\n    default: 50\n    scope: [planet]\n'))
  assert.equal(bad.ok, false)
  assert.ok(codes(bad).includes(ERROR_CODES.STATE_SCOPE))

  const good = run(
    withState(
      [
        'state:',
        '  - name: energy',
        '    type: number',
        '    default: 50',
        '    min: 0',
        '    max: 100',
        '    scope: [pack, session]',
        '    label: 精力',
        '',
      ].join('\n'),
    ),
  )
  assert.equal(good.ok, true, good.ok ? '' : JSON.stringify(good.issues))
  if (!good.ok) return
  assert.equal(good.modules[0]?.state?.length, 1)
  assert.equal(good.modules[0]?.state?.[0]?.name, 'energy')
})

test('读取：number 越界夹取，enum/类型非法退回默认值', () => {
  const energy = read(decl()).declaration!
  assert.deepEqual(resolveStateValue(energy, 120), { value: 100, usedDefault: false })
  assert.deepEqual(resolveStateValue(energy, -5), { value: 0, usedDefault: false })
  assert.deepEqual(resolveStateValue(energy, 'high'), { value: 50, usedDefault: true })
  assert.deepEqual(resolveStateValue(energy, undefined), { value: 50, usedDefault: true })

  const mood = read(
    decl({ name: 'mood', type: 'enum', default: 'calm', min: undefined, max: undefined, values: ['calm', 'tired'] }),
  ).declaration!
  assert.deepEqual(resolveStateValue(mood, 'tired'), { value: 'tired', usedDefault: false })
  assert.deepEqual(resolveStateValue(mood, 'angry'), { value: 'calm', usedDefault: true })
})

test('写入：类型不对拒绝，number 越界夹取并说明', () => {
  const energy = read(decl()).declaration!
  assert.deepEqual(coerceStateValue(energy, 60), { ok: true, value: 60 })
  const clamped = coerceStateValue(energy, 200)
  assert.equal(clamped.ok, true)
  if (clamped.ok) {
    assert.equal(clamped.value, 100)
    assert.match(clamped.note ?? '', /夹到 100/)
  }
  assert.equal(coerceStateValue(energy, 'high').ok, false)
  const mood = read(
    decl({ name: 'mood', type: 'enum', default: 'calm', min: undefined, max: undefined, values: ['calm'] }),
  ).declaration!
  assert.equal(coerceStateValue(mood, 'angry').ok, false)
})

test('作用域推导：默认最小按请求取轴；群声明不套进私聊；纯 pack 是包级', () => {
  const request = {
    pack: 'p',
    location: { kind: 'group' as const, id: 'g1' },
    session: 'sess-1',
    subject: 'u-a',
  }
  const all = read(decl()).declaration!
  const derived = deriveStateScope(all, request)
  assert.deepEqual(derived.missing, [])
  assert.equal(derived.packLevel, false)
  assert.equal(derived.scope.location?.id, 'g1')
  assert.equal(derived.scope.session, 'sess-1')
  assert.equal(derived.scope.subject, 'u-a')

  const packOnly = read(decl({ scope: ['pack'] })).declaration!
  assert.deepEqual(deriveStateScope(packOnly, request), {
    scope: { pack: 'p' },
    packLevel: true,
    missing: [],
  })

  const groupOnly = read(decl({ scope: ['pack', 'group'] })).declaration!
  const privateRequest = { pack: 'p', location: { kind: 'private' as const, id: 'u-a' }, session: 's', subject: 'u-a' }
  const mismatch = deriveStateScope(groupOnly, privateRequest)
  assert.equal(mismatch.scope.location, undefined)

  const sessionOnly = read(decl({ scope: ['pack', 'session'] })).declaration!
  const noSession = deriveStateScope(sessionOnly, { pack: 'p' })
  assert.deepEqual(noSession.missing, ['location', 'session'])
})
