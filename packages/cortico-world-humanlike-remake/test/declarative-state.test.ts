/**
 * 声明式状态（#52）：按 #48 五词作用域存取、跨会话隔离、群聊/工作裁剪、
 * 删除后不可检索、导出范围、坏档、保留期、面板读写与不落明文密钥。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decideScope,
  formatScope,
  readStateDeclaration,
  type ScopeAction,
  type ScopeDecision,
  type ScopeDescriptor,
  type ScopeScene,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import {
  DeclarativeStateStore,
  STATE_PANEL,
  invokeStatePanel,
  stateIndexName,
  stateScopeKey,
  stateValueName,
  type StatePanelEnvironment,
} from '../src/declarative-state.ts'
import type { DataPlanePort } from '../src/data-plane.ts'
import { RecordIntegrity } from '../src/integrity.ts'
import type { ImplementationState } from '../src/state.ts'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-20T00:00:00Z')

/** 内存状态：与 ModuleStateStore 同一个接口；文件内容按对象保存。 */
class MapState implements ImplementationState {
  readonly data = new Map<string, unknown>()
  read(name: string): unknown {
    const value = this.data.get(name)
    return value === undefined ? undefined : structuredClone(value)
  }
  write(name: string, value: unknown): void {
    this.data.set(name, structuredClone(value))
  }
  remove(name: string): void {
    this.data.delete(name)
  }
  names(): string[] {
    return [...this.data.keys()].sort()
  }
}

const declaration = (over: Record<string, unknown> = {}): StateDeclaration => {
  const result = readStateDeclaration(
    { name: 'energy', type: 'number', default: 50, min: 0, max: 100, ...over },
    new Set(),
    'state[0]',
  )
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.declaration!
}

const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'host-secret' })

interface AuditRecord {
  readonly scope: ScopeDescriptor
  readonly sections: readonly { readonly name: string; readonly count: number }[]
  readonly confirmedPack: boolean
  readonly operator: string
}

interface PlaneOptions {
  readonly request: ScopeDescriptor
  readonly tombstones?: Set<string>
  readonly audits?: AuditRecord[]
  readonly workScene?: boolean
  readonly scene?: ScopeScene
  readonly speakers?: ReadonlySet<string>
  readonly now?: number
  /** true = 墓碑写失败：commit 把它折进 refusals 而不抛。 */
  readonly tombstoneFailure?: boolean
}

/** 假数据面：判定仍调用共享包 decideScope，不另写规则。 */
function planeOf(options: PlaneOptions): DataPlanePort {
  const tombstones = options.tombstones ?? new Set<string>()
  const now = options.now ?? NOW
  const speakers = options.speakers ?? new Set<string>(
    options.request.subject === undefined ? [] : [options.request.subject],
  )
  return {
    packId: options.request.pack,
    operator: options.request.subject ?? 'panel',
    decide(
      request: ScopeDescriptor,
      data: ScopeDescriptor,
      action: ScopeAction,
      extra,
    ): ScopeDecision {
      return decideScope(data, request, {
        action,
        now,
        ...(extra?.dataAt === undefined ? {} : { dataAt: extra.dataAt }),
        ...(extra?.retentionDays === undefined ? {} : { retentionDays: extra.retentionDays }),
        ...(extra?.packLevel === true ? { packLevel: true } : {}),
        ...(extra?.tombstone !== undefined && tombstones.has(extra.tombstone.id)
          ? { tombstoned: true }
          : {}),
        ...(options.workScene === true ? { workScene: true } : {}),
        speakers,
        scene: options.scene ?? 'default',
        plane: 'management',
      })
    },
    deletion: {
      onDelete: (request) => {
        if (options.tombstoneFailure === true) {
          return {
            tombstones: 0,
            receipts: 0,
            proactiveQueue: 0,
            proactiveHistory: 0,
            refusals: ['墓碑：抑制表不可写'],
          }
        }
        for (const record of request.records) tombstones.add(record.id)
        return {
          tombstones: request.records.length,
          receipts: 0,
          proactiveQueue: 0,
          proactiveHistory: 0,
          refusals: [],
        }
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

const groupRequest = (): ScopeDescriptor => ({
  pack: 'p',
  location: { kind: 'group', id: 'g1' },
  session: 's1',
  subject: 'u-a',
})

const storeFor = (options: {
  declarations: readonly StateDeclaration[]
  request: ScopeDescriptor
  state: MapState
  now?: number
  tombstones?: Set<string>
  workScene?: boolean
  moduleId?: string
  allowPackLevel?: boolean
  tombstoneFailure?: boolean
}): DeclarativeStateStore =>
  new DeclarativeStateStore({
    packId: 'p',
    moduleId: options.moduleId ?? 'm',
    declarations: options.declarations,
    state: options.state,
    request: options.request,
    dataPlane: planeOf({
      request: options.request,
      now: options.now ?? NOW,
      ...(options.tombstones === undefined ? {} : { tombstones: options.tombstones }),
      ...(options.workScene === true ? { workScene: true } : {}),
      ...(options.tombstoneFailure === true ? { tombstoneFailure: true } : {}),
    }),
    integrity,
    now: options.now ?? NOW,
    sources: ['test'],
    ...(options.allowPackLevel === undefined ? {} : { allowPackLevel: options.allowPackLevel }),
  })

test('默认值与范围：没存值给默认；越界值读取时夹取', () => {
  const energy = declaration()
  const state = new MapState()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state })
  assert.deepEqual(store.read(energy), {
    value: 50,
    usedDefault: true,
    visible: true,
    scope: groupRequest(),
  })
  // 直接写 120 是合法的存档内容（写路径由面板夹取）；读路径再按 reads 规则夹到 100。
  store.write(energy, 120)
  const clamped = store.read(energy)
  assert.equal(clamped.value, 100)
  assert.equal(clamped.usedDefault, false)

  const mood = declaration({
    name: 'mood',
    type: 'enum',
    default: 'calm',
    min: undefined,
    max: undefined,
    values: ['calm', 'tired'],
  })
  const moodStore = storeFor({ declarations: [mood], request: groupRequest(), state })
  moodStore.write(mood, 'tired')
  assert.equal(moodStore.read(mood).value, 'tired')
})

test('按作用域存取：跨会话、跨人隔离；文件名不拼作用域 id', () => {
  const energy = declaration()
  const state = new MapState()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state })
  store.write(energy, 66)

  assert.equal(store.read(energy).value, 66)
  const otherSession = storeFor({
    declarations: [energy],
    request: { ...groupRequest(), session: 's2' },
    state,
  })
  assert.equal(otherSession.read(energy).value, 50)
  assert.equal(otherSession.read(energy).usedDefault, true)

  const otherPerson = storeFor({
    declarations: [energy],
    request: { ...groupRequest(), subject: 'u-b' },
    state,
  })
  assert.equal(otherPerson.read(energy).value, 50)

  // 契约硬约束：状态文件名不得直接拼作用域 id。
  for (const name of state.names()) {
    assert.doesNotMatch(name, /g1|s1|u-a/)
  }
  // 原始作用域只作为值里的字段保存。
  const raw = JSON.stringify([...state.data.values()])
  assert.match(raw, /"id":"g1"/)
})

test('群聊与工作场景裁剪：按人/私聊状态在 work 场景不可见，群级可见', () => {
  const person = declaration({ name: 'trust' })
  const groupLevel = declaration({ name: 'moodboard', scope: ['pack', 'group'] })
  const state = new MapState()
  const request = groupRequest()
  const normal = storeFor({ declarations: [person, groupLevel], request, state })
  normal.write(person, 80)
  normal.write(groupLevel, 3)

  const work = storeFor({
    declarations: [person, groupLevel],
    request,
    state,
    workScene: true,
  })
  const workPerson = work.read(person)
  assert.equal(workPerson.visible, false)
  assert.equal(workPerson.value, person.default)
  assert.equal(work.read(groupLevel).value, 3)
})

test('删除：先记墓碑；从备份导回后仍不可检索', () => {
  const energy = declaration()
  const state = new MapState()
  const tombstones = new Set<string>()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state, tombstones })
  store.write(energy, 77)
  const key = stateScopeKey(groupRequest())
  const backup = state.read(stateValueName('energy', key))
  const entry = store.readIndex(energy)[0]!
  const result = store.remove(energy, entry)
  assert.equal(result.removed, true)
  assert.equal(tombstones.size, 1)
  assert.equal(state.read(stateValueName('energy', key)), undefined)

  // 模拟旧备份被导回：值文件回来了，墓碑压制它。
  state.write(stateValueName('energy', key), backup)
  const read = store.read(energy)
  assert.equal(read.visible, false)
  assert.equal(read.value, energy.default)
  assert.match(read.reason ?? '', /删除|墓碑/)
  assert.deepEqual(store.entries(energy), [])
})

test('导出范围：只导出请求范围可见的条目，并记审计', () => {
  const energy = declaration()
  const state = new MapState()
  const audits: AuditRecord[] = []
  const request = groupRequest()
  const planeOptions = { request, tombstones: new Set<string>(), audits }
  const store = new DeclarativeStateStore({
    packId: 'p',
    moduleId: 'm',
    declarations: [energy],
    state,
    request,
    dataPlane: planeOf(planeOptions),
    integrity,
    now: NOW,
    sources: ['test'],
  })
  store.write(energy, 10)
  const other = new DeclarativeStateStore({
    packId: 'p',
    moduleId: 'm',
    declarations: [energy],
    state,
    request: { ...request, session: 's2' },
    dataPlane: planeOf({ ...planeOptions, request: { ...request, session: 's2' } }),
    integrity,
    now: NOW,
  })
  other.write(energy, 20)

  const exported = store.exportAll()
  assert.equal(exported.length, 1)
  assert.equal(exported[0]?.value, 10)

  // 面板导出：清单只含范围内条目，审计记录同一次导出。
  const panel = panelEnv({ state, audits, request })
  const result = invokeStatePanel(panel, 'export', [{ scope: request }]) as {
    manifest: { sections: Array<{ name: string; count: number }>; operatorPack: string }
    states: Array<{ value: unknown }>
  }
  assert.equal(result.states.length, 1)
  assert.deepEqual(
    result.manifest.sections.map((section) => ({ name: section.name, count: section.count })),
    [{ name: 'm:energy', count: 1 }],
  )
  assert.equal(result.manifest.operatorPack, 'p')
  assert.equal(audits.length, 1)
  assert.equal(audits[0]?.confirmedPack, false)
})

test('坏档：坏索引、坏封装、坏签名都拒绝，不当成空值', () => {
  const energy = declaration()
  const state = new MapState()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state })

  state.write(stateIndexName('energy'), 'not-an-object')
  assert.throws(() => store.readIndex(energy), /状态存档不可用/)

  state.remove(stateIndexName('energy'))
  store.write(energy, 5)
  const key = stateScopeKey(groupRequest())
  const name = stateValueName('energy', key)
  const good = state.read(name)

  state.write(name, { version: 99 })
  assert.throws(() => store.read(energy), /状态存档不可用/)

  state.write(name, good)
  const tampered = structuredClone(good) as Record<string, unknown>
  const payload = tampered['value'] as Record<string, unknown>
  tampered['value'] = { ...payload, value: 999 }
  state.write(name, tampered)
  assert.throws(() => store.read(energy), /签名不符/)

  const index = state.read(stateIndexName('energy')) as Record<string, unknown>
  state.write(stateIndexName('energy'), { ...index, entries: [] })
  assert.throws(() => store.readIndex(energy), /签名不符/)
})

test('保留期：读与导出隐藏过期条目，sweep 才真的删', () => {
  const energy = declaration({ retentionDays: 1 })
  const state = new MapState()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state })
  store.write(energy, 9)

  const later = storeFor({
    declarations: [energy],
    request: groupRequest(),
    state,
    now: NOW + 2 * DAY,
  })
  const read = later.read(energy)
  assert.equal(read.visible, false)
  assert.equal(read.value, energy.default)
  assert.deepEqual(later.entries(energy), [])
  assert.deepEqual(later.exportAll(), [])
  // 没有 sweep 之前，文件仍在盘上。
  assert.notEqual(state.read(stateValueName('energy', stateScopeKey(groupRequest()))), undefined)

  assert.equal(later.sweep(), 1)
  assert.equal(state.read(stateValueName('energy', stateScopeKey(groupRequest()))), undefined)
  assert.deepEqual(later.readIndex(energy), [])
})

function panelEnv(over: {
  state: MapState
  request?: ScopeDescriptor
  audits?: AuditRecord[]
  tombstones?: Set<string>
  writeBlocked?: () => string | undefined
  moduleBlocked?: (moduleId: string) => string | undefined
  declarations?: readonly StateDeclaration[]
  now?: () => number
}): StatePanelEnvironment {
  const declarations = over.declarations ?? [declaration()]
  const request = over.request ?? groupRequest()
  return {
    packId: 'p',
    bindings: declarations.map((item) => ({ moduleId: 'm', declaration: item })),
    now: over.now ?? (() => NOW),
    writeBlocked: over.writeBlocked ?? (() => undefined),
    moduleBlocked: over.moduleBlocked ?? (() => undefined),
    stateFor: () => over.state,
    dataPlane: (scope) =>
      planeOf({
        request: scope,
        now: over.now?.() ?? NOW,
        ...(over.tombstones === undefined ? {} : { tombstones: over.tombstones }),
        ...(over.audits === undefined ? {} : { audits: over.audits }),
      }),
    integrity,
    retentionDays: 30,
  }
}

test('面板：列表显示声明；写要过写权/停用判据；包级范围默认只读', () => {
  const energy = declaration()
  const state = new MapState()
  const env = panelEnv({ state, declarations: [energy] })
  const listed = invokeStatePanel(env, 'list', [{ scope: groupRequest() }]) as {
    states: Array<{ module: string; name: string; value: unknown; writable: boolean }>
  }
  assert.equal(listed.states.length, 1)
  assert.equal(listed.states[0]?.name, 'energy')
  assert.equal(listed.states[0]?.value, 50)
  assert.equal(listed.states[0]?.writable, true)

  // 包级范围只读：要确认才能写/删/导出。
  assert.throws(
    () => invokeStatePanel(env, 'set', [{ module: 'm', name: 'energy', value: 10 }]),
    /包级范围只读/,
  )
  assert.throws(() => invokeStatePanel(env, 'export', [{}]), /包级导出必须二次确认/)

  const written = invokeStatePanel(env, 'set', [
    { module: 'm', name: 'energy', value: 130, scope: groupRequest() },
  ]) as { value: number; note?: string; scope: ScopeDescriptor }
  assert.equal(written.value, 100)
  assert.match(written.note ?? '', /夹到 100/)
  assert.equal(formatScope(written.scope), formatScope(groupRequest()))

  // 停用的模块：只读列表可用，写被拒。
  const disabled = panelEnv({
    state,
    declarations: [energy],
    moduleBlocked: () => '模块 m 已停用',
  })
  assert.doesNotThrow(() => invokeStatePanel(disabled, 'list', [{ scope: groupRequest() }]))
  assert.throws(
    () => invokeStatePanel(disabled, 'set', [{ module: 'm', name: 'energy', value: 1, scope: groupRequest() }]),
    /已停用/,
  )
  // 写权不在本世界：写被拒。
  const readOnly = panelEnv({ state, declarations: [energy], writeBlocked: () => '只读：另一个世界持有写权' })
  assert.throws(
    () => invokeStatePanel(readOnly, 'set', [{ module: 'm', name: 'energy', value: 1, scope: groupRequest() }]),
    /只读/,
  )
  // panel: false：面板不能调整。
  const hidden = declaration({ name: 'hidden', panel: false })
  const hiddenEnv = panelEnv({ state, declarations: [hidden] })
  assert.throws(
    () => invokeStatePanel(hiddenEnv, 'set', [{ module: 'm', name: 'hidden', value: 1, scope: groupRequest() }]),
    /不在面板显示/,
  )
})

test('面板：reset 与 delete 走墓碑；all 需要明确选择', () => {
  const energy = declaration()
  const state = new MapState()
  const tombstones = new Set<string>()
  const env = panelEnv({ state, declarations: [energy], tombstones })
  invokeStatePanel(env, 'set', [{ module: 'm', name: 'energy', value: 3, scope: groupRequest() }])
  const reset = invokeStatePanel(env, 'reset', [{ module: 'm', name: 'energy', scope: groupRequest() }]) as {
    removed: boolean
  }
  assert.equal(reset.removed, true)
  assert.equal(tombstones.size, 1)

  // 删除是永久的：同一范围再写会被墓碑压制（防备份复活），不是静默覆盖。
  assert.throws(
    () =>
      invokeStatePanel(env, 'set', [
        { module: 'm', name: 'energy', value: 4, scope: groupRequest() },
      ]),
    /墓碑|删除/,
  )
  // 另一个会话不受影响：可以写、可以删。
  const second = { ...groupRequest(), session: 's2' }
  invokeStatePanel(env, 'set', [{ module: 'm', name: 'energy', value: 4, scope: second }])
  assert.throws(() => invokeStatePanel(env, 'delete', [{}]), /module \+ name|all/)
  const deleted = invokeStatePanel(env, 'delete', [{ all: true, scope: second }]) as {
    deleted: number
  }
  assert.equal(deleted.deleted, 1)
})

test('不落明文密钥：状态文件里没有宿主 secret、环境变量或完整性密钥', () => {
  const secret = 'sk-test-do-not-store-0123456789'
  process.env.HUMANLIKE_TEST_SECRET = secret
  try {
    const energy = declaration()
    const state = new MapState()
    const store = storeFor({ declarations: [energy], request: groupRequest(), state })
    store.write(energy, 42)
    const raw = JSON.stringify([...state.data.entries()])
    assert.doesNotMatch(raw, new RegExp(secret))
    // 完整性密钥的十六进制形式也不该出现（这里密钥是 32 个 0x07）。
    assert.doesNotMatch(raw, new RegExp(Buffer.alloc(32, 7).toString('hex')))
  } finally {
    delete process.env.HUMANLIKE_TEST_SECRET
  }
})

test('面板 id 是稳定字面量：webUi 声明与浏览器端产物共用', () => {
  assert.equal(STATE_PANEL, 'state')
})

test('sweep 按作用域：别的会话与未确认的包级条目不清，也不抛错、不留悬空索引', () => {
  const energy = declaration({ retentionDays: 1 })
  const state = new MapState()
  const s1 = groupRequest()
  const s2 = { ...groupRequest(), session: 's2' }
  storeFor({ declarations: [energy], request: s1, state }).write(energy, 1)
  storeFor({ declarations: [energy], request: s2, state }).write(energy, 2)
  const packScope: ScopeDescriptor = { pack: 'p' }
  const globalNote = declaration({ name: 'global_note', scope: ['pack'], retentionDays: 1 })
  storeFor({ declarations: [globalNote], request: packScope, state, allowPackLevel: true }).write(globalNote, 3)

  const later = storeFor({ declarations: [energy], request: s1, state, now: NOW + 2 * DAY })
  assert.equal(later.sweep(), 1, '只清本会话那一条')
  assert.equal(state.read(stateValueName('energy', stateScopeKey(s1))), undefined)
  assert.notEqual(state.read(stateValueName('energy', stateScopeKey(s2))), undefined, '别的会话留着')
  assert.notEqual(state.read(stateValueName('global_note', stateScopeKey(packScope))), undefined, '包级留着')
  // 索引与值仍一致：换个会话读不抛「索引指向的状态文件不存在」。
  const other = storeFor({ declarations: [energy], request: s2, state, now: NOW + 2 * DAY })
  assert.deepEqual(other.entries(energy), [])
  assert.equal(other.readIndex(energy).length, 1, 's2 的索引条目还在')
  const confirmed = storeFor({
    declarations: [globalNote],
    request: packScope,
    state,
    now: NOW + 2 * DAY,
    allowPackLevel: true,
  })
  assert.equal(confirmed.sweep(), 1, '显式确认后才清包级条目')
  assert.equal(state.read(stateValueName('global_note', stateScopeKey(packScope))), undefined)
})


test('墓碑没记下就不删值：宁可留着可再试（审查 H27）', () => {
  const energy = declaration()
  const state = new MapState()
  const store = storeFor({
    declarations: [energy],
    request: groupRequest(),
    state,
    tombstoneFailure: true,
  })
  store.write(energy, 77)
  const key = stateScopeKey(groupRequest())
  const entry = store.readIndex(energy)[0]!
  const result = store.remove(energy, entry)
  assert.equal(result.removed, false)
  assert.match(result.reason ?? '', /墓碑没记下/)
  assert.match(result.reason ?? '', /抑制表不可写/)
  assert.equal(state.read(stateValueName('energy', key)) !== undefined, true, '值必须还在')
  assert.equal(store.readIndex(energy).length, 1, '索引也不能清')
})


test('索引写失败时不删值：不留指向不存在文件的索引条目（审查 M38）', () => {
  class IndexFailState extends MapState {
    failIndex = false
    override write(name: string, value: unknown): void {
      if (this.failIndex && name === stateIndexName('energy')) throw new Error('模拟索引写失败')
      super.write(name, value)
    }
  }
  const energy = declaration()
  const state = new IndexFailState()
  const tombstones = new Set<string>()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state, tombstones })
  store.write(energy, 77)
  const entry = store.readIndex(energy)[0]!
  state.failIndex = true
  assert.throws(() => store.remove(energy, entry), /模拟索引写失败/)
  state.failIndex = false
  const key = stateScopeKey(groupRequest())
  assert.notEqual(state.read(stateValueName('energy', key)), undefined, '索引没摘成功就不该删值文件')
  assert.equal(store.readIndex(energy).length, 1, '索引条目与值文件都还在：没有悬空引用')
  assert.doesNotThrow(() => store.entries(energy))
})

test('列表与导出都带写入依据：rule/action 来源不丢（审查 L21）', () => {
  const energy = declaration()
  const state = new MapState()
  const store = storeFor({ declarations: [energy], request: groupRequest(), state })
  store.write(energy, 42, undefined, ['action:change', 'rule:say'])
  // 封装里的 sources 按字典序存：断言按同一口径。
  assert.deepEqual(store.exportAll()[0]?.sources, ['action:change', 'rule:say'])
})

test('没存过值的包级状态：窄范围里也算可读，不报假原因（审查 L18）', () => {
  const bond = declaration({ name: 'bond', scope: ['pack'] })
  const state = new MapState()
  const store = storeFor({
    declarations: [bond],
    request: groupRequest(),
    state,
    allowPackLevel: true,
  })
  const read = store.readArchive(bond)
  assert.equal(read.kind, 'missing')
  assert.equal(read.reason, undefined, '包级状态在窄范围里可读，不该给不可见的原因')
})
