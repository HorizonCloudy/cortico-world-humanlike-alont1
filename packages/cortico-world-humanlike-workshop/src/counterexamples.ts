/**
 * 工坊自维护的反例集：一组坏包，独立于包作者自己的 tests/cases.yaml。
 *
 * 用途是给运行器本身做黑盒对照：每个坏包声明「共享校验器必须报哪些码」「哪些用例必须
 * 失败」「哪些必须跳过」「是否必须有包级问题」。workshop_test 带 counterexamples: true
 * 时逐个跑一遍，任何一条与声明不符，说明的是运行器的判断坏了，不是包作者写错了。
 *
 * 这些坏包只作为数据放在源码里：不读磁盘、不 import / eval 包内任何内容。
 */
import type { PackFile } from 'humanlike-playbook-schema'

/** 一个反例必须满足的全部预期；不是四组分散的可选字段。 */
export interface CounterexampleExpect {
  /** 共享校验器必须报出的错误码（每一个都要出现）。 */
  readonly codes: readonly string[]
  /** 运行器必须判失败的用例 id（恰好这一组）。 */
  readonly caseFailures?: readonly string[]
  /** 运行器必须判跳过的用例 id（恰好这一组）。 */
  readonly caseSkips?: readonly string[]
  /** 运行器是否必须报出包级问题（语法错、缺文件等）。 */
  readonly problems?: boolean
}

export interface Counterexample {
  readonly id: string
  readonly why: string
  readonly files: readonly PackFile[]
  readonly expect: CounterexampleExpect
}

interface ToolSpec {
  readonly id: string
  readonly implementation: string
  readonly permissions: readonly string[]
}

interface ModuleSpec {
  readonly when?: readonly string[]
  readonly tools?: readonly ToolSpec[]
}

/**
 * 模块声明由结构化字段拼出，不做字符串替换：
 * 替换没发生（原文变了）时会静默生成一个不是反例的包，正是要避免的。
 */
function moduleYaml(spec: ModuleSpec = {}): string {
  const lines = [
    'id: memory',
    `when: [${(spec.when ?? ['always']).join(', ')}]`,
    'unless: []',
    'inject: [turn_event]',
    'priority: 10',
    'prompt: modules/memory/prompt.md',
  ]
  const tools = spec.tools ?? []
  if (tools.length === 0) {
    lines.push('tools: []')
  } else {
    lines.push('tools:')
    for (const tool of tools) {
      lines.push(
        `  - id: ${tool.id}`,
        `    implementation: ${tool.implementation}`,
        `    permissions: [${tool.permissions.join(', ')}]`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}

interface CounterexamplePackOptions {
  readonly cases: string
  readonly module?: ModuleSpec
}

/** 一个最小包：根清单、一个模块与提示词、给定的用例文件。 */
function pack(options: CounterexamplePackOptions): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: counterexample',
        "version: '0.1.0'",
        'schemaVersion: 1',
        'hostApi: 6',
        'modules: [modules/memory/module.yaml]',
        'tests: tests/cases.yaml',
        '',
      ].join('\n'),
    },
    { path: 'modules/memory/module.yaml', text: moduleYaml(options.module) },
    { path: 'modules/memory/prompt.md', text: '记忆正文：先读后写。\n' },
    { path: 'tests/cases.yaml', text: options.cases },
  ]
}

export const COUNTEREXAMPLES: readonly Counterexample[] = [
  {
    id: 'unknown-implementation',
    why: '工具绑定了共享预审表里没有的实现：运行器要能把 E_UNKNOWN_IMPL 交给 validationCodes。',
    files: pack({
      module: {
        tools: [{ id: 'recall', implementation: 'builtin.ghost', permissions: [] }],
      },
      cases: '- id: reports-unknown-impl\n  expect: {validationCodes: [E_UNKNOWN_IMPL]}\n',
    }),
    expect: { codes: ['E_UNKNOWN_IMPL'] },
  },
  {
    id: 'missing-permission',
    why: '实现要求的权限没声明：运行器不能把共享校验器的拒绝吞掉。',
    files: pack({
      module: {
        tools: [
          { id: 'recall', implementation: 'builtin.memory_recall', permissions: [] },
        ],
      },
      cases: '- id: reports-missing-permission\n  expect: {validationCodes: [E_PERMISSION_MISSING]}\n',
    }),
    expect: { codes: ['E_PERMISSION_MISSING'] },
  },
  {
    id: 'unknown-trigger',
    why: '模块写了词表外的触发词：运行器要报 E_TRIGGER_UNKNOWN，而不是静默不挂载。',
    files: pack({
      module: { when: ['invented_trigger'] },
      cases: '- id: reports-unknown-trigger\n  expect: {validationCodes: [E_TRIGGER_UNKNOWN]}\n',
    }),
    expect: { codes: ['E_TRIGGER_UNKNOWN'] },
  },
  {
    id: 'case-key-typo',
    why: '用例键刻意拼错（mouted 是 mounted 的错写示例）：封闭语法必须拒绝，不能当成没写。',
    files: pack({
      cases: '- id: typo\n  expect: {mouted: [memory]}\n',
    }),
    expect: { codes: ['E_TESTS_SHAPE'], problems: true },
  },
  {
    id: 'case-fails-on-purpose',
    why: '一条故意写错的断言必须被判失败并定位到 id，同时不影响另一条通过的用例。',
    files: pack({
      cases: [
        '- id: must-fail',
        '  input: {facts: [always]}',
        '  expect: {mounted: [ghost]}',
        '- id: still-passes',
        '  input: {facts: [always]}',
        '  expect: {mounted: [memory], channels: [turn_event], injectedText: [记忆正文]}',
        '',
      ].join('\n'),
    }),
    // ghost 不是包内模块：运行器既判该用例失败，也报一条包级问题（引用层面封闭）。
    expect: { codes: [], caseFailures: ['must-fail'], problems: true },
  },
  {
    id: 'runtime-key-skipped',
    why: 'fixture 键需要壳的真实状态：运行器必须跳过并说明，不能假装跑过。',
    files: pack({
      cases: '- id: needs-shell\n  fixture: {preset: custom, panel: {memory.enabled: true}}\n',
    }),
    expect: { codes: [], caseSkips: ['needs-shell'] },
  },
  {
    id: 'duplicate-case-id',
    why: '用例 id 重复：共享校验器与运行器都要拒绝。',
    files: pack({
      cases: [
        '- id: same',
        '  expect: {mounted: [memory]}',
        '- id: same',
        '  expect: {mounted: [memory]}',
        '',
      ].join('\n'),
    }),
    expect: { codes: ['E_DUP_TEST_ID'], problems: true },
  },
]
