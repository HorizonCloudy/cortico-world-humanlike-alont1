import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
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

// 特殊字符路径按段 URL 编码后再导入。测试文件位于 test/ 目录。
function specialImportTest(rel: string): string {
  return [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('expects two', async () => {",
    `  const rel = ${JSON.stringify(rel)}`,
    "  const url = new URL('../' + rel.split('/').map(encodeURIComponent).join('/'), import.meta.url)",
    '  const { value } = await import(url)',
    '  assert.equal(value, 2)',
    '})',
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

// 受限机器不能创建符号链接。先用探针确认权限，再决定跳过或继续。
function canCreateSymlink(t: TestContext, dir: string, type?: 'file' | 'dir'): boolean {
  const probe = join(dir, '.symlink-probe')
  try {
    symlinkSync('probe-target', probe, type)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    if (code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN' || code === 'ENOSYS') {
      t.skip(`本机不能创建符号链接（${code}），跳过此用例。`)
      return false
    }
    throw error
  }
  rmSync(probe, { force: true })
  return true
}

function createJunction(link: string, target: string) {
  return spawnSync('cmd.exe', ['/d', '/c', `mklink /J "${link}" "${target}"`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
    env: cleanEnv,
  })
}

// junction 只能在 Windows 上用 cmd 创建。创建失败时跳过并写明原因。
function canCreateJunction(t: TestContext, dir: string): boolean {
  if (process.platform !== 'win32') {
    t.skip('junction 仅在 Windows 可用，跳过此用例。')
    return false
  }
  const target = join(dir, '.junction-probe-target')
  const link = join(dir, '.junction-probe-link')
  mkdirSync(target)
  const probe = createJunction(link, target)
  rmSync(link, { recursive: true, force: true })
  rmSync(target, { recursive: true, force: true })
  if (probe.status !== 0) {
    const detail = (probe.stderr || probe.stdout).trim() || `exit ${probe.status}`
    t.skip(`本机不能创建 junction（${detail}），跳过此用例。`)
    return false
  }
  return true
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

function assertUntrackedBoth(dir: string, source: string, sibling: string, result: ReturnType<typeof runGate>): void {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(lstatSync(join(dir, source)).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, source)), 'missing-target.mjs')
  assert.equal(readFileSync(join(dir, sibling), 'utf8'), 'sibling\n')
  assert.deepEqual(
    git(dir, 'ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(Boolean).sort(),
    [source, sibling].sort(),
  )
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

for (const [label, target] of [
  ['悬空符号链接', 'missing-target.mjs'],
  ['有效符号链接', 'real.mjs'],
] as const) {
  test(`red-proof 保留未跟踪的${label}源文件`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-symlink-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    // 与 Windows 默认一致。Git 在这里会把符号链接写成普通文件。
    git(dir, 'config', 'core.symlinks', 'false')
    write(dir, 'other.txt', 'a\n')
    write(dir, 'real.mjs', 'export const value = 2\n')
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
    if (!canCreateSymlink(t, dir)) return
    symlinkSync(target, join(dir, 'src.mjs'))

    const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, 'src.mjs')), target)
    assert.equal(git(dir, 'status', '--porcelain').trim(), '?? src.mjs')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

for (const name of ['中文 源[1].mjs', 'space name [x].mjs', 'bracket[1].mjs']) {
  test(`red-proof 保留名称含特殊字符的悬空符号链接源文件：${name}`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-symlink-name-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', 'false')
    write(dir, 'other.txt', 'a\n')
    write(dir, 'test/red.test.mjs', [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "test('expects two', async () => {",
      `  const url = new URL('../' + encodeURIComponent(${JSON.stringify(name)}), import.meta.url)`,
      '  const { value } = await import(url)',
      '  assert.equal(value, 2)',
      '})',
      '',
    ].join('\n'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (!canCreateSymlink(t, dir)) return
    symlinkSync('missing-target.mjs', join(dir, name))

    const result = runGate(dir, ['--red-proof', name, 'test/red.test.mjs'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(lstatSync(join(dir, name)).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, name)), 'missing-target.mjs')
    assert.equal(git(dir, 'ls-files', '-z', '--others', '--exclude-standard'), `${name}\0`)
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

for (const coreSymlinks of ['false', 'true'] as const) {
  test(`red-proof 保留未跟踪的目录型悬空符号链接源文件（core.symlinks=${coreSymlinks}）`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-symlink-dir-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', coreSymlinks)
    write(dir, 'other.txt', 'a\n')
    write(dir, 'test/red.test.mjs', [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "test('expects two', async () => {",
      "  const { value } = await import('../src.mjs/value.mjs')",
      '  assert.equal(value, 2)',
      '})',
      '',
    ].join('\n'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (!canCreateSymlink(t, dir, 'dir')) return
    symlinkSync('future-dir', join(dir, 'src.mjs'), 'dir')

    const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, 'src.mjs')), 'future-dir')
    assert.equal(git(dir, 'status', '--porcelain').trim(), '?? src.mjs')
    // 目标在 gate 运行后才出现。文件型链接不能指向目录，stat 会抛 EPERM。
    write(dir, 'future-dir/value.mjs', 'export const value = 2\n')
    assert.equal(statSync(join(dir, 'src.mjs')).isDirectory(), true)
    assert.equal(readFileSync(join(dir, 'src.mjs', 'value.mjs'), 'utf8'), 'export const value = 2\n')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

test('red-proof 保留已跟踪文件改成的悬空符号链接源文件', (t) => {
  const dir = proofRepo(t)
  if (!canCreateSymlink(t, dir)) return
  rmSync(join(dir, 'src.mjs'))
  symlinkSync('missing-target.mjs', join(dir, 'src.mjs'))

  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, 'src.mjs')), 'missing-target.mjs')
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 2\n')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

for (const coreSymlinks of ['false', 'true'] as const) {
  test(`red-proof 保留暂存删除后的悬空符号链接源文件（core.symlinks=${coreSymlinks}）`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-symlink-staged-delete-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', coreSymlinks)
    write(dir, 'src.mjs', 'export const value = 1\n')
    write(dir, 'other.txt', 'a\n')
    write(dir, 'test/red.test.mjs', plainTest('../src.mjs'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    git(dir, 'rm', '--cached', '-q', '-f', '--', 'src.mjs')
    if (!canCreateSymlink(t, dir)) return
    rmSync(join(dir, 'src.mjs'), { force: true })
    symlinkSync('missing-target.mjs', join(dir, 'src.mjs'))
    const statusBefore = git(dir, 'status', '--porcelain')
    assert.match(statusBefore, /^D  src\.mjs$/m)
    assert.match(statusBefore, /^\?\? src\.mjs$/m)
    assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), '')

    const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, 'src.mjs')), 'missing-target.mjs')
    assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
    assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), '')
    assert.equal(git(dir, 'stash', 'list').trim(), '')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

for (const coreSymlinks of ['false', 'true'] as const) {
  test(`red-proof 拒绝目录被符号链接替换的源文件（core.symlinks=${coreSymlinks}）`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-dir-replaced-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', coreSymlinks)
    write(dir, 'src.mjs/value.mjs', 'export const value = 1\n')
    write(dir, 'realdir/value.mjs', 'export const value = 2\n')
    write(dir, 'other.txt', 'a\n')
    write(dir, 'test/red.test.mjs', [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "test('expects two', async () => {",
      "  const { value } = await import('../src.mjs/value.mjs')",
      '  assert.equal(value, 2)',
      '})',
      '',
    ].join('\n'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (!canCreateSymlink(t, dir, 'dir')) return
    rmSync(join(dir, 'src.mjs'), { recursive: true, force: true })
    symlinkSync('realdir', join(dir, 'src.mjs'), 'dir')
    const statusBefore = git(dir, 'status', '--porcelain')
    const stageBefore = git(dir, 'ls-files', '--stage', '--', 'src.mjs')
    assert.match(statusBefore, /src\.mjs/, statusBefore)

    const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: FAIL 读取索引状态失败/)
    assert.match(result.stdout, /索引路径与目标不一致/)
    assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
    assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), stageBefore)
    assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, 'src.mjs')), 'realdir')
    assert.equal(git(dir, 'stash', 'list').trim(), '')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

// 一次证明前后的暂存区和工作区都要比。状态码相同仍可能把索引中的内容换掉。
function proofState(dir: string) {
  assert.equal(git(dir, 'stash', 'list'), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof'), '')
  return {
    status: git(dir, 'status', '--porcelain', '-z'),
    index: git(dir, 'ls-files', '--stage', '-z'),
  }
}

function checkProof(
  dir: string, src: string, expected: 0 | 2, message: string, env: NodeJS.ProcessEnv = cleanEnv,
): void {
  const before = proofState(dir)
  const result = runGate(dir, ['--red-proof', src, 'test/red.test.mjs'], env)
  assert.equal(result.status, expected, result.stdout + result.stderr)
  assert.ok(result.stdout.includes(message), result.stdout + result.stderr)
  assert.deepEqual(proofState(dir), before, src)
}

// 用文件内容做断言，文件名可以没有扩展名，在 POSIX 也可含字面反斜杠。
function expectsSource(src: string): string {
  return [
    "import assert from 'node:assert/strict'",
    "import { readFileSync } from 'node:fs'",
    "import test from 'node:test'",
    `test('requires working copy', () => assert.equal(readFileSync(${JSON.stringify(src)}, 'utf8'), 'working\\n'))`,
    '',
  ].join('\n')
}

function checkLiteralPaths(t: TestContext, pairs: readonly (readonly [string, string])[], absolute = false): void {
  const dir = tempDir(t, 'humanlike-literal-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  for (const [src, sibling] of pairs) {
    write(dir, src, 'base\n')
    write(dir, sibling, 'sibling\n')
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  for (const [src, sibling] of pairs) {
    const path = join(dir, src)
    const arg = !absolute ? src : process.platform === 'win32' && path[1] === ':'
      ? path.slice(0, 1).toLowerCase() + path.slice(1) : path
    write(dir, 'test/red.test.mjs', expectsSource(src))
    write(dir, sibling, 'index sibling\n')
    git(dir, 'add', '--', ':(literal)' + sibling.split(sep).join('/'))
    write(dir, sibling, 'working sibling\n')
    checkProof(dir, arg, 2, '没有改动，无法证明测试变红')
    assert.equal(readFileSync(path, 'utf8'), 'base\n')
    assert.equal(readFileSync(join(dir, sibling), 'utf8'), 'working sibling\n')
    write(dir, src, 'index\n')
    git(dir, 'add', '--', ':(literal)' + src.split(sep).join('/'))
    write(dir, src, 'working\n')
    checkProof(dir, arg, 0, 'red-proof: PASS')
    assert.equal(readFileSync(path, 'utf8'), 'working\n')
    assert.equal(readFileSync(join(dir, sibling), 'utf8'), 'working sibling\n')
  }
}

test('red-proof 字面路径：花括号、感叹号与带方括号目录的反斜杠形式', (t) => {
  checkLiteralPaths(t, [
    ['be{1,2}', 'be1'], ['!src[1].mjs', '!src1.mjs'], ['dir[1]\\src.mjs', 'dir1\\src.mjs'],
  ])
})

test('red-proof 字面路径：星号、问号和冒号开头的 pathspec', (t) => {
  if (process.platform === 'win32') return t.skip('Windows 文件名不允许星号、问号或冒号')
  checkLiteralPaths(t, [
    ['src*', 'src-more'], ['src?', 'src0'], [':src', 'src'], [':(literal)x', 'x'],
    [':(glob)x', 'x'], [':!x', 'x'],
  ])
})

test('red-proof 字面路径：仓内绝对路径，Windows 盘符用小写', (t) => {
  checkLiteralPaths(t, [['src[1].mjs', 'src1.mjs']], true)
})

test('red-proof 链接目标：两级链接、绝对路径和中文 emoji 不改写目标', (t) => {
  const dir = proofRepo(t)
  if (!canCreateSymlink(t, dir, 'file')) return
  // Git 不负责恢复链接时也必须保留原始目标文本，不能把链展开成末端文件。
  git(dir, 'config', 'core.symlinks', 'false')
  const name = '测试🌱.mjs'
  const src = join(dir, 'src.mjs')
  write(dir, name, 'export const value = 2\n')
  symlinkSync(name, join(dir, 'via.mjs'), 'file')
  for (const target of ['via.mjs', join(dir, name), name]) {
    unlinkSync(src)
    symlinkSync(target, src, 'file')
    const original = readlinkSync(src)
    checkProof(dir, 'src.mjs', 0, 'red-proof: PASS')
    assert.equal(lstatSync(src).isSymbolicLink(), true)
    assert.equal(readlinkSync(src), original)
    assert.equal(readlinkSync(join(dir, 'via.mjs')), name)
    assert.equal(readFileSync(src, 'utf8'), 'export const value = 2\n')
  }
})

test('red-proof 链接目标：POSIX 自环在快照时拒收，链接和索引不变', (t) => {
  if (process.platform === 'win32') return t.skip('此断言针对 POSIX stat 返回的 ELOOP，Windows 用 PowerShell 读链接类型')
  const dir = proofRepo(t)
  if (!canCreateSymlink(t, dir, 'file')) return
  const src = join(dir, 'src.mjs')
  unlinkSync(src)
  symlinkSync('src.mjs', src, 'file')
  checkProof(dir, 'src.mjs', 2, '无法安全快照')
  assert.equal(readlinkSync(src), 'src.mjs')
  assert.deepEqual(probeEntries(dir), [])
})

test('red-proof 路径大小写：只有小写索引条目时大写路径不能取用它', (t) => {
  const dir = proofRepo(t)
  if (existsSync(join(dir, 'SRC.MJS'))) return t.skip('此用例要求工作区区分文件名大小写')
  checkProof(dir, 'SRC.MJS', 2, 'SRC.MJS 没有改动')
  assert.equal(existsSync(join(dir, 'SRC.MJS')), false)
  assertHalfStagedRestored(dir)
})

test('red-proof 路径大小写：同目录大小写文件并存，互不重置', (t) => {
  const probe = tempDir(t, 'humanlike-case-')
  write(probe, 'src.mjs', 'lower\n')
  if (existsSync(join(probe, 'SRC.MJS'))) return t.skip('此文件系统不支持两个仅大小写不同的文件并存')
  checkLiteralPaths(t, [['SRC.MJS', 'src.mjs']])
})

test('red-proof 索引异常：真实未合并条目与单个非零阶段在保存前拒收', (t) => {
  const dir = proofRepo(t)
  const blobs = [
    git(dir, 'rev-parse', 'HEAD:src.mjs').trim(),
    git(dir, 'rev-parse', ':src.mjs').trim(),
    git(dir, 'hash-object', '-w', 'src.mjs').trim(),
  ]
  const entries = blobs.map((sha, i) => `100644 ${sha} ${i + 1}\tsrc.mjs\n`)
  for (const rows of [entries, entries.slice(1, 2)]) {
    git(dir, 'update-index', '--force-remove', '--', 'src.mjs')
    const result = spawnSync('git', ['update-index', '--index-info'], {
      cwd: dir, encoding: 'utf8', env: cleanEnv, input: rows.join(''),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(dir, 'ls-files', '--unmerged', '--', 'src.mjs'), rows.join(''))
    const reason = rows.length === 1 ? '无法解析索引条目' : '索引有 3 个阶段'
    checkProof(dir, 'src.mjs', 2, '读取索引状态失败：' + reason)
    assert.equal(readFileSync(join(dir, 'src.mjs'), 'utf8'), 'export const value = 3\n')
  }
})

test('red-proof 索引异常：字段残缺、路径不匹配和重复条目各有原因', (t) => {
  const dir = proofRepo(t)
  const scratch = tempDir(t, 'humanlike index-')
  const preload = join(scratch, 'stage.cjs').replaceAll('\\', '/')
  const marker = join(scratch, 'injected')
  writeFileSync(preload, [
    "const cp = require('node:child_process')",
    "const fs = require('node:fs')",
    'const run = cp.spawnSync',
    'cp.spawnSync = function(command, args, options) {',
    '  const result = run(command, args, options)',
    "  if (command === 'git' && args.includes('ls-files') && args.includes('--stage') && result.status === 0) {",
    '    fs.writeFileSync(process.env.STAGE_MARKER, result.stdout)',
    '    result.stdout = process.env.STAGE_OUTPUT',
    '  }',
    '  return result',
    '}',
    "require('node:module').syncBuiltinESMExports()",
  ].join('\n'))
  const row = git(dir, 'ls-files', '--stage', '--', 'src.mjs')
  for (const [output, reason] of [
    ['no-tab\n', '无法解析索引条目'],
    ['100644\tsrc.mjs\n', '无法解析索引条目'],
    [row.replace('src.mjs', 'other.txt'), '索引路径与目标不一致'],
    [row + row, '索引有 2 个阶段'],
  ] as const) {
    rmSync(marker, { force: true })
    checkProof(dir, 'src.mjs', 2, '读取索引状态失败：' + reason, {
      ...cleanEnv, NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, STAGE_OUTPUT: output, STAGE_MARKER: marker,
    })
    assert.equal(readFileSync(marker, 'utf8'), row)
    assertHalfStagedRestored(dir)
  }
})

// 观察器测试文件。red-proof 运行期间私有引用还没删，测试进程先记下保存点的父提交数
// 写到仓库外的文件，再故意失败让证明变红，走到完整的恢复路径。
function parentCountObserver(): string {
  return [
    "import { spawnSync } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('observer records save point parents', () => {",
    "  const refs = spawnSync('git', ['for-each-ref', '--format=%(refname)', 'refs/gate-red-proof'], { encoding: 'utf8' })",
    "  const lines = refs.stdout.split('\\n').filter(Boolean).map((line) => line.trim())",
    "  const out = lines.map((line) => {",
    "    const parents = spawnSync('git', ['rev-list', '--parents', '-n', '1', line], { encoding: 'utf8' })",
    "    return line + ' parents=' + (parents.stdout.trim().split(' ').length - 1)",
    '  })',
    "  writeFileSync(process.env.PARENT_OUT, out.join('\\n'))",
    "  assert.fail('observer always fails so the proof turns red')",
    '})',
    '',
  ].join('\n')
}

test('red-proof 攻击核实：未跟踪判定五种状态的恢复与保存点父提交数', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-untracked-kinds-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'src.mjs', 'export const value = 1\n')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', parentCountObserver())
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')

  // 标记文件放在仓库外，不进 git status。
  const scratch = tempDir(t, 'humanlike-red-proof-untracked-kinds-observer-')
  const marker = join(scratch, 'parents.txt')

  const runRound = (src: string, expectedParents: number) => {
    const before = proofState(dir)
    rmSync(marker, { force: true })
    const result = runGate(dir, ['--red-proof', src, 'test/red.test.mjs'], { ...cleanEnv, PARENT_OUT: marker })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(existsSync(marker), true, '观察器必须在私有引用存活期间写出父提交数')
    const observed = readFileSync(marker, 'utf8').trim()
    const match = /^refs\/gate-red-proof\/\S+ parents=(\d+)$/m.exec(observed)
    assert.ok(match, observed)
    assert.equal(Number(match[1]), expectedParents, observed)
    assert.deepEqual(proofState(dir), before, src)
    assert.deepEqual(probeEntries(dir), [])
  }

  // 真正未跟踪（??）：文件存在，且 HEAD 与索引都没有该路径的条目 → 带第三父提交的保存点。
  write(dir, 'new.mjs', 'working\n')
  assert.equal(git(dir, 'status', '--porcelain'), '?? new.mjs\n')
  runRound('new.mjs', 3)
  assert.equal(git(dir, 'status', '--porcelain'), '?? new.mjs\n')
  assert.equal(readFileSync(join(dir, 'new.mjs'), 'utf8'), 'working\n')
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'new.mjs'), '')

  // 新增已暂存（A）：内容由索引树承载 → 两个父提交。
  git(dir, 'add', '--', 'new.mjs')
  assert.equal(git(dir, 'status', '--porcelain'), 'A  new.mjs\n')
  runRound('new.mjs', 2)
  assert.equal(git(dir, 'status', '--porcelain'), 'A  new.mjs\n')
  assert.equal(git(dir, 'show', ':new.mjs'), 'working\n')
  assert.equal(readFileSync(join(dir, 'new.mjs'), 'utf8'), 'working\n')

  // 新增暂存后再改（AM）：索引条目与工作区改动分别由索引树与 stash 树承载 → 两个父提交。
  write(dir, 'new.mjs', 'working2\n')
  assert.equal(git(dir, 'status', '--porcelain'), 'AM new.mjs\n')
  runRound('new.mjs', 2)
  assert.equal(git(dir, 'status', '--porcelain'), 'AM new.mjs\n')
  assert.equal(git(dir, 'show', ':new.mjs'), 'working\n')
  assert.equal(readFileSync(join(dir, 'new.mjs'), 'utf8'), 'working2\n')

  // 新增暂存后从工作区删除（AD）：文件不存在且索引有条目 → 两个父提交。
  rmSync(join(dir, 'new.mjs'))
  assert.equal(git(dir, 'status', '--porcelain'), 'AD new.mjs\n')
  runRound('new.mjs', 2)
  assert.equal(git(dir, 'status', '--porcelain'), 'AD new.mjs\n')
  assert.equal(git(dir, 'show', ':new.mjs'), 'working\n')
  assert.equal(existsSync(join(dir, 'new.mjs')), false)
  // 清掉暂存条目，让下一个状态从干净基线开始。
  git(dir, 'update-index', '--force-remove', '--', 'new.mjs')

  // 已跟踪但工作区缺失（" D"）：HEAD 有条目，路径按 tracked 恢复 → 两个父提交。
  rmSync(join(dir, 'src.mjs'))
  assert.equal(git(dir, 'status', '--porcelain'), ' D src.mjs\n')
  runRound('src.mjs', 2)
  assert.equal(git(dir, 'status', '--porcelain'), ' D src.mjs\n')
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 1\n')
  assert.equal(existsSync(join(dir, 'src.mjs')), false)
})

// 与 gate 的 symlinkType 同款：PowerShell 读链接类型。用来断言 junction 没有被降级成别的形态。
function readLinkType(abs: string): string {
  const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::Out.Write((Get-Item -LiteralPath $env:GATE_LINK_PATH -Force).LinkType)'],
  { encoding: 'utf8', env: { ...cleanEnv, GATE_LINK_PATH: abs } })
  assert.equal(probe.status, 0, (probe.stderr || '') + (probe.stdout || ''))
  return probe.stdout.trim()
}

test('red-proof 攻击核实：Windows 自环符号链接能安全快照并完成证明', (t) => {
  if (process.platform !== 'win32') return t.skip('POSIX 的自环拒收分支已有用例；这条补 Windows 上可安全快照的分支')
  const dir = proofRepo(t)
  if (!canCreateSymlink(t, dir, 'file')) return
  const src = join(dir, 'src.mjs')
  unlinkSync(src)
  symlinkSync('src.mjs', src, 'file')
  checkProof(dir, 'src.mjs', 0, 'red-proof: PASS')
  assert.equal(lstatSync(src).isSymbolicLink(), true, '自环必须以符号链接原样恢复')
  assert.equal(readlinkSync(src), 'src.mjs')
  assert.deepEqual(probeEntries(dir), [])
})

test('red-proof 攻击核实：Windows 大写路径打小写索引条目按没有改动拒收', (t) => {
  if (process.platform !== 'win32') return t.skip('此分支针对大小写不敏感文件系统上的 Windows 行为')
  const dir = proofRepo(t)
  // NTFS 不区分大小写：SRC.MJS 在工作区能解析到 src.mjs，但 git 索引与 status 里没有这个条目。
  if (!existsSync(join(dir, 'SRC.MJS'))) return t.skip('此用例要求文件系统不区分大小写')
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'SRC.MJS'), '')
  checkProof(dir, 'SRC.MJS', 2, 'SRC.MJS 没有改动')
  assertHalfStagedRestored(dir)
})

test('red-proof 攻击核实：Windows 子目录 junction 源文件在改动仓库前拒收', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-subdir-junction-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', plainTest('../src.mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  if (!canCreateJunction(t, dir)) return
  const target = tempDir(t, 'humanlike-red-proof-subdir-junction-target-')
  write(target, 'value.mjs', 'export const value = 2\n')
  mkdirSync(join(dir, 'sub'), { recursive: true })
  const link = join(dir, 'sub', 'link')
  const created = createJunction(link, target)
  assert.equal(created.status, 0, created.stderr + created.stdout)
  const linkText = readlinkSync(link)
  checkProof(dir, 'sub/link', 2, 'sub/link 是 Windows junction')
  assert.match(readLinkType(link), /Junction/, 'junction 不能被降级')
  assert.equal(readlinkSync(link), linkText)
  assert.equal(readFileSync(join(target, 'value.mjs'), 'utf8'), 'export const value = 2\n')
  assert.deepEqual(probeEntries(dir), [])
})

test('red-proof 攻击核实：Windows 符号链接指向 junction 时完成证明且两者原样', (t) => {
  if (process.platform !== 'win32') return t.skip('junction 与目录型符号链接的组合只在 Windows 上成立')
  const dir = tempDir(t, 'humanlike-red-proof-link-to-junction-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('expects two', async () => {",
    "  const { value } = await import('../src.mjs/value.mjs')",
    '  assert.equal(value, 2)',
    '})',
    '',
  ].join('\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  if (!canCreateJunction(t, dir)) return
  if (!canCreateSymlink(t, dir, 'dir')) return
  const target = tempDir(t, 'humanlike-red-proof-link-to-junction-target-')
  write(target, 'value.mjs', 'export const value = 2\n')
  const junctionHome = tempDir(t, 'humanlike-red-proof-link-to-junction-home-')
  const junction = join(junctionHome, 'junction')
  const created = createJunction(junction, target)
  assert.equal(created.status, 0, created.stderr + created.stdout)
  // 源文件是目录型符号链接，指向仓库外的 junction。
  symlinkSync(junction, join(dir, 'src.mjs'), 'dir')
  checkProof(dir, 'src.mjs', 0, 'red-proof: PASS')
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, '链接必须原样恢复')
  assert.equal(readlinkSync(join(dir, 'src.mjs')), junction)
  assert.equal(readFileSync(join(dir, 'src.mjs', 'value.mjs'), 'utf8'), 'export const value = 2\n')
  assert.equal(readLinkType(junction), 'Junction', 'junction 不能被降级')
  assert.equal(readFileSync(join(target, 'value.mjs'), 'utf8'), 'export const value = 2\n')
  assert.deepEqual(probeEntries(dir), [])
})

test('red-proof 攻击核实：Windows 无关 junction 在证明后保持原样', (t) => {
  if (process.platform !== 'win32') return t.skip('junction 仅在 Windows 有意义')
  const dir = proofRepo(t)
  if (!canCreateJunction(t, dir)) return
  const target = tempDir(t, 'humanlike-red-proof-unrelated-junction-target-')
  write(target, 'note.txt', 'keep\n')
  const link = join(dir, 'docs-link')
  const created = createJunction(link, target)
  assert.equal(created.status, 0, created.stderr + created.stdout)
  const linkText = readlinkSync(link)
  checkProof(dir, 'src.mjs', 0, 'red-proof: PASS')
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readlinkSync(link), linkText)
  assert.equal(readLinkType(link), 'Junction')
  assert.equal(readFileSync(join(link, 'note.txt'), 'utf8'), 'keep\n')
  assert.deepEqual(probeEntries(dir), [])
})

test('red-proof 攻击核实：Windows 目录型链接的已跟踪与暂存删除变体', (t) => {
  if (process.platform !== 'win32') return t.skip('目录型符号链接的恢复分支（按链接类型重建）只在 Windows 上有平台差异')
  // 已跟踪变体：半暂存源文件被替换成目录型悬空链接，证明后链接与索引都原样。
  const dir = proofRepo(t)
  if (!canCreateSymlink(t, dir, 'dir')) return
  rmSync(join(dir, 'src.mjs'))
  symlinkSync('future-dir', join(dir, 'src.mjs'), 'dir')
  checkProof(dir, 'src.mjs', 0, 'red-proof: PASS')
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true)
  assert.equal(readlinkSync(join(dir, 'src.mjs')), 'future-dir')
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 2\n')
  // 目标在证明后才出现。目录型链接必须能穿透到目录，文件型链接做不到。
  write(dir, 'future-dir/value.mjs', 'export const value = 2\n')
  assert.equal(statSync(join(dir, 'src.mjs')).isDirectory(), true)
  assert.deepEqual(probeEntries(dir), [])

  // 暂存删除变体：索引条目被删后路径重建成目录型悬空链接，两种状态都要原样恢复。
  const dir2 = tempDir(t, 'humanlike-red-proof-dir-link-staged-delete-')
  installGate(dir2)
  git(dir2, 'init', '-q', '-b', 'main')
  write(dir2, 'src.mjs', 'export const value = 1\n')
  write(dir2, 'other.txt', 'a\n')
  write(dir2, 'test/red.test.mjs', plainTest('../src.mjs'))
  git(dir2, 'add', '-A')
  git(dir2, 'commit', '-q', '-m', 'base')
  git(dir2, 'rm', '--cached', '-q', '-f', '--', 'src.mjs')
  rmSync(join(dir2, 'src.mjs'), { force: true })
  symlinkSync('future-dir', join(dir2, 'src.mjs'), 'dir')
  const statusBefore = git(dir2, 'status', '--porcelain')
  assert.match(statusBefore, /^D  src\.mjs$/m)
  assert.match(statusBefore, /^\?\? src\.mjs$/m)
  const result = runGate(dir2, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(lstatSync(join(dir2, 'src.mjs')).isSymbolicLink(), true)
  assert.equal(readlinkSync(join(dir2, 'src.mjs')), 'future-dir')
  assert.equal(git(dir2, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir2, 'ls-files', '--stage', '--', 'src.mjs'), '')
  write(dir2, 'future-dir/value.mjs', 'export const value = 2\n')
  assert.equal(statSync(join(dir2, 'src.mjs')).isDirectory(), true)
  assert.equal(git(dir2, 'stash', 'list').trim(), '')
  assert.equal(git(dir2, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  assert.deepEqual(probeEntries(dir2), [])
})

test('red-proof 攻击核实：Windows 目录型探针清理失败时拒收并报告残留', (t) => {
  if (process.platform !== 'win32') return t.skip('目录型探针由链接类型决定，非 Windows 的探针都是文件型')
  const run = probeDeletionProof(t, 'deny', 'dir')
  if (!run) return
  const { dir, result, probe, statusBefore, stageBefore } = run
  // 两种删除都失败。gate 报告残留，并在改动仓库前中止。
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: FAIL 无法创建符号链接/)
  assert.match(result.stdout, /删除探针符号链接失败/)
  assert.ok(result.stdout.includes(`残留 ${probe}`), result.stdout)
  assert.equal(lstatSync(probe).isSymbolicLink(), true)
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, 'src.mjs')), 'missing-target.mjs')
  // 残留的探针自己是一条未跟踪项。去掉它那一行后，status 必须与运行前一致。
  const statusWithoutProbe = git(dir, 'status', '--porcelain')
    .split('\n')
    .filter((line) => !line.includes('.gate-red-proof-probe-'))
  assert.equal(statusWithoutProbe.join('\n'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), stageBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 攻击核实：Windows PowerShell 读不到链接类型时在改动仓库前拒收', (t) => {
  if (process.platform !== 'win32') return t.skip('只有 Windows 用 PowerShell 读链接类型')
  const dir = proofRepo(t)
  if (!canCreateSymlink(t, dir, 'file')) return
  const src = join(dir, 'src.mjs')
  unlinkSync(src)
  symlinkSync('missing-target.mjs', src, 'file')

  const scratch = tempDir(t, 'humanlike-red-proof-powershell-reject-')
  const preload = join(scratch, 'powershell.cjs').replaceAll('\\', '/')
  const marker = join(scratch, 'injected.json')
  // 包装 spawnSync：只拦截 gate 调 powershell.exe 的那一次，其余调用走原始实现。
  writeFileSync(preload, [
    "const cp = require('node:child_process')",
    "const fs = require('node:fs')",
    'const real = cp.spawnSync',
    'cp.spawnSync = function (command, args, options) {',
    "  if (command === 'powershell.exe') {",
    "    fs.writeFileSync(process.env.PS_MARKER, JSON.stringify({ command, args: (args || []).slice(0, 2) }))",
    "    if (process.env.PS_MODE === 'fail') return { status: 1, stderr: '注入的 PowerShell 失败', stdout: '', error: null }",
    "    return { status: 0, stdout: process.env.PS_GARBAGE, stderr: '', error: null }",
    '  }',
    '  return real.apply(this, arguments)',
    '}',
    '',
  ].join('\n'))
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  for (const [mode, extra, reason] of [
    ['fail', { PS_MODE: 'fail' }, '注入的 PowerShell 失败'],
    ['garbage', { PS_GARBAGE: 'not-json' }, '无法解析 PowerShell 输出'],
  ] as const) {
    rmSync(marker, { force: true })
    const before = proofState(dir)
    const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], {
      ...cleanEnv, NODE_OPTIONS: `--require ${quoted}`, PS_MARKER: marker, ...extra,
    })
    assert.equal(existsSync(marker), true, 'PowerShell 注入必须执行')
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: FAIL 无法安全快照/)
    assert.ok(result.stdout.includes(reason), result.stdout + result.stderr)
    assert.equal(lstatSync(src).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(src), 'missing-target.mjs')
    assert.deepEqual(proofState(dir), before, mode)
    assert.equal(git(dir, 'stash', 'list').trim(), '')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
    assert.deepEqual(probeEntries(dir), [])
  }
})

test('red-proof 不把兄弟文件改动误报为方括号名源文件的改动', (t) => {
  const cleanDir = tempDir(t, 'humanlike-red-proof-bracket-clean-')
  installGate(cleanDir)
  git(cleanDir, 'init', '-q', '-b', 'main')
  write(cleanDir, 'src[1].mjs', 'export const value = 1\n')
  write(cleanDir, 'src1.mjs', 's1\n')
  write(cleanDir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
  git(cleanDir, 'add', '-A')
  git(cleanDir, 'commit', '-q', '-m', 'base')
  write(cleanDir, 'src1.mjs', 's1-modified\n')
  const cleanStatusBefore = git(cleanDir, 'status', '--porcelain')
  const clean = runGate(cleanDir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
  assert.equal(clean.status, 2, clean.stdout + clean.stderr)
  assert.match(clean.stdout, /src\[1\]\.mjs 没有改动/)
  assert.equal(git(cleanDir, 'status', '--porcelain'), cleanStatusBefore)
  assert.equal(readFileSync(join(cleanDir, 'src[1].mjs'), 'utf8'), 'export const value = 1\n')
  assert.equal(readFileSync(join(cleanDir, 'src1.mjs'), 'utf8'), 's1-modified\n')
  assert.equal(git(cleanDir, 'stash', 'list').trim(), '')
  assert.equal(git(cleanDir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')

  const dirtyDir = tempDir(t, 'humanlike-red-proof-bracket-dirty-')
  installGate(dirtyDir)
  git(dirtyDir, 'init', '-q', '-b', 'main')
  write(dirtyDir, 'src[1].mjs', 'export const value = 1\n')
  write(dirtyDir, 'src1.mjs', 's1\n')
  write(dirtyDir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
  git(dirtyDir, 'add', '-A')
  git(dirtyDir, 'commit', '-q', '-m', 'base')
  write(dirtyDir, 'src[1].mjs', 'export const value = 3\n')
  const dirty = runGate(dirtyDir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
  assert.equal(dirty.status, 0, dirty.stdout + dirty.stderr)
  assert.match(dirty.stdout, /red-proof: PASS/)
  assert.equal(readFileSync(join(dirtyDir, 'src[1].mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(readFileSync(join(dirtyDir, 'src1.mjs'), 'utf8'), 's1\n')
  assert.equal(git(dirtyDir, 'status', '--porcelain'), ' M src[1].mjs\n')
  assert.equal(git(dirtyDir, 'stash', 'list').trim(), '')
  assert.equal(git(dirtyDir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 保留方括号名源文件的半暂存兄弟索引', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-bracket-sibling-index-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'src[1].mjs', 'export const value = 1\n')
  write(dir, 'src1.mjs', 's1\n')
  write(dir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'src[1].mjs', 'export const value = 3\n')
  write(dir, 'src1.mjs', 's1-staged\n')
  git(dir, 'add', '--', 'src1.mjs')
  write(dir, 'src1.mjs', 's1-work\n')
  const statusBefore = git(dir, 'status', '--porcelain')
  const stageBefore = git(dir, 'ls-files', '--stage')
  assert.match(statusBefore, /^MM src1\.mjs$/m)
  assert.match(statusBefore, /^ M src\[1\]\.mjs$/m)
  const result = runGate(dir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(readFileSync(join(dir, 'src[1].mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(readFileSync(join(dir, 'src1.mjs'), 'utf8'), 's1-work\n')
  assert.equal(git(dir, 'show', ':src1.mjs'), 's1-staged\n')
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage'), stageBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

for (const coreSymlinks of ['false', 'true'] as const) {
  test(`red-proof 保留方括号名悬空链接与未跟踪兄弟（core.symlinks=${coreSymlinks}）`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-bracket-untracked-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', coreSymlinks)
    write(dir, 'other.txt', 'a\n')
    write(dir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (!canCreateSymlink(t, dir)) return
    write(dir, 'src1.mjs', 'sibling\n')
    symlinkSync('missing-target.mjs', join(dir, 'src[1].mjs'))
    const result = runGate(dir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
    assertUntrackedBoth(dir, 'src[1].mjs', 'src1.mjs', result)
  })
}

test('red-proof 保留空格加方括号名悬空链接与未跟踪兄弟', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-space-bracket-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'core.symlinks', 'false')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', specialImportTest('src [x].mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  if (!canCreateSymlink(t, dir)) return
  write(dir, 'src x.mjs', 'sibling\n')
  symlinkSync('missing-target.mjs', join(dir, 'src [x].mjs'))
  const result = runGate(dir, ['--red-proof', 'src [x].mjs', 'test/red.test.mjs'])
  assertUntrackedBoth(dir, 'src [x].mjs', 'src x.mjs', result)
})

test('red-proof 保留目录名带方括号的悬空链接与未跟踪兄弟', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-dir-bracket-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'core.symlinks', 'false')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', specialImportTest('dir[1]/src.mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  if (!canCreateSymlink(t, dir)) return
  write(dir, 'dir1/src.mjs', 'sibling\n')
  mkdirSync(join(dir, 'dir[1]'), { recursive: true })
  symlinkSync('missing-target.mjs', join(dir, 'dir[1]', 'src.mjs'))
  const result = runGate(dir, ['--red-proof', 'dir[1]/src.mjs', 'test/red.test.mjs'])
  assertUntrackedBoth(dir, 'dir[1]/src.mjs', 'dir1/src.mjs', result)
})

for (const coreSymlinks of ['false', 'true'] as const) {
  test(`red-proof 保留已跟踪方括号名悬空链接与未跟踪兄弟（core.symlinks=${coreSymlinks}）`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-tracked-bracket-untracked-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', coreSymlinks)
    write(dir, 'src[1].mjs', 'export const value = 1\n')
    write(dir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (!canCreateSymlink(t, dir)) return
    write(dir, 'src1.mjs', 'sibling\n')
    rmSync(join(dir, 'src[1].mjs'))
    symlinkSync('missing-target.mjs', join(dir, 'src[1].mjs'))
    const statusBefore = git(dir, 'status', '--porcelain')
    const stageBefore = git(dir, 'ls-files', '--stage')
    assert.match(statusBefore, /^ T src\[1\]\.mjs$/m)
    assert.match(statusBefore, /^\?\? src1\.mjs$/m)
    const result = runGate(dir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(lstatSync(join(dir, 'src[1].mjs')).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, 'src[1].mjs')), 'missing-target.mjs')
    assert.equal(readFileSync(join(dir, 'src1.mjs'), 'utf8'), 'sibling\n')
    assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
    assert.equal(git(dir, 'ls-files', '--stage'), stageBefore)
    assert.equal(git(dir, 'stash', 'list').trim(), '')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

for (const coreSymlinks of ['false', 'true'] as const) {
  test(`red-proof 保留暂存删除后的方括号名悬空链接与半暂存兄弟（core.symlinks=${coreSymlinks}）`, (t) => {
    const dir = tempDir(t, 'humanlike-red-proof-bracket-staged-delete-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'core.symlinks', coreSymlinks)
    write(dir, 'src[1].mjs', 'export const value = 1\n')
    write(dir, 'src1.mjs', 's1\n')
    write(dir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    git(dir, 'update-index', '--force-remove', '--', 'src[1].mjs')
    write(dir, 'src1.mjs', 's1-staged\n')
    git(dir, 'add', '--', 'src1.mjs')
    write(dir, 'src1.mjs', 's1-work\n')
    if (!canCreateSymlink(t, dir)) return
    rmSync(join(dir, 'src[1].mjs'), { force: true })
    symlinkSync('missing-target.mjs', join(dir, 'src[1].mjs'))
    const statusBefore = git(dir, 'status', '--porcelain')
    const stageBefore = git(dir, 'ls-files', '--stage')
    assert.match(statusBefore, /^D  src\[1\]\.mjs$/m)
    assert.match(statusBefore, /^MM src1\.mjs$/m)
    const result = runGate(dir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: PASS/)
    assert.equal(lstatSync(join(dir, 'src[1].mjs')).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(join(dir, 'src[1].mjs')), 'missing-target.mjs')
    assert.equal(git(dir, 'show', ':src1.mjs'), 's1-staged\n')
    assert.equal(readFileSync(join(dir, 'src1.mjs'), 'utf8'), 's1-work\n')
    assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
    assert.equal(git(dir, 'ls-files', '--stage'), stageBefore)
    assert.equal(git(dir, 'stash', 'list').trim(), '')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

test('red-proof 保留方括号名常规源文件改动与未跟踪兄弟', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-bracket-untracked-file-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'src[1].mjs', 'export const value = 1\n')
  write(dir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'src[1].mjs', 'export const value = 3\n')
  write(dir, 'src1.mjs', 'sibling\n')
  const statusBefore = git(dir, 'status', '--porcelain')
  const result = runGate(dir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(readFileSync(join(dir, 'src[1].mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(readFileSync(join(dir, 'src1.mjs'), 'utf8'), 'sibling\n')
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 保留方括号名与兄弟文件的双重暂存删除', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-bracket-double-staged-delete-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'core.symlinks', 'false')
  write(dir, 'src[1].mjs', 'export const value = 1\n')
  write(dir, 'src1.mjs', 's1\n')
  write(dir, 'test/red.test.mjs', specialImportTest('src[1].mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  git(dir, 'update-index', '--force-remove', '--', 'src[1].mjs')
  git(dir, 'update-index', '--force-remove', '--', 'src1.mjs')
  if (!canCreateSymlink(t, dir)) return
  rmSync(join(dir, 'src[1].mjs'), { force: true })
  symlinkSync('missing-target.mjs', join(dir, 'src[1].mjs'))
  const statusBefore = git(dir, 'status', '--porcelain')
  const stageBefore = git(dir, 'ls-files', '--stage')
  assert.match(statusBefore, /^D  src1\.mjs$/m)
  assert.match(statusBefore, /^D  src\[1\]\.mjs$/m)
  assert.match(statusBefore, /^\?\? src1\.mjs$/m)
  const result = runGate(dir, ['--red-proof', 'src[1].mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(lstatSync(join(dir, 'src[1].mjs')).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, 'src[1].mjs')), 'missing-target.mjs')
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage'), stageBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('gate 源码的所有动态路径都通过 gitPath helper', () => {
  const source = readFileSync(gateScript, 'utf8')
  const lines = source.split(/\r?\n/)
  assert.match(
    source,
    /function gitPath\(file, raw = false\) \{\r?\n\s+return raw \? file : `:\(literal\)\$\{file\}`\r?\n\}/,
  )
  // pathspec magic 只能出现在 helper 定义里。调用点不得自己拼 :(literal)。
  assert.equal(lines.filter((line) => line.includes(':(literal)')).length, 1)
  const gitCalls = lines.filter((line) => /\b(?:git|run)\(\[/.test(line))
  const withVarPath = gitCalls.filter((line) => line.includes('srcRel'))
  assert.equal(withVarPath.length, 10)
  for (const line of withVarPath) {
    assert.match(line, /gitPath\(srcRel(?:, true)?\)/, line)
  }
  // 所有 "-- <动态路径>" 调用都必须经 gitPath 包装。禁止裸变量直接跟在 -- 后。
  for (const line of gitCalls.filter((entry) => entry.includes("'--',"))) {
    assert.match(line, /'--', gitPath\(/, line)
  }
  // update-index 只收字面路径。raw 模式只能用于 update-index。
  const rawCalls = withVarPath.filter((line) => line.includes('gitPath(srcRel, true)'))
  assert.equal(rawCalls.length, 4)
  for (const line of rawCalls) {
    assert.match(line, /'update-index'/, line)
  }
  assert.equal(withVarPath.filter((line) => line.includes('gitPath(srcRel)')).length, 6)
})

test('red-proof 正常已跟踪文件与暂存条目照常通过', (t) => {
  const dir = proofRepo(t)
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assertHalfStagedRestored(dir)
})

test('red-proof 匹配八进制转义的索引路径', (t) => {
  const src = 'src\u007f.mjs'
  const dir = tempDir(t, 'humanlike-red-proof-octal-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, src, 'export const value = 1\n')
  write(dir, 'test/red.test.mjs', [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('expects two', async () => {",
    `  const url = new URL('../' + encodeURIComponent(${JSON.stringify(src)}), import.meta.url)`,
    '  const { value } = await import(url)',
    '  assert.equal(value, 2)',
    '})',
    '',
  ].join('\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  // git 对 DEL 字符使用八进制转义。先确认输出真含转义，用例才有意义。
  const staged = git(dir, 'ls-files', '--stage', '--', src)
  assert.match(staged, /\\177/, staged)
  write(dir, src, 'export const value = 2\n')
  git(dir, 'add', '--', src)
  write(dir, src, 'export const value = 3\n')

  const result = runGate(dir, ['--red-proof', src, 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(readFileSync(join(dir, src), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'show', `:${src}`), 'export const value = 2\n')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 匹配 emoji 加制表符的索引路径且不混淆同前缀兄弟', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 文件名不允许制表符，跳过此用例。')
    return
  }
  const src = 'src😀\t.mjs'
  const sibling = 'src😁\t.mjs'
  const dir = tempDir(t, 'humanlike-red-proof-emoji-tab-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, src, 'export const value = 1\n')
  write(dir, sibling, 'export const value = 1\n')
  write(dir, 'test/red.test.mjs', [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('expects two', async () => {",
    `  const url = new URL('../' + encodeURIComponent(${JSON.stringify(src)}), import.meta.url)`,
    '  const { value } = await import(url)',
    '  assert.equal(value, 2)',
    '})',
    '',
  ].join('\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  // git 因制表符给路径加引号。core.quotePath=false 保留 emoji 的原始字节。
  const staged = git(dir, '-c', 'core.quotePath=false', 'ls-files', '--stage', '--', src)
  assert.ok(staged.includes('"src😀\\t.mjs"'), staged)
  assert.ok(!staged.includes('\\360'), staged)
  write(dir, src, 'export const value = 2\n')
  git(dir, 'add', '--', src)
  write(dir, src, 'export const value = 3\n')
  write(dir, sibling, 'export const value = 4\n')

  const result = runGate(dir, ['--red-proof', src, 'test/red.test.mjs'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(git(dir, 'show', `:${src}`), 'export const value = 2\n')
  assert.equal(readFileSync(join(dir, src), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'show', `:${sibling}`), 'export const value = 1\n')
  assert.equal(readFileSync(join(dir, sibling), 'utf8'), 'export const value = 4\n')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 拒绝 Windows junction 源文件', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-junction-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('expects two', async () => {",
    "  const { value } = await import('../src.mjs/value.mjs')",
    '  assert.equal(value, 2)',
    '})',
    '',
  ].join('\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  if (!canCreateJunction(t, dir)) return
  const target = tempDir(t, 'humanlike-red-proof-junction-target-')
  write(target, 'value.mjs', 'export const value = 2\n')
  const link = join(dir, 'src.mjs')
  const created = createJunction(link, target)
  assert.equal(created.status, 0, created.stderr + created.stdout)
  const statusBefore = git(dir, 'status', '--porcelain')
  const stageBefore = git(dir, 'ls-files', '--stage', '--', 'src.mjs')
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readlinkSync(link), target)

  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: FAIL 无法安全快照/)
  assert.match(result.stdout, /junction/)
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), stageBefore)
  assert.equal(lstatSync(link).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(link), target)
  assert.equal(existsSync(join(target, 'value.mjs')), true)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

for (const name of ['中文 junction [1]', 'space junction [x]', 'bracket-junction[1]']) {
  test(`red-proof 拒绝名称含特殊字符的 Windows junction 源文件：${name}`, (t) => {
    if (process.platform !== 'win32') {
      t.skip('junction 仅在 Windows 可用，跳过此用例。')
      return
    }
    const dir = tempDir(t, 'humanlike-red-proof-junction-name-')
    installGate(dir)
    git(dir, 'init', '-q', '-b', 'main')
    write(dir, 'other.txt', 'a\n')
    write(dir, 'test/red.test.mjs', [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "test('expects two', async () => {",
      `  const url = new URL('../' + encodeURIComponent(${JSON.stringify(name)}) + '/value.mjs', import.meta.url)`,
      '  const { value } = await import(url)',
      '  assert.equal(value, 2)',
      '})',
      '',
    ].join('\n'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (!canCreateJunction(t, dir)) return
    const target = tempDir(t, 'humanlike-red-proof-junction-target-')
    write(target, 'value.mjs', 'export const value = 2\n')
    const link = join(dir, name)
    const created = createJunction(link, target)
    assert.equal(created.status, 0, created.stderr + created.stdout)
    const statusBefore = git(dir, 'status', '--porcelain')
    const stageBefore = git(dir, 'ls-files', '--stage', '--', name)
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readlinkSync(link), target)

    const result = runGate(dir, ['--red-proof', name, 'test/red.test.mjs'])
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.match(result.stdout, /red-proof: FAIL 无法安全快照/)
    assert.match(result.stdout, /是 Windows junction/)
    assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
    assert.equal(git(dir, 'ls-files', '--stage', '--', name), stageBefore)
    assert.equal(lstatSync(link).isSymbolicLink(), true, result.stdout)
    assert.equal(readlinkSync(link), target)
    assert.equal(git(dir, 'stash', 'list').trim(), '')
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  })
}

test('red-proof 在无法创建符号链接时于改动仓库前中止', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-link-probe-')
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
  if (!canCreateSymlink(t, dir)) return
  symlinkSync('missing-target.mjs', join(dir, 'src.mjs'))

  const scratch = tempDir(t, 'humanlike-red-proof-link-probe-preload-')
  const preload = join(scratch, 'deny.cjs').replaceAll('\\', '/')
  const markerFile = join(scratch, 'probe.json')
  writeFileSync(
    preload,
    [
      "const fs = require('node:fs')",
      'fs.symlinkSync = function (target, path, type) {',
      "  fs.writeFileSync(process.env.PROBE_MARKER, JSON.stringify({ target, path, type: type ?? null }))",
      "  const error = new Error('EPERM: operation not permitted, symlink')",
      "  error.code = 'EPERM'",
      '  throw error',
      '}',
      "require('node:module').syncBuiltinESMExports()",
      '',
    ].join('\n'),
  )
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  const env = { ...cleanEnv, NODE_OPTIONS: `--require ${quoted}`, PROBE_MARKER: markerFile }
  const statusBefore = git(dir, 'status', '--porcelain')
  const stageBefore = git(dir, 'ls-files', '--stage', '--', 'src.mjs')

  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], env)
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: FAIL 无法创建符号链接/)
  // 探针失败提示按平台分支。POSIX 输出写权限提示，Windows 输出开发者模式提示。
  assert.match(result.stdout, process.platform === 'win32' ? /开发者模式|管理员/ : /请检查仓库目录的写权限/)
  assert.equal(existsSync(markerFile), true, '探针注入必须执行')
  const probed = JSON.parse(readFileSync(markerFile, 'utf8')) as { target: string; path: string; type: string | null }
  assert.match(probed.path.replaceAll('\\', '/'), /\/\.gate-red-proof-probe-[0-9a-f-]+$/)
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, 'src.mjs')), 'missing-target.mjs')
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), stageBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.gate-red-proof-probe-')), [])
})

// 探针删除的注入方式。deny：unlinkSync 与 rmSync 都失败，探针残留。
// fallback：unlinkSync 失败，rmSync 的包装删掉探针。
type ProbeDeletion = 'deny' | 'fallback'

type ProbeDeletionRun = {
  dir: string
  result: ReturnType<typeof runGate>
  probe: string
  statusBefore: string
  stageBefore: string
}

function probeEntries(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith('.gate-red-proof-probe-'))
}

// 探针是悬空符号链接。existsSync 会跟随链接，查不到它自己的条目，所以用 lstat。
function lstatExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// 未跟踪悬空符号链接源文件的仓库。preload 只拦截探针路径，其余调用走原始实现。
// 两种注入都把命中路径记进标记文件。linkType 决定源文件与探针是文件型还是目录型。
function probeDeletionProof(t: TestContext, mode: ProbeDeletion, linkType: 'file' | 'dir' = 'file'): ProbeDeletionRun | null {
  let dir = ''
  // t.after 按注册顺序执行。这条先于 tempDir 的目录清理运行。
  // unlinkSync 不经 rimraf，任何 Node 版本都能删符号链接。Windows 的目录型链接删不动时用 rmdir 删链接本身。
  t.after(() => {
    for (const name of probeEntries(dir)) {
      try {
        unlinkSync(join(dir, name))
      } catch {
        rmdirSync(join(dir, name))
      }
    }
    assert.deepEqual(probeEntries(dir), [], '探针必须清干净')
  })
  dir = tempDir(t, `humanlike-red-proof-probe-${mode}-`)
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'core.symlinks', 'false')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', plainTest('../src.mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  if (!canCreateSymlink(t, dir, linkType === 'dir' ? 'dir' : undefined)) return null
  if (linkType === 'dir') symlinkSync('missing-target.mjs', join(dir, 'src.mjs'), 'dir')
  else symlinkSync('missing-target.mjs', join(dir, 'src.mjs'))

  const scratch = tempDir(t, `humanlike-red-proof-probe-${mode}-preload-`)
  const preload = join(scratch, 'probe-deletion.cjs').replaceAll('\\', '/')
  const markerFile = join(scratch, 'unlink.json')
  const rmSyncBody = mode === 'deny'
    ? [
        "    record('rm', path)",
        "    const error = new Error('EPERM: operation not permitted, rm')",
        "    error.code = 'EPERM'",
        '    throw error',
      ]
    : ["    record('rm', path)", '    realUnlink(path)', '    return']
  writeFileSync(
    preload,
    [
      "const fs = require('node:fs')",
      'const realUnlink = fs.unlinkSync',
      'const realRm = fs.rmSync',
      "const isProbe = (path) => String(path).includes('.gate-red-proof-probe-')",
      'const record = (key, path) => {',
      '  let seen = {}',
      "  try { seen = JSON.parse(fs.readFileSync(process.env.UNLINK_MARKER, 'utf8')) } catch {}",
      '  seen[key] = String(path)',
      '  fs.writeFileSync(process.env.UNLINK_MARKER, JSON.stringify(seen))',
      '}',
      'fs.unlinkSync = function (path) {',
      '  if (isProbe(path)) {',
      "    record('unlink', path)",
      "    const error = new Error('EPERM: operation not permitted, unlink')",
      "    error.code = 'EPERM'",
      '    throw error',
      '  }',
      '  return realUnlink.apply(this, arguments)',
      '}',
      'fs.rmSync = function (path, options) {',
      '  if (isProbe(path)) {',
      ...rmSyncBody,
      '  }',
      '  return realRm.apply(this, arguments)',
      '}',
      "require('node:module').syncBuiltinESMExports()",
      '',
    ].join('\n'),
  )
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  const env = { ...cleanEnv, NODE_OPTIONS: `--require ${quoted}`, UNLINK_MARKER: markerFile }
  const statusBefore = git(dir, 'status', '--porcelain')
  const stageBefore = git(dir, 'ls-files', '--stage', '--', 'src.mjs')

  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], env)
  assert.equal(existsSync(markerFile), true, 'unlink 与 rm 注入必须执行')
  const hits = JSON.parse(readFileSync(markerFile, 'utf8')) as { unlink?: string; rm?: string }
  assert.ok(hits.unlink, 'unlink 注入必须执行')
  assert.match(hits.unlink.replaceAll('\\', '/'), /\/\.gate-red-proof-probe-[0-9a-f-]+$/)
  // 兜底 rmSync 必须被调用，且命中的是同一个探针。
  assert.equal(hits.rm, hits.unlink)
  return { dir, result, probe: hits.unlink, statusBefore, stageBefore }
}

test('red-proof 探针 unlink 与 rmSync 都失败时报告残留路径并中止', (t) => {
  const run = probeDeletionProof(t, 'deny')
  if (!run) return
  const { dir, result, probe, statusBefore, stageBefore } = run
  // 两种删除都失败。gate 报告残留，并在改动仓库前中止。
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: FAIL 无法创建符号链接/)
  assert.match(result.stdout, /删除探针符号链接失败/)
  assert.ok(result.stdout.includes(`残留 ${probe}`), result.stdout)
  assert.equal(lstatSync(probe).isSymbolicLink(), true)
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, 'src.mjs')), 'missing-target.mjs')
  // 残留的探针自己是一条未跟踪项。去掉它那一行后，status 必须与运行前一致。
  const statusWithoutProbe = git(dir, 'status', '--porcelain')
    .split('\n')
    .filter((line) => !line.includes('.gate-red-proof-probe-'))
  assert.equal(statusWithoutProbe.join('\n'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), stageBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

// 包装用原始 unlink 删探针，是在模拟「rmSync 兜底删除成功」这个结果，不是在测 Node 的 rmSync 实现。
test('red-proof 探针 unlink 失败后由 rmSync 兜底删除并完成证明', (t) => {
  const run = probeDeletionProof(t, 'fallback')
  if (!run) return
  const { dir, result, probe, statusBefore, stageBefore } = run
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.doesNotMatch(result.stdout, /删除探针符号链接失败/)
  assert.doesNotMatch(result.stdout, /残留 /)
  assert.equal(lstatExists(probe), false)
  assert.deepEqual(probeEntries(dir), [])
  assert.equal(lstatSync(join(dir, 'src.mjs')).isSymbolicLink(), true, result.stdout)
  assert.equal(readlinkSync(join(dir, 'src.mjs')), 'missing-target.mjs')
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), stageBefore)
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('red-proof 无法安全快照时在改动仓库前中止', (t) => {
  const dir = proofRepo(t)
  rmSync(join(dir, 'src.mjs'))
  write(dir, 'src.mjs/inner.txt', 'keep\n')
  const statusBefore = git(dir, 'status', '--porcelain')
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: FAIL 无法安全快照/)
  assert.equal(git(dir, 'status', '--porcelain'), statusBefore)
  assert.equal(git(dir, 'show', ':src.mjs'), 'export const value = 2\n')
  assert.equal(readFileSync(join(dir, 'src.mjs', 'inner.txt'), 'utf8'), 'keep\n')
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

test('red-proof 恢复时遇到并发 stash push 和 drop 仍保留用户 stash', (t) => {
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
  const markerFile = join(scratch, 'injected.json')
  // 注入发生在 gate 调用 git stash apply 之前。此时栈里只有用户 stash。
  // push 后 stash@{0} 是这次注入的并发 stash。
  writeFileSync(
    preload,
    [
      "const cp = require('node:child_process')",
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      'const real = cp.spawnSync',
      'cp.spawnSync = function (command, args, options) {',
      "  if (command === 'git' && Array.isArray(args) && args[0] === 'stash' && args[1] === 'apply') {",
      '    const cwd = options && options.cwd',
      '    if (cwd) {',
      "      const run = (gitArgs) => real('git', gitArgs, { cwd, env: process.env, encoding: 'utf8' })",
      "      fs.writeFileSync(path.join(cwd, 'concurrent.txt'), 'from-concurrent\\n')",
      "      const push = run(['stash', 'push', '-u', '-m', 'concurrent-push', '--', 'concurrent.txt'])",
      "      const drop = run(['stash', 'drop', '-q', 'stash@{0}'])",
      "      fs.writeFileSync(process.env.INJECT_MARKER, JSON.stringify({ push: push.status, drop: drop.status, args }))",
      '    }',
      '  }',
      '  return real.apply(this, arguments)',
      '}',
      '',
    ].join('\n'),
  )
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  const env = { ...cleanEnv, NODE_OPTIONS: `--require ${quoted}`, INJECT_MARKER: markerFile }
  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /red-proof: PASS/)
  assert.equal(existsSync(markerFile), true, '并发注入必须执行')
  const injected = JSON.parse(readFileSync(markerFile, 'utf8')) as { push: number; drop: number; args: string[] }
  assert.equal(injected.push, 0, JSON.stringify(injected))
  assert.equal(injected.drop, 0, JSON.stringify(injected))
  assert.deepEqual(injected.args.slice(0, 3), ['stash', 'apply', '-q'])
  assert.match(injected.args[3] ?? '', /^[0-9a-f]{40}$/)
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
  // 暂存删除的路径仍在 HEAD。它进入主 stash 树，不进入 untracked 第三父提交。
  assert.equal(git(dir, 'show', `${ref}:src.mjs`), 'export const value = 3\n')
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

test('SIGINT 落在重置窗口时恢复 stash 并结束进程', (t) => {
  const dir = tempDir(t, 'humanlike-red-proof-reset-signal-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'other.txt', 'a\n')
  write(dir, 'test/red.test.mjs', plainTest('../src.mjs'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'src.mjs', 'export const value = 3\n')

  const scratch = tempDir(t, 'humanlike-reset-signal-')
  const preload = join(scratch, 'reset-interrupt.cjs').replaceAll('\\', '/')
  const markerFile = join(scratch, 'reset.json')
  // 未跟踪源的重置先删索引再删文件。在两个动作之间注入中断，留下半完成状态。
  writeFileSync(
    preload,
    [
      "const fs = require('node:fs')",
      'const realRm = fs.rmSync',
      'let fired = false',
      'fs.rmSync = function (path, options) {',
      "  if (!fired && String(path).endsWith('src.mjs')) {",
      '    fired = true',
      '    fs.writeFileSync(process.env.RESET_MARKER, JSON.stringify({ path: String(path) }))',
      "    process.emit('SIGINT')",
      '  }',
      '  return realRm.apply(this, arguments)',
      '}',
      "require('node:module').syncBuiltinESMExports()",
      '',
    ].join('\n'),
  )
  const quoted = /\s/.test(preload) ? `"${preload}"` : preload
  const env = { ...cleanEnv, NODE_OPTIONS: `--require ${quoted}`, RESET_MARKER: markerFile }

  const result = runGate(dir, ['--red-proof', 'src.mjs', 'test/red.test.mjs'], env)
  assert.equal(result.status, 130, result.stdout + result.stderr)
  assert.equal(existsSync(markerFile), true, '重置窗口注入必须执行')
  const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as { path: string }
  assert.ok(marker.path.endsWith('src.mjs'), marker.path)
  assert.doesNotMatch(result.stdout, /red-proof: 已暂存/)
  assert.doesNotMatch(result.stdout, /red-proof: PASS/)
  assert.match(result.stdout, /red-proof: 已恢复 src\.mjs/)
  assert.equal(readFileSync(join(dir, 'src.mjs'), 'utf8'), 'export const value = 3\n')
  assert.equal(git(dir, 'ls-files', '--stage', '--', 'src.mjs'), '')
  assert.equal(git(dir, 'status', '--porcelain').trim(), '?? src.mjs')
  assert.equal(git(dir, 'stash', 'list').trim(), '')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gate-red-proof').trim(), '')
})

test('decodeGitPath 解码 git 的八进制转义路径', async () => {
  const gateUrl = pathToFileURL(join(repoRoot, 'scripts', 'gate.mjs')).href
  const gate = (await import(gateUrl)) as { decodeGitPath?: (raw: string) => string }
  const decode = gate.decodeGitPath
  assert.equal(typeof decode, 'function')
  assert.ok(decode)
  assert.equal(decode('src.mjs'), 'src.mjs')
  assert.equal(decode('"a\\tb"'), 'a\tb')
  assert.equal(decode('"a\\344\\270\\255b"'), 'a中b')
  assert.equal(decode('"a\\\\b\\"c"'), 'a\\b"c')
  // core.quotePath=false 时 emoji 原样输出，制表符仍写成 \t。代理对不能拆开。
  assert.equal(decode('"a😀\\tb"'), 'a😀\tb')
  assert.equal(decode('"a\\360\\237\\230\\200\\tb"'), 'a😀\tb')
  assert.notEqual(decode('"a😀\\tb"'), 'a\uFFFD\uFFFD\tb')
  assert.notEqual(decode('"a😀\\tb"'), decode('"a😁\\tb"'))
})

test('decodeGitPath 固定短八进制、未知转义与末尾反斜杠的现行结果', async () => {
  const gateUrl = pathToFileURL(gateScript).href
  const { decodeGitPath: decode } = await import(gateUrl) as { decodeGitPath: (raw: string) => string }
  assert.equal(decode('"\\7x"'), '\x07x')
  assert.equal(decode('"\\41"'), '!')
  assert.equal(decode('"\\1417"'), 'a7')
  assert.equal(decode('"a\\qb"'), 'aqb')
  assert.equal(decode('"a\\"'), 'a"')
  assert.equal(decode('a\\41\\q'), 'a\\41\\q')
})

test('两处 decodeGitPath 对 emoji 加制表符路径的解码一致', async () => {
  const load = async (rel: string) =>
    (await import(pathToFileURL(join(repoRoot, rel)).href)) as { decodeGitPath: (raw: string) => string }
  const gate = await load('scripts/gate.mjs')
  const publicText = await load('scripts/check-public-text.mjs')
  for (const raw of ['"src😀\\t.mjs"', '"src\\360\\237\\230\\200\\t.mjs"', '"src😁\\t.mjs"']) {
    assert.equal(gate.decodeGitPath(raw), publicText.decodeGitPath(raw))
    assert.ok(!gate.decodeGitPath(raw).includes('\uFFFD'))
  }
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

test('只改共享安装验证脚本时，默认门禁仍检查根包和两个 World', (t) => {
  const dir = tempDir(t, 'humanlike-verify-install-')
  installGate(dir)
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'package.json', '{"name":"probe","version":"1.0.0"}\n')
  write(dir, 'scripts/verify-install.ts', 'export {}\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'scripts/verify-install.ts', 'export {}\n// change\n')

  // 不继承调用方的 Git 环境。打包计划的临时目录随夹具一起清理。
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { planGate } from './scripts/gate.mjs'",
    "const plan = planGate({ base: 'HEAD' })",
    "process.stdout.write(JSON.stringify(plan.steps.map(step => step.label)))",
  ].join('\n')], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...cleanEnv, TMPDIR: dir, TEMP: dir, TMP: dir },
  })
  assert.equal(result.status, 0, result.stderr)
  const labels = JSON.parse(result.stdout) as string[]
  for (const label of ['remake verify:install', 'workshop verify:install', 'remake test', 'root typecheck']) {
    assert.ok(labels.includes(label), label + ' 缺失，实际步骤为 ' + labels.join(', '))
  }
})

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
