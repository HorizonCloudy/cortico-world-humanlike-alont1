import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 本脚本是本地与 CI 共用的门禁。步骤顺序必须与旧 CI 一致。
// CI 调用 `pnpm gate --all`，本地默认只跑受影响套件。

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)))
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_OFFSET_DAYS = 190
const FAKE_DATE = join(ROOT, 'test', 'helpers', 'fake-date.cjs')
const PACKAGES = [
  'humanlike-playbook-schema',
  'cortico-world-humanlike-remake',
  'cortico-world-humanlike-workshop',
]
const REMAKE = 'cortico-world-humanlike-remake'
const WORKSHOP = 'cortico-world-humanlike-workshop'
// 顺序与旧 CI 相同：先两个 verify:install，再 metrics。
const EXTRA_STEPS = [
  [REMAKE, 'verify:install'],
  [WORKSHOP, 'verify:install'],
  [REMAKE, 'metrics'],
]
const DOC_FILES = new Set(['AGENTS.md', 'README.md', 'CHANGELOG.md', 'RELEASING.md', 'GLOSSARY.md', 'LICENSE'])
const USAGE = `用法：pnpm gate [选项]

  --all                 跑全矩阵，CI 使用此模式
  --offset <天数>       只跑四包的偏移时钟测试，默认 190 天
  --quick <测试文件>    只跑 typecheck 与一个测试文件
  --red-proof <源> <测>  暂存源文件改动，确认测试变红，再恢复改动
  --base <ref>          指定 changed 检查的基准，默认 origin/main 的 merge-base
  --timeout <秒>        设置每步超时，默认 600 秒
  --help                显示本帮助`

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function validCommit(ref) {
  if (!ref || /^0+$/.test(ref)) return null
  const result = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null
}

export function resolveBase(explicit) {
  const raw = explicit ?? process.env.BASE_REF
  if (raw !== undefined) {
    const sha = validCommit(raw)
    if (sha) return sha
    return validCommit('HEAD~1') ?? validCommit('HEAD') ?? 'HEAD'
  }
  const mergeBase = git(['merge-base', 'origin/main', 'HEAD'])
  if (mergeBase.status === 0 && mergeBase.stdout.trim()) return mergeBase.stdout.trim()
  return validCommit('HEAD~1') ?? validCommit('HEAD') ?? 'HEAD'
}

export function listChangedFiles(base) {
  const files = new Set()
  const committed = git(['-c', 'core.quotePath=false', 'diff', '--name-only', `${base}...HEAD`])
  if (committed.status === 0) {
    for (const line of committed.stdout.split(/\r?\n/)) if (line.trim()) files.add(line.trim())
  }
  const status = git(['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'])
  for (const line of status.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue
    const path = line.slice(3).split(' -> ').pop()
    if (path) files.add(path)
  }
  return [...files]
}

// 文档改动只需要公共文本检查。其它路径都算根包受影响。
function isDocOnly(file) {
  return file.startsWith('docs/') || DOC_FILES.has(file) || /^contract-approval.*\.json$/.test(file)
}

export function affectedSuites(files) {
  const suites = new Set()
  for (const raw of files) {
    const file = raw.split('\\').join('/')
    if (isDocOnly(file)) continue
    if (file.startsWith('packages/humanlike-playbook-schema/')) {
      suites.add('humanlike-playbook-schema')
      suites.add('cortico-world-humanlike-remake')
      suites.add('cortico-world-humanlike-workshop')
    } else if (file.startsWith('packages/cortico-world-humanlike-remake/')) {
      suites.add('cortico-world-humanlike-remake')
      suites.add('cortico-world-humanlike-workshop')
    } else if (file.startsWith('packages/cortico-world-humanlike-workshop/')) {
      suites.add('cortico-world-humanlike-workshop')
    } else {
      suites.add('root')
    }
  }
  return suites
}

function quoteArg(arg) {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg
}

function shellLine(command, args) {
  return [command, ...args].map(quoteArg).join(' ')
}

function nodeOptionsForOffset(days) {
  const path = FAKE_DATE.split(sep).join('/')
  const quoted = /\s/.test(path) ? `"${path}"` : path
  return { FAKE_OFFSET_DAYS: String(days), NODE_OPTIONS: `--require ${quoted}` }
}

function step(label, command, args, options = {}) {
  return { label, command, args, cwd: options.cwd ?? ROOT, env: options.env ?? {}, timeoutMs: options.timeoutMs }
}

const shortName = (pkg) => (pkg === 'humanlike-playbook-schema' ? 'schema' : pkg.replace(/^cortico-world-humanlike-/, ''))
const FILTER = (pkg, script) => step(`${shortName(pkg)} ${script}`, 'pnpm', ['--filter', pkg, script])

function offsetSteps(suites, days) {
  const env = nodeOptionsForOffset(days)
  return PACKAGES.filter((pkg) => suites.has(pkg))
    .map((pkg) => step(`${shortName(pkg)} test +${days}d`, 'pnpm', ['--filter', pkg, 'test'], { env }))
    .concat(suites.has('root') ? [step(`root test +${days}d`, 'pnpm', ['test'], { env })] : [])
}

function typecheckSteps(suites) {
  const steps = PACKAGES.filter((pkg) => suites.has(pkg))
    .map((pkg) => step(`${shortName(pkg)} typecheck`, 'pnpm', ['--filter', pkg, 'typecheck']))
  if (suites.has('root')) steps.push(step('root typecheck', 'pnpm', ['typecheck']))
  return steps
}

function fullSuiteSteps(suites) {
  const steps = []
  for (const pkg of PACKAGES) {
    if (suites.has(pkg)) steps.push(step(`${shortName(pkg)} typecheck`, 'pnpm', ['--filter', pkg, 'typecheck']))
    if (suites.has(pkg)) steps.push(step(`${shortName(pkg)} test`, 'pnpm', ['--filter', pkg, 'test']))
  }
  for (const [pkg, script] of EXTRA_STEPS) {
    if (suites.has(pkg)) steps.push(FILTER(pkg, script))
  }
  if (suites.has('root')) {
    steps.push(step('root typecheck', 'pnpm', ['typecheck']))
    steps.push(step('root test', 'pnpm', ['test']))
  }
  return steps
}

function packSteps(tmpDir) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const baseName = pkg.name.replace(/^@/, '').replace('/', '-')
  const tgz = join(tmpDir, `${baseName}-${pkg.version}.tgz`)
  return [
    step('npm pack', 'npm', ['pack', '--pack-destination', tmpDir]),
    step('tracked build diff', 'git', ['diff', '--exit-code', '--', 'dist/console.js', 'describe.json']),
    step('check:ui on tgz', 'npm', ['run', 'check:ui', '--', tgz]),
  ]
}

function testStep(testFile) {
  const abs = resolve(ROOT, testFile)
  if (!existsSync(abs)) throw new Error(`测试文件不存在：${testFile}`)
  const rel = relative(ROOT, abs).split(sep).join('/')
  const match = /^packages\/([^/]+)\/(.+)$/.exec(rel)
  const cwd = match ? join(ROOT, 'packages', match[1]) : ROOT
  const file = match ? match[2] : rel
  const runner = /\.(?:mjs|cjs|js)$/.test(file)
    ? step(`node --test ${file}`, process.execPath, ['--test', file], { cwd })
    : step(`tsx --test ${file}`, 'pnpm', ['exec', 'tsx', '--test', file], { cwd })
  return { abs, rel, step: runner }
}

export function planGate(options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const days = options.offset ?? DEFAULT_OFFSET_DAYS
  let base = null
  let suites

  if (options.offset != null) {
    suites = new Set([...PACKAGES, 'root'])
    const steps = offsetSteps(suites, days).map((s) => ({ ...s, timeoutMs }))
    return { mode: 'offset', days, suites: [...suites], steps, tmpDir: null }
  }

  base = resolveBase(options.base)
  if (options.all) {
    suites = new Set([...PACKAGES, 'root'])
  } else {
    suites = affectedSuites(listChangedFiles(base))
  }
  if (suites.size === 0) suites = new Set()

  const steps = fullSuiteSteps(suites)
  steps.push(step('check:public-text --changed', process.execPath, ['scripts/check-public-text.mjs', '--changed', base]))
  steps.push(...offsetSteps(suites, days))
  let tmpDir = null
  if (suites.has('root')) {
    tmpDir = mkdtempSync(join(tmpdir(), 'cortico-gate-'))
    steps.push(...packSteps(tmpDir))
  }
  for (const s of steps) s.timeoutMs = timeoutMs
  return { mode: 'full', days, base, suites: [...suites], steps, tmpDir }
}

export function planQuick(file, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const { rel, step: run } = testStep(file)
  const base = resolveBase(options.base)
  const suites = options.all ? new Set([...PACKAGES, 'root']) : affectedSuites(listChangedFiles(base))
  const match = /^packages\/([^/]+)\//.exec(rel)
  if (match) suites.add(match[1])
  suites.add('root')
  const steps = typecheckSteps(suites)
  steps.push(run)
  for (const s of steps) s.timeoutMs = timeoutMs
  return { mode: 'quick', base, suites: [...suites], steps }
}

function killTree(child) {
  // 只按本次启动的 PID 结束进程树，不按进程名杀。
  if (!child.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // 进程可能已经退出。
    }
  }
}

const OUTPUT_LIMIT = 64 * 1024

function appendLimited(current, chunk) {
  const next = current + chunk.toString()
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next
}

export function runStep(step, index, total) {
  return new Promise((resolveStep) => {
    const started = Date.now()
    const timeoutMs = step.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const env = { ...process.env, ...step.env }
    const isWindows = process.platform === 'win32'
    const child = isWindows
      ? spawn(shellLine(step.command, step.args), { cwd: step.cwd, env, shell: true, windowsHide: true })
      : spawn(step.command, step.args, { cwd: step.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => {
      stdout = appendLimited(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = appendLimited(stderr, chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
    let spawnError = ''
    child.on('error', (error) => {
      spawnError = error.message
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const durationMs = Date.now() - started
      const ok = !timedOut && !spawnError && code === 0
      const status = timedOut ? 'TIMEOUT' : ok ? 'PASS' : 'FAIL'
      const suffix = timedOut ? ` > ${Math.round(timeoutMs / 1000)}s` : !ok && code !== null ? ` exit ${code}` : ''
      console.log(`[${String(index + 1).padStart(2)}/${total}] ${status} ${step.label} (${(durationMs / 1000).toFixed(1)}s)${suffix}`)
      if (!ok) {
        if (spawnError) console.log(`    ${spawnError}`)
        if (signal) console.log(`    signal ${signal}`)
        const tail = [stderr, stdout].filter(Boolean).join('\n').split(/\r?\n/).filter((line) => line.trim()).slice(-40)
        for (const line of tail) console.log(`    ${line}`)
      }
      resolveStep({ ok, code, signal, timedOut, durationMs, stdout, stderr })
    })
  })
}

export async function runSteps(steps) {
  const started = Date.now()
  for (let i = 0; i < steps.length; i++) {
    const result = await runStep(steps[i], i, steps.length)
    if (!result.ok) {
      console.log(`gate: FAIL ${i + 1}/${steps.length} steps, ${(Date.now() - started) / 1000}s`)
      return false
    }
  }
  console.log(`gate: PASS ${steps.length}/${steps.length} steps, ${(Date.now() - started) / 1000}s`)
  return true
}

export async function runGate(options = {}) {
  const plan = planGate(options)
  try {
    if (plan.mode === 'offset') {
      console.log(`gate: 偏移时钟 +${plan.days}d，共 ${plan.steps.length} 步`)
    } else {
      const suites = plan.suites.length ? plan.suites.join(', ') : '无，只跑公共文本检查'
      console.log(`gate: 受影响套件 ${suites}，共 ${plan.steps.length} 步`)
    }
    return (await runSteps(plan.steps)) ? 0 : 1
  } finally {
    if (plan.tmpDir) rmSync(plan.tmpDir, { recursive: true, force: true })
  }
}

export async function runOffset(days = DEFAULT_OFFSET_DAYS, options = {}) {
  return runGate({ ...options, offset: days })
}

export async function redProof(src, testFile, options = {}) {
  const srcAbs = resolve(ROOT, src)
  const srcRel = relative(ROOT, srcAbs).split(sep).join('/')
  if (srcRel.startsWith('..')) {
    console.log('red-proof: FAIL 源文件必须在仓库内')
    return 2
  }
  const { step: run } = testStep(testFile)
  if (options.timeoutMs) run.timeoutMs = options.timeoutMs
  const dirty = git(['status', '--porcelain', '--', srcRel])
  if (!dirty.stdout.trim()) {
    console.log(`red-proof: FAIL ${srcRel} 没有改动，无法证明测试变红`)
    return 2
  }
  const before = git(['rev-parse', '-q', '--verify', 'refs/stash']).stdout.trim()
  const push = git(['stash', 'push', '-u', '-m', 'gate-red-proof', '--', srcRel])
  if (push.status !== 0) {
    console.log(`red-proof: FAIL stash 失败：${push.stderr.trim() || push.stdout.trim()}`)
    return 2
  }
  const after = git(['rev-parse', '-q', '--verify', 'refs/stash']).stdout.trim()
  const created = push.stdout.includes('Saved working directory') || (after !== '' && after !== before)
  if (!created) {
    console.log(`red-proof: FAIL 没有暂存任何改动：${push.stdout.trim()}`)
    return 2
  }
  console.log(`red-proof: 已暂存 ${srcRel}`)
  let result = { ok: false, timedOut: false }
  try {
    result = await runStep(run, 0, 1)
  } finally {
    // shortcut: stash pop 只恢复工作区，暂存状态要用户重新 git add。
    const pop = git(['stash', 'pop', '-q', 'stash@{0}'])
    if (pop.status === 0) {
      console.log(`red-proof: 已恢复 ${srcRel}`)
    } else {
      console.log(`red-proof: FAIL 恢复失败，请手动执行 git stash pop。${pop.stderr.trim()}`)
      result.restoreFailed = true
    }
  }
  if (result.restoreFailed) return 2
  if (result.timedOut) {
    console.log('red-proof: FAIL 测试超时，不能算变红')
    return 1
  }
  if (result.ok) {
    console.log('red-proof: FAIL 暂存源文件后测试仍通过，证明无效')
    return 1
  }
  console.log('red-proof: PASS 暂存源文件后测试变红，改动已恢复')
  return 0
}

function parseArgs(argv) {
  const options = { all: false, offset: null, quick: null, redProof: null, base: undefined, timeoutMs: undefined, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--all') options.all = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--offset') {
      const value = Number(argv[++i])
      if (!Number.isFinite(value) || value < 0) throw new Error('--offset 需要非负天数')
      options.offset = value
    } else if (arg === '--quick') {
      const file = argv[++i]
      if (!file || file.startsWith('--')) throw new Error('--quick 需要测试文件')
      options.quick = file
    } else if (arg === '--red-proof') {
      const src = argv[++i]
      const test = argv[++i]
      if (!src || !test || src.startsWith('--') || test.startsWith('--')) throw new Error('--red-proof 需要源文件与测试文件')
      options.redProof = [src, test]
    } else if (arg === '--base') {
      const ref = argv[++i]
      if (!ref || ref.startsWith('--')) throw new Error('--base 需要 ref')
      options.base = ref
    } else if (arg === '--timeout') {
      const seconds = Number(argv[++i])
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('--timeout 需要正数秒')
      options.timeoutMs = Math.round(seconds * 1000)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

async function main() {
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
  if (options.redProof) return redProof(options.redProof[0], options.redProof[1], options)
  if (options.quick != null) {
    let plan
    try {
      plan = planQuick(options.quick, options)
    } catch (error) {
      console.error(`gate: FAIL ${error.message}`)
      return 2
    }
    console.log(`gate: quick 套件 ${plan.suites.join(', ')}，共 ${plan.steps.length} 步`)
    return (await runSteps(plan.steps)) ? 0 : 1
  }
  return runGate(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main()
}
