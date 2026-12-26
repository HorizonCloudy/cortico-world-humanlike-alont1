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
const { scanLine, scanText, parseAddedByFile } = (await import(pathToFileURL(script).href)) as {
  scanLine: (line: string) => Hit[]
  scanText: (text: string) => Array<Hit & { line: number }>
  parseAddedByFile: (diff: string) => { byFile: Map<string, Set<number>>; wholeFiles: Set<string> }
}

// 运行时拼出占位端口，提交内容里不写端口号。
const fakePort = String(Date.now()).slice(-5)
const fullwidthPort = fakePort.replace(/\d/g, (digit) => String.fromCharCode(0xff10 + Number(digit)))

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

function write(root: string, file: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

function fixture(t: TestContext, files: Record<string, string | Buffer>): string {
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
    `公网主机 8.8.8.8:${fakePort}，回环 localhost:${fakePort}`,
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
  // link: 前缀本身不是盘路径，后面的 E:/x 仍是通用路径示例，降为 warn。
  assert.deepEqual(scanLine('link:E:/x').map((hit) => hit.match), ['E:/x'])
  assert.ok(scanLine('link:E:/x').every((hit) => hit.level === 'warn'))
  assert.deepEqual(
    scanText('第一行\n第二行 link:E:/x\n').map((hit) => [hit.line, hit.match]),
    [[2, 'E:/x']],
  )
})

test('版本号形态不报 error', () => {
  for (const line of [
    '## [0.7.9.1] - 2026-01-01',
    '## v0.7.9.1',
    '## 0.7.9.1',
    '## 0.7.9.1 · 2026-12-14',
    '### 0.7.9.1',
    '版本 0.7.9.1',
    '版本：0.7.9.1',
    'version 0.7.9.1',
    'release tag v0.7.9.1',
    'https://github.com/org/repo/releases/tag/v0.7.9.1',
    'https://example.com/v1.2.3.4/docs',
    '`0.7.9.1`',
    '[0.7.9.1]',
    '1.2.3.4-rc.1',
    '1.2.3.4+meta',
  ]) {
    assert.deepEqual(scanLine(line), [], line)
  }
  // 裸四段数字不是 error，但仍保留 warn。
  for (const line of [
    'Electron 32.0.0.0',
    '0.7.9.1 已发布。',
    'https://registry.npmjs.org/foo/-/foo-1.2.3.4.tgz',
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.length > 0, line)
    assert.ok(hits.every((hit) => hit.level !== 'error'), line)
  }
})

test('IPv4 error 只限公网主机位置，文档网段与私网降 warn', () => {
  for (const line of [
    'https://8.8.8.8',
    `http://8.8.8.8:${fakePort}/path`,
    `8.8.8.8:${fakePort}`,
    'http://8.8.8.8.',
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.some((hit) => hit.rule === 'ipv4' && hit.level === 'error'), line)
  }
  for (const line of [
    '访问地址 8.8.8.8.',
    '访问地址 192.0.2.10.',
    'http://192.0.2.10.',
    '192.168.1.10',
    '10.0.0.1',
    '172.16.0.1',
    '0.0.0.0',
    '127.0.0.1',
    '192.168.1.0/24',
    '8.8.8.0/24',
    '192.0.2.10',
    '198.51.100.4',
    '203.0.113.5',
    '## 192.0.2.10',
    '192.0.2.010',
    '192.168.001.010',
    '１９２.０.２.１０',
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.some((hit) => hit.rule === 'ipv4' && hit.level === 'warn'), line)
    assert.ok(hits.every((hit) => hit.level !== 'error'), line)
  }
})

test('回环端口大小写、全角与 [::1] 命中且降 warn', () => {
  for (const line of [
    `localhost:${fakePort}`,
    `LOCALHOST:${fakePort}`,
    `Localhost:${fakePort}`,
    `localhost：${fakePort}`,
    `localhost:${fullwidthPort}`,
    `http://127.0.0.1:${fakePort}`,
    `127.000.000.001:${fakePort}`,
    `[::1]:${fakePort}`,
    '[::1]',
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.some((hit) => hit.rule === 'loopback-port' && hit.level === 'warn'), line)
    assert.ok(hits.every((hit) => hit.level !== 'error'), line)
  }
  assert.deepEqual(
    scanLine(`http://127.0.0.1:${fakePort}`).map((hit) => hit.rule),
    ['loopback-port'],
  )
})

test('本机路径 error 只限 Users/AppData 与用户目录，通用示例降 warn', () => {
  for (const line of [
    String.raw`Q:\Users\placeholder-user\repo\probe.ts`,
    String.raw`R:\placeholder-user\AppData\Local\Temp`,
    'C:/Users/placeholder-user/x',
    String.raw`C:\\Users\\placeholder-user\\x`,
    'file:///C:/Users/placeholder-user/x',
    String.raw`pathC:\Users\placeholder-user\x`,
    String.raw`1C:\Users\placeholder-user\x`,
    'C：\\Users\\placeholder-user',
    'Ｃ：＼Ｕｓｅｒｓ＼ｐｌａｃｅｈｏｌｄｅｒ',
    '/Users/placeholder-user/repo/file.ts',
    '/home/placeholder-user/repo/file.ts',
    String.raw`\Users\placeholder-user\AppData\Local\Temp`,
    String.raw`\\server\share\Users\placeholder-user`,
    '＼＼server＼share＼Users＼placeholder-user',
    '/mnt/c/Users/placeholder-user/repo/x',
    '/mnt/d/home/placeholder-user/repo/x',
    String.raw`\\?\UNC\server\share\Users\placeholder-user`,
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.some((hit) => hit.level === 'error'), line)
  }
  for (const line of [
    String.raw`C:\Program Files\nodejs\node.exe`,
    String.raw`C:\ProgramData\demo`,
    'E:\\cortico-backup\\',
    'E:/x',
    'C:\\',
    String.raw`\\server\share\file.txt`,
    String.raw`C:\Users\Public\Documents`,
    String.raw`C:\Users\Default\NTUSER.DAT`,
    String.raw`C:\Users\%USERNAME%\repo`,
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.length > 0, line)
    assert.ok(hits.every((hit) => hit.level === 'warn'), line)
  }
})

test('URL 路由、查询串与占位符目录不报 error', () => {
  for (const line of [
    'https://example.com/redirect?next=/home',
    'https://example.com/#/home',
    'https://example.com/#!/home',
    'https://example.com/#/users/list',
    'https://example.com/api?path=/users/alice',
    'GET /home/ HTTP/1.1',
    'location /home/ { }',
    '<a href="/home/">首页</a>',
    '[首页](/home/)',
    '/home/$USER/project',
    '/Users/Shared/file.txt',
    'Linux 布局：/home/ 存放用户目录',
  ]) {
    assert.ok(scanLine(line).every((hit) => hit.level !== 'error'), line)
  }
})

test('转义对与设备命名空间不算 UNC，带账号名的 UNC 仍报 error', () => {
  for (const line of [
    String.raw`printf '\\n\\t'`,
    String.raw`{"sep": "\\n\\t"}`,
    String.raw`\\begin\\end`,
    String.raw`\\.\pipe\mynamedpipe`,
  ]) {
    assert.ok(scanLine(line).every((hit) => hit.level !== 'error'), line)
  }
})

test('地址位置不吃版本号豁免，去重不让 warn 吞掉 error', () => {
  for (const line of [
    `[8.8.8.8]:${fakePort}`,
    `release: 8.8.8.8:${fakePort}`,
    `...8.8.8.8:${fakePort}`,
    String.raw`密钥明文写入 C:\Users\placeholder-user\.env`,
    `部署在 /srv/8.8.8.8:${fakePort}`,
  ]) {
    const hits = scanLine(line)
    assert.ok(hits.some((hit) => hit.level === 'error'), line)
  }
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

test('账号名判定：占位符、公共目录与共享名不算账号', () => {
  for (const line of [
    String.raw`C:\Users\%USERNAME%\AppData\Local\Temp`,
    String.raw`C:\Users\Public\AppData\Local`,
    String.raw`C:\Windows\System32\config\systemprofile\AppData\Local`,
    String.raw`\\server\share\AppData\Local\Temp`,
    String.raw`C:\Users\All Users\Documents`,
    String.raw`\\server\share\Users\All Users\repo`,
    String.raw`C:\Users\Your Name\Documents`,
    '/home/user/project',
    '/home/username/project',
    '/home/[username]/repo',
    'rm -rf /home/*/.cache',
    '/home/./x',
    '/home/../x',
    String.raw`AppData\Local\Temp`,
  ]) {
    assert.ok(scanLine(line).every((hit) => hit.level !== 'error'), line)
  }
  for (const line of [
    'C://Users/placeholder-user/x',
    String.raw`\\wsl$\Debian\home\placeholder-user\x`,
    String.raw`\\?\unc\wsl.localhost\Debian\home\placeholder-user\x`,
    '/c/Users/placeholder-user/x',
    '/mnt/c/Users/placeholder-user/x',
    String.raw`D:\My Backup\Users\placeholder-user\x`,
    '/srv/home/placeholder-user/x',
  ]) {
    assert.ok(scanLine(line).some((hit) => hit.level === 'error'), line)
  }
})

test('保留网段降 warn，全角句点地址仍命中', () => {
  for (const line of [
    `198.18.0.1:${fakePort}`,
    'https://198.18.0.1/',
    `192.0.0.9:${fakePort}`,
    `192.88.99.1:${fakePort}`,
  ]) {
    assert.ok(scanLine(line).every((hit) => hit.level !== 'error'), line)
  }
  assert.ok(
    scanLine(`http://8。8。8。8:${fakePort}/x`).some(
      (hit) => hit.rule === 'ipv4' && hit.level === 'error',
    ),
  )
})

test('data: URI 空 MIME 剥离，data: 后跟空格不剥离', (t) => {
  const root = fixture(t, {
    'docs/page.html':
      '<p>data:,/home/placeholder-user</p>' +
      String.raw`<p title="data: C:\Users\placeholder-user\x">t</p>`,
  })
  const result = check(root, '--all')
  assert.match(result.stdout, /error drive-path/)
  assert.doesNotMatch(result.stdout, /error user-dir/)
})

test('--changed 不把内容里的 +++ 行当文件头', (t) => {
  const root = fixture(t, { 'docs/a.md': '第一行\n' })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  write(root, 'docs/a.md', '第一行\n++ b/docs/decoy.md\n' + String.raw`新地址 Q:\Users\placeholder-user\x` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'plus plus content')
  const result = check(root, '--changed', base)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
})

test('--changed 对含 NUL 的 Markdown 仍判新增', (t) => {
  const root = fixture(t, { 'docs/bin.md': '第一行\n' })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  write(root, 'docs/bin.md', '第一行\n\0\n' + String.raw`Q:\Users\placeholder-user\x` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'nul content')
  assert.notEqual(check(root, '--changed', base).status, 0)
})

test('--changed 固定 diff 前缀，不受 mnemonicPrefix 与 noprefix 影响', (t) => {
  const root = fixture(t, { 'docs/x.md': '第一行\n' })
  git(root, 'config', 'diff.mnemonicPrefix', 'true')
  git(root, 'config', 'diff.noprefix', 'true')
  const base = git(root, 'rev-parse', 'HEAD').trim()
  write(root, 'docs/x.md', '第一行\n' + String.raw`Q:\Users\placeholder-user\x` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'prefix config')
  assert.notEqual(check(root, '--changed', base).status, 0)
})

test('--changed 从非候选范围重命名进来时整份算新增', (t) => {
  const root = fixture(t, { 'docs/notes.txt': String.raw`Q:\Users\placeholder-user\x` + '\n' })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  git(root, 'mv', 'docs/notes.txt', 'docs/notes.md')
  git(root, 'commit', '-q', '-m', 'rename into scope')
  assert.notEqual(check(root, '--changed', base).status, 0)
})

test('--changed 低相似度重命名不把存量 error 当新增', (t) => {
  const keep = String.raw`旧路径 Q:\Users\placeholder-user\old`
  const root = fixture(t, { 'docs/old.md': `${keep}\n二\n三\n四\n` })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  git(root, 'mv', 'docs/old.md', 'docs/new.md')
  write(root, 'docs/new.md', `${keep}\n完全不同的第二行内容写长一些\n完全不同的第三行内容写长一些\n完全不同的第四行内容写长一些\n`)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'low similarity rename')
  const result = check(root, '--changed', base)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('UTF-16 BOM 文件按 UTF-16 解码', (t) => {
  const root = fixture(t, { 'docs/u.md': '第一行\n' })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  const text = '第一行\n' + String.raw`Q:\Users\placeholder-user\x` + '\n'
  writeFileSync(join(root, 'docs/u.md'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'utf16 content')
  assert.notEqual(check(root, '--changed', base).status, 0)
})

test('UTF-16 行号口径不一致时 --changed fail-closed', (t) => {
  const encode = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  const root = fixture(t, { 'docs/u.md': encode('上\n旧行\n保持行\n') })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  // U+4E0A 的 UTF-16LE 低字节是 0x0A。git 按原始字节算行号，会把新增行报成第 3 行。
  write(root, 'docs/u.md', encode(`上\n${String.raw`Q:\Users\placeholder-user\new.md`}\n保持行\n`))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'utf16 caliber mismatch')

  const result = check(root, '--changed', base)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/u\.md: 行号口径不一致（原始字节 4 处换行，解码后 3 处），无法判定新增行/)
})

test('账号名段不吞空格后的正文，协议前缀带斜杠也不算盘路径', () => {
  for (const line of [
    String.raw`C:\Users\Public 文档`,
    String.raw`C:\Users\Public.`,
    String.raw`C:\Users\Shared 文档`,
    String.raw`C:\Users\All Users`,
    String.raw`C:\Users\Your Name`,
    '/home/user 文档',
    '/home/user。',
    'workspace:/file:/link:',
    'file:/x',
    'group:/private:/y',
  ]) {
    assert.ok(scanLine(line).every((hit) => hit.level !== 'error'), line)
  }
  // 协议前缀本身不产生盘路径命中。
  assert.deepEqual(scanLine('workspace:/file:/link:'), [])
})

test('一条路径的判定不受同行其它路径或 URL 影响', () => {
  const contaminated = scanLine(String.raw`E:\backup\ 到 /home/placeholder-user/x`)
  const backup = contaminated.find((hit) => hit.match.startsWith('E:'))
  assert.equal(backup?.level, 'warn', JSON.stringify(contaminated))
  assert.ok(contaminated.some((hit) => hit.level === 'error'), '真实家目录仍要报')

  const urlLine = String.raw`C:\Program Files\x https://example.com/Users/placeholder-user`
  assert.ok(
    scanLine(urlLine).every((hit) => hit.level !== 'error'),
    urlLine,
  )

  // 通用路径不报，同时真实账号路径必须仍报 error。只断言前者会漏掉「整条都丢了」。
  const twoPaths = String.raw`C:\Users\Public 和 C:\Users\placeholder-user\x`
  const hits = scanLine(twoPaths)
  assert.ok(
    hits.filter((hit) => !hit.match.includes('placeholder-user')).every((hit) => hit.level !== 'error'),
    twoPaths,
  )
  assert.ok(
    hits.some((hit) => hit.match.includes('placeholder-user') && hit.level === 'error'),
    `真实账号路径仍要报 error：${JSON.stringify(hits)}`,
  )
})

test('多词账号名收全，分隔符结尾的段不看首词', () => {
  for (const line of [
    String.raw`C:\Users\Public Smith\repo`,
    String.raw`C:\Alice Jane Smith\AppData\Local\Temp\x`,
    String.raw`C:\Users\Alice Jane Smith\repo\x`,
    '/home/Anna Marie Smith/repo/x',
    // 词间空格数不限：双空格在 Windows 账号名里合法。
    String.raw`C:\Alice  Jane\AppData\Local\Temp\x`,
    String.raw`C:\Users\Alice  Smith\repo\x`,
  ]) {
    assert.ok(scanLine(line).some((hit) => hit.level === 'error'), line)
  }
  // 多个空格不能把下一条路径吞进本段。
  const spaced = scanLine(String.raw`E:\backup\  到 /home/placeholder-user/x`)
  assert.equal(spaced.find((hit) => hit.match.startsWith('E:'))?.level, 'warn', JSON.stringify(spaced))
})

test('--changed 旧文件无尾换行时仍判新增行', (t) => {
  const root = fixture(t, { 'docs/a.md': '第一行' }) // 故意不写尾换行
  const base = git(root, 'rev-parse', 'HEAD').trim()
  write(root, 'docs/a.md', '第一行\n' + String.raw`新地址 Q:\Users\placeholder-user\new.md` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'append to file without trailing newline')
  const result = check(root, '--changed', base)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/a\.md:2: error drive-path/)
})

test('收尾符表示名字完整，锚点不吃掉后面的分隔符', () => {
  for (const line of [
    '"C:\\Users\\Public Smith"',
    '`C:\\Users\\Anna Berg`',
    String.raw`C:\Users\Public\Users\Alice\repo`,
  ]) {
    assert.ok(scanLine(line).some((hit) => hit.level === 'error'), line)
  }
  for (const line of [
    '`C:\\Users\\All Users`',
    '"C:\\Users\\Your Name"',
    '(C:\\Users\\All Users)',
  ]) {
    assert.ok(scanLine(line).every((hit) => hit.level !== 'error'), line)
  }
})

test('默认模式打印全部命中与行号但退出 0，只扫跟踪的候选文件', (t) => {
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
  assert.match(result.stdout, /docs\/leak\.md:4: error ipv4 8\.8\.8\.8/)
  assert.match(
    result.stdout,
    new RegExp(`docs/leak\\.md:4: warn loopback-port localhost:${fakePort}`),
  )
  assert.match(result.stdout, /docs\/leak\.md:5: warn credential-mode 0600/)
  assert.match(result.stdout, /docs\/leak\.md:6: warn deploy-dir \/srv\/placeholder-app/)
  assert.match(result.stdout, /contracts\/contract-approval-demo\.json:1: error drive-path/)
  assert.doesNotMatch(result.stdout, /ignored\.txt/)
  assert.doesNotMatch(result.stdout, /untracked\.md/)
  assert.match(result.stdout, /扫描 2 个文件：error 4 条，warn 6 条/)
})

test('候选范围含大写 .MD 与跟踪 HTML，并剥掉 data: URI', (t) => {
  const root = fixture(t, {
    'docs/upper.MD': String.raw`Q:\Users\placeholder-user\upper.md`,
    'docs/page.html':
      `<style>mask: url("data:image/svg+xml,<svg d='M1.23.82.72 2.33.66.07'/>")</style>` +
      `<img src="data:image/svg+xml,<svg d='M4.56.78.91'/>">` +
      '<p>https://8.8.8.8</p>',
    'notes/ignored.txt': String.raw`Q:\Users\placeholder-user\ignored.txt`,
    'contracts/contract-approval-scope.json': JSON.stringify({
      path: String.raw`Q:\Users\placeholder-user\c.md`,
    }),
  })

  const result = check(root)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /docs\/upper\.MD:1: error drive-path/)
  assert.match(result.stdout, /docs\/page\.html:1: error ipv4 8\.8\.8\.8/)
  assert.doesNotMatch(result.stdout, /1\.23\.82\.72|2\.33\.66\.07|4\.56\.78\.91/)
  assert.doesNotMatch(result.stdout, /ignored\.txt/)
  assert.match(result.stdout, /扫描 3 个文件：error 3 条，warn 0 条/)

  const failed = check(root, '--all')
  assert.notEqual(failed.status, 0)
})

test('--all 有 error 时退出非零，只有 warn 时退出 0', (t) => {
  const root = fixture(t, { 'docs/leak.md': leaky() })
  const failed = check(root, '--all')
  assert.notEqual(failed.status, 0)
  assert.match(failed.stdout, /error 3 条，warn 6 条，未通过/)

  const warnRoot = fixture(t, { 'docs/warn.md': '文件 0600，明文 .env\n' })
  const passed = check(warnRoot, '--all')
  assert.equal(passed.status, 0, passed.stderr)
  assert.match(passed.stdout, /warn credential-mode 0600/)
})

test('--changed 只对改动文件里的新增 error 失败，既有泄露仍打印', (t) => {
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

  write(root, 'docs/safe.md', '普通说明\n补一行\n' + String.raw`新地址 Q:\Users\placeholder-user\new.md` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'leak change')
  const dirty = check(root, '--changed', base)
  assert.notEqual(dirty.status, 0)
  assert.match(dirty.stdout, /docs\/safe\.md:3: error drive-path/)
})

test('--changed 不因改动文件里的存量 error 失败', (t) => {
  const original = '第一行\n' + String.raw`旧路径 Q:\Users\placeholder-user\old.md` + '\n第三行\n'
  const root = fixture(t, { 'docs/mixed.md': original })
  const base = git(root, 'rev-parse', 'HEAD').trim()

  write(root, 'docs/mixed.md', original.replace('第一行', '第一行改').replace('第三行', '第三行改'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'clean line edits')

  const result = check(root, '--changed', base)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/mixed\.md:2: error drive-path/)
})

test('--changed 用 core.quotePath=false 处理非 ASCII 文件名', (t) => {
  const root = fixture(t, { 'docs/泄露.md': '第一行\n' })
  const base = git(root, 'rev-parse', 'HEAD').trim()

  write(root, 'docs/泄露.md', '第一行\n' + String.raw`新地址 Q:\Users\placeholder-user\泄露.md` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'non-ascii leak change')

  const result = check(root, '--changed', base)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/泄露\.md:2: error drive-path/)
})

test('--changed 纯重命名不把存量 error 当新增', (t) => {
  const body = '第一行\n' + String.raw`旧路径 Q:\Users\placeholder-user\old.md` + '\n第三行\n'
  const root = fixture(t, { 'docs/a.md': body })
  const base = git(root, 'rev-parse', 'HEAD').trim()

  git(root, 'mv', 'docs/a.md', 'docs/b.md')
  git(root, 'commit', '-q', '-m', 'pure rename')
  const renamed = check(root, '--changed', base)
  assert.equal(renamed.status, 0, renamed.stdout + renamed.stderr)
  assert.match(renamed.stdout, /docs\/b\.md:2: error drive-path/)

  write(root, 'docs/b.md', body.replace('第一行', '第一行改'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'rename plus clean edit')
  const edited = check(root, '--changed', base)
  assert.equal(edited.status, 0, edited.stdout + edited.stderr)
})

test('--root 指向子目录时仍按仓库根判新增行', (t) => {
  const root = fixture(t, { 'docs/bypass.md': '第一行\n' })
  const base = git(root, 'rev-parse', 'HEAD').trim()

  write(root, 'docs/bypass.md', '第一行\n' + String.raw`新地址 Q:\Users\placeholder-user\new.md` + '\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'subdir leak change')

  const result = check(join(root, 'docs'), '--changed', base)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /docs\/bypass\.md:2: error drive-path/)
})

test('HTML 里 metadata: 前缀不被当成 data: URI 剥掉', (t) => {
  const root = fixture(t, {
    'docs/bypass.html':
      '<p>metadata:https://8.8.8.8</p>' +
      String.raw`<p>metadata:C:\Users\placeholder-user\x</p>`,
  })
  const result = check(root, '--all')
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /error ipv4 8\.8\.8\.8/)
  assert.match(result.stdout, /error drive-path/)
})

test('parseAddedByFile 解码 rename 与 +++ 头里的引号路径', () => {
  const pure = parseAddedByFile(
    [
      'diff --git "a/docs/a\\"old.md" "b/docs/a\\"new.md"',
      'similarity index 100%',
      'rename from "docs/a\\"old.md"',
      'rename to "docs/a\\"new.md"',
      '',
    ].join('\n'),
  )
  assert.deepEqual([...pure.wholeFiles], [])
  assert.deepEqual([...pure.byFile.keys()], ['docs/a"new.md'])
  assert.equal(pure.byFile.get('docs/a"new.md')?.size, 0)

  const edited = parseAddedByFile(
    [
      'diff --git "a/docs/a\\"old.md" "b/docs/a\\"new.md"',
      'similarity index 55%',
      'rename from "docs/a\\"old.md"',
      'rename to "docs/a\\"new.md"',
      'index bcdefdc..656312c 100644',
      '--- "a/docs/a\\"old.md"',
      '+++ "b/docs/a\\"new.md"',
      '@@ -4,0 +5 @@',
      '+新增 Q:\\Users\\placeholder-user\\new.md',
      '',
    ].join('\n'),
  )
  assert.deepEqual([...edited.wholeFiles], [])
  assert.deepEqual([...edited.byFile.keys()], ['docs/a"new.md'])
  assert.deepEqual([...edited.byFile.get('docs/a"new.md')!], [5])
})