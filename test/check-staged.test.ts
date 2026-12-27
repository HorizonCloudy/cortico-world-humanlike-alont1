import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { cleanEnv, git, gitResult, repoRoot, tempDir, write } from './helpers/git-fixture.ts'

const script = join(repoRoot, 'scripts', 'check-staged.mjs')
const publicText = join(repoRoot, 'scripts', 'check-public-text.mjs')
const { addedLinesOf, decodeGitPath, isCandidate } = (await import(pathToFileURL(publicText).href)) as {
  addedLinesOf: (root: string, baseRef: string | null, cached?: boolean) => {
    byFile: Map<string, Set<number>>
    wholeFiles: Set<string>
  }
  decodeGitPath: (raw: string) => string
  isCandidate: (file: string) => boolean
}
const shared = (await import(pathToFileURL(join(repoRoot, 'scripts', 'git-diff.mjs')).href)) as {
  GIT_DIFF_GUARD_ARGS: string[]
}

const leakLine = (tag: string) => `旧行 Q:\\Users\\placeholder-user\\${tag}.md`
const filler = ['二', '三', '四']

function runCheckStaged(cwd: string) {
  return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8', env: cleanEnv })
}

function addIndexEntry(dir: string, sha: string, file: string): void {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=hook-fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', '100644', sha, file],
    { cwd: dir, encoding: 'utf8', env: cleanEnv },
  )
  assert.equal(result.status, 0, result.stderr)
}

function hashBlob(dir: string, scratch: string, name: string, content: string | Buffer): string {
  const file = join(scratch, name)
  writeFileSync(file, content)
  return git(dir, 'hash-object', '-w', file).trim()
}

// Windows 工作区不能建带双引号的文件。这里用 update-index 直接构造两个带引号的路径。
function quotedRenameRepo(t: TestContext, oldBody: string, newBody: string): string {
  const dir = tempDir(t, 'humanlike-quoted-')
  const scratch = tempDir(t, 'humanlike-quoted-blob-')
  git(dir, 'init', '-q', '-b', 'main')
  const oldBlob = hashBlob(dir, scratch, 'old', oldBody)
  const newBlob = hashBlob(dir, scratch, 'new', newBody)
  addIndexEntry(dir, oldBlob, 'docs/a"old.md')
  const base = git(dir, 'commit-tree', git(dir, 'write-tree').trim(), '-m', 'base').trim()
  git(dir, 'update-ref', 'refs/heads/main', base)
  git(dir, 'rm', '--cached', '-q', '--', 'docs/a"old.md')
  addIndexEntry(dir, newBlob, 'docs/a"new.md')
  return dir
}

test('decodeGitPath 解码引号、制表符、反斜杠与八进制字节', () => {
  assert.equal(decodeGitPath('"docs/a\\"b.md"'), 'docs/a"b.md')
  assert.equal(decodeGitPath('"docs/a\\tb.md"'), 'docs/a\tb.md')
  assert.equal(decodeGitPath('"docs/a\\\\b.md"'), 'docs/a\\b.md')
  assert.equal(decodeGitPath('"docs/\\344\\270\\255.md"'), 'docs/中.md')
  assert.equal(decodeGitPath('docs/plain.md'), 'docs/plain.md')
})

test('带引号候选文件之间的 R100 改名零新增行时退 0', (t) => {
  const body = [leakLine('old'), ...filler].join('\n') + '\n'
  const dir = quotedRenameRepo(t, body, body)
  const parsed = addedLinesOf(dir, 'HEAD', true)
  assert.deepEqual([...parsed.wholeFiles], [])
  assert.deepEqual([...parsed.byFile.keys()], ['docs/a"new.md'])
  assert.equal(parsed.byFile.get('docs/a"new.md')?.size, 0)
  assert.equal(isCandidate('docs/a"new.md'), true)

  const result = runCheckStaged(dir)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('带引号改名只把真实新增行算新增，退 1', (t) => {
  const oldBody = [leakLine('old'), ...filler].join('\n') + '\n'
  const newBody = [leakLine('old'), ...filler, leakLine('new')].join('\n') + '\n'
  const dir = quotedRenameRepo(t, oldBody, newBody)

  const result = runCheckStaged(dir)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/a"new\.md:5: error drive-path/)
  assert.doesNotMatch(result.stdout, /docs\/a"new\.md:1: error/)
})

test('带引号的新增文件仍按整份新增扫描', (t) => {
  const dir = tempDir(t, 'humanlike-quoted-new-')
  const scratch = tempDir(t, 'humanlike-quoted-new-blob-')
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'base.txt', 'base\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const blob = hashBlob(dir, scratch, 'leak', `${leakLine('quoted-new')}\n`)
  addIndexEntry(dir, blob, 'docs/a"new.md')

  const result = runCheckStaged(dir)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/a"new\.md:1: error drive-path/)
})

test('UTF-16 行号口径不一致时 fail-closed', (t) => {
  const dir = tempDir(t, 'humanlike-u16-')
  git(dir, 'init', '-q', '-b', 'main')
  const encode = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  // U+010A 的 UTF-16LE 低字节是 0x0A，git 的原始字节行号会比解码后多算一行。
  write(dir, 'docs/u.md', encode('A\u010AB\nold\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'docs/u.md', encode(`A\u010AB\n${leakLine('u16')}\nold\n`))
  git(dir, 'add', '-A')

  const result = runCheckStaged(dir)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/u\.md: 行号口径不一致/)
  assert.match(result.stdout, /未通过/)
})

test('UTF-16 行号口径一致时仍拦下新增泄露', (t) => {
  const dir = tempDir(t, 'humanlike-u16-ok-')
  git(dir, 'init', '-q', '-b', 'main')
  const encode = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  write(dir, 'docs/u.md', encode('第一行\nold\n'))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  write(dir, 'docs/u.md', encode(`第一行\n${leakLine('u16-ok')}\nold\n`))
  git(dir, 'add', '-A')

  const result = runCheckStaged(dir)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/u\.md:2: error drive-path/)
  assert.doesNotMatch(result.stdout, /行号口径不一致/)
})

test('textconv 偏移行号时仍按暂存 blob 行号拦下新增泄露', (t) => {
  const dir = tempDir(t, 'humanlike-textconv-')
  const scratch = tempDir(t, 'humanlike-textconv-cmd-')
  const prepend = join(scratch, 'prepend.cjs')
  writeFileSync(
    prepend,
    "const fs = require('node:fs')\nprocess.stdout.write('prepended\\n')\nprocess.stdout.write(fs.readFileSync(process.argv[2]))\n",
  )
  const quote = (path: string) => `"${path.replaceAll('\\', '/')}"`
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, '.gitattributes', 'docs/*.md diff=prepend\n')
  write(dir, 'docs/a.md', '第一行\n第三行\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  git(dir, 'config', 'diff.prepend.textconv', `${quote(process.execPath)} ${quote(prepend)}`)

  write(dir, 'docs/a.md', `第一行\n${leakLine('textconv')}\n第三行\n`)
  git(dir, 'add', '-A')

  // textconv 在开头加一行，git 会把真实第 2 行的新增报成第 3 行。
  const shifted = git(dir, 'diff', '--cached', '-U0', '--text', '--no-color', '--no-ext-diff', '--', 'docs/a.md')
  assert.match(shifted, /@@ -2,0 \+3 @@/)
  assert.equal(git(dir, 'show', '--no-color', ':docs/a.md').split('\n')[1], leakLine('textconv'))

  const result = runCheckStaged(dir)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/a\.md:2: error drive-path/)
  assert.deepEqual([...(addedLinesOf(dir, 'HEAD', true).byFile.get('docs/a.md') ?? [])], [2])
})

const literalDiff = /(['"])diff\1/

function scanSources(root: string) {
  const sourceExtensions = /\.(?:mjs|cjs|js|ts|tsx|py)$/
  const excluded = /(?:^|\/)(?:test|tests|docs|variants|dist|node_modules)\//
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')
  const sources = new Map<string, string>()
  for (const file of files) {
    if (!sourceExtensions.test(file) || excluded.test(file)) continue
    try {
      sources.set(file, readFileSync(join(root, file), 'utf8'))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  const owners = (pattern: RegExp) =>
    [...sources].filter(([, text]) => pattern.test(text)).map(([file]) => file)
  return { sources, owners }
}

test('结构断言跳过已删除脚本并识别现有脚本中的裸 diff', (t) => {
  const dir = tempDir(t, 'humanlike-scan-')
  git(dir, 'init', '-q', '-b', 'main')
  const raw = "git(['diff', '--cached'])\n"
  write(dir, 'scripts/staged.mjs', raw)
  write(dir, 'scripts/missing.mjs', raw)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  git(dir, 'rm', '-q', 'scripts/staged.mjs')
  rmSync(join(dir, 'scripts/missing.mjs'))
  write(dir, 'scripts/active.mjs', raw)
  assert.deepEqual(scanSources(dir).owners(literalDiff), ['scripts/active.mjs'])
})

test('发布手册的构建检查能发现已暂存但尚未提交的产物', (t) => {
  const dir = tempDir(t, 'humanlike-release-build-')
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'dist/console.js', "console.log('old')\n")
  write(dir, 'describe.json', '{}\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')

  // 只用已知参数调用 git，不把手册正文交给 shell。
  const args = [...shared.GIT_DIFF_GUARD_ARGS, '--exit-code', 'HEAD', '--', 'dist', 'describe.json']
  const guide = readFileSync(join(repoRoot, 'RELEASING.md'), 'utf8')
  assert.ok(guide.split('\n').some((line) => line.trim() === ['git', ...args].join(' ')), '发布时必须和当前提交比较')
  assert.equal(gitResult(dir, args).status, 0)
  for (const file of ['describe.json', 'dist/console.js']) {
    write(dir, file, 'changed\n')
    assert.equal(gitResult(dir, args).status, 1, file)
    git(dir, 'add', '--', file)
    assert.equal(gitResult(dir, args).status, 1, file + ' 已暂存')
    git(dir, 'commit', '-q', '-m', file)
    assert.equal(gitResult(dir, args).status, 0, file + ' 已提交')
  }
})

test('结构断言：行号口径比较只有一处，git diff 参数统一走共享守卫', () => {
  const { sources, owners } = scanSources(repoRoot)
  assert.ok(sources.has('scripts/git-diff.mjs'), [...sources.keys()].join(', '))
  assert.deepEqual(owners(/行号口径不一致/), ['scripts/git-diff.mjs'], '行号口径文案只允许一处实现')
  assert.deepEqual(owners(/(?:===|==)\s*0x0a/i), ['scripts/git-diff.mjs'], '原始字节换行计数只允许一处实现')
  assert.deepEqual(owners(literalDiff), ['scripts/git-diff.mjs'], '所有生产 git diff 调用必须使用共享参数')

  for (const caller of ['scripts/check-public-text.mjs', 'scripts/check-staged.mjs']) {
    const text = sources.get(caller) ?? ''
    assert.match(text, /from ['"]\.\/git-diff\.mjs['"]/, `${caller} 必须导入共享口径模块`)
    assert.match(text, /newlineCaliberError\(/, `${caller} 必须调用 newlineCaliberError`)
  }
  for (const caller of ['scripts/check-public-text.mjs', 'scripts/gate.mjs']) {
    const text = sources.get(caller) ?? ''
    assert.match(text, /from ['"]\.\/git-diff\.mjs['"]/, `${caller} 必须导入共享 git diff 参数`)
    assert.match(text, /\.\.\.GIT_DIFF_GUARD_ARGS/, `${caller} 必须展开共享 git diff 参数`)
  }
  for (const flag of [
    '--no-textconv',
    '--no-ext-diff',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    'core.quotePath=false',
  ]) {
    assert.ok(shared.GIT_DIFF_GUARD_ARGS.includes(flag), `共享参数缺少 ${flag}`)
  }
  assert.ok(shared.GIT_DIFF_GUARD_ARGS.includes('diff'), '共享参数必须包含 diff 子命令')
})
