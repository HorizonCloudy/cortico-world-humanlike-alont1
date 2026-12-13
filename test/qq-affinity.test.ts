import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts'
import { AFFINITY_DEFAULTS } from '../src/modules/affinity/config.ts'
import { AffinityWorld, type AffinityFile } from '../src/modules/affinity/world.ts'
import { adaptEvent } from '../src/modules/voice/learn.ts'
import { nowIso } from 'cortico/core/util.ts'

const timezone = 'Asia/Shanghai'
const room = 'group:77777'
const final = (user: number, message: number, conv = room) => ({
  channel: 'qq',
  conv,
  user,
  sender: '同名',
  senderPrivate: 'private:' + user,
  atMe: false,
  role: 'member',
  platformMessageId: String(message),
})
const envelope = (meta: Record<string, unknown>, extras: Partial<EventEnvelope> = {}): EventEnvelope => ({
  type: 'qq.message',
  origin: 'external',
  source: 'qqbot',
  contextDelivery: 'deliver',
  cursor: 1,
  ts: new Date().toISOString(),
  senderKey: room,
  meta,
  text: '【此前群聊片段，仅供参考】同名(33333)：这是别人的历史。\n[at:44444]',
  ...extras,
})
const batch = (messages: unknown[], extras: Record<string, unknown> = {}) =>
  envelope({
    channel: 'qq',
    conv: room,
    batch: true,
    receiveKind: 'batch',
    batchCount: messages.length,
    messages,
    ...extras,
  })
async function fixture(t: TestContext, config = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'affinity-qq-'))
  const file = join(dataDir, 'affinity.json')
  const store = new JsonlEventStore({ dataDir, run: 'r-20261213-110000-0001', timezone })
  const host = { store } as unknown as WorldHost
  const create = () => new AffinityWorld({ dataDir, timezone, cfg: { ...AFFINITY_DEFAULTS, ...config } })
  let world = create()
  await world.start(host)
  t.after(async () => {
    await world.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return {
    store,
    get world() {
      return world
    },
    add(e: EventEnvelope) {
      const { cursor, ...body } = e
      return store.append(body)
    },
    query(account: string) {
      return world
        .tools()
        .find((x) => x.name === 'humanlike_affinity_get')!
        .handler({ account }, {} as never)
    },
    person(id: string) {
      return world.studioSnapshot().people.find((x) => x.id === id)!
    },
    saved() {
      world.flushPending()
      return JSON.parse(readFileSync(file, 'utf8')) as AffinityFile
    },
    async reopen(people?: AffinityFile['people']) {
      await world.stop()
      if (people) writeFileSync(file, JSON.stringify({ version: 1, people }))
      world = create()
      await world.start(host)
    },
  }
}

test('QQ Final 群聊单条、合并、唤醒按发言人拆分，私聊同号合并，历史和通知没有分', async (t) => {
  const f = await fixture(t)
  f.add(envelope(final(11111, 101)))
  f.add(
    batch([final(11111, 102), final(22222, 103), { conv: room, pokeFrom: 33333 }, final(11111, 104)], {
      messageIds: ['102', '103', '104'],
      batchCount: 3,
      noticeCount: 1,
      dropped: 7,
    }),
  )
  f.add(batch([final(22222, 105), final(11111, 106)], { batch: false, receiveKind: 'wake', atMe: true }))
  f.add(envelope(final(11111, 107, 'private:11111'), { senderKey: 'private:11111' }))
  await Promise.all(['11111', '22222', '11111', '33333', '44444', '77777'].map(f.query))
  assert.deepEqual(
    ['11111', '22222', '33333', '44444', '77777'].map((k) => [f.person(k).msgs, f.person(k).score]),
    [
      [5, 2],
      [2, 0.8],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
  )
  assert.doesNotMatch(JSON.stringify(f.saved()), /同名|历史|group:77777/)
  await f.reopen()
  await f.query('11111')
  assert.equal(f.person('11111').msgs, 5)
})

test('QQ Final 缺员、矛盾来源、派生材料、非消息条目、重复投递都不能顶替真人', async (t) => {
  const f = await fixture(t)
  const normal = final(11111, 201)
  for (const patch of [
    { user_id: 22222 },
    { senderPrivate: 'private:33333' },
    { conv: 'group:88888' },
    { channel: 'other' },
    { direction: 'outbound' },
    { self: true },
    { self_id: 11111 },
    { materialKind: 'image' },
    { sourceEvent: 1 },
    { user: 0 },
    { user: 'group:77777' },
    { user: '11111.0' },
  ])
    f.add(envelope({ ...normal, ...patch, platformMessageId: undefined }))
  for (const patch of [
    { origin: 'internal' },
    { contextDelivery: 'archive-only' },
    { ephemeral: true },
    { type: 'qq.recall' },
    { type: 'qq.sent' },
    { senderKey: 'private:11111' },
  ] as Partial<EventEnvelope>[])
    f.add(envelope({ ...normal, platformMessageId: undefined }, patch))
  f.add(envelope({ conv: room, sender: '11111', at: 11111, user: null }))
  f.add(
    batch(
      [
        null,
        '伪造',
        {},
        { sender: '11111' },
        { user: 11111, type: 'qq.poke' },
        { user: 11111, pokeFrom: 11111 },
        { ...normal, direction: 'outbound' },
        { ...normal, sourceEvent: 7 },
        final(11111, 208, 'group:88888'),
        { ...final(11111, 205), self: true },
        { ...final(11111, 206), user_id: 22222 },
        final(11111, 207),
        normal,
        normal,
      ],
      { messageIds: ['201', '205', '206', '208'] },
    ),
  )
  f.add(envelope(normal))
  f.add(envelope(final(11111, 201, 'group:88888'), { senderKey: 'group:88888' }))
  await f.query('11111')
  assert.equal(f.person('11111').msgs, 2)
  await f.reopen()
  f.add(envelope(normal))
  f.add(envelope(final(11111, 202)))
  await f.query('11111')
  assert.equal(f.person('11111').msgs, 3)
  assert.match(String(await f.query('group:77777')), /bad input|群号/)
  assert.equal(f.person('group:77777'), undefined)
})

test('QQ Better、内置 QQ、QQ 频道、其他平台可并存，群号只在确有同号发言人时记给此人', async (t) => {
  const f = await fixture(t)
  const conv = { kind: 'group', id: 77777 }
  f.add(envelope({ conv, direction: 'inbound', user: 11111, user_id: 11111, messageText: '甲' }))
  f.add(envelope({ conv, user: 22222, senderId: 11111, messageText: '冲突' }))
  f.add(envelope({ conv, user_id: 11111, message_id: 82 }, { source: 'qq', senderKey: '11111' }))
  f.add(envelope({ conv, user_id: 11111 }, { source: 'qq', senderKey: '22222' }))
  f.add(envelope({ conv, user: 77777, messageText: '我和群恰巧同号' }))
  f.add(
    envelope(
      { target: { kind: 'group', id: 'xyz' }, sender: { openid: 'peer-A' } },
      { type: 'qq-official.message', source: 'qq-official', senderKey: 'qq-official.group:xyz' },
    ),
  )
  f.add(envelope({}, { type: 'console.input', source: 'console', senderKey: 'console' }))
  f.add(envelope({ user: 11111 }, { type: 'other.message', source: 'other', senderKey: room }))
  const ids = ['11111', '22222', '77777', 'peer-A', 'console']
  for (const id of ids) await f.query(id)
  assert.deepEqual(
    ids.map((id) => f.person(id).msgs),
    [2, 0, 1, 1, 1],
  )
})

test('从 0.9.10 只补当日原本被跳过的群聊，已收过的私聊和内置群聊不重算，保留手调档案', async (t) => {
  const f = await fixture(t)
  const today = nowIso(timezone).slice(0, 10)
  const yesterday = new Date(Date.now() - 86_400_000).toISOString()
  f.add(envelope(final(11111, 1), { ts: yesterday }))
  f.add(
    envelope({ user_id: 11111, conv: { kind: 'group', id: 77777 } }, { source: 'qq', senderKey: '11111' }),
  )
  f.add(envelope(final(11111, 2, 'private:11111'), { senderKey: 'private:11111' }))
  f.add(batch([final(11111, 3), final(11111, 4), final(22222, 5)]))
  await f.reopen({
    '11111': {
      score: 32,
      best: 44,
      msgs: 10,
      messageCursor: f.store.latestCursor(),
      firstAt: yesterday,
      lastAt: yesterday,
      note: '手调',
      callAs: '阿梨',
      tags: ['桌游'],
      avoid: '香菜',
      day: today,
      gainedToday: 11.5,
    },
  })
  f.add(envelope(final(11111, 6)))
  await Promise.all([f.query('11111'), f.query('11111')])
  await f.reopen()
  await f.query('11111')
  const rec = f.saved().people['11111']!
  assert.deepEqual(
    [rec.msgs, rec.score, rec.gainedToday, rec.best, rec.note, rec.callAs, rec.tags, rec.avoid, rec.firstAt],
    [13, 32.5, 12, 44, '手调', '阿梨', ['桌游'], '香菜', yesterday],
  )
  // 旧版已经结算的私聊换了游标再次投递，也不应加分或增加句数。
  f.add(envelope(final(11111, 2, 'private:11111'), { senderKey: 'private:11111' }))
  f.add(envelope(final(11111, 7)))
  await f.query('11111')
  assert.deepEqual([f.person('11111').msgs, f.person('11111').score], [14, 32.5])
})

test('固定分的最后来信也能从批量群聊更新，首次按人查询后维持固定分', async (t) => {
  const f = await fixture(t, { favoredId: 11111 })
  const now = f.add(batch([final(11111, 6), final(22222, 7)])).ts
  await f.reopen()
  assert.equal(f.person('11111')?.lastAt, now)
  await f.query('11111')
  assert.deepEqual([f.person('11111').score, f.person('11111').msgs], [100, 1])
  assert.equal(f.person('22222'), undefined)
})

test('QQ Final 没有逐人正文时，不把历史片段、多人信封或不明身份交给学话', () => {
  for (const e of [
    batch([final(11111, 301), final(22222, 302)]),
    envelope(final(11111, 303)),
    envelope({ conv: room, messageText: '只有群号' }),
    envelope({ user: 22222, messageText: '私聊账号不符' }, { senderKey: 'private:11111' }),
    envelope({ conv: room, user: 11111, senderId: 22222, messageText: '冲突' }),
  ])
    assert.equal(adaptEvent(e, { sources: [] }), null)
})

test('迁移同批多人只读两段，第二段失败不更新任何人的分数或进度，重试也不漏消息', async (t) => {
  const f = await fixture(t)
  const ids = Array.from({ length: 24 }, (_, i) => String(11000 + i))
  const row = (offset: number) => batch(ids.map((id, index) => final(Number(id), offset + index)))
  f.add(row(10))
  f.add(row(50))
  const people = Object.fromEntries(
    ids.map((id, i) => [
      id,
      {
        score: 10,
        best: 10,
        msgs: 0,
        firstAt: '',
        lastAt: '',
        note: '',
        messageCursor: (i % 2) + 1,
      },
    ]),
  )
  await f.reopen(people)
  f.add(row(100))
  let scans = 0
  const original = f.store.range.bind(f.store)
  f.store.range = (q) => {
    if (++scans === 2) throw Error('读取中断')
    return original(q)
  }
  const outcomes = await Promise.allSettled(ids.map(f.query))
  assert.ok(outcomes.every((v) => v.status === 'rejected'))
  assert.deepEqual(f.saved().people, people)
  scans = 0
  f.store.range = (q) => {
    scans++
    return original(q)
  }
  await Promise.all(ids.map(f.query))
  assert.equal(scans, 2)
  for (const id of ids) assert.deepEqual([f.person(id).msgs, f.person(id).score], [3, 11.2])
  f.add(row(200))
  f.world.observePeople([...ids, ...ids])
  await f.query(ids[0])
  assert.equal(scans, 3)
  const saved = f.saved()
  for (const id of ids) assert.equal(saved.people[id].msgs, 4)
})

test('批内污染仅跳过冲突的消息号，通知、成员昵称、引用与历史标记不是发言', async (t) => {
  const f = await fixture(t)
  f.add(
    batch([
      final(11111, 504),
      final(22222, 504),
      final(11111, -505),
      { ...final(22222, 506), history: true },
      { ...final(11111, 507), notice_type: 'group_recall' },
      { ...final(11111, 508), user: { id: 11111, user_id: 22222 } },
      { conv: room, user: '12345', replay: true },
      { conv: room, sender: '11111', reply: { user_id: 11111 } },
    ]),
  )
  f.add(batch([], { batchCount: 0, noticeCount: 1, user: 11111, atMe: true }))
  f.add(envelope({ channel: 'qq', conv: room, user: 11111, batch: true, messages: '异常负载' }))
  f.add(envelope({ channel: 'qq', conv: room, senderPrivate: 'private:22222', platformMessageId: '-508' }))
  await Promise.all(['11111', '22222', '12345'].map(f.query))
  assert.deepEqual(
    ['11111', '22222', '12345'].map((id) => f.person(id).msgs),
    [1, 1, 0],
  )
})

test('QQ Better 私聊聚合按有归属的片段计数，混入另一个账号的整包不计也不学', async (t) => {
  const f = await fixture(t)
  const line = (id: string, user?: number) => ({
    messageId: id,
    text: '小笼包',
    ts: new Date().toISOString(),
    user,
  })
  const dm = (messages: unknown[]) =>
    envelope(
      {
        conv: { kind: 'private', id: 11111 },
        user: 11111,
        direction: 'inbound',
        channel: 'qq',
        messageText: '小笼包\n小笼包',
        messageTextBasis: 'aggregated-normalized-messages',
        messages,
      },
      { senderKey: 'private:11111' },
    )
  f.add(dm([line('301'), line('302')]))
  const conflicting = dm([line('501'), line('502', 22222)])
  f.add(conflicting)
  assert.equal(adaptEvent(conflicting, { sources: [] }), null)
  await f.query('private:11111')
  await f.query('22222')
  assert.deepEqual(
    ['11111', '22222'].map((id) => f.person(id).msgs),
    [2, 0],
  )
  assert.equal(f.person('private:11111'), undefined)
})

test('真实群聊带来的普通涨分和模型调整共享上限，跨天旧消息只记句数', async (t) => {
  const f = await fixture(t, { dailyGainCap: 1 })
  await f.query('11111')
  f.add(envelope(final(11111, 1), { ts: new Date(Date.now() - 86400000).toISOString() }))
  f.add(envelope(final(11111, 2)))
  f.add(envelope(final(11111, 3)))
  const adjust = f.world.tools().find((x) => x.name === 'humanlike_affinity_adjust')!
  await adjust.handler({ account: '11111', delta: 1, reason: '一起收好桌游' }, {} as never)
  const rec = f.saved().people['11111']
  assert.deepEqual([rec.msgs, rec.score, rec.gainedToday], [3, 1, 1])
  f.add(envelope(final(11111, 4)))
  await f.query('11111')
  assert.deepEqual([f.person('11111').msgs, f.person('11111').score], [4, 1])
})
