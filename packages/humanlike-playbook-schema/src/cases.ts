/**
 * 测试用例语法：一份词表，两种方言。
 *
 * 一个用例是 `{ id, input?, fixture?, expect?, forbid?, …顶层运行时键 }`：
 * - `input` 给规划器的事实（本轮触发词、停用的模块、未授权的模块），以及壳运行时才
 *   解释的文本、发言人、会话、工具调用；
 * - `fixture` 是需要壳的真实状态才能预置的东西（预设、面板值、待处理工具…）；
 * - `expect` 是必须出现的结果，`forbid` 是禁止出现的结果。两者共用同一组断言键；
 * - `settings` / `grants` / `restart` / `uninstall` 是壳运行时的前置或场景。
 *
 * 每个键都登记在下面的表里，并分成两类：
 * - `static`：工坊没有壳也能跑（共享 validatePack 的错误码、共享 planTurn 的规划）；
 * - `runtime`：需要壳的真实状态。工坊不猜语义，把整条用例标成「需要壳运行时」跳过，
 *   并逐条列出键名。
 *
 * 方言（`TestCaseSyntax`）是包自身的属性，来自包根清单的可选字段
 * `testsSyntax: closed | legacy`，不是调用方的开关：
 * - `closed`（默认）：按本文件的词表逐键检查，未知键、未知段、类型不对、值不在词表里都报；
 * - `legacy`：只查 id 必填与唯一。旧包在清单里显式声明它才走这一档。
 *
 * 本文件是纯函数，不读磁盘、不认识宿主类型；壳与工坊用同一份词表。
 */
import { ERROR_CODES, INJECTION_CHANNELS, TRIGGER_VOCABULARY, isTriggerToken } from './constants.ts'
import { isNonEmptyString, isRecord, isStringArray } from './guards.ts'
import type { JsonObject } from './types.ts'

/** 用例语法方言；根清单字段 testsSyntax 只接受这两个值。 */
export const TEST_CASE_SYNTAXES = ['closed', 'legacy'] as const
export type TestCaseSyntax = (typeof TEST_CASE_SYNTAXES)[number]

/** 没有声明 testsSyntax 时的方言：封闭语法。 */
export const DEFAULT_TEST_CASE_SYNTAX: TestCaseSyntax = 'closed'

/** 词表成员判定；根清单校验与调用方共用。 */
export function isTestCaseSyntax(value: unknown): value is TestCaseSyntax {
  return typeof value === 'string' && (TEST_CASE_SYNTAXES as readonly string[]).includes(value)
}

/** 用例允许拥有的段，顺序就是文档与报错里的顺序。 */
export const TEST_CASE_SECTIONS = ['input', 'fixture', 'expect', 'forbid'] as const
export type TestCaseSection = (typeof TEST_CASE_SECTIONS)[number]

/** 键的类别：static = 工坊能跑；runtime = 需要壳的真实状态，整条用例跳过。 */
export type TestCaseKeyClass = 'static' | 'runtime'

/** 静态键取值的检查规则；运行时键一律 `any`（语义由壳解释，工坊不猜）。 */
export type TestCaseValueRule =
  | 'any'
  | 'string-list'
  | 'trigger-list'
  | 'channel-list'
  | 'error-code-list'

export interface TestCaseKeySpec {
  readonly key: string
  /** 词表里的位置；运行时键按它排序后写进回执。 */
  readonly kind: TestCaseKeyClass
  readonly value: TestCaseValueRule
}

const key = (
  name: string,
  kind: TestCaseKeyClass,
  value: TestCaseValueRule = 'any',
): TestCaseKeySpec => ({ key: name, kind, value })

/**
 * `input`：静态事实，以及壳运行时才解释的会话与工具调用。
 * 家族包现有用例用到的 text / senderKey / sender / sessionKey / tool / args 都在这里。
 */
export const TEST_CASE_INPUT_SPECS: readonly TestCaseKeySpec[] = [
  key('facts', 'static', 'trigger-list'),
  key('disabledModules', 'static', 'string-list'),
  key('unauthorizedModules', 'static', 'string-list'),
  key('text', 'runtime'),
  key('senderKey', 'runtime'),
  key('sender', 'runtime'),
  key('sessionKey', 'runtime'),
  key('tool', 'runtime'),
  key('args', 'runtime'),
]

/**
 * `fixture`：需要壳的真实状态。工坊不执行这些键，只把整条用例列为跳过。
 * 家族包现有用例用到的 preset / effective / panel / pendingTools / availableTools /
 * undo / toolsCalled 都在这里。
 */
export const TEST_CASE_FIXTURE_SPECS: readonly TestCaseKeySpec[] = [
  key('preset', 'runtime'),
  key('effective', 'runtime'),
  key('panel', 'runtime'),
  key('pendingTools', 'runtime'),
  key('availableTools', 'runtime'),
  key('undo', 'runtime'),
  key('toolsCalled', 'runtime'),
]

/**
 * `expect` 与 `forbid` 共用的断言键。
 * 静态的是工坊能复算的规划结果与共享错误码；其余要壳的真实状态（工具回执、状态文件、
 * 面板生效值、预览与撤销等），整条用例跳过。
 */
export const TEST_CASE_ASSERT_SPECS: readonly TestCaseKeySpec[] = [
  key('mounted', 'static', 'string-list'),
  key('skipped', 'static', 'string-list'),
  key('channels', 'static', 'channel-list'),
  // 家族包用 injected 表示「实际注入的通道」；与 channels 同一份规划结果。
  key('injected', 'static', 'channel-list'),
  key('injectedText', 'static', 'string-list'),
  key('validationCodes', 'static', 'error-code-list'),
  key('preset', 'runtime'),
  key('effective', 'runtime'),
  key('panel', 'runtime'),
  key('preview', 'runtime'),
  key('undo', 'runtime'),
  key('receiptContains', 'runtime'),
  key('stateFiles', 'runtime'),
  key('stateFilesRemain', 'runtime'),
  key('afterRestartReceiptContains', 'runtime'),
  key('availableTools', 'runtime'),
  key('pendingTools', 'runtime'),
  key('prefixContains', 'runtime'),
]

/** 段 → 完整键表。未知段或未知键都按同一张表拒绝。 */
export const TEST_CASE_SECTION_SPECS: Readonly<
  Record<TestCaseSection, readonly TestCaseKeySpec[]>
> = {
  input: TEST_CASE_INPUT_SPECS,
  fixture: TEST_CASE_FIXTURE_SPECS,
  expect: TEST_CASE_ASSERT_SPECS,
  forbid: TEST_CASE_ASSERT_SPECS,
}

/** 段 → 允许的键名（从完整键表派生，不另抄一份）。 */
export const TEST_CASE_SECTION_KEYS: Readonly<Record<TestCaseSection, readonly string[]>> = {
  input: TEST_CASE_INPUT_SPECS.map((spec) => spec.key),
  fixture: TEST_CASE_FIXTURE_SPECS.map((spec) => spec.key),
  expect: TEST_CASE_ASSERT_SPECS.map((spec) => spec.key),
  forbid: TEST_CASE_ASSERT_SPECS.map((spec) => spec.key),
}

/**
 * 用例顶层除 id 与四个段之外的键：壳运行时的前置与场景。
 * 工坊不看它们的值（壳自己解释），只把整条用例标成需要壳运行时。
 */
export const TEST_CASE_TOP_RUNTIME_KEYS = ['settings', 'grants', 'restart', 'uninstall'] as const
export type TestCaseTopRuntimeKey = (typeof TEST_CASE_TOP_RUNTIME_KEYS)[number]

/** 断言键里需要规划结果的那些：工坊据此决定要不要跑 planTurn。 */
export const TEST_CASE_PLAN_KEYS = [
  'mounted',
  'skipped',
  'channels',
  'injected',
  'injectedText',
] as const

/** 静态断言键：工坊能复算的键（含只对照错误码的 validationCodes）。 */
export const TEST_CASE_STATIC_ASSERT_KEYS: readonly string[] = TEST_CASE_ASSERT_SPECS.filter(
  (spec) => spec.kind === 'static',
).map((spec) => spec.key)

/** `input` 的静态部分，喂给共享 planTurn。 */
export interface StaticInput {
  readonly facts?: readonly string[]
  readonly disabledModules?: readonly string[]
  readonly unauthorizedModules?: readonly string[]
}

/** 形状可读的 input：静态字段有类型，运行时字段原样保留。 */
export interface TestCaseInput extends StaticInput {
  readonly text?: string
  readonly senderKey?: string
  readonly sender?: JsonObject
  readonly sessionKey?: string
  readonly tool?: string
  readonly args?: JsonObject
  readonly [other: string]: unknown
}

/** 形状可读的 expect / forbid：静态断言有类型，运行时键原样保留。 */
export interface TestCaseAssertions {
  readonly mounted?: readonly string[]
  readonly skipped?: readonly string[]
  readonly channels?: readonly string[]
  readonly injected?: readonly string[]
  readonly injectedText?: readonly string[]
  readonly validationCodes?: readonly string[]
  readonly [other: string]: unknown
}

/** 一条形状可读的用例。运行时键的值原样保留，工坊不解释。 */
export interface TestCase {
  readonly id: string
  readonly input?: TestCaseInput
  readonly fixture?: JsonObject
  readonly expect?: TestCaseAssertions
  readonly forbid?: TestCaseAssertions
  readonly [other: string]: unknown
}

export type TestCaseIssueCode = 'shape' | 'duplicate_id'

/** 一条语法错误。field 是形如 `[2].expect.mouted` 的定位串。 */
export interface TestCaseIssue {
  readonly code: TestCaseIssueCode
  readonly index: number
  /** 能读出 id 时带上；id 本身不合法时省略。 */
  readonly id?: string
  readonly field: string
  readonly message: string
}

export interface TestCaseCheck {
  /** 实际使用的方言。 */
  readonly syntax: TestCaseSyntax
  /**
   * 形状可读且 id 唯一的用例（首次出现的 id），不含重复 id 的条目：
   * 重复 id 只记 issue，不重复执行。
   */
  readonly cases: readonly TestCase[]
  /** 去重后的 id，按首次出现顺序。 */
  readonly ids: readonly string[]
  readonly issues: readonly TestCaseIssue[]
  /** 用例 id → 它声明了的运行时键（先顶层，再各段，按词表顺序）。 */
  readonly runtimeKeys: ReadonlyMap<string, readonly string[]>
  /** 用例 id → 断言键数（expect + forbid）。0 表示这条用例什么都没断言。 */
  readonly assertionCounts: ReadonlyMap<string, number>
}

const isSection = (value: string): value is TestCaseSection =>
  (TEST_CASE_SECTIONS as readonly string[]).includes(value)

/** 一个静态值的检查；合法返回 undefined，否则返回原因。 */
function valueProblem(rule: TestCaseValueRule, raw: unknown): string | undefined {
  if (rule === 'any') return undefined
  if (!isStringArray(raw)) return '必须是字符串数组'
  switch (rule) {
    case 'trigger-list': {
      const unknown = raw.filter((token) => !isTriggerToken(token))
      return unknown.length === 0
        ? undefined
        : `未知触发词：${unknown.join('、')}；允许 ${TRIGGER_VOCABULARY.join('、')}`
    }
    case 'channel-list': {
      const unknown = raw.filter(
        (channel) => !(INJECTION_CHANNELS as readonly string[]).includes(channel),
      )
      return unknown.length === 0
        ? undefined
        : `未知注入通道：${unknown.join('、')}；允许 ${INJECTION_CHANNELS.join('、')}`
    }
    case 'error-code-list': {
      const known = new Set<string>(Object.values(ERROR_CODES))
      const unknown = raw.filter((code) => !known.has(code))
      return unknown.length === 0
        ? undefined
        : `未知错误码：${unknown.join('、')}；允许 ${[...known].join('、')}`
    }
    default:
      return undefined
  }
}

/**
 * 检查一份已解析的测试用例文件（YAML/JSON 的数组）。
 * 只做形状、词表与词表内取值，不跑 planTurn、不读包文件内容。
 * `legacy` 只查 id 必填与唯一；`closed`（默认）按完整词表逐键检查。
 */
export function checkTestCases(
  value: unknown,
  syntax: TestCaseSyntax = DEFAULT_TEST_CASE_SYNTAX,
): TestCaseCheck {
  const cases: TestCase[] = []
  const ids: string[] = []
  const seen = new Set<string>()
  const issues: TestCaseIssue[] = []
  const runtimeKeys = new Map<string, readonly string[]>()
  const assertionCounts = new Map<string, number>()

  const add = (
    index: number,
    field: string,
    message: string,
    code: TestCaseIssueCode = 'shape',
    id?: string,
  ): void => {
    issues.push({
      code,
      index,
      field,
      message,
      ...(id === undefined ? {} : { id }),
    })
  }

  const done = (): TestCaseCheck => ({ syntax, cases, ids, issues, runtimeKeys, assertionCounts })

  if (!Array.isArray(value)) {
    add(0, '$', '测试用例必须是数组')
    return done()
  }

  value.forEach((item, index) => {
    const where = `[${index}]`
    if (!isRecord(item)) {
      add(index, where, '每个用例必须是对象')
      return
    }

    const rawId = item['id']
    let id: string | undefined
    if (!isNonEmptyString(rawId)) {
      add(index, `${where}.id`, '每个用例必须有非空 id')
    } else if (seen.has(rawId)) {
      add(index, `${where}.id`, `用例 id 重复：${rawId}`, 'duplicate_id', rawId)
    } else {
      seen.add(rawId)
      ids.push(rawId)
      id = rawId
    }

    // legacy 只查 id：旧包继续按原样加载，不做任何键检查。
    if (syntax === 'legacy') {
      if (id !== undefined) {
        cases.push({ ...item, id })
        runtimeKeys.set(id, [])
        assertionCounts.set(id, 0)
      }
      return
    }

    /* ── closed：顶层键 ─────────────────────────────────────────── */
    for (const name of Object.keys(item)) {
      if (name === 'id' || isSection(name)) continue
      if ((TEST_CASE_TOP_RUNTIME_KEYS as readonly string[]).includes(name)) continue
      add(
        index,
        `${where}.${name}`,
        `未知用例字段：${name}；只允许 id、${TEST_CASE_SECTIONS.join('、')}、${TEST_CASE_TOP_RUNTIME_KEYS.join('、')}`,
        'shape',
        id,
      )
    }

    /* ── closed：四个段的键与取值 ───────────────────────────────── */
    let assertions = 0
    for (const section of TEST_CASE_SECTIONS) {
      if (!Object.hasOwn(item, section)) continue
      const body = item[section]
      const sectionWhere = `${where}.${section}`
      if (!isRecord(body)) {
        add(index, sectionWhere, `${section} 必须是对象`, 'shape', id)
        continue
      }
      const specs = TEST_CASE_SECTION_SPECS[section]
      for (const [name, raw] of Object.entries(body)) {
        const spec = specs.find((candidate) => candidate.key === name)
        if (spec === undefined) {
          add(
            index,
            `${sectionWhere}.${name}`,
            `${section} 不接受键：${name}；允许 ${specs.map((candidate) => candidate.key).join('、')}`,
            'shape',
            id,
          )
          continue
        }
        if (section === 'expect' || section === 'forbid') assertions += 1
        const problem = valueProblem(spec.value, raw)
        if (problem !== undefined) {
          add(index, `${sectionWhere}.${name}`, `${section}.${name} ${problem}`, 'shape', id)
        }
      }
    }

    if (id === undefined) return
    cases.push({ ...item, id })
    assertionCounts.set(id, assertions)

    // 运行时键：先顶层，再按段与词表的顺序；同一条用例里的重复键只记一次。
    const runtime: string[] = []
    const remember = (name: string): void => {
      if (!runtime.includes(name)) runtime.push(name)
    }
    for (const name of TEST_CASE_TOP_RUNTIME_KEYS) {
      if (Object.hasOwn(item, name)) remember(name)
    }
    for (const section of TEST_CASE_SECTIONS) {
      const body = item[section]
      if (!isRecord(body)) continue
      for (const spec of TEST_CASE_SECTION_SPECS[section]) {
        if (spec.kind === 'runtime' && Object.hasOwn(body, spec.key)) remember(spec.key)
      }
    }
    runtimeKeys.set(id, runtime)
  })

  return done()
}
