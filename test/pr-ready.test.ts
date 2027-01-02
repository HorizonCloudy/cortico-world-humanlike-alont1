import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { repoRoot } from './helpers/git-fixture.ts'

interface Pr {
  number: number
  state: string
  isDraft: boolean
  mergeable: string
  url: string
  headRefOid: string
  statusCheckRollup: Array<Record<string, string>>
}

interface ThreadPage {
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          nodes: Array<{ isResolved: boolean; isOutdated: boolean }>
          pageInfo: { hasNextPage: boolean; endCursor: string | null }
        }
      }
    }
  }
}

const script = join(repoRoot, 'scripts', 'pr-ready.mjs')
const { evaluate, confirmHead, runPrReady, parseArgs } = (await import(pathToFileURL(script).href)) as {
  evaluate: (
    pr: Pr,
    options?: { maxPages?: number; gh?: (args: string[], options?: Record<string, unknown>) => unknown },
  ) => { ready: boolean; reasons: string[]; threads: { total: number; outdated: number; complete: boolean; pages: number } }
  confirmHead: (
    pr: Pr,
    runGh?: (args: string[], options?: Record<string, unknown>) => unknown,
  ) => { ok: boolean; evaluated: string | null; current: string | null }
  runPrReady: (
    options: { pr?: number | null; merge: boolean; yes: boolean },
    runGh?: (args: string[], options?: Record<string, unknown>) => unknown,
  ) => number
  parseArgs: (argv: string[]) => { pr?: number; merge: boolean; yes: boolean; help: boolean }
}

const HEAD = 'aaa111'

function basePr(overrides: Partial<Pr> = {}): Pr {
  return {
    number: 87,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    url: 'https://github.com/org/repo/pull/87',
    headRefOid: HEAD,
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'CodeRabbit', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ],
    ...overrides,
  }
}

function page(
  nodes: Array<{ isResolved: boolean; isOutdated: boolean }>,
  hasNextPage: boolean,
  endCursor: string | null,
): ThreadPage {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } },
        },
      },
    },
  }
}

function capture<T>(fn: () => T): { value: T; out: string } {
  const lines: string[] = []
  const log = console.log
  console.log = (...args: unknown[]) => lines.push(args.join(' '))
  try {
    return { value: fn(), out: lines.join('\n') }
  } finally {
    console.log = log
  }
}

function makeStub(options: {
  pr?: Pr
  headViews?: string[]
  pages?: ThreadPage[]
  mergeError?: Error
} = {}) {
  const pr = options.pr ?? basePr()
  const headViews = options.headViews ?? [HEAD]
  const pages = options.pages ?? [page([], false, null)]
  const calls: string[][] = []
  let headIndex = 0
  let pageIndex = 0
  const stub = (args: string[], _options?: Record<string, unknown>) => {
    calls.push(args)
    if (args[0] === 'pr' && args[1] === 'view') {
      if (args.at(-1) === 'headRefOid') {
        const oid = headViews[Math.min(headIndex, headViews.length - 1)]
        headIndex += 1
        return { headRefOid: oid }
      }
      return pr
    }
    if (args[0] === 'api') {
      const next = pages[Math.min(pageIndex, pages.length - 1)]
      pageIndex += 1
      return next
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (options.mergeError) throw options.mergeError
      return ''
    }
    throw new Error(`unexpected gh 调用：${args.join(' ')}`)
  }
  return { stub, calls }
}

test('review thread 分页触顶时判为不完整且不 ready', () => {
  let calls = 0
  const infinite = () => {
    calls += 1
    return page([], true, `cursor-${calls}`)
  }
  const capped = evaluate(basePr(), { maxPages: 2, gh: infinite })
  assert.equal(capped.ready, false)
  assert.equal(capped.threads.complete, false)
  assert.equal(capped.threads.pages, 2)
  assert.equal(calls, 2)
  assert.ok(capped.reasons.some((reason) => reason.includes('只扫描前 2 页')), capped.reasons.join(', '))

  calls = 0
  const defaultCap = evaluate(basePr(), { gh: infinite })
  assert.equal(defaultCap.ready, false)
  assert.equal(defaultCap.threads.pages, 20)
  assert.equal(calls, 20)
  assert.ok(defaultCap.reasons.some((reason) => reason.includes('只扫描前 20 页')), defaultCap.reasons.join(', '))
})

test('review thread 翻到最后一页后报告未解决数量', () => {
  let calls = 0
  const stub = () => {
    calls += 1
    return calls === 1
      ? page([{ isResolved: true, isOutdated: false }], true, 'cursor-1')
      : page([{ isResolved: false, isOutdated: true }], false, null)
  }
  const result = evaluate(basePr(), { gh: stub })
  assert.equal(result.ready, false)
  assert.deepEqual(result.threads, { total: 1, outdated: 1, complete: true, pages: 2 })
  assert.ok(result.reasons.some((reason) => reason.includes('1 条未解决 review thread，其中 1 条已过时')))
})

test('confirmHead 比对评估时与当前 head oid', () => {
  assert.deepEqual(confirmHead(basePr(), () => ({ headRefOid: HEAD })), {
    ok: true,
    evaluated: HEAD,
    current: HEAD,
  })
  assert.deepEqual(confirmHead(basePr(), () => ({ headRefOid: 'bbb222' })), {
    ok: false,
    evaluated: HEAD,
    current: 'bbb222',
  })
  assert.equal(confirmHead(basePr({ headRefOid: '' }), () => ({ headRefOid: HEAD })).ok, false)
})

test('合并命令把评估过的 head oid 传给 match-head-commit', () => {
  const { stub, calls } = makeStub()
  const { value, out } = capture(() => runPrReady({ pr: 87, merge: true, yes: true }, stub))
  assert.equal(value, 0, out)
  assert.match(out, /已合并/)
  const mergeCall = calls.find((args) => args[0] === 'pr' && args[1] === 'merge')
  assert.ok(mergeCall, calls.map((args) => args.join(' ')).join(' | '))
  assert.deepEqual(mergeCall.slice(0, 5), ['pr', 'merge', '87', '--merge', '--match-head-commit'])
  assert.equal(mergeCall[5], HEAD)
  assert.equal(calls.at(-1), mergeCall)
})

test('GitHub 端因 match-head-commit 拒绝时脚本退 1', () => {
  const mergeError = new Error('Head branch was modified. Review and try the merge again.')
  const { stub, calls } = makeStub({ mergeError })
  const { value, out } = capture(() => runPrReady({ pr: 87, merge: true, yes: true }, stub))
  assert.equal(value, 1)
  assert.match(out, /合并失败/)
  assert.match(out, /Head branch was modified/)
  const mergeCall = calls.find((args) => args[0] === 'pr' && args[1] === 'merge')
  assert.deepEqual(mergeCall?.slice(4), ['--match-head-commit', HEAD])
})

test('合并前重读发现 head 变化时提前拒绝且不调用合并', () => {
  const { stub, calls } = makeStub({ headViews: ['bbb222'] })
  const { value, out } = capture(() => runPrReady({ pr: 87, merge: true, yes: true }, stub))
  assert.equal(value, 1)
  assert.match(out, /head 在评估后变化/)
  assert.match(out, /评估 aaa111，合并前 bbb222/)
  assert.equal(calls.some((args) => args[0] === 'pr' && args[1] === 'merge'), false)
})

test('parseArgs 只接受正的安全整数并说明拒绝原因', () => {
  for (const [args, reason] of [
    [['--pr', '0'], /需要正数/],
    [['--pr', '-1'], /需要正数/],
    [['--pr', '1.5'], /需要整数/],
    [['--pr', 'NaN'], /正的安全整数/],
    [['--pr', '9007199254740993'], /超出安全整数范围/],
    [['--pr'], /缺少 PR 号/],
  ] as const) {
    assert.throws(() => parseArgs([...args]), reason, args.join(' '))
  }
  assert.deepEqual(parseArgs(['--pr', '87', '--merge', '--yes']), {
    pr: 87,
    merge: true,
    yes: true,
    help: false,
  })
  assert.equal(parseArgs([]).pr, undefined)
})

test('无效 --pr 被拒绝且不调用任何 view 或 merge', () => {
  for (const pr of [0, -1, 1.5, Number.NaN, 9007199254740992]) {
    const { stub, calls } = makeStub()
    const { value, out } = capture(() => runPrReady({ pr, merge: true, yes: true }, stub))
    assert.deepEqual(calls, [], `--pr ${pr} 不应调用 gh：${out}`)
    assert.equal(value, 2, `--pr ${pr}：${out}`)
    assert.match(out, /blocked PR: --pr /)
  }
})

test('不传 --pr 时回落到当前分支的 PR', () => {
  const { stub, calls } = makeStub()
  const { value, out } = capture(() => runPrReady({ merge: false, yes: false }, stub))
  assert.equal(value, 0, out)
  assert.equal(calls[0].length, 4)
  assert.deepEqual(calls[0].slice(0, 3), ['pr', 'view', '--json'])
  assert.match(calls[0][3], /number/)
  assert.equal(calls.some((args) => args.includes('87')), false)
})

test('gh pr view 在未设默认仓的 worktree 里查不到 PR 时给出重设提示', () => {
  const stub = () => {
    throw new Error('GraphQL: Could not resolve to a PullRequest with the number of 164. (repository.pullRequest)')
  }
  const { value, out } = capture(() => runPrReady({ pr: 164, merge: false, yes: false }, stub))
  assert.equal(value, 1)
  assert.match(out, /blocked PR: gh pr view 失败/)
  assert.match(out, /Could not resolve to a PullRequest/)
  assert.match(out, /gh repo set-default HorizonCloudy\/cortico-world-humanlike-alont1/)
})

test('gh pr view 其他失败不输出默认仓提示', () => {
  const stub = () => {
    throw new Error('HTTP 502: Bad Gateway')
  }
  const { value, out } = capture(() => runPrReady({ pr: 164, merge: false, yes: false }, stub))
  assert.equal(value, 1)
  assert.match(out, /gh pr view 失败/)
  assert.doesNotMatch(out, /gh repo set-default/)
})
