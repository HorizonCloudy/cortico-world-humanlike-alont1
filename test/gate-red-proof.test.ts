import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { cleanEnv, git, gitResult, repoRoot, tempDir, write } from './helpers/git-fixture.ts'

const gateScript = join(repoRoot, 'scripts', 'gate.mjs')
const repoPaths = join(repoRoot, 'scripts', 'repo-paths.mjs')
const gitDiff = join(repoRoot, 'scripts', 'git-diff.mjs')

function installGate(dir: string): void {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  copyFileSync(gateScript, join(dir, 'scripts', 'gate.mjs'))
  copyFileSync(repoPaths, join(dir, 'scripts', 'repo-paths.mjs'))
  copyFileSync(gitDiff, join(dir, 'scripts', 'git-diff.mjs'))
}

function plainTest(importPath: string): string {
  return [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    `import { value } from '${importPath}'`,
    "test('expects two', () => { assert.equal(value, 2) })",
    '',
  ].join('\n')
}

function slowTest(importPath: string): string {
  return [
    "import assert from 'node:assert/strict'",
    "import { writeFileSync } from 'node:fs'",
    "import test from 'node:test'",
    `import { value } from '${importPath}'`,
    "test('slow', async () => {",
    '  writeFileSync(process.env.CHILD_PID_FILE, String(process.pid))',
    '  await new Promise((resolve) => setTimeout(resolve, 5000))',
    '  assert.equal(value, 2)',
    '})',
    '',
  ].join('\n')
}

// HEAD 是 value=1。暂存 value=2，工作区改 value=3，形成半暂存状态。
function proofRepo(t: TestContext, options: { src?: string; slow?: boolean } = {}): string {
  const src = options.src ?? 'src.mjs'
  const importPath = src === 'src.mjs' ? '../src.mjs' : '../..cache/src.mjs'
  const dir = tempDir(t, 'humanlike-red-proof-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, src, 'export const value = 1\n')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', options.slow ? slowTest(importPath) : plainTest(importPath))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, src, 'export const value = 2\n')
  git(dir, 'add', '--', src)
  write(dir, src, 'export const value = 3\n')
  write(dir, 'other.txt', 'b\n')
  git(dir, 'add', '--', 'other.txt')
  return dir
}

function runGate(dir: string, args: string[], env: NodeJS.ProcessEnv = cleanEnv) {
  return spawnSync(process.execPath, [join(dir, 'scripts', 'gate.mjs'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    env,
  })
}

function assertHalfStagedRestored(dir: string): void {
  const status = git(dir, 'status', '--porcelain')
  assert.match(status, /^MM src\.mjs$/m, status)
  assert.match(status, /^M  other\.txt$/m, status)
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 2\n')
  assert.equal(readFileSync(join(dir, 'src.mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
}

test('red-proof 接受仓内 ..cache 子目录的源文件', (t) => {
  const dir = proofRepo(t, { src: '..cache/src.mjs' })
  const result = runGate(dir, ['--red-proof', '..cache/src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stdout, /源文件必须在仓库内/)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(git(dir, 'show', ':..cache/src.mjs'), 'export const value = 2\n')
  assert.equal(readFileSync(join(dir, '..cache', 'src.mjs'), 'utf8'), 'export const value = 3\n')
})

test('red-proof 仍拒绝真正的仓外路径', (t) => {
  const base = tempDir(t, 'humanlike-red-proof-outside-')
  const dir = join(base, 'repo')
  mkdirSync(dir)
  installGate(dir)
  const result = runGate(dir, ['--red-proof', '../outside/src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /源文件必须在仓库内/)
})

test('red-proof 暂存未跟踪源文件并在恢复后保留未跟踪状态', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-untracked-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('expects two', async () => {",
    "  const { value } = await import('../src.mjs')",
    '  assert.equal(value, 2)',
    '})',
    '',
  ].join('\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'src.mjs', 'export const value = 3\n')

  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(readFileSync(join(dir, 'src.mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), '')
  assert.equal(git(dir, 'status', '--porcelain').trim(), '?? src.mjs')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 恢复半暂存索引与无关暂存', (t) => {
  const dir = proofRepo(t)
  assert.match(git(dir, 'status', '--porcelain'), /^MM src\.mjs$/m)
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: 已暂存 src\.mjs/)
  assert.match(result.stdout, /red-proof: 已恢复 src\.mjs/)
  assert.match(result.stdout, /red-proof: PASS/)
  assertHalfStagedRestored(dir)
})

test('red-proof 只恢复自己的改动并保留测试期间的外部 stash', (t) => {
  const dir = proofRepo(t)
  write(dir, 'test/red.test.mjs', [
    "import { execFileSync } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('external.txt', 'outside')",
    "execFileSync('git', ['stash', 'push', '-u', '-m', 'external', '--', 'external.txt'])",
    plainTest('../src.mjs'),
  ].join('\n'))
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: 已恢复 src\.mjs[\s\S]*red-proof: PASS/)
  assert.equal(readFileSync(join(dir, 'src.mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 2\n')
  assert.equal(existsSync(join(dir, 'external.txt')), false)
  assert.equal(git(dir, 'stash', 'list', '--format=%s').trim(), 'On main: external')
  assert.equal(git(dir, 'show', 'stash^3:external.txt'), 'outside')
})

test('red-proof 在定位与清理之间插入外部 stash push 和 drop 时保留用户 stash', (t) => {
  const dir = proofRepo(t)
  write(dir, 'test/red.test.mjs', [
    "import { execFileSync } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('user.txt', 'keep-me\\n')",
    "execFileSync('git', ['stash', 'push', '-u', '-m', 'user-keep', '--', 'user.txt'])",
    "writeFileSync('temp.txt', 'temporary\\n')",
    "execFileSync('git', ['stash', 'push', '-u', '-m', 'temp-drop', '--', 'temp.txt'])",
    "execFileSync('git', ['stash', 'drop', '-q', 'stash@{0}'])",
    plainTest('../src.mjs'),
  ].join('\n'))

  const scratch = tempDir(t, 'humanlike concurrent-stash-')
  const preload = join(scratch, 'concurrent.cjs').replaceAll('\\', '/')
  writeFileSync(
    preload,
    [
      "const cp = require('node:child_process')",
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      'const real = cp.spawnSync',
      "const locate = ['stash', 'list', '--format=%H']",
      'cp.spawnSync = function (command, args, options) {',
      '  const result = real.apply(this, arguments)',
      "  if (command === 'git' && Array.isArray(args) && args.length === locate.length && locate.every((part, index) => args[index] === part)) {",
      '    const cwd = options && options.cwd',
      '    if (cwd) {',
      "      const run = (gitArgs) => real('git', gitArgs, { cwd, env: process.env, encoding: 'utf8' })",
      "      fs.writeFileSync(path.join(cwd, 'concurrent.txt'), 'from-concurrent\\n')",
      "      run(['stash', 'push', '-u', '-m', 'concurrent-push', '--', 'concurrent.txt'])",
      "      run(['stash', 'drop', '-q', 'stash@{2}'])",
      '    }',
      '  }',
      '  return result',
      '}',
      '',
    ].join('\n'),
  )
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  const env = { ...cleanEnv, NODE_OPTIONS: `--require ${quoted}` }
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(git(dir, 'stash', 'list', '--format=%s').trim(), 'On main: user-keep')
  assert.equal(git(dir, 'show', 'stash^3:user.txt'), 'keep-me\n')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  assert.equal(readFileSync(join(dir, 'src.mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 2\n')
})

test('red-proof 恢复冲突后仍保留暂存删除', (t) => {
  const dir = proofRepo(t)
  git(dir, 'rm', '--cached', '-f', '--', 'src.mjs')
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), '')
  write(dir, 'test/red.test.mjs', [
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('src.mjs', 'export const value = 4\\n')",
    plainTest('../src.mjs'),
  ].join('\n'))
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: FAIL 恢复失败/)
  assert.doesNotMatch(result.stdout, /red-proof: PASS/)
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), '', result.stdout)
  const ref = /refs\/gate-red-proof\/[A-Za-z0-9-]+/.exec(result.stdout)?.[0]
  assert.ok(ref, result.stdout + result.stderr)
  assert.equal(git(dir, 'rev-parse', '--verify', ref).trim().length, 40)
  assert.equal(git(dir, 'show', `${ref}^3:src.mjs`), 'export const value = 3\n')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
})

function signalProof(t: TestContext, signal: 'SIGINT' | 'SIGTERM', expected: number): void {
  const dir = proofRepo(t, { slow: true })
  const scratch = tempDir(t, 'humanlike interrupt-')
  const preload = join(scratch, 'interrupt.cjs').replaceAll('\\', '/')
  writeFileSync(
    preload,
    [
      "const fs = require('node:fs')",
      "const entry = process.argv[1] || ''",
      "if (entry.endsWith('gate.mjs')) {",
      '  const file = process.env.INTERRUPT_WHEN_FILE',
      "  const signal = process.env.INTERRUPT_SIGNAL || 'SIGINT'",
      '  const timer = setInterval(() => {',
      '    if (file && fs.existsSync(file)) {',
      '      clearInterval(timer)',
      '      process.emit(signal)',
      '    }',
      '  }, 25)',
      '  timer.unref()',
      '}',
      '',
    ].join('\n'),
  )
  const pidFile = join(scratch, 'child.pid')
  // NODE_OPTIONS 按空格拆分参数，含空格的路径必须加引号。
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  const env = {
    ...cleanEnv,
    NODE_OPTIONS: `--require ${quoted}`,
    INTERRUPT_WHEN_FILE: pidFile,
    CHILD_PID_FILE: pidFile,
    INTERRUPT_SIGNAL: signal,
  }
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], env)
  assert.equal(result.status, expected, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: 已暂存 src\.mjs/)
  assert.match(result.stdout, /red-proof: 已恢复 src\.mjs/)
  assert.equal(existsSync(pidFile), true, result.stdout + result.stderr)
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.equal(isAlive(pid), false)
  assertHalfStagedRestored(dir)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('SIGINT 中断 red-proof 时恢复暂存改动并结束子进程', (t) => {
  signalProof(t, 'SIGINT', 130)
})

test('SIGTERM 中断 red-proof 时恢复暂存改动并结束子进程', (t) => {
  signalProof(t, 'SIGTERM', 143)
})

for (const state of ['staged', 'committed']) {
  test(`gate 收集跨包改名两侧路径与修改和删除路径 (${state})`, async (t) => {
    const dir = tempDir(t, 'humanlike-gate-rename-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'status.renames', 'true')
    git(dir, 'config', 'diff.renames', 'true')
    const from = 'packages/humanlike-playbook-schema/原 文件.ts'
    const to = 'packages/cortico-world-humanlike-remake/新 文件.ts'
    write(dir, from, 'source\n')
    write(dir, 'docs/change.md', 'before\n')
    write(dir, 'docs/delete.md', 'delete\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    const base = git(dir, 'rev-parse', 'HEAD').trim()
    mkdirSync(join(dir, 'packages/cortico-world-humanlike-remake'))
    git(dir, 'mv', from, to)
    write(dir, 'docs/change.md', 'after\n')
    git(dir, 'rm', '-q', 'docs/delete.md')
    if (state === 'committed') git(dir, 'commit', '-qam', 'move')
    if (state === 'staged') {
      assert.match(git(dir, 'status', '--porcelain'), /^R/m)
    } else {
      const renamed = gitResult(dir, ['diff', '--name-status', '-M', `${base}...HEAD`])
      assert.equal(renamed.status, 0, renamed.stderr)
      assert.match(renamed.stdout, /^R/m, renamed.stdout)
    }

    // 子进程用隔离 env。宿主 GIT_DIR 不应影响改名解析。
    const gateUrl = pathToFileURL(join(dir, 'scripts', 'gate.mjs')).href
    const script = [
      `const gate = await import(${JSON.stringify(gateUrl)})`,
      `const files = gate.listChangedFiles(${JSON.stringify(base)})`,
      "process.stdout.write(JSON.stringify({ files, suites: [...gate.affectedSuites(files)] }))",
    ].join('\n')
    const previousGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = join(dir, 'no-such-git-dir')
    let result
    try {
      result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        encoding: 'utf8',
        env: cleanEnv,
      })
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = previousGitDir
    }
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const output = JSON.parse(result.stdout) as { files: string[]; suites: string[] }
    assert.deepEqual(new Set(output.files), new Set([from, to, 'docs/change.md', 'docs/delete.md']))
    assert.deepEqual(new Set(output.suites), new Set([
      'humanlike-playbook-schema', 'cortico-world-humanlike-remake', 'cortico-world-humanlike-workshop',
    ]))
  })
}

test('tracked build diff 在本地配置 textconv 时仍检出产物漂移', async (t) => {
  const dir = tempDir(t, 'humanlike-build-diff-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'package.json', `${JSON.stringify({ name: '@fixture/pkg', version: '1.0.0' })}\n`)
  write(dir, '.gitattributes', 'dist/console.js diff=constant\n')
  write(dir, 'dist/console.js', "console.log('old')\n")
  write(dir, 'describe.json', '{}\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')

  const scratch = tempDir(t, 'humanlike-textconv-constant-')
  const constant = join(scratch, 'constant.cjs')
  writeFileSync(constant, "process.stdout.write('constant\\n')\n")
  const quote = (path: string) => `"${path.replaceAll('\\', '/')}"`
  git(dir, 'config', 'diff.constant.textconv', `${quote(process.execPath)} ${quote(constant)}`)
  write(dir, 'dist/console.js', "console.log('new')\n")

  // 先证明 textconv 能把真实漂移掩盖成无差异。
  assert.equal(gitResult(dir, ['diff', '--exit-code', '--', 'dist/console.js']).status, 0)
  assert.equal(gitResult(dir, ['diff', '--exit-code', '--no-textconv', '--', 'dist/console.js']).status, 1)

  const gateUrl = pathToFileURL(join(dir, 'scripts', 'gate.mjs')).href
  const planGate = ((await import(gateUrl)) as {
    planGate: (options: { all: boolean; base: string }) => {
      steps: Array<{ label: string; command: string; args: string[]; cwd: string }>
      tmpDir: string | null
    }
  }).planGate
  const plan = planGate({ all: true, base: 'HEAD' })
  if (plan.tmpDir) t.after(() => rmSync(plan.tmpDir!, { recursive: true, force: true }))
  const step = plan.steps.find((entry) => entry.label === 'tracked build diff')
  assert.ok(step, plan.steps.map((entry) => entry.label).join(', '))

  const result = spawnSync(step.command, step.args, { cwd: step.cwd, encoding: 'utf8', env: cleanEnv })
  assert.notEqual(result.status, 0, `${step.args.join(' ')}\n${result.stdout}${result.stderr}`)
})
