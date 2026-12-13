import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts'
import { LIFE_DEFAULTS, type LifeConfigSection } from '../src/modules/life/config.ts'
import { LifeWorld } from '../src/modules/life/world.ts'
import { RhythmScheduler } from '../src/rhythm.ts'

const timezone = 'Asia/Shanghai'
const id = '12345'
const dm = 'private:' + id
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

/** 临时事件库，仅收集内部提议，宿主没有外发工具。 */
async function setup(t: TestContext, cfg: Partial<LifeConfigSection> = {}, withTopic = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'life-097-'))
  const store = new JsonlEventStore({ dataDir, run: 'r-20261212-000000-0001', timezone })
  const events: Parameters<WorldHost['pushEvent']>[0][] = []
  const rhythm = new RhythmScheduler({
    dataDir, timezone, config: { quietFrom: 0, quietTo: 0, dailyPushes: 10, pushGapSec: 0 },
  })
  const life = new LifeWorld({
    dataDir, timezone, rhythm,
    cfg: { ...LIFE_DEFAULTS, favoredId: id, reachFavoredChance: 1, reachChance: 0, reachOut: true, ...cfg },
    desireProvider: target => target === id && withTopic
      ? { boost: 0.25, cue: '上次那张唱片', pocketId: 'p123' }
      : { boost: 0, cue: '' },
  })
  t.after(async () => {
    await life.stop()
    rhythm.flushPending()
    rmSync(dataDir, { recursive: true, force: true })
  })
  await life.start({
    store, log: { warn: assert.fail },
    pushEvent: async (event: typeof events[number]) => { events.push(event); return event },
  } as unknown as WorldHost)
  Object.assign(life.tick(), { activity: '看漫画', energy: 0.9 })
  function append(min: number, messageText: string, patch: Partial<EventEnvelope> = {}) {
    const { meta, ...rest } = patch
    store.append({
      senderKey: dm, type: 'qq.message', origin: 'external', source: 'qqbot', ts: ago(min),
      text: '渠道说明里有一句晚安', ...rest,
      meta: { user: 12345, conv: { kind: 'private', id }, direction: 'inbound', messageText, ...meta },
    })
  }
  return { life, store, append, events, rhythm, dataDir }
}

test('QQ 私聊键与裸账号都能定向，内部提议占用额度但不记未回应', async t => {
  for (const senderKey of [dm, id]) {
    const { life, append, events, rhythm } = await setup(t, { favoredId: dm })
    append(90, '我回来啦', { senderKey })
    await life.maybeReachOut()
    assert.equal(events.length, 1)
    assert.equal(events[0].meta?.qqRecipient, id)
    assert.equal(events[0].meta?.pocketId, 'p123')
    assert.equal(events[0].text?.split('上次那张唱片').length, 2)
    assert.match(events[0].text ?? '', /私聊 private:12345/)
    assert.equal(rhythm.status().pushesToday, 1)
    const next = rhythm.reserve({ channel: dm })
    assert.equal(next.allowed, true, next.reason)
    next.cancel()
    await life.maybeReachOut()
    assert.equal(events.length, 1)
  }
})

test('同号群、派生材料、出站、归档和冲突账号都不能覆盖私聊时间或解除勿扰', async t => {
  const { life, append, events } = await setup(t)
  append(220, '好啦，晚安～')
  for (const patch of [
    { senderKey: 'group:12345', meta: { user_id: 12345, conv: { kind: 'group', id } } },
    { senderKey: id, meta: { message_type: 'group', user_id: 12345 } },
    { senderKey: id, meta: { conv: 'group:77777', channel: 'qq', user: 12345, senderPrivate: 'private:12345' } },
    { senderKey: dm, meta: { conv: 'group:77777', channel: 'qq', user: 12345 } },
    { senderKey: dm, meta: { conv: 'private:12345', user: 12345, senderPrivate: 'private:22222' } },
    { senderKey: dm, meta: { conv: 'private:12345', user: 12345, user_id: 22222, senderId: 12345 } },
    { meta: { user: 67890 } }, { meta: { conv: { kind: 'private', id: '67890' } } },
    { meta: { direction: 'outbound' } }, { meta: { self: true } }, { meta: { sourceEvent: 3 } },
    { contextDelivery: 'archive-only' as const }, { ephemeral: true as const }, { type: 'qq.sent' },
  ]) append(100, '还没睡', patch)
  await life.maybeReachOut()
  assert.equal(events.length, 0)
  append(65, '睡醒啦')
  await life.maybeReachOut()
  assert.equal(events[0].meta?.qqRecipient, id)
})

test('收尾额外留空有上限，私聊重新发言后仍服从原搭话间隔', async t => {
  for (const [text, limit] of [['我先忙了', 120], ['先忙了，回头聊', 120], ['先别打扰我', 480], ['晚安', 480], ['晚安宝宝！', 480]] as const) {
    const quiet = await setup(t)
    quiet.append(limit - 1, text)
    await quiet.life.maybeReachOut()
    assert.equal(quiet.events.length, 0, text)
    quiet.append(5, '现在有空了')
    await quiet.life.maybeReachOut()
    assert.equal(quiet.events.length, 0, '不能跳过原本的最短间隔')
    const later = await setup(t)
    later.append(limit + 1, text)
    await later.life.maybeReachOut()
    assert.equal(later.events[0].meta?.qqRecipient, id)
  }
})

test('无私聊证据不取定向线索，其他平台同号不借用 QQ 身份，双平台冲突跳过', async t => {
  const empty = await setup(t)
  empty.append(90, '嗨', { senderKey: 'group:12345', meta: { user_id: 12345, conv: { kind: 'group', id } } })
  await empty.life.maybeReachOut()
  assert.equal(empty.events[0].meta?.qqRecipient, undefined)
  assert.equal(empty.events[0].meta?.targetQQ, undefined)
  assert.doesNotMatch(empty.events[0].text ?? '', /上次那张唱片|private:12345/)
  assert.match(empty.events[0].text ?? '', /安静跳过，不编造/)
  const nonqq = await setup(t)
  nonqq.append(90, '嗨', { source: 'telegram', type: 'message', senderKey: id })
  await nonqq.life.maybeReachOut()
  assert.match(nonqq.events[0].text ?? '', /telegram/)
  assert.equal(nonqq.events[0].meta?.pocketId, undefined)
  assert.equal(nonqq.events[0].meta?.targetQQ, undefined)
  const ambiguous = await setup(t)
  ambiguous.append(120, '嗨')
  ambiguous.append(90, '你好', { source: 'telegram', type: 'message', senderKey: id })
  await ambiguous.life.maybeReachOut()
  assert.equal(ambiguous.events.length, 0)
})

test('普通私聊候选静默六小时后仍能识别平台，群键不能冒充个人候选', async t => {
  const { life, append, events, dataDir } = await setup(t, { favoredId: 0, reachChance: 1 })
  const entry = { score: 80, lastAt: ago(600) }
  writeFileSync(join(dataDir, 'affinity.json'), JSON.stringify({ people: { [dm]: entry, 'group:99999': entry } }))
  append(480, '她说晚安')
  await life.maybeReachOut()
  assert.equal(events[0].meta?.qqRecipient, id)
  assert.equal(events[0].meta?.pocketId, 'p123')
})

test('有定向内容也不能绕过主动开关、概率、最低间隔或静默', async t => {
  for (const overrides of [{ reachOut: false }, { reachFavoredChance: 0 }, { reachFavored: false }, { reachFavoredGapMinutes: 120 }]) {
    const { life, append, events } = await setup(t, overrides)
    append(90, '在呢')
    await life.maybeReachOut()
    assert.equal(events.length, 0)
  }
  const { life, append, events, rhythm } = await setup(t)
  append(90, '在呢')
  rhythm.setHushed(true, dm)
  await life.maybeReachOut()
  assert.equal(events.length, 0)
})
