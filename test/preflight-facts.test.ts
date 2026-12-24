import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'

const script = fileURLToPath(new URL('../scripts/deployment-facts.mjs', import.meta.url))
const preflightScript = fileURLToPath(new URL('../scripts/agent-preflight.mjs', import.meta.url))
const gitConfig = [
  '-c',
  'user.name=preflight-fixture',
  '-c',
  'user.email=fixture@example.invalid',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false',
]

function capture<T>(fn: () => T): { value: T; out: string } {
  const lines: string[] = []
  const log = console.log
  const error = console.error
  console.log = (...args: unknown[]) => lines.push(args.join(' '))
  console.error = (...args: unknown[]) => lines.push(args.join(' '))
  try {
    return { value: fn(), out: lines.join('\n') }
  } finally {
    console.log = log
    console.error = error
  }
}

function gitRepo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-preflight-git-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync('git', ['init', '-b', 'preflight-fixture'], { cwd: dir, encoding: 'utf8' })
  writeFileSync(join(dir, 'tracked.txt'), 'before\n')
  execFileSync('git', [...gitConfig, 'add', 'tracked.txt'], { cwd: dir, encoding: 'utf8' })
  execFileSync('git', [...gitConfig, 'commit', '-m', '初始提交'], { cwd: dir, encoding: 'utf8' })
  return dir
}

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'humanlike-preflight-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'resources', 'app', 'build', 'cortico', 'src')
  mkdirSync(join(src, 'nested'), { recursive: true })
  writeFileSync(
    join(root, 'resources', 'app', 'package.json'),
    JSON.stringify({ name: 'cortico-fixture', version: '0.2.30' }),
  )
  writeFileSync(join(src, 'a.ts'), 'export const 名字 = "阿梨"\n')
  writeFileSync(join(src, 'nested', 'b.bin'), Buffer.from([0, 1, 2, 255, 10]))
  return root
}

const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

test('deployment-facts 读取 resources/app/package.json 与 build/cortico/src', (t) => {
  const root = fixture(t)
  const result = run(root)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^name: cortico-fixture$/m)
  assert.match(result.stdout, /^version: 0\.2\.30$/m)
  assert.match(result.stdout, /^resources\/app\/build\/cortico exists: true$/m)
  assert.match(result.stdout, /^resources\/app\/build\/cortico\/src files: 2$/m)
})

test('gitBlobSha1 与 git hash-object 一致', async (t) => {
  const root = fixture(t)
  const { gitBlobSha1 } = (await import(pathToFileURL(script).href)) as {
    gitBlobSha1: (bytes: Buffer | string) => string
  }
  for (const file of ['a.ts', join('nested', 'b.bin')]) {
    const path = join(root, 'resources', 'app', 'build', 'cortico', 'src', file)
    const expected = execFileSync('git', ['hash-object', path], { encoding: 'utf8', cwd: root }).trim()
    assert.equal(gitBlobSha1(readFileSync(path)), expected, file)
  }
})

test('compareBlobShas 统计 identical/differ/missing/extra', async () => {
  const { compareBlobShas } = (await import(pathToFileURL(script).href)) as {
    compareBlobShas: (
      local: Map<string, string>,
      upstream: Map<string, string>,
    ) => { counts: Record<string, number>; details: string[] }
  }
  const local = new Map([
    ['src/same', 'a'],
    ['src/diff', 'b'],
    ['src/extra', 'c'],
  ])
  const upstream = new Map([
    ['src/same', 'a'],
    ['src/diff', 'x'],
    ['src/missing', 'd'],
  ])
  const { counts, details } = compareBlobShas(local, upstream)
  assert.deepEqual(counts, { identical: 1, differ: 1, missing: 1, extra: 1 })
  assert.deepEqual(details, ['differ src/diff', 'extra src/extra', 'missing src/missing'])
})

test('部署目录不存在时非零退出并说明原因', (t) => {
  const root = fixture(t)
  const result = run(join(root, 'no-such-deploy'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /部署目录不存在/)
})

test('agent-preflight 输出分支、HEAD 与 tracked 状态', (t) => {
  const dir = gitRepo(t)
  writeFileSync(join(dir, 'tracked.txt'), 'after\n')
  writeFileSync(join(dir, 'untracked.txt'), 'ignored\n')
  const result = spawnSync(process.execPath, [preflightScript], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^- 当前分支：preflight-fixture$/m)
  assert.match(result.stdout, /^- HEAD：[0-9a-f]{7,} 初始提交$/m)
  assert.match(result.stdout, /^- 未提交改动（git status --short --untracked-files=no，1 行）：$/m)
  assert.match(result.stdout, /^ M tracked\.txt$/m)
  assert.doesNotMatch(result.stdout, /untracked\.txt/)
  assert.match(result.stdout, /^- worktrees：$/m)
  assert.match(result.stdout, /\s[0-9a-f]{7,}\s+\[preflight-fixture\]$/m)
})

test('agent-preflight 干净工作区报 0 行', (t) => {
  const dir = gitRepo(t)
  const result = spawnSync(process.execPath, [preflightScript], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^- 未提交改动（git status --short --untracked-files=no，0 行）：$/m)
})

test('deployment-facts --upstream 空树或空输出明确报错并返回非零', async (t) => {
  const root = fixture(t)
  const { main } = (await import(pathToFileURL(script).href)) as {
    main: (args: string[], runGh?: (args: string[]) => string) => number
  }
  const cases = [
    { raw: '{"sha":"x","tree":[]}', pattern: /不含 src\/ 文件/ },
    { raw: '{}', pattern: /不含 src\/ 文件/ },
    { raw: '', pattern: /不是合法 JSON/ },
  ]
  for (const { raw, pattern } of cases) {
    const { value, out } = capture(() => main([root, '--upstream', 'owner/repo', 'abc123'], () => raw))
    assert.equal(value, 1, raw)
    assert.match(out, /^upstream: owner\/repo@abc123$/m)
    assert.match(out, pattern)
    assert.doesNotMatch(out, /identical:/)
  }
})

test('deployment-facts --upstream 在 gh 失败或 tree 截断时明确报错并返回非零', async (t) => {
  const root = fixture(t)
  const { main } = (await import(pathToFileURL(script).href)) as {
    main: (args: string[], runGh?: (args: string[]) => string) => number
  }
  const failGh = () => {
    throw Object.assign(new Error('Command failed: gh api'), { stderr: Buffer.from('HTTP 404: Not Found') })
  }
  const failed = capture(() => main([root, '--upstream', 'owner/repo', 'deadbeef'], failGh))
  assert.equal(failed.value, 1)
  assert.match(failed.out, /gh api 取上游 owner\/repo@deadbeef 失败：HTTP 404: Not Found/)
  assert.match(failed.out, /^upstream: owner\/repo@deadbeef$/m)
  assert.doesNotMatch(failed.out, /identical:/)

  const truncatedRaw = JSON.stringify({
    truncated: true,
    tree: [{ type: 'blob', path: 'src/a.ts', sha: 'x' }],
  })
  const truncated = capture(() => main([root, '--upstream', 'owner/repo', 'cafe1234'], () => truncatedRaw))
  assert.equal(truncated.value, 1)
  assert.match(truncated.out, /上游 owner\/repo@cafe1234 git tree 被截断/)
})

test('deployment-facts 说明 missing 来自构建裁剪', async (t) => {
  const root = fixture(t)
  const { main, gitBlobSha1 } = (await import(pathToFileURL(script).href)) as {
    main: (args: string[], runGh?: (args: string[]) => string) => number
    gitBlobSha1: (bytes: Buffer | string) => string
  }
  const src = join(root, 'resources', 'app', 'build', 'cortico', 'src')
  const raw = JSON.stringify({
    tree: [
      { type: 'blob', path: 'src/a.ts', sha: gitBlobSha1(readFileSync(join(src, 'a.ts'))) },
      { type: 'blob', path: 'src/nested/b.bin', sha: gitBlobSha1(readFileSync(join(src, 'nested', 'b.bin'))) },
      { type: 'blob', path: 'src/worlds/trimmed.ts', sha: 'trimmed-by-build' },
    ],
  })
  const { value, out } = capture(() => main([root, '--upstream', 'owner/repo', 'cafe1234'], () => raw))
  assert.equal(value, 0, out)
  assert.match(out, /^missing: 1$/m)
  assert.match(out, /^missing 说明：应用构建裁剪了这些上游文件，只有 differ 才表示字节不同$/m)
})

test('deployment-facts --upstream 打印上游 commit 并逐文件比对', async (t) => {
  const root = fixture(t)
  const { main, gitBlobSha1 } = (await import(pathToFileURL(script).href)) as {
    main: (args: string[], runGh?: (args: string[]) => string) => number
    gitBlobSha1: (bytes: Buffer | string) => string
  }
  const src = join(root, 'resources', 'app', 'build', 'cortico', 'src')
  const raw = JSON.stringify({
    tree: [
      { type: 'blob', path: 'src/a.ts', sha: gitBlobSha1(readFileSync(join(src, 'a.ts'))) },
      { type: 'blob', path: 'src/nested/b.bin', sha: gitBlobSha1(readFileSync(join(src, 'nested', 'b.bin'))) },
      { type: 'blob', path: 'docs/readme.md', sha: 'ignored' },
    ],
  })
  const { value, out } = capture(() => main([root, '--upstream', 'owner/repo', 'cafe1234'], () => raw))
  assert.equal(value, 0, out)
  assert.match(out, /^upstream: owner\/repo@cafe1234$/m)
  assert.match(out, /^identical: 2$/m)
  assert.match(out, /^differ: 0$/m)
  assert.match(out, /^missing: 0$/m)
  assert.match(out, /^extra: 0$/m)
})
