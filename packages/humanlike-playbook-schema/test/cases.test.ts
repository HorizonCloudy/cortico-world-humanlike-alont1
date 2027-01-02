import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
  ERROR_CODES,
  checkTestCases,
  minimalPackFiles,
  validatePack,
} from '../src/index.ts'
import {
  TEST_CASE_FIXTURE_SPECS,
  TEST_CASE_SECTION_SPECS,
  TEST_CASE_TOP_RUNTIME_KEYS,
} from '../src/cases.ts'
import type { ImplementationInfo, PackFile, ValidationResult } from '../src/index.ts'
import type { TestCaseKeySpec } from '../src/cases.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const casesFile = (body: string, rootExtra = ''): PackFile[] =>
  minimalPackFiles().map((file) => {
    if (file.path === 'tests/cases.yaml') return { ...file, text: body }
    if (file.path === 'playbook.yaml' && rootExtra !== '') {
      return { ...file, text: file.text.replace('tests: tests/cases.yaml\n', `tests: tests/cases.yaml\n${rootExtra}`) }
    }
    return file
  })

const codes = (result: ValidationResult): string[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

/** 静态键的合法示例值：按值规则给，未知规则给字符串数组。 */
const sampleValue = (spec: TestCaseKeySpec): unknown => {
  switch (spec.value) {
    case 'trigger-list':
      return ['direct_request']
    case 'channel-list':
      return ['turn_event']
    case 'error-code-list':
      return [ERROR_CODES.REF_MISSING]
    case 'string-list':
      return ['x']
    default:
      return { any: 'shape' }
  }
}

test('合法用例：静态键分段落位，运行时键被记成运行时', () => {
  const check = checkTestCases([
    {
      id: 'full',
      input: { facts: ['direct_request'], disabledModules: ['a'], unauthorizedModules: ['b'] },
      fixture: { preset: 'custom', panel: { 'memory.enabled': true } },
      expect: {
        mounted: ['memory'],
        skipped: ['other'],
        channels: ['turn_event'],
        injected: ['turn_event'],
        injectedText: ['记忆'],
        validationCodes: [ERROR_CODES.REF_MISSING],
      },
      forbid: { mounted: ['ghost'], channels: ['tool_receipt'] },
    },
  ])
  assert.deepEqual(check.issues, [])
  assert.deepEqual(check.ids, ['full'])
  assert.deepEqual(check.runtimeKeys.get('full'), ['preset', 'panel'])
  assert.equal(check.assertionCounts.get('full'), 8)
})

test('每条静态键都能落在自己的段里', () => {
  for (const section of ['input', 'expect', 'forbid'] as const) {
    const specs = TEST_CASE_SECTION_SPECS[section]
    const body = Object.fromEntries(
      specs.filter((spec) => spec.kind === 'static').map((spec) => [spec.key, sampleValue(spec)]),
    )
    const check = checkTestCases([{ id: 'keys', [section]: body }])
    assert.deepEqual(check.issues, [], section)
  }
})

test('每个运行时键都能落在自己的段里，并按词表顺序收集', () => {
  const fixture = Object.fromEntries(TEST_CASE_FIXTURE_SPECS.map((spec) => [spec.key, { any: 'shape' }]))
  const check = checkTestCases([{ id: 'runtime', fixture }])
  assert.deepEqual(check.issues, [])
  assert.deepEqual(check.runtimeKeys.get('runtime'), TEST_CASE_FIXTURE_SPECS.map((spec) => spec.key))
})

test('家族包的顶层运行时键被接受并整条标成运行时', () => {
  const check = checkTestCases([
    {
      id: 'family',
      settings: { modules: { 'memory.enabled': true } },
      grants: ['memory_recall'],
      restart: true,
      uninstall: true,
      input: { text: '在吗', senderKey: 'private:u-a', sender: { openid: 'u-a' }, sessionKey: 's' },
      expect: { preset: 'custom', receiptContains: ['记好了'], stateFiles: ['mind.json'] },
      forbid: { availableTools: ['x'], pendingTools: ['y'], prefixContains: ['z'] },
    },
  ])
  assert.deepEqual(check.issues, [])
  assert.deepEqual(check.runtimeKeys.get('family'), [
    ...TEST_CASE_TOP_RUNTIME_KEYS,
    'text',
    'senderKey',
    'sender',
    'sessionKey',
    'preset',
    'receiptContains',
    'stateFiles',
    'availableTools',
    'pendingTools',
    'prefixContains',
  ])
})

test('未知顶层字段与未知段内键都拒绝', () => {
  const top = checkTestCases([{ id: 'a', bogus: { modules: {} } }])
  assert.equal(top.issues.length, 1)
  assert.match(top.issues[0]?.message ?? '', /未知用例字段：bogus/)
  assert.equal(top.issues[0]?.field, '[0].bogus')

  const inner = checkTestCases([{ id: 'b', expect: { mouted: ['memory'] } }])
  assert.equal(inner.issues.length, 1)
  assert.match(inner.issues[0]?.message ?? '', /expect 不接受键：mouted/)
  assert.equal(inner.issues[0]?.field, '[0].expect.mouted')
  assert.equal(inner.issues[0]?.id, 'b')
})

test('运行时键放在 expect 里也被接受，但整条用例要跳过', () => {
  const check = checkTestCases([{ id: 'c', expect: { preset: 'custom', undo: true } }])
  assert.deepEqual(check.issues, [])
  assert.deepEqual(check.runtimeKeys.get('c'), ['preset', 'undo'])
})

test('id 必填且唯一；重复 id 只记 issue，不进 cases', () => {
  const check = checkTestCases([{ id: 'same' }, { id: 'same' }, {}])
  assert.deepEqual(
    check.issues.map((issue) => issue.code),
    ['duplicate_id', 'shape'],
  )
  assert.deepEqual(check.ids, ['same'])
  assert.deepEqual(check.cases.map((item) => item.id), ['same'])
})

test('legacy 方言只查 id 与重复，不查键与取值', () => {
  const check = checkTestCases(
    [
      { id: 'typo', expect: { mouted: ['memory'] }, settings: { preset: 'custom' } },
      { id: 'typo' },
    ],
    'legacy',
  )
  assert.equal(check.syntax, 'legacy')
  assert.deepEqual(check.issues.map((issue) => issue.code), ['duplicate_id'])
  assert.deepEqual(check.ids, ['typo'])
  assert.deepEqual(check.runtimeKeys.get('typo'), [])
})

test('形状错误：非数组、非对象、段非对象、静态值非字符串数组、未知通道', () => {
  assert.equal(checkTestCases({}).issues[0]?.message, '测试用例必须是数组')
  assert.equal(checkTestCases(['x']).issues[0]?.message, '每个用例必须是对象')
  assert.match(checkTestCases([{ id: 'a', input: 'x' }]).issues[0]?.message ?? '', /input 必须是对象/)
  assert.match(
    checkTestCases([{ id: 'b', expect: { mounted: 'memory' } }]).issues[0]?.message ?? '',
    /expect\.mounted 必须是字符串数组/,
  )
  assert.match(
    checkTestCases([{ id: 'c', expect: { channels: ['carrier_pigeon'] } }]).issues[0]?.message ?? '',
    /未知注入通道：carrier_pigeon/,
  )
})

test('值层面封闭：触发词、错误码、注入通道都必须是词表成员', () => {
  const trigger = checkTestCases([{ id: 't', input: { facts: ['invented_trigger'] } }])
  assert.equal(trigger.issues.length, 1)
  assert.match(trigger.issues[0]?.message ?? '', /未知触发词：invented_trigger/)

  const code = checkTestCases([{ id: 'c', expect: { validationCodes: ['E_MADE_UP'] } }])
  assert.equal(code.issues.length, 1)
  assert.match(code.issues[0]?.message ?? '', /未知错误码：E_MADE_UP/)

  const channel = checkTestCases([{ id: 'h', forbid: { injected: ['carrier_pigeon'] } }])
  assert.equal(channel.issues.length, 1)
  assert.match(channel.issues[0]?.message ?? '', /未知注入通道：carrier_pigeon/)
})

test('空用例文件与只有 id 的用例不算跑过：断言数为 0', () => {
  const empty = checkTestCases([])
  assert.deepEqual(empty.issues, [])
  assert.equal(empty.cases.length, 0)

  const bare = checkTestCases([{ id: 'only-id' }])
  assert.equal(bare.assertionCounts.get('only-id'), 0)
})

test('validatePack：方言来自包根 testsSyntax，缺省是封闭语法', () => {
  const typo = '- id: typo\n  expect: { mouted: [] }\n'
  const closed = validatePack({ files: casesFile(typo) }, { implementations: registry })
  assert.equal(closed.ok, false)
  assert.ok(codes(closed).includes(ERROR_CODES.TESTS_SHAPE))
  if (!closed.ok) assert.equal(closed.issues[0]?.field, '[0].expect.mouted')

  const legacy = validatePack(
    { files: casesFile(typo, 'testsSyntax: legacy\n') },
    { implementations: registry },
  )
  assert.equal(legacy.ok, true, legacy.ok ? '' : JSON.stringify(legacy.issues))
  if (legacy.ok) assert.equal(legacy.playbook.testsSyntax, 'legacy')

  const invalid = validatePack(
    { files: casesFile(typo, 'testsSyntax: loose\n') },
    { implementations: registry },
  )
  assert.equal(invalid.ok, false)
  assert.ok(codes(invalid).includes(ERROR_CODES.ROOT_FIELD))
})

test('validatePack：封闭语法下共享最小样例通过', () => {
  const result = validatePack({ files: minimalPackFiles() }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (result.ok) assert.equal(result.playbook.testsSyntax, 'closed')
})

test('内置包的 cases.yaml 全部通过封闭语法，并被分类为静态或运行时', () => {
  const packsDir = join(
    fileURLToPath(new URL('.', import.meta.url)),
    '..',
    '..',
    'cortico-world-humanlike-remake',
    'packs',
  )
  const packNames = readdirSync(packsDir).filter((name) =>
    readdirSync(join(packsDir, name)).includes('tests'),
  )
  // #117：五个家族包并入默认包后，随壳分发且自带用例的包只剩 humanlike-default。
  assert.ok(packNames.includes('humanlike-default'), `默认包应带用例，实际 ${packNames.join('、')}`)
  assert.ok(packNames.length >= 1, `应至少有一个带用例的内置包，实际 ${packNames.join('、')}`)

  for (const name of packNames) {
    const text = readFileSync(join(packsDir, name, 'tests', 'cases.yaml'), 'utf8')
    const check = checkTestCases(parse(text))
    assert.deepEqual(check.issues, [], `${name}: ${JSON.stringify(check.issues)}`)
    assert.ok(check.cases.length > 0, `${name} 应有用例`)
    for (const item of check.cases) {
      const assertions = check.assertionCounts.get(item.id) ?? 0
      const runtime = check.runtimeKeys.get(item.id) ?? []
      assert.ok(assertions > 0 || runtime.length > 0, `${name}/${item.id} 既没断言也不是运行时`)
      for (const key of runtime) {
        assert.ok(
          key.length > 0,
          `${name}/${item.id} 的运行时键必须有名字`,
        )
      }
    }
  }
})
