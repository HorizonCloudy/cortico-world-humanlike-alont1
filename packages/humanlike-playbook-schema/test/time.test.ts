/**
 * 时间规则（#59）的共享表驱动测试：声明校验（坏输入、上限）与纯解释器
 * （每天/每周/间隔/冷却/after-state、DST、回拨、前跳、上限顺序、确定性）。
 *
 * 本地时间全部注入：测试直接给 TimeLocalParts，不依赖机器时区，也不读环境。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  TIME_HARD_LIMITS,
  TIME_MIN_INTERVAL_MINUTES,
  effectiveTimeLimits,
  evaluateTimeRules,
  minimalPackFiles,
  readTimeLimits,
  readTimeRules,
  validatePack,
  weekdayOfDayKey,
  type ErrorCode,
  type ImplementationInfo,
  type PackFile,
  type StateDeclaration,
  type TimeLocalParts,
  type TimeOccurrences,
  type TimeRule,
  type ValidationResult,
} from '../src/index.ts'

const MINUTE = 60_000

const mood: StateDeclaration = {
  name: 'mood',
  type: 'enum',
  default: 'calm',
  values: ['calm', 'close', 'tired'],
  scope: ['pack'],
  panel: true,
}
const energy: StateDeclaration = {
  name: 'energy',
  type: 'number',
  default: 50,
  min: 0,
  max: 100,
  scope: ['pack'],
  panel: true,
}
const declarations = new Map<string, StateDeclaration>([
  [mood.name, mood],
  [energy.name, energy],
])

/** 本地部件：测试里把 UTC 当作本地时间（无夏令时），需要 DST 时显式给。 */
function localAt(iso: string): TimeLocalParts {
  const date = new Date(iso)
  return {
    dayKey: date.toISOString().slice(0, 10),
    minutes: date.getUTCHours() * 60 + date.getUTCMinutes(),
    weekday: date.getUTCDay(),
  }
}

const at = (iso: string): number => Date.parse(iso)

const daily = (id: string, clock: string, text = `${id} 到点了`): TimeRule => ({
  id,
  schedule: { kind: 'daily', at: clock },
  text,
  action: 'contact',
})

/* ── 声明校验：表驱动 ───────────────────────────────────────────── */

interface BadRuleCase {
  readonly name: string
  readonly raw: unknown
  readonly code: string
}

const badRuleCases: readonly BadRuleCase[] = [
  { name: '不是数组', raw: { id: 'x' }, code: 'E_TIME_SHAPE' },
  { name: '空数组', raw: [], code: 'E_TIME_SHAPE' },
  { name: '条目不是对象', raw: ['x'], code: 'E_TIME_SHAPE' },
  {
    name: '未知字段',
    raw: [{ id: 'x', every: 'daily', at: '09:00', text: 'hi', extra: 1 }],
    code: 'E_TIME_SHAPE',
  },
  {
    name: 'id 不合法',
    raw: [{ id: 'Bad Id', every: 'daily', at: '09:00', text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'id 重复',
    raw: [
      { id: 'x', every: 'daily', at: '09:00', text: 'a' },
      { id: 'x', every: 'daily', at: '10:00', text: 'b' },
    ],
    code: 'E_TIME_RULE',
  },
  {
    name: '未知时间表',
    raw: [{ id: 'x', every: 'hourly', text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'daily 缺 at',
    raw: [{ id: 'x', every: 'daily', text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'daily 带 days',
    raw: [{ id: 'x', every: 'daily', at: '09:00', days: ['mon'], text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'at 不合法',
    raw: [{ id: 'x', every: 'daily', at: '24:00', text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'weekly 缺 days',
    raw: [{ id: 'x', every: 'weekly', at: '09:00', text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'weekly 空 days',
    raw: [{ id: 'x', every: 'weekly', at: '09:00', days: [], text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'weekly 未知星期',
    raw: [{ id: 'x', every: 'weekly', at: '09:00', days: ['funday'], text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'weekly 重复星期',
    raw: [{ id: 'x', every: 'weekly', at: '09:00', days: ['mon', 'mon'], text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'interval 为零',
    raw: [{ id: 'x', every: 'interval', everyMinutes: 0, text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'interval 超过上限',
    raw: [
      { id: 'x', every: 'interval', everyMinutes: TIME_HARD_LIMITS.maxIntervalMinutes + 1, text: 'hi' },
    ],
    code: 'E_TIME_RULE',
  },
  {
    name: 'cooldown 不是整数',
    raw: [{ id: 'x', every: 'cooldown', minutes: 1.5, text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'after-state 未知状态',
    raw: [{ id: 'x', every: 'after-state', state: 'nope', value: 1, minutes: 5, text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'after-state 值类型不符',
    raw: [{ id: 'x', every: 'after-state', state: 'mood', value: 3, minutes: 5, text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'after-state 枚举值不在集合里',
    raw: [{ id: 'x', every: 'after-state', state: 'mood', value: 'angry', minutes: 5, text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: 'after-state 数字越界',
    raw: [{ id: 'x', every: 'after-state', state: 'energy', value: 101, minutes: 5, text: 'hi' }],
    code: 'E_TIME_RULE',
  },
  {
    name: '文本为空',
    raw: [{ id: 'x', every: 'daily', at: '09:00', text: '  ' }],
    code: 'E_TIME_RULE',
  },
  {
    name: '动作不在词表',
    raw: [{ id: 'x', every: 'daily', at: '09:00', text: 'hi', action: 'shout' }],
    code: 'E_TIME_RULE',
  },
]

for (const item of badRuleCases) {
  test(`声明校验拒绝：${item.name}`, () => {
    const result = readTimeRules(item.raw, declarations, TIME_HARD_LIMITS, 'timeRules')
    assert.equal(result.rules, undefined)
    assert.ok(
      result.problems.some((problem) => problem.code === item.code),
      `期望 ${item.code}，实际 ${result.problems.map((problem) => problem.code).join('、')}`,
    )
  })
}

test('声明校验：五种时间表都能通过并归一化', () => {
  const result = readTimeRules(
    [
      { id: 'a', every: 'daily', at: '09:00', text: '早' },
      { id: 'b', every: 'weekly', days: ['mon', 'fri'], at: '18:30', text: '周报' },
      { id: 'c', every: 'interval', everyMinutes: 30, text: '喝水' },
      { id: 'd', every: 'cooldown', minutes: 120, text: '休息' },
      { id: 'e', every: 'after-state', state: 'mood', value: 'close', minutes: 10, text: '关系近了' },
    ],
    declarations,
    TIME_HARD_LIMITS,
    'timeRules',
  )
  assert.deepEqual(result.problems, [])
  assert.deepEqual(
    result.rules?.map((rule) => rule.schedule.kind),
    ['daily', 'weekly', 'interval', 'cooldown', 'after-state'],
  )
  assert.deepEqual(result.rules?.[0]?.schedule, { kind: 'daily', at: '09:00' })
})

test('timeLimits 只能降低：未知键、0 与超过硬上限都拒绝；有效值取小', () => {
  assert.equal(readTimeLimits(undefined, 'timeLimits').limits, undefined)
  const bad = readTimeLimits({ maxPerTick: 0, nope: 1 }, 'timeLimits')
  assert.equal(bad.limits, undefined)
  assert.equal(bad.problems.length, 2)
  const tooBig = readTimeLimits({ maxRules: TIME_HARD_LIMITS.maxRules + 1 }, 'timeLimits')
  assert.equal(tooBig.limits, undefined)
  assert.equal(tooBig.problems[0]?.code, 'E_TIME_LIMIT')

  const lowered = readTimeLimits({ maxPerTick: 2, maxIntentsPerTick: 1 }, 'timeLimits')
  assert.deepEqual(lowered.limits, { maxPerTick: 2, maxIntentsPerTick: 1 })
  const effective = effectiveTimeLimits(lowered.limits)
  assert.equal(effective.maxPerTick, 2)
  assert.equal(effective.maxIntentsPerTick, 1)
  assert.equal(effective.maxRules, TIME_HARD_LIMITS.maxRules)
})

test('规则数与文本长度受有效上限约束', () => {
  const two = readTimeRules(
    [
      { id: 'a', every: 'daily', at: '09:00', text: 'a' },
      { id: 'b', every: 'daily', at: '09:00', text: 'b' },
    ],
    declarations,
    effectiveTimeLimits({ maxRules: 1 }),
    'timeRules',
  )
  assert.equal(two.rules, undefined)
  assert.ok(two.problems.some((problem) => problem.code === 'E_TIME_LIMIT'))

  const long = readTimeRules(
    [{ id: 'a', every: 'daily', at: '09:00', text: 'x'.repeat(6) }],
    declarations,
    effectiveTimeLimits({ maxTextLength: 5 }),
    'timeRules',
  )
  assert.equal(long.rules, undefined)
  assert.ok(long.problems.some((problem) => problem.code === 'E_TIME_LIMIT'))
})

/* ── 解释器 ─────────────────────────────────────────────────────── */

function evaluate(
  rules: readonly TimeRule[],
  nowIso: string,
  options: {
    readonly occurrences?: TimeOccurrences
    readonly observations?: Parameters<typeof evaluateTimeRules>[0]['observations']
    readonly lastSeenAt?: number
    readonly limits?: Parameters<typeof evaluateTimeRules>[0]['limits']
    readonly local?: TimeLocalParts
  } = {},
) {
  return evaluateTimeRules({
    rules,
    facts: { nowMs: at(nowIso), local: options.local ?? localAt(nowIso) },
    occurrences: options.occurrences ?? {},
    ...(options.observations === undefined ? {} : { observations: options.observations }),
    ...(options.lastSeenAt === undefined ? {} : { lastSeenAt: options.lastSeenAt }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
}

test('每天：到点前不触发，到点触发一次，同一天不重复，第二天再触发', () => {
  const rules = [daily('morning', '09:00')]
  assert.equal(evaluate(rules, '2026-01-05T08:59:00Z').intents.length, 0)
  const first = evaluate(rules, '2026-01-05T09:00:00Z')
  assert.equal(first.intents.length, 1)
  assert.equal(first.intents[0]?.eventKey, 'morning:d:2026-01-05')
  const again = evaluate(rules, '2026-01-05T18:00:00Z', { occurrences: first.occurrences })
  assert.equal(again.intents.length, 0)
  const next = evaluate(rules, '2026-01-06T09:00:00Z', { occurrences: again.occurrences })
  assert.equal(next.intents.length, 1)
  assert.equal(next.intents[0]?.eventKey, 'morning:d:2026-01-06')
})

test('每周：只在声明的星期命中，同一天不重复', () => {
  const rule: TimeRule = {
    id: 'weekly',
    schedule: { kind: 'weekly', days: ['mon'], at: '10:00' },
    text: '周一好',
    action: 'checkin',
  }
  // 2026-01-05 是周一。
  assert.equal(weekdayOfDayKey('2026-01-05'), 1)
  assert.equal(evaluate([rule], '2026-01-05T09:59:00Z').intents.length, 0)
  const hit = evaluate([rule], '2026-01-05T10:00:00Z')
  assert.equal(hit.intents.length, 1)
  assert.equal(evaluate([rule], '2026-01-05T11:00:00Z', { occurrences: hit.occurrences }).intents.length, 0)
  // 周二不命中。
  assert.equal(evaluate([rule], '2026-01-06T10:00:00Z', { occurrences: hit.occurrences }).intents.length, 0)
  // 下周一再命中。
  assert.equal(evaluate([rule], '2026-01-12T10:00:00Z', { occurrences: hit.occurrences }).intents.length, 1)
})

test('间隔：第一次只起算，满 N 分钟后触发，之后每 N 分钟一次', () => {
  const rules: TimeRule[] = [
    { id: 'water', schedule: { kind: 'interval', everyMinutes: 30 }, text: '喝水', action: 'remind' },
  ]
  const armed = evaluate(rules, '2026-01-05T09:00:00Z')
  assert.equal(armed.intents.length, 0)
  assert.equal(armed.occurrences['water']?.armedAt, at('2026-01-05T09:00:00Z'))
  assert.equal(evaluate(rules, '2026-01-05T09:29:00Z', { occurrences: armed.occurrences }).intents.length, 0)
  const fired = evaluate(rules, '2026-01-05T09:30:00Z', { occurrences: armed.occurrences })
  assert.equal(fired.intents.length, 1)
  assert.equal(evaluate(rules, '2026-01-05T09:31:00Z', { occurrences: fired.occurrences }).intents.length, 0)
  assert.equal(evaluate(rules, '2026-01-05T10:00:00Z', { occurrences: fired.occurrences }).intents.length, 1)
})

test('冷却：第一次立即到期，之后两次之间至少 N 分钟', () => {
  const rules: TimeRule[] = [
    { id: 'rest', schedule: { kind: 'cooldown', minutes: 60 }, text: '休息', action: 'contact' },
  ]
  // 冷却没有「上一次」可冷却：第一次看到就到期。
  const fired = evaluate(rules, '2026-01-05T09:00:00Z')
  assert.equal(fired.intents.length, 1)
  assert.equal(evaluate(rules, '2026-01-05T09:30:00Z', { occurrences: fired.occurrences }).intents.length, 0)
  assert.equal(evaluate(rules, '2026-01-05T10:00:00Z', { occurrences: fired.occurrences }).intents.length, 1)
})

test('after-state：进入目标才起算，到期触发一次，离开后重新起算', () => {
  const rules: TimeRule[] = [
    {
      id: 'bond',
      schedule: { kind: 'after-state', state: 'mood', value: 'close', minutes: 10 },
      text: '关系近了十分钟',
      action: 'celebrate',
    },
  ]
  const observations = [{ ruleId: 'bond', scopeKey: 's1', inTarget: true, scope: 'session:s1' }]
  const armed = evaluate(rules, '2026-01-05T09:00:00Z', { observations })
  assert.equal(armed.intents.length, 0)
  assert.equal(armed.occurrences['bond@s1']?.armedAt, at('2026-01-05T09:00:00Z'))
  assert.equal(
    evaluate(rules, '2026-01-05T09:09:00Z', { observations, occurrences: armed.occurrences }).intents.length,
    0,
  )
  const fired = evaluate(rules, '2026-01-05T09:10:00Z', { observations, occurrences: armed.occurrences })
  assert.equal(fired.intents.length, 1)
  assert.equal(fired.intents[0]?.eventKey, `bond:a:${at('2026-01-05T09:00:00Z')}`)
  assert.equal(fired.intents[0]?.scope, 'session:s1')
  // 仍在目标值：不再触发。
  assert.equal(
    evaluate(rules, '2026-01-05T09:20:00Z', { observations, occurrences: fired.occurrences }).intents.length,
    0,
  )
  // 离开目标：解除武装；再次进入重新起算。
  const left = evaluate(rules, '2026-01-05T09:30:00Z', {
    observations: [{ ruleId: 'bond', scopeKey: 's1', inTarget: false }],
    occurrences: fired.occurrences,
  })
  assert.equal(left.occurrences['bond@s1']?.armedAt, undefined)
  const rearmed = evaluate(rules, '2026-01-05T09:40:00Z', { observations, occurrences: left.occurrences })
  assert.equal(rearmed.occurrences['bond@s1']?.armedAt, at('2026-01-05T09:40:00Z'))
  assert.equal(rearmed.intents.length, 0)
})

test('after-state：armedAt 已持久化时重启继续计时（不重新计时）', () => {
  const rules: TimeRule[] = [
    {
      id: 'bond',
      schedule: { kind: 'after-state', state: 'mood', value: 'close', minutes: 10 },
      text: '到点了',
      action: 'contact',
    },
  ]
  const occurrences: TimeOccurrences = {
    'bond@s1': {
      ruleId: 'bond',
      armedAt: at('2026-01-05T09:00:00Z'),
      seenAt: at('2026-01-05T09:00:00Z'),
      scope: 'session:s1',
    },
  }
  const result = evaluate(rules, '2026-01-05T09:10:00Z', {
    observations: [{ ruleId: 'bond', scopeKey: 's1', inTarget: true }],
    occurrences,
  })
  assert.equal(result.intents.length, 1)
})

test('DST 春季缺口：不存在的本地时刻延后到缺口后的第一个 tick', () => {
  const rules = [daily('spring', '02:30')]
  // 02:30 不存在：01:59 之后直接是 03:00。
  assert.equal(
    evaluate(rules, '2026-03-08T07:59:00Z', {
      local: { dayKey: '2026-03-08', minutes: 1 * 60 + 59, weekday: 0 },
    }).intents.length,
    0,
  )
  const after = evaluate(rules, '2026-03-08T08:00:00Z', {
    local: { dayKey: '2026-03-08', minutes: 3 * 60, weekday: 0 },
  })
  assert.equal(after.intents.length, 1)
  assert.equal(after.intents[0]?.eventKey, 'spring:d:2026-03-08')
})

test('DST 秋季重复：同一本地日期只触发一次', () => {
  const rules = [daily('fall', '01:30')]
  // 第一次 01:30（夏令时）。
  const first = evaluate(rules, '2026-11-01T05:30:00Z', {
    local: { dayKey: '2026-11-01', minutes: 90, weekday: 0 },
  })
  assert.equal(first.intents.length, 1)
  // 回拨后第二次 01:30：同一 dayKey，去重键相同。
  const second = evaluate(rules, '2026-11-01T06:30:00Z', {
    occurrences: first.occurrences,
    local: { dayKey: '2026-11-01', minutes: 90, weekday: 0 },
  })
  assert.equal(second.intents.length, 0)
})

test('时钟回拨：不触发且 occurrence 不变（幂等）', () => {
  const rules = [daily('morning', '09:00')]
  const fired = evaluate(rules, '2026-01-05T09:00:00Z')
  const back = evaluate(rules, '2026-01-05T08:00:00Z', {
    occurrences: fired.occurrences,
    lastSeenAt: at('2026-01-05T09:00:00Z'),
  })
  assert.equal(back.rolledBack, true)
  assert.equal(back.intents.length, 0)
  assert.deepEqual(back.occurrences, fired.occurrences)
})

test('时钟前跳：只补最近一次，不逐条补发', () => {
  const dailyRules = [daily('morning', '09:00')]
  const jumped = evaluate(dailyRules, '2026-01-09T12:00:00Z', {
    occurrences: {
      morning: {
        ruleId: 'morning',
        kind: 'daily',
        lastFiredAt: at('2026-01-05T09:00:00Z'),
        lastKey: 'd:2026-01-05',
        seenAt: at('2026-01-05T09:00:00Z'),
      },
    },
  })
  assert.equal(jumped.intents.length, 1)
  assert.equal(jumped.intents[0]?.eventKey, 'morning:d:2026-01-09')

  const intervalRules: TimeRule[] = [
    { id: 'water', schedule: { kind: 'interval', everyMinutes: 10 }, text: '喝水', action: 'remind' },
  ]
  const intervalJump = evaluate(intervalRules, '2026-01-05T10:00:00Z', {
    occurrences: { water: { ruleId: 'water', armedAt: at('2026-01-05T09:00:00Z'), seenAt: at('2026-01-05T09:00:00Z') } },
  })
  assert.equal(intervalJump.intents.length, 1)
})

test('时区不可用：fail-closed，不产生意图', () => {
  const result = evaluateTimeRules({
    rules: [daily('morning', '09:00')],
    facts: { nowMs: at('2026-01-05T09:00:00Z'), local: undefined },
    occurrences: {},
  })
  assert.equal(result.intents.length, 0)
  assert.equal(result.blocked[0]?.code, 'timezone')
})

test('上限：maxPerTick 与 maxIntentsPerTick 的顺序是确定的，被挡的不前进', () => {
  const rules = [daily('a', '09:00'), daily('b', '09:00'), daily('c', '09:00')]
  const result = evaluate(rules, '2026-01-05T09:00:00Z', {
    limits: { maxPerTick: 2, maxIntentsPerTick: 1 },
  })
  assert.equal(result.examined, 2)
  assert.equal(result.intents.length, 1)
  assert.equal(result.intents[0]?.ruleId, 'a')
  assert.ok(result.blocked.some((block) => block.ruleId === 'b' && block.code === 'intent_limit'))
  assert.ok(result.blocked.some((block) => block.ruleId === 'c' && block.code === 'rule_limit'))
  // 被挡的规则不写 occurrence：下个 tick 仍会重试。
  assert.equal(result.occurrences['b'], undefined)
  assert.equal(result.occurrences['c'], undefined)
  const next = evaluate(rules, '2026-01-05T09:00:05Z', {
    limits: { maxPerTick: 2, maxIntentsPerTick: 1 },
    occurrences: result.occurrences,
  })
  assert.equal(next.intents[0]?.ruleId, 'b')
})

test('上限：occurrence 超过 maxOccurrences 时先淘汰非当前规则、再淘汰最旧', () => {
  const rules = [daily('a', '09:00')]
  const stale: TimeOccurrences = {
    old1: { ruleId: 'gone1', seenAt: 1 },
    old2: { ruleId: 'gone2', seenAt: 2 },
    a: { ruleId: 'a', kind: 'daily', lastFiredAt: at('2026-01-04T09:00:00Z'), lastKey: 'd:2026-01-04', seenAt: 3 },
  }
  const result = evaluate(rules, '2026-01-05T09:00:00Z', {
    occurrences: stale,
    limits: { maxOccurrences: 2 },
  })
  assert.deepEqual([...result.pruned], ['old1'])
  assert.ok(result.occurrences['a'] !== undefined)
})

test('确定性：同一输入两次得到同一结果', () => {
  const rules = [daily('a', '09:00'), { id: 'b', schedule: { kind: 'interval', everyMinutes: 5 }, text: 'b', action: 'remind' } as TimeRule]
  const first = evaluate(rules, '2026-01-05T09:05:00Z')
  const second = evaluate(rules, '2026-01-05T09:05:00Z')
  assert.deepEqual(first, second)
})

test('最小间隔常量是非零的正整数', () => {
  assert.equal(Number.isInteger(TIME_MIN_INTERVAL_MINUTES), true)
  assert.ok(TIME_MIN_INTERVAL_MINUTES >= 1)
})

/* ── 整包：模块清单里的 timeRules / timeLimits ─────────────────── */

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
  ['builtin.proactive_intent', { permissions: ['proactive.contact'] }],
])

/** 在最小包的模块上追加一段 YAML（保留原工具）。 */
const withModule = (yaml: string, files: PackFile[] = minimalPackFiles()): PackFile[] =>
  files.map((file) =>
    file.path === 'modules/lookup/module.yaml' ? { ...file, text: `${file.text}${yaml}` } : file,
  )

const codes = (result: ValidationResult): ErrorCode[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

test('整包：timeRules 与 timeLimits 进入模块清单', () => {
  const result = validatePack(
    {
      files: withModule(
        [
          '  - id: nudge',
          '    implementation: builtin.proactive_intent',
          '    permissions: [proactive.contact]',
          'timeRules:',
          '  - id: morning',
          '    every: daily',
          "    at: '09:00'",
          '    text: 早上好',
          '    action: contact',
          'timeLimits:',
          '  maxPerTick: 2',
          '',
        ].join('\n'),
      ),
    },
    { implementations: registry },
  )
  assert.deepEqual(codes(result), [])
  if (!result.ok) return
  const module = result.modules[0]
  assert.equal(module?.timeRules?.length, 1)
  assert.deepEqual(module?.timeLimits, { maxPerTick: 2 })
})

test('整包：timeRules 没有 proactive 工具时拒绝；timeLimits 超过硬上限也拒绝', () => {
  const noTool = validatePack(
    {
      files: withModule(
        ['timeRules:', '  - id: morning', '    every: daily', "    at: '09:00'", '    text: 早', ''].join(
          '\n',
        ),
      ),
    },
    { implementations: registry },
  )
  assert.ok(codes(noTool).includes('E_TIME_RULE'))

  const tooBig = validatePack(
    {
      files: withModule(
        [
          '  - id: nudge',
          '    implementation: builtin.proactive_intent',
          '    permissions: [proactive.contact]',
          'timeRules:',
          '  - id: morning',
          '    every: daily',
          "    at: '09:00'",
          '    text: 早',
          'timeLimits:',
          `  maxRules: ${TIME_HARD_LIMITS.maxRules + 1}`,
          '',
        ].join('\n'),
      ),
    },
    { implementations: registry },
  )
  assert.ok(codes(tooBig).includes('E_TIME_LIMIT'))
})
