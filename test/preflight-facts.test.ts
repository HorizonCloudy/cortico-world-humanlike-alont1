import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'

const script = fileURLToPath(new URL('../scripts/deployment-facts.mjs', import.meta.url))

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
