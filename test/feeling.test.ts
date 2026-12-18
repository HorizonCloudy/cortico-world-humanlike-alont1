import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'

import { HUMANLIKE, } from '../src/definition.ts'
import { exportDescribe } from 'cortico/extensions/describe-export.ts'
import {
  HUMANLIKE_CONFIG_GROUPS,
  HUMANLIKE_DEFAULTS,
  HUMANLIKE_MODULES_DEFAULTS,
  resolveEnabledModules,
} from '../src/config.ts'
import { FeelingModule, feelingToolDecls, rewriteFeelingNudge, stripPercent } from '../src/modules/feeling/world.ts'
import {
  assertFeelingConfig,
  FEELING_MODULE_DEFAULTS,
  type FeelingModuleConfig,
} from '../src/modules/feeling/config.ts'
import { HumanlikeWorld } from '../src/world.ts'
import { PulseWorld } from '../src/modules/pulse/world.ts'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-feeling-'))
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

function readState(dir: string): any {
  return JSON.parse(readFileSync(join(dir, 'feeling.json'), 'utf8'))
}

test('工具改名：独立与 compact 都不撞既有前缀', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  assert.deepEqual(mod.tools().map((tool) => tool.name), ['humanlike_feeling_now', 'humanlike_feeling_feel'])
  assert.deepEqual(feelingToolDecls().map((tool) => tool.name), ['humanlike_feeling_now', 'humanlike_feeling_feel'])
})

test('提醒正文的工具名跟 compactTools 走，降级读数不带百分比', () => {
  assert.match(rewriteFeelingNudge('想起来了就 feeling_feel 拨一下', true), /humanlike_feeling\(action="feel"\)/)
  assert.match(rewriteFeelingNudge('想起来了就 feeling_feel 拨一下', false), /humanlike_feeling_feel/)
  assert.equal(stripPercent('喜悦 52%、难过 30%'), '喜悦、难过')
})

test('写入夹取 ±0.6 并按默认惯性 0.6 落盘（inertiaMix=1 时直接到位）', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  const feel = mod.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  const receipt = await feel.handler({ changes: { joy: 1 }, why: '' }, {} as never)
  assert.match(String(receipt), /动了：喜悦/)
  await mod.stop()
  const state = readState(dir)
  // base=0.12，夹取 +0.6 后按默认 inertiaMix=0.6 走六成：0.12 + 0.36 = 0.48
  assert.ok(Math.abs(state.axes.joy.v - 0.48) < 0.02, `joy=${state.axes.joy.v}`)

  const dir2 = scratch(t)
  const mod2 = new FeelingModule({ cfg: feelingCfg({ inertiaMix: 1 }), dataDir: dir2 })
  const feel2 = mod2.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  await feel2.handler({ changes: { joy: 1 }, why: '' }, {} as never)
  await mod2.stop()
  const state2 = readState(dir2)
  assert.ok(Math.abs(state2.axes.joy.v - 0.72) < 0.02, `joy=${state2.axes.joy.v}`)
})

test('同一组 changes 换键顺序结果一致', async (t) => {
  const a = scratch(t)
  const b = scratch(t)
  const ma = new FeelingModule({ cfg: feelingCfg(), dataDir: a })
  const mb = new FeelingModule({ cfg: feelingCfg(), dataDir: b })
  const fa = ma.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  const fb = mb.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  await fa.handler({ changes: { joy: 0.3, sadness: 0.2 } }, {} as never)
  await fb.handler({ changes: { sadness: 0.2, joy: 0.3 } }, {} as never)
  await Promise.all([ma.stop(), mb.stop()])
  const sa = readState(a).axes
  const sb = readState(b).axes
  for (const key of ['joy', 'sadness']) {
    assert.ok(Math.abs(sa[key].v - sb[key].v) < 0.02, `${key}: ${sa[key].v} vs ${sb[key].v}`)
  }
})

test('提示词只给等级词，不带百分比与账号', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg({ inertiaMix: 1 }), dataDir: dir })
  const feel = mod.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  await feel.handler({ changes: { joy: 0.5, sadness: 0.3 } }, {} as never)
  const vars = await mod.envPromptVars()
  assert.match(vars['feeling.bars'], /喜悦(很强|明显|有一点)/)
  assert.match(vars['feeling.bars'], /难过(很强|明显|有一点)/)
  assert.ok(!vars['feeling.bars'].includes('%'))
  assert.ok(!/账号\s*\d+/.test(vars['feeling.tone']))
  assert.match(vars['feeling.tone'], /^(开心|舒服|轻松|有点来劲)/)
})

test('情绪写进 pulse 单槽，关掉桥接就不写', async (t) => {
  const dir = scratch(t)
  const calls: Array<[string, string, number | undefined, number | undefined]> = []
  const pulse = { shiftMood: (mood: string, reason: string, intensity?: number, decayMinutes?: number) => calls.push([mood, reason, intensity, decayMinutes]) }
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir, pulse })
  const feel = mod.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  await feel.handler({ changes: { joy: 0.5 } }, {} as never)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '开心')
  assert.match(calls[0][1], /喜悦/)

  const dir2 = scratch(t)
  const calls2: unknown[] = []
  const mod2 = new FeelingModule({
    cfg: feelingCfg({ bridgePulse: false }),
    dataDir: dir2,
    pulse: { shiftMood: (...args) => calls2.push(args) },
  })
  await mod2.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
    .handler({ changes: { joy: 0.5 } }, {} as never)
  assert.equal(calls2.length, 0)
})

test('交情波动映射到两条轴，不写原因', async (t) => {
  const up = scratch(t)
  const mu = new FeelingModule({ cfg: feelingCfg(), dataDir: up })
  await mu.feelFromAffinity(3, '被夸了')
  await mu.stop()
  const su = readState(up)
  assert.ok(su.axes.joy.v > 0.12)
  assert.ok(su.axes.trust.v > 0.15)
  assert.equal((su.notes ?? []).length, 0)

  const down = scratch(t)
  const md = new FeelingModule({ cfg: feelingCfg(), dataDir: down })
  await md.feelFromAffinity(-3, '被呛了')
  await md.stop()
  const sd = readState(down)
  assert.ok(sd.axes.anger.v > 0.03)
  assert.ok(sd.axes.sadness.v > 0.05)
})

test('配置组 rebase 后没有模块级 enabled', () => {
  const group = HUMANLIKE_CONFIG_GROUPS.find((item) => item.id === 'world:humanlike.feeling')
  assert.ok(group)
  const keys = Object.keys(group!.schema.properties)
  assert.ok(keys.length >= 13)
  assert.ok(keys.every((key) => key.startsWith('worlds.humanlike.feeling.')))
  assert.ok(!keys.some((key) => key.endsWith('.enabled')))
  assert.ok(keys.includes('worlds.humanlike.feeling.promptMode'))
  assert.equal('enabled' in FEELING_MODULE_DEFAULTS, false)
})

test('preset 不默认开启 feeling', () => {
  for (const preset of ['companion', 'group', 'strong_model'] as const) {
    assert.equal(resolveEnabledModules({ preset }).feeling, false, preset)
  }
})

test('三套情绪在 axes 模式只留一段；coexist 保留 pulse 心情行', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ affinity: true, pulse: true, feeling: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const axes = (await w.envPromptVars())['humanlike.sections']
  assert.ok(axes.includes('## 内在情绪'))
  assert.ok(axes.includes('只影响语气和话量'))
  assert.ok(axes.includes('## 精力与心里的事'))
  assert.ok(!axes.includes('此刻心情'))
  assert.ok(!axes.includes('%'))
  assert.ok(!/账号\s*\d+：类型/.test(axes))

  const dir2 = scratch(t)
  const w2 = new HumanlikeWorld({
    cfg: worldCfg({ pulse: true, feeling: true }, { promptMode: 'coexist' }),
    dataDir: dir2,
    timezone: 'Asia/Shanghai',
  })
  const coexist = (await w2.envPromptVars())['humanlike.sections']
  assert.ok(coexist.includes('此刻心情'))
})

test('compactTools 默认合并为一条；关闭后展开两条', async (t) => {
  const dir = scratch(t)
  const compact = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const compactNames = compact.tools().map((tool) => tool.name)
  assert.ok(compactNames.includes('humanlike_feeling'))
  assert.ok(!compactNames.includes('humanlike_feeling_now'))

  const dir2 = scratch(t)
  const full = new HumanlikeWorld({
    cfg: { ...worldCfg({ feeling: true }), compactTools: false },
    dataDir: dir2,
    timezone: 'Asia/Shanghai',
  })
  const fullNames = full.tools().map((tool) => tool.name)
  assert.ok(fullNames.includes('humanlike_feeling_now'))
  assert.ok(fullNames.includes('humanlike_feeling_feel'))
})

test('studio 可清除心境、编辑/删除心头好与纸条', async (t) => {
  const w = new HumanlikeWorld({
    cfg: worldCfg({ pulse: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const invoke = (method: string, args: unknown[] = []) =>
    (w as unknown as { invokeStudio: (m: string, a: unknown[]) => Promise<unknown> }).invokeStudio(method, args)

  await invoke('pulseAction', [{ action: 'mood', mood: '开心', intensity: 4, reason: '被夸了' }])
  await invoke('pulseAction', [{ action: 'obsession', text: '奶茶', days: 5 }])
  await invoke('pulseAction', [{ action: 'note', text: '晚点问', ttlHours: 24 }])

  let overview = await invoke('overview', []) as { pulse: { mood: { mood: string } | null; obsessions: Array<{ id: string; text: string; remainingMs: number }>; notes: Array<{ id: string; text: string; remainingMs: number }> } }
  assert.equal(overview.pulse.mood?.mood, '开心')
  const obsession = overview.pulse.obsessions[0]!
  const note = overview.pulse.notes[0]!
  assert.ok(obsession.remainingMs > 0)
  assert.ok(note.remainingMs > 0)

  await invoke('editObsession', [{ id: obsession.id, text: '热芋泥奶茶' }])
  await invoke('editNote', [{ id: note.id, text: '晚点再问' }])
  overview = await invoke('overview', []) as typeof overview
  assert.equal(overview.pulse.obsessions[0]?.text, '热芋泥奶茶')
  assert.equal(overview.pulse.notes[0]?.text, '晚点再问')

  await invoke('deleteObsession', [{ id: obsession.id }])
  await invoke('deleteNote', [{ id: note.id }])
  await invoke('clearMood', [])
  overview = await invoke('overview', []) as typeof overview
  assert.equal(overview.pulse.obsessions.length, 0)
  assert.equal(overview.pulse.notes.length, 0)
  assert.equal(overview.pulse.mood, null)
})

test('studio 可设分、增删情绪、删人物与群氛围', async (t) => {
  const w = new HumanlikeWorld({
    cfg: worldCfg({ affinity: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const invoke = (method: string, args: unknown[] = []) =>
    (w as unknown as { invokeStudio: (m: string, a: unknown[]) => Promise<unknown> }).invokeStudio(method, args)

  await invoke('updatePersonProfile', [{ account: '123', callAs: '老哥', tagsText: '打瓦, 夜猫', avoid: '香菜' }])
  await invoke('setPersonScore', [{ account: '123', score: 88, reason: '帮了忙' }])
  await invoke('addPersonEmotion', [{ account: '123', kind: 'happy', intensity: 4, reason: '被夸' }])

  let overview = await invoke('overview', []) as { affinity: { people: Array<{ id: string; score: number; emotions: Array<{ kind: string }> }>; groups: unknown[] } }
  const person = overview.affinity.people.find((p) => p.id === '123')!
  assert.equal(person.score, 88)
  assert.equal(person.emotions.length, 1)
  assert.equal(person.emotions[0]?.kind, 'happy')

  await invoke('removePersonEmotion', [{ account: '123', index: 0 }])
  overview = await invoke('overview', []) as typeof overview
  assert.equal(overview.affinity.people.find((p) => p.id === '123')?.emotions.length, 0)

  await invoke('upsertGroupVibe', [{ groupId: 'g1', name: '游戏群', vibe: '爱整活', notes: '十点开黑' }])
  await invoke('removeGroupVibe', [{ groupId: 'g1' }])
  overview = await invoke('overview', []) as typeof overview
  assert.equal(overview.affinity.groups.length, 0)

  await invoke('removePerson', [{ account: '123' }])
  overview = await invoke('overview', []) as typeof overview
  assert.equal(overview.affinity.people.length, 0)
})

test('默认提示词只用聚合变量，feeling 段只出现一次', async (t) => {
  const text = readFileSync(join(packageDir, 'src/ENV_PROMPT.md'), 'utf8')
  const used = [...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1])
  assert.deepEqual([...new Set(used)].sort(), ['humanlike.rpBoost', 'humanlike.sections'])
  const w = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const vars = await w.envPromptVars()
  for (const name of used) assert.ok(vars[name]?.length, `${name} 为空`)
  assert.equal((vars['humanlike.sections'].match(/## 内在情绪/g) ?? []).length, 1)
})

test('webUi 暴露 studio 的 invoke；没有流式面板就不硬开 stream', async (t) => {
  const w = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true }),
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
  })
  const ui = w.webUi('zh')
  assert.equal(typeof ui.invoke, 'function')
  assert.ok((ui.panels ?? []).some((panel) => panel.id === 'studio'))
  assert.equal(ui.stream, undefined)
  const overview = await ui.invoke!('studio', 'overview', []) as { preset?: string; feeling?: unknown }
  assert.equal(typeof overview.preset, 'string')
  assert.ok(overview.feeling && typeof overview.feeling === 'object')
})

test('自检医生能跑到 feeling，不抛 TypeError', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ feeling: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  await w.tools().find((tool) => tool.name === 'humanlike_feeling')!
    .handler({ action: 'feel', changes: { joy: 0.4 } }, {} as never)
  await new Promise((resolve) => setTimeout(resolve, 400))
  const doctor = w.tools().find((tool) => tool.name === 'humanlike_doctor')!
  const text = String(await doctor.handler({}, {} as never))
  assert.match(text, /feeling/)
  assert.match(text, /feeling\.json/)
})

test('备份导入以文件为准，旧状态不覆盖新状态', async (t) => {
  const dir = scratch(t)
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  const feel = mod.tools().find((tool) => tool.name === 'humanlike_feeling_feel')!
  await feel.handler({ changes: { joy: 0.5 }, why: '旧状态' }, {} as never)
  await mod.importState({ version: 1, axes: { sadness: { v: 0.8, at: new Date().toISOString() } }, notes: [], history: [] })
  const state = readState(dir)
  assert.ok(state.axes.sadness.v >= 0.7)
  assert.equal(state.axes.joy, undefined)
  const vars = await mod.envPromptVars()
  assert.match(vars['feeling.bars'], /难过/)
})

test('损坏的 feeling.json 回退基线，不抛错', async (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'feeling.json'), '{ broken', 'utf8')
  const mod = new FeelingModule({ cfg: feelingCfg(), dataDir: dir })
  const vars = await mod.envPromptVars()
  assert.match(vars['feeling.bars'], /此刻很平/)
})

test('preflight 拒绝越界配置', () => {
  assert.throws(() => assertFeelingConfig(feelingCfg({ halfLifeScale: 99 })), /halfLifeScale/)
  assert.throws(() => assertFeelingConfig(feelingCfg({ promptMode: 'nope' as never })), /promptMode/)
})

test('describe 声明含 feeling 的独立与 compact 工具', () => {
  const names = (HUMANLIKE.describe?.tools ?? []).map((tool) => tool.name)
  assert.ok(names.includes('humanlike_feeling_now'))
  assert.ok(names.includes('humanlike_feeling_feel'))
  assert.ok(names.includes('humanlike_feeling'))
})

test('compact 声明要求 action', () => {
  const decl = (HUMANLIKE.describe?.tools ?? []).find((tool) => tool.name === 'humanlike_feeling')
  assert.ok(decl)
  assert.deepEqual((decl!.parameters as { required?: string[] }).required, ['action'])
})

test('损坏的 pulse mood 不会算出 NaN 精力', (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'pulse.json'), JSON.stringify({
    version: 2,
    mood: { mood: '烦', intensity: 3, reason: '旧数据', setAt: Date.now() },
    notes: [],
    obsessions: [],
  }), 'utf8')
  const pulse = new PulseWorld({ dataDir: dir, timezone: 'Asia/Shanghai' })
  assert.equal(pulse.currentMood(), null)
  assert.ok(Number.isFinite(pulse.currentEnergy().percent))
})

test('describe.json 与官方 exportDescribe 一致', async (t) => {
  const official = await exportDescribe('world', HUMANLIKE as never, { scratchDir: scratch(t), packageDir })
  const disk = JSON.parse(readFileSync(join(packageDir, 'describe.json'), 'utf8'))
  // 提示词原文按检出平台的行尾（core.autocrlf）进入 describe；比较语义内容，不比较行尾。
  const lf = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, v) => typeof v === 'string' ? v.replace(/\r\n/g, '\n') : v))
  assert.deepEqual(lf(disk), lf(official))
})

test('备份覆盖 11 份状态，导入后 learn/voice 即时生效', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: worldCfg({ affinity: true, life: true, together: true, mind: true, learn: true, voice: true, pulse: true, feeling: true }),
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const invoke = (method: string, args: unknown[] = []) =>
    (w as unknown as { invokeStudio: (m: string, a: unknown[]) => Promise<unknown> }).invokeStudio(method, args)

  const before = await invoke('exportBackup') as { files: Record<string, unknown> }
  for (const key of ['affinity', 'pulse', 'feeling', 'custom', 'learn', 'life', 'together', 'mind', 'voice', 'agency', 'rhythm']) {
    assert.ok(key in before.files, key)
  }

  const learn = {
    version: 1,
    notes: [{ kind: 'term', key: '破防', meaning: '被戳中', usage: '自嘲用', from: '群聊', at: new Date().toISOString() }],
  }
  const voice = {
    version: 1,
    scenes: { default: { scene: 'default', samples: ['今天真冷，懒得动'], updatedAt: Date.now() } },
  }
  await invoke('importBackup', [{ backup: { ...before, files: { ...before.files, learn, voice } } }])
  const after = await invoke('exportBackup') as { files: Record<string, unknown> }
  assert.deepEqual(after.files.learn, learn)
  assert.deepEqual(after.files.voice, voice)
})
