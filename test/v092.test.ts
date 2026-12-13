import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AgencyEngine } from '../src/agency.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { classifyAiCliche, hasStackedLongProseSignals, OutputHygiene } from '../src/hygiene.ts'
import { HumanlikeWorld } from '../src/world.ts'

test('0.9.2 AgencyEngine 偏好蒸馏自动过滤临时技术排障词并支持删除与清空足迹', () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-pref-'))
  try {
    const engine = new AgencyEngine(dir)
    // 频繁聊报错与重启，同时聊明日方舟
    for (let i = 0; i < 4; i++) {
      engine.recordTopicFeedback('报错', true)
      engine.recordTopicFeedback('bug', true)
      engine.recordTopicFeedback('部署', true)
      engine.recordTopicFeedback('明日方舟', true)
    }
    const prefs = engine.tidyAndDistillPreferences(Date.now(), true)
    assert.ok(prefs.includes('明日方舟'))
    assert.ok(!prefs.includes('报错'))
    assert.ok(!prefs.includes('bug'))
    assert.ok(!prefs.includes('部署'))

    engine.recordFootprint('file', '刚读过一份 QQ 文件')
    assert.equal(engine.snapshot().footprints.length, 1)
    assert.equal(engine.removePreference('明日方舟'), true)
    assert.equal(engine.snapshot().preferences.length, 0)
    engine.clearFootprints()
    assert.equal(engine.snapshot().footprints.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.9.2 OutputHygiene 分类记录 AI 腔命中明细并检测长文弱信号叠加', () => {
  assert.equal(classifyAiCliche('希望对你有帮助', { rpOn: true, workMode: false }), '对称套路/客服词')
  assert.equal(classifyAiCliche('我回你一句短的：行', { rpOn: true, workMode: false }), '说话前摇/表态')
  assert.equal(hasStackedLongProseSignals('这是一段很短的话——没关系'), false)

  const longAi = '今天聊到这件事——归根结底还是因为大家对生活本身抱有太多期待，' + '具体来说我们还可以看到很多有意思的细节变化。'.repeat(6)
  assert.equal(hasStackedLongProseSignals(longAi), true)

  const hygiene = new OutputHygiene({
    isRpBoostOn: () => false,
    sceneMode: () => 'private',
    isGroupCold: () => false,
    hasCopiedSample: () => false,
    recordOutboundRound: () => {},
  })
  const tap = hygiene.createOutputTap()
  tap.onEvent({ type: 'response.output_text.delta', delta: longAi } as never)
  tap.onRoundEnd?.()
  const hits = hygiene.recentHits()
  assert.ok(hits.some((h) => h.kind === '长文弱信号叠加'))
  assert.match(hygiene.styleFatigueHint(), /长文轻自检/)
  hygiene.clearRecentHits()
  assert.equal(hygiene.recentHits().length, 0)
})

test('0.9.2 Studio 养成台支持管理偏好、足迹、AI 腔明细、群角色与群聊社交冷暖暗线', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-v092-'))
  try {
    const world = new HumanlikeWorld({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      cfg: {
        ...HUMANLIKE_DEFAULTS,
        modules: { affinity: true, life: false, together: false, mind: false, pulse: false, learn: false, clock: false, real: false, voice: false, feeling: false },
      },
    })
    const invoke = (m: string, a: unknown[] = []) =>
      (world as unknown as { invokeStudio(m: string, a: unknown[]): Promise<unknown> }).invokeStudio(m, a)

    // 登记群角色并通过 overview 读回
    await invoke('upsertGroupRole', [{ groupId: '9000000002', member: '老王', label: '毒舌策划' }])
    const ov = await invoke('overview') as {
      affinity: { groups: Array<{ id: string; roles: Record<string, string> }> }
      recentClicheHits: unknown[]
      agency: { preferences: string[]; footprints: unknown[] }
    }
    assert.equal(ov.affinity.groups.find((g) => g.id === '9000000002')?.roles['老王'], '毒舌策划')
    assert.ok(Array.isArray(ov.recentClicheHits))
    assert.ok(Array.isArray(ov.agency.preferences))

    // 设置低好感发言人并触发群聊入站，验证社交冷暖暗线注入
    await invoke('setPersonScore', [{ account: '999888', score: 2 }])
    await world.onEvent({
      origin: 'external',
      source: 'qqbot',
      type: 'qq.message',
      senderKey: 'qq:group:9000000002',
      text: '随便说一句',
      meta: { senderId: '999888' },
    } as never)
    const vars = await world.envPromptVars()
    assert.match(vars['humanlike.sections'], /老王\(毒舌策划\)/)
    assert.match(vars['humanlike.sections'], /不太待见/)

    // 删除群角色
    await invoke('removeGroupRole', [{ groupId: '9000000002', member: '老王' }])
    const ov2 = await invoke('overview') as { affinity: { groups: Array<{ id: string; roles: Record<string, string> }> } }
    assert.equal(ov2.affinity.groups.find((g) => g.id === '9000000002')?.roles['老王'], undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
