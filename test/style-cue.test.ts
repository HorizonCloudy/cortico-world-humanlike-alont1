import { renderIncoming } from 'cortico/worlds/qq/normalize.ts'
import { RepeatStyle } from '../src/repeat-style.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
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

test('QQ Better 的 qq.sent 读取已受理的 meta.text，不读取显示信封或其他会话', () => {
  for (const kind of ['group', 'private'] as const) {
    const senderKey = kind + ':44'
    const conv = { kind, id: 44, address: senderKey }
    const base = { source: 'qqbot', senderKey }
    const ask = row(2, { ...base, meta: { conv, direction: 'inbound', messageText: '午饭吃什么？' } })
    const accepted = (patch: Record<string, unknown> = {}) =>
      row(1, {
        ...base,
        type: 'qq.sent',
        text: '发送到 ' + senderKey + ' 的第 1/1 条已被服务受理。' + raw,
        meta: {
          conv,
          direction: 'outbound',
          delivery: 'accepted',
          messageId: '33',
          segmentIndex: 1,
          segmentCount: 1,
          text: raw,
          ...patch,
        },
      })
    const tip = nextStyle([accepted(), ask])!
    assert.match(tip, /本轮语感.*具体想法/)
    assert.doesNotMatch(tip, /稳稳|私密|受理|第 1|44|33/)
    for (const data of [
      { delivery: 'failed' },
      { direction: 'inbound' },
      { text: '要不去吃牛肉面？' },
      { text: { content: raw } },
      { text: '' },
      { text: undefined },
      { conv: { ...conv, id: 45 } },
      { text: '真好吃。', messageText: raw },
    ]) {
      assert.equal(nextStyle([accepted(data), ask]), null)
    }
    assert.equal(nextStyle([accepted(), { ...ask, senderKey: kind + ':45' }]), null)
    assert.equal(nextStyle([accepted(), { ...ask, run: 'another' }]), null)
  }
})

test('QQ Better 秒级来信与同秒毫秒回执依游标定序，跨秒倒序仍跳过', () => {
  const base = { source: 'qqbot', senderKey: 'group:44' }
  const sent = row(1, {
    ...base,
    type: 'qq.sent',
    ts: '2026-12-13T14:10:14.956+08:00',
    meta: { conv, direction: 'outbound', delivery: 'accepted', text: raw },
  })
  const incoming = (ts: string, cursor = 2) =>
    row(cursor, { ...base, ts, meta: { conv, user: 11, direction: 'inbound', messageTs: ts } })
  assert.match(nextStyle([sent, incoming('2026-12-13T14:10:14.000+08:00')])!, /本轮语感/)
  assert.equal(nextStyle([sent, incoming('2026-12-13T14:10:13.000+08:00')]), null)
  assert.equal(nextStyle([sent, incoming('2026-12-13T14:10:14.090+08:00')]), null)
  assert.equal(nextStyle([sent, incoming('2026-12-13T14:10:14.000+08:00', 1)]), null)
})

function exchange(start: number, answer = raw, room = 44, kind = 'group', ask = '后来呢') {
  const base = { source: 'qqbot', senderKey: kind + ':' + room }
  const conv = { kind, id: room }
  return [
    row(start, {
      ...base,
      type: 'qq.sent',
      meta: { conv, direction: 'outbound', delivery: 'accepted', text: answer, messageId: String(start) },
    }),
    row(start + 1, {
      ...base,
      text: ask,
      meta: { conv, direction: 'inbound', user: kind === 'group' ? 11 : room, messageText: ask },
    }),
  ]
}

test('云朵校准按实际模型、会话和类别分开，至少三次才提醒，不抄原文，缓和后衰减', () => {
  const state = new RepeatStyle()
  let n = 1
  const play = (answer = raw, model = '未知模型一', room = 44, kind = 'group', ask = '好耶') =>
    nextStyle(exchange((n += 2), answer, room, kind, ask), state, model)
  // 首次只确认当前聊天和模型，未核实归属的回执不能算。
  assert.equal(play(), null)
  assert.equal(play(), null)
  assert.equal(play(), null)
  assert.match(play()!, /具体想法/)
  assert.equal(play(), null)
  for (const answer of ['行吧', '好吧', '再等会儿吧', '走啊！', '嘿！']) assert.equal(play(answer), null)
  assert.equal(play(), null)
  assert.equal(play(), null)
  assert.equal(play(raw, '未知模型二'), null)
  assert.equal(play(raw, '未知模型二'), null)
  assert.equal(play(raw, '未知模型二', 45), null)
  assert.equal(play(raw, '未知模型二', 45), null)
  assert.equal(play(raw, '未知模型二', 45, 'private'), null)
  assert.equal(play(raw, '未知模型二', 45, 'private'), null)
  assert.equal(play(raw, '未知模型二', 45, 'private'), null)
  assert.match(play(raw, '未知模型二', 45, 'private')!, /具体想法/)
  for (let i = 0; i < 5; i++) assert.equal(play(raw, ''), null)
  state.clear()
  assert.equal(play(), null)
  assert.equal(play('这句我认，私密台词'), null)
  assert.equal(play(raw), null)
  assert.equal(play('这句我认，私密台词'), null)
  const tip = play('这句我认，私密台词')
  assert.match(tip!, /最在意/)
  assert.doesNotMatch(tip!, /私密|台词|未知模型|44|认/)
})

test('校准跳过工作请求与其后续回复、混合消息、缺回执及超时样本', () => {
  const state = new RepeatStyle()
  const check = (n: number, ask = '好呀') => nextStyle(exchange(n, raw, 44, 'group', ask), state, '模型')
  assert.equal(check(1), null)
  for (let i = 3; i < 14; i += 2) assert.equal(check(i, '麻烦帮我看看 npm run typecheck 这个报错'), null)
  assert.equal(check(15), null)
  assert.equal(check(17), null)
  assert.equal(check(19), null)
  assert.equal(nextStyle([...exchange(21), exchange(23, raw, 45)[1]], state, '模型'), null)
  assert.equal(check(25), null)
  assert.equal(check(2000), null)
  assert.equal(check(2002), null)
  assert.equal(nextStyle([exchange(2004)[1]], state, '模型'), null)
  assert.match(check(2006)!, /具体想法/)
})

test('普通用户可以在养成台启用校准，关闭即停，期间不加模型请求、不写原话和前缀', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-repeat-'))
  const cfg = structuredClone(HUMANLIKE_DEFAULTS)
  cfg.preset = 'custom'
  for (const k of Object.keys(cfg.modules) as (keyof typeof cfg.modules)[]) cfg.modules[k] = false
  const w = new HumanlikeWorld({ dataDir: dir, cfg, timezone: 'Asia/Shanghai' })
  t.after(async () => {
    await w.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  let model = 'alpha'
  const jobs: DeferredEventSpec[] = []
  const rows: EventEnvelope[] = []
  const host = {
    modelFacts: { model: () => model },
    store: {
      latestCursor: () => rows.length,
      range: (q: EventRangeQuery) =>
        rows.filter((e) => e.cursor >= (q.fromCursor ?? 1) && e.cursor <= (q.toCursor ?? Infinity)),
    },
    pushDeferred: (job: DeferredEventSpec, options: unknown) => {
      assert.deepEqual(options, { trigger: 'piggyback' })
      assert.equal(job.type, 'humanlike.style')
      jobs.push(job)
    },
    drainPendingEvents: async () => [],
    pushEvent: assert.fail,
    log: { warn: assert.fail },
  } as unknown as WorldHost
  const phase = (state: RunPhase['state']) =>
    w.onRunPhase({ state, enteredAt: new Date().toISOString(), running: [] })
  const turn = async () => {
    rows.push(...exchange(rows.length + 1))
    phase('delivering')
    const result = await jobs.shift()!.render()
    phase('model')
    phase('idle')
    assert.equal(jobs.length, 1)
    return result
  }
  await w.start(host)
  const studio = w.webUi().invoke!
  await studio('studio', 'saveCustomPrompt', [{ repeatStyle: true }])
  const base = (await w.envPromptVars())['humanlike.rpBoost']
  assert.equal(await turn(), null)
  assert.equal(await turn(), null)
  assert.equal(await turn(), null)
  model = 'beta'
  assert.equal(await turn(), null)
  assert.equal(await turn(), null)
  assert.equal(await turn(), null)
  assert.match(String(await turn()), /具体想法/)
  assert.equal((await w.envPromptVars())['humanlike.rpBoost'], base)
  await studio('studio', 'saveCustomPrompt', [{ repeatStyle: false }])
  assert.equal(await jobs.shift()!.render(), null)
  assert.equal(jobs.length, 0)
  const custom = readFileSync(join(dir, 'humanlike', 'custom.json'), 'utf8')
  assert.doesNotMatch(custom, /接住|私密|alpha|beta|44|同名/)
})

test('单次语感提醒放过角色动作、英文、列举、引用和代码，仍能提醒明确套话', () => {
  const natural = [
    '我愣了。你说这猫会开门？',
    '幸好大爷稳稳接住了球。',
    '你扔的包我稳稳地接住了。',
    '我把 actually 删了。',
    '第一，起床。第二，继续睡。',
    '这波我认，盐放多了。',
    '她说“我理解你的感受”，我都听笑了。',
    '这句删掉：「我会稳稳地接住你的情绪。」',
    '改掉这句：\n> 我理解你的感受。',
    '她说『我理解你的感受』。',
    '删掉‘希望对你有帮助’这一句吧。',
    '```ts\nconst message = "我理解你的感受"\n希望对你有帮助\n```',
    '`我理解你的感受`',
    '引用：“我理解你的感受' + '啊'.repeat(130) + '”',
  ]
  const stock = [
    '我会稳稳地接住你的情绪。', '我理解你的感受。',
    '还有什么我可以帮您的吗？', '这笔我记下了。', '我回你一句短的：好。',
    '我毕竟只是一段代码。', '「我不想上课」这句话，' + raw,
    '```text\n别动这里\n```\n我理解你的感受。',
  ]
  for (const body of natural) {
    assert.equal(nextStyle(exchange(1, body)), null, body)
    const state = new RepeatStyle()
    if (body.includes('引用') || body.includes('`') || body.includes('接住了球')) {
      for (let n = 1; n < 12; n += 2) assert.equal(nextStyle(exchange(n, body), state, 'test'), null)
    }
  }
  for (const body of stock) {
    const tip = nextStyle(exchange(1, body))
    assert.match(tip!, /^〔本轮语感〕/, body)
    assert.doesNotMatch(tip!, /私密台词|我不想上课/)
  }
})

test('即时提醒和校准都跳过任务，群聊混合批次也不打断做事', () => {
  for (const task of [
    '把引号里的句子照抄一次', '翻译一下', '分三步说', '写个脚本',
    '给我两个 git 命令', '只要命令。', '只给 JSON', '请把这句话翻译成英文',
    '帮我润色这段话', '麻烦帮我看看 npm run typecheck', '分步骤说明', '怎么修这个报错？',
    '这段怎么办\n```ts\nf()\n```', '/help',
  ]) {
    const batch = exchange(1, raw, 44, 'private', task)
    assert.equal(nextStyle(batch), null, task)
    assert.equal(nextStyle([...exchange(1), exchange(3, raw, 44, 'group', task)[1]]), null, task)
    assert.equal(nextStyle([reply(1), row(2, { text: task })]), null, task)
    const state = new RepeatStyle()
    for (let i = 1; i < 11; i += 2) {
      assert.equal(nextStyle(exchange(i, raw, 44, 'private', task), state, 'deepseek-flash'), null)
    }
  }
  const [sent, inbound] = exchange(1, raw, 44, 'private', '好呀')
  assert.match(nextStyle([sent, { ...inbound, text: '上一轮引用的日志内有代码' }])!, /本轮语感/)
})

test('校准开关保留同类重复的统计，不会因为单次轻提醒收窄而丢掉', () => {
  const state = new RepeatStyle()
  const weak = '这条我认。'
  const rounds = [1, 3, 5, 7].map(i => exchange(i, weak))
  for (const batch of rounds) assert.equal(nextStyle(batch), null)
  assert.deepEqual(rounds.map(events => !!nextStyle(events, state, 'deepseek-flash')), [false, false, false, true])
})

test('原生 QQ 的消息号和昵称不算命令，保留真正的命令、转写和会话边界', () => {
  for (const [kind, label] of [['private', '私聊'], ['group', '群「代码小组」']] as const) {
    const conv = { kind, id: kind === 'private' ? 11 : 44 }
    const sent = reply(1, {
      text: '#333 [' + label + ' 11:00] 你: ' + raw,
      meta: { conv, message_id: 333, user_id: 25 },
    })
    const ask = (body: string, id: number = -222, voice = false) => {
      const sender = '小李(写代码)'
      const { text } = renderIncoming({
        post_type: 'message', user_id: 11, message_id: id, time: 1700000002,
        sender: { nickname: sender },
        message: [{ type: 'text', data: { text: (voice ? '[QQ语音转写] ' : '') + body } }],
      }, { selfId: 25, selfName: '阿梨', timezone: 'Asia/Shanghai', convLabel: label, knowsMessage: () => false })
      return row(2, { text, type: voice ? 'qq.transcript' : 'qq.message',
        meta: { conv, message_id: id, user_id: 11, sender_name: sender } })
    }
    assert.match(nextStyle([sent, ask('后来呢')])!, /本轮语感/)
    assert.match(nextStyle([sent, ask('后来呢', 221, true)])!, /本轮语感/)
    for (const task of ['#help', '/help', '翻译一下', '帮我写个脚本']) {
      assert.equal(nextStyle([sent, ask(task)]), null)
      assert.equal(nextStyle([sent, ask(task, 222, true)]), null)
    }
    const mismatch = ask('后来呢')
    assert.equal(nextStyle([sent, { ...mismatch, meta: { ...mismatch.meta, message_id: 7 } }]), null)
    assert.equal(nextStyle([sent, { ...mismatch, meta: { ...mismatch.meta, user_id: 77 } }]), null)
  }
})
