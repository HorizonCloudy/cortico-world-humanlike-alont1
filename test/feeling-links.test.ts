import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import {
  HUMANLIKE_DEFAULTS,
  HUMANLIKE_MODULES_DEFAULTS,
} from '../src/config.ts'
import {
  FEELING_MODULE_DEFAULTS,
  type FeelingModuleConfig,
} from '../src/modules/feeling/config.ts'
import { FeelingModule, TONE_TO_LIFE, TONE_TO_PULSE } from '../src/modules/feeling/world.ts'
import { AffinityWorld } from '../src/modules/affinity/world.ts'
import { AFFINITY_DEFAULTS } from '../src/modules/affinity/config.ts'
import type { LifeWorld } from '../src/modules/life/world.ts'
import { TONE_OF } from '../src/modules/life/content.ts'
import { PulseWorld } from '../src/modules/pulse/world.ts'
import { RhythmScheduler } from '../src/rhythm.ts'
import { HumanlikeWorld } from '../src/world.ts'
import { HumanlikeBus } from '../src/bus.ts'
import { AgencyEngine } from '../src/agency.ts'

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-links-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function feelingCfg(over: Partial<FeelingModuleConfig> = {}): FeelingModuleConfig {
  return { ...FEELING_MODULE_DEFAULTS, ...over }
}

function worldCfg(modules: Partial<typeof HUMANLIKE_MODULES_DEFAULTS>, feeling: Partial<FeelingModuleConfig> = {}) {
  return {
    ...HUMANLIKE_DEFAULTS,
    modules: {
      affinity: false, learn: false, life: false, clock: false, together: false,
      mind: false, real: false, pulse: false, voice: false, feeling: false,
      ...modules,
    },
    feeling: feelingCfg(feeling),
  }
}

type Studio = (method: string, args?: unknown[]) => Promise<unknown>
function studioOf(w: HumanlikeWorld): Studio {
  return (method, args = []) =>
    (w as unknown as { invokeStudio: (m: string, a: unknown[]) => Promise<unknown> }).invokeStudio(method, args)
}

function readLinks(dir: string): Array<{ kind: string; detail: string }> {
  return JSON.parse(readFileSync(join(dir, 'feeling-links.json'), 'utf8')).entries
}

test('联动日志：模型、交情、情绪余波三条来源都落盘', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  await mod.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
    .handler({ changes: { joy: 0.3 }, why: '被夸了' }, {} as never)
  await mod.feelFromAffinity(2, '被哄好了')
  await mod.feelFromPersonEmotion({ kind: 'upset', intensity: 4, favored: true, who: '1001' })
  await mod.stop()

  const kinds = readLinks(dir).map((entry) => entry.kind)
  assert.ok(kinds.includes('model→feeling'), kinds.join(','))
  assert.ok(kinds.includes('affinity→feeling'), kinds.join(','))
  assert.ok(kinds.includes('emotion→feeling'), kinds.join(','))
  const upset = readLinks(dir).find((entry) => entry.kind === 'emotion→feeling')!
  assert.match(upset.detail, /最亲近/)
  assert.match(upset.detail, /sadness/)
})

test('精力桥接：心慌掉电、关掉桥接就归零', async (t) => {
  const dir = scratch(t)
  const pulse = new PulseWorld({ dataDir: dir, timezone: 'Asia/Shanghai' })
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir, pulse })
  const baseline = pulse.currentEnergy().percent

  await mod.feel({ changes: { fear: 0.5, anger: 0.4 } })
  await mod.refreshBridge()
  const points = mod.energyPointsCached()
  assert.ok(points < 0, `points=${points}`)

  pulse.setEnergyBiasProvider(() => mod.energyPointsCached())
  assert.ok(pulse.currentEnergy().percent < baseline, `${pulse.currentEnergy().percent} vs ${baseline}`)

  const mod2 = new FeelingModule({ cfg: feelingCfg({ energyBridge: false }), dataDir: scratch(t), pulse })
  await mod2.feel({ changes: { fear: 0.5, anger: 0.4 } })
  await mod2.refreshBridge()
  assert.equal(mod2.energyPointsCached(), 0)
  pulse.setEnergyBiasProvider(() => mod2.energyPointsCached())
  assert.equal(pulse.currentEnergy().percent, baseline)
  await mod.stop()
  await mod2.stop()
})

test('语气桥接：映射到 life 的心情词，平常与关掉时交回 pulse', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  assert.equal(mod.lifeTone(), null, '没有快照时不该硬给语气')

  await mod.feel({ changes: { fear: 0.5, anger: 0.4 } })
  await mod.refreshBridge()
  assert.equal(mod.lifeTone(), '有点焦虑')

  const off = new FeelingModule({ cfg: feelingCfg({ lifeBridge: false }), dataDir: scratch(t) })
  await off.feel({ changes: { fear: 0.5, anger: 0.4 } })
  await off.refreshBridge()
  assert.equal(off.lifeTone(), null)
  await mod.stop()
  await off.stop()
})

test('语气桥接：life 写进前缀的说话语气跟着内在情绪走', async (t) => {
  const w = new HumanlikeWorld({
    cfg: worldCfg({ life: true, feeling: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const life = w['modules'].find(m => m.id === 'life')!.world as LifeWorld
  Object.assign(life.tick(), { activity: '看漫画', energy: 0.9, activityUntil: Date.now() + 60_000 })
  const feel = w.tools().find((tool) => tool.name === 'humanlike_feeling')!
  await feel.handler({ action: 'feel', changes: { fear: 0.5, anger: 0.4 } }, {} as never)
  const sections = (await w.envPromptVars())['humanlike.sections']
  assert.match(sections, /说话语气：心里有点毛躁，说话没那么笃定/)
  life.tick().activity = '睡着了'
  const sleeping = (await w.envPromptVars())['humanlike.sections']
  assert.match(sleeping, /被吵醒/)
  assert.doesNotMatch(sleeping, /精神不错|说话语气：心里有点毛躁/)
  await w.stop()
})

test('交情权重：她高兴时加分被放大，关掉就按原值', async (t) => {
  const make = (dir: string, bias: boolean) => new HumanlikeWorld({
    cfg: worldCfg({ affinity: true, feeling: true }, { affinityBias: bias }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const on = make(scratch(t), true)
  const off = make(scratch(t), false)
  for (const w of [on, off]) {
    const feel = w.tools().find((tool) => tool.name === 'humanlike_feeling')!
    await feel.handler({ action: 'feel', changes: { joy: 0.6 } }, {} as never)
    const adjust = w.tools().find((tool) => tool.name === 'humanlike_affinity')!
    await adjust.handler({ action: 'adjust', account: '2002', delta: 2, reason: '帮了忙' }, {} as never)
  }
  const scoreOf = async (w: HumanlikeWorld): Promise<number> => {
    const overview = await studioOf(w)('overview') as { affinity: { people: Array<{ id: string; score: number }> } }
    return overview.affinity.people.find((p) => p.id === '2002')?.score ?? -1
  }
  const boosted = await scoreOf(on)
  const plain = await scoreOf(off)
  assert.ok(boosted > plain, `boosted=${boosted} plain=${plain}`)
  assert.equal(plain, 2)

  const links = (await studioOf(on)('overview') as { feeling: { links: Array<{ kind: string }> } }).feeling.links
  assert.ok(links.some((entry) => entry.kind === 'feeling→affinity'))
})

test('情绪余波也拨轴：面板手动记一条就动一下，关掉不动', async (t) => {
  const on = new HumanlikeWorld({
    cfg: worldCfg({ affinity: true, feeling: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const off = new HumanlikeWorld({
    cfg: worldCfg({ affinity: true, feeling: true }, { personEmotionBridge: false }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  for (const w of [on, off]) {
    await studioOf(w)('addPersonEmotion', [{ account: '3003', kind: 'upset', intensity: 5, reason: '说了重话' }])
  }
  const sadnessOf = async (w: HumanlikeWorld): Promise<number> => {
    const overview = await studioOf(w)('overview') as { feeling: { axes: Array<{ k: string; v: number; base: number }> } }
    const axis = overview.feeling.axes.find((a) => a.k === 'sadness')!
    return axis.v - axis.base
  }
  assert.ok(await sadnessOf(on) > 0.2, `on=${await sadnessOf(on)}`)
  assert.equal(await sadnessOf(off), 0)
})

test('节律闸门：情绪低落把主动推送间隔拉长，到点提醒不受影响', (t) => {
  const base = Date.parse('2026-12-03T12:00:00Z')
  const make = (dir: string, pushFactor: number) => {
    const rhythm = new RhythmScheduler({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      config: { quietFrom: 0, quietTo: 0, dailyPushes: 0, pushGapSec: 600 },
      now: () => base,
      resumeGapMs: 24 * 3_600_000,
    })
    rhythm.setPulseStateProvider(() => ({ pushFactor }))
    return rhythm
  }
  const normal = make(scratch(t), 1)
  const low = make(scratch(t), 0.35)

  for (const rhythm of [normal, low]) {
    const first = rhythm.reserve({ now: base })
    assert.equal(first.allowed, true)
    first.commit()
  }
  assert.equal(normal.reserve({ now: base + 700_000 }).allowed, true)
  const blocked = low.reserve({ now: base + 700_000 })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.reason, 'minimum-gap')
  assert.equal(low.reserve({ now: base + 700_000, urgent: true }).allowed, true)
})

test('养成台：内在情绪带联动状态与日志，可清空', async (t) => {
  const w = new HumanlikeWorld({
    cfg: worldCfg({ pulse: true, feeling: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const invoke = studioOf(w)
  await invoke('feelingAction', [{ action: 'feel', changes: { joy: 0.4 }, why: '被夸了' }])
  const overview = await invoke('overview') as {
    feeling: {
      bridge: { tone: string; energyPoints: number; affinityWeight: number; rhythmFactor: number; enabled: Record<string, boolean> }
      links: Array<{ kind: string; detail: string }>
      hist: unknown[]
    }
  }
  assert.equal(typeof overview.feeling.bridge.tone, 'string')
  assert.equal(overview.feeling.bridge.enabled.lifeBridge, true)
  assert.ok(overview.feeling.links.some((entry) => entry.kind === 'studio→feeling'))
  assert.ok(Array.isArray(overview.feeling.hist))

  await invoke('feelingAction', [{ action: 'clearLinks' }])
  const after = await invoke('overview') as typeof overview
  assert.equal(after.feeling.links.length, 0)
})

test('备份带上联动日志，导入后能读回', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const invoke = studioOf(w)
  await invoke('feelingAction', [{ action: 'feel', changes: { joy: 0.3 } }])
  await new Promise((resolve) => setTimeout(resolve, 600))
  const backup = await invoke('exportBackup') as { files: Record<string, unknown> }
  assert.ok('feelingLinks' in backup.files)
  assert.ok(backup.files.feeling && typeof backup.files.feeling === 'object')
  assert.ok(backup.files.feelingLinks && typeof backup.files.feelingLinks === 'object')

  const target = scratch(t)
  const w2 = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true }),
    dataDir: target,
    timezone: 'Asia/Shanghai',
  })
  await studioOf(w2)('importBackup', [{ backup }])
  const overview = await studioOf(w2)('overview') as { feeling: { links: Array<{ kind: string }> } }
  assert.ok(overview.feeling.links.length > 0)
})

test('映射表守护：TONE_TO_PULSE 与 TONE_TO_LIFE 全部命中 life TONE_OF 键', () => {
  for (const [k, v] of Object.entries(TONE_TO_PULSE)) {
    assert.ok(v in TONE_OF, `TONE_TO_PULSE[${k}]=${v} 未命中 life/content.ts TONE_OF`)
  }
  for (const [k, v] of Object.entries(TONE_TO_LIFE)) {
    assert.ok(v in TONE_OF, `TONE_TO_LIFE[${k}]=${v} 未命中 life/content.ts TONE_OF`)
  }
})

test('affinity flushPending 不丢弃 300ms 内缓冲改动，且同账号 10 分钟内只取一次权重', async (t) => {
  const dir = scratch(t)
  let weightCalls = 0
  const aff = new AffinityWorld({
    cfg: AFFINITY_DEFAULTS,
    dataDir: dir,
    timezone: 'Asia/Shanghai',
    scoreWeight: () => {
      weightCalls += 1
      return 1.25
    },
  })
  const adj = aff.tools().find((x) => x.name === 'humanlike_affinity_adjust')!
  await adj.handler({ account: 'u_debounce', delta: 1, reason: '第一次' }, {} as never)
  await adj.handler({ account: 'u_debounce', delta: 1, reason: '第二次紧接着' }, {} as never)
  assert.equal(weightCalls, 1)

  aff.flushPending()
  const raw = JSON.parse(readFileSync(join(dir, 'affinity.json'), 'utf8')) as { people: Record<string, { score: number }> }
  assert.equal(raw.people.u_debounce?.score, 2.3)
  await aff.stop()
})

test('前缀缓存节流：lifeTone 同极性 5 分钟内保持稳定，跨极性立刻切换', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  await mod.feel({ changes: { joy: 0.7 } })
  await mod.refreshBridge()
  const first = mod.lifeTone()
  assert.ok(first)

  await mod.feel({ changes: { joy: -0.2, calmness: 0.5 } })
  await mod.refreshBridge()
  assert.equal(mod.lifeTone(), first)

  await mod.feel({ changes: { joy: -0.6, fear: 0.8, anger: 0.6 } })
  await mod.refreshBridge()
  assert.notEqual(mod.lifeTone(), first)
  await mod.stop()
})

test('0.7.7 内部再联动：humanlike_feedback 联动 feeling 日志，voice 口癖过载提示', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true, voice: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const fb = w.tools().find((x) => x.name === 'humanlike_feedback')!
  assert.ok(fb)
  await fb.handler({ accepted: false }, {} as never)
  await new Promise((resolve) => setTimeout(resolve, 60))
  const ov = await studioOf(w)('overview') as { feeling: { links: Array<{ kind: string }> } }
  assert.ok(ov.feeling.links.some((l) => l.kind === 'rhythm→feeling'))

  const voice = w.tools().find((x) => x.name === 'humanlike_voice')!
  const packRes = String(await voice.handler({
    action: 'feed',
    scene: 'default',
    text: '哈这也太离谱了\n哈真的假的啊\n哈我也刚看到\n哈笑死我了\n哈行吧算你赢\n哈那明天再说',
  }, {} as never))
  assert.ok(packRes.includes('占比偏高'))
  await w.stop()
})

test('0.7.9 ENV_PROMPT 前缀缓存顺序：rpBoost 在 sections 之前', () => {
  const promptPath = join(import.meta.dirname, '..', 'src', 'ENV_PROMPT.md')
  const raw = readFileSync(promptPath, 'utf8')
  const rpIdx = raw.indexOf('{{humanlike.rpBoost}}')
  const secIdx = raw.indexOf('{{humanlike.sections}}')
  assert.ok(rpIdx >= 0 && secIdx >= 0)
  assert.ok(rpIdx < secIdx, '静态 rpBoost 必须位于动态 sections 之前以提升 KV Cache 命中率')
})

test('0.7.9 HumanlikeBus 事件总线解耦传递 moodImpact 与 rhythmFeedback', () => {
  const bus = new HumanlikeBus()
  const events: string[] = []
  const off1 = bus.on('affinity:moodImpact', (p) => events.push(`mood:${p.reason}:${p.delta}`))
  const off2 = bus.on('rhythm:feedback', (p) => events.push(`fb:${p.accepted}`))
  bus.emit('affinity:moodImpact', { delta: -1, reason: '冷淡', isFavored: false })
  bus.emit('rhythm:feedback', { accepted: true })
  off1()
  off2()
  bus.emit('rhythm:feedback', { accepted: false })
  assert.deepEqual(events, ['mood:冷淡:-1', 'fb:true'])
})

test('0.7.9 AgencyEngine 群聊连续冷场收敛冷却与入站重置', (t) => {
  const dir = scratch(t)
  let now = 1_000_000
  const agency = new AgencyEngine(dir, () => now)
  agency.touchChannel('qq-official.group:12345', '大家好')
  assert.equal(agency.isGroupCold(2), false)
  agency.recordOutboundRound(true)
  assert.equal(agency.isGroupCold(2), false)
  agency.recordOutboundRound(true)
  assert.equal(agency.isGroupCold(2), true)
  // 群里有人再次说话后重置冷场计数
  now += 5000
  agency.touchChannel('qq-official.group:12345', '有人吗')
  assert.equal(agency.isGroupCold(2), false)
})

test('0.7.9 Studio overview.voice 与 voiceAction 开关控制', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ voice: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const invoke = studioOf(w)
  const ov1 = await invoke('overview') as { voice: { learnEnabled: boolean } | null }
  assert.ok(ov1.voice)
  assert.equal(ov1.voice.learnEnabled, false)

  await invoke('voiceAction', [{ action: 'toggleLearn', enabled: true }])
  const ov2 = await invoke('overview') as { voice: { learnEnabled: boolean } | null }
  assert.equal(ov2.voice?.learnEnabled, true)
  await w.stop()
})

test('0.7.9.1 AgencyEngine activeSceneMode 识别 group / work / private', (t) => {
  const dir = scratch(t)
  const agency = new AgencyEngine(dir)
  assert.equal(agency.activeSceneMode(), 'private')
  agency.touchChannel('qq-official.group:999', '哈哈')
  assert.equal(agency.activeSceneMode(), 'group')
  agency.touchChannel('qq-official.c2c:111', '帮我看下 PR #1 的 typecheck 报错')
  assert.equal(agency.activeSceneMode(), 'work')
  agency.touchChannel('qq-official.c2c:111', '晚上吃啥呀')
  assert.equal(agency.activeSceneMode(), 'private')
})

test('0.7.9.1 OutputTap 哨兵检测前摇与普通英文词，且 work 模式放行英文词', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({}),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const tap = w.outputTap()!
  tap.onEvent({ type: 'text', text: '简单说：这个问题 overnight 就能搞定' } as never)
  tap.onRoundEnd?.()
  assert.ok(w.styleFatigueHint().includes('说话前摇'))
  const ov = await studioOf(w)('overview') as { aiClicheHits: number }
  assert.equal(ov.aiClicheHits, 1)
  await w.stop()
})

test('0.7.9.1 Studio previewPrompt 前缀体检输出 warnings', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: {
      ...worldCfg({ real: true, clock: true }),
      customPrompt: '绝不这样，不许那样，禁止这个，严禁那个。使用 [概况-细节-原因] 格式。' + '测试'.repeat(420),
    },
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const res = await studioOf(w)('previewPrompt') as { warnings: string[] }
  assert.ok(res.warnings.length >= 3)
  assert.ok(res.warnings.some((x) => x.includes('OutputTap')))
  assert.ok(res.warnings.some((x) => x.includes('real 与 clock')))
  await w.stop()
})

test('0.7.9.1 弱 RP 专项：连续 2 轮问号触发纠偏，语感只出现一次且清单腔哨兵生效', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: { ...worldCfg({}), rpBoost: true },
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const vars = await w.envPromptVars()
  assert.match(vars['humanlike.rpBoost'], /聊天语感参考/)
  assert.doesNotMatch(vars['humanlike.sections'], /回话前记住|聊天语感参考/)

  const tap = w.outputTap()!
  tap.onEvent({ type: 'text', text: '你今天吃饭了吗？' } as never)
  tap.onRoundEnd?.()
  tap.onEvent({ type: 'text', text: '晚上几点睡呀？' } as never)
  tap.onRoundEnd?.()
  assert.ok(w.styleFatigueHint().includes('反问句'))

  tap.onEvent({ type: 'text', text: '1. 先休息一下' } as never)
  tap.onRoundEnd?.()
  assert.ok(w.styleFatigueHint().includes('序号清单'))

  tap.onEvent({
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      status: 'completed',
      name: 'console_send',
      arguments: JSON.stringify({ text: '我没手没伞，给不了你一个能牵的人。' }),
    },
  } as never)
  tap.onRoundEnd?.()
  assert.ok(w.styleFatigueHint().includes('无实体'))
  await w.stop()
})

test('0.7.9.1 扩展内完全联动：mind done 通过总线写入 mind→feeling 联动日志', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true, mind: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const mind = w.tools().find((x) => x.name === 'humanlike_mind')!
  assert.ok(mind)
  await mind.handler({ action: 'want', text: '买一杯热拿铁', why: '天冷想喝点热的' }, {} as never)
  const listRes = String(await mind.handler({ action: 'list' }, {} as never))
  const itemId = listRes.match(/\[([^\]]+)\]/)?.[1] ?? 'm1'
  const doneRes = String(await mind.handler({ action: 'done', id: itemId, outcome: '喝完很满足' }, {} as never))
  assert.ok(doneRes.includes('了了'), doneRes)
  await new Promise((resolve) => setTimeout(resolve, 100))
  const ov = await studioOf(w)('overview') as { feeling: { links: Array<{ kind: string }> } }
  assert.ok(ov.feeling.links.some((l) => l.kind === 'mind→feeling'))
  await w.stop()
})
