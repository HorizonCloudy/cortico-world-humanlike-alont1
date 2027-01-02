import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModuleManifest } from 'humanlike-playbook-schema'
import { analyzeMix, type MixAnalysisSource } from '../src/mix-analysis.ts'
import { modulesOf } from './helpers/common.ts'

function mod(id: string, fields: Partial<ModuleManifest> = {}): ModuleManifest {
  return { id, when: ['always'], unless: [], inject: ['turn_event'], prompt: `modules/${id}/prompt.md`, tools: [], ...fields }
}

function source(key: string, modules: ModuleManifest[], panelIds: string[] = []): MixAnalysisSource {
  return { key, id: key, version: '1.0.0', modules, panelIds, files: [] }
}

test('同一包的两个草稿仍逐项检查同名模块和每个面板键，同一草稿内共享读键不自撞', () => {
  const keys = ['greeting.enabled', 'greeting.style']
  const a = source('草稿甲', [mod('hello', { reads: keys }), mod('more', { reads: keys })], keys)
  const b = { ...source('草稿乙', [mod('hello', { reads: keys })], keys), id: a.id }
  const names = analyzeMix([a, b]).filter(f => f.kind === 'name')
  assert.ok(names.some(f => !f.blocking && f.evidence.includes('包 id')))
  const blocked = names.filter(f => f.blocking)
  assert.equal(blocked.length, 3)
  for (const key of ['hello', ...keys]) {
    assert.ok(blocked.some(f => f.evidence.includes(key) && f.evidence.includes('草稿甲') && f.evidence.includes('草稿乙')))
  }
  assert.ok(blocked.some(f => f.evidence.includes(keys[0]) && f.evidence.includes('草稿甲/more')))
  assert.deepEqual(analyzeMix([a]).filter(f => f.blocking), [])
})

const dictionary = (id: string) => ({
  id, implementation: 'builtin.local_dictionary', permissions: ['dictionary.read_current_session'], callers: ['model'] as const,
})

test('同名单包工具、事件声明会挡住生成，不同模块的局部状态与共用提示词只列证据', () => {
  const sender = mod('sender', {
    tools: [dictionary('query')],
    prompt: 'common.md',
    state: [{ name: 'lit', type: 'boolean', default: false, panel: true, scope: ['session'] }],
    events: { emit: [{ name: 'sender.greet', fields: [] }], on: [] },
  })
  const peer = mod('peer', { tools: [dictionary('query')], state: sender.state, prompt: 'common.md' })
  const inspect = (right: ModuleManifest) => analyzeMix([source('甲', [sender]), source('乙', [right])])
  const names = inspect(peer).filter(f => f.kind === 'name')
  assert.deepEqual(names.filter(f => f.blocking).map(f => f.modules), [['sender', 'peer']])
  assert.ok(names.some(f => f.blocking && f.evidence.includes('query')))
  for (const key of ['lit', 'common.md']) {
    assert.ok(names.some(f => !f.blocking && f.evidence.includes(key)))
  }
  const listener = mod('peer', {
    tools: [dictionary('other')],
    state: sender.state,
    events: { emit: [], on: [{ event: 'sender.greet', rules: [], actions: [{ type: 'set', state: 'lit', value: true }] }] },
  })
  assert.deepEqual(inspect(listener).filter(f => f.blocking), [])
  assert.ok(inspect(listener).some(f => f.kind === 'name' && !f.blocking && f.evidence.includes('sender.greet')))
  assert.ok(inspect({ ...sender, tools: [] }).some(f => f.blocking && f.evidence.includes('sender.greet')))
})

test('预审实现相同只提示，参数按字段比较、权限和读取键按集合比较，包代码入口不参与', () => {
  const only = (id: string) => ({
    ...dictionary(id),
    permissions: ['dictionary.read_current_session', 'session.read.book'],
    input: { type: 'object', properties: { term: { type: 'string' } } },
    output: { type: 'string' },
  })
  const left = only('find')
  const right = { ...only('lookup'), permissions: [...left.permissions].reverse(), input: {
    properties: { term: { type: 'string' } }, type: 'object',
  } }
  const a = source('甲', [mod('dict', { tools: [left], reads: ['words', 'local'], when: ['always', 'direct_request'] })])
  const b = mod('book', { tools: [right], reads: ['local', 'words'], when: ['direct_request', 'always'] })
  const compare = (peer: ModuleManifest) => analyzeMix([a, source('乙', [peer])]).filter(f => f.kind === 'implementation')
  assert.equal(compare(b).length, 1)
  assert.match(compare(b)[0].evidence, /疑似重复/)
  const changed = compare({ ...b, enabledBy: 'local', reads: ['other'], tools: [{
    ...right, input: { type: 'string' }, output: { type: 'object' }, permissions: left.permissions.slice(0, 1),
  }] })
  assert.equal(changed.length, 1)
  assert.equal(changed[0].blocking, false)
  for (const name of ['同实现不同参数', 'builtin.local_dictionary', 'find', 'lookup', 'input', 'output', 'permissions', 'reads', 'enabledBy']) {
    assert.ok(changed[0].evidence.includes(name), name)
  }
  const code = (id: string) => mod(id, { tools: [{ id, implementation: 'pack.run', permissions: [], callers: ['model'] }] })
  const mixed = analyzeMix([source('甲', [code('first')]), source('乙', [code('second')])])
  assert.equal(mixed.some(f => f.kind === 'implementation'), false)
})

test('功能对照并排附工具描述、提示词片段和触发条件，不请求模型、不替作者判重', () => {
  const formal = mod('formal', {
    tools: [{ ...dictionary('term'), input: { description: '查询词条' } }],
    when: ['direct_request'], unless: ['quoted_only'],
  })
  const brief = mod('brief', {
    tools: [{ id: 'notes', description: '查询简要笔记', permissions: [], callers: ['model'], actions: [{ type: 'expression', text: '简明' }] }],
    when: { any: ['always'] },
  })
  const a = { ...source('甲', [formal]), files: [{ path: formal.prompt, text: '列出出处。' }] }
  const b = { ...source('乙', [brief]), files: [{ path: brief.prompt, text: '简明扼要。' + '更多'.repeat(1500) }] }
  const comparisons = analyzeMix([a, b]).filter(f => f.kind === 'similarity')
  assert.deepEqual(comparisons.flatMap(f => f.modules), ['formal', 'brief'])
  assert.ok(comparisons.every(f => !f.blocking))
  const evidence = comparisons.map(f => f.evidence).join('\n')
  assert.ok(evidence.length < 500)
  for (const cue of ['查询词条', '查询简要笔记', 'direct_request', 'quoted_only', 'always', '列出出处', '简明扼要']) {
    assert.ok(evidence.includes(cue), cue)
  }
  assert.doesNotMatch(evidence, /模型判断|疑似重复/)
})

test('只列真实的写入和发出事件，读取集合不算写入，不同模块同名状态和集合各自保存', () => {
  const archive = (id: string) => mod(id, {
    state: [{ name: 'count', type: 'number', default: 0, panel: true, scope: ['pack'] }],
    rules: [{ id: 'count_items', unless: [], actions: [{ type: 'increase', state: 'count', by: 1 }] }],
    machine: {
      id: 'phase', initial: 'start', states: ['start', 'done'], scope: ['pack'],
      transitions: [{ id: 'seal', from: 'start', to: 'done', actions: [{ type: 'collection', collection: 'entries', op: 'remove' }] }],
    },
    tools: [{
      id: 'add_' + id, description: '记录新条目', permissions: [], callers: ['model'], actions: [
        { type: 'emit', event: id + '.added', payload: {} },
        { type: 'collection', collection: 'references', op: 'list' },
      ],
    }],
    events: {
      emit: [{ name: id + '.added', fields: [] }],
      on: [{ event: id + '.added', rules: [], actions: [{ type: 'set', state: 'count', value: 3 }] }],
    },
  })
  const analyze = (id: string) => analyzeMix([source('甲', [archive('one')]), source('乙', [archive(id)])])
  const independent = analyze('two')
  assert.deepEqual(independent.filter(f => f.blocking), [])
  const evidence = independent.filter(f => f.kind === 'effect').map(f => f.evidence).join(' ')
  for (const name of ['count_items', 'count', 'phase', 'seal', 'entries', 'add_one', 'one.added', 'two.added', '事件处理器']) {
    assert.ok(evidence.includes(name), name)
  }
  assert.doesNotMatch(evidence, /references/)
  assert.ok(analyze('one').some(f => f.kind === 'effect' && f.blocking && f.evidence.includes('count')))
})

test('两个来源都可能主动联系，须明确取舍。冲突组可约束同轮工具，不能替时间规则作保证', () => {
  const notify = (id: string, priority: number) => mod(id, {
    priority,
    tools: [{ ...dictionary('send_' + id), implementation: 'builtin.proactive_intent', permissions: ['proactive.contact'] }],
  })
  const left = { ...notify('clock', 1), conflictGroup: 'greet' }
  const peer = notify('wake', 2)
  const effects = (right: ModuleManifest) =>
    analyzeMix([source('甲', [left]), source('乙', [right])]).filter(f => f.kind === 'effect')
  const [risk] = effects(peer)
  assert.equal(risk.blocking, true)
  for (const cue of ['甲', 'send_clock', '乙', 'send_wake', 'proactive.contact', '冲突组']) {
    assert.ok(risk.evidence.includes(cue), cue)
  }
  const grouped = { ...peer, conflictGroup: 'greet' }
  const [ok] = effects(grouped)
  assert.equal(ok.blocking, false)
  assert.equal(ok.needsReview, true)
  assert.match(ok.evidence, /greet.*互斥/)
  assert.match(effects({ ...grouped, priority: 1 })[0].evidence, /停止挂载/)
  const [timer] = effects({
    ...grouped,
    timeRules: [{ id: 'morning', action: 'remind', schedule: { kind: 'daily', at: '08:00' }, text: '该浇花了' }],
  })
  assert.equal(timer.blocking, true)
  assert.match(timer.evidence, /morning/)
  assert.match(timer.evidence, /时间规则/)
  const prior = source('已有', [left, peer])
  assert.deepEqual(analyzeMix([prior, source('新来源', [mod('read')])]).filter(f => f.blocking), [])
})

test('功能对照每个模块只展示一次，包含长清单末尾的模块与全部主动联系风险', () => {
  const daily = (id: string, priority: number): MixAnalysisSource => {
    const path = `modules/${id}/module.yaml`
    const prompt = `modules/${id}/prompt.md`
    const files = [
      { path: 'playbook.yaml', text: JSON.stringify({ id, version: '1.0.0', schemaVersion: 2, hostApi: 6, modules: [path] }) },
      { path, text: JSON.stringify({
        id, prompt, priority, conflictGroup: 'greetings', when: ['always'], unless: [], inject: ['turn_event'],
        tools: [{ id: 'send_' + id, implementation: 'builtin.proactive_intent', permissions: ['proactive.contact'] }],
        timeRules: [{ id: 'morning_' + id, every: 'daily', at: '08:00', text: '早上好', action: 'contact' }],
      }) },
      { path: prompt, text: '晨间问候。' },
    ]
    return { ...source(id, modulesOf(files)), files }
  }
  const others = source('已有', Array.from({ length: 13 }, (_, i) => mod('read_' + i)))
  const results = analyzeMix([others, daily('workday', 2), daily('holiday', 1)])
  const comparisons = results.filter(f => f.kind === 'similarity')
  assert.deepEqual(comparisons.flatMap(f => f.modules), [...others.modules.map(m => m.id), 'workday', 'holiday'])
  assert.ok(comparisons.some(f => f.evidence.includes('已有/read_12')))
  const blockers = results.filter(f => f.blocking)
  assert.equal(blockers.length, 1)
  assert.equal(blockers[0].kind, 'effect')
  assert.match(blockers[0].evidence, /morning_workday.*morning_holiday/)
})

test('默认开关键也参与跨来源冲突检测，冲突组并列、同启停组联动有提示', () => {
  const base = { group: 'day', conflictGroup: 'talk', priority: 2 }
  const first = source('原稿', [mod('memory', base)])
  const second = source('来源', [mod('note', { ...base, enabledBy: 'memory.enabled' })], ['memory.enabled'])
  const findings = analyzeMix([first, second])
  assert.ok(findings.some(f => f.blocking && f.evidence.includes('memory.enabled')))
  assert.ok(findings.some(f => f.evidence.includes('talk') && f.evidence.includes('停止挂载')))
  assert.ok(findings.some(f => f.evidence.includes('day') && f.evidence.includes('同启停')))
  const independent = source('来源', [mod('note', { ...base, conflictGroup: 'other', group: 'other' })])
  assert.equal(analyzeMix([first, independent]).some(f => f.blocking), false)
})

test('同实现的启动策略和依赖有差异时，列出实际差异', () => {
  const a = mod('first', { startup: { mode: 'required' }, tools: [dictionary('old')] })
  const b = mod('second', { startup: { mode: 'optional', defaultEnabled: false }, requires: ['base'], tools: [dictionary('new')] })
  const compared = analyzeMix([source('原稿', [a]), source('来源', [b, mod('base')])])
    .find(f => f.kind === 'implementation')
  assert.ok(compared)
  assert.match(compared.evidence, /startup/)
  assert.match(compared.evidence, /requires/)
  assert.doesNotMatch(compared.evidence, /范围相同/)
})

test('同一来源选入的主动工具改组后可能重复登记。仅附带权限的时钟单独列出', () => {
  const contact = (id: string) => mod(id, { tools: [{
    id: 'contact_' + id, implementation: 'builtin.proactive_intent', permissions: ['proactive.contact'], callers: ['model'],
  }] })
  const target = source('已有', [mod('other')])
  const a = contact('first')
  const b = contact('second')
  const warnings = analyzeMix([target, source('来自同一份草稿', [a, b])])
  assert.ok(warnings.some(f => f.blocking && f.kind === 'effect' && /重复登记/.test(f.evidence)))
  const clock = mod('watch', { tools: [
    { id: 'now', implementation: 'builtin.clock_now', permissions: ['session.read.clock', 'proactive.contact'], callers: ['model'] },
  ] })
  const separate = analyzeMix([source('已有', [a]), source('来源', [clock])])
  assert.deepEqual(separate.filter(f => f.blocking), [])
  assert.ok(separate.some(f => f.kind === 'effect' && /now.*proactive.contact/.test(f.evidence)))
})
