import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

interface Hit {
  rule: string
  level: 'error' | 'warn'
  start: number
  end: number
  match: string
}

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-public-text.mjs')
const { scanLine, scanText } = (await import(pathToFileURL(script).href)) as {
  scanLine: (line: string) => Hit[]
  scanText: (text: string) => Array<Hit & { line: number }>
}

// 运行时拼出占位端口，提交内容里不写端口号。
const fakePort = String(Date.now()).slice(-5)

const gitConfig = [
  '-c',
  'user.name=public-text-fixture',
  '-c',
  'user.email=fixture@example.invalid',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false',
]

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...gitConfig, ...args], { cwd, encoding: 'utf8' })
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

function fixture(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'humanlike-public-text-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  git(root, 'init', '-q')
  for (const [file, content] of Object.entries(files)) write(root, file, content)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'fixture')
  return root
}

function check(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' })
}

function leaky(): string {
  return [
    '# 本机记录',
    String.raw`脚本 Q:\Users\placeholder-user\repo\probe.ts`,
    String.raw`临时目录 R:\placeholder-user\AppData\Local\Temp`,
    `地址 192.0.2.10，回环 localhost:${fakePort}`,
    '写入明文 .env，文件 0600，process.env 同进程可读，adminKey 不进日志',
    '部署在 /srv/placeholder-app',
  ].join('\n')
}

test('协议前缀与普通文本不算盘路径', () => {
  for (const line of [
    'workspace:*',
    'file:./x',
    'group:abc',
    'private:abc',
    'https://example.com',
    'pnpm --filter x',
  ]) {
    assert.deepEqual(scanLine(line), [], line)
  }
  // link: 前缀本身不是盘路径，后面的 E:/x 仍是本机路径。
  assert.deepEqual(scanLine('link:E:/x').map((hit) => hit.match), ['E:/x'])
  assert.deepEqual(
    scanText('第一行\n第二行 link:E:/x\n').map((hit) => [hit.line, hit.match]),
    [[2, 'E:/x']],
  )
})

test('必须命中真实盘路径、IPv4 与回环端口', () => {
  const cases: Array<[string, string]> = [
    [String.raw`Q:\Users\placeholder-user\repo\probe.ts`, 'drive-path'],
    [String.raw`R:\placeholder-user\AppData\Local\Temp`, 'drive-path'],
    ['示例地址 192.0.2.10', 'ipv4'],
    [`监听 localhost:${fakePort}`, 'loopback-port'],
    [`回环 127.0.0.1:${fakePort}`, 'loopback-port'],
  ]
  for (const [line, rule] of cases) {
    const hits = scanLine(line)
    assert.ok(hits.some((hit) => hit.level === 'error' && hit.rule === rule), line)
  }
  assert.deepEqual(
    scanLine(`回环 127.0.0.1:${fakePort}`).map((hit) => hit.rule),
    ['loopback-port'],
  )
  // 版本标题不是 IP。
  assert.deepEqual(scanLine('## 0.7.9.1'), [])
})

test('凭据落盘措辞与部署目录名降为 warn', () => {
  for (const line of [
    '文件模式 0600',
    '写入明文 .env',
    'process.env 同进程可读',
    'adminKey 不进日志',
    '部署在 /srv/placeholder-app',
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.length > 0, line)
    assert.ok(hits.every((hit) => hit.level === 'warn'), line)
  }
})

test('默认模式打印全部命中与行号但退出 0，只扫跟踪的 md 与合约 json', (t) => {
  const root = fixture(t, {
    'docs/leak.md': leaky(),
    'notes/ignored.txt': String.raw`Q:\Users\placeholder-user\ignored.txt`,
    'contracts/contract-approval-demo.json': JSON.stringify({
      path: String.raw`Q:\Users\placeholder-user\contract.md`,
    }),
  })
  write(root, 'docs/untracked.md', String.raw`Q:\Users\placeholder-user\untracked.md`)

  const result = check(root)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /docs\/leak\.md:2: error drive-path Q:\\Users\\placeholder-user/)
  assert.match(result.stdout, /docs\/leak\.md:4: error ipv4 192\.0\.2\.10/)
  assert.match(
    result.stdout,
    new RegExp(`docs/leak\\.md:4: error loopback-port localhost:${fakePort}`),
  )
  assert.match(result.stdout, /docs\/leak\.md:5: warn credential-mode 0600/)
  assert.match(result.stdout, /docs\/leak\.md:6: warn deploy-dir \/srv\/placeholder-app/)
  assert.match(result.stdout, /contracts\/contract-approval-demo\.json:1: error drive-path/)
  assert.doesNotMatch(result.stdout, /ignored\.txt/)
  assert.doesNotMatch(result.stdout, /untracked\.md/)
  assert.match(result.stdout, /扫描 2 个文件：error 5 条，warn 5 条/)
})

test('--all 有 error 时退出非零，只有 warn 时退出 0', (t) => {
  const root = fixture(t, { 'docs/leak.md': leaky() })
  const failed = check(root, '--all')
  assert.notEqual(failed.status, 0)
  assert.match(failed.stdout, /error 4 条，warn 5 条，未通过/)

  const warnRoot = fixture(t, { 'docs/warn.md': '文件 0600，明文 .env\n' })
  const passed = check(warnRoot, '--all')
  assert.equal(passed.status, 0, passed.stderr)
  assert.match(passed.stdout, /warn credential-mode 0600/)
})

test('--changed 只对改动文件里的 error 失败，既有泄露仍打印', (t) => {
  const root = fixture(t, {
    'docs/legacy.md': leaky(),
    'docs/safe.md': '普通说明\n',
  })
  const base = git(root, 'rev-parse', 'HEAD').trim()

  write(root, 'docs/safe.md', '普通说明\n补一行\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'safe change')
  assert.equal(check(root, '--changed', 'HEAD').status, 0)
  const clean = check(root, '--changed', base)
  assert.equal(clean.status, 0, clean.stdout + clean.stderr)
  assert.match(clean.stdout, /docs\/legacy\.md:2: error drive-path/)

  write(root, 'docs/safe.md', String.raw`新地址 Q:\Users\placeholder-user\new.md` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'leak change')
  const dirty = check(root, '--changed', base)
  assert.notEqual(dirty.status, 0)
  assert.match(dirty.stdout, /docs\/safe\.md:1: error drive-path/)
})
