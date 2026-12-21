/**
 * 行为调试器（#56）的共享表驱动测试。
 *
 * 钉住三件事：
 * 1 每个 explain 函数与对应的判定函数同结果（explainWhen/evaluateWhen、
 *   explainRuleCondition/evaluateRuleCondition、explainScope/decideScope、
 *   explainTime/evaluateTimeRules）；
 * 2 布尔树的空数组语义、坏表达式与上限截断；
 * 3 确定性与脱敏：同一输入同一输出，敏感字符串不回显。
 *
 * 全部纯函数：不读环境、不写盘、不依赖宿主；时间与本地部件都由测试注入。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEBUG_LIMITS,
  DEBUG_REDACTION,
  DEBUG_REDACTION_OPEN,
  TOOL_HARD_LIMITS,
  decideScope,
  debugLimitsOf,
  evaluateRuleCondition,
  evaluateRules,
  evaluateTimeRules,
  evaluateWhen,
  explainAuthorization,
  explainPlan,
  explainRuleCondition,
  explainRules,
  explainScope,
  explainTime,
  explainWhen,
  planTurn,
  readToolLimits,
  redactId,
  redactScope,
  redactText,
  redactValue,
  renderDebug,
  renderDebugReport,
  buildDebugReport,
  type ModuleManifest,
  type RuleDeclaration,
  type ScopeDecisionFacts,
  type ScopeDescriptor,
  type StateDeclaration,
  type TimeEvaluationInput,
  type TimeLocalParts,
  type TimeRule,
  type TurnFacts,
  type WhenOperand,
} from '../src/index.ts'

/* ── 触发树：表驱动，与 evaluateWhen 逐条对齐 ───────────────────── */

const mod = (id: string, overrides: Partial<ModuleManifest> = {}): ModuleManifest => ({
  id,
  when: ['direct_request'],
  unless: [],
  inject: ['turn_event'],
  prompt: `modules/${id}/prompt.md`,
  tools: [],
  ...overrides,
})

interface WhenCase {
  readonly name: string
  readonly expr: WhenOperand
  readonly facts: readonly string[]
}

const whenCases: readonly WhenCase[] = [
  { name: '原子命中', expr: 'direct_request', facts: ['direct_request'] },
  { name: '原子未命中', expr: 'direct_request', facts: ['quoted_only'] },
  { name: 'always 恒真', expr: 'always', facts: [] },
  { name: '数组是全满足', expr: ['a', 'b'], facts: ['a'] },
  { name: '数组全满足', expr: ['a', 'b'], facts: ['a', 'b'] },
  { name: '空数组恒真', expr: [], facts: [] },
  { name: 'all 空数组为真', expr: { all: [] }, facts: [] },
  { name: 'any 空数组为假', expr: { any: [] }, facts: [] },
  { name: 'none 空数组为真', expr: { none: [] }, facts: [] },
  { name: 'all 单表达式', expr: { all: 'a' }, facts: ['a'] },
  { name: 'any 单表达式', expr: { any: 'a' }, facts: [] },
  { name: 'none 单表达式', expr: { none: 'a' }, facts: ['a'] },
  { name: '嵌套树', expr: { all: [{ any: ['a', 'b'] }, { none: ['c'] }] }, facts: ['b'] },
  { name: '并存子句 AND', expr: { all: 'a', any: ['b'], none: ['c'] }, facts: ['a', 'b'] },
  { name: '并存子句 any 不满足', expr: { all: 'a', any: ['b'], none: ['c'] }, facts: ['a'] },
  { name: '空节点恒真', expr: {}, facts: [] },
  { name: '嵌套空数组', expr: { all: [{ any: [] }, []] }, facts: [] },
]

test('explainWhen：与 evaluateWhen 逐条一致，原子结果就是事实取值', () => {
  for (const item of whenCases) {
    const facts = new Set(item.facts)
    const explained = explainWhen(item.expr, facts)
    assert.equal(explained.value, evaluateWhen(item.expr, facts), item.name)
    assert.equal(explained.truncated, false, item.name)
    for (const atom of explained.atoms) {
      assert.equal(atom.value, atom.token === 'always' || facts.has(atom.token), `${item.name}: ${atom.path}`)
    }
    assert.equal(explained.nodes.at(-1)?.value, explained.value, `${item.name}: 根节点结果`)
  }
})

test('explainWhen：同一输入同一输出（确定性）', () => {
  const expr: WhenOperand = { all: [{ any: ['a', 'b'] }, 'c'], none: ['d'] }
  assert.deepEqual(explainWhen(expr, new Set(['b', 'c'])), explainWhen(expr, new Set(['b', 'c'])))
})

test('explainWhen：原子超过上限时截断，但布尔结果仍正确', () => {
  const expr = ['a', 'b', 'c', 'd', 'e']
  const explained = explainWhen(expr, new Set(['a', 'b', 'c', 'd']), { limits: { maxAtoms: 2 } })
  assert.equal(explained.atoms.length, 2)
  assert.equal(explained.truncated, true)
  assert.equal(explained.value, evaluateWhen(expr, new Set(['a', 'b', 'c', 'd'])))
})

test('explainWhen：未声明的原子只是不命中，不抛错（坏表达式的 fail-closed）', () => {
  const explained = explainWhen({ all: ['not-in-vocabulary'] }, new Set())
  assert.equal(explained.value, false)
  assert.deepEqual(explained.atoms.map((atom) => atom.token), ['not-in-vocabulary'])
})

/* ── 挂载计划 ───────────────────────────────────────────────────── */

const factsOf = (triggers: readonly string[], extra: Partial<TurnFacts> = {}): TurnFacts => ({
  triggers: new Set(triggers),
  ...extra,
})

test('explainPlan：挂载、跳过、依赖与冲突都与 planTurn 一致', () => {
  const modules: readonly ModuleManifest[] = [
    mod('mounted'),
    mod('unmatched', { when: ['scene_group'] }),
    mod('excluded', { unless: ['quoted_only'] }),
    mod('wants', { requires: ['missing-dep'] }),
    mod('base', { conflictGroup: 'g', priority: 1 }),
    mod('rival', { conflictGroup: 'g', priority: 9 }),
    mod('bad-trigger', { when: ['not-a-token'] }),
    mod('bad-channel', { inject: ['nowhere' as never] }),
  ]
  const facts = factsOf(['direct_request', 'quoted_only'])
  const plan = planTurn(modules, facts)
  const explained = explainPlan(modules, facts)
  assert.equal(explained.mounted.length, plan.mounted.length)
  for (const item of plan.skipped) {
    const found = explained.modules.find((module) => module.id === item.id)
    assert.equal(found?.status, 'skipped', item.id)
    assert.equal(found?.reason, item.reason, item.id)
    if (item.reason === 'requires_unmet') assert.deepEqual(found?.missing, item.missing)
  }
  assert.equal(explained.conflicts.length, plan.conflicts.length)
  assert.equal(explained.truncated, false)
})

test('explainPlan：模块数超过上限时截断，已解释的项仍确定', () => {
  const modules = Array.from({ length: 5 }, (_, index) => mod(`m${index}`))
  const explained = explainPlan(modules, factsOf([]), { limits: { maxItems: 2 } })
  assert.equal(explained.modules.length, 2)
  assert.equal(explained.truncated, true)
})

/* ── 作用域 ─────────────────────────────────────────────────────── */

const pack = 'p'
const request: ScopeDescriptor = { pack, location: { kind: 'group', id: 'g1' }, session: 's1', subject: 'u-a' }
const data: ScopeDescriptor = { pack, location: { kind: 'group', id: 'g1' }, session: 's1', subject: 'u-a' }
const NOW = Date.parse('2026-12-20T00:00:00Z')

interface ScopeCase {
  readonly name: string
  readonly data: ScopeDescriptor
  readonly request: ScopeDescriptor
  readonly facts: ScopeDecisionFacts
}

const scopeCases: readonly ScopeCase[] = [
  {
    name: '同范围放行',
    data,
    request,
    facts: { action: 'read', now: NOW, speakers: new Set(['u-a']) },
  },
  {
    name: '墓碑拒绝',
    data,
    request,
    facts: { action: 'read', now: NOW, tombstoned: true, speakers: new Set(['u-a']) },
  },
  {
    name: '保留期拒绝',
    data,
    request,
    facts: { action: 'read', now: NOW, dataAt: NOW - 10 * 86_400_000, retentionDays: 3, speakers: new Set(['u-a']) },
  },
  {
    name: '写不受保留期限制',
    data,
    request,
    facts: { action: 'write', now: NOW, dataAt: NOW - 10 * 86_400_000, retentionDays: 3, speakers: new Set(['u-a']) },
  },
  { name: '跨包拒绝', data: { ...data, pack: 'q' }, request, facts: { action: 'read', now: NOW } },
  {
    name: '包级数据只按包隔离',
    data: { pack },
    request,
    facts: { action: 'read', now: NOW, packLevel: true },
  },
  {
    name: '工作场景拒绝按人数据',
    data,
    request,
    facts: { action: 'read', now: NOW, workScene: true, speakers: new Set(['u-a']) },
  },
  {
    name: '工作场景拒绝私聊位置',
    data: { pack, location: { kind: 'private', id: 'u-a' }, session: 's1' },
    request,
    facts: { action: 'read', now: NOW, workScene: true, speakers: new Set(['u-a']) },
  },
  {
    name: '位置不一致',
    data: { ...data, location: { kind: 'group', id: 'g2' } },
    request,
    facts: { action: 'read', now: NOW, speakers: new Set(['u-a']) },
  },
  { name: '会话不一致', data: { ...data, session: 's2' }, request, facts: { action: 'read', now: NOW } },
  {
    name: '主体不一致',
    data: { ...data, subject: 'u-b' },
    request,
    facts: { action: 'read', now: NOW, speakers: new Set(['u-a', 'u-b']) },
  },
  {
    name: '数据主体不是当前发言人',
    data,
    request,
    facts: { action: 'read', now: NOW, speakers: new Set(['u-b']) },
  },
  {
    name: '安静场景拒绝读',
    data,
    request,
    facts: { action: 'read', now: NOW, scene: 'quiet', speakers: new Set(['u-a']) },
  },
  {
    name: '安静场景不拦写',
    data,
    request,
    facts: { action: 'write', now: NOW, scene: 'quiet', speakers: new Set(['u-a']) },
  },
  {
    name: '群聊场景要求群范围',
    data,
    request,
    facts: { action: 'read', now: NOW, scene: 'group', speakers: new Set(['u-a']) },
  },
  {
    name: '私聊场景拒绝工作场景',
    data: { ...data, location: { kind: 'private', id: 'u-a' } },
    request: { ...request, location: { kind: 'private', id: 'u-a' } },
    facts: { action: 'read', now: NOW, scene: 'private', workScene: true, speakers: new Set(['u-a']) },
  },
  {
    name: '管理面不需要位置',
    data: { pack, subject: 'u-a' },
    request: { pack },
    facts: { action: 'read', now: NOW, plane: 'management' },
  },
]

test('explainScope：结论与 decideScope 逐条一致，拒绝时规则名相同', () => {
  for (const item of scopeCases) {
    const decision = decideScope(item.data, item.request, item.facts)
    const explained = explainScope({ data: item.data, request: item.request, facts: item.facts })
    assert.equal(explained.allowed, decision.allowed, item.name)
    if (!decision.allowed) assert.equal(explained.rule, decision.rule, item.name)
    if (explained.allowed) {
      assert.equal(explained.steps.some((step) => step.status === 'deny'), false, item.name)
    } else {
      assert.equal(explained.steps.at(-1)?.status, 'deny', item.name)
    }
  }
})

test('explainScope：包级数据以 stop 结束，后续规则不适用', () => {
  const explained = explainScope({
    data: { pack },
    request,
    facts: { action: 'read', now: NOW, packLevel: true },
  })
  assert.equal(explained.allowed, true)
  assert.equal(explained.steps.at(-1)?.status, 'stop')
})

/* ── 规则 ───────────────────────────────────────────────────────── */

const energy: StateDeclaration = {
  name: 'energy',
  type: 'number',
  default: 50,
  min: 0,
  max: 100,
  scope: ['pack'],
  panel: true,
}
const mood: StateDeclaration = {
  name: 'mood',
  type: 'enum',
  default: 'calm',
  values: ['calm', 'tired'],
  scope: ['pack'],
  panel: true,
}
const declarations = [energy, mood]
const rule = (id: string, when: RuleDeclaration['when'], actions: RuleDeclaration['actions']): RuleDeclaration => ({
  id,
  when,
  unless: [],
  actions,
})

test('explainRuleCondition：与 evaluateRuleCondition 一致，状态叶子带当前值', () => {
  const map = new Map(declarations.map((item) => [item.name, item] as const))
  const values = { energy: 80, mood: 'tired' }
  const cases: { name: string; operand: Parameters<typeof evaluateRuleCondition>[0]; facts: string[] }[] = [
    { name: '触发词', operand: 'a', facts: ['a'] },
    { name: '状态 eq', operand: { state: 'mood', op: 'eq', value: 'tired' }, facts: [] },
    { name: '状态 gte', operand: { state: 'energy', op: 'gte', value: 70 }, facts: [] },
    { name: '状态 in', operand: { state: 'mood', op: 'in', value: ['calm'] }, facts: [] },
    { name: '未声明状态 fail-closed', operand: { state: 'ghost', op: 'eq', value: 1 }, facts: [] },
    { name: '状态在数组里', operand: [{ state: 'energy', op: 'lt', value: 90 }, 'a'], facts: ['a'] },
    { name: '状态在 any 里', operand: { any: [{ state: 'energy', op: 'gt', value: 90 }, 'a'] }, facts: ['a'] },
    { name: '空 all', operand: { all: [] }, facts: [] },
    { name: '空 any', operand: { any: [] }, facts: [] },
  ]
  for (const item of cases) {
    const facts = new Set(item.facts)
    const explained = explainRuleCondition(item.operand, facts, map, values)
    assert.equal(
      explained.value,
      evaluateRuleCondition(item.operand, facts, map, values),
      item.name,
    )
    for (const atom of explained.atoms) {
      if (atom.kind === 'state' && atom.state === 'energy') assert.equal(atom.current, 80)
      if (atom.kind === 'state' && atom.state === 'ghost') assert.equal(atom.current, undefined)
    }
  }
})

test('explainRules：命中与计划动作来自同一解释器，且不改入参', () => {
  const rules = [
    rule('drain', { state: 'energy', op: 'gte', value: 60 }, [{ type: 'decrease', state: 'energy', by: 10 }]),
    rule('tire', { state: 'mood', op: 'eq', value: 'calm' }, [{ type: 'set', state: 'mood', value: 'tired' }]),
  ]
  const values = { energy: 60, mood: 'calm' }
  const before = structuredClone(values)
  const evaluation = evaluateRules({ rules, declarations, facts: new Set(), values })
  const explained = explainRules({ rules, declarations, facts: new Set(), values })
  assert.deepEqual(values, before, '入参不被修改')
  assert.deepEqual(explained.hits, [...new Set(evaluation.hits.map((hit) => hit.ruleId))])
  for (const item of explained.rules) {
    assert.equal(item.matched, explained.hits.includes(item.ruleId))
  }
  // 传播后的第二条规则在初始快照上未必命中；计划动作的总数与解释器一致。
  const planned = explained.rules.flatMap((item) => item.actions)
  assert.equal(
    planned.filter((action) => action.kind === 'change').length,
    evaluation.changes.length,
  )
})

test('explainRules：同一输入同一输出', () => {
  const input = {
    rules: [rule('r', 'a', [{ type: 'set', state: 'energy', value: 70 }] as RuleDeclaration['actions'])],
    declarations,
    facts: new Set(['a']),
    values: { energy: 50, mood: 'calm' },
  }
  assert.deepEqual(explainRules(input), explainRules(input))
})

/* ── 时间 ───────────────────────────────────────────────────────── */

const localAt = (iso: string): TimeLocalParts => {
  const date = new Date(iso)
  return {
    dayKey: date.toISOString().slice(0, 10),
    minutes: date.getUTCHours() * 60 + date.getUTCMinutes(),
    weekday: date.getUTCDay(),
  }
}

const daily = (id: string, at: string): TimeRule => ({
  id,
  schedule: { kind: 'daily', at },
  text: `${id} 到点了`,
  action: 'contact',
})

const timeCase = (nowIso: string, rules: readonly TimeRule[], occurrences: TimeEvaluationInput['occurrences'] = {}): TimeEvaluationInput => ({
  rules,
  facts: { nowMs: Date.parse(nowIso), local: localAt(nowIso) },
  occurrences,
})

test('explainTime：每条规则的状态与 evaluateTimeRules 的意图/被挡一致，且不写 occurrence', () => {
  const cases: TimeEvaluationInput[] = [
    timeCase('2026-12-20T09:30:00Z', [daily('morning', '08:00'), daily('evening', '20:00')]),
    timeCase('2026-12-20T09:30:00Z', [daily('morning', '08:00')], {
      morning: { ruleId: 'morning', seenAt: Date.parse('2026-12-20T08:00:00Z'), lastKey: 'd:2026-12-20' },
    }),
    timeCase('2026-12-20T09:30:00Z', [
      { id: 'every', schedule: { kind: 'interval', everyMinutes: 30 }, text: '间隔', action: 'checkin' },
    ], { every: { ruleId: 'every', seenAt: Date.parse('2026-12-20T09:00:00Z'), armedAt: Date.parse('2026-12-20T09:00:00Z') } }),
    timeCase('2026-12-20T09:30:00Z', [
      { id: 'cool', schedule: { kind: 'cooldown', minutes: 60 }, text: '冷却', action: 'contact' },
    ], { cool: { ruleId: 'cool', seenAt: Date.parse('2026-12-20T08:00:00Z'), lastFiredAt: Date.parse('2026-12-20T09:00:00Z') } }),
    {
      rules: [
        { id: 'after', schedule: { kind: 'after-state', state: 'mood', value: 'tired', minutes: 30 }, text: '状态后', action: 'checkin' },
      ],
      facts: { nowMs: Date.parse('2026-12-20T09:30:00Z'), local: localAt('2026-12-20T09:30:00Z') },
      occurrences: { after: { ruleId: 'after', seenAt: Date.parse('2026-12-20T09:00:00Z'), armedAt: Date.parse('2026-12-20T09:00:00Z') } },
      observations: [{ ruleId: 'after', scopeKey: 'scope1', inTarget: true }],
    },
    { ...timeCase('2026-12-20T09:30:00Z', [daily('morning', '08:00')]), lastSeenAt: Date.parse('2026-12-20T10:00:00Z') },
    {
      rules: [daily('morning', '08:00')],
      facts: { nowMs: Date.parse('2026-12-20T09:30:00Z'), local: undefined },
      occurrences: {},
    },
  ]
  for (const input of cases) {
    const occurrencesBefore = structuredClone(input.occurrences)
    const evaluation = evaluateTimeRules(input)
    const explained = explainTime(input)
    assert.deepEqual(input.occurrences, occurrencesBefore, 'occurrence 不被写回')
    assert.equal(explained.rolledBack, evaluation.rolledBack)
    assert.equal(explained.examined, evaluation.examined)
    for (const item of explained.rules) {
      const due = evaluation.intents.some((intent) => intent.ruleId === item.ruleId)
      const blocked = evaluation.blocked.find((block) => block.ruleId === item.ruleId)
      assert.equal(item.status === 'due', due, item.ruleId)
      if (!due) assert.equal(item.status === 'blocked', blocked !== undefined, item.ruleId)
    }
    assert.deepEqual(explainTime(input), explained, '确定性')
  }
})

test('explainTime：规则超过上限时截断', () => {
  const rules = Array.from({ length: 5 }, (_, index) => daily(`r${index}`, '08:00'))
  const explained = explainTime(timeCase('2026-12-20T09:30:00Z', rules), { limits: { maxItems: 2 } })
  assert.equal(explained.rules.length, 2)
  assert.equal(explained.truncated, true)
})

/* ── 授权 ───────────────────────────────────────────────────────── */

test('explainAuthorization：表驱动，逐项给出检查链与下一步', () => {
  const base = {
    permission: 'state.write.mod',
    declaredPermissions: ['state.write.mod'],
    requiredLevel: 'B',
    grantedLevel: 'B',
    levelRanks: { A: 0, B: 1, C: 2 },
    standingGrant: true,
    ledgerReadable: true,
    pendingReadable: true,
  } as const
  const cases: {
    readonly name: string
    readonly input: Parameters<typeof explainAuthorization>[0]
    readonly outcome: string
    readonly allowed: boolean
  }[] = [
    { name: '常驻授权放行', input: base, outcome: 'authorized', allowed: true },
    {
      name: '权限未覆盖',
      input: { ...base, declaredPermissions: ['other.perm'] },
      outcome: 'rejected',
      allowed: false,
    },
    {
      name: '级别不足',
      input: { ...base, grantedLevel: 'A', standingGrant: false },
      outcome: 'rejected',
      allowed: false,
    },
    {
      name: '待确认',
      input: { ...base, standingGrant: false, pending: 'pending' },
      outcome: 'pending',
      allowed: false,
    },
    {
      name: '已拒绝',
      input: { ...base, standingGrant: false, pending: 'denied' },
      outcome: 'denied',
      allowed: false,
    },
    {
      name: '启用期缺失',
      input: { ...base, enablementScoped: true, enablement: false },
      outcome: 'rejected',
      allowed: false,
    },
    {
      name: '台账不可读',
      input: { ...base, ledgerReadable: false },
      outcome: 'rejected',
      allowed: false,
    },
    {
      name: '一次性令牌',
      input: { ...base, standingGrant: false, singleUseToken: true },
      outcome: 'authorized',
      allowed: true,
    },
  ]
  for (const item of cases) {
    const explained = explainAuthorization(item.input)
    assert.equal(explained.outcome, item.outcome, item.name)
    assert.equal(explained.allowed, item.allowed, item.name)
    assert.equal(explained.checks.every((check) => typeof check.code === 'string'), true, item.name)
    if (!item.allowed) assert.equal(typeof explained.next, 'string', item.name)
  }
})

/* ── 脱敏 ───────────────────────────────────────────────────────── */

const SECRET = 'sk-live-0123456789abcdef'

test('redactValue：默认不回显字符串，只给长度与哈希', () => {
  const text = redactValue(SECRET)
  assert.equal(text.includes(SECRET), false)
  assert.match(text, /^<string \d+ 字符 sha256:[0-9a-f]{8}>$/)
  assert.equal(redactValue(true), 'true')
  assert.equal(redactValue(42), '42')
  assert.equal(redactValue(['a', 'b']), '<array 2 项>')
  assert.equal(redactValue({ a: 1, b: 2 }), '<object 2 键>')
})

test('redactValue：开放口径截断显示，不整段回显', () => {
  const long = 'x'.repeat(500)
  const text = redactValue(long, DEBUG_REDACTION_OPEN)
  assert.equal(text.includes(long), false)
  assert.match(text, /…\(\+\d+ 字符\)/)
})

test('redactText / redactId / redactScope：截断与哈希，标识不出现全值', () => {
  assert.equal(redactText('short'), 'short')
  const truncated = redactText('y'.repeat(300))
  assert.match(truncated, /…\(\+\d+ 字符\)$/)
  const id = 'group-member-abcdef'
  const redacted = redactId(id)
  assert.equal(redacted.includes(id), false)
  assert.match(redacted, /^grou…[0-9a-f]{8}$/)
  const scope = redactScope({ pack: 'p', location: { kind: 'group', id }, session: 'sess-1', subject: 'person-1' })
  assert.match(scope, /^pack:p\/group:grou…/)
  assert.equal(scope.includes(id), false)
  assert.equal(scope.includes('sess-1'), false)
  assert.equal(scope.includes('person-1'), false)
})

/* ── 渲染与上限 ─────────────────────────────────────────────────── */

test('renderDebug：放不下时截断并显式标 truncated，长度不超上限', () => {
  const sections = [
    { title: '一', lines: Array.from({ length: 10 }, (_, index) => `- 行 ${index}`) },
    { title: '二', lines: ['- 另一节'] },
  ]
  const document = renderDebug(sections, 60)
  assert.equal(document.truncated, true)
  assert.ok(document.chars <= 60, `chars=${document.chars}`)
  assert.match(document.text, /\[truncated: 输出超过 60 字符上限\]$/)
})

test('renderDebug：放得下时原样输出，不标截断', () => {
  const document = renderDebug([{ title: '一', lines: ['- a'] }], 100)
  assert.equal(document.truncated, false)
  assert.equal(document.text, '## 一\n- a')
})

test('renderDebugReport：同一份报告同一份文本', () => {
  const report = buildDebugReport({
    modules: [mod('a'), mod('b', { when: ['scene_group'] })],
    facts: { triggers: new Set(['direct_request']) },
  })
  assert.deepEqual(renderDebugReport(report), renderDebugReport(report))
  const strict = renderDebugReport(report, { redaction: DEBUG_REDACTION, maxChars: 80 })
  assert.ok(strict.chars <= 80)
})

test('debugLimitsOf：只能降低，不能放大；非法值忽略', () => {
  assert.deepEqual(debugLimitsOf({ maxItems: 2, maxChars: 10_000, maxAtoms: 0 }), {
    ...DEBUG_LIMITS,
    maxItems: 2,
  })
})

test('maxDebugChars：硬上限不超过 maxReceiptChars，包只能降低', () => {
  assert.ok(TOOL_HARD_LIMITS.maxDebugChars <= TOOL_HARD_LIMITS.maxReceiptChars)
  assert.equal(readToolLimits({ maxDebugChars: 100 }).limits?.maxDebugChars, 100)
  const over = readToolLimits({ maxDebugChars: TOOL_HARD_LIMITS.maxDebugChars + 1 })
  assert.equal(over.limits, undefined)
  assert.equal(over.problems.length, 1)
})

test('explainTime：昨天触发过不代表今天已触发', () => {
  const input = timeCase('2026-12-21T08:00:00Z', [daily('morning', '09:00')], {
    morning: {
      ruleId: 'morning',
      seenAt: Date.parse('2026-12-20T09:00:00Z'),
      lastKey: 'd:2026-12-20',
    },
  })
  const hint = explainTime(input).rules[0]?.hint ?? ''
  assert.equal(hint.includes('已触发过'), false, hint)
  assert.match(hint, /还没到 09:00/)
})
