/**
 * 声明式动作与规则（#53）的共享层：规则校验、动作应用与纯解释器。
 *
 * 覆盖：
 * - 非法规则（形状 / id / 重复 / 动作 / 目标 / 类型 / 条件 / 上限 / 表达长度）；
 * - 动作的四类型语义（number 夹取、string 追加与标签集合、enum 标签）；
 * - 解释器的传播、循环检测与三项上限；
 * - 包只能降低上限。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  APPEND_MAX,
  EXPRESSION_MAX,
  RULE_HARD_LIMITS,
  RULE_MAX_ACTIONS,
  applyRuleAction,
  evaluateRuleCondition,
  evaluateRules,
  expressionStateRefs,
  manualRuleEvaluation,
  permissionCovered,
  readRuleDeclaration,
  readRuleCondition,
  readRuleLimits,
  renderRuleExpression,
  ruleActionPermission,
  ruleStateRefs,
  ruleTriggerTokens,
} from '../src/rules.ts'
import type { RuleAction, RuleDeclaration, RuleLimits, RuleProblem } from '../src/rules.ts'
import { readStateDeclaration } from '../src/state.ts'
import type { StateDeclaration } from '../src/state.ts'

const declaration = (over: Record<string, unknown> = {}): StateDeclaration => {
  const raw: Record<string, unknown> = {
    name: 'energy',
    type: 'number',
    default: 50,
    min: 0,
    max: 100,
    ...over,
  }
  if (raw['type'] !== 'number') {
    delete raw['min']
    delete raw['max']
  }
  const result = readStateDeclaration(raw, new Set(), 'state[0]')
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.declaration!
}

const declarationsOf = (...items: StateDeclaration[]): Map<string, StateDeclaration> =>
  new Map(items.map((item) => [item.name, item] as const))

const energy = declaration()
const mood = declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired', 'happy'] })
const notes = declaration({ name: 'notes', type: 'string', default: '' })
const awake = declaration({ name: 'awake', type: 'boolean', default: true })

const readRule = (
  raw: unknown,
  map: ReadonlyMap<string, StateDeclaration> = declarationsOf(energy, mood, notes, awake),
  ids: Set<string> = new Set(),
) => readRuleDeclaration(raw, ids, map, 'rules[0]')

const action = (raw: unknown): RuleAction => {
  const result = readRule({ id: 'r1', actions: [raw] })
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.rule!.actions[0]!
}

const rule = (raw: Record<string, unknown>): RuleDeclaration => {
  const result = readRule({ id: 'r1', ...raw })
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.rule!
}

/* ── 校验 ─────────────────────────────────────────────────────── */

test('合法规则归一化：条件、排除与动作序列', () => {
  const result = readRule({
    id: 'calm_down',
    when: { any: ['direct_request', { state: 'energy', op: 'lt', value: 20 }] },
    unless: ['quoted_only'],
    actions: [
      { type: 'decrease', state: 'energy', by: 1 },
      { type: 'set', state: 'mood', value: 'tired' },
      { type: 'append', state: 'notes', value: '累了' },
      { type: 'tag', state: 'mood', value: 'calm' },
      { type: 'expression', text: '现在有点累（精力 {{state.energy}}）' },
    ],
  })
  assert.deepEqual(result.problems, [])
  assert.equal(result.rule?.id, 'calm_down')
  assert.equal(result.rule?.actions.length, 5)
  assert.deepEqual(result.rule?.unless, ['quoted_only'])
})

test('非法规则：形状、id 与重复 id', () => {
  assert.equal(readRule('not-an-object').problems[0]?.code, 'E_RULE_SHAPE')
  assert.equal(readRule({ id: 'Bad Id', actions: [] }).problems[0]?.code, 'E_RULE_ID')
  const ids = new Set<string>()
  readRule({ id: 'same', actions: [{ type: 'set', state: 'mood', value: 'calm' }] }, undefined, ids)
  const duplicate = readRule(
    { id: 'same', actions: [{ type: 'set', state: 'mood', value: 'calm' }] },
    undefined,
    ids,
  )
  assert.equal(duplicate.problems[0]?.code, 'E_DUP_RULE_ID')
})

test('非法规则：未知字段、空动作、动作数超限', () => {
  assert.equal(readRule({ id: 'r1', surprise: true, actions: [] }).problems[0]?.code, 'E_RULE_SHAPE')
  assert.equal(readRule({ id: 'r1' }).problems[0]?.code, 'E_RULE_ACTION')
  const many = Array.from({ length: RULE_MAX_ACTIONS + 1 }, () => ({
    type: 'set',
    state: 'mood',
    value: 'calm',
  }))
  const result = readRule({ id: 'r1', actions: many })
  assert.ok(result.problems.some((item) => item.message.includes(`${RULE_MAX_ACTIONS} 个动作`)))
})

test('动作只能操作本模块声明的状态', () => {
  const result = readRule({ id: 'r1', actions: [{ type: 'set', state: 'not_declared', value: 1 }] })
  assert.equal(result.problems[0]?.code, 'E_RULE_TARGET')
})

test('动作类型必须与状态声明匹配', () => {
  const cases: Array<[unknown, string]> = [
    [{ type: 'set', state: 'mood', value: 'angry' }, 'E_RULE_TYPE'],
    [{ type: 'set', state: 'energy', value: 'high' }, 'E_RULE_TYPE'],
    [{ type: 'increase', state: 'notes', by: 1 }, 'E_RULE_TYPE'],
    [{ type: 'append', state: 'energy', value: 'x' }, 'E_RULE_TYPE'],
    [{ type: 'tag', state: 'awake', value: 'x' }, 'E_RULE_TYPE'],
    [{ type: 'tag', state: 'mood', value: 'angry' }, 'E_RULE_TYPE'],
    [{ type: 'increase', state: 'energy', by: 0 }, 'E_RULE_ACTION'],
  ]
  for (const [raw, code] of cases) {
    const result = readRule({ id: 'r1', actions: [raw] })
    assert.equal(result.problems[0]?.code, code, JSON.stringify(raw))
  }
})

test('append 带上限、tag 单项长度与逗号被拒', () => {
  const long = 'x'.repeat(APPEND_MAX + 1)
  assert.equal(
    readRule({ id: 'r1', actions: [{ type: 'append', state: 'notes', value: long }] }).problems[0]?.code,
    'E_RULE_ACTION',
  )
  assert.equal(
    readRule({ id: 'r1', actions: [{ type: 'tag', state: 'notes', value: 'a'.repeat(33) }] }).problems[0]
      ?.code,
    'E_RULE_ACTION',
  )
  assert.equal(
    readRule({ id: 'r1', actions: [{ type: 'tag', state: 'notes', value: 'a,b' }] }).problems[0]?.code,
    'E_RULE_ACTION',
  )
})

test('expression：长度上限与未声明状态引用', () => {
  assert.equal(
    readRule({ id: 'r1', actions: [{ type: 'expression', text: 'x'.repeat(EXPRESSION_MAX + 1) }] })
      .problems[0]?.code,
    'E_RULE_EXPRESSION',
  )
  assert.equal(
    readRule({ id: 'r1', actions: [{ type: 'expression', text: '{{state.unknown}}' }] }).problems[0]
      ?.code,
    'E_RULE_EXPRESSION',
  )
  assert.deepEqual(expressionStateRefs('{{state.energy}} 与 {{state.mood}} 与 {{state.energy}}'), [
    'energy',
    'mood',
  ])
})

test('条件：未知状态、类型不匹配、未知键', () => {
  assert.equal(
    readRule({ id: 'r1', when: { state: 'unknown', op: 'eq', value: 1 }, actions: [{ type: 'set', state: 'mood', value: 'calm' }] })
      .problems[0]?.code,
    'E_RULE_TARGET',
  )
  assert.equal(
    readRule({ id: 'r1', when: { state: 'energy', op: 'lt', value: 'x' }, actions: [{ type: 'set', state: 'mood', value: 'calm' }] })
      .problems[0]?.code,
    'E_RULE_CONDITION',
  )
  assert.equal(
    readRule({ id: 'r1', when: { state: 'notes', op: 'gt', value: 1 }, actions: [{ type: 'set', state: 'mood', value: 'calm' }] })
      .problems[0]?.code,
    'E_RULE_TYPE',
  )
  assert.equal(
    readRule({ id: 'r1', when: { all: [], surprise: 1 }, actions: [{ type: 'set', state: 'mood', value: 'calm' }] })
      .problems[0]?.code,
    'E_RULE_CONDITION',
  )
})

test('条件里的状态与触发词可枚举；解释器与共享树语义一致', () => {
  const operand = { all: ['direct_request', { any: [{ state: 'energy', op: 'gte', value: 10 }] }] } as const
  assert.deepEqual(ruleStateRefs(operand), ['energy'])
  assert.deepEqual(ruleTriggerTokens(operand), ['direct_request'])

  const map = declarationsOf(energy)
  const facts = new Set(['direct_request'])
  assert.equal(evaluateRuleCondition(operand, facts, map, { energy: 20 }), true)
  assert.equal(evaluateRuleCondition(operand, facts, map, { energy: 5 }), false)
  assert.equal(evaluateRuleCondition({ any: [] }, facts, map, {}), false)
  assert.equal(evaluateRuleCondition({ all: [] }, facts, map, {}), true)
  assert.equal(evaluateRuleCondition({ none: [] }, facts, map, {}), true)
  assert.equal(evaluateRuleCondition('always', new Set(), map, {}), true)
})

test('ruleLimits：包只能降低，不能升高或写未知键', () => {
  assert.deepEqual(readRuleLimits(undefined, 'ruleLimits').problems, [])
  const lowered = readRuleLimits({ maxSteps: 4, maxRounds: 1 }, 'ruleLimits')
  assert.deepEqual(lowered.problems, [])
  assert.deepEqual(lowered.limits, { ...RULE_HARD_LIMITS, maxSteps: 4, maxRounds: 1 })
  assert.equal(
    readRuleLimits({ maxSteps: RULE_HARD_LIMITS.maxSteps + 1 }, 'ruleLimits').problems[0]?.code,
    'E_RULE_LIMIT',
  )
  assert.equal(readRuleLimits({ maxSteps: 0 }, 'ruleLimits').problems[0]?.code, 'E_RULE_LIMIT')
  assert.equal(readRuleLimits({ surprise: 1 }, 'ruleLimits').problems[0]?.code, 'E_RULE_LIMIT')
})

/* ── 动作应用 ─────────────────────────────────────────────────── */

test('applyRuleAction：number 夹取、string 追加、enum 与集合标签', () => {
  const clamped = applyRuleAction({ type: 'increase', state: 'energy', by: 500 }, energy, 90)
  assert.equal(clamped.ok, true)
  assert.equal(clamped.ok && clamped.value, 100)
  assert.ok(clamped.ok && clamped.note?.includes('夹到 100'))

  assert.deepEqual(applyRuleAction({ type: 'decrease', state: 'energy', by: 5 }, energy, 3), {
    ok: true,
    value: 0,
    note: '越界值已夹到 0（范围 0–100）',
  })
  assert.deepEqual(applyRuleAction({ type: 'append', state: 'notes', value: 'a' }, notes, 'b'), {
    ok: true,
    value: 'ba',
  })
  assert.deepEqual(applyRuleAction({ type: 'tag', state: 'mood', value: 'happy' }, mood, 'calm'), {
    ok: true,
    value: 'happy',
  })
  assert.deepEqual(applyRuleAction({ type: 'tag', state: 'notes', value: 'b' }, notes, 'a, b'), {
    ok: true,
    value: 'a,b',
  })
  assert.equal(applyRuleAction({ type: 'append', state: 'notes', value: 'x' }, notes, 'y'.repeat(APPEND_MAX)).ok, false)
})

test('actionPermission：状态写按模块命名空间，表达按提示通道；声明按前缀覆盖', () => {
  assert.equal(ruleActionPermission({ type: 'set', state: 'energy', value: 1 }, 'm1'), 'state.write.m1')
  assert.equal(ruleActionPermission({ type: 'expression', text: 'x' }, 'm1'), 'prompt.inject.m1')
  assert.equal(permissionCovered(['state.write'], 'state.write.m1'), true)
  assert.equal(permissionCovered(['state.write.m1'], 'state.write.m1'), true)
  assert.equal(permissionCovered(['state.write.m1'], 'state.write.m2'), false)
  assert.equal(permissionCovered(['state.wr'], 'state.write.m1'), false)
})

/* ── 解释器 ───────────────────────────────────────────────────── */

const limits = (over: Partial<RuleLimits>): RuleLimits => ({ ...RULE_HARD_LIMITS, ...over })

test('解释器：命中、unless 与状态比较', () => {
  const rules = [
    rule({ when: 'direct_request', actions: [{ type: 'increase', state: 'energy', by: 1 }] }),
    rule({ id: 'r2', when: { state: 'energy', op: 'gte', value: 51 }, actions: [{ type: 'set', state: 'mood', value: 'happy' }] }),
  ]
  const result = evaluateRules({
    rules,
    declarations: [energy, mood, notes, awake],
    facts: new Set(['direct_request']),
    values: { energy: 50, mood: 'calm', notes: '', awake: true },
    // 只跑一轮：本例验证命中顺序与状态比较，传播在下一个用例里单独验证。
    limits: limits({ maxRounds: 1 }),
  })
  assert.deepEqual(result.hits.map((item) => item.ruleId), ['r1', 'r2'])
  assert.equal(result.values.energy, 51)
  assert.equal(result.values.mood, 'happy')
  // 只允许一轮：r1 仍可命中，解释器如实报告传播上限而不是假装跑完。
  assert.equal(result.stopped?.reason, 'propagation_limit')

  const excluded = evaluateRules({
    rules: [rule({ when: 'direct_request', unless: ['quoted_only'], actions: [{ type: 'increase', state: 'energy', by: 1 }] })],
    declarations: [energy],
    facts: new Set(['direct_request', 'quoted_only']),
    values: { energy: 50 },
  })
  assert.equal(excluded.hits.length, 0)
  assert.equal(excluded.values.energy, 50)
})

test('解释器：传播（动作改变状态后再判一轮）', () => {
  const rules = [
    rule({ id: 'raise', when: { state: 'energy', op: 'lt', value: 60 }, actions: [{ type: 'increase', state: 'energy', by: 10 }] }),
    rule({
      id: 'rest',
      when: { all: [{ state: 'energy', op: 'gte', value: 60 }, { state: 'mood', op: 'eq', value: 'calm' }] },
      actions: [{ type: 'set', state: 'mood', value: 'tired' }],
    }),
  ]
  const result = evaluateRules({
    rules,
    declarations: [energy, mood],
    facts: new Set(),
    // 50 → 60（第一轮 raise）→ 第二轮 rest 命中；rest 不再匹配（mood 已是 tired）。
    values: { energy: 50, mood: 'calm' },
  })
  assert.deepEqual(result.hits.map((item) => item.ruleId), ['raise', 'rest'])
  assert.equal(result.values.energy, 60)
  assert.equal(result.values.mood, 'tired')
  assert.equal(result.stopped, undefined)
})

test('解释器：循环检测（同一规则在同一状态上重复命中）', () => {
  const rules = [
    rule({ id: 'flip', when: 'always', actions: [{ type: 'set', state: 'mood', value: 'happy' }] }),
  ]
  const result = evaluateRules({
    rules,
    declarations: [mood],
    facts: new Set(['always']),
    values: { mood: 'calm' },
    // 第一轮 calm → happy；第二轮同一规则在 happy 上再命中（无变化）；第三轮同签名 → 循环。
    limits: limits({ maxRounds: 10 }),
  })
  assert.deepEqual(result.hits.map((item) => item.ruleId), ['flip', 'flip'])
  assert.equal(result.stopped?.reason, 'cycle')
})

test('解释器：步数、动作数与传播轮数上限', () => {
  const always = rule({ id: 'grow', when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] })
  const stepLimited = evaluateRules({
    rules: [always],
    declarations: [energy],
    facts: new Set(['always']),
    values: { energy: 0 },
    limits: limits({ maxSteps: 2, maxActions: 10, maxRounds: 10 }),
  })
  assert.equal(stepLimited.hits.length, 2)
  assert.equal(stepLimited.stopped?.reason, 'step_limit')

  const actionLimited = evaluateRules({
    rules: [rule({ id: 'multi', when: 'always', actions: [
      { type: 'increase', state: 'energy', by: 1 },
      { type: 'increase', state: 'energy', by: 1 },
      { type: 'increase', state: 'energy', by: 1 },
    ] })],
    declarations: [energy],
    facts: new Set(['always']),
    values: { energy: 0 },
    limits: limits({ maxSteps: 10, maxActions: 2, maxRounds: 1 }),
  })
  assert.equal(actionLimited.changes.length, 2)
  assert.equal(actionLimited.stopped?.reason, 'action_limit')

  const roundLimited = evaluateRules({
    rules: [always],
    declarations: [energy],
    facts: new Set(['always']),
    values: { energy: 0 },
    limits: limits({ maxSteps: 100, maxActions: 100, maxRounds: 2 }),
  })
  assert.equal(roundLimited.hits.length, 2)
  assert.equal(roundLimited.stopped?.reason, 'propagation_limit')
})

test('解释器：expression 只产文本，按当前状态渲染；不写状态', () => {
  const result = evaluateRules({
    rules: [
      rule({ id: 'say', when: 'always', actions: [{ type: 'expression', text: '精力 {{state.energy}}' }] }),
    ],
    declarations: [energy],
    facts: new Set(['always']),
    values: { energy: 42 },
  })
  assert.deepEqual(result.expressions, [{ ruleId: 'say', actionIndex: 0, order: 0, text: '精力 42' }])
  assert.equal(result.values.energy, 42)
  assert.equal(renderRuleExpression('{{state.energy}}/{{state.missing}}', declarationsOf(energy), { energy: 7 }), '7/{{state.missing}}')
})

test('解释器：四类动作共用一条全局序号，跨类型也保持声明顺序', () => {
  const mixed: RuleDeclaration = {
    id: 'mix',
    when: 'always',
    unless: [],
    actions: [
      { type: 'set', state: 'energy', value: 40 },
      { type: 'expression', text: '精力 {{state.energy}}' },
      { type: 'emit', event: 'm1.ping', payload: {} },
      { type: 'collection', collection: 'notes', op: 'add', value: {} },
    ] as RuleDeclaration['actions'],
  }
  const result = evaluateRules({
    rules: [mixed],
    declarations: [energy],
    facts: new Set(['always']),
    values: { energy: 42 },
    limits: limits({ maxRounds: 1 }),
  })
  const ordered = [
    ...result.changes.map((item) => ({ kind: 'change', order: item.order })),
    ...result.expressions.map((item) => ({ kind: 'expression', order: item.order })),
    ...result.emissions.map((item) => ({ kind: 'emission', order: item.order })),
    ...result.collectionOps.map((item) => ({ kind: 'collection', order: item.order })),
  ].sort((left, right) => left.order - right.order)
  assert.deepEqual(ordered, [
    { kind: 'change', order: 0 },
    { kind: 'expression', order: 1 },
    { kind: 'emission', order: 2 },
    { kind: 'collection', order: 3 },
  ])
  assert.equal(result.expressions[0]?.text, '精力 40', '表达按它前面那一步之后的状态渲染')
})

test('解释器：不改入参快照', () => {
  const values = { energy: 50 }
  evaluateRules({
    rules: [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] })],
    declarations: [energy],
    facts: new Set(['always']),
    values,
  })
  assert.deepEqual(values, { energy: 50 })
})

test('空布尔子句合法：{ all: [] } 恒真、{ any: [] } 恒假、{ none: [] } 恒真', () => {
  for (const [node, expected] of [
    [{ all: [] }, true],
    [{ any: [] }, false],
    [{ none: [] }, true],
  ] as const) {
    const problems: RuleProblem[] = []
    const read = readRuleCondition(node, 'when', declarationsOf(), problems)
    assert.deepEqual(problems, [], JSON.stringify(node))
    assert.ok(read !== undefined)
    assert.equal(evaluateRuleCondition(read, { facts: new Set(['always']), values: {} }), expected)
  }
  // 顶层空数组仍然拒：恒真要写成布尔子句，不能写裸的 []。
  const problems: RuleProblem[] = []
  assert.equal(readRuleCondition([], 'when', declarationsOf(), problems), undefined)
  assert.equal(problems.length, 1)
})

test('手动触发也守动作数上限：按钮不能绕过模块声明（审查 L20）', () => {
  const two = rule({
    when: 'always',
    actions: [
      { type: 'set', state: 'energy', value: 40 },
      { type: 'set', state: 'mood', value: 'happy' },
    ],
  })
  const result = manualRuleEvaluation({
    rule: two,
    declarations: [energy, mood],
    values: { energy: 50, mood: 'calm' },
    limits: limits({ maxActions: 1 }),
  })
  assert.equal(result.changes.length, 1, '只执行第一步')
  assert.equal(result.stopped?.reason, 'action_limit')
  // 不给 limits 时按硬上限走：两步都执行。
  const full = manualRuleEvaluation({
    rule: two,
    declarations: [energy, mood],
    values: { energy: 50, mood: 'calm' },
  })
  assert.equal(full.changes.length, 2)
  assert.equal(full.stopped, undefined)
})
