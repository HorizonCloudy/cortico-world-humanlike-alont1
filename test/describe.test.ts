import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('describe：CRLF 检出的提示词生成与 LF 相同的产物', (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const fixture = mkdtempSync(join(tmpdir(), 'humanlike-describe-test-'))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  cpSync(join(root, 'src'), join(fixture, 'src'), { recursive: true })
  cpSync(join(root, 'package.json'), join(fixture, 'package.json'))
  mkdirSync(join(fixture, 'scripts'))
  cpSync(join(root, 'scripts', 'describe.ts'), join(fixture, 'scripts', 'describe.ts'))
  symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'junction')

  const generate = () => {
    // 单跑 2.9 秒。96 个忙线程下 60 秒档在第一次 generate 处 ETIMEDOUT（用例 64.8 秒），240 秒档 87.1 秒通过。
    // 480 秒档最坏 239 秒通过（文件 266 秒，墙钟 310 秒）。按整用例 239 秒算 480 秒只有 2.0 倍，取 720 秒留 3.0 倍，对旧 60 秒留 12 倍，并保留超时以暴露真挂死。
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/describe.ts'], { cwd: fixture, timeout: 720_000 })
    return readFileSync(join(fixture, 'describe.json'), 'utf8')
  }
  const promptFile = join(fixture, 'src', 'ENV_PROMPT.md')
  const lines = ['跨平台提示词第一行', '跨平台提示词第二行', '']
  writeFileSync(promptFile, lines.join('\n'))
  const lf = generate()
  const describe = JSON.parse(lf) as { prompts: { key: string; content: string }[] }
  assert.equal(describe.prompts.find((prompt) => prompt.key === 'worlds.humanlike.envPrompt')?.content, lines.join('\n'))

  writeFileSync(promptFile, lines.join('\r\n'))
  assert.equal(generate(), lf)
})
