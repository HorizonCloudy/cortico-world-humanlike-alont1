/**
 * 声明式动作与规则（#53）的壳侧执行：
 * 权限覆盖与级别、包级跳过、跨作用域、expression 上限、中止、部分成功与来源标记。
 *
 * 纯解释器的语义在共享包 test/rules.test.ts 里；这里只测壳多出来的部分
 * （授权核对与持久化），不重复解释器的用例。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  EXPRESSION_MAX,
  RULE_HARD_LIMITS,
  decideScope,
  deriveStateScope,
  evaluateRules,
  formatScope,
  readRuleDeclaration,
  readStateDeclaration,
  type CollectionDeclaration,
  type RuleActionContext,
  type RuleDeclaration,
  type RuleLimits,
  type ScopeAction,
  type ScopeDecision,
  type ScopeDescriptor,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import { levelOfPermission } from '../src/authorization/levels.ts'
import { executeRules, stepPermissionVerdict, type RuleExecutionEnv } from '../src/declarative-actions.ts'
import type { CollectionActionPort } from '../src/declarative-collections.ts'
import { PROACTIVE_INTENT } from '../src/implementations/proactive-intent.ts'
import { stateScopeKey } from '../src/declarative-state.ts'
import type { DataPlanePort } from '../src/data-plane.ts'
import type { RegisteredImplementation } from '../src/registry.ts'
import type { ImplementationState } from '../src/state.ts'
import { authorizeAndExec, askPrivate, execArgs } from './helpers/default-pack.ts'
import { packHarness } from './helpers/pack-harness.ts'
import { callExec, isFailed, textOf } from './helpers/world.ts'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const REQUEST: ScopeDescriptor = {
  pack: 'test-pack',
  location: { kind: 'private', id: 'u-1' },
  session: 'sess-1',
  subject: 'u-1',
}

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

const rule = (
  raw: Record<string, unknown>,
  declarations: readonly StateDeclaration[],
  context: RuleActionContext = {},
): RuleDeclaration => {
  const result = readRuleDeclaration(
    { id: 'r1', ...raw },
    new Set(),
    new Map(declarations.map((item) => [item.name, item] as const)),
    'rules[0]',
    undefined,
    context,
  )
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.rule!
}

/** 内存状态：记录每份封装的 sources，测试来源标记。 */
class MapState implements ImplementationState {
  readonly data = new Map<string, unknown>()
  writes: string[] = []
  failOnWrite: number | undefined
  read(name: string): unknown {
    const value = this.data.get(name)
    return value === undefined ? undefined : structuredClone(value)
  }
  write(name: string, value: unknown): void {
    if (this.failOnWrite !== undefined && this.writes.length + 1 === this.failOnWrite) {
      throw new Error('模拟写失败')
    }
    this.writes.push(name)
    this.data.set(name, structuredClone(value))
  }
  remove(name: string): void {
    this.data.delete(name)
  }
  sourcesOf(name: string): readonly string[] {
    const raw = this.data.get(name)
    return typeof raw === 'object' && raw !== null && Array.isArray((raw as Record<string, unknown>)['sources'])
      ? ((raw as Record<string, unknown>)['sources'] as string[])
      : []
  }
}

/** 假数据面：判定仍调用共享包 decideScope；发言人就是请求主体。 */
function planeOf(request: ScopeDescriptor): DataPlanePort {
  const speakers =
    request.subject === undefined ? new Set<string>() : new Set<string>([request.subject])
  return {
    packId: request.pack,
    operator: request.subject ?? 'system',
    decide(req: ScopeDescriptor, data: ScopeDescriptor, action: ScopeAction): ScopeDecision {
      return decideScope(data, req, {
        action,
        now: NOW,
        speakers,
        scene: 'default',
        plane: 'management',
      })
    },
  }
}

interface EnvOptions {
  readonly declarations?: readonly StateDeclaration[]
  readonly rules?: readonly RuleDeclaration[]
  readonly permissions?: readonly string[]
  readonly level?: 'A' | 'B' | 'C'
  readonly facts?: readonly string[]
  readonly signal?: AbortSignal
  readonly blocked?: () => string | undefined
  readonly request?: ScopeDescriptor
  readonly state?: MapState
  readonly collections?: CollectionActionPort
  readonly manual?: boolean
  readonly limits?: RuleLimits
}

function envOf(options: EnvOptions = {}): { env: RuleExecutionEnv; state: MapState } {
  const declarations = options.declarations ?? [declaration()]
  const state = options.state ?? new MapState()
  return {
    state,
    env: {
      packId: 'test-pack',
      moduleId: 'm1',
      declarations,
      rules: options.rules ?? [],
      state,
      request: options.request ?? REQUEST,
      dataPlane: planeOf(options.request ?? REQUEST),
      now: NOW,
      permissions: options.permissions ?? ['state.write.m1'],
      authorizedLevel: options.level ?? 'B',
      facts: new Set(options.facts ?? ['direct_request']),
      evaluable: new Set(['always', 'direct_request', 'quoted_only', 'speaker_known', 'speaker_unknown']),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.collections === undefined ? {} : { collections: options.collections }),
      ...(options.manual === undefined ? {} : { manual: options.manual }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      blocked: options.blocked ?? (() => undefined),
    },
  }
}

test('每步只核对一次：权限覆盖 + 同一张级别表', () => {
  assert.deepEqual(stepPermissionVerdict('state.write.m1', ['state.write.m1'], 'B'), {
    ok: true,
    level: 'B',
  })
  assert.equal(stepPermissionVerdict('state.write.m1', [], 'B').ok, false)
  const low = stepPermissionVerdict('state.write.m1', ['state.write.m1'], 'A')
  assert.equal(low.ok, false)
  assert.ok(!low.ok && low.reason.includes('需要 B 级'))
  // 新前缀已入表：prompt.inject 是 B。
  assert.equal(levelOfPermission('prompt.inject.m1'), 'B')
})

test('执行：写状态并标动作来源；expression 只进回执', () => {
  const declarations = [declaration(), declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] })]
  const rules = [
    rule(
      {
        when: { all: ['direct_request', { state: 'mood', op: 'eq', value: 'calm' }] },
        actions: [
          { type: 'decrease', state: 'energy', by: 10 },
          { type: 'set', state: 'mood', value: 'tired' },
          { type: 'expression', text: '精力 {{state.energy}}' },
        ],
      },
      declarations,
    ),
  ]
  const { env, state } = envOf({
    declarations,
    rules,
    // 表达也要权限：prompt.inject.<模块>，与状态写权限分开。
    permissions: ['state.write.m1', 'prompt.inject.m1'],
  })
  const result = executeRules(env)
  assert.equal(result.kind, 'clean')
  assert.deepEqual(result.hits, ['r1'])
  assert.deepEqual(result.steps.map((step) => step.status), ['executed', 'executed'])
  assert.deepEqual(result.expressions, ['精力 40'])
  assert.ok(result.text.includes('命中 r1'))
  assert.ok(result.text.includes('表达：精力 40'))
  assert.equal(result.text.includes('未执行'), false)
  const valueName = [...state.data.keys()].find((name) => name.startsWith('state-energy-'))
  assert.ok(valueName !== undefined)
  // sources 去重后排序保存（ScopedState），顺序不是声明顺序。
  assert.deepEqual([...state.sourcesOf(valueName)].sort(), ['action:decrease', 'rule:r1'])
})

/** 只有一个字符串字段的集合声明：顺序用例只需要它合法。 */
const NOTES: CollectionDeclaration = {
  name: 'notes',
  operations: ['add'],
  panel: true,
  fields: [{ name: 'title', type: 'string', required: true, maxLength: 40 }],
}
const NOTES_CONTEXT: RuleActionContext = { collections: new Map([['notes', NOTES]]) }
const moodDeclaration = (): StateDeclaration =>
  declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] })

test('动作跨类型也按声明顺序：集合动作看到的是它前面那一步之前的状态', () => {
  const declarations = [moodDeclaration()]
  const rules = [
    rule(
      {
        when: { state: 'mood', op: 'eq', value: 'calm' },
        actions: [
          {
            type: 'collection',
            collection: 'notes',
            op: 'add',
            value: { title: { template: '{{state.mood}}' } },
          },
          { type: 'set', state: 'mood', value: 'tired' },
        ],
      },
      declarations,
      NOTES_CONTEXT,
    ),
  ]
  const seen: unknown[] = []
  const { env } = envOf({
    declarations,
    rules,
    permissions: ['state.write.m1', 'collection.write.m1'],
    collections: {
      run: (_action, context) => {
        seen.push(context.states['mood'])
        return { ok: true, text: '记下了' }
      },
    },
  })
  const result = executeRules(env)
  assert.equal(result.kind, 'clean', result.text)
  assert.deepEqual(seen, ['calm'], '集合动作排在 set 之前，只能看到旧值')
  assert.deepEqual(result.steps.map((step) => step.action.type), ['collection', 'set'])
  assert.equal(result.values['mood'], 'tired')
  // 集合回执由集合分支自己写：汇总不再按状态变化格式重复一遍。
  assert.equal(result.text.includes('collection undefined'), false, result.text)
  assert.equal(result.text.split('记下了').length - 1, 1, result.text)
})

test('一步失败即停：后面的集合与表达动作不再执行', () => {
  const declarations = [declaration(), moodDeclaration()]
  const rules = [
    rule(
      {
        when: 'always',
        actions: [
          { type: 'set', state: 'energy', value: 20 },
          { type: 'collection', collection: 'notes', op: 'add', value: { title: '不该记' } },
          { type: 'expression', text: '不该说' },
        ],
      },
      declarations,
      NOTES_CONTEXT,
    ),
  ]
  let calls = 0
  const state = new MapState()
  state.failOnWrite = 1
  const { env } = envOf({
    declarations,
    rules,
    state,
    permissions: ['state.write.m1', 'collection.write.m1', 'prompt.inject.m1'],
    collections: {
      run: () => {
        calls += 1
        return { ok: true, text: '记下了' }
      },
    },
  })
  const result = executeRules(env)
  assert.equal(result.kind, 'failed')
  assert.equal(calls, 0, '前面的写失败之后不许再动集合')
  assert.deepEqual(result.expressions, [])
  assert.deepEqual(result.steps.map((step) => step.action.type), ['set'])
})

test('未授权与级别不足：整步跳过并给确定原因，不抛错', () => {
  const rules = [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] }, [declaration()])]
  const unauthorized = executeRules(envOf({ rules, permissions: [] }).env)
  assert.equal(unauthorized.kind, 'skipped')
  assert.equal(unauthorized.steps[0]?.status, 'skipped')
  assert.ok(unauthorized.steps[0]?.reason?.includes('未授权'))
  assert.equal(unauthorized.text.includes('未执行'), true)

  const lowLevel = executeRules(envOf({ rules, level: 'A' }).env)
  assert.equal(lowLevel.kind, 'skipped')
  assert.ok(lowLevel.steps[0]?.reason?.includes('授权级别不足'))
})

test('包级范围：自动规则一律跳过，不写包级数据', () => {
  const packOnly = declaration({ scope: ['pack'] })
  const rules = [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] }, [packOnly])]
  const { env, state } = envOf({ declarations: [packOnly], rules })
  const result = executeRules(env)
  assert.equal(result.kind, 'skipped')
  assert.ok(result.steps[0]?.reason?.includes('包级范围只读'))
  assert.equal(state.writes.length, 0)
})

test('跨作用域：不同主体各存一份，互不覆盖', () => {
  const perPerson = declaration({ scope: ['person'] })
  const rules = [
    rule({ when: { state: 'energy', op: 'lt', value: 60 }, actions: [{ type: 'increase', state: 'energy', by: 5 }] }, [perPerson]),
  ]
  const state = new MapState()
  const first = executeRules(
    envOf({ declarations: [perPerson], rules, state, request: { ...REQUEST, subject: 'u-1' } }).env,
  )
  const second = executeRules(
    envOf({
      declarations: [perPerson],
      rules,
      state,
      // 私聊位置与主体必须是同一个人（共享作用域校验），换主体时位置一起换。
      request: { ...REQUEST, location: { kind: 'private', id: 'u-2' }, subject: 'u-2' },
    }).env,
  )
  assert.equal(first.kind, 'clean')
  assert.equal(second.kind, 'clean')
  const scopes = [...state.data.keys()]
    .filter((name) => name.startsWith('state-energy-') && !name.endsWith('-index'))
    .map((name) => {
      const raw = state.data.get(name) as Record<string, unknown>
      return formatScope(raw['scope'] as ScopeDescriptor)
    })
  assert.equal(scopes.length, 2)
  assert.ok(scopes.some((scope) => scope.includes('u-1')))
  assert.ok(scopes.some((scope) => scope.includes('u-2')))
})

test('缺轴：声明了请求里没有的轴时跳过并说明', () => {
  const perPerson = declaration({ scope: ['person'] })
  const rules = [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] }, [perPerson])]
  const { env } = envOf({
    declarations: [perPerson],
    rules,
    request: { pack: 'test-pack', session: 'sess-1' },
  })
  const result = executeRules(env)
  assert.equal(result.kind, 'skipped')
  assert.ok(result.steps[0]?.reason?.includes('缺少声明的轴'))
})

test('超预算：解释器触上限时如实报告，已写的保留', () => {
  const rules = [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] }, [declaration()])]
  const { env, state } = envOf({ rules })
  const result = executeRules({
    ...env,
    limits: { ...RULE_HARD_LIMITS, maxSteps: 1, maxRounds: 3 },
  })
  assert.equal(result.kind, 'skipped')
  assert.ok(result.text.includes('上限'))
  // 一步状态动作 = 值 + 索引两次写。
  assert.equal(state.writes.length, 2)
})

test('中止信号：每步之前检查，已中止就不再写', () => {
  const controller = new AbortController()
  controller.abort()
  const rules = [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] }, [declaration()])]
  const { env, state } = envOf({ rules, signal: controller.signal })
  const result = executeRules(env)
  assert.equal(result.kind, 'stopped')
  assert.ok(result.text.includes('中止'))
  assert.equal(state.writes.length, 0)
})

test('部分成功：第一步写入、第二步失败，逐条列出已执行与失败', () => {
  const state = new MapState()
  // 第一步是两次写（值 + 索引）；第三次写属于第二步，故意让它失败。
  state.failOnWrite = 3
  const rules = [
    rule(
      {
        when: 'always',
        actions: [
          { type: 'increase', state: 'energy', by: 1 },
          { type: 'set', state: 'mood', value: 'tired' },
        ],
      },
      [declaration(), declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] })],
    ),
  ]
  const { env } = envOf({
    declarations: [declaration(), declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] })],
    rules,
    state,
  })
  const result = executeRules(env)
  assert.equal(result.kind, 'failed')
  assert.deepEqual(result.steps.map((step) => step.status), ['executed', 'failed'])
  assert.ok(result.text.includes('已执行 r1#0'))
  assert.ok(result.text.includes('失败 r1#1'))
  // 第一步的值与索引都已写入，第二步的值写失败。
  assert.equal(state.writes.length, 2)
})

test('expression 合计上限：超出部分省略并说明', () => {
  const text = 'x'.repeat(EXPRESSION_MAX)
  const rules = [
    rule({ when: 'always', actions: [{ type: 'expression', text }] }, [declaration()]),
    rule({ id: 'r2', when: 'always', actions: [{ type: 'expression', text }] }, [declaration()]),
    rule({ id: 'r3', when: 'always', actions: [{ type: 'expression', text }] }, [declaration()]),
    rule({ id: 'r4', when: 'always', actions: [{ type: 'expression', text }] }, [declaration()]),
    rule({ id: 'r5', when: 'always', actions: [{ type: 'expression', text }] }, [declaration()]),
  ]
  const { env } = envOf({ rules, permissions: ['prompt.inject.m1'] })
  const result = executeRules({ ...env, limits: { ...RULE_HARD_LIMITS, maxRounds: 1, maxSteps: 5 } })
  assert.equal(result.expressions.length, 4)
  assert.ok(result.text.includes('已省略'))
})

test('坏档：整份拒绝，不当空值', () => {
  const state = new MapState()
  const energy = declaration()
  const scope = deriveStateScope(energy, REQUEST).scope
  state.data.set(`state-energy-${stateScopeKey(scope)}`, { version: 99 })
  const rules = [rule({ when: 'always', actions: [{ type: 'increase', state: 'energy', by: 1 }] }, [energy])]
  const { env } = envOf({ declarations: [energy], rules, state })
  const result = executeRules(env)
  assert.equal(result.kind, 'failed')
  assert.ok(result.text.includes('状态存档不可用'))
  assert.equal(state.writes.length, 0)
})

/* ── World 端到端：规则随 humanlike_exec 执行 ───────────────────── */

const RULES_PACK = 'rules-test'

/** 在数据目录里写一份带状态、规则与工具的测试包。 */
function writeRulesPack(dataDir: string): void {
  const root = join(dataDir, 'humanlike-remake', 'packs', RULES_PACK)
  const files: Record<string, string> = {
    'playbook.yaml': [
      `id: ${RULES_PACK}`,
      "version: '0.1.0'",
      'schemaVersion: 1',
      'hostApi: 6',
      'modules: [modules/m1/module.yaml]',
      '',
    ].join('\n'),
    'modules/m1/module.yaml': [
      'id: m1',
      'when: always',
      'unless: []',
      'inject: [tool_receipt]',
      'prompt: modules/m1/prompt.md',
      'state:',
      '  - name: energy',
      '    type: number',
      '    default: 50',
      '    min: 0',
      '    max: 100',
      '  - name: mood',
      '    type: enum',
      '    default: calm',
      '    values: [calm, tired]',
      '  - name: global_note',
      '    type: string',
      "    default: ''",
      '    scope: [pack]',
      'rules:',
      '  - id: cheer',
      '    when:',
      '      all:',
      '        - direct_request',
      '        - { state: mood, op: eq, value: calm }',
      '    actions:',
      '      - { type: increase, state: energy, by: 5 }',
      '      - { type: set, state: mood, value: tired }',
      "      - { type: expression, text: '精力 {{state.energy}}' }",
      '  - id: stamp',
      "    when: { state: global_note, op: eq, value: '' }",
      '    actions:',
      '      - { type: set, state: global_note, value: x }',
      'tools:',
      '  - id: touch',
      '    implementation: test.touch',
      '    permissions: [state.write.m1, prompt.inject.m1]',
      '',
    ].join('\n'),
    'modules/m1/prompt.md': '规则测试模块。\n',
  }
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, ...path.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text)
  }
}

test('world：规则随工具执行，包级写被跳过，表达进回执', async (t) => {
  const controller = new AbortController()
  const touch: RegisteredImplementation = {
    id: 'test.touch',
    description: '测试工具：返回固定文本',
    permissions: ['state.write.m1'],
    run: async (args) => {
      if (args['abort'] === true) controller.abort()
      return { text: '摸了一下' }
    },
  }
  const h = await packHarness(t, {
    dataDirPrefix: 'rules-',
    botDirPrefix: 'rules-bot-',
    cfg: { enabled: true, activePack: RULES_PACK, packsRoot: '' },
    writeSettings: () => {},
    implementations: new Map([['test.touch', touch]]),
  })
  writeRulesPack(h.dataDir)
  h.world.refresh()
  // 当轮事实：一封带问号的来信，会话与工具入口的 role 一致。
  await askPrivate(h, '你好吗？')

  const { before, after } = await authorizeAndExec(h, 'm1', 'touch', {})
  assert.ok(before.includes('需要 B 级确认'), before)
  assert.ok(after.includes('摸了一下'), after)
  assert.ok(after.includes('命中 cheer、stamp'), after)
  assert.ok(after.includes('已执行 cheer#0'), after)
  assert.ok(after.includes('已执行 cheer#1'), after)
  assert.ok(after.includes('表达：精力 55'), after)
  assert.ok(after.includes('未执行 stamp#0'), after)
  assert.ok(after.includes('包级范围只读'), after)

  const names = readdirSync(join(h.stateRoot, RULES_PACK, 'm1'))
  assert.ok(names.some((name) => name.startsWith('state-energy-')), names.join(','))
  assert.ok(names.some((name) => name.startsWith('state-mood-')), names.join(','))
  assert.equal(names.some((name) => name.startsWith('state-global_note-')), false, names.join(','))

  // 中止：实现返回前触发信号，规则在下一步之前停下；整体按结果未知收尾。
  const aborted = await callExec(
    h.world,
    execArgs('m1', 'touch', { abort: true }, { operationId: 'op-abort' }),
    'sess-a',
    { signal: controller.signal },
  )
  assert.equal(isFailed(aborted), true)
  assert.ok(textOf(aborted).includes('中止'), textOf(aborted))
  assert.ok(textOf(aborted).includes('结果未知'), textOf(aborted))
})

test('工坊与壳同结果：同一输入下执行器与共享解释器一致', () => {
  const declarations = [
    declaration(),
    declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] }),
  ]
  const rules = [
    rule(
      {
        when: 'direct_request',
        actions: [
          { type: 'increase', state: 'energy', by: 5 },
          { type: 'set', state: 'mood', value: 'tired' },
        ],
      },
      declarations,
    ),
  ]
  const limits: RuleLimits = { ...RULE_HARD_LIMITS, maxRounds: 1 }
  const facts = new Set(['direct_request'])
  // 工坊用的就是这一份共享解释器（内存模拟）。
  const simulated = evaluateRules({
    rules,
    declarations,
    facts,
    values: { energy: 50, mood: 'calm' },
    limits,
  })
  const { env } = envOf({ declarations, rules })
  // 壳执行器：同一份规则、同一份事实、同一组上限，权限全部覆盖。
  const executed = executeRules({ ...env, limits })
  assert.deepEqual(
    executed.steps.map((step) => [step.ruleId, step.actionIndex, step.after]),
    simulated.changes.map((change) => [change.ruleId, change.actionIndex, change.after]),
  )
  assert.deepEqual(executed.expressions, simulated.expressions.map((item) => item.text))
})

test('表达没有 prompt.inject 权限：跳过并说明，不静默产文本', () => {
  const declarations = [declaration()]
  const rules = [
    rule({ when: 'always', actions: [{ type: 'expression', text: '精力 {{state.energy}}' }] }, declarations),
  ]
  const denied = executeRules(envOf({ declarations, rules, permissions: ['state.write.m1'] }).env)
  assert.equal(denied.kind, 'skipped')
  assert.deepEqual(denied.expressions, [])
  assert.equal(denied.steps[0]?.status, 'skipped')
  assert.match(denied.steps[0]?.reason ?? '', /未授权/)
  assert.equal(denied.text.includes('表达：'), false)

  const lowLevel = executeRules(
    envOf({ declarations, rules, permissions: ['prompt.inject.m1'], level: 'A' }).env,
  )
  assert.equal(lowLevel.kind, 'skipped')
  assert.deepEqual(lowLevel.expressions, [])
})

test('触发词本轮无法评估：表达、事件与集合动作一起跳过，不只挡状态写', () => {
  const declarations = [declaration()]
  const rules = [
    rule(
      {
        when: 'always',
        unless: ['quoted_only'],
        actions: [{ type: 'expression', text: '一句话' }],
      },
      declarations,
    ),
  ]
  const { env } = envOf({ declarations, rules, permissions: ['prompt.inject.m1'] })
  // 本轮评估不了 quoted_only：unless 不能当成「没命中」。
  const narrowed = { ...env, evaluable: new Set(['always']) }
  const result = executeRules(narrowed)
  assert.equal(result.kind, 'skipped')
  assert.deepEqual(result.expressions, [])
  assert.match(result.steps[0]?.reason ?? '', /无法评估/)
})

test('被跳过的状态写不进模拟快照：后续规则不按没落盘的值命中', () => {
  const declarations = [declaration(), declaration({ name: 'flag', type: 'number', default: 0 })]
  const rules = [
    // r1 想把 flag 写成 1，但没有 state.write 权限。
    rule({ id: 'r1', when: 'always', actions: [{ type: 'set', state: 'flag', value: 1 }] }, declarations),
    // r2 只在 flag === 1 时产文本。r1 没写成，r2 就不该命中。
    rule(
      {
        id: 'r2',
        when: { state: 'flag', op: 'eq', value: 1 },
        actions: [{ type: 'expression', text: '不该出现' }],
      },
      declarations,
    ),
  ]
  const { env } = envOf({ declarations, rules, permissions: ['prompt.inject.m1'] })
  const result = executeRules(env)
  assert.deepEqual(result.expressions, [])
  assert.equal(result.hits.includes('r2'), false)
  assert.equal(result.values['flag'], 0)
})


test('绑定工具的规则写入也起算 after-state：armedAt 落进时间规则存档（审查 M31）', async (t) => {
  const touch: RegisteredImplementation = {
    id: 'test.touch',
    description: '测试工具：返回固定文本',
    permissions: ['state.write.m1'],
    run: async () => ({ text: '摸了一下' }),
  }
  const h = await packHarness(t, {
    dataDirPrefix: 'rules-after-',
    botDirPrefix: 'rules-after-bot-',
    cfg: { enabled: true, activePack: RULES_PACK, packsRoot: '' },
    writeSettings: () => {},
    implementations: new Map([
      ['test.touch', touch],
      [PROACTIVE_INTENT.id, PROACTIVE_INTENT],
    ]),
  })
  writeRulesPack(h.dataDir)
  const modulePath = join(h.dataDir, 'humanlike-remake', 'packs', RULES_PACK, 'modules', 'm1', 'module.yaml')
  writeFileSync(
    modulePath,
    readFileSync(modulePath, 'utf8') +
      [
        '  - id: intent',
        '    implementation: builtin.proactive_intent',
        '    permissions: [proactive.contact]',
        'timeRules:',
        '  - id: bond',
        '    every: after-state',
        '    minutes: 10',
        '    state: mood',
        '    value: tired',
        '    text: bond 到点了',
        '    action: celebrate',
        '',
      ].join('\n'),
    'utf8',
  )
  h.world.refresh()
  await askPrivate(h, '你好吗？')
  const { after } = await authorizeAndExec(h, 'm1', 'touch', {})
  assert.ok(after.includes('摸了一下'), after)
  const archive = join(h.stateRoot, RULES_PACK, 'm1', 'time-occurrences.json')
  assert.ok(existsSync(archive), '规则写入应让 after-state 起算并落存档')
  assert.match(readFileSync(archive, 'utf8'), /armedAt/, '存档里要有起算时刻')
})

test('手动触发也守动作数上限：按钮不绕过模块声明（审查 L20）', () => {
  const declarations = [
    declaration(),
    declaration({ name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] }),
  ]
  const rules = [
    rule(
      {
        when: 'always',
        actions: [
          { type: 'set', state: 'energy', value: 40 },
          { type: 'set', state: 'mood', value: 'tired' },
        ],
      },
      declarations,
    ),
  ]
  const { env } = envOf({
    declarations,
    rules,
    manual: true,
    limits: { ...RULE_HARD_LIMITS, maxActions: 1 },
  })
  const result = executeRules(env)
  assert.equal(result.steps.length, 1, '只执行第一步')
  assert.notEqual(result.kind, 'clean', '没跑完要如实收尾')
  // 不给上限时按硬上限走：两步都执行。
  const full = executeRules({ ...envOf({ declarations, rules, manual: true }).env })
  assert.equal(full.steps.length, 2)
})
