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
    // 全量并行时子进程可能被挤到 10s 以上，这里验的是产物一致，不是速度。
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/describe.ts'], { cwd: fixture, timeout: 60_000 })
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
