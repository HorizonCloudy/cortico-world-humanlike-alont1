import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { WorldHost } from 'cortico/core/types.ts'
import { AgencyEngine, TOPIC_REPEAT_MS } from '../src/agency.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { LifeWorld } from '../src/modules/life/world.ts'
import { HumanlikeWorld } from '../src/world.ts'

const now = Date.parse('2026-12-12T14:00:00+08:00')
const account = '12345678'

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-pocket096-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function pocket(t: TestContext): AgencyEngine {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-pocket096-'))
  const a = new AgencyEngine(dir, () => now)
  t.after(() => {
    a.flush()
    rmSync(dir, { recursive: true, force: true })
  })
  return a
}

test('定向口袋只匹配完整 QQ 私聊账号，不按群号、同名昵称或其他平台的尾号猜测', (t) => {
  const a = pocket(t)
  const item = a.addPocket('书签', '上次那一页', 'qq:c2c:12345678')
  a.addPocket('昵称', '暂存', '小明')
  a.addPocket('群', '留给群里', 'group:12345678')
  a.addPocket('短号', '不是完整账号', '123')
  for (const target of [undefined, '', '123', '1234567', '012345678', '123456789', '小明', 'group:12345678',
    'qq.group.12345678', 'telegram:private:12345678', 'group:22222:private:12345678', '小明12345678']) {
    assert.equal(a.pickShareable(now, target), null, target)
    assert.deepEqual(a.desireToSpeak(now, target), { boost: 0, cue: '' })
  }
  for (const target of [account, 'private:12345678', 'qqbot.private.12345678', 'qq:c2c:12345678', 'dm:12345678']) {
    assert.equal(a.pickShareable(now, target)?.id, item.id)
  }
  assert.equal(a.toPromptSection(), '')
  assert.equal(a.markPocketShared(), null)
  assert.equal(a.snapshot().pocket.length, 4)
})

test('定向条目优先于热门通用条目，过期后回退，省略 id 不会误删别人的口袋', (t) => {
  const a = pocket(t)
  const personal = a.addPocket('书签', '只给他看', account, 1)
  const generic = a.addPocket('新番', '周日更新')
  a.recordTopicFeedback(generic.topic, true)
  assert.equal(a.desireToSpeak(now, account).pocketId, personal.id)
  assert.equal(a.desireToSpeak(now, '888888').pocketId, generic.id)
  assert.match(a.toPromptSection(), /周日更新/)
  assert.doesNotMatch(a.toPromptSection(), /书签|只给他看/)
  assert.equal(a.markPocketShared()?.id, generic.id)
  assert.equal(a.pickShareable(now, account)?.id, personal.id)
  const fallback = a.addPocket('漫画', '周五更新')
  assert.equal(a.pickShareable(now + 3_600_000, account)?.id, fallback.id)
})

test('明确分享才进入六小时冷却，重载后仍只采纳对应私聊的反馈，定向偏好不进共享前缀', (t) => {
  const a = pocket(t)
  const item = a.addPocket('礼物', '选了蓝色', 'private:12345678')
  a.addPocket('礼物', '记得包装', account)
  assert.equal(a.isTopicRepeated(item.topic), false)
  assert.equal(a.markPocketShared(item.id)?.id, item.id)
  a.flush()
  a.reload()
  a.touchChannel('qq:group:12345678', '哈哈哈', now + 1000)
  a.touchChannel('private:12345679', '好吧', now + 2000)
  assert.equal(a.topicWeight(item.topic, account), 0)
  a.touchChannel('qq.c2c.12345678', '太好啦！', now + 3000)
  assert.equal(a.topicWeight(item.topic, account), 1)
  assert.equal(a.topicWeight(item.topic), 0)
  a.recordTopicFeedback(item.topic, true, account)
  assert.equal(a.topicWeight(item.topic, account), 2)
  assert.deepEqual(a.tidyAndDistillPreferences(now, true), [])
  assert.equal(a.toPromptSection(), '')
  assert.equal(a.pickShareable(now + TOPIC_REPEAT_MS - 1, account), null)
  assert.equal(a.pickShareable(now + TOPIC_REPEAT_MS, account)?.content, '记得包装')
})

test('自由时间只引用可用的碎碎念工具，念头存放使用 pocket 动作', (t) => {
  const a = pocket(t)
  assert.match(a.freeTimeSuggestion(), /humanlike_pulse\(action="note"\)/)
  assert.match(a.freeTimeSuggestion(now, 'humanlike_inner_note'), /humanlike_inner_note/)
  assert.doesNotMatch(a.freeTimeSuggestion(now, null), /humanlike_/)
  a.addIdea('桥下的声音')
  assert.match(a.freeTimeSuggestion(now, null), /humanlike_agency\(action="pocket"\)/)
  assert.doesNotMatch(a.freeTimeSuggestion(), /stash/)
})

// 仅接收内部事件，测试宿主不提供任何发送工具。
async function reach(t: TestContext, source: string) {
  const world = new HumanlikeWorld({
    dataDir: scratch(t),
    timezone: 'Asia/Shanghai',
    cfg: {
      ...HUMANLIKE_DEFAULTS,
      modules: { ...HUMANLIKE_DEFAULTS.modules, affinity: false, together: false, mind: false, pulse: false },
      life: { ...HUMANLIKE_DEFAULTS.life, reachOut: true, reachFavoredChance: 1, favoredId: account },
      mind: { ...HUMANLIKE_DEFAULTS.mind, quietFrom: 0, quietTo: 0 },
    },
  })
  const { agency, modules } = world as unknown as { agency: AgencyEngine; modules: { world: unknown }[] }
  const life = modules.find(m => m.world instanceof LifeWorld)?.world
  assert.ok(life instanceof LifeWorld)
  const item = agency.addPocket('猫咪', '那只橘猫终于出门了', account)
  const events: Parameters<WorldHost['pushEvent']>[0][] = []
  const heard = { origin: 'external', source, type: 'message', senderKey: account, ts: new Date(Date.now() - 2 * 3_600_000).toISOString() }
  const host = {
    store: { range: async () => [heard] },
    pushEvent: async (event: typeof events[number]) => { events.push(event); return event },
  } as unknown as WorldHost
  await world.start(host)
  try {
    life.tick().activity = '看漫画'
    await life.maybeReachOut()
    assert.equal(events.length, 1)
    const event = events[0]!
    assert.equal(event.type, 'life.reach')
    assert.equal(agency.isTopicRepeated(item.topic), false)
    assert.equal(agency.pickShareable(undefined, account)?.id, item.id)
    if (source === 'qqbot') {
      assert.equal(event.meta?.pocketId, item.id)
      assert.equal(event.text?.split(item.content).length, 2)
      assert.ok(event.text?.includes(`humanlike_agency(action="shared", id="${item.id}")`))
      assert.match(event.text ?? '', /只在确实聊到后/)
      const tool = world.tools().find(tool => tool.name === 'humanlike_agency')!
      await tool.handler({ action: 'shared', id: item.id }, {} as never)
      assert.equal(agency.isTopicRepeated(item.topic), true)
      assert.equal(agency.snapshot().pocket.length, 0)
    } else {
      assert.equal(event.meta?.pocketId, undefined)
      assert.doesNotMatch(event.text ?? '', /橘猫|猫咪|action="shared"/)
    }
  } finally {
    await world.stop()
  }
}

test('life.reach 仅注入一份定向线索，不把内部事件当作已分享', t => reach(t, 'qqbot'))
test('life.reach 不向已知同号的其他平台推荐 QQ 定向内容', t => reach(t, 'telegram'))
