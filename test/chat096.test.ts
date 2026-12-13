import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { EventEnvelope, RunPhase, WorldHost } from 'cortico/core/types.ts'
import { ChatObserver, chatSpeaker } from '../src/chat-events.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { adaptEvent, ingestMessages, freshLearnState } from '../src/modules/voice/learn.ts'
import { HumanlikeWorld } from '../src/world.ts'
import { VoiceWorld } from '../src/modules/voice/world.ts'
import { RhythmScheduler } from '../src/rhythm.ts'

const timezone = 'Asia/Shanghai'
const opts = { timezone, now: Date.parse('2026-12-11T18:30:00+08:00'), sources: [], speakerCap: 50, bufferCap: 15 }
function msg(cursor: number, user: number, text: string, channel = 'group:11111'): EventEnvelope {
  const [kind, id] = channel.split(':')
  return {
    cursor, origin: 'external', type: 'qq.message', source: 'qqbot', senderKey: channel,
    text: '【渠道标记及发送操作提示】请回复本消息。' + text,
    ts: new Date(opts.now + cursor * 1000).toISOString(), contextDelivery: 'deliver',
    meta: { user, messageText: text, conv: { kind, id }, atMe: false, direction: 'inbound' },
  }
}
function fixture(t: TestContext, rpBoost = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-096-'))
  const world = new HumanlikeWorld({
    dataDir, timezone, cfg: { ...HUMANLIKE_DEFAULTS, rpBoost,
      mind: { ...HUMANLIKE_DEFAULTS.mind, quietFrom: 0, quietTo: 0 },
      modules: { ...HUMANLIKE_DEFAULTS.modules, mind: false, life: false, pulse: false, together: false } },
  })
  const studio = (method: string, args: unknown[] = []) => world.webUi().invoke!('studio', method, args)
  t.after(async () => { await world.stop(); rmSync(dataDir, { recursive: true, force: true }) })
  return { world, studio, dataDir }
}
const phase = { state: 'model', running: [], round: 1, enteredAt: new Date().toISOString() } satisfies RunPhase

test('QQ Better 只学发言正文，移除纯图片和嵌套的媒体说明，不拿会话键充当发言人', () => {
  const a = adaptEvent(msg(1, 12345, '[图片：[动图]] 这也行啊 [表情123：笑]'), opts)!
  const b = adaptEvent(msg(2, 22345, '这也行啊'), opts)!
  assert.equal(a.text, '这也行啊')
  assert.equal(a.groupId, '11111')
  assert.notEqual(a.speakerHash, b.speakerHash)
  assert.equal(chatSpeaker({ user: 12345 }), '12345')
  assert.equal(chatSpeaker({ user: { id: 34567 } }), '34567')
  for (const s of ['', '[图片：[动画表情]]', '[图片][视频]', '[at:12345] [语音]']) {
    assert.equal(adaptEvent(msg(3, 12345, s), opts), null)
  }
  const state = freshLearnState()
  ingestMessages(state, [a, b, { ...a, cursor: 3, text: '另一个话头' }], { ...opts, speakerCap: 1 })
  assert.equal(state.scenes.group.days['2026-12-11'].count, 2)
  assert.equal(state.scenes.group.days['2026-12-11'].rapid, 0)
  assert.equal(state.scenes.group.days['2026-12-11'].short, 2)
})

test('同人同句在同一群去重，换群或转去私聊独立计数，不误判为连发', () => {
  const state = freshLearnState()
  const msgs = ['group:11111', 'group:11111', 'group:22222', 'private:12345'].map((channel, i) =>
    adaptEvent(msg(i + 1, 12345, '开饭啦', channel), opts)!)
  ingestMessages(state, msgs, opts)
  assert.equal(state.scenes.group.days['2026-12-11'].count, 2)
  assert.equal(state.scenes.group.days['2026-12-11'].rapid, 0)
  assert.equal(state.scenes.default.days['2026-12-11'].count, 1)
  assert.equal(state.scenes.default.days['2026-12-11'].rapid, 0)
})

test('出站、转述材料和仅归档事件不算用户回合', () => {
  const row = msg(1, 12345, '你在哪')
  for (const patch of [{meta:{direction:'outbound'}}, {meta:{self:true}}, {meta:{sourceEvent:5}},
    {contextDelivery:'archive-only'}, {ephemeral:true}, {origin:'internal'}, {type:'qq.sent'}]) {
    assert.equal(adaptEvent({...row, ...patch}, opts), null)
  }
})

test('自定义模式不再夹带一句收尾，内置开关、实际渲染和面板一致', async t => {
  const { world, studio } = fixture(t, true)
  for (const [mode, customPrompt, active] of [['off','只聊眼前',false], ['replace','只聊眼前',false],
    ['replace','',true], ['append','只聊眼前',true]] as const) {
    await studio('saveCustomPrompt', [{ rpBoostMode: mode, customPrompt }])
    const vars = await world.envPromptVars()
    const overview = await studio('overview') as { rpBoostBuiltin: boolean }
    assert.equal(overview.rpBoostBuiltin, active)
    assert.equal(vars['humanlike.rpBoost'].includes('## 聊天语感参考'), active)
    if (customPrompt) assert.ok(vars['humanlike.rpBoost'].includes(customPrompt))
    assert.doesNotMatch(vars['humanlike.sections'] + vars['humanlike.rpBoost'], /只捡最顺口|用微信聊天的一句|只捡最戳你/)
  }
  const { world: w, studio: update } = fixture(t)
  await update('saveCustomPrompt', [{ rpBoostMode: 'off', customPrompt: '我有自己的话想说' }])
  const preview = await update('previewPrompt') as { text: string }
  assert.match(preview.text, /我有自己的话想说/)
  assert.match(preview.text, /自己的建议、猜测/)
  assert.doesNotMatch(preview.text, /只捡最顺口|聊天语感参考/)
  assert.ok((await w.envPromptVars())['humanlike.rpBoost'].includes('我有自己的话想说'))
})

test('宿主实际事件库 + 阶段通知驱动群聊观察，跨群、已受理分条、自称已发送各自有边界', async t => {
  const { world, studio, dataDir } = fixture(t)
  const store = new JsonlEventStore({ dataDir, run: 'r-20261212-000000-0001', timezone })
  const append = (event: EventEnvelope) => {
    const { cursor, ...body } = event
    return store.append({ ...body, ts: new Date(Date.now() - 500).toISOString() })
  }
  append(msg(0, 55555, '挂载前的话'))
  await studio('upsertCustomModule',[{title:'私聊习惯',scope:'private',enabled:true,content:'自然接话'}])
  await studio('upsertCustomModule',[{title:'群聊习惯',scope:'group',enabled:true,content:'看群气氛'}])
  await world.start({store} as unknown as WorldHost)
  const tool=world.tools().find(t=>t.name==='humanlike_agency')!
  const room = async (target: string) => String(await tool.handler({action:'room',target}, {} as never))
  const check = async () => {world.onRunPhase(phase); world.onRunPhase(phase); await tick()}
  const mode = async () => (await studio('overview') as { sceneMode:string }).sceneMode
  await check()
  assert.equal(await mode(), 'private')
  for (let i=0; i<4; i++) append(msg(i, 70000+i%2, '某句话'))
  await check()
  await check()
  assert.doesNotMatch(await room('group:11111'), /两个人/)
  for (let i=0; i<2; i++) append(msg(i, 70000+i, '某句话'))
  append({...msg(1, 70002, '别混进来'), contextDelivery: 'archive-only'})
  append({...msg(1, 70003, '别混进来'), meta: { direction: 'outbound' }})
  await check()
  assert.equal(await mode(), 'group')
  assert.match(await room('group:11111'), /两个人/)
  assert.doesNotMatch(await room('group:22222'), /两个人/)
  const prefix = (await world.envPromptVars())['humanlike.sections']
  assert.match(prefix, /仅私聊生效/)
  assert.match(prefix, /仅群聊生效/)
  assert.doesNotMatch(prefix, /某句话|两个人在单独聊|别混进来/)
  const accepted = (segmentIndex: number, delivery='accepted') => append({
    ...msg(0, 99999,'', 'group:22222'), type:'qq.sent', meta: { direction:'outbound', segmentIndex, delivery },
  })
  accepted(1,'failed'); accepted(1); accepted(2)
  await check()
  assert.doesNotMatch(await room('group:22222'), /没人接话/)
  accepted(1)
  await check()
  assert.match(await room('group:22222'), /没人接话/)
  append(msg(7, 70001, '哈哈哈', 'group:22222'))
  append(msg(8, 12345, '刚报错了哈哈', 'private:12345'))
  await check()
  assert.equal(await mode(), 'private')
  assert.match(await room('group:11111'), /两个人/)
  assert.doesNotMatch(await room('group:22222'), /没人接话/)
  append(msg(9, 12345, '帮我看一下这个 PR #42 的 diff', 'private:12345'))
  await check()
  assert.equal(await mode(), 'work')
  await world.stop()
  const state = readFileSync(join(dataDir,'humanlike','agency.json'), 'utf8')
  assert.doesNotMatch(state,/某句话|刚报错|帮我看一下|挂载前的话/)
  assert.equal(JSON.parse(state).closure['group:11111'].turns,6)
})

test('增量观察分段处理，异常下一轮重试，停止后不会继续读写', async () => {
  const seen:number[]=[]
  let end=0, failures=0, reads=0
  const host={store:{latestCursor:()=>end,range:({fromCursor:a,toCursor:b}:{fromCursor:number;toCursor:number})=>{
    if(++reads===1) throw Error('temporary')
    assert.ok(b-a < 128)
    return Array.from({length:b-a+1},(_,i)=>msg(a+i,12345,'好')).reverse()
  }},log:{warn:()=>{failures++}}} as unknown as WorldHost
  const watcher=new ChatObserver(host, e=>seen.push(e.cursor))
  end=260
  watcher.schedule(); await tick()
  assert.equal(failures,1)
  watcher.schedule(); await tick(); await tick(); await tick()
  assert.deepEqual(seen,Array.from({length:260},(_,i)=>i+1))
  end++
  watcher.schedule(); watcher.stop(); await tick()
  assert.equal(seen.length,260)
})

test('口风数字跨重启保留，候选原话清空，关闭期间的消息不补采', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'humanlike-voice096-'))
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}))
  const store = new JsonlEventStore({ dataDir, run:'r-20261212-000000-0002', timezone })
  const push = (n:number) => {
    const {cursor,...body} = msg(n, 10000+n, '晒晒太阳'+n, 'private:'+(10000+n))
    store.append(body)
  }
  const open = async () => {
    const voice = new VoiceWorld({dataDir, timezone, now:()=>opts.now+60_000, cfg:{
      promptScenes:'default', learn:{...HUMANLIKE_DEFAULTS.voice.learn,enabled:true,minMessages:5},
    }})
    await voice.start({store} as unknown as WorldHost)
    return voice
  }
  push(1)
  const voice=await open()
  for(let i=2;i<=6;i++) push(i)
  await voice.flushLearnSync()
  const before=voice.envPromptVars()['voice.summary']
  assert.match(before, /加权 5 条/)
  assert.doesNotMatch(before, /晒晒太阳|渠道标记/)
  assert.equal(voice.studioSnapshot().candidates.length,5)
  await voice.stop()
  push(7)
  const next=await open()
  assert.equal(next.envPromptVars()['voice.summary'],before)
  assert.equal(next.studioSnapshot().candidates.length,0)
  push(8)
  await next.flushLearnSync()
  assert.match(next.envPromptVars()['voice.summary'], /加权 6 条/)
  assert.equal(next.studioSnapshot().candidates[0]?.id,'c6')
  assert.equal(next.studioSnapshot().candidates[0]?.text,'晒晒太阳8')
  await next.stop()
})

test('旧信封句长不混入新口径，保留人工样本和已审核例句', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'humanlike-legacy096-'))
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}))
  const learn = freshLearnState()
  delete learn.basis
  const input = Array.from({length:5},(_,i)=>adaptEvent(msg(i,12345,'旧的信封内容'+i,'private:12345'),opts)!)
  ingestMessages(learn,input,opts)
  learn.scenes.default.examples.push({text:'审核通过的口风',origins:[]})
  writeFileSync(join(dataDir,'voice.json'),JSON.stringify({version:2,scenes:{default:{samples:['人工口风']}},learn}))
  const voice=new VoiceWorld({ dataDir,timezone,now:()=>opts.now, cfg:{
    promptScenes:'default',learn:{...HUMANLIKE_DEFAULTS.voice.learn,enabled:true,minMessages:5}
  }})
  const store=new JsonlEventStore({dataDir,run:'r-20261212-000000-0003',timezone})
  await voice.start({store} as unknown as WorldHost)
  const {cursor,...body} = msg(6,12345,'新正文','private:12345')
  store.append(body)
  await voice.flushLearnSync()
  const data=JSON.parse(readFileSync(join(dataDir,'voice.json'),'utf8'))
  assert.deepEqual(data.scenes.default.samples,['人工口风'])
  assert.equal(data.learn.scenes.default.examples[0].text,'审核通过的口风')
  assert.equal(data.learn.scenes.default.days['2026-12-11'].count,1)
  assert.equal(data.learn.scenes.default.days['2026-12-11'].lenSum,3)
  await voice.stop()
})

test('模型空转和自己的发送均不抵消等待回复，真人私聊才复位', async t => {
  const { world, dataDir } = fixture(t)
  const store=new JsonlEventStore({dataDir,run:'r-20261212-000000-0004',timezone})
  await world.start({store} as unknown as WorldHost)
  const {rhythm}=world as unknown as {rhythm:RhythmScheduler}
  const r=rhythm.reserve({urgent:true})
  assert.equal(r.allowed,true)
  r.commit()
  world.onTurnEnded()
  await tick()
  assert.equal(rhythm.status().pending,true)
  const {cursor,...body}=msg(1,12345,'好的','private:12345')
  store.append({...body,type:'qq.sent',meta:{direction:'outbound',delivery:'accepted'}})
  world.onTurnEnded()
  await tick()
  assert.equal(rhythm.status().pending,true)
  store.append({...body,ts:new Date().toISOString()})
  world.onRunPhase(phase)
  await tick()
  assert.equal(rhythm.status().pending,false)
})

test('交情统计同时读取原始账号和 QQ 私聊键，不重复加分也不算同号群', async t => {
  const { world, dataDir } = fixture(t)
  const store = new JsonlEventStore({ dataDir, run: 'r-20261212-000000-0002', timezone })
  await world.start({store} as unknown as WorldHost)
  const append = (channel: string) => {
    // 这里测试群号同号而发言人不同。本人恰巧在同号群发言时，另有按本人计数的用例。
    const { cursor, ...body } = msg(0, channel.startsWith('group:') ? 22222 : 12345, '聊天', channel)
    if (channel === '12345') body.meta = { user_id: 12345 }
    store.append({ ...body, ts: new Date().toISOString() })
  }
  const tool = world.tools().find(t => t.name === 'humanlike_affinity')!
  const query = async () => String(await tool.handler({ action: 'get', account: '12345' }, {} as never))
  append('private:12345')
  append('12345')
  append('group:12345')
  assert.match(await query(), /聊过 2 句/)
  assert.match(await query(), /刚查过|聊过 2 句/)
  append('private:12345')
  assert.match(await query(), /聊过 3 句/)
})

test('观察器挂载时临时失败可恢复，以首次可读位置为基线', async () => {
  let end = 41, first = true
  const seen: number[] = []
  const host = { store: {
    latestCursor: () => { if (first) { first = false; throw Error('busy') }; return end },
    range: () => [msg(41, 12345, '旧的'), msg(42, 12345, '新的')],
  } } as unknown as WorldHost
  const watcher = new ChatObserver(host, e => seen.push(e.cursor))
  watcher.schedule()
  await tick()
  end++
  watcher.schedule()
  await tick()
  assert.deepEqual(seen, [42])
  watcher.stop()
})

test('同批次群消息不会抢走明确指定的私聊反馈，缺少目标时不记账', async t => {
  const { world, dataDir } = fixture(t)
  const store = new JsonlEventStore({ dataDir, run: 'r-20261212-000000-0006', timezone })
  await world.start({store} as unknown as WorldHost)
  for (const e of [msg(1,12345,'先别吵','private:12345'),msg(2,54321,'哈哈哈')]) {
    const { cursor, ...body } = e
    store.append(body)
  }
  world.onRunPhase(phase)
  await tick()
  const tool = world.tools().find(t => t.name === 'humanlike_feedback')!
  const { rhythm } = world as unknown as {rhythm: RhythmScheduler}
  const feedback = async (args: object) => String(await tool.handler({...args}, {} as never))
  assert.match(await feedback({ accepted: false }), /未记反馈/)
  assert.match(await feedback({ accepted: false, target: 'private:12345' }), /×2/)
  assert.equal(rhythm.feedbackBackoff('12345'), 2)
  assert.equal(rhythm.feedbackBackoff('group:11111'), 1)
  assert.equal(rhythm.feedbackBackoff(), 1)
  await feedback({ accepted: true, target: 'private:12345' })
  assert.equal(rhythm.feedbackBackoff('12345'), 1)
})

test('晚读到的旧消息不会清除较新的全局或私聊预约', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-096-rhythm-'))
  const now = opts.now
  const rhythm = new RhythmScheduler({ dataDir, timezone, now: () => now,
    config: { quietFrom: 0, quietTo: 0, dailyPushes: 10, pushGapSec: 0 } })
  t.after(() => { rhythm.flushPending(); rmSync(dataDir, { recursive: true, force: true }) })
  for (const channel of [undefined, '12345']) {
    const r = rhythm.reserve({ now, urgent: true, channel })
    assert.ok(r.allowed, r.reason)
    r.commit()
  }
  rhythm.registerUserTurn(now - 10, 'private:12345')
  assert.equal(rhythm.status().pending, true)
  assert.equal(rhythm.reserve({ now: now + 100, channel: '12345' }).reason, 'pending-response')
  rhythm.registerUserTurn(now + 200, 'private:12345')
  assert.equal(rhythm.status().pending, false)
  const next = rhythm.reserve({ now: now + 300, channel: '12345' })
  assert.equal(next.allowed, true)
  next.cancel()
})
