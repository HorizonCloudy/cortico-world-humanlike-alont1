/**
 * 状态机（#58）：声明与图校验、机器状态并进 #52 声明、保留名、纯解释器的确定性与上限。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERROR_CODES,
  MACHINE_ID_PATTERN,
  MACHINE_MAX_STATES,
  MACHINE_MAX_TRANSITIONS,
  MACHINE_STATE_PREFIX,
  RULE_HARD_LIMITS,
  evaluateMachine,
  machineStateDeclaration,
  machineStateName,
  minimalPackFiles,
  readMachineDeclaration,
  readMachineLimits,
  readStateDeclaration,
  validatePack,
} from '../src/index.ts'
import type {
  ErrorCode,
  ImplementationInfo,
  MachineDeclaration,
  PackFile,
  StateDeclaration,
  ValidationResult,
} from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])
const run = (files: PackFile[]): ValidationResult => validatePack({ files }, { implementations: registry })
const codes = (result: ValidationResult): ErrorCode[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

const mood = (): StateDeclaration => {
  const result = readStateDeclaration(
    { name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] },
    new Set(),
    'state[0]',
  )
  assert.equal(result.problems.length, 0)
  return result.declaration!
}

const rawMachine = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'bond',
  initial: 'stranger',
  states: ['stranger', 'friend'],
  transitions: [
    { id: 'meet', from: 'stranger', to: 'friend' },
    { id: 'cool', from: 'friend', to: 'stranger' },
  ],
  ...over
})

const read = (
  raw: unknown,
  declarations: ReadonlyMap<string, StateDeclaration> = new Map([['mood', mood()]]),
): { machine?: MachineDeclaration; codes: ErrorCode[] } => {
  const result = readMachineDeclaration(raw, declarations, 'machine')
  return {
    ...(result.machine === undefined ? {} : { machine: result.machine }),
    codes: result.problems.map((problem) => problem.code),
  }
}

/** 模块 YAML 追加一段（保留最小包的工具）。 */
const withModule = (yaml: string): PackFile[] =>
  minimalPackFiles().map((file) =>
    file.path === 'modules/lookup/module.yaml' ? { ...file, text: `${file.text}${yaml}` } : file,
  )

/** 没有工具的最小模块：状态机因此没有授权载体。 */
const withoutTools = (yaml: string): PackFile[] =>
  minimalPackFiles().map((file) => {
    if (file.path !== 'modules/lookup/module.yaml') return file
    const kept = file.text
      .split('\n')
      .filter((line) => !/^tools:|^\s+- id: lookup_local|^\s+implementation:|^\s+permissions:|^\s+input:|^\s+output:/.test(line))
    return { ...file, text: `${kept.join('\n')}${yaml}` }
  })

test('合法机器：归一化、状态名带保留前缀、机器状态是一条 #52 enum 声明', () => {
  const result = read(rawMachine())
  assert.deepEqual(result.codes, [])
  assert.equal(result.machine?.id, 'bond')
  assert.deepEqual(result.machine?.states, ['stranger', 'friend'])
  assert.equal(result.machine?.transitions.length, 2)
  assert.equal(machineStateName('bond'), `${MACHINE_STATE_PREFIX}bond`)

  const declaration = machineStateDeclaration(result.machine!)
  assert.equal(declaration.name, 'machine.bond')
  assert.equal(declaration.type, 'enum')
  assert.equal(declaration.default, 'stranger')
  assert.deepEqual(declaration.values, ['stranger', 'friend'])
  assert.equal(declaration.panel, false)
  assert.ok(declaration.name.length <= 24)
})

test('表驱动：非法机器声明按错误码拒绝（不静默接受）', () => {
  const cases: Array<{ name: string; raw: unknown; code: ErrorCode }> = [
    { name: '不是对象', raw: 'bond', code: ERROR_CODES.MACHINE_SHAPE },
    { name: '未知字段', raw: rawMachine({ secret: true }), code: ERROR_CODES.MACHINE_SHAPE },
    { name: 'id 大写', raw: rawMachine({ id: 'Bond' }), code: ERROR_CODES.MACHINE_ID },
    { name: 'id 太长', raw: rawMachine({ id: 'a'.repeat(17) }), code: ERROR_CODES.MACHINE_ID },
    { name: 'id 含点', raw: rawMachine({ id: 'a.b' }), code: ERROR_CODES.MACHINE_ID },
    { name: 'states 不是数组', raw: rawMachine({ states: 'stranger' }), code: ERROR_CODES.MACHINE_STATE },
    { name: 'states 为空', raw: rawMachine({ states: [] }), code: ERROR_CODES.MACHINE_STATE },
    {
      name: 'states 超上限',
      raw: rawMachine({ states: Array.from({ length: MACHINE_MAX_STATES + 1 }, (_, i) => `s${i}`) }),
      code: ERROR_CODES.MACHINE_STATE,
    },
    {
      name: 'states 重复',
      raw: rawMachine({ states: ['stranger', 'stranger'] }),
      code: ERROR_CODES.MACHINE_STATE,
    },
    {
      name: 'states 里有非法名',
      raw: rawMachine({ states: ['Stranger'] }),
      code: ERROR_CODES.MACHINE_STATE,
    },
    { name: 'initial 不在 states', raw: rawMachine({ initial: 'enemy' }), code: ERROR_CODES.MACHINE_STATE },
    { name: '缺 transitions', raw: rawMachine({ transitions: undefined }), code: ERROR_CODES.MACHINE_TRANSITION },
    {
      name: 'transitions 不是数组',
      raw: rawMachine({ transitions: {} }),
      code: ERROR_CODES.MACHINE_TRANSITION,
    },
    {
      name: '迁移超上限',
      raw: rawMachine({
        transitions: Array.from({ length: MACHINE_MAX_TRANSITIONS + 1 }, (_, i) => ({
          id: `t${i}`,
          from: 'stranger',
          to: 'friend',
        })),
      }),
      code: ERROR_CODES.MACHINE_TRANSITION,
    },
    {
      name: '迁移未知字段',
      raw: rawMachine({ transitions: [{ id: 't', from: 'stranger', to: 'friend', priority: 1 }] }),
      code: ERROR_CODES.MACHINE_TRANSITION,
    },
    {
      name: '迁移 id 重复',
      raw: rawMachine({
        transitions: [
          { id: 't', from: 'stranger', to: 'friend' },
          { id: 't', from: 'friend', to: 'stranger' },
        ],
      }),
      code: ERROR_CODES.MACHINE_TRANSITION,
    },
    {
      name: 'from 不在 states',
      raw: rawMachine({ transitions: [{ id: 't', from: 'enemy', to: 'friend' }] }),
      code: ERROR_CODES.MACHINE_TRANSITION,
    },
    {
      name: 'to 不在 states',
      raw: rawMachine({ transitions: [{ id: 't', from: 'stranger', to: 'enemy' }] }),
      code: ERROR_CODES.MACHINE_TRANSITION,
    },
    {
      name: 'when 引用未声明状态',
      raw: rawMachine({
        transitions: [{ id: 't', from: 'stranger', to: 'friend', when: { state: 'none', op: 'eq', value: 1 } }],
      }),
      code: ERROR_CODES.RULE_TARGET,
    },
    {
      name: '动作类型不匹配',
      raw: rawMachine({
        transitions: [
          { id: 't', from: 'stranger', to: 'friend', actions: [{ type: 'increase', state: 'mood', by: 1 }] },
        ],
      }),
      code: ERROR_CODES.RULE_TYPE,
    },
    { name: '作用域未知词', raw: rawMachine({ scope: ['pack', 'planet'] }), code: ERROR_CODES.MACHINE_SHAPE },
    { name: 'label 太长', raw: rawMachine({ label: 'x'.repeat(81) }), code: ERROR_CODES.MACHINE_SHAPE },
    {
      name: 'description 太长',
      raw: rawMachine({ description: 'x'.repeat(501) }),
      code: ERROR_CODES.MACHINE_SHAPE,
    },
  ]
  for (const item of cases) {
    assert.ok(read(item.raw).codes.includes(item.code), `${item.name}：应报 ${item.code}`)
  }
})

test('machineLimits：只能降低，未知键与非正整数拒绝', () => {
  assert.deepEqual(readMachineLimits(undefined, 'machineLimits').problems, [])
  const lowered = readMachineLimits({ maxRounds: 2, maxActions: 8 }, 'machineLimits')
  assert.equal(lowered.limits?.maxRounds, 2)
  assert.equal(lowered.limits?.maxActions, 8)
  assert.equal(lowered.limits?.maxSteps, RULE_HARD_LIMITS.maxSteps)
  for (const raw of [
    { maxRounds: RULE_HARD_LIMITS.maxRounds + 1 },
    { maxSteps: 0 },
    { surprise: 1 },
    'nope',
  ]) {
    const result = readMachineLimits(raw, 'machineLimits')
    assert.equal(result.problems[0]?.code, ERROR_CODES.MACHINE_LIMIT, JSON.stringify(raw))
  }
})

test('整包：机器状态并入 module.state，作者规则/工具/事件/迁移动作都不得读写它', () => {
  const good = run(
    withModule(
      [
        'machine:',
        '  id: bond',
        '  initial: stranger',
        '  states: [stranger, friend]',
        '  transitions:',
        '    - id: meet',
        '      from: stranger',
        '      to: friend',
        '      when: {state: machine.bond, op: eq, value: stranger}',
        '      actions:',
        '        - type: set',
        '          state: mood',
        '          value: tired',
        'state:',
        '  - name: mood',
        '    type: enum',
        '    default: calm',
        '    values: [calm, tired]',
        'machineLimits: {maxRounds: 2}',
        '',
      ].join('\n'),
    ),
  )
  assert.equal(good.ok, true, good.ok ? '' : JSON.stringify(good.issues))
  if (!good.ok) return
  const module = good.modules[0]!
  assert.deepEqual(
    module.state?.map((item) => item.name),
    ['mood', 'machine.bond'],
  )
  assert.equal(module.machine?.id, 'bond')
  assert.deepEqual(module.machineLimits, { maxRounds: 2, maxSteps: 32, maxActions: 64 })

  const reserved = run(
    withModule(
      [
        'machine:',
        '  id: bond',
        '  initial: a',
        '  states: [a, b]',
        '  transitions:',
        '    - id: t',
        '      from: a',
        '      to: b',
        '      actions:',
        '        - type: set',
        '          state: machine.bond',
        '          value: b',
        'rules:',
        '  - id: r1',
        '    when: {state: machine.bond, op: eq, value: a}',
        '    actions:',
        '      - type: set',
        '        state: machine.bond',
        '        value: b',
        '',
      ].join('\n'),
    ),
  )
  assert.equal(reserved.ok, false)
  assert.ok(codes(reserved).includes(ERROR_CODES.MACHINE_RESERVED), JSON.stringify(codes(reserved)))
  assert.ok(codes(reserved).filter((code) => code === ERROR_CODES.MACHINE_RESERVED).length >= 3)

  const occupied = run(
    withModule(
      [
        'state:',
        '  - name: machine.bond',
        '    type: enum',
        '    default: a',
        '    values: [a, b]',
        '',
      ].join('\n'),
    ),
  )
  assert.ok(codes(occupied).includes(ERROR_CODES.MACHINE_RESERVED))

  const noTools = run(
    withoutTools(
      [
        'machine:',
        '  id: bond',
        '  initial: a',
        '  states: [a, b]',
        '  transitions: []',
        '',
      ].join('\n'),
    ),
  )
  assert.ok(codes(noTools).includes(ERROR_CODES.MACHINE_SHAPE), JSON.stringify(codes(noTools)))
})

test('解释器：确定性顺序、when 守卫、状态推进与动作模拟', () => {
  const machine: MachineDeclaration = read(rawMachine({
    transitions: [
      { id: 'guarded', from: 'stranger', to: 'friend', when: 'direct_request' },
      { id: 'plain', from: 'stranger', to: 'friend' },
    ],
  })).machine!
  const declarations = [mood(), machineStateDeclaration(machine)]

  const calm = evaluateMachine({
    machine,
    declarations,
    facts: new Set<string>(),
    values: { 'machine.bond': 'stranger', mood: 'calm' },
    limits: { maxRounds: 1, maxSteps: 1, maxActions: 4 },
  })
  assert.deepEqual(calm.steps.map((step) => step.transitionId), ['plain'])
  assert.equal(calm.state, 'friend')

  const direct = evaluateMachine({
    machine,
    declarations,
    facts: new Set(['direct_request']),
    values: { 'machine.bond': 'stranger', mood: 'calm' },
    limits: { maxRounds: 1, maxSteps: 1, maxActions: 4 },
  })
  assert.deepEqual(direct.steps.map((step) => step.transitionId), ['guarded'])
})

test('解释器：成环判循环；长链到轮数上限；动作数上限', () => {
  const cycleMachine = read(rawMachine()).machine!
  const cycleDeclarations = [mood(), machineStateDeclaration(cycleMachine)]
  const cycle = evaluateMachine({
    machine: cycleMachine,
    declarations: cycleDeclarations,
    facts: new Set<string>(),
    values: {},
    limits: RULE_HARD_LIMITS,
  })
  assert.equal(cycle.stopped?.reason, 'cycle')
  assert.equal(cycle.steps.length, 2)

  const chain = read(rawMachine({
    initial: 'a',
    states: ['a', 'b', 'c', 'd'],
    transitions: [
      { id: 'ab', from: 'a', to: 'b' },
      { id: 'bc', from: 'b', to: 'c' },
      { id: 'cd', from: 'c', to: 'd' },
    ],
  })).machine!
  const chainResult = evaluateMachine({
    machine: chain,
    declarations: [mood(), machineStateDeclaration(chain)],
    facts: new Set<string>(),
    values: {},
    limits: { maxRounds: 2, maxSteps: 32, maxActions: 64 },
  })
  assert.deepEqual(chainResult.steps.map((step) => step.transitionId), ['ab', 'bc'])
  assert.equal(chainResult.stopped?.reason, 'propagation_limit')
  assert.equal(chainResult.state, 'c')

  const actionMachine = read(rawMachine({
    transitions: [
      {
        id: 'both',
        from: 'stranger',
        to: 'friend',
        actions: [
          { type: 'set', state: 'mood', value: 'tired' },
          { type: 'tag', state: 'mood', value: 'calm' },
        ],
      },
    ],
  })).machine!
  const actionResult = evaluateMachine({
    machine: actionMachine,
    declarations: [mood(), machineStateDeclaration(actionMachine)],
    facts: new Set<string>(),
    values: {},
    limits: { maxRounds: 1, maxSteps: 1, maxActions: 1 },
  })
  assert.equal(actionResult.stopped?.reason, 'action_limit')
  assert.equal(actionResult.steps.length, 0)
})

test('机器状态计入 STATE_MAX_PER_MODULE：作者状态已满 64 时整包拒绝', () => {
  const many = Array.from(
    { length: 64 },
    (_, index) => `  - name: s${index}\n    type: number\n    default: 0`,
  ).join('\n')
  const result = run(
    withModule(
      [
        'state:',
        many,
        'machine:',
        '  id: bond',
        '  initial: a',
        '  states: [a]',
        '  transitions: []',
        '',
      ].join('\n'),
    ),
  )
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes(ERROR_CODES.STATE_SHAPE), JSON.stringify(codes(result)))
})

test('机器 id 规则：小写、最长 16（状态名总长不超 24）', () => {
  assert.equal(MACHINE_ID_PATTERN.test('bond'), true)
  assert.equal(MACHINE_ID_PATTERN.test('a'.repeat(16)), true)
  assert.equal(MACHINE_ID_PATTERN.test('a'.repeat(17)), false)
  assert.equal(MACHINE_ID_PATTERN.test('Bond'), false)
  assert.ok(machineStateName('a'.repeat(16)).length <= 24)
})
