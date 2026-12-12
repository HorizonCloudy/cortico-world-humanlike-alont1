import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type {
  EventEnvelope,
  DeferredEventSpec,
  EventRangeQuery,
  WorldHost,
  RunPhase,
} from 'cortico/core/types.ts'
import { nextStyle } from '../src/style-cue.ts'
import { HumanlikeWorld } from '../src/world.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'

const conv = { kind: 'group', id: 44 }
const raw = '我会稳稳地接住你的情绪。私密台词'
const row = (cursor: number, patch: Partial<EventEnvelope> = {}): EventEnvelope => ({
  source: 'qq',
  origin: 'external',
  type: 'qq.message',
  run: 'fixture',
  cursor,
  ts: new Date(1700000000000 + cursor * 1000).toISOString(),
  text: '[群「吃瓜」 11:01] 小李(11): 放学了吗',
  senderKey: '11',
  meta: { conv, user_id: 11 },
  ...patch,
})
const reply = (cursor: number, patch: Partial<EventEnvelope> = {}) =>
  row(cursor, {
    type: 'qq.self',
    contextDelivery: 'archive-only',
    senderKey: '25',
    meta: { conv, message_id: 333, user_id: 25 },
    text: '#333 [群「吃瓜」 11:00] 你: ' + raw,
    ...patch,
  })
test('本轮语感只认同一会话已发出的回复，固定提醒不含昵称、账号或原文', () => {
  const tip = nextStyle([reply(1), row(2)])!
  assert.match(tip, /本轮语感.*具体想法/)
  assert.doesNotMatch(tip, /稳稳|私密|小李|吃瓜|\d/)
  const other = row(3, { meta: { conv: { ...conv, id: 123 } } })
  for (const rows of [
    [reply(1)],
    [row(1, { text: raw }), row(2)],
    [reply(1), other],
    [reply(1), row(2), other],
    [reply(1, { type: 'qq.draft' }), row(2)],
    [reply(1, { ephemeral: true }), row(2)],
    [reply(1, { origin: 'internal' }), row(2)],
    [reply(1, { run: 'old' }), row(2)],
    [reply(1), row(2, { type: 'qq.recall' }), row(3)],
    [reply(1), row(2, { contextDelivery: 'archive-only' })],
    [reply(1), row(2, { ts: new Date(1700010000000).toISOString() })],
    [reply(1, { text: raw }), row(2)],
    [reply(1), reply(2, { text: '#333 [群「吃瓜」 11:00] 你: 买了两个包子。' }), row(3)],
    [reply(1), row(2, { source: 'mail' }), row(3)],
    [row(1), reply(2), row(3)],
  ])
    assert.equal(nextStyle(rows), null)
})
test('QQ Better 使用已受理的正文，忽略失败、草稿和渠道说明', () => {
  const base = { source: 'qqbot', senderKey: 'group:44' }
  const ask = row(2, { ...base, meta: { direction: 'inbound', conv } })
  const sent = (delivery: string, messageText?: string) =>
    row(1, { ...base, type: 'qq.sent', text: raw, meta: { direction: 'outbound', delivery, messageText } })
  assert.match(nextStyle([sent('accepted', raw), ask])!, /本轮语感/)
  assert.equal(nextStyle([sent('failed', raw), ask]), null)
  assert.equal(nextStyle([sent('accepted'), ask]), null)
  assert.equal(nextStyle([sent('accepted', '芋泥奶茶真好喝'), ask]), null)
  assert.equal(nextStyle([sent('accepted', raw), { ...ask, senderKey: 'group:45' }]), null)
})
test('轻量场景只搭车一次，不回放挂载前的消息，工具轮、自定义替换、交接及停止后均静默', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-style-'))
  const cfg = structuredClone(HUMANLIKE_DEFAULTS)
  cfg.preset = 'light_chat'
  cfg.enabled = true
  const w = new HumanlikeWorld({ cfg, dataDir: dir, timezone: 'Asia/Shanghai' })
  t.after(async () => {
    await w.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const jobs: DeferredEventSpec[] = []
  const events: EventEnvelope[] = [reply(1)]
  let queued = 0
  const host = {
    store: {
      latestCursor: () => events.length,
      range: (q: EventRangeQuery) =>
        events.filter((e) => e.cursor >= q.fromCursor! && e.cursor <= q.toCursor!),
    },
    pushDeferred: (job: DeferredEventSpec, opts: unknown) => {
      assert.deepEqual(opts, { trigger: 'piggyback' })
      assert.equal(job.origin, 'internal')
      assert.equal(job.type, 'humanlike.style')
      jobs.push(job)
    },
    drainPendingEvents: async (filter: (e: EventEnvelope) => boolean) => {
      if (queued) assert.equal(filter(events[queued - 1]), false)
      return []
    },
    pushEvent: assert.fail,
    log: { warn: assert.fail },
  } as unknown as WorldHost
  const phase = (state: RunPhase['state'], round?: number) =>
    w.onRunPhase({ state, enteredAt: new Date().toISOString(), round, running: [] })
  const deliver = async (round?: number) => {
    phase('delivering', round)
    const hint = await jobs.shift()!.render()
    phase('model', 1)
    phase('idle')
    assert.equal(jobs.length, 1)
    return hint
  }
  await w.start(host)
  events.push(row(2))
  assert.equal(await deliver(), null)
  events.push(reply(3), row(4), row(5))
  queued = 5
  assert.match(String(await deliver()), /本轮语感/)
  queued = 0
  assert.equal(await deliver(), null)
  events.push(reply(6), row(7))
  assert.equal(await deliver(2), null)
  events.push(reply(8))
  w.onHandoffEnded()
  assert.equal(await jobs.shift()!.render(), null)
  events.push(row(9))
  assert.equal(await deliver(), null)
  assert.deepEqual(readdirSync(dir), [])
  await w.webUi().invoke!('studio', 'saveCustomPrompt', [
    { rpBoostMode: 'replace', customPrompt: '用我自己的语气' },
  ])
  events.push(reply(10), row(11))
  assert.equal(await deliver(), null)
  await w.stop()
  assert.equal(await jobs.shift()!.render(), null)
  assert.equal(jobs.length, 0)
})
