import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AgencyEngine } from '../src/agency.ts'
import { rewriteCompactToolRefs } from '../src/compact-tools.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { computeUtility } from '../src/modules/life/utility.ts'
import { canonicalRhythmChannel, RhythmScheduler } from '../src/rhythm.ts'
import { normalizeChannelKey, RoomSense } from '../src/room.ts'
import { HumanlikeWorld } from '../src/world.ts'

test('0.9.4 RoomSense 严格双人判定、粗分桶防缓存击穿与多群 lastSpeaker 零串台', () => {
  let now = Date.parse('2026-12-08T15:00:00+08:00')
  const room = new RoomSense(() => now)

  assert.equal(normalizeChannelKey('qq.group.123'), 'qq:group:123')
  // A 群与 B 群并发发言互不串台
  room.record({ channel: 'qq:group:100', senderId: 'u1', at: now })
  room.record({ channel: 'qq:group:200', senderId: 'u2', at: now + 1000 })
  assert.equal(room.lastSpeakerOf('qq.group.100'), 'u1')
  assert.equal(room.lastSpeakerOf('qq:group:200'), 'u2')

  // 2 个人在 3 分钟内发满 6 条且无人 @bot → 触发双人密聊感
  for (let i = 0; i < 3; i++) {
    room.record({ channel: 'qq:group:300', senderId: 'a', at: now + i * 20_000 })
    room.record({ channel: 'qq:group:300', senderId: 'b', at: now + i * 20_000 + 5_000 })
  }
  const duoCue = room.renderGroupCue('qq:group:300', now + 60_000)
  assert.match(duoCue, /两个人/)
  assert.doesNotMatch(duoCue, /\d+\s*分钟/)
  assert.equal(room.isOthersTalking('qq:group:300', now + 60_000), true)

  // 一旦有人 @bot，不再判定双人密聊
  room.record({ channel: 'qq:group:300', senderId: 'a', mentionedBot: true, at: now + 70_000 })
  assert.equal(room.snapshot('qq:group:300', now + 71_000).duoChat, false)
})

test('0.9.4 affinity.emotionBlock 去 ID/去百分比/去英文枚举，且自动注入当前说话人雷点与 GroupVibe.mood', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-v094-aff-'))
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

    // 写入普通人称呼、雷点与情绪余波
    await invoke('updatePersonProfile', [{ account: '555666', callAs: '阿明', avoid: '别提加班' }])
    await invoke('addPersonEmotion', [{ account: '555666', kind: 'upset', intensity: 4, reason: '放鸽子' }])

    // 写入群短期气氛 mood
    const affTool = world.tools().find((t) => t.name === 'humanlike_affinity')!
    await affTool.handler({ action: 'group_vibe_set', groupId: '88888', mood: '大家正在起哄抽奖' }, {} as never)

    // 模拟 555666 在 88888 群发言
    await world.onEvent({
      origin: 'external',
      source: 'qqbot',
      type: 'qq.message',
      senderKey: 'qq:group:88888',
      text: '哈哈哈抽中了',
      meta: { senderId: '555666' },
    } as never)

    const vars = await world.envPromptVars()
    const emo = vars['affinity.emotions'] ?? ''
    assert.ok(emo.includes('阿明'))
    assert.ok(!emo.includes('555666'), 'emotionBlock must not leak account ID')
    assert.ok(!emo.includes('%'), 'emotionBlock must not leak percentage')
    assert.ok(!/upset|happy/i.test(emo), 'emotionBlock must not leak English enum')

    const sec = vars['humanlike.sections'] ?? ''
    assert.match(sec, /避开雷点：别提加班/)
    assert.match(sec, /群内当下气氛：大家正在起哄抽奖/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.9.4 AgencyEngine 持久化 groupColdStreaks、扩充冷暖正则与 work 短句防误触', () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-v094-agency-'))
  try {
    const a1 = new AgencyEngine(dir)
    a1.touchChannel('qq:group:777', '有人吗')
    a1.recordOutboundRound(true)
    a1.recordOutboundRound(true)
    a1.flushPending()

    // 重启后仍记住该群连续冷场 2 次
    const a2 = new AgencyEngine(dir)
    assert.equal(a2.isGroupCold(2, 'qq.group.777'), true)

    // 短闲聊含「报错」不误切 work，长技术句或 PR #12 才切 work
    a2.touchChannel('qq:c2c:100', '刚报错了哈哈')
    assert.equal(a2.activeSceneMode(), 'private')
    a2.touchChannel('qq:c2c:100', '帮我看看这个 PR #42 的 diff')
    assert.equal(a2.activeSceneMode(), 'work')

    // 冷暖正则扩充：666 / 哈哈哈哈 为暖，单个「。」为冷
    a2.markTopicShared('新番')
    a2.touchChannel('qq:c2c:100', '哈哈哈哈666')
    assert.ok(a2.topicWeight('新番') > 0)
    a2.markTopicShared('天气')
    a2.touchChannel('qq:c2c:100', '。')
    assert.ok(a2.topicWeight('天气') < 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.9.4 RhythmScheduler 按渠道分账 hush/declines 且 utility 支持 othersTalking 成本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-v094-rhythm-'))
  try {
    const now = Date.parse('2026-12-08T14:00:00+08:00')
    const r = new RhythmScheduler({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      now: () => now,
      config: { quietFrom: 0, quietTo: 0, dailyPushes: 10, pushGapSec: 60 },
    })
    r.setHushed(true, 'qq:group:111')
    assert.equal(r.reserve({ now, channel: 'qq.group.111' }).allowed, false)
    const grp222 = r.reserve({ now, channel: 'qq:group:222' })
    assert.equal(grp222.allowed, true)
    grp222.cancel()

    const quietRoom = computeUtility({ source: 'contact', salience: 0.6, closeness: 0.7, othersTalking: false })
    const busyRoom = computeUtility({ source: 'contact', salience: 0.6, closeness: 0.7, othersTalking: true })
    assert.ok(busyRoom.score < quietRoom.score)
    assert.ok(busyRoom.terms.some((t) => t.label === '他人在热聊'))

    // 私聊渠道键统一：life.reach 用裸账号预约，onEvent 用 qq:c2c:<id> 复位同一桶
    assert.equal(canonicalRhythmChannel('9000000001'), 'dm:9000000001')
    assert.equal(canonicalRhythmChannel('qq:c2c:9000000001'), 'dm:9000000001')
    assert.equal(canonicalRhythmChannel('qq.private.9000000001'), 'dm:9000000001')
    const rsv = r.reserve({ now, channel: '9000000001' })
    assert.equal(rsv.allowed, true)
    rsv.commit()
    assert.equal(r.reserve({ now: now + 120_000, channel: '9000000001' }).reason, 'pending-response')
    r.registerUserTurn(now + 120_000, 'qq:c2c:9000000001')
    assert.equal(r.reserve({ now: now + 180_000, channel: '9000000001' }).allowed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.9.4 compactTools 自动改写旧独立工具名（回执与事件统一对齐）', async () => {
  assert.equal(
    rewriteCompactToolRefs('用 humanlike_mind_done 或 humanlike_learn_note 记一条'),
    '用 humanlike_mind(action="done") 或 humanlike_learn(action="note") 记一条',
  )
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-v094-compact-'))
  try {
    const world = new HumanlikeWorld({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      cfg: {
        ...HUMANLIKE_DEFAULTS,
        compactTools: true,
        modules: { affinity: false, life: false, together: false, mind: true, pulse: false, learn: false, clock: false, real: false, voice: false, feeling: false },
      },
    })
    const mindTool = world.tools().find((t) => t.name === 'humanlike_mind')!
    const raw = await mindTool.handler({ action: 'want', text: '晚上看番', why: '刚追到精彩处' }, {} as never)
    const receipt = typeof raw === 'string' ? raw : (raw as { text?: string })?.text ?? ''
    assert.ok(!receipt.includes('humanlike_mind_list'), `unexpected standalone tool name in: ${receipt}`)
    assert.ok(receipt.includes('humanlike_mind(action="list")'), `got: ${receipt}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
