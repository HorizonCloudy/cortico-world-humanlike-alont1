import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { auditPromptHealth, PROMPT_TARGET_CHARS } from '../src/prompt-health.ts'
import { HumanlikeWorld } from '../src/world.ts'

test('auditPromptHealth 阈值与文案统一为 600 字', () => {
  assert.equal(PROMPT_TARGET_CHARS, 600)
  const atLimit = auditPromptHealth({
    customPrompt: '啊'.repeat(600),
    customSections: '',
    enabledIds: ['affinity'],
  })
  assert.equal(atLimit.length, 0)

  const overLimit = auditPromptHealth({
    customPrompt: '啊'.repeat(601),
    customSections: '',
    enabledIds: ['affinity'],
  })
  assert.equal(overLimit.length, 1)
  assert.match(overLimit[0], /601 字.*600 字内/)
})

test('auditPromptHealth 检出强硬禁令堆叠、方括号模板与 real+clock 组合', () => {
  const warnings = auditPromptHealth({
    customPrompt: '绝不出错，不许敷衍，禁止客套，严禁跑题，使用 [优先级-问题] 格式回复。',
    customSections: '',
    enabledIds: ['real', 'clock'],
  })
  assert.equal(warnings.length, 3)
  assert.ok(warnings.some((w) => w.includes('强硬禁令')))
  assert.ok(warnings.some((w) => w.includes('OutputTap')))
  assert.ok(warnings.some((w) => w.includes('方括号分段模板')))
  assert.ok(warnings.some((w) => w.includes('real 与 clock')))
})

test('humanlike_doctor 前缀总量按最终模板计算，不再重复累加 humanlike.sections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-doctor-'))
  try {
    const world = new HumanlikeWorld({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      cfg: {
        ...HUMANLIKE_DEFAULTS,
        rpBoost: true,
        modules: { affinity: true, life: false, together: false, mind: false, pulse: false, learn: false, clock: false, real: false, voice: false, feeling: false },
      },
    })
    const doctorTool = world.tools().find((t) => t.name === 'humanlike_doctor')
    assert.ok(doctorTool)
    const raw = await doctorTool.handler({}, {} as never)
    const report = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw)) as {
      prefix: { segments: Array<{ name: string; bytes: number }>; bytes: number; approxTokens: number }
    }
    assert.ok(!report.prefix.segments.some((s) => s.name === 'humanlike.sections'))
    const segSum = report.prefix.segments.reduce((sum, s) => sum + s.bytes, 0)
    assert.ok(report.prefix.bytes > 0)
    // 最终渲染模板包含标题/换行等少量固定壳，但不应接近 segments 的 2 倍
    assert.ok(report.prefix.bytes < segSum * 1.5, `expected ${report.prefix.bytes} < ${segSum * 1.5}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自定义模块 scope 真裁剪：私聊省略 group 模块，群聊省略 private 模块', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-scope-'))
  try {
    const world = new HumanlikeWorld({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      cfg: {
        ...HUMANLIKE_DEFAULTS,
        rpBoost: false,
        modules: { affinity: true, life: false, together: false, mind: false, pulse: false, learn: false, clock: false, real: false, voice: false, feeling: false },
      },
    })
    const invoke = (m: string, a: unknown[]) =>
      (world as unknown as { invokeStudio(m: string, a: unknown[]): Promise<unknown> }).invokeStudio(m, a)
    await invoke('upsertCustomModule', [{ title: '私聊贴贴', content: '私聊才叫宝宝', enabled: true, scope: 'private' }])
    await invoke('upsertCustomModule', [{ title: '群聊接梗', content: '群里别刷屏', enabled: true, scope: 'group' }])
    await invoke('upsertCustomModule', [{ title: '通用性格', content: '开朗爽快', enabled: true, scope: 'all' }])

    // 未进入具体频道时（默认全量预览）三者都在
    const allVars = await world.envPromptVars()
    assert.match(allVars['humanlike.sections'], /私聊才叫宝宝/)
    assert.match(allVars['humanlike.sections'], /群里别刷屏/)
    assert.match(allVars['humanlike.sections'], /开朗爽快/)

    // 进入私聊后物理省略 group 模块
    await world.onEvent({ origin: 'external', source: 'qqbot', type: 'qq.message', senderKey: 'qq:c2c:9000000001', text: '早安' } as never)
    const privVars = await world.envPromptVars()
    assert.match(privVars['humanlike.sections'], /私聊才叫宝宝/)
    assert.doesNotMatch(privVars['humanlike.sections'], /群里别刷屏/)
    assert.match(privVars['humanlike.sections'], /开朗爽快/)

    // 进入群聊后物理省略 private 模块
    await world.onEvent({ origin: 'external', source: 'qqbot', type: 'qq.message', senderKey: 'qq:group:9000000002', text: '哈哈哈' } as never)
    const grpVars = await world.envPromptVars()
    assert.doesNotMatch(grpVars['humanlike.sections'], /私聊才叫宝宝/)
    assert.match(grpVars['humanlike.sections'], /群里别刷屏/)
    assert.match(grpVars['humanlike.sections'], /开朗爽快/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
