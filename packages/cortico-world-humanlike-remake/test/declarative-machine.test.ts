/**
 * 状态机（#58）的壳侧执行：严格读档、墓碑/保留期/缺轴只读、from 不匹配绝不写、
 * 每步前重读、权限与 #53 同一判据、部分成功、一次性迁移、面板绕过与数据面。
 *
 * 纯解释器的语义在共享包 test/machine.test.ts；这里只测壳多出来的部分。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RULE_HARD_LIMITS,
  decideScope,
  machineStateDeclaration,
  machineStateName,
  readMachineDeclaration,
  readStateDeclaration,
  type MachineDeclaration,
  type ScopeAction,
  type ScopeDecision,
  type ScopeDescriptor,
  type ScopeScene,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import type { AuthLevel } from '../src/authorization/levels.ts'
import { executeMachine, type MachineExecutionEnv } from '../src/declarative-machine.ts'
import {
  STATE_PANEL,
  invokeStatePanel,
  stateScopeKey,
  stateValueName,
  type StateBinding,
  type StatePanelEnvironment,
  type StateWriteObserver,
} from '../src/declarative-state.ts'
import type { DataPlanePort } from '../src/data-plane.ts'
import { RecordIntegrity } from '../src/integrity.ts'
import type { ImplementationState } from '../src/state.ts'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-20T00:00:00Z')
const REQUEST: ScopeDescriptor = {
  pack: 'p',
  location: { kind: 'private', id: 'u-a' },
  session: 's1',
  subject: 'u-a',
}

/** 内存状态：可注入写失败与「两次读之间存档被改」。 */
class MapState implements ImplementationState {
  readonly data = new Map<string, unknown>()
  writes: string[] = []
  failOnWrite: number | undefined
  /** 命中这个名字前缀的第 N 次读之后，把存档改成 mutate 的值（模拟并发交错）。 */
  race: { prefix: string; afterRead: number; mutate: unknown } | undefined
  private counts = new Map<string, number>()

  read(name: string): unknown {
    const value = this.data.get(name)
    const copy = value === undefined ? undefined : structuredClone(value)
    if (this.race !== undefined && name.startsWith(this.race.prefix)) {
      const count = (this.counts.get(name) ?? 0) + 1
      this.counts.set(name, count)
      if (count === this.race.afterRead) this.data.set(name, structuredClone(this.race.mutate))
    }
    return copy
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
  names(): string[] {
    return [...this.data.keys()].sort()
  }
  sourcesOf(name: string): readonly string[] {
    const raw = this.data.get(name)
    return typeof raw === 'object' && raw !== null && Array.isArray((raw as Record<string, unknown>)['sources'])
      ? ((raw as Record<string, unknown>)['sources'] as string[])
      : []
  }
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

const moodDeclaration = (): StateDeclaration => declaration({
  name: 'mood',
  type: 'enum',
  default: 'calm',
  values: ['calm', 'tired'],
})

const machineOf = (
  over: Record<string, unknown> = {},
  extraDeclarations: readonly StateDeclaration[] = [],
): MachineDeclaration => {
  const result = readMachineDeclaration(
    {
      id: 'bond',
      initial: 'a',
      states: ['a', 'b'],
      transitions: [{ id: 'ab', from: 'a', to: 'b' }],
      ...over,
    },
    new Map([
      ['mood', moodDeclaration()],
      ...extraDeclarations.map((item) => [item.name, item] as const),
    ]),
    'machine',
  )
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.machine!
}

const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'host-secret' })

interface AuditRecord {
  readonly scope: ScopeDescriptor
  readonly sections: readonly { readonly name: string; readonly count: number }[]
  readonly confirmedPack: boolean
  readonly operator: string
}

interface PlaneOptions {
  readonly request?: ScopeDescriptor
  readonly tombstones?: Set<string>
  readonly audits?: AuditRecord[]
  readonly scene?: ScopeScene
  readonly now?: number
}

/** 假数据面：判定仍调用共享包 decideScope，不另写规则。 */
function planeOf(options: PlaneOptions = {}): DataPlanePort {
  const request = options.request ?? REQUEST
  const tombstones = options.tombstones ?? new Set<string>()
  const now = options.now ?? NOW
  const speakers = new Set<string>(request.subject === undefined ? [] : [request.subject])
  return {
    packId: request.pack,
    operator: request.subject ?? 'panel',
    decide(req: ScopeDescriptor, data: ScopeDescriptor, action: ScopeAction, extra): ScopeDecision {
      return decideScope(data, req, {
        action,
        now,
        ...(extra?.dataAt === undefined ? {} : { dataAt: extra.dataAt }),
        ...(extra?.retentionDays === undefined ? {} : { retentionDays: extra.retentionDays }),
        ...(extra?.packLevel === true ? { packLevel: true } : {}),
        ...(extra?.tombstone !== undefined && tombstones.has(extra.tombstone.id)
          ? { tombstoned: true }
          : {}),
        speakers,
        scene: options.scene ?? 'default',
        plane: 'management',
      })
    },
    deletion: {
      onDelete: (input) => {
        for (const record of input.records) tombstones.add(record.id)
      },
    },
    audit: {
      record: (input) => {
        options.audits?.push({
          scope: input.scope,
          sections: input.sections,
          confirmedPack: input.confirmedPack,
          operator: input.operator ?? 'panel',
        })
      },
    },
  }
}

interface EnvOptions {
  readonly machine?: MachineDeclaration
  readonly declarations?: readonly StateDeclaration[]
  readonly state?: MapState
  readonly request?: ScopeDescriptor
  readonly permissions?: readonly string[]
  readonly level?: AuthLevel
  readonly facts?: readonly string[]
  readonly limits?: typeof RULE_HARD_LIMITS
  readonly tombstones?: Set<string>
  readonly signal?: AbortSignal
  readonly blocked?: () => string | undefined
  readonly now?: number
  readonly retentionDays?: number
  /** 关掉完整性校验：用例手工改存档值时用（正常路径永远开着）。 */
  readonly noIntegrity?: boolean
  readonly stateObserver?: StateWriteObserver
}

function envOf(options: EnvOptions = {}): { env: MachineExecutionEnv; state: MapState } {
  const machine = options.machine ?? machineOf()
  const state = options.state ?? new MapState()
  const declarations = options.declarations ?? [moodDeclaration(), machineStateDeclaration(machine)]
  const request = options.request ?? REQUEST
  const retentionDays = options.retentionDays
  return {
    state,
    env: {
      packId: 'p',
      moduleId: 'm',
      machine,
      declarations,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      state,
      request,
      dataPlane: planeOf({
        request,
        ...(options.tombstones === undefined ? {} : { tombstones: options.tombstones }),
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
      ...(options.noIntegrity === true ? {} : { integrity }),
      now: options.now ?? NOW,
      ...(retentionDays === undefined ? {} : { retentionDays }),
      permissions: options.permissions ?? ['state.write.m'],
      authorizedLevel: options.level ?? 'B',
      facts: new Set(options.facts ?? ['always']),
      evaluable: new Set(['always', 'direct_request']),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.stateObserver === undefined ? {} : { stateObserver: options.stateObserver }),
      blocked: options.blocked ?? (() => undefined),
    },
  }
}

const machineFile = (state: MapState): string | undefined =>
  state.names().find((name) => name.startsWith(`state-${machineStateName('bond')}-`) && !name.endsWith('-index'))

test('没存过就是初始状态；迁移执行后写机器状态，来源标签是 machine:<id>', () => {
  const machine = machineOf({
    transitions: [
      {
        id: 'ab',
        from: 'a',
        to: 'b',
        actions: [{ type: 'set', state: 'mood', value: 'tired' }],
      },
    ],
  })
  const { env, state } = envOf({ machine })
  const result = executeMachine(env)
  assert.equal(result.kind, 'clean', result.text)
  assert.equal(result.state, 'b')
  assert.deepEqual(result.transitions.map((item) => [item.transitionId, item.status]), [['ab', 'executed']])
  assert.equal(result.values['mood'], 'tired')
  const file = machineFile(state)
  assert.ok(file !== undefined)
  assert.ok(state.sourcesOf(file).includes('machine:bond'))
  // 没有影子文件：机器状态就是 #52 的 state-machine.bond-* 存档。
  assert.ok(state.names().some((name) => name.startsWith('state-mood-')))
})

test('坏存档 fail-closed：非法状态与坏封装都拒绝，不静默退回初始状态、不写', () => {
  const machine = machineOf()
  const declaration = machineStateDeclaration(machine)
  const key = stateScopeKey(REQUEST)
  const name = stateValueName(declaration.name, key)

  const invalidState = new MapState()
  const first = envOf({ machine, state: invalidState })
  // 先写一份合法存档，再把值改成不在状态集合里的状态（保持封装形状）。
  executeMachine(first.env)
  const raw = invalidState.data.get(name) as Record<string, unknown>
  const payload = raw['value'] as Record<string, unknown>
  invalidState.data.set(name, { ...raw, value: { ...payload, value: 'enemy' } })
  const writesBefore = invalidState.writes.length
  const result = executeMachine(envOf({ machine, state: invalidState, noIntegrity: true }).env)
  assert.equal(result.kind, 'failed')
  assert.match(result.text, /不会静默退回/)
  assert.equal(invalidState.writes.length, writesBefore)

  const badEnvelope = new MapState()
  badEnvelope.data.set(name, { version: 99 })
  const bad = executeMachine(envOf({ machine, state: badEnvelope }).env)
  assert.equal(bad.kind, 'failed')
  assert.match(bad.text, /坏档整份拒绝/)
  assert.equal(badEnvelope.writes.length, 0)
})

test('墓碑：机器停在初始状态只读并说明；面板删除要先确认', () => {
  const machine = machineOf()
  const tombstones = new Set<string>()
  const state = new MapState()
  const written = executeMachine(envOf({ machine, state, tombstones }).env)
  assert.equal(written.state, 'b')
  // 删除机器状态：写墓碑。
  const binding: StateBinding = {
    moduleId: 'm',
    declaration: machineStateDeclaration(machine),
    machine: { id: 'bond', initial: 'a', states: ['a', 'b'] },
  }
  const env = panelEnv({ state, bindings: [binding], tombstones })
  const refused = invokeStatePanel(env, 'delete', [
    { module: 'm', name: 'machine.bond', scope: REQUEST },
  ]) as { deleted: number; refused: string[] }
  assert.equal(refused.deleted, 0)
  assert.match(refused.refused.join('\n'), /confirmMachine/)
  const deleted = invokeStatePanel(env, 'delete', [
    { module: 'm', name: 'machine.bond', scope: REQUEST, confirmMachine: true },
  ]) as { deleted: number; machineWarnings: string[] }
  assert.equal(deleted.deleted, 1)
  assert.match(deleted.machineWarnings.join('\n'), /墓碑/)

  // 删除后列表如实标不可见，而不是把默认值当成当前值。
  const listedAfter = invokeStatePanel(env, 'list', [{ scope: REQUEST }]) as {
    states: Array<{ name: string; visible: boolean; reason?: string }>
  }
  const rowAfter = listedAfter.states.find((item) => item.name === 'machine.bond')
  assert.equal(rowAfter?.visible, false)
  assert.match(rowAfter?.reason ?? '', /删除|墓碑/)

  const after = executeMachine(envOf({ machine, state, tombstones }).env)
  assert.equal(after.kind, 'skipped')
  assert.equal(after.readOnly, true)
  assert.equal(after.state, 'a')
  assert.match(after.text, /不可见|墓碑|删除/)
  assert.deepEqual(after.transitions, [])
})

test('面板绕过：set/reset 被机器归属判据拒绝，list 行如实标不可写', () => {
  const machine = machineOf()
  const state = new MapState()
  const binding: StateBinding = {
    moduleId: 'm',
    declaration: machineStateDeclaration(machine),
    machine: { id: 'bond', initial: 'a', states: ['a', 'b'] },
  }
  const env = panelEnv({ state, bindings: [binding] })
  const listed = invokeStatePanel(env, 'list', [{ scope: REQUEST }]) as {
    states: Array<{
      name: string
      writable: boolean
      writableReason?: string
      machine?: { id: string; initial: string; deleteHint: string }
    }>
  }
  const row = listed.states.find((item) => item.name === 'machine.bond')
  assert.ok(row !== undefined)
  assert.equal(row.writable, false)
  assert.equal(row.machine?.id, 'bond')
  assert.match(row.writableReason ?? '', /机器/)
  assert.match(row.machine?.deleteHint ?? '', /confirmMachine/)

  assert.throws(
    () => invokeStatePanel(env, 'set', [{ module: 'm', name: 'machine.bond', value: 'b', scope: REQUEST }]),
    /机器状态/,
  )
  assert.throws(
    () => invokeStatePanel(env, 'reset', [{ module: 'm', name: 'machine.bond', scope: REQUEST }]),
    /不能从面板重置/,
  )
})

test('跨会话与跨人隔离：机器状态按 #52 作用域各存一份', () => {
  const machine = machineOf()
  const state = new MapState()
  const first = executeMachine(envOf({ machine, state }).env)
  assert.equal(first.state, 'b')

  const otherSession = executeMachine(
    envOf({ machine, state, request: { ...REQUEST, session: 's2' } }).env,
  )
  assert.equal(otherSession.transitions[0]?.from, 'a')
  assert.equal(otherSession.state, 'b')

  const otherPerson = executeMachine(
    envOf({
      machine,
      state,
      request: { pack: 'p', location: { kind: 'private', id: 'u-b' }, session: 's1', subject: 'u-b' },
    }).env,
  )
  assert.equal(otherPerson.transitions[0]?.from, 'a')
})

test('成环到上限：循环判据与传播上限都确定', () => {
  const cycleMachine = machineOf({
    transitions: [
      { id: 'ab', from: 'a', to: 'b' },
      { id: 'ba', from: 'b', to: 'a' },
    ],
  })
  const cycle = executeMachine(envOf({ machine: cycleMachine }).env)
  assert.equal(cycle.kind, 'stopped')
  assert.equal(cycle.stopReason, 'cycle')
  assert.equal(cycle.transitions.length, 2)

  const chain = machineOf({
    initial: 'a',
    states: ['a', 'b', 'c', 'd'],
    transitions: [
      { id: 'ab', from: 'a', to: 'b' },
      { id: 'bc', from: 'b', to: 'c' },
      { id: 'cd', from: 'c', to: 'd' },
    ],
  })
  const limited = executeMachine(
    envOf({ machine: chain, limits: { maxRounds: 2, maxSteps: 32, maxActions: 64 } }).env,
  )
  assert.equal(limited.kind, 'stopped')
  assert.equal(limited.stopReason, 'propagation_limit')
  assert.equal(limited.transitions.length, 2)
  assert.equal(limited.state, 'c')
})

test('并发交错：每步前重读存档，from 不符就跳过且绝不写', () => {
  const machine = machineOf()
  const declaration = machineStateDeclaration(machine)
  const state = new MapState()
  // 先把机器状态写成 b：计划从 b 开始就没有交错。这里要的是「计划后、执行前被改」。
  const initial = executeMachine(envOf({ machine, state }).env)
  assert.equal(initial.state, 'b')
  // 把存档改回 a，并在「快照读之后、步骤重读之前」改成 b。
  const key = stateScopeKey(REQUEST)
  const name = stateValueName(declaration.name, key)
  const raw = state.data.get(name) as Record<string, unknown>
  const payload = raw['value'] as Record<string, unknown>
  state.data.set(name, { ...raw, value: { ...payload, value: 'a' } })
  // 读序：1 = 初始存档读；2 = 快照读；3 = 步骤前重读。第 2 次读之后改成 b。
  state.race = { prefix: `state-${declaration.name}-`, afterRead: 2, mutate: raw }
  const writesBefore = state.writes.length
  const result = executeMachine(envOf({ machine, state, noIntegrity: true }).env)
  assert.equal(result.transitions[0]?.status, 'skipped')
  assert.match(result.transitions[0]?.reason ?? '', /from a 不符/)
  assert.equal(result.state, 'a')
  assert.equal(state.writes.length, writesBefore)
})

test('部分成功：动作先写、机器状态最后；中途写失败不前进状态且如实报告', () => {
  const machine = machineOf(
    {
      transitions: [
        {
          id: 'ab',
          from: 'a',
          to: 'b',
          actions: [
            { type: 'set', state: 'mood', value: 'tired' },
            { type: 'set', state: 'energy', value: 10 },
          ],
        },
      ],
    },
    [declaration()],
  )
  const state = new MapState()
  state.failOnWrite = 2
  const declarations = [moodDeclaration(), declaration(), machineStateDeclaration(machine)]
  const result = executeMachine(envOf({ machine, declarations, state }).env)
  assert.equal(result.kind, 'failed')
  assert.equal(result.state, 'a')
  assert.equal(machineFile(state), undefined)
  // 第一个动作已生效：部分成功不谎报整体成功，也不回滚。
  const moodFile = state.names().find((name) => name.startsWith('state-mood-'))
  assert.ok(moodFile !== undefined)
})

test('权限不足：迁移被跳过并给原因，机器状态不写', () => {
  const { env, state } = envOf({ permissions: [] })
  const result = executeMachine(env)
  assert.equal(result.kind, 'skipped')
  assert.equal(result.transitions[0]?.status, 'skipped')
  assert.match(result.transitions[0]?.reason ?? '', /未授权/)
  assert.equal(machineFile(state), undefined)
})

test('包级与缺轴：自动迁移都不写，机器只读并说明', () => {
  const packLevel = machineOf({ scope: ['pack'] })
  const packResult = executeMachine(envOf({ machine: packLevel }).env)
  assert.equal(packResult.kind, 'skipped')
  assert.equal(packResult.readOnly, true)
  assert.match(packResult.text, /包级范围只读/)

  const { env, state } = envOf({ request: { pack: 'p' } })
  const missing = executeMachine(env)
  assert.equal(missing.kind, 'skipped')
  assert.equal(missing.readOnly, true)
  assert.match(missing.text, /缺少声明的轴/)
  assert.equal(machineFile(state), undefined)
})

test('旧存档一次性迁移：写回规范值并带回执，第二次不再迁移', () => {
  const machine = machineOf()
  const declaration = machineStateDeclaration(machine)
  const state = new MapState()
  const { env } = envOf({ machine, state })
  // 先造一份合法存档，再把值换成旧格式 {state: 'b'}（完整性关闭的独立环境）。
  executeMachine(env)
  const key = stateScopeKey(REQUEST)
  const name = stateValueName(declaration.name, key)
  const raw = state.data.get(name) as Record<string, unknown>
  const payload = raw['value'] as Record<string, unknown>
  state.data.set(name, { ...raw, value: { ...payload, value: { state: 'b' } } })

  const noIntegrity: MachineExecutionEnv = {
    ...envOf({ machine, state }).env,
    integrity: undefined,
  }
  const migrated = executeMachine(noIntegrity)
  assert.equal(migrated.kind, 'clean', migrated.text)
  assert.match(migrated.text, /一次性迁移/)
  assert.equal(migrated.state, 'b')
  const migratedAgain = executeMachine(noIntegrity)
  assert.doesNotMatch(migratedAgain.text, /一次性迁移/)
  assert.equal(migratedAgain.state, 'b')
})

test('数据面：机器状态进导出段、审计、保留期与清理；包级导出要 confirmPack', () => {
  const machine = machineOf()
  const state = new MapState()
  const audits: AuditRecord[] = []
  const binding: StateBinding = {
    moduleId: 'm',
    declaration: machineStateDeclaration(machine),
    machine: { id: 'bond', initial: 'a', states: ['a', 'b'] },
  }
  const env = panelEnv({ state, bindings: [binding], audits, retentionDays: 1 })
  executeMachine(envOf({ machine, state, retentionDays: 1 }).env)

  const exported = invokeStatePanel(env, 'export', [{ scope: REQUEST }]) as {
    manifest: { sections: Array<{ name: string; count: number }> }
    states: Array<{ name: string; value: unknown }>
  }
  assert.deepEqual(
    exported.manifest.sections.map((item) => item.name),
    ['m:machine.bond'],
  )
  assert.equal(exported.states[0]?.value, 'b')
  assert.equal(audits.length, 1)

  // 保留期之后：读与导出都不可见，sweep 才真的删并单独报机器条数。
  const later = panelEnv({
    state,
    bindings: [binding],
    now: () => NOW + 2 * DAY,
    retentionDays: 1,
  })
  const hidden = invokeStatePanel(later, 'export', [{ scope: REQUEST }]) as { states: unknown[] }
  assert.equal(hidden.states.length, 0)
  const swept = invokeStatePanel(later, 'sweep', [{ scope: REQUEST }]) as {
    removed: number
    machineRemoved: number
  }
  assert.equal(swept.machineRemoved, 1)

  // 包级导出：没有 confirmPack 就拒绝。
  assert.throws(() => invokeStatePanel(env, 'export', [{}]), /confirmPack/)
})

/* ── 面板夹具 ─────────────────────────────────────────────────── */

function panelEnv(over: {
  state: MapState
  bindings: readonly StateBinding[]
  tombstones?: Set<string>
  audits?: Array<{
    readonly scope: ScopeDescriptor
    readonly sections: readonly { readonly name: string; readonly count: number }[]
    readonly confirmedPack: boolean
    readonly operator: string
  }>
  now?: () => number
  retentionDays?: number
}): StatePanelEnvironment {
  return {
    packId: 'p',
    bindings: over.bindings,
    now: over.now ?? (() => NOW),
    writeBlocked: () => undefined,
    moduleBlocked: () => undefined,
    stateFor: () => over.state,
    dataPlane: (scope) =>
      planeOf({
        request: scope,
        now: over.now?.() ?? NOW,
        ...(over.tombstones === undefined ? {} : { tombstones: over.tombstones }),
        ...(over.audits === undefined ? {} : { audits: over.audits }),
      }),
    integrity,
    ...(over.retentionDays === undefined ? {} : { retentionDays: over.retentionDays }),
  }
}

test('面板 id 稳定：状态机状态仍走同一个 state 面板', () => {
  assert.equal(STATE_PANEL, 'state')
})


test('状态机迁移里的动作也通知 after-state 观察口（审查 M29）', () => {
  const notices: Parameters<StateWriteObserver>[0][] = []
  const machine = machineOf({
    transitions: [
      { id: 'ab', from: 'a', to: 'b', actions: [{ type: 'set', state: 'mood', value: 'tired' }] },
    ],
  })
  const { env } = envOf({ machine, stateObserver: (notice) => notices.push(notice) })
  const result = executeMachine(env)
  assert.equal(result.kind, 'clean', result.text)
  assert.ok(
    notices.some((notice) => notice.declaration.name === 'mood' && notice.value === 'tired'),
    `迁移里的状态写入要通知观察口：${JSON.stringify(notices.map((item) => item.declaration.name))}`,
  )
})

test('机器状态没写权：整条迁移不跑，迁移动作也不先执行（审查 L17）', () => {
  const machine = machineOf({
    transitions: [
      { id: 'ab', from: 'a', to: 'b', actions: [{ type: 'expression', text: '不该说' }] },
    ],
  })
  // 只给表达权限：动作本身能跑，但机器状态的写权限不在。
  const { env, state } = envOf({ machine, permissions: ['prompt.inject.m'] })
  const result = executeMachine(env)
  assert.equal(result.kind, 'skipped')
  assert.deepEqual(result.expressions, [], '没写权就整条不跑，不先执行动作')
  assert.deepEqual(result.steps, [])
  assert.equal(result.state, 'a')
  assert.equal(machineFile(state), undefined, '机器状态不写')
})
