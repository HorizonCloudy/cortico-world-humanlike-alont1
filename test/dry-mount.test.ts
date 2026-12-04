import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { dryMountWorld } from 'cortico/extensions/dry-mount.ts'

import { HUMANLIKE } from '../src/definition.ts'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')

test('干装载：默认配置下 create/tools/envPromptVars/WebUI 不失败', async (t) => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'humanlike-dry-'))
  t.after(() => rmSync(scratchDir, { recursive: true, force: true }))
  const report = await dryMountWorld(HUMANLIKE as never, { scratchDir, packageDir })
  assert.deepEqual(report.failures, [], report.failures.join('\n'))
})

test('干装载：feeling 开启时也能构造并暴露工具', async (t) => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'humanlike-dry-feeling-'))
  t.after(() => rmSync(scratchDir, { recursive: true, force: true }))
  const base = HUMANLIKE.defaults()
  const def = {
    ...HUMANLIKE,
    defaults: () => ({
      ...base,
      modules: { ...base.modules, feeling: true },
    }),
  }
  const report = await dryMountWorld(def as never, { scratchDir, packageDir })
  assert.deepEqual(report.failures, [], report.failures.join('\n'))
})
