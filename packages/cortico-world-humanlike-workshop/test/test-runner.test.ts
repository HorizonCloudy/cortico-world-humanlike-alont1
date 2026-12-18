/**
 * workshop_test 的纯逻辑测试：封闭语法、静态子集、运行时跳过、失败定位、反例集。
 * 全部用合成包，不读磁盘、不执行包内代码。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PackFile } from 'humanlike-playbook-schema'
import { renderTestRun, runCounterexamples, runPackTests } from '../src/index.ts'

const ALPHA = [
  'id: alpha',
  'when: [direct_request]',
  'unless: []',
  'inject: [turn_event]',
  'priority: 10',
  'prompt: modules/alpha/prompt.md',
  'enabledBy: alpha.enabled',
  'tools: []',
  '',
].join('\n')

const BETA = [
  'id: beta',
  'when: [always]',
  'unless: []',
  'inject: [static_prefix]',
  'priority: 5',
  'prompt: modules/beta/prompt.md',
  'tools: []',
  '',
].join('\n')

const GAMMA = [
  'id: gamma',
  'when: [scene_group]',
  'unless: []',
  'inject: [turn_event, tool_receipt]',
  'prompt: modules/gamma/prompt.md',
  'tools:',
  '  - id: gamma_tool',
  '    implementation: builtin.local_dictionary',
  '    permissions: [dictionary.read_current_session]',
  '',
].join('\n')

const PANEL = [
  'alpha.enabled:',
  '  type: boolean',
  '  default: true',
  '  label: 启用 alpha',
  '  description: 关闭后 alpha 不挂载',
  '  storage: 工坊测试',
  '  privacy: 不读聊天以外的数据',
  '  recover: 重新打开即可',
  '',
].join('\n')

/** 三模块、一个面板的合成包；cases 决定测试用例文件。 */
function packFiles(
  cases: string,
  overrides: { gamma?: string; beta?: string; rootExtra?: string } = {},
): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: runner-pack',
        "version: '0.1.0'",
        'schemaVersion: 1',
        'hostApi: 6',
        'modules: [modules/alpha/module.yaml, modules/beta/module.yaml, modules/gamma/module.yaml]',
        'panel: panel/fields.yaml',
        'tests: tests/cases.yaml',
        ...(overrides.rootExtra === undefined ? [] : [overrides.rootExtra]),
        '',
      ].join('\n'),
    },
    { path: 'modules/alpha/module.yaml', text: ALPHA },
    { path: 'modules/beta/module.yaml', text: overrides.beta ?? BETA },
    { path: 'modules/gamma/module.yaml', text: overrides.gamma ?? GAMMA },
    { path: 'modules/alpha/prompt.md', text: '阿尔法标记：只在被直接请求时出现。\n' },
    { path: 'modules/beta/prompt.md', text: '贝塔标记：总是出现。\n' },
    { path: 'modules/gamma/prompt.md', text: '伽马标记：群里才出现。\n' },
    { path: 'panel/fields.yaml', text: PANEL },
    { path: 'tests/cases.yaml', text: cases },
  ]
}

const VALID_CASES = [
  '- id: direct-request',
  '  input: {facts: [direct_request]}',
  '  expect: {mounted: [alpha, beta], channels: [turn_event, static_prefix]}',
  '  forbid: {mounted: [gamma]}',
  '- id: group',
  '  input: {facts: [scene_group]}',
  '  expect: {mounted: [beta, gamma], channels: [static_prefix, turn_event, tool_receipt], injectedText: [伽马标记]}',
  '',
].join('\n')

test('合法用例全部通过，并给出注入成本', () => {
  const result = runPackTests(packFiles(VALID_CASES))
  assert.equal(result.ok, true, renderTestRun(result))
  assert.deepEqual(result.summary, { total: 2, passed: 2, failed: 0, skipped: 0 })
  assert.ok(result.cases.every((item) => item.status === 'passed'))
  const first = result.cases[0]
  assert.ok(first?.cost !== undefined && first.cost.bytes > 0 && first.cost.approxTokens > 0)
})

test('每条静态键都真正跑过（一条用例一个键）', () => {
  const cases = [
    '- id: k-facts',
    '  input: {facts: [direct_request]}',
    '  expect: {mounted: [alpha, beta]}',
    '- id: k-disabled',
    '  input: {facts: [direct_request, scene_group], disabledModules: [alpha]}',
    '  expect: {skipped: [alpha]}',
    '- id: k-unauthorized',
    '  input: {facts: [direct_request, scene_group], unauthorizedModules: [alpha]}',
    '  expect: {skipped: [alpha]}',
    '- id: k-mounted',
    '  input: {facts: [direct_request]}',
    '  expect: {mounted: [alpha, beta]}',
    '- id: k-skipped',
    '  input: {facts: [direct_request]}',
    '  expect: {skipped: [gamma]}',
    '- id: k-channels',
    '  input: {facts: [direct_request]}',
    '  expect: {channels: [static_prefix, turn_event]}',
    '- id: k-injected-text',
    '  input: {facts: [direct_request]}',
    '  expect: {injectedText: [阿尔法标记, 贝塔标记]}',
    '- id: k-validation-codes',
    '  forbid: {validationCodes: [E_UNKNOWN_IMPL, E_TRIGGER_UNKNOWN]}',
    '',
  ].join('\n')
  const result = runPackTests(packFiles(cases))
  assert.equal(result.ok, true, renderTestRun(result))
  assert.equal(result.summary.passed, 8)
  assert.deepEqual(
    result.cases.map((item) => item.id),
    ['k-facts', 'k-disabled', 'k-unauthorized', 'k-mounted', 'k-skipped', 'k-channels', 'k-injected-text', 'k-validation-codes'],
  )
})

test('未知键：拒绝并定位到用例 id 与字段', () => {
  const result = runPackTests(packFiles('- id: typo\n  expect: {mouted: []}\n'))
  assert.equal(result.ok, false)
  assert.equal(result.cases.length, 0)
  assert.equal(result.problems.length, 1)
  assert.match(result.problems[0] ?? '', /typo/)
  assert.match(result.problems[0] ?? '', /\[0\]\.expect\.mouted/)
})

test('运行时键：整条用例跳过，逐条给 id 与原因，不假装跑过', () => {
  const result = runPackTests(
    packFiles('- id: needs-shell\n  fixture: {preset: custom, panel: {alpha.enabled: true}}\n'),
  )
  assert.equal(result.ok, true, renderTestRun(result))
  const item = result.cases[0]
  assert.equal(item?.status, 'skipped')
  assert.deepEqual(item?.runtimeKeys, ['preset', 'panel'])
  const text = renderTestRun(result)
  assert.match(text, /跳过 needs-shell/)
  assert.match(text, /需要壳运行时：preset、panel/)
  assert.match(text, /全部用例都跳过/)
})

test('失败：定位到 id 与字段，并列出期望与实际', () => {
  const result = runPackTests(
    packFiles('- id: wrong-mount\n  input: {facts: [direct_request]}\n  expect: {mounted: [ghost]}\n'),
  )
  assert.equal(result.ok, false)
  const item = result.cases[0]
  assert.equal(item?.id, 'wrong-mount')
  assert.equal(item?.status, 'failed')
  assert.match(item?.reasons[0] ?? '', /^expect\.mounted：/)
  assert.match(item?.reasons[0] ?? '', /ghost/)
  assert.match(renderTestRun(result), /失败 wrong-mount/)
})

test('坏包：错误码可被断言；没有断言时整轮判失败', () => {
  const bad = packFiles(
    '- id: sees-trigger-error\n  expect: {validationCodes: [E_TRIGGER_UNKNOWN]}\n',
    { gamma: GAMMA.replace('when: [scene_group]', 'when: [invented_trigger]') },
  )
  const asserted = runPackTests(bad)
  assert.equal(asserted.ok, true, renderTestRun(asserted))
  assert.ok(asserted.validationCodes.includes('E_TRIGGER_UNKNOWN'))

  const unchecked = runPackTests(
    packFiles('- id: no-assertion\n', {
      gamma: GAMMA.replace('when: [scene_group]', 'when: [invented_trigger]'),
    }),
  )
  assert.equal(unchecked.ok, false)
  assert.match(unchecked.problems[0] ?? '', /没有用例断言 validationCodes/)
})

test('坏包：期望规划结果的用例明确报「无法规划」', () => {
  const result = runPackTests(
    packFiles('- id: wants-plan\n  expect: {mounted: [gamma]}\n', {
      gamma: GAMMA.replace('when: [scene_group]', 'when: [invented_trigger]'),
    }),
  )
  const item = result.cases[0]
  assert.equal(item?.status, 'failed')
  assert.match(item?.reasons[0] ?? '', /无法规划/)
})

test('缺用例文件、重复 id、坏 YAML 都带包级问题', () => {
  const missing = packFiles('')
    .filter((file) => file.path !== 'tests/cases.yaml')
    .map((file) =>
      file.path === 'playbook.yaml'
        ? { ...file, text: file.text.replace('tests: tests/cases.yaml\n', '') }
        : file,
    )
  const noFile = runPackTests(missing)
  assert.equal(noFile.ok, false)
  assert.match(noFile.problems[0] ?? '', /没有测试用例文件/)

  const duplicate = runPackTests(
    packFiles('- id: same\n  expect: {mounted: [alpha]}\n- id: same\n  expect: {mounted: [alpha]}\n'),
  )
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.problems[0] ?? '', /用例 id 重复/)

  const broken = runPackTests(packFiles('- id: [unclosed\n'))
  assert.equal(broken.ok, false)
  assert.match(broken.problems[0] ?? '', /不是合法 YAML/)
})

test('方言是包自身的属性：legacy 包不被封闭语法判错，整体跳过并说明', () => {
  const cases = '- id: typo\n  expect: {mouted: []}\n'
  const closed = runPackTests(packFiles(cases))
  assert.equal(closed.ok, false)
  assert.equal(closed.syntax, 'closed')
  assert.match(closed.problems[0] ?? '', /expect 不接受键：mouted/)

  const legacy = runPackTests(packFiles(cases, { rootExtra: 'testsSyntax: legacy' }))
  assert.equal(legacy.syntax, 'legacy')
  assert.equal(legacy.problems.length, 0, legacy.problems.join('；'))
  assert.equal(legacy.cases[0]?.status, 'skipped')
  assert.match(legacy.cases[0]?.skipReason ?? '', /testsSyntax: legacy/)

  const invalid = runPackTests(packFiles(cases, { rootExtra: 'testsSyntax: loose' }))
  assert.ok(invalid.validationCodes.includes('E_ROOT_FIELD'))
})

test('反例集是独立阶段：作者用例坏掉时照常跑', () => {
  const broken = runPackTests(packFiles('- id: [unclosed\n'), { counterexamples: true })
  assert.equal(broken.ok, false)
  assert.match(broken.problems[0] ?? '', /不是合法 YAML/)
  assert.ok(broken.counterexamples !== undefined && broken.counterexamples.length > 0)
  for (const item of broken.counterexamples ?? []) {
    assert.equal(item.ok, true, `${item.id}: ${item.problems.join('；')}`)
  }
})

test('forbid.validationCodes 不能掩盖坏包', () => {
  const bad = packFiles(
    '- id: only-forbid\n  forbid: {validationCodes: [E_UNKNOWN_IMPL]}\n',
    { gamma: GAMMA.replace('when: [scene_group]', 'when: [invented_trigger]') },
  )
  const result = runPackTests(bad)
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => /包校验失败/.test(problem)))
  assert.equal(result.cases[0]?.status, 'failed')
  assert.match(result.cases[0]?.reasons.join('；') ?? '', /forbid 不能抵消/)
})

test('0 条断言：只有 id 的用例判失败，空用例文件给包级问题', () => {
  const bare = runPackTests(packFiles('- id: only-id\n'))
  assert.equal(bare.ok, false)
  assert.equal(bare.cases[0]?.status, 'failed')
  assert.match(bare.cases[0]?.reasons[0] ?? '', /0 条断言/)

  const empty = runPackTests(packFiles('[]\n'))
  assert.equal(empty.ok, false)
  assert.match(empty.problems[0] ?? '', /0 条断言/)
})

test('引用层面封闭：mounted / skipped 必须是包内模块 id', () => {
  const result = runPackTests(packFiles('- id: ghost\n  expect: {mounted: [ghost]}\n'))
  assert.equal(result.ok, false)
  assert.ok(
    result.problems.some(
      (problem) => problem.includes('不存在的模块') && problem.includes('ghost'),
    ),
  )

  const known = runPackTests(
    packFiles('- id: known\n  input: {facts: [direct_request]}\n  expect: {mounted: [alpha, beta]}\n'),
  )
  assert.equal(known.ok, true, known.problems.join('；'))
})

test('失败回执带包身份：根清单读得到就写 id@version', () => {
  const bad = packFiles('- id: no-assert\n', {
    gamma: GAMMA.replace('when: [scene_group]', 'when: [invented_trigger]'),
  })
  const text = renderTestRun(runPackTests(bad))
  assert.match(text, /测试运行：包 runner-pack@0\.1\.0/)

  const noRoot = runPackTests([{ path: 'tests/cases.yaml', text: '- id: x\n' }])
  assert.match(renderTestRun(noRoot), /包身份不可读/)
})

test('反例集：工坊自维护的坏包全部符合预期', () => {
  const result = runPackTests(packFiles(VALID_CASES), { counterexamples: true })
  assert.equal(result.ok, true, renderTestRun(result))
  assert.ok(result.counterexamples !== undefined && result.counterexamples.length >= 5)
  for (const item of result.counterexamples ?? []) {
    assert.equal(item.ok, true, `${item.id}: ${item.problems.join('；')}`)
  }
  assert.deepEqual(
    runCounterexamples().filter((item) => !item.ok),
    [],
  )
})
