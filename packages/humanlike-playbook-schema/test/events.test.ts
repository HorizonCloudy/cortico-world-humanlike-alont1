/**
 * 模块事件（#57）的共享层：声明校验、封闭负载、来源标记与纯解释器。
 *
 * 表驱动覆盖：
 * - 非法声明（事件名 / 命名空间 / 保留名 / 重复 / 字段类型 / 上限）；
 * - 非法负载（未知字段、缺必填、嵌套对象、函数、BigInt、循环引用、越界、超字节）；
 * - 来源标记（state 带来源范围、template 只 intersectScopes、冲突拒绝）；
 * - 链（投递、回执、循环、深度 / 数量 / 链长 / 处理器上限、跨包 / 跨会话 / 跨人、
 *   处理器异常、中止、确定性、信封盖章）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EVENT_ARRAY_MAX_ITEMS,
  EVENT_HARD_LIMITS,
  EVENT_REASONS,
  codePointLength,
  effectiveEventLimits,
  emitContextOf,
  eventNameProblem,
  eventPayloadBytes,
  readEventEmit,
  readEventHandler,
  readEventLimits,
  resolveEmitPayload,
  runEventChain,
  scopeHash,
  validateEventPayload,
  type EventChainInput,
  type EventChainScopeFacts,
  type EventEmitDeclaration,
  type EventEmission,
  type EventFieldDeclaration,
  type EventHandlerDeclaration,
  type EventModule,
  type EventPayload,
} from '../src/events.ts'
import type { ScopeDescriptor } from '../src/scope.ts'

/* ── 夹具 ───────────────────────────────────────────────────────── */

const MODULE = 'm1'

const emitOf = (raw: Record<string, unknown>, moduleId = MODULE, names = new Set<string>()): EventEmitDeclaration => {
  const result = readEventEmit(raw, moduleId, names, 'events.emit[0]')
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  assert.ok(result.declaration !== undefined)
  return result.declaration
}

/** 原始字段规格：字段名是映射的键，规格本身不带 name。 */
const fieldOf = (_name: string, type: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type,
  ...over,
})

/** 一个字段声明：经完整读取路径得到，避免手写归一化形状。 */
const field = (name: string, type: string, over: Record<string, unknown> = {}): EventFieldDeclaration => {
  const declaration = emitOf({ name: `${MODULE}.probe`, fields: { [name]: fieldOf(name, type, over) } })
  return declaration.fields[0]!
}

const scopeOf = (over: Partial<ScopeDescriptor> = {}): ScopeDescriptor => ({
  pack: 'p1',
  location: { kind: 'private', id: 'u1' },
  session: 's1',
  subject: 'u1',
  ...over,
})

const factsOf = (request: ScopeDescriptor = scopeOf()): EventChainScopeFacts => ({
  request,
  speakers: new Set(['u1']),
  work: false,
  scene: 'default',
})

const eventOf = (
  name: string,
  fields: readonly EventFieldDeclaration[] = [],
): EventEmitDeclaration => ({ name, fields })

const handlerOf = (
  event: string,
  over: Partial<EventHandlerDeclaration> = {},
): EventHandlerDeclaration => ({ event, rules: [], actions: [], ...over })

const moduleOf = (over: Partial<EventModule> & { id: string }): EventModule => ({
  emits: [],
  handlers: [],
  ...over,
})

const payloadOf = (values: Record<string, boolean | string | number>): EventPayload =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }] as const))

const emissionOf = (
  event: string,
  values: Record<string, boolean | string | number> = {},
): EventEmission => ({ event, payload: payloadOf(values) })

const runChain = (
  over: Partial<EventChainInput> &
    Pick<EventChainInput, 'modules' | 'seed' | 'seedModuleId' | 'execute'>,
) =>
  runEventChain({
    chainId: 'chain-1',
    now: 0,
    scopeOf: () => factsOf(),
    ...over,
  })

/* ── 事件名 ─────────────────────────────────────────────────────── */

test('事件名：合法名通过；大小写、空段、超长与宿主保留名都拒绝', () => {
  assert.equal(eventNameProblem('m1.notice'), undefined)
  assert.notEqual(eventNameProblem('M1.notice'), undefined)
  assert.notEqual(eventNameProblem('m1.'), undefined)
  assert.notEqual(eventNameProblem('m1..notice'), undefined)
  assert.notEqual(eventNameProblem(`m1.${'a'.repeat(70)}`), undefined)
  assert.notEqual(eventNameProblem('message'), undefined)
  assert.notEqual(eventNameProblem('qq.message'), undefined)
  assert.notEqual(eventNameProblem('humanlike.proactive'), undefined)
})

/* ── emit 声明 ─────────────────────────────────────────────────── */

test('emit：完整字段集通过并归一化', () => {
  const declaration = emitOf({
    name: 'm1.notice',
    fields: {
      mood: fieldOf('mood', 'enum', { values: ['calm', 'tired'], required: true }),
      note: fieldOf('note', 'string', { maxLength: 40 }),
      level: fieldOf('level', 'number', { min: 0, max: 10 }),
      flag: fieldOf('flag', 'boolean'),
      tags: fieldOf('tags', 'array', { items: { type: 'string', maxLength: 8 }, maxItems: 4 }),
    },
  })
  assert.equal(declaration.name, 'm1.notice')
  assert.deepEqual(
    declaration.fields.map((item) => item.name).sort(),
    ['flag', 'level', 'mood', 'note', 'tags'],
  )
  const mood = declaration.fields.find((item) => item.name === 'mood')!
  assert.equal(mood.required, true)
  assert.deepEqual(mood.values, ['calm', 'tired'])
})

test('emit：每类非法声明都被拒绝', () => {
  const cases: Array<{ label: string; raw: Record<string, unknown>; moduleId?: string }> = [
    { label: '不是对象', raw: 'm1.notice' as unknown as Record<string, unknown> },
    { label: '未知键', raw: { name: 'm1.notice', extra: 1 } },
    { label: '缺名字', raw: { fields: {} } },
    { label: '名字不合法', raw: { name: 'M1.Notice' } },
    { label: '没有模块命名空间', raw: { name: 'm2.notice' } },
    { label: '宿主保留名', raw: { name: 'message.notice' }, moduleId: 'message' },
    { label: 'fields 不是对象', raw: { name: 'm1.notice', fields: [] } },
    { label: '字段名不合法', raw: { name: 'm1.notice', fields: { Mood: { type: 'string' } } } },
    { label: '字段名是授权凭据', raw: { name: 'm1.notice', fields: { token: { type: 'string' } } } },
    { label: '字段名带级别后缀', raw: { name: 'm1.notice', fields: { auth_level: { type: 'string' } } } },
    { label: '字段类型未知', raw: { name: 'm1.notice', fields: { mood: { type: 'object' } } } },
    { label: '字段未知属性', raw: { name: 'm1.notice', fields: { mood: { type: 'string', x: 1 } } } },
    { label: 'string 上限超硬常量', raw: { name: 'm1.notice', fields: { note: { type: 'string', maxLength: EVENT_HARD_LIMITS.maxStringLength + 1 } } } },
    { label: 'number 范围倒置', raw: { name: 'm1.notice', fields: { level: { type: 'number', min: 5, max: 1 } } } },
    { label: 'enum 空取值', raw: { name: 'm1.notice', fields: { mood: { type: 'enum', values: [] } } } },
    { label: 'enum 重复取值', raw: { name: 'm1.notice', fields: { mood: { type: 'enum', values: ['a', 'a'] } } } },
    { label: '数组没有 items', raw: { name: 'm1.notice', fields: { tags: { type: 'array', maxItems: 2 } } } },
    { label: '数组没有 maxItems', raw: { name: 'm1.notice', fields: { tags: { type: 'array', items: { type: 'string' } } } } },
    { label: '数组 maxItems 超硬常量', raw: { name: 'm1.notice', fields: { tags: { type: 'array', items: { type: 'string' }, maxItems: EVENT_ARRAY_MAX_ITEMS + 1 } } } },
    { label: 'boolean 带 maxLength', raw: { name: 'm1.notice', fields: { flag: { type: 'boolean', maxLength: 1 } } } },
  ]
  for (const item of cases) {
    const names = new Set<string>()
    const result = readEventEmit(item.raw, item.moduleId ?? MODULE, names, 'events.emit[0]')
    assert.notEqual(result.problems.length, 0, `应拒绝：${item.label}`)
    assert.equal(result.declaration, undefined, `不应产出声明：${item.label}`)
  }
})

test('emit：事件名跨模块唯一', () => {
  const names = new Set<string>()
  emitOf({ name: 'm2.notice' }, 'm2', names)
  const duplicate = readEventEmit({ name: 'm2.notice' }, 'm2', names, 'events.emit[1]')
  assert.equal(duplicate.problems.length, 1)
  assert.equal(duplicate.problems[0]!.code, 'E_DUP_EVENT_NAME')
})

/* ── eventLimits ───────────────────────────────────────────────── */

test('eventLimits：只能降低；更高、非整数与未知键都拒绝', () => {
  const lowered = readEventLimits({ maxDepth: 2, maxPayloadBytes: 64 }, 'eventLimits')
  assert.equal(lowered.problems.length, 0)
  assert.equal(lowered.limits?.maxDepth, 2)
  assert.equal(lowered.limits?.maxEventsPerRound, EVENT_HARD_LIMITS.maxEventsPerRound)

  const cases: Array<[string, Record<string, unknown>]> = [
    ['高于硬上限', { maxDepth: EVENT_HARD_LIMITS.maxDepth + 1 }],
    ['零', { maxDepth: 0 }],
    ['非整数', { maxDepth: 1.5 }],
    ['未知键', { maxRounds: 1 }],
  ]
  for (const [label, raw] of cases) {
    assert.notEqual(readEventLimits(raw, 'eventLimits').problems.length, 0, `应拒绝：${label}`)
  }
})

test('有效上限：硬常量、参与者与调用方逐项取最小，谁也不能抬高', () => {
  const modules = [
    moduleOf({ id: 'a', eventLimits: { ...EVENT_HARD_LIMITS, maxDepth: 2 } }),
    moduleOf({ id: 'b', eventLimits: { ...EVENT_HARD_LIMITS, maxDepth: 3, maxHandlersPerEvent: 1 } }),
  ]
  const effective = effectiveEventLimits(modules, { ...EVENT_HARD_LIMITS, maxDepth: 1 })
  assert.equal(effective.maxDepth, 1)
  assert.equal(effective.maxHandlersPerEvent, 1)
  assert.equal(effective.maxEventsPerRound, EVENT_HARD_LIMITS.maxEventsPerRound)
})

/* ── 负载校验 ─────────────────────────────────────────────────── */

test('负载：合法值与归一化；未知字段与缺必填拒绝', () => {
  const declaration = emitOf({
    name: 'm1.notice',
    fields: {
      mood: fieldOf('mood', 'enum', { values: ['calm', 'tired'], required: true }),
      note: fieldOf('note', 'string', { maxLength: 5 }),
      tags: fieldOf('tags', 'array', { items: { type: 'number' }, maxItems: 2 }),
    },
  })
  const ok = validateEventPayload(declaration, { mood: 'calm', note: 'hi', tags: [1, 2] })
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual(ok.values, { mood: 'calm', note: 'hi', tags: [1, 2] })

  const unknown = validateEventPayload(declaration, { mood: 'calm', extra: 1 })
  assert.equal(unknown.ok, false)
  const missing = validateEventPayload(declaration, {})
  assert.equal(missing.ok, false)
})

test('负载：每类非法值都被拒绝（含嵌套对象、函数、BigInt、循环引用）', () => {
  const cases: Array<{ label: string; raw: Record<string, unknown>; value: unknown }> = [
    { label: '嵌套对象', raw: { type: 'string', maxLength: 3 }, value: { nested: 1 } },
    { label: '函数', raw: { type: 'string', maxLength: 3 }, value: () => 'x' },
    { label: 'BigInt', raw: { type: 'string', maxLength: 3 }, value: 1n },
    { label: '字符串超长', raw: { type: 'string', maxLength: 3 }, value: 'abcd' },
    { label: '类型不对', raw: { type: 'string', maxLength: 3 }, value: 3 },
  ]
  const cyclic: unknown[] = []
  cyclic.push(cyclic)
  cases.push({
    label: '循环引用',
    raw: { type: 'array', items: { type: 'string' }, maxItems: 4 },
    value: cyclic,
  })
  for (const item of cases) {
    const declaration = emitOf({ name: 'm1.probe', fields: { probe: item.raw } })
    const result = validateEventPayload(declaration, { probe: item.value })
    assert.equal(result.ok, false, `应拒绝：${item.label}`)
  }

  const numbers = emitOf({ name: 'm1.probe', fields: { level: fieldOf('level', 'number', { min: 0, max: 10 }) } })
  assert.equal(validateEventPayload(numbers, { level: 11 }).ok, false)
  const enums = emitOf({ name: 'm1.probe', fields: { mood: fieldOf('mood', 'enum', { values: ['calm'] }) } })
  assert.equal(validateEventPayload(enums, { mood: 'tired' }).ok, false)
})

test('负载：序列化字节超上限拒绝', () => {
  const declaration = emitOf({
    name: 'm1.notice',
    fields: { note: fieldOf('note', 'string', { maxLength: 200 }) },
  })
  const text = 'a'.repeat(200)
  assert.ok(eventPayloadBytes({ note: text }) <= EVENT_HARD_LIMITS.maxPayloadBytes)
  const small = readEventLimits({ maxPayloadBytes: 16 }, 'eventLimits').limits!
  const result = validateEventPayload(declaration, { note: text }, small)
  assert.equal(result.ok, false)
})

test('负载：码点计数，不按 UTF-16 单元', () => {
  const two = emitOf({ name: 'm1.probe', fields: { note: { type: 'string', maxLength: 2 } } })
  assert.equal(codePointLength('🙂🙂'), 2)
  assert.equal(validateEventPayload(two, { note: '🙂🙂' }).ok, true)
  assert.equal(validateEventPayload(two, { note: '🙂🙂🙂' }).ok, false)
})

/* ── 来源标记 ─────────────────────────────────────────────────── */

test('来源：字面量无标记；state 带来源范围；template 只取交集', () => {
  const declaration = emitOf({
    name: 'm1.notice',
    fields: {
      plain: fieldOf('plain', 'string'),
      from_state: fieldOf('from_state', 'string'),
      derived: fieldOf('derived', 'string'),
    },
  })
  const states = new Map([
    ['mood', { value: 'calm', scope: scopeOf({ subject: 'u1' }) }],
    ['note', { value: 'n', scope: scopeOf({ subject: 'u1', session: 's1' }) }],
  ])
  const result = resolveEmitPayload({
    declaration,
    spec: {
      plain: 'hello',
      from_state: { state: 'mood' },
      derived: { template: '{{state.mood}}/{{state.note}}' },
    },
    readState: (name) => states.get(name),
  })
  assert.equal(result.ok, true, result.ok ? '' : result.reason)
  if (!result.ok) return
  assert.equal(result.payload['plain']!.source, undefined)
  assert.deepEqual(result.payload['from_state']!.source, scopeOf({ subject: 'u1' }))
  assert.equal(result.payload['derived']!.value, 'calm/n')
  assert.ok(result.payload['derived']!.source !== undefined)
})

test('来源：派生值在各来源范围冲突时拒绝；状态不可用也拒绝', () => {
  const declaration = emitOf({
    name: 'm1.notice',
    fields: { derived: fieldOf('derived', 'string') },
  })
  const states = new Map([
    ['a', { value: 'x', scope: scopeOf({ subject: 'u1' }) }],
    ['b', { value: 'y', scope: scopeOf({ subject: 'u2' }) }],
  ])
  const conflict = resolveEmitPayload({
    declaration,
    spec: { derived: { template: '{{state.a}}{{state.b}}' } },
    readState: (name) => states.get(name),
  })
  assert.equal(conflict.ok, false)
  const missing = resolveEmitPayload({
    declaration,
    spec: { derived: { state: 'nope' } },
    readState: (name) => states.get(name),
  })
  assert.equal(missing.ok, false)
})

/* ── 处理器声明 ───────────────────────────────────────────────── */

test('on：rules 与 actions 二选一；引用未声明规则拒绝', () => {
  const declarations = new Map<string, never>()
  const context = emitContextOf([], declarations)
  const ok = readEventHandler({ event: 'm2.ping', rules: ['r1'] }, new Set(['r1']), declarations, context, 'events.on[0]')
  assert.equal(ok.problems.length, 0)
  assert.ok(ok.handler !== undefined)

  for (const raw of [
    { event: 'm2.ping' },
    { event: 'm2.ping', rules: ['r1'], actions: [] },
    { event: 'm2.ping', rules: ['missing'] },
    { event: 'm2.ping', rules: [] },
    { event: 'M2.ping', rules: ['r1'] },
    { event: 'm2.ping', rules: ['r1'], extra: true },
  ]) {
    const result = readEventHandler(raw, new Set(['r1']), declarations, context, 'events.on[0]')
    assert.notEqual(result.problems.length, 0, JSON.stringify(raw))
  }
})

/* ── 链 ───────────────────────────────────────────────────────── */

test('链：一次投递 + 回执；信封由链盖章，发送方给不出来源字段', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping', [field('note', 'string')])] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping')] }),
  ]
  const seen: string[] = []
  const result = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping', { note: 'hi' })],
    execute: (step) => {
      seen.push(`${step.envelope.event}@${step.envelope.source.moduleId}@${step.envelope.depth}`)
      assert.equal(step.envelope.chainId, 'chain-1')
      assert.equal(step.envelope.scope.pack, 'p1')
      return { kind: 'executed', acted: true }
    },
  })
  assert.deepEqual(seen, ['m1.ping@m1@0'])
  assert.equal(result.emitted, 1)
  assert.equal(result.handled, 1)
  assert.equal(result.dropped, 0)
  assert.equal(result.truncated, undefined)
  assert.equal(result.receipts.filter((item) => item.kind === 'handle').length, 1)
  assert.equal(result.acted, true)
})

test('链：同一输入两次运行结果逐字节相同（确定性）', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping')] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping')] }),
  ]
  const run = () =>
    runChain({
      modules,
      seedModuleId: 'm1',
      seed: [emissionOf('m1.ping')],
      execute: () => ({ kind: 'executed', emissions: [emissionOf('m2.pong')] }),
    })
  assert.deepEqual(run(), run())
})

test('链：循环被截断并记 loop，不抛错', () => {
  const modules = [
    moduleOf({
      id: 'm1',
      emits: [eventOf('m1.ping')],
      handlers: [handlerOf('m2.pong')],
    }),
    moduleOf({
      id: 'm2',
      emits: [eventOf('m2.pong')],
      handlers: [handlerOf('m1.ping')],
    }),
  ]
  const result = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping')],
    execute: (step) => ({
      kind: 'executed',
      emissions: [emissionOf(step.handlerModuleId === 'm2' ? 'm2.pong' : 'm1.ping')],
    }),
  })
  assert.equal(result.truncated?.reason, 'loop')
  assert.ok(result.receipts.some((item) => item.kind === 'truncate' && item.reason === EVENT_REASONS.LIMIT))
})

test('链：深度与事件数上限记截断并停链', () => {
  // 两个模块轮流发对方的事件：每层事件名与来源都不同，只有深度会先到上限。
  const modules = [
    moduleOf({
      id: 'm1',
      emits: [eventOf('m1.a')],
      handlers: [handlerOf('m2.b')],
    }),
    moduleOf({
      id: 'm2',
      emits: [eventOf('m2.b')],
      handlers: [handlerOf('m1.a')],
    }),
  ]
  const deep = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.a')],
    limits: { ...EVENT_HARD_LIMITS, maxDepth: 1 },
    execute: (step) => ({
      kind: 'executed',
      emissions: [emissionOf(step.handlerModuleId === 'm2' ? 'm2.b' : 'm1.a')],
    }),
  })
  assert.equal(deep.truncated?.reason, 'depth')

  const many = runChain({
    modules: [moduleOf({ id: 'm1', emits: [eventOf('m1.ping')] })],
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping'), emissionOf('m1.ping')],
    limits: { ...EVENT_HARD_LIMITS, maxEventsPerRound: 1 },
    execute: () => ({ kind: 'executed' }),
  })
  assert.equal(many.truncated?.reason, 'events')
})

test('链：每条处理器数上限记截断', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping')] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping')] }),
    moduleOf({ id: 'm3', handlers: [handlerOf('m1.ping')] }),
  ]
  const result = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping')],
    limits: { ...EVENT_HARD_LIMITS, maxHandlersPerEvent: 1 },
    execute: () => ({ kind: 'executed' }),
  })
  assert.equal(result.truncated?.reason, 'handlers')
  assert.equal(result.handled, 1)
})

test('链：跨包、跨会话、跨人不投递；同会话正常投递', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping')] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping')] }),
  ]
  const cases: Array<{ label: string; receiver: ScopeDescriptor }> = [
    { label: '跨包', receiver: scopeOf({ pack: 'p2' }) },
    { label: '跨会话', receiver: scopeOf({ session: 's2' }) },
    { label: '跨人', receiver: scopeOf({ subject: 'u2' }) },
  ]
  for (const item of cases) {
    const deltas: string[] = []
    const result = runChain({
      modules,
      seedModuleId: 'm1',
      seed: [emissionOf('m1.ping')],
      scopeOf: (id) => factsOf(id === 'm2' ? item.receiver : scopeOf()),
      execute: () => {
        deltas.push('delivered')
        return { kind: 'executed' }
      },
    })
    assert.equal(deltas.length, 0, `不应投递：${item.label}`)
    assert.equal(result.handled, 0)
    assert.ok(
      result.receipts.some((receipt) => receipt.kind === 'drop' && receipt.reason === EVENT_REASONS.SCOPE),
      `应记作用域丢弃：${item.label}`,
    )
  }

  let delivered = 0
  runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping')],
    execute: () => {
      delivered += 1
      return { kind: 'executed' }
    },
  })
  assert.equal(delivered, 1)
})

test('链：负载字段的来源范围对接收方不可见时整条丢弃', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping', [field('note', 'string')])] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping')] }),
  ]
  const result = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [
      {
        event: 'm1.ping',
        payload: { note: { value: 'secret', source: scopeOf({ subject: 'u2', session: 's2' }) } },
      },
    ],
    execute: () => ({ kind: 'executed' }),
  })
  assert.equal(result.handled, 0)
  assert.ok(
    result.receipts.some(
      (receipt) => receipt.kind === 'drop' && receipt.reason === EVENT_REASONS.SCOPE_PAYLOAD,
    ),
  )
})

test('链：处理器抛错只记该条，链继续', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping'), eventOf('m1.pong')] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping'), handlerOf('m1.pong')] }),
  ]
  const result = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping'), emissionOf('m1.pong')],
    execute: (step) => {
      if (step.envelope.event === 'm1.ping') throw new Error('bang')
      return { kind: 'executed' }
    },
  })
  assert.equal(result.handled, 1)
  assert.ok(
    result.receipts.some(
      (receipt) =>
        receipt.kind === 'drop' &&
        receipt.event === 'm1.ping' &&
        receipt.reason === EVENT_REASONS.HANDLER,
    ),
  )
})

test('链：中止信号停下整条链；没有处理器的事件记 no_handler', () => {
  const controller = new AbortController()
  controller.abort()
  const modules = [moduleOf({ id: 'm1', emits: [eventOf('m1.ping')] })]
  const abortedRun = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping')],
    signal: controller.signal,
    execute: () => ({ kind: 'executed' }),
  })
  assert.equal(abortedRun.truncated?.reason, 'aborted')

  const noHandler = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.ping')],
    execute: () => ({ kind: 'executed' }),
  })
  assert.ok(
    noHandler.receipts.some(
      (receipt) => receipt.kind === 'drop' && receipt.reason === EVENT_REASONS.NO_HANDLER,
    ),
  )
})

test('链：未声明的事件与坏负载都按 schema 丢弃，不进处理器', () => {
  const modules = [
    moduleOf({ id: 'm1', emits: [eventOf('m1.ping')] }),
    moduleOf({ id: 'm2', handlers: [handlerOf('m1.ping')] }),
  ]
  let calls = 0
  const execute = (): { kind: 'executed' } => {
    calls += 1
    return { kind: 'executed' }
  }
  const unknown = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [emissionOf('m1.other')],
    execute,
  })
  assert.equal(calls, 0)
  assert.ok(unknown.receipts.some((receipt) => receipt.kind === 'drop' && receipt.reason === EVENT_REASONS.SCHEMA))

  const bad = runChain({
    modules,
    seedModuleId: 'm1',
    seed: [{ event: 'm1.ping', payload: { unknown: { value: 1 } } }],
    execute,
  })
  assert.equal(calls, 0)
  assert.ok(bad.receipts.some((receipt) => receipt.kind === 'drop' && receipt.reason === EVENT_REASONS.SCHEMA))
})

test('链：作用域哈希稳定且区分不同范围', () => {
  assert.equal(scopeHash(scopeOf()), scopeHash(scopeOf()))
  assert.notEqual(scopeHash(scopeOf()), scopeHash(scopeOf({ session: 's2' })))
  assert.match(scopeHash(scopeOf()), /^[0-9a-f]{8}$/)
})

test('字段叫 constructor：没写就是没写，不查原型上的函数', () => {
  const optional = emitOf({ name: 'm1.probe', fields: { constructor: fieldOf('constructor', 'string') } })
  const empty = validateEventPayload(optional, {})
  assert.equal(empty.ok, true, JSON.stringify(empty))
  const filled = validateEventPayload(optional, { constructor: 'x' })
  assert.equal(filled.ok, true, JSON.stringify(filled))

  const required = emitOf({
    name: 'm1.probe',
    fields: { constructor: fieldOf('constructor', 'string', { required: true }) },
  })
  const resolved = resolveEmitPayload({
    declaration: required,
    spec: {},
    limits: EVENT_HARD_LIMITS,
    readState: () => undefined,
  })
  assert.equal(resolved.ok, false)
  if (!resolved.ok) assert.match(resolved.reason, /缺少必填字段/)
})
