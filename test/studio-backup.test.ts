import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { HUMANLIKE_DEFAULTS, HUMANLIKE_MODULES_DEFAULTS, type HumanlikeConfigSection } from '../src/config.ts'
import { exportWorldBackup, importWorldBackup, listCorruptBackups } from '../src/backup.ts'
import { auditPromptHealth } from '../src/studio.ts'
import { HumanlikeWorld } from '../src/world.ts'

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-studio-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function studioOf(world: HumanlikeWorld): (method: string, args?: unknown[]) => Promise<unknown> {
  return (method, args = []) =>
    (world as unknown as { invokeStudio(m: string, a: unknown[]): Promise<unknown> }).invokeStudio(method, args)
}

function worldCfg(mods: Partial<Record<keyof typeof HUMANLIKE_MODULES_DEFAULTS, boolean>> = {}, customPrompt = ''): HumanlikeConfigSection {
  return {
    ...HUMANLIKE_DEFAULTS,
    customPrompt,
    modules: { ...HUMANLIKE_MODULES_DEFAULTS, ...mods },
  }
}

test('auditPromptHealth 体检过长提示词、强硬禁令、方括号模板与 real+clock', () => {
  const warnings = auditPromptHealth({
    customPrompt: '绝不这样，不许那样，禁止这个，严禁那个。[概况-细节-原因]' + '测'.repeat(850),
    customSections: '',
    enabledIds: ['real', 'clock'],
  })
  assert.ok(warnings.length >= 4)
  assert.ok(warnings.some((w) => w.includes('OutputTap')))
  assert.ok(warnings.some((w) => w.includes('方括号分段模板')))
  assert.ok(warnings.some((w) => w.includes('real 与 clock')))
})

test('Studio overview.voice、voiceAction 开关控制与 previewPrompt warnings', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ voice: true, real: true, clock: true }, '绝不这样，不许那样，禁止这个，严禁那个。'),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const invoke = studioOf(w)
  const ov1 = await invoke('overview') as { voice: { learnEnabled: boolean } | null; aiClicheHits: number }
  assert.ok(ov1.voice)
  assert.equal(ov1.voice.learnEnabled, false)
  assert.equal(ov1.aiClicheHits, 0)

  await invoke('voiceAction', [{ action: 'toggleLearn', enabled: true }])
  const ov2 = await invoke('overview') as { voice: { learnEnabled: boolean } | null }
  assert.equal(ov2.voice?.learnEnabled, true)

  const prev = await invoke('previewPrompt') as { warnings: string[] }
  assert.ok(prev.warnings.length >= 2)
  await w.stop()
})

test('backup 模块支持导出、导入恢复与空损坏目录扫描', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({ cfg: worldCfg({ pulse: true }), dataDir: dir, timezone: 'Asia/Shanghai' })
  const moduleDir = join(dir, 'humanlike')
  const exported = exportWorldBackup(moduleDir)
  assert.equal(exported.version, 1)
  assert.deepEqual(listCorruptBackups(moduleDir), [])

  const res = await importWorldBackup({
    moduleDataDir: moduleDir,
    entries: [{ key: 'pulse', file: 'pulse.json', enabled: true }],
  }, { backup: { files: { pulse: { version: 1, notes: [] } } } })
  assert.ok(res.restored.includes('pulse.json'))
  await w.stop()
})
