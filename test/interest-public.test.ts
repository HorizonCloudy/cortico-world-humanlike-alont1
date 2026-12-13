import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { AgencyEngine } from '../src/agency.ts'
import { HOUR } from '../src/interests.ts'

const account = 'private:12345'
const progress = { content: '转调前慢了半拍', reaction: '很喜欢这一段', next: '换成小调呢' }
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agency-public-'))
  const file = join(dir, 'agency.json')
  let now = Date.parse('2026-12-12T23:30:00+08:00')
  let engine = new AgencyEngine(dir, () => now)
  t.after(() => { engine.flush(); rmSync(dir, { recursive: true, force: true }) })
  return {
    engine, advance(hours: number) { now += HOUR * hours },
    reload() {
      engine.flush()
      engine = new AgencyEngine(dir, () => now)
      return engine
    },
    file,
  }
}

test('共享前缀不会拿走隔夜情绪，主动私聊、群工具不带私人的想法和足迹', t => {
  const s = setup(t)
  const a = s.engine
  a.recordOvernightEcho('隔夜私事')
  a.recordFootprint('note', '仅此一次的足迹')
  const idea = a.addIdea('私下研究的曲子')
  a.recordProgress(idea.id, progress, account)
  s.advance(1)
  const b = s.reload()
  assert.equal(b.toPromptSection(undefined, false), '')
  assert.doesNotMatch(JSON.stringify(b.modelStatus()), /私下|足迹|隔夜|慢了半拍|12345/)
  assert.equal(b.desireToSpeak(undefined, 'private:99999').cue, '')
  assert.match(b.desireToSpeak(undefined, account).cue, /慢了半拍/)
  assert.equal(b.consumeOvernightEcho(), '隔夜私事')
})

test('旧版数据恢复时，损坏的定向条目不会变成通用分享，重复候选只保留一份', t => {
  const s = setup(t)
  const a = s.engine
  const idea = a.addIdea('曲子')
  const item = a.recordProgress(idea.id, progress, account)
  a.markOffered(item.pocketId!)
  a.flush()
  const legacy = JSON.parse(readFileSync(s.file, 'utf8'))
  delete legacy.interestSerial
  const old = legacy.pocket[0]
  legacy.pocket.unshift({ ...old, id: 'pkt_old', offeredAt: undefined })
  legacy.pocket.push({ ...old, id: 'pkt_missing', target: undefined }, { ...old, id: 'pkt_invalid', ideaId: null, target: null })
  writeFileSync(s.file, JSON.stringify(legacy))
  const b = s.reload()
  assert.equal(b.snapshot().pocket.length, 1)
  assert.equal(b.pickShareable(undefined, account), null)
  assert.deepEqual(b.modelStatus().pocket, [])
  assert.equal(b.interestCards()[0].steps[0].reaction, progress.reaction)
})

test('同一毫秒重启、新增与重复提交不复用旧条目 ID，也不重复写同一候选', t => {
  const s = setup(t)
  const first = s.engine.addPocket('演出', '选好座位了', account)
  assert.equal(s.engine.addPocket('演出', '选好座位了！', '12345').id, first.id)
  assert.ok(s.engine.drop(first.id))
  const b = s.reload()
  const second = b.addPocket('演出', '换了座位', account)
  assert.notEqual(first.id, second.id)
  assert.equal(b.markPocketShared(first.id), null)
  assert.equal(b.pickShareable(undefined, account)?.id, second.id)
  assert.throws(() => b.addPocket('演出', '新安排', '   '))
})

test('暂停及明确拒绝不被同名通用口袋绕过，多个私聊交错时独立采纳各自反馈', t => {
  const s = setup(t)
  const a = s.engine
  const idea = a.addIdea('曲子')
  a.pauseInterest(idea.id, true)
  assert.throws(() => a.addPocket('曲子！', '再听听'))
  a.pauseInterest(idea.id, false)
  const p = a.recordProgress(idea.id, progress, account)
  a.markPocketShared(p.pocketId)
  a.markTopicShared('花园', undefined, 'private:99999')
  const b = s.reload()
  b.touchChannel('group:12345', '好呀！')
  b.touchChannel(account, '别再聊这个了')
  b.touchChannel('private:99999', '好呀！')
  assert.equal(b.topicWeight('曲子', account), -1)
  assert.equal(b.topicWeight('花园', 'private:99999'), 1)
  assert.throws(() => b.addPocket('曲 子', '换成小调'))
  assert.throws(() => b.addPocket('曲 子', '换成小调', account))
  s.advance(12)
  assert.match(b.freeTimePlan().hint, /换成小调/)
  assert.doesNotMatch(b.freeTimePlan().hint, /target="favored"/)
  assert.equal(b.pickShareable(undefined, account), null)
})

test('一个话题进展多次后只保留四条，未读链接不能夹带编码过的登录参数', t => {
  const s = setup(t)
  const a = s.engine
  const i = a.addIdea('曲子')
  assert.throws(() => a.recordProgress(i.id, { ...progress, source: 'https://example.org/?%74oken=abc' }), /source/)
  for (let n = 0; n < 6; n++) a.recordProgress(i.id, { ...progress, content: '主题变奏' + n }, account)
  const b = s.reload()
  assert.equal(b.snapshot().pocket.length, 1)
  assert.deepEqual(b.interestCards()[0].steps.map(x => x.finding), ['主题变奏2', '主题变奏3', '主题变奏4', '主题变奏5'])
  assert.match(b.pickShareable(undefined, account)!.content, /主题变奏5/)
})
