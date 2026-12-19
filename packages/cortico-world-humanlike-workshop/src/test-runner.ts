/**
 * workshop_test：解释包里的 tests/cases.yaml（共享用例语法），只跑工坊能复算的静态子集。
 *
 * 能跑的（工坊没有壳，但有共享校验器与规划器）：
 * - validatePack 的错误码（expect / forbid 的 validationCodes）；
 * - planTurn 的挂载、跳过、冲突（input.facts / disabledModules / unauthorizedModules）；
 * - 从包文件取挂载模块的注入正文与通道，并给字符数 / 字节数 / 近似 token。
 *
 * 跑不了的（词表里归为 runtime 的键：settings、grants、input.text / sender / tool、
 * fixture、工具回执、状态文件、面板生效值等）：整条用例标成「需要壳运行时」并逐条给
 * id 与键名，不假装跑过。
 *
 * 方言是包自身的属性（根清单 testsSyntax，缺省 closed）：legacy 包只做 id 检查，
 * 工坊把它的用例整体标成跳过并说明原因，不按封闭语法猜。
 *
 * 反例集是独立阶段：带 counterexamples: true 时，无论包作者自己的用例文件缺失、
 * YAML 坏掉还是语法错，都照常跑。
 */
import { parse } from 'yaml'
import {
  BUNDLE_CANCELLED_MESSAGE,
  BYTES_PER_TOKEN,
  DEFAULT_TEST_CASE_SYNTAX,
  TEST_CASE_PLAN_KEYS,
  checkTestCases,
  isRecord,
  planTurn,
  utf8Length,
  validatePack,
} from 'humanlike-playbook-schema'
import type {
  ModuleManifest,
  PackFile,
  TestCase,
  TestCaseCheck,
  TestCaseSyntax,
  TurnFacts,
  ValidationResult,
} from 'humanlike-playbook-schema'
import { COUNTEREXAMPLES } from './counterexamples.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { findFile, packIdentityOf } from './pack-files.ts'

/** 根清单没有声明 tests 时的默认位置。 */
export const DEFAULT_CASES_PATH = 'tests/cases.yaml'

export interface CaseCost {
  readonly chars: number
  readonly bytes: number
  readonly approxTokens: number
}

export type CaseStatus = 'passed' | 'failed' | 'skipped'

export interface CaseResult {
  readonly id: string
  readonly status: CaseStatus
  /** 失败原因（带字段定位）；跳过时为空。 */
  readonly reasons: readonly string[]
  /** 需要壳真实状态的键；只有因运行时键跳过时非空。 */
  readonly runtimeKeys: readonly string[]
  /** 跳过的原因（运行时键或缺方言）；通过 / 失败时不出现。 */
  readonly skipReason?: string
  /** 规划出的冲突组说明；没有规划时不出现。 */
  readonly conflicts: readonly string[]
  /** 挂载模块注入正文的成本；没有规划时不出现。 */
  readonly cost?: CaseCost
}

export interface CounterexampleResult {
  readonly id: string
  readonly why: string
  readonly ok: boolean
  readonly problems: readonly string[]
}

export interface TestRunSummary {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
}

export interface TestRunResult {
  readonly ok: boolean
  /** 从包根清单读到（或校验通过后拿到）的包身份；失败回执也带。 */
  readonly packId?: string
  readonly packVersion?: string
  /** 实际使用的用例方言。 */
  readonly syntax: TestCaseSyntax
  /** 包本身的共享校验错误码（不是用例断言的结论，原样列出）。 */
  readonly validationCodes: readonly string[]
  readonly cases: readonly CaseResult[]
  readonly summary: TestRunSummary
  /** 包级问题：缺用例文件、YAML / 语法错、取消、0 条断言等。 */
  readonly problems: readonly string[]
  readonly counterexamples?: readonly CounterexampleResult[]
}

export interface TestRunOptions {
  /** 同时跑工坊自维护的反例集（独立阶段，不受作者用例文件影响）。 */
  readonly counterexamples?: boolean
  readonly signal?: AbortSignal
}

const measure = (text: string): CaseCost => {
  const bytes = utf8Length(text)
  return { chars: [...text].length, bytes, approxTokens: Math.round(bytes / BYTES_PER_TOKEN) }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((item) => right.has(item))
}

const list = (values: readonly string[]): string => (values.length === 0 ? '（无）' : values.join('、'))

/** 用例文件位置：根清单的 tests 字段优先，否则默认 tests/cases.yaml。 */
function casesPathOf(files: readonly PackFile[]): string {
  const root = findFile(files, 'playbook.yaml')
  if (root === undefined) return DEFAULT_CASES_PATH
  try {
    const doc: unknown = parse(root.text)
    if (isRecord(doc) && typeof doc['tests'] === 'string' && doc['tests'].trim() !== '') {
      return doc['tests']
    }
  } catch {
    // 根清单坏了由共享校验器报；这里只负责找用例文件。
  }
  return DEFAULT_CASES_PATH
}

/** input 里的静态事实；名字保留壳的 TurnFacts 口径。 */
function triggersOf(item: TestCase): TurnFacts {
  const input = item.input ?? {}
  return {
    triggers: new Set(input.facts ?? []),
    disabledModules: new Set(input.disabledModules ?? []),
    unauthorizedModules: new Set(input.unauthorizedModules ?? []),
  }
}

interface Evaluation {
  readonly validation: ValidationResult
  readonly files: readonly PackFile[]
}

/**
 * 一条用例：先断言 validationCodes，再（包合法时）断言规划结果。
 * 用例已由 checkTestCases 按词表检查过，这里不再重复防御形状。
 */
function evaluateCase(
  item: TestCase,
  runtimeKeys: readonly string[],
  assertionCount: number,
  env: Evaluation,
): CaseResult {
  if (runtimeKeys.length > 0) {
    return {
      id: item.id,
      status: 'skipped',
      reasons: [],
      runtimeKeys,
      skipReason: `需要壳运行时：${runtimeKeys.join('、')}（工坊不执行 fixture 与壳状态）`,
      conflicts: [],
    }
  }
  if (assertionCount === 0) {
    return {
      id: item.id,
      status: 'failed',
      reasons: ['0 条断言：没有 expect / forbid 键，不算跑过'],
      runtimeKeys: [],
      conflicts: [],
    }
  }

  const expect = item.expect ?? {}
  const forbid = item.forbid ?? {}
  const reasons: string[] = []
  const conflicts: string[] = []
  let cost: CaseCost | undefined

  const actualCodes: string[] = env.validation.ok
    ? []
    : env.validation.issues.map((issue) => issue.code)
  const expectCodes = expect.validationCodes ?? []
  for (const code of expectCodes) {
    if (!actualCodes.includes(code)) {
      reasons.push(
        `expect.validationCodes：期望错误码 ${code}，实际 ${actualCodes.join('、') || '（校验通过）'}`,
      )
    }
  }
  for (const code of forbid.validationCodes ?? []) {
    if (actualCodes.includes(code)) {
      reasons.push(`forbid.validationCodes：不该出现错误码 ${code}`)
    }
  }
  const needsPlan = TEST_CASE_PLAN_KEYS.some(
    (key) => Object.hasOwn(expect, key) || Object.hasOwn(forbid, key),
  )

  if (needsPlan) {
    if (!env.validation.ok) {
      reasons.push(
        `无法规划：包校验失败（${env.validation.issues.length} 处），先按 validationCodes 修包`,
      )
    } else {
      const plan = planTurn(env.validation.modules, triggersOf(item))
      const byId = new Map(env.validation.modules.map((module) => [module.id, module] as const))
      const mounted = plan.mounted.map((entry) => entry.id)
      const skipped = plan.skipped.map((entry) => entry.id)
      const channels = [...new Set(plan.mounted.flatMap((entry) => entry.channels))]
      const injected = plan.mounted
        .map((entry) => {
          const module = byId.get(entry.id)
          if (module === undefined) return ''
          return (findFile(env.files, module.prompt)?.text ?? '').trim()
        })
        .filter((text) => text !== '')
        .join('\n')
      cost = measure(injected)
      for (const conflict of plan.conflicts) conflicts.push(conflict.message)

      // 集合断言：期望恰好这一组；forbid 是排除。mounted / skipped / channels / injected
      // 共用一张表，键来自共享词表（TEST_CASE_PLAN_KEYS）。
      const actual: Readonly<Record<string, readonly string[]>> = {
        mounted,
        skipped,
        channels,
        injected: channels,
      }
      const detail: Readonly<Record<string, string>> = {
        mounted: list(mounted),
        skipped: list(plan.skipped.map((entry) => `${entry.id}（${entry.reason}）`)),
        channels: list(channels),
        injected: list(channels),
      }
      for (const key of TEST_CASE_PLAN_KEYS) {
        if (key === 'injectedText') continue
        const values = actual[key] ?? []
        const expected = expect[key]
        if (expected !== undefined && !sameSet(expected, values)) {
          reasons.push(
            `expect.${key}：期望恰好 ${list(expected)}，实际 ${detail[key] ?? list(values)}`,
          )
        }
        const forbidden = forbid[key]
        if (forbidden !== undefined) {
          const hit = forbidden.filter((value) => values.includes(value))
          if (hit.length > 0) reasons.push(`forbid.${key}：不该出现 ${list(hit)}`)
        }
      }

      for (const needle of expect.injectedText ?? []) {
        if (!injected.includes(needle)) {
          reasons.push(`expect.injectedText：注入正文里找不到 ${JSON.stringify(needle)}`)
        }
      }
      for (const needle of forbid.injectedText ?? []) {
        if (injected.includes(needle)) {
          reasons.push(`forbid.injectedText：注入正文里出现了 ${JSON.stringify(needle)}`)
        }
      }
    }
  }

  // forbid 不能抵消包本身的错误：没有 expect.validationCodes 的用例必须看到包校验失败。
  // 放在最后：规划失败（若有）才是更具体的根因。
  if (!env.validation.ok && expectCodes.length === 0) {
    reasons.push(
      `包校验失败（${actualCodes.join('、')}）：用例没有 expect.validationCodes，forbid 不能抵消包本身的错误`,
    )
  }

  return {
    id: item.id,
    status: reasons.length === 0 ? 'passed' : 'failed',
    reasons,
    runtimeKeys: [],
    conflicts,
    ...(cost === undefined ? {} : { cost }),
  }
}

function summaryOf(cases: readonly CaseResult[]): TestRunSummary {
  return {
    total: cases.length,
    passed: cases.filter((item) => item.status === 'passed').length,
    failed: cases.filter((item) => item.status === 'failed').length,
    skipped: cases.filter((item) => item.status === 'skipped').length,
  }
}

/**
 * 用例引用的模块 id 必须真的在包里：mounted / skipped 写错名字时，
 * 规划断言会变成永远不成立的噪声，这里直接当包级问题报出来并定位到用例 id。
 */
function referenceProblems(
  check: TestCaseCheck,
  modules: readonly ModuleManifest[],
): string[] {
  const known = new Set(modules.map((module) => module.id))
  const problems: string[] = []
  for (const item of check.cases) {
    for (const section of ['expect', 'forbid'] as const) {
      const body = item[section]
      if (body === undefined) continue
      for (const key of ['mounted', 'skipped'] as const) {
        for (const moduleId of body[key] ?? []) {
          if (!known.has(moduleId)) {
            problems.push(
              `用例 ${item.id} 的 ${section}.${key} 引用了包内不存在的模块：${moduleId}（包内：${[...known].join('、') || '无'}）`,
            )
          }
        }
      }
    }
  }
  return problems
}

/**
 * 跑一个包的测试用例文件。纯函数：不读磁盘，文件集合由调用方给。
 * 同一个输入永远得到同一个结果：方言来自包根清单，没有任何调用点开关。
 */
export function runPackTests(
  files: readonly PackFile[],
  options: TestRunOptions = {},
): TestRunResult {
  const problems: string[] = []
  const identity = packIdentityOf(files)
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const validationCodes = validation.ok ? [] : validation.issues.map((issue) => issue.code)
  const syntax: TestCaseSyntax = validation.ok
    ? (validation.playbook.testsSyntax ?? DEFAULT_TEST_CASE_SYNTAX)
    : (identity.testsSyntax ?? DEFAULT_TEST_CASE_SYNTAX)
  const packInfo = validation.ok
    ? { packId: validation.playbook.id, packVersion: validation.playbook.version }
    : {
        ...(identity.id === undefined ? {} : { packId: identity.id }),
        ...(identity.version === undefined ? {} : { packVersion: identity.version }),
      }

  // 反例集是独立阶段：先跑，后面任何提前返回都带着它。
  const counterexamples = options.counterexamples === true ? runCounterexamples() : undefined
  const counterexamplesOk = counterexamples?.every((item) => item.ok) ?? true

  const finish = (
    cases: readonly CaseResult[],
    problemsToReport: readonly string[] = problems,
  ): TestRunResult => {
    const summary = summaryOf(cases)
    return {
      ok: problemsToReport.length === 0 && summary.failed === 0 && counterexamplesOk,
      ...packInfo,
      syntax,
      validationCodes,
      cases,
      summary,
      problems: problemsToReport,
      ...(counterexamples === undefined ? {} : { counterexamples }),
    }
  }

  if (options.signal?.aborted) {
    return finish([], [BUNDLE_CANCELLED_MESSAGE])
  }

  const casesPath = casesPathOf(files)
  const casesFile = findFile(files, casesPath)
  if (casesFile === undefined) {
    return finish([], [
      `包里没有测试用例文件：${casesPath}（在 playbook.yaml 的 tests 里声明，或用默认的 ${DEFAULT_CASES_PATH}）`,
    ])
  }

  let parsed: unknown
  try {
    parsed = parse(casesFile.text)
  } catch (error) {
    return finish([], [
      `测试用例文件不是合法 YAML：${error instanceof Error ? error.message : String(error)}`,
    ])
  }

  const check = checkTestCases(parsed, syntax)
  if (check.issues.length > 0) {
    for (const issue of check.issues) {
      const label = issue.id ?? `[${issue.index}]`
      problems.push(`用例 ${label} 的 ${issue.field}：${issue.message}`)
    }
    return finish([])
  }

  if (check.cases.length === 0) {
    return finish([], ['0 条断言：用例文件是空的（没有任何用例）'])
  }

  // 引用检查只在包合法时做：模块表来自校验结果。
  if (validation.ok) {
    problems.push(...referenceProblems(check, validation.modules))
  }

  if (syntax === 'legacy') {
    const cases = check.cases.map((item): CaseResult => ({
      id: item.id,
      status: 'skipped',
      reasons: [],
      runtimeKeys: [],
      skipReason:
        '包声明 testsSyntax: legacy：工坊测试运行器只解释封闭语法；把根清单改成 testsSyntax: closed 再跑',
      conflicts: [],
    }))
    return finish(cases)
  }

  const cases: CaseResult[] = []
  for (const item of check.cases) {
    if (options.signal?.aborted) {
      problems.push(BUNDLE_CANCELLED_MESSAGE)
      break
    }
    cases.push(
      evaluateCase(
        item,
        check.runtimeKeys.get(item.id) ?? [],
        check.assertionCounts.get(item.id) ?? 0,
        { validation, files },
      ),
    )
  }

  // 包本身不合法、又没有一条用例用 expect.validationCodes 接住：整轮是绿的会误导人。
  const assertsCodes = check.cases.some((item) => (item.expect?.validationCodes ?? []).length > 0)
  if (!validation.ok && !assertsCodes) {
    problems.push(
      `包校验失败（${validationCodes.join('、')}），但没有用例断言 validationCodes（forbid 不算）；先修包，或加一条 expect.validationCodes 的用例`,
    )
  }

  return finish(cases)
}

/**
 * 跑工坊反例集。每个坏包用同一套运行器跑，再对照它声明的预期；
 * 不符就标成运行器 bug（不是包作者的问题）。
 */
export function runCounterexamples(): CounterexampleResult[] {
  return COUNTEREXAMPLES.map((item) => {
    const problems: string[] = []
    const validation = validatePack(
      { files: item.files },
      { implementations: WORKSHOP_IMPLEMENTATIONS },
    )
    const codes: string[] = validation.ok ? [] : validation.issues.map((issue) => issue.code)
    for (const code of item.expect.codes) {
      if (!codes.includes(code)) {
        problems.push(`期望共享错误码 ${code}，实际 ${codes.join('、') || '（校验通过）'}`)
      }
    }

    const run = runPackTests(item.files)
    const failed = run.cases.filter((entry) => entry.status === 'failed').map((entry) => entry.id)
    const skipped = run.cases.filter((entry) => entry.status === 'skipped').map((entry) => entry.id)
    const expectedFailed = [...(item.expect.caseFailures ?? [])]
    const expectedSkipped = [...(item.expect.caseSkips ?? [])]
    if (!sameSet(failed, expectedFailed)) {
      problems.push(`期望失败用例 ${list(expectedFailed)}，实际 ${list(failed)}`)
    }
    if (!sameSet(skipped, expectedSkipped)) {
      problems.push(`期望跳过用例 ${list(expectedSkipped)}，实际 ${list(skipped)}`)
    }
    const expectProblems = item.expect.problems ?? false
    if (expectProblems !== (run.problems.length > 0)) {
      problems.push(
        expectProblems
          ? '期望运行器报出包级问题，实际没有'
          : `不该有包级问题：${run.problems.join('；')}`,
      )
    }

    return { id: item.id, why: item.why, ok: problems.length === 0, problems }
  })
}

/** 把运行结果排版成工具回传文本。 */
export function renderTestRun(result: TestRunResult): string {
  const lines: string[] = []
  const head =
    result.packId === undefined
      ? '测试运行：包身份不可读'
      : `测试运行：包 ${result.packId}@${result.packVersion ?? '未知版本'}`
  lines.push(
    `${head}；用例语法 ${result.syntax}；用例 ${result.summary.total} 条（通过 ${result.summary.passed} / 失败 ${result.summary.failed} / 跳过 ${result.summary.skipped}）`,
  )
  lines.push(
    result.validationCodes.length === 0
      ? '包校验：通过'
      : `包校验：失败（${result.validationCodes.join('、')}）`,
  )

  if (result.problems.length > 0) {
    lines.push('', '包级问题：')
    for (const problem of result.problems) lines.push(`- ${problem}`)
  }

  if (result.cases.length > 0) {
    lines.push('', '用例：')
    for (const item of result.cases) {
      const mark = item.status === 'passed' ? '通过' : item.status === 'failed' ? '失败' : '跳过'
      lines.push(`- ${mark} ${item.id}`)
      if (item.status === 'skipped' && item.skipReason !== undefined) {
        lines.push(`    ${item.skipReason}`)
      }
      for (const reason of item.reasons) lines.push(`    ${reason}`)
      for (const conflict of item.conflicts) lines.push(`    冲突：${conflict}`)
      if (item.cost !== undefined) {
        lines.push(
          `    成本：${item.cost.chars} 字符 / ${item.cost.bytes} 字节 ≈ ${item.cost.approxTokens} tokens`,
        )
      }
    }
  }

  if (result.counterexamples !== undefined) {
    lines.push('', `反例集（工坊自维护，独立于包作者自测）：${result.counterexamples.length} 个`)
    for (const item of result.counterexamples) {
      lines.push(`- ${item.ok ? '通过' : '运行器 bug'} ${item.id}：${item.why}`)
      for (const problem of item.problems) lines.push(`    ${problem}`)
    }
  }

  if (result.summary.total > 0 && result.summary.skipped === result.summary.total) {
    lines.push('', '说明：全部用例都跳过，没有静态用例真正跑过。')
  }

  lines.push('', result.ok ? '结论：通过。' : '结论：失败。')
  return lines.join('\n')
}
