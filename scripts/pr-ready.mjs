import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

// 合并 PR 前跑本脚本。它只读检查状态，只有 --merge --yes 才调用 gh pr merge。
// 脚本内部设置 MSYS 变量，调用方不需要再写前缀。

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)))
const GH_ENV = { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' }
const VIEW_FIELDS = 'number,state,mergeable,mergeStateStatus,isDraft,reviewDecision,url,statusCheckRollup,headRefOid'
const MAX_THREAD_PAGES = 20
const USAGE = `用法：pnpm pr:ready [--pr <号>] [--merge --yes]

  默认检查当前分支的 PR。
  --pr <号>  检查指定 PR。
  --merge    所有检查通过后合并 PR，必须同时给 --yes。
  --yes      确认执行 --merge。
  --help     显示本帮助。`

const oneLine = (text, max = 240) => {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}

function gh(args, options = {}) {
  const result = spawnSync('gh', args, {
    cwd: ROOT,
    env: GH_ENV,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw new Error(result.error.message)
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || '').trim() || `gh exited ${result.status}`)
  const out = (result.stdout || '').trim()
  if (!options.json) return out
  try {
    return JSON.parse(out)
  } catch {
    throw new Error('gh 返回的不是 JSON')
  }
}

function isCodeRabbitCheck(check) {
  return /coderabbit/i.test([check.name, check.context, check.workflowName, check.detailsUrl].filter(Boolean).join(' '))
}

function checkState(check) {
  if (check.__typename === 'StatusContext') {
    const state = String(check.state ?? '').toUpperCase()
    if (state === 'SUCCESS') return 'pass'
    if (state === 'PENDING' || state === 'EXPECTED') return 'pending'
    return 'fail'
  }
  const status = String(check.status ?? '').toUpperCase()
  if (status && status !== 'COMPLETED') return 'pending'
  const conclusion = String(check.conclusion ?? '').toUpperCase()
  if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) return 'pass'
  if (!conclusion) return 'pending'
  return 'fail'
}

function repoFromUrl(url) {
  const match = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\//.exec(url ?? '')
  return match ? `${match[1]}/${match[2]}` : null
}

function unresolvedThreads(pr, options = {}) {
  const maxPages = options.maxPages ?? MAX_THREAD_PAGES
  const runGh = options.gh ?? gh
  let repo = repoFromUrl(pr.url)
  if (!repo) repo = runGh(['repo', 'view', '--json', 'nameWithOwner'], { json: true }).nameWithOwner
  const [owner, name] = String(repo).split('/')
  if (!owner || !name) throw new Error(`无法识别仓库：${repo}`)
  let cursor = null
  let total = 0
  let outdated = 0
  let pages = 0
  let hasNextPage = true
  while (hasNextPage && pages < maxPages) {
    const withCursor = Boolean(cursor)
    const query = `query($owner:String!,$repo:String!,$number:Int!${withCursor ? ',$cursor:String!' : ''}){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100${withCursor ? ',after:$cursor' : ''}){nodes{isResolved isOutdated} pageInfo{hasNextPage endCursor}}}}}`
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `repo=${name}`, '-F', `number=${pr.number}`]
    if (cursor) args.push('-f', `cursor=${cursor}`)
    const data = runGh(args, { json: true })
    const connection = data?.data?.repository?.pullRequest?.reviewThreads
    if (!connection) throw new Error('GraphQL 返回缺少 reviewThreads')
    for (const thread of connection.nodes ?? []) {
      if (thread.isResolved) continue
      total += 1
      if (thread.isOutdated) outdated += 1
    }
    hasNextPage = Boolean(connection.pageInfo?.hasNextPage)
    cursor = hasNextPage ? (connection.pageInfo?.endCursor ?? null) : null
    pages += 1
    if (hasNextPage && !cursor) break
  }
  return { total, outdated, complete: !hasNextPage, pages }
}

export function confirmHead(pr, runGh = gh) {
  const current = runGh(['pr', 'view', String(pr.number), '--json', 'headRefOid'], { json: true })
  const head = current?.headRefOid ?? null
  return { ok: Boolean(pr.headRefOid) && head === pr.headRefOid, evaluated: pr.headRefOid ?? null, current: head }
}

export function evaluate(pr, options = {}) {
  const reasons = []
  if (pr.state !== 'OPEN') reasons.push(`state ${pr.state || 'UNKNOWN'}`)
  if (pr.isDraft) reasons.push('draft PR')
  if (pr.mergeable !== 'MERGEABLE') reasons.push(`mergeable ${pr.mergeable || 'UNKNOWN'}`)

  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
  const ciChecks = []
  const crChecks = []
  for (const check of checks) {
    const name = check.name ?? check.context ?? check.__typename ?? 'check'
    const state = checkState(check)
    const entry = { name, state, isCR: isCodeRabbitCheck(check) }
    if (entry.isCR) crChecks.push(entry)
    else ciChecks.push(entry)
  }
  if (ciChecks.length === 0) reasons.push('没有 CI 检查')
  for (const check of ciChecks) {
    if (check.state === 'fail') reasons.push(`CI 检查失败 ${check.name}`)
    else if (check.state === 'pending') reasons.push(`CI 检查未完成 ${check.name}`)
  }
  if (crChecks.length === 0) {
    reasons.push('没有 CodeRabbit 检查')
  } else {
    if (crChecks.some((check) => check.state === 'pending')) reasons.push('CodeRabbit 未完成')
    if (crChecks.some((check) => check.state === 'fail')) reasons.push('CodeRabbit 未通过')
  }

  let threads = null
  try {
    threads = unresolvedThreads(pr, options)
    if (!threads.complete) {
      reasons.push(`review thread 扫描不完整：只扫描前 ${threads.pages} 页，还有未扫描的线程`)
    }
    if (threads.total > 0) {
      const extra = threads.outdated > 0 ? `，其中 ${threads.outdated} 条已过时` : ''
      reasons.push(`${threads.total} 条未解决 review thread${extra}`)
    }
  } catch (error) {
    reasons.push(`review thread 查询失败：${oneLine(error.message)}`)
  }

  return { ready: reasons.length === 0, reasons, threads }
}

function parsePrNumber(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') throw new Error('--pr 缺少 PR 号')
  const text = String(raw).trim()
  if (typeof raw !== 'number' && !/^[+-]?\d+$/.test(text)) {
    if (/^[+-]?\d+\.\d+$/.test(text)) throw new Error(`--pr 需要整数，收到：${raw}`)
    throw new Error(`--pr 需要正的安全整数，收到：${raw}`)
  }
  const value = typeof raw === 'number' ? raw : Number(text)
  if (!Number.isFinite(value)) throw new Error(`--pr 需要正的安全整数，收到：${raw}`)
  if (!Number.isInteger(value)) throw new Error(`--pr 需要整数，收到：${raw}`)
  if (value <= 0) throw new Error(`--pr 需要正数，收到：${raw}`)
  if (!Number.isSafeInteger(value)) throw new Error(`--pr 超出安全整数范围，收到：${raw}`)
  return value
}

export function parseArgs(argv) {
  const options = { pr: undefined, merge: false, yes: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--pr') {
      options.pr = parsePrNumber(argv[++i])
    } else if (arg === '--merge') options.merge = true
    else if (arg === '--yes') options.yes = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

export function runPrReady(options, runGh = gh) {
  let target
  try {
    target = options.pr === undefined || options.pr === null ? undefined : parsePrNumber(options.pr)
  } catch (error) {
    console.log(`blocked PR: ${error.message}`)
    return 2
  }
  let pr
  try {
    const args = ['pr', 'view']
    if (target !== undefined) args.push(String(target))
    args.push('--json', VIEW_FIELDS)
    pr = runGh(args, { json: true })
  } catch (error) {
    const message = oneLine(error.message)
    console.log(`blocked PR: gh pr view 失败：${message}`)
    if (/Could not resolve to a PullRequest/i.test(message)) {
      console.log(
        '提示：新 worktree / 克隆可能还没设默认仓（解析到了上游父仓）；先执行 gh repo set-default HorizonCloudy/cortico-world-humanlike-alont1，再重跑 pnpm pr:ready。',
      )
    }
    return 1
  }

  const { ready, reasons, threads } = evaluate(pr, { gh: runGh })
  const label = `PR #${pr.number}`
  if (!ready) {
    console.log(`blocked ${label}: ${reasons.join(', ')}`)
    return 1
  }
  const passText = `CI 通过, CodeRabbit 通过, ${threads.total} 条未解决 review thread`
  if (!options.merge) {
    console.log(`ready ${label}: ${passText}`)
    return 0
  }
  if (!options.yes) {
    console.log(`blocked ${label}: --merge 需要 --yes`)
    return 1
  }
  let head
  try {
    head = confirmHead(pr, runGh)
  } catch (error) {
    console.log(`blocked ${label}: 合并前复核 head 失败：${oneLine(error.message)}`)
    return 1
  }
  if (!head.ok) {
    console.log(`blocked ${label}: head 在评估后变化（评估 ${head.evaluated ?? '未知'}，合并前 ${head.current ?? '未知'}）`)
    return 1
  }
  try {
    // GitHub 端按评估过的 head oid 校验，重读之后的变化也会被拒绝。
    runGh(['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', pr.headRefOid], { timeoutMs: 180000 })
  } catch (error) {
    console.log(`blocked ${label}: 合并失败：${oneLine(error.message)}`)
    return 1
  }
  console.log(`ready ${label}: ${passText}, 已合并`)
  return 0
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(USAGE)
    console.error(error.message)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  return runPrReady(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main()
}
