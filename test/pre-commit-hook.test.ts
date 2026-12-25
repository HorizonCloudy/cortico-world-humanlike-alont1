import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hooksDir = join(repoRoot, '.githooks')
const setupHooks = join(repoRoot, 'scripts', 'setup-hooks.mjs')
const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  files: string[]
  scripts: Record<string, string>
}
const prepareCommand = packageJson.scripts.prepare

// 固定测试 git 的最小环境。子进程只读这份环境与下方空配置。
const isolatedDir = mkdtempSync(join(tmpdir(), 'humanlike-git-config-'))
const emptyGitConfig = join(isolatedDir, 'empty.gitconfig').replaceAll('\\', '/')
const isolatedHome = join(isolatedDir, 'home').replaceAll('\\', '/')
// 临时目录可能落在外层 git 仓内。ceiling 让 git 不向上发现外层仓。
const tempCeiling = tmpdir().replaceAll('\\', '/')
mkdirSync(isolatedHome)
writeFileSync(emptyGitConfig, '')

const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
for (const key of Object.keys(cleanEnv)) {
  const name = key.toUpperCase()
  if (name.startsWith('GIT_') || name === 'LANGUAGE' || name.startsWith('LC_')) delete cleanEnv[key]
}
Object.assign(cleanEnv, {
  GIT_CONFIG_GLOBAL: emptyGitConfig,
  GIT_CONFIG_SYSTEM: emptyGitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '0',
  GIT_CEILING_DIRECTORIES: tempCeiling,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  XDG_CONFIG_HOME: isolatedHome,
  LC_ALL: 'C',
  LANG: 'C',
})

after(() => rmSync(isolatedDir, { recursive: true, force: true }))
process.on('exit', () => rmSync(isolatedDir, { recursive: true, force: true }))

const gitConfig = [
  '-c',
  'user.name=hook-fixture',
  '-c',
  'user.email=fixture@example.invalid',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false',
  // status 与 commit 不接受 --no-color。命令行配置优先于环境配置。
  '-c',
  'color.ui=false',
  '-c',
  'color.status=false',
]

const leak = String.raw`脚本 Q:\Users\placeholder-user\repo\probe.ts` + '\n'
const clean = '干净内容\n'

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function gitResult(cwd: string, args: string[], extraConfig: string[] = []) {
  return spawnSync('git', [...gitConfig, ...extraConfig, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv,
  })
}

function git(cwd: string, ...args: string[]): string {
  const result = gitResult(cwd, args)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 退出码 ${result.status}：${result.stderr}`)
  return result.stdout
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

function hookRepo(t: TestContext): string {
  const dir = tempDir(t, 'humanlike-hook-')
  git(dir, 'init', '-q')
  write(dir, 'tracked.txt', 'before\n')
  git(dir, 'add', 'tracked.txt')
  git(dir, 'commit', '-q', '-m', '初始提交')
  return dir
}

const hooksPath = process.platform === 'win32' ? hooksDir.replaceAll('\\', '/') : hooksDir

function commit(dir: string) {
  return gitResult(dir, ['commit', '-m', 'fixture'], ['-c', `core.hooksPath=${hooksPath}`])
}

function setupRepo(t: TestContext): string {
  const dir = tempDir(t, 'humanlike-setup-hooks-')
  git(dir, 'init', '-q')
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  copyFileSync(setupHooks, join(dir, 'scripts', 'setup-hooks.mjs'))
  write(dir, '.githooks/pre-commit', '#!/bin/sh\nexit 0\n')
  return dir
}

function runNode(cwd: string, script: string, env: NodeJS.ProcessEnv = cleanEnv) {
  return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8', env })
}

function localHooksPath(dir: string) {
  return gitResult(dir, ['config', '--local', '--get', 'core.hooksPath'])
}

function runPrepare(cwd: string) {
  const match = /^node -e "(.*)"$/.exec(prepareCommand)
  assert.ok(match, `prepare 命令应为 node -e "...": ${prepareCommand}`)
  return spawnSync(process.execPath, ['-e', match[1]], { cwd, encoding: 'utf8', env: cleanEnv })
}

function envWithPath(path: string): NodeJS.ProcessEnv {
  const env = { ...cleanEnv }
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
  env.PATH = path
  return env
}

function assertOneLine(text: string, pattern: RegExp): void {
  const lines = text.trim().split(/\r?\n/)
  assert.equal(lines.length, 1, text)
  assert.match(lines[0], pattern)
}

function unpackedFixture(t: TestContext): string {
  const dir = tempDir(t, 'humanlike-unpacked-')
  copyFileSync(join(repoRoot, 'package.json'), join(dir, 'package.json'))
  for (const entry of packageJson.files) {
    if (/\.[^/]+$/.test(entry)) {
      mkdirSync(dirname(join(dir, entry)), { recursive: true })
      writeFileSync(join(dir, entry), '')
    } else {
      mkdirSync(join(dir, entry), { recursive: true })
    }
  }
  return dir
}

test('暂存含泄露的新文件时钩子非零退出', (t) => {
  const dir = hookRepo(t)
  const head = git(dir, 'rev-parse', 'HEAD').trim()
  write(dir, 'docs/leak.md', leak)
  git(dir, 'add', '-A')
  const result = commit(dir)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /docs\/leak\.md:1: error drive-path/)
  assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), head)
})

test('暂存含泄露且工作区还原干净时钩子仍非零退出', (t) => {
  const dir = hookRepo(t)
  const head = git(dir, 'rev-parse', 'HEAD').trim()
  write(dir, 'docs/leak.md', leak)
  git(dir, 'add', '-A')
  write(dir, 'docs/leak.md', clean)
  const result = commit(dir)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /docs\/leak\.md:1: error drive-path/)
  assert.equal(git(dir, 'show', '--no-color', ':docs/leak.md'), leak)
  assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), head)
})

test('暂存干净而工作区有未暂存泄露时钩子零退出', (t) => {
  const dir = hookRepo(t)
  write(dir, 'docs/clean.md', clean)
  git(dir, 'add', '-A')
  write(dir, 'docs/clean.md', leak)
  const result = commit(dir)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(git(dir, 'show', '--no-color', 'HEAD:docs/clean.md'), clean)
  assert.match(git(dir, 'status', '--porcelain'), /^ M docs\/clean\.md$/m)
})

test('无 HEAD 的首次提交含泄露时仍被拦', (t) => {
  const dir = tempDir(t, 'humanlike-hook-initial-')
  git(dir, 'init', '-q')
  write(dir, 'docs/leak.md', leak)
  git(dir, 'add', '-A')
  const result = commit(dir)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /docs\/leak\.md:1: error drive-path/)
})

test('setup-hooks 保留已有的非 .githooks 配置并打印一行', (t) => {
  const dir = setupRepo(t)
  git(dir, 'config', '--local', 'core.hooksPath', '.husky')
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(git(dir, 'config', '--local', '--get', 'core.hooksPath').trim(), '.husky')
  assertOneLine(result.stdout, /保留原值/)
  assert.match(result.stdout, /\.husky/)
})

test('setup-hooks 在未设置时写入 .githooks', (t) => {
  const dir = setupRepo(t)
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(git(dir, 'config', '--local', '--get', 'core.hooksPath').trim(), '.githooks')
})

test('setup-hooks 不在 git 仓时打印一行原因并退出 0', (t) => {
  const dir = tempDir(t, 'humanlike-setup-hooks-nogit-')
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  copyFileSync(setupHooks, join(dir, 'scripts', 'setup-hooks.mjs'))
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assertOneLine(result.stdout, /不在 git 仓/)
})

test('setup-hooks 在依赖副本中打印一行原因并退出 0', (t) => {
  const outer = setupRepo(t)
  const dir = join(outer, 'node_modules', 'fixture-package')
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  copyFileSync(setupHooks, join(dir, 'scripts', 'setup-hooks.mjs'))
  write(dir, '.githooks/pre-commit', '#!/bin/sh\nexit 0\n')
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assertOneLine(result.stdout, /不是仓根/)
  const current = localHooksPath(outer)
  assert.equal(current.status, 1, current.stdout + current.stderr)
})

test('setup-hooks 写入 core.hooksPath 失败时退出 1 并打印原因', (t) => {
  const dir = setupRepo(t)
  mkdirSync(join(dir, '.git', 'config.lock'))
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /写入 core\.hooksPath 失败/)
  assert.match(result.stderr, /config/)
  const current = localHooksPath(dir)
  assert.equal(current.status, 1, current.stdout + current.stderr)
})

test('setup-hooks 在本地配置无法读取时退出 1 并打印 git 原始错误', (t) => {
  const dir = setupRepo(t)
  rmSync(join(dir, '.git', 'config'))
  mkdirSync(join(dir, '.git', 'config'))
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /读取仓库信息失败/)
  assert.match(result.stderr, /unable to access '\.git[\\/]config'/)
  assert.match(result.stderr, /fatal:/)
})

test('setup-hooks 在全局配置损坏时退出 1 且不说成不在 git 仓', (t) => {
  const dir = setupRepo(t)
  const broken = join(dir, 'broken.gitconfig').replaceAll('\\', '/')
  writeFileSync(broken, 'bad line\n')
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'), {
    ...cleanEnv,
    GIT_CONFIG_GLOBAL: broken,
  })
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(result.stdout, '')
  assert.doesNotMatch(result.stdout + result.stderr, /不在 git 仓/)
  assert.match(result.stderr, /读取仓库信息失败/)
  assert.match(result.stderr, /bad config line 1 in file/)
  assert.match(result.stderr, /broken\.gitconfig/)
})

test('setup-hooks 在 .git 为文件的 worktree 中写入 .githooks', (t) => {
  const outer = setupRepo(t)
  git(outer, 'commit', '-q', '--allow-empty', '-m', 'base')
  const dir = join(tempDir(t, 'humanlike-setup-hooks-wt-'), 'wt')
  git(outer, 'worktree', 'add', '-q', dir)
  assert.match(readFileSync(join(dir, '.git'), 'utf8'), /^gitdir:/)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  copyFileSync(setupHooks, join(dir, 'scripts', 'setup-hooks.mjs'))
  write(dir, '.githooks/pre-commit', '#!/bin/sh\nexit 0\n')
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(git(dir, 'config', '--local', '--get', 'core.hooksPath').trim(), '.githooks')
})

test('package.json 的 files 不含 scripts 与 test', () => {
  const topLevel = new Set(packageJson.files.map((entry) => entry.replace(/^\.\//, '').split('/')[0]))
  assert.equal(topLevel.has('scripts'), false, packageJson.files.join(', '))
  assert.equal(topLevel.has('test'), false, packageJson.files.join(', '))
})

test('prepare 在 scripts/setup-hooks.mjs 缺失时安静成功', (t) => {
  const dir = unpackedFixture(t)
  rmSync(join(dir, 'scripts', 'setup-hooks.mjs'), { force: true })
  assert.equal(existsSync(join(dir, 'scripts', 'setup-hooks.mjs')), false)
  const result = runPrepare(dir)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('prepare 在 scripts/setup-hooks.mjs 存在时启用钩子', (t) => {
  const dir = setupRepo(t)
  const result = runPrepare(dir)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(git(dir, 'config', '--local', '--get', 'core.hooksPath').trim(), '.githooks')
})

test('setup-hooks 在缺少 .githooks/pre-commit 时打印一行原因并退出 0', (t) => {
  const dir = setupRepo(t)
  rmSync(join(dir, '.githooks', 'pre-commit'), { force: true })
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assertOneLine(result.stdout, /缺少 \.githooks\/pre-commit/)
  const current = localHooksPath(dir)
  assert.equal(current.status, 1, current.stdout + current.stderr)
})

test('setup-hooks 在 git 不可用时退出 1 并打印原因', (t) => {
  const dir = setupRepo(t)
  const emptyPath = tempDir(t, 'humanlike-setup-hooks-nogit-bin-')
  const result = runNode(dir, join(dir, 'scripts', 'setup-hooks.mjs'), envWithPath(emptyPath))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /git 不可用/)
  const current = localHooksPath(dir)
  assert.equal(current.status, 1, current.stdout + current.stderr)
})
