import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { checkDescribe } from 'cortico/extensions/describe-export.ts'
import { parseExtensionManifest } from 'cortico/extensions/manifest.ts'

import { HUMANLIKE } from '../src/definition.ts'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')

function scratch(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('官方 checkDescribe：声明、运行时工具名与 describe.json 一致', async (t) => {
  const report = await checkDescribe('world', HUMANLIKE as never, 'describe.json', {
    scratchDir: scratch(t),
    packageDir,
  })
  assert.deepEqual(report.failures, [], report.failures.join('\n'))
})

test('官方 manifest 解析通过', () => {
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  const result = parseExtensionManifest(pkg, 'zh')
  assert.equal(result.ok, true, result.ok ? '' : result.reasons.join('; '))
  if (result.ok) {
    assert.equal(result.manifest.kind, 'world')
    assert.equal(result.manifest.api, 6)
  }
})
