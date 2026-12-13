import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts'
import { AgencyEngine } from '../src/agency.ts'
import { HUMANLIKE_DEFAULTS as defaults } from '../src/config.ts'
import { HOUR, type InterestCard, loadIdeas } from '../src/interests.ts'
import { LifeWorld } from '../src/modules/life/world.ts'
import { MindWorld } from '../src/modules/mind/world.ts'
import { ReachReceipts } from '../src/reach-receipts.ts'
import { HumanlikeWorld } from '../src/world.ts'

const noon = Date.parse('2026-12-12T12:00:00+08:00')
const timezone = 'Asia/Shanghai'
const target = 'private:12345'
const note = { content: '空一拍，旋律反倒更悬了', reaction: '我喜欢等下一拍的感觉', next: '换个鼓点会怎样' }

function scratch(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'interest-097-'))
  t.after(() => rmSync(dataDir, {recursive:true,force:true}))
  return dataDir
}

function setup(t: TestContext) {
  const dir = scratch(t)
  let now = noon
  let agency = new AgencyEngine(dir, () => now)
  t.after(() => agency.flush())
  return { agency, advance: (n: number) => now += n * HOUR, restart() {
    agency.flush()
    agency = new AgencyEngine(dir, () => now)
    return agency
  } }
}

test('三天的兴趣延续，重启保留疑问，没有进展不会凭空添故事', t => {
  const s = setup(t)
  let a = s.agency
  const seed = a.freeTimePlan('游戏配乐')
  assert.match(seed.hint, /游戏配乐/)
  a.settleFreeTime(seed.key!)
  assert.equal(a.freeTimePlan().hint, '')
  const idea = a.addIdea('鼓点为什么要停一下', '觉得有点俏皮')
  const first = a.freeTimePlan()
  assert.match(first.hint, /觉得有点俏皮/)
  assert.equal(a.freeTimePlan().hint, first.hint)
  a.settleFreeTime(first.key!)
  assert.equal(a.freeTimePlan().hint, '')
  s.advance(24)
  a = s.restart()
  assert.deepEqual(a.interestCards()[0].steps, [])
  a.recordProgress(idea.id, note)
  assert.equal(a.pickShareable(undefined, target), null)
  assert.equal(a.freeTimePlan().hint, '')
  s.advance(24)
  a = s.restart()
  const hint = a.freeTimePlan().hint
  for (const value of Object.values(note)) assert.ok(hint.includes(value))
  a.recordProgress(idea.id, { content: '切成三拍后很像摇摇晃晃地走', reaction: '我还是更喜欢留白' }, target)
  assert.equal(a.interestCards()[0].steps.length, 2)
  assert.equal(a.pickShareable(undefined, 'group:12345'), null)
  assert.equal(a.pickShareable(undefined, 'private:12346'), null)
  assert.match(a.pickShareable(undefined, target)!.content, /喜欢留白/)
  assert.doesNotMatch(a.toPromptSection(), /鼓点|摇摇晃晃|喜欢留白/)
  s.advance(10)
  assert.equal(a.freeTimePlan().hint, '')
  s.advance(27)
  assert.equal(a.pickShareable(undefined, target), null)
  s.advance(100)
  assert.equal(a.interestCards().length, 0)
})

test('内容去重，分享只提议一次，新结论替代旧结论且不继承收件人', t => {
  const s = setup(t)
  const a = s.agency
  const i = a.addIdea('音乐')
  const r = a.recordProgress(i.id, note, target)
  assert.ok(r.pocketId)
  assert.equal(a.recordProgress(i.id, {...note,content: note.content + '！'}, target).changed, false)
  assert.equal(a.interestCards()[0].steps.length, 1)
  a.markOffered(r.pocketId)
  assert.equal(a.isTopicRepeated(i.topic), false)
  assert.equal(a.pickShareable(undefined, target), null)
  const b = s.restart()
  assert.equal(b.pickShareable(undefined, target), null)
  assert.equal(b.interestCards()[0].waiting,true)
  b.recordProgress(i.id, {content:'我改主意了',reaction:'鼓点再轻一些会更好'})
  assert.equal(b.snapshot().pocket.length,0)
  assert.equal(b.interestCards()[0].waiting,false)
})

test('记录必须含观点，链接只存出处，坏数据局部跳过，旧念头仍可用', t => {
  const { agency: a } = setup(t)
  const i = a.addIdea('音乐')
  assert.throws(() => a.recordProgress(i.id, {content:note.content}), /reaction/)
  for(const source of ['ftp://example.org', 'javascript:alert(1)', 'https://example.org/?token=hidden']) {
    assert.throws(() => a.recordProgress(i.id, {...note,source}, target), /source/)
  }
  assert.equal(a.snapshot().pocket.length, 0)
  a.recordProgress(i.id, {...note,source:'https://example.org/music#part'})
  const restored = loadIdeas([{...i,steps:[null,{},...i.steps!]}, {...i,id:'idea_legacy',steps:undefined}])
  assert.equal(restored[0].steps!.length, 1)
  assert.equal(restored[0].steps![0].source,'https://example.org/music')
  assert.equal(restored[1].id,'idea_legacy')
  assert.doesNotMatch(a.freeTimePlan().hint, /https/)
})

test('轮换不同题目、暂停、恢复、清理不遗留待分享内容', t => {
  const s = setup(t)
  const a = s.agency
  const i = a.addIdea('配乐')
  const j = a.addIdea('游戏地图')
  assert.match(a.freeTimePlan().hint, /配乐/)
  a.settleFreeTime(a.freeTimePlan().key!)
  assert.match(a.freeTimePlan().hint, /游戏地图/)
  a.pauseInterest(j.id,true)
  assert.equal(a.freeTimePlan().hint,'')
  a.recordProgress(i.id,note,target)
  a.pauseInterest(i.id,true)
  assert.equal(a.pickShareable(undefined,target),null)
  assert.throws(() => a.recordProgress(i.id,note), /搁置/)
  s.advance(24)
  assert.ok(a.pickShareable(undefined,target))
  a.drop(i.id)
  assert.equal(a.snapshot().pocket.length,0)
  assert.equal(a.interestCards()[0].id,j.id)
})

function event(cursor: number, patch: Partial<EventEnvelope> = {}): EventEnvelope {
  return {cursor,text:'模拟',source:'qqbot',type:'qq.sent',origin:'external',senderKey:target,contextDelivery:'deliver',
    ts:new Date(noon + cursor * 1000).toISOString(),meta:{direction:'outbound',delivery:'accepted',segmentIndex:1},...patch}
}
const offer = event(2,{type:'life.reach',source:'humanlike',origin:'internal',meta:{qqRecipient:'12345',pocketId:'p'}})

test('回执只匹配本次私聊，分条只计一次，先收到用户消息就不再算主动', () => {
  let now = noon + 10_000
  const hits: string[] = []
  const tracker = new ReachReceipts(ch=>hits.push(ch),()=>now)
  tracker.observe(event(1))
  tracker.offer(offer)
  tracker.observe(event(1))
  tracker.observe(event(3,{senderKey:'group:12345'}))
  tracker.observe(event(4,{senderKey:'private:55555'}))
  tracker.observe(event(5,{type:'qq.message',meta:{direction:'inbound'}}))
  tracker.observe(event(6))
  assert.equal(tracker.confirmed('p',target),false)
  assert.deepEqual(hits,[])
  tracker.offer(offer)
  tracker.observe(event(7))
  tracker.observe(event(8))
  assert.equal(tracker.confirmed('p',target),true)
  assert.equal(tracker.confirmed('q',target),false)
  assert.deepEqual(hits,[target])
  now += HOUR
  assert.equal(tracker.confirmed('p',target),false)
  tracker.offer(offer)
  tracker.observe(event(3600))
  assert.deepEqual(hits,[target])
})

async function mounted(t: TestContext) {
  t.mock.timers.enable({apis:['Date'],now:noon})
  const dir = scratch(t)
  const store = new JsonlEventStore({dataDir:dir, timezone, run:'r-20261212-120000-0005'})
  const w = new HumanlikeWorld({dataDir:dir,timezone,cfg:{...defaults,
    modules:{...defaults.modules,pulse:false,together:false,affinity:false},
    mind:{...defaults.mind,freeTimePerDay:8,freeTimeGapMin:30,freeTimeCue:'',digestAt:'',quietFrom:1,quietTo:8,pushGapSec:0},
    life:{...defaults.life,reachOut:true,reachFavored:true,favoredId:'12345',reachFavoredChance:1,reachChance:0}}})
  const received: EventEnvelope[] = []
  let fail = false
  const log = {child:()=>log, info(){},warn(){},debug(){}}
  const host = { store,log,pushEvent: async (e: Omit<EventEnvelope,'cursor'>) => {
    if(fail) throw Error('simulated')
    const result = store.append(e)
    received.push(result)
    return result
  }} as unknown as WorldHost
  await w.start(host)
  t.after(async()=>w.stop())
  const life = w['modules'].find(m=>m.id==='life')!.world as LifeWorld
  const mind = w['modules'].find(m=>m.id==='mind')!.world as MindWorld
  const tool = w.tools().find(t=>t.name==='humanlike_agency')!
  const agency = async (action:string, args:Record<string,unknown>={})=>String(await tool.handler({action,...args},{} as never))
  const studio = async (method:string,payload:Record<string,unknown>={})=>w.webUi().invoke!('studio',method,[payload])
  const cards = async ()=>(await studio('overview') as {agency:{interests:InterestCard[]}}).agency.interests
  return {w,agency,studio,cards,life,mind,store,received,fail: (value:boolean)=>{fail=value}}
}

test('真实挂载线路，空闲提一次，定向进展等到 QQ 受理和明确 shared 才划掉', async t => {
  const { w,agency,studio,cards,life,mind,store,received,fail } = await mounted(t)
  await studio('addInterest',{topic:'八分休止符',why:'曲子忽然不往下走了'})
  const {id} = (await cards())[0]
  t.mock.timers.setTime(noon+60_000)
  fail(true)
  await mind['tick']()
  assert.equal(received.length,0)
  fail(false)
  await mind['tick']()
  const prompt = received.find(e=>e.type==='mind.freetime')!
  w.onEventsSettled([prompt], 'discarded')
  assert.ok(w['agency'].freeTimePlan().hint)
  w.onEventsSettled([{...prompt,contextDelivery:'archive-only'}], 'delivered')
  assert.ok(w['agency'].freeTimePlan().hint)
  w.onEventsSettled([prompt], 'delivered')
  assert.equal(w['agency'].freeTimePlan().hint,'')
  assert.equal(prompt.text?.split('八分休止符').length,2)
  assert.match(prompt.text!,/action="progress"/)
  assert.equal(w['rhythm'].status().pending,false)
  assert.match(await agency('progress',{id,...note,target:'group:12345'}),/未写入/)
  assert.equal((await cards())[0].steps.length,0)
  assert.match(await agency('progress',{id,...note,target:'favored'}),/不用发送/)
  const {cursor,...inbound} = event(1,{ts:new Date(noon-2*HOUR).toISOString(),type:'qq.message',meta:{user:12345,messageText:'回头听听看',direction:'inbound'}})
  store.append(inbound)
  Object.assign(life.tick(),{activity:'听音乐',energy:0.9})
  await life.maybeReachOut()
  const reach = received.find(e=>e.type==='life.reach')!
  assert.equal(reach.meta?.qqRecipient,'12345')
  assert.equal(reach.meta?.targetQQ,'12345')
  w.onEventsSettled([reach], 'discarded')
  w.onEventsSettled([{...reach,contextDelivery:'archive-only'}], 'delivered')
  assert.ok(w['agency'].pickShareable(undefined,target))
  w.onEventsSettled([reach], 'delivered')
  assert.doesNotMatch(await agency('status'), /12345|空一拍|等下一拍|换个鼓点/)
  const doctor = w.tools().find(tool=>tool.name==='humanlike_doctor')!
  assert.doesNotMatch(String(await doctor.handler({},{} as never)), /private:12345|空一拍|等下一拍|换个鼓点/)
  assert.equal(reach.text!.split(note.content).length,2)
  assert.equal(reach.text!.split(note.reaction).length,2)
  const key = {id:reach.meta!.pocketId}
  assert.match(await agency('shared',key),/还没找到/)
  assert.equal(w['agency'].isTopicRepeated('八分休止符'),false)
  assert.equal(w['agency'].pickShareable(undefined,target),null)
  assert.equal((await cards())[0].waiting,true)
  const {cursor:c,...sent} = event(1,{ts:new Date(Date.now()).toISOString()})
  store.append({...sent,senderKey:'private:77777'})
  assert.match(await agency('shared',key),/还没找到/)
  store.append(sent)
  assert.match(await agency('shared',key),/已划掉/)
  assert.equal(w['agency'].isTopicRepeated('八分休止符'),true)
  assert.equal((await cards())[0].waiting,false)
  assert.equal(w['rhythm'].reserve({channel:target}).reason,'pending-response')
  t.mock.timers.setTime(noon+70_000)
  store.append({...inbound,ts:new Date(Date.now()).toISOString(),meta:{...inbound.meta,messageText:'好有意思！'}})
  w.onTurnEnded()
  await tick()
  assert.equal(w['rhythm'].reserve({channel:target}).allowed,true)
  assert.equal(w['agency'].topicWeight('八分休止符',target),1)
})

test('面板暂停与备份恢复包含刚记下的进展，删除不会误删别的兴趣',async t=>{
  const {studio,cards,agency} = await mounted(t)
  await studio('addInterest',{topic:'高低音'})
  const {id} = (await cards())[0]
  await agency('progress',{id,...note,target:'favored'})
  await studio('pauseInterest',{id})
  assert.ok((await cards())[0].pausedUntil)
  const backup = await studio('exportBackup')
  await studio('resumeInterest',{id})
  assert.equal((await cards())[0].pausedUntil,undefined)
  await studio('dropInterest',{id})
  assert.deepEqual(await cards(),[])
  await studio('importBackup',{backup})
  const restored=(await cards())[0]
  assert.equal(restored.steps[0].reaction,note.reaction)
  assert.equal(restored.waiting,true)
  assert.ok(restored.pausedUntil)
  await assert.rejects(studio('dropInterest',{id:'pkt_unknown'}))
})

test('不喜欢这个话题就不再推给对方，但她自己仍可以继续喜欢', t => {
  const s = setup(t)
  const a = s.agency
  const idea = a.addIdea('鼓点')
  const pocket = a.recordProgress(idea.id, note, target)
  a.markPocketShared(pocket.pocketId)
  a.touchChannel('group:12345','别再聊这个了！')
  assert.equal(a.interestCards()[0].keepPrivate,undefined)
  a.touchChannel(target,'别再聊这个了！')
  assert.equal(a.topicWeight('鼓点',target),-1)
  s.advance(24)
  const b = s.restart()
  assert.equal(b.interestCards()[0].keepPrivate,true)
  assert.match(b.freeTimePlan().hint,/换个鼓点/)
  const result = b.recordProgress(idea.id,{content:'又试着换了三拍',reaction:'听起来有点晃'},target)
  assert.equal(result.changed,true)
  assert.equal(result.pocketId,undefined)
  assert.equal(b.interestCards()[0].steps.length,2)
  assert.equal(b.desireToSpeak(undefined,target).cue,'')
})
