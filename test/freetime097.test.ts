import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts'
import { MindWorld } from '../src/modules/mind/world.ts'
import { MIND_DEFAULTS } from '../src/modules/mind/config.ts'
import { RhythmScheduler, SILENCE_WINDOW_MS } from '../src/rhythm.ts'

const timezone = 'Asia/Shanghai'
const noon = Date.parse('2026-12-12T12:00:00+08:00')
const minute = 60_000
const defaults = {
  ...MIND_DEFAULTS, freeTimeIgnoreGroupChat: true, freeTimeGapMin: 30,
  quietFrom: 1, quietTo: 8, dailyPushes: 10, pushGapSec: 600, freeTimePerDay: 8,
}

async function fixture(t: TestContext, override: Partial<typeof defaults> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: noon })
  const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-mind097-'))
  const cfg = { ...defaults, ...override }
  const rhythm = new RhythmScheduler({ dataDir, timezone, config: cfg })
  const world = new MindWorld({ cfg, dataDir, timezone, rhythm })
  const store = new JsonlEventStore({ dataDir, timezone, run: 'r-20261212-120000-0007' })
  const emitted: string[] = []
  const warnings: string[] = []
  const log = { child: () => log, info() {}, warn(message: string) { warnings.push(message) } }
  const host = {
    log, store,
    async pushEvent(event: { type: string }) {
      emitted.push(event.type)
      return event
    },
  } as unknown as WorldHost
  t.after(async () => {
    await world.stop()
    rhythm.flushPending()
    rmSync(dataDir, { recursive: true, force: true })
    assert.deepEqual(warnings, [])
  })
  await world.start(host)
  const append = (fields: Partial<Omit<EventEnvelope, 'cursor'>>) => store.append({
    type: 'qq.message', source: 'qqbot', origin: 'external', ts: new Date().toISOString(),
    senderKey: 'private:12345', text: '【渠道封装，含 @你 字样】', ...fields,
  })
  const advance = async (minutes: number) => {
    t.mock.timers.setTime(Date.now() + minutes * minute)
    await world['tick']()
  }
  return { advance, append, rhythm, emitted }
}

test('连续空闲不会捏造沉默，仍占用每日额度与间隔', async t => {
  const { advance, emitted, rhythm } = await fixture(t)
  await advance(1)
  assert.equal(rhythm.status().reason, 'minimum-gap')
  for (let i = 0; i < 8; i++) await advance(30)
  assert.deepEqual(emitted, Array(8).fill('mind.freetime'))
  assert.equal(rhythm.status().pushesToday, 8)
  assert.equal(rhythm.status().pending, false)
  assert.equal(rhythm.status().silences, 0)
})

test('自由时间服从全局额度、静默、婉拒和真实回复窗口', async t => {
  const { advance, emitted, rhythm } = await fixture(t, { dailyPushes: 2 })
  rhythm.setHushed(true)
  await advance(1)
  assert.equal(emitted.length, 0)
  rhythm.setHushed(false)
  rhythm.registerFeedback(false)
  rhythm.reserve().commit()
  await advance(1)
  assert.equal(rhythm.status().pending, true)
  assert.equal(emitted.length, 0)
  rhythm.registerUserTurn()
  await advance(10)
  assert.equal(emitted.length, 0)
  await advance(10)
  assert.deepEqual(emitted, ['mind.freetime'])
  assert.equal(rhythm.status().declines, 1)
  assert.equal(rhythm.status().pending, false)
  assert.equal(rhythm.status().reason, 'daily-limit')
  await advance(30)
  assert.equal(emitted.length, 1)
})

test('忽略出站、归档、材料和未被点名的普通群聊，遇到明确 @ 则等待', async t => {
  const { advance, append, emitted } = await fixture(t)
  append({ type: 'qq.sent', meta: { direction: 'outbound', delivery: 'accepted' } })
  append({ contextDelivery: 'archive-only' })
  append({ meta: { sourceEvent: 8 } })
  append({ meta: { self: true } })
  append({ type: 'clock.tick' })
  append({ senderKey: 'group:77777', meta: { atMe: false, messageText: '@你' } })
  append({ senderKey: 'qq-official.group:77777', meta: { messageText: '普通群聊' } })
  await advance(1)
  assert.equal(emitted.length, 1)
  await advance(28)
  append({ senderKey: 'group:77777', text: '有人吗', meta: { atMe: true } })
  await advance(2)
  assert.equal(emitted.length, 1)
  await advance(29)
  assert.equal(emitted.length, 2)
})

test('群聊高峰不会挤掉同一静默窗口内的私聊', async t => {
  const { advance, append, emitted } = await fixture(t)
  append({ text: '忙完了吗' })
  for (let i = 0; i < 401; i++) append({ senderKey: 'group:77777', meta: { atMe: false } })
  await advance(1)
  assert.equal(emitted.length, 0)
  await advance(30)
  assert.equal(emitted.length, 1)
})

test('关闭忽略群聊时普通群消息仍会推迟空闲', async t => {
  const { advance, append, emitted } = await fixture(t, { freeTimeIgnoreGroupChat: false })
  append({ senderKey: 'group:77777', meta: { atMe: false } })
  await advance(1)
  assert.equal(emitted.length, 0)
})

test('内部预约与回执分开记账，重复、迟到和跨会话回执不重开等待', async t => {
  const { rhythm } = await fixture(t, { pushGapSec: 0 })
  const channel = 'private:12345'
  const invitation = rhythm.reserve({ channel: '12345', expectReply: false })
  invitation.commit()
  const probe = () => {
    const result = rhythm.reserve({ channel: 'qq:c2c:12345' })
    result.cancel()
    return result.reason
  }
  assert.equal(probe(), 'allowed')
  rhythm.registerUserTurn(noon + 300, 'group:12345')
  rhythm.registerAcceptedPush(noon + 100, channel)
  rhythm.registerAcceptedPush(noon + 50, channel)
  rhythm.registerUserTurn(noon + 70, channel)
  assert.equal(probe(), 'pending-response')
  assert.equal(rhythm.status().pending, false)
  assert.equal(rhythm.status().pushesToday, 1)
  rhythm.registerUserTurn(noon + 200, '12345')
  rhythm.registerAcceptedPush(noon + 100, channel)
  rhythm.registerAcceptedPush(noon + 180, channel)
  assert.equal(probe(), 'allowed')
  rhythm.registerAcceptedPush(noon + 250, channel)
  assert.equal(probe(), 'pending-response')
  t.mock.timers.setTime(noon + 250 + SILENCE_WINDOW_MS)
  assert.equal(probe(), 'allowed')
  rhythm.registerUserTurn(noon + 200, channel)
  rhythm.registerAcceptedPush(noon + 250, channel)
  assert.equal(probe(), 'allowed')
  assert.deepEqual(rhythm['data'].channels?.['dm:12345'], { pendingAt: undefined, silences: 1 })
  assert.equal(rhythm.status().pushesToday, 1)
})

test('先预约但较晚提交的空闲事件不改变期间发出的真实提醒', async t => {
  const { rhythm } = await fixture(t, { pushGapSec: 0 })
  const free = rhythm.reserve({ expectReply: false })
  const real = rhythm.reserve({ now: noon + 100 })
  assert.ok(free.allowed && real.allowed)
  real.commit()
  free.commit()
  rhythm.registerUserTurn(noon + 50)
  assert.equal(rhythm.status().pending, true)
  assert.equal(rhythm.status().lastPushAt, noon + 100)
  assert.equal(rhythm.status().pushesToday, 2)
  rhythm.registerUserTurn(noon + 200)
  assert.equal(rhythm.status().pending, false)
})
