import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { GIT_DIFF_GUARD_ARGS } from './git-diff.mjs'
import { insideRepo } from './repo-paths.mjs'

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

function git(args, extraEnv) {
  const options = { cwd: ROOT, encoding: 'utf8' }
  if (extraEnv) options.env = { ...process.env, ...extraEnv }
  const result = spawnSync('git', args, options)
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
  const committed = git([...GIT_DIFF_GUARD_ARGS, '--name-status', '-M', '-z', `${base}...HEAD`])
  if (committed.status === 0) {
    const fields = committed.stdout.split('\0')
    for (let i = 0; fields[i];) {
      const kind = fields[i++][0]
      files.add(fields[i++])
      if (kind === 'R' || kind === 'C') files.add(fields[i++])
    }
  }
  const status = git(['-c', 'core.quotePath=false', 'status', '--porcelain', '-z', '--untracked-files=all'])
  const records = status.stdout.split('\0')
  for (let i = 0; records[i]; i++) {
    const flags = records[i].slice(0, 2)
    files.add(records[i].slice(3))
    if (flags.includes('R') || flags.includes('C')) files.add(records[++i])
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
    // 锁文件管四个包的依赖，改动它就要跑全矩阵。
    if (file === 'pnpm-lock.yaml') {
      for (const pkg of PACKAGES) suites.add(pkg)
      suites.add('root')
      continue
    }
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
    step('tracked build diff', 'git', [...GIT_DIFF_GUARD_ARGS, '--exit-code', '--', 'dist/console.js', 'describe.json']),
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

export function runStep(step, index, total, hooks = {}) {
  return new Promise((resolveStep) => {
    const started = Date.now()
    const timeoutMs = step.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const env = { ...process.env, ...step.env }
    const isWindows = process.platform === 'win32'
    const child = isWindows
      ? spawn(shellLine(step.command, step.args), { cwd: step.cwd, env, shell: true, windowsHide: true })
      : spawn(step.command, step.args, { cwd: step.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    if (hooks.onChild) hooks.onChild(child)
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

function readStagedEntry(srcRel) {
  const result = git(['ls-files', '--stage', '--', srcRel])
  if (result.status !== 0) {
    return { error: result.stderr.trim() || result.stdout.trim() || `git ls-files exit ${result.status}` }
  }
  const lines = result.stdout.split(/\r?\n/).filter(Boolean)
  if (lines.length === 0) return { entry: null }
  if (lines.length > 1) return { error: `索引有 ${lines.length} 个阶段` }
  const meta = lines[0].split('\t')[0]
  const [mode, sha, stage] = meta.split(' ')
  if (!mode || !sha || stage !== '0') return { error: `无法解析索引条目：${meta}` }
  return { entry: { mode, sha } }
}

function restoreIndexEntry(srcRel, entry) {
  if (entry) {
    const result = git(['update-index', '--add', '--cacheinfo', entry.mode, entry.sha, srcRel])
    if (result.status !== 0) return result.stderr.trim() || result.stdout.trim() || `git update-index exit ${result.status}`
    return ''
  }
  const result = git(['update-index', '--force-remove', '--', srcRel])
  if (result.status !== 0) return result.stderr.trim() || result.stdout.trim() || `git update-index exit ${result.status}`
  return ''
}

const PROOF_REF_PREFIX = 'refs/gate-red-proof/'
const PROOF_IDENTITY = ['-c', 'user.name=gate-red-proof', '-c', 'user.email=gate-red-proof@localhost']

// 自建 stash 提交并挂到私有 ref，不去碰 refs/stash 栈。
function createProofStash(srcRel, savedIndex, marker) {
  const scratch = mkdtempSync(join(tmpdir(), 'cortico-red-proof-'))
  const run = (args, extraEnv) => {
    const result = git(args, extraEnv)
    if (result.status !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} exit ${result.status}`)
    return result.stdout.trim()
  }
  try {
    const head = run(['rev-parse', '--verify', 'HEAD'])
    const indexTree = run(['write-tree'])
    const tracked = run(['ls-tree', '-z', 'HEAD', '--', srcRel]).length > 0
    const exists = existsSync(join(ROOT, srcRel))
    const untracked = !savedIndex.entry && exists
    const stashIndex = { GIT_INDEX_FILE: join(scratch, 'stash.index') }
    run(['read-tree', indexTree], stashIndex)
    if (exists && (tracked || savedIndex.entry)) run(['add', '-f', '--', srcRel], stashIndex)
    else run(['update-index', '--force-remove', '--', srcRel], stashIndex)
    const stashTree = run(['write-tree'], stashIndex)
    const indexCommit = run([...PROOF_IDENTITY, 'commit-tree', indexTree, '-p', head, '-m', `index on ${marker}`])
    const parents = [head, indexCommit]
    if (untracked) {
      const untrackedIndex = { GIT_INDEX_FILE: join(scratch, 'untracked.index') }
      run(['read-tree', '--empty'], untrackedIndex)
      run(['add', '-f', '--', srcRel], untrackedIndex)
      const untrackedTree = run(['write-tree'], untrackedIndex)
      parents.push(run([...PROOF_IDENTITY, 'commit-tree', untrackedTree, '-m', `untracked files on ${marker}`]))
    }
    const sha = run([...PROOF_IDENTITY, 'commit-tree', stashTree, ...parents.flatMap((parent) => ['-p', parent]), '-m', marker])
    const ref = `${PROOF_REF_PREFIX}${marker}`
    run(['update-ref', ref, sha])
    return { sha, ref, tracked }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function resetProofSource(srcRel, tracked) {
  if (tracked) {
    const result = git(['checkout', '-q', 'HEAD', '--', srcRel])
    return result.status === 0 ? '' : result.stderr.trim() || result.stdout.trim() || `git checkout exit ${result.status}`
  }
  const result = git(['update-index', '--force-remove', '--', srcRel])
  if (result.status !== 0) return result.stderr.trim() || result.stdout.trim() || `git update-index exit ${result.status}`
  rmSync(join(ROOT, srcRel), { force: true })
  return ''
}

function restoreProofStash(ref, sha, srcRel, entry) {
  const apply = git(['stash', 'apply', '-q', sha])
  // Git 可能只恢复部分文件。即使 Git 报错，也要恢复原索引。
  const indexError = restoreIndexEntry(srcRel, entry)
  if (apply.status !== 0) {
    console.log(`red-proof: FAIL 恢复失败：${srcRel}，stash ${sha}。${apply.stderr.trim() || apply.stdout.trim() || `git stash apply exit ${apply.status}`}`)
  }
  if (indexError) console.log(`red-proof: FAIL 恢复暂存区失败：${srcRel}，stash ${sha}。${indexError}`)
  if (apply.status !== 0 || indexError) {
    console.log(`red-proof: FAIL 保留 stash 引用 ${ref}。可用 git stash apply ${sha} 恢复。`)
    return false
  }

  // 私有 ref 只属于本次运行。删除它不会移动用户 stash 栈。
  const cleanup = git(['update-ref', '-d', ref, sha])
  if (cleanup.status !== 0) {
    console.log(`red-proof: FAIL 无法删除私有引用 ${ref}：${cleanup.stderr.trim() || cleanup.stdout.trim() || `git update-ref exit ${cleanup.status}`}`)
    return false
  }
  console.log(`red-proof: 已恢复 ${srcRel}`)
  return true
}

// 只认测试运行器的汇总行。进程没启动或文件损坏时没有汇总行，不能算变红。
function ranTestFailure(stdout, stderr) {
  const output = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '')
  const tests = /^(?:#|ℹ) tests (\d+)\s*$/m.exec(output)
  const fail = /^(?:#|ℹ) fail (\d+)\s*$/m.exec(output)
  return Boolean(tests && fail && Number(tests[1]) > 0 && Number(fail[1]) > 0)
}

export async function redProof(src, testFile, options = {}) {
  const srcAbs = resolve(ROOT, src)
  const srcRel = relative(ROOT, srcAbs).split(sep).join('/')
  if (!insideRepo(ROOT, srcAbs)) {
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
  const savedIndex = readStagedEntry(srcRel)
  if (savedIndex.error) {
    console.log(`red-proof: FAIL 读取索引状态失败：${savedIndex.error}`)
    return 2
  }
  const marker = `gate-red-proof-${randomUUID()}`
  const created = createProofStash(srcRel, savedIndex, marker)
  if (created.error) {
    const indexError = restoreIndexEntry(srcRel, savedIndex.entry)
    console.log(`red-proof: FAIL stash 失败：${srcRel}，${marker}。${created.error}`)
    if (indexError) console.log(`red-proof: FAIL 恢复暂存区失败：${indexError}`)
    return 2
  }
  const { sha, ref, tracked } = created
  const resetError = resetProofSource(srcRel, tracked)
  if (resetError) {
    console.log(`red-proof: FAIL 重置源文件失败：${srcRel}，stash ${sha}。${resetError}`)
    restoreProofStash(ref, sha, srcRel, savedIndex.entry)
    return 2
  }
  console.log(`red-proof: 已暂存 ${srcRel}`)

  let restored
  const restoreStash = () => restored ??= restoreProofStash(ref, sha, srcRel, savedIndex.entry)

  let activeChild = null
  const onSignal = (signal) => {
    if (activeChild) killTree(activeChild)
    const ok = restoreStash()
    process.exit(ok ? (signal === 'SIGINT' ? 130 : 143) : 2)
  }
  const handlers = { SIGINT: () => onSignal('SIGINT'), SIGTERM: () => onSignal('SIGTERM') }
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler)

  let result = { ok: false, timedOut: false }
  try {
    result = await runStep(run, 0, 1, {
      onChild: (child) => {
        activeChild = child
      },
    })
  } finally {
    activeChild = null
    if (!restoreStash()) result.restoreFailed = true
    for (const [signal, handler] of Object.entries(handlers)) process.removeListener(signal, handler)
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
  if (!ranTestFailure(result.stdout, result.stderr)) {
    console.log('red-proof: FAIL 测试运行器没有启动或没有报告失败的测试，不能算变红')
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
