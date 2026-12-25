import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const tests = ['test/console.test.ts', 'test/interests-ui097.test.ts', 'test/scenes.test.ts',
  'test/qq-affinity.test.ts', 'test/style-cue.test.ts']
const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const run = (cwd) => execFileSync(process.execPath, ['--import', 'tsx', '--test', ...tests], { cwd, stdio: 'inherit' })

// prepack 检查刚构建的面板。传入自己构建的 tgz 时，仅复用测试与开发依赖，界面及 World 均取自包内。
if (process.argv.length > 3) throw new Error('请指定单个候选包')
const archive = process.argv[2]
if (!archive) {
  run(root)
} else {
  const scratch = mkdtempSync(join(root, '.ui-review-'))
  try {
    // Git Bash 的 GNU tar 把 C: 当远程主机。Windows 反斜杠绝对路径在 tar 里还会被转义。bsdtar 可能没有 --force-local。
    const gnuTar = /GNU tar/.test(execFileSync('tar', ['--version'], { encoding: 'utf8' }))
    const tarPath = (value) => (process.platform === 'win32' ? value.replaceAll('\\', '/') : value)
    execFileSync('tar', [
      ...(gnuTar ? ['--force-local'] : []),
      '-xzf', tarPath(resolve(archive)),
      '-C', tarPath(scratch),
    ])
    const dir = join(scratch, 'package')
    const pkg = manifest(dir)
    const expected = manifest(root)
    for (const key of ['name', 'version']) assert.equal(pkg[key], expected[key], key)
    assert.equal(pkg.cortico.webUiClient, expected.cortico.webUiClient)
    cpSync(join(root, 'test'), join(dir, 'test'), { recursive: true })
    run(dir)
    const entry = pkg.cortico.webUiClient
    assert.ok(readFileSync(join(root, entry)).equals(readFileSync(join(dir, entry))), '候选包与当前构建的面板不一致')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
