/**
 * 模块事件总线（#57）的壳侧行为：
 *
 * - 真实包在假宿主上的投递：发送方工具发出事件，接收方模块的处理器走 #53 同一执行路径；
 * - 有效权限是交集：本次工具调用权限 ∩ 处理器模块权限，不是并集；
 * - 不登记新的待确认请求，不提升级别；
 * - 回执逐条记 emit/handle/drop/truncate；
 * - 跨包 / 跨会话 / 跨人不投递，循环与上限截断而不抛错，中止即停；
 * - 负载的来源范围对接收方不可见时整条丢弃；
 * - 总线是 World 实例级（两个实例互不影响）。
 *
 * 纯解释器与 schema 的语义在共享包 test/events.test.ts 里；这里只测壳多出来的部分。
 */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import {
  EVENT_HARD_LIMITS,
  decideScope,
  readStateDeclaration,
  type ModuleManifest,
  type ScopeDescriptor,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import type { DataPlanePort } from '../src/data-plane.ts'
import type { LoadedPack } from '../src/loader.ts'
import { ModuleEventBus, type ModuleEventEnv } from '../src/module-events.ts'
import { SESSION_A, askPrivate, authorizeAndExec, invokePanel } from './helpers/default-pack.ts'
import { packHarness, type PackHarness } from './helpers/pack-harness.ts'
import { tempDir, writePack } from './helpers/pack.ts'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const PACK = 'events-test'
const SENDER = 'sender'
const RECEIVER = 'receiver'
const REQUEST: ScopeDescriptor = {
  pack: PACK,
  location: { kind: 'private', id: 'u-a' },
  session: SESSION_A,
  subject: 'u-a',
}

interface ToolStateRow {
  readonly name: string
  readonly value: unknown
}

/** 经状态面板读回本会话的值：与用户看到的同一份读取路径。 */
async function stateRows(h: PackHarness, moduleId: string): Promise<Map<string, unknown>> {
  const invoke = h.world.webUi().invoke
  assert.ok(invoke !== undefined)
  const result = (await invoke('state', 'list', [{ module: moduleId, scope: REQUEST }])) as {
    states: ToolStateRow[]
  }
  return new Map(result.states.map((row) => [row.name, row.value] as const))
}

/** 写一个含发送方与接收方的真实包；senderPermissions 控制交集测试。 */
function writeEventsPack(
  h: PackHarness,
  options: { readonly senderPermissions?: readonly string[] } = {},
): void {
  const senderPermissions = options.senderPermissions ?? [
    'event.emit.sender',
    'state.write.sender',
    'state.write.receiver',
    'prompt.inject.receiver',
  ]
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    modules: [
      {
        id: SENDER,
        when: ['always'],
        inject: ['tool_receipt'],
        state: [{ name: 'mood', type: 'string', default: 'calm' }],
        events: {
          emit: [
            {
              name: 'sender.notice',
              fields: {
                note: { type: 'string', maxLength: 40, required: true },
                level: { type: 'number', min: 0, max: 10 },
              },
            },
          ],
        },
        tools: [
          {
            id: 'send',
            description: '发一条模块事件',
            permissions: [...senderPermissions],
            actions: [
              { type: 'emit', event: 'sender.notice', payload: { note: { state: 'mood' }, level: 3 } },
            ],
            result: '已发送',
          },
        ],
      },
      {
        id: RECEIVER,
        when: ['always'],
        inject: ['tool_receipt'],
        state: [
          { name: 'seen', type: 'string', default: '' },
          { name: 'count', type: 'number', default: 0, min: 0, max: 100 },
          { name: 'probe', type: 'string', default: '' },
        ],
        events: {
          on: [{ event: 'sender.notice', rules: ['record'] }],
        },
        rules: [
          {
            id: 'record',
            actions: [
              { type: 'set', state: 'seen', value: 'got' },
              { type: 'increase', state: 'count', by: 1 },
              { type: 'expression', text: '负载：{{event.note}}' },
            ],
          },
        ],
        tools: [
          {
            id: 'read',
            description: '接收方的授权载体',
            permissions: ['state.write.receiver', 'prompt.inject.receiver'],
            actions: [{ type: 'set', state: 'probe', value: 'read' }],
          },
        ],
      },
    ],
  })
}

async function eventsHarness(
  t: TestContext,
  options: { readonly senderPermissions?: readonly string[] } = {},
): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'module-events-',
    botDirPrefix: 'module-events-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
  })
  writeEventsPack(h, options)
  h.world.refresh()
  await askPrivate(h, '你好')
  return h
}

/* ── 真实包上的投递 ─────────────────────────────────────────────── */

test('事件投递：发送方工具发出，接收方处理器走 #53 路径写自己的状态', async (t) => {
  const h = await eventsHarness(t)
  // 两个模块都有 B 级工具：各自走一次待确认流程，模块才能挂载、处理器才有授权载体。
  await authorizeAndExec(h, RECEIVER, 'read', {})
  const { after } = await authorizeAndExec(h, SENDER, 'send', {})

  assert.ok(after.includes('事件链'), after)
  assert.ok(after.includes('处理 sender.notice → receiver'), after)
  assert.ok(after.includes('负载：calm'), after)

  const rows = await stateRows(h, RECEIVER)
  assert.equal(rows.get('seen'), 'got')
  assert.equal(rows.get('count'), 1)

  // 处理器不登记新的待确认请求：确认过的请求已消费，队列里没有新增。
  assert.deepEqual(await invokePanel(h, 'pending'), [])
})

test('事件授权：有效权限是交集，发送工具没声明的处理器权限一律不执行', async (t) => {
  const h = await eventsHarness(t, {
    // 故意漏掉 state.write.receiver：接收方模块声明了它，但本次调用没有。
    senderPermissions: ['event.emit.sender', 'state.write.sender', 'prompt.inject.receiver'],
  })
  await authorizeAndExec(h, RECEIVER, 'read', {})
  const { after } = await authorizeAndExec(h, SENDER, 'send', {})

  assert.ok(after.includes('未授权'), after)
  assert.ok(after.includes('state.write.receiver'), after)
  const rows = await stateRows(h, RECEIVER)
  assert.equal(rows.get('seen'), '')
  assert.equal(rows.get('count'), 0)
  assert.deepEqual(await invokePanel(h, 'pending'), [])
})

/* ── 总线单元：跨包 / 跨会话 / 跨人、循环、上限、中止、来源范围 ────── */

const stateOf = (raw: Record<string, unknown>): StateDeclaration => {
  const result = readStateDeclaration(raw, new Set(), 'state[0]')
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems))
  return result.declaration!
}

const moduleOf = (id: string, over: Partial<ModuleManifest> = {}): ModuleManifest => ({
  id,
  when: ['always'],
  unless: [],
  inject: ['tool_receipt'],
  prompt: `modules/${id}/prompt.md`,
  tools: [],
  ...over,
})

const packOf = (modules: readonly ModuleManifest[]): LoadedPack => ({
  dir: '/tmp/events-pack',
  playbook: {
    id: 'p1',
    version: '0.1.0',
    schemaVersion: 2,
    hostApi: 6,
    modules: modules.map((module) => `modules/${module.id}/module.yaml`),
  },
  modules,
  files: new Map(),
})

const scopeOf = (over: Partial<ScopeDescriptor> = {}): ScopeDescriptor => ({
  pack: 'p1',
  location: { kind: 'private', id: 'u1' },
  session: 's1',
  subject: 'u1',
  ...over,
})

const dataPlaneOf = (request: ScopeDescriptor): DataPlanePort => ({
  packId: request.pack,
  operator: request.subject ?? 'test',
  decide: (req, data, action, extra) =>
    decideScope(data, req, {
      action,
      now: NOW,
      speakers: new Set(['u1']),
      ...(extra?.packLevel === true ? { packLevel: true } : {}),
    }),
})

interface BusHarness {
  readonly bus: ModuleEventBus
  readonly env: ModuleEventEnv
  readonly stateRoot: string
}

function busHarness(
  t: TestContext,
  over: {
    readonly modules: readonly ModuleManifest[]
    readonly permissions?: readonly string[]
    readonly receiverScope?: (moduleId: string) => ScopeDescriptor
    readonly mounted?: readonly string[]
  },
): BusHarness {
  const stateRoot = tempDir('module-events-state-')
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }))
  const pack = packOf(over.modules)
  const env: ModuleEventEnv = {
    pack,
    request: scopeOf(),
    speakers: new Set(['u1']),
    work: false,
    scene: 'default',
    level: 'B',
    permissions: over.permissions ?? [],
    stateRoot,
    dataPlane: dataPlaneOf(scopeOf()),
    now: NOW,
    facts: new Set(['always']),
    evaluable: new Set(['always']),
    mounted: new Set(over.mounted ?? over.modules.map((module) => module.id)),
    moduleDisabled: () => undefined,
    writerBlocked: () => undefined,
    ...(over.receiverScope === undefined ? {} : { receiverScope: over.receiverScope }),
  }
  return { bus: new ModuleEventBus(), env, stateRoot }
}

/** 一个只发不收的模块：事件声明齐全，处理器没有。 */
const emitterOf = (id: string, event: string): ModuleManifest =>
  moduleOf(id, {
    events: { emit: [{ name: event, fields: [] }], on: [] },
  })

/** 授权载体：处理器动作需要模块自己声明权限，本次调用也要声明。 */
const carrierOf = (id: string, permissions: readonly string[]): ModuleManifest['tools'][number] => ({
  id: `${id}_carrier`,
  implementation: 'builtin.local_dictionary',
  permissions,
  callers: ['model'],
})

test('总线：跨包 / 跨会话 / 跨人不投递，同范围才投递', (t) => {
  const modules = [
    emitterOf('m1', 'm1.ping'),
    moduleOf('m2', { events: { emit: [], on: [{ event: 'm1.ping', rules: [], actions: [] }] } }),
  ]
  const cases: Array<{ label: string; receiver: ScopeDescriptor }> = [
    { label: '跨包', receiver: scopeOf({ pack: 'p2' }) },
    { label: '跨会话', receiver: scopeOf({ session: 's2' }) },
    { label: '跨人', receiver: scopeOf({ subject: 'u2' }) },
  ]
  for (const item of cases) {
    const { bus, env } = busHarness(t, {
      modules,
      // 只让接收方带别的范围：发送方仍是当轮范围，才谈得上「投不投」。
      receiverScope: (moduleId) => (moduleId === 'm2' ? item.receiver : scopeOf()),
    })
    const result = bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], env)
    assert.equal(result.chain.handled, 0, `${item.label}：${JSON.stringify(result.chain.receipts)}`)
    assert.ok(
      result.chain.receipts.some(
        (receipt) => receipt.kind === 'drop' && receipt.reason === 'event.scope',
      ),
      `应记作用域丢弃：${item.label}`,
    )
  }

  const { bus, env } = busHarness(t, { modules })
  const delivered = bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], env)
  assert.equal(delivered.chain.handled, 1, delivered.text)
})

test('总线：循环被截断并记录，不抛错', (t) => {
  const modules = [
    moduleOf('m1', {
      tools: [carrierOf('m1', ['event.emit.m1'])],
      events: {
        emit: [{ name: 'm1.a', fields: [] }],
        on: [{ event: 'm2.b', rules: [], actions: [{ type: 'emit', event: 'm1.a', payload: {} }] }],
      },
    }),
    moduleOf('m2', {
      tools: [carrierOf('m2', ['event.emit.m2'])],
      events: {
        emit: [{ name: 'm2.b', fields: [] }],
        on: [{ event: 'm1.a', rules: [], actions: [{ type: 'emit', event: 'm2.b', payload: {} }] }],
      },
    }),
  ]
  const { bus, env } = busHarness(t, {
    modules,
    permissions: ['event.emit.m1', 'event.emit.m2'],
  })
  const result = bus.dispatch('m1', [{ event: 'm1.a', payload: {} }], env)
  assert.equal(result.chain.truncated?.reason, 'loop')
  assert.ok(result.text.includes('截断'))
})

test('总线：eventLimits 只能降低，深度到上限截断', (t) => {
  const modules = [
    moduleOf('m1', {
      tools: [carrierOf('m1', ['event.emit.m1'])],
      eventLimits: { ...EVENT_HARD_LIMITS, maxDepth: 1 },
      events: {
        emit: [{ name: 'm1.a', fields: [] }],
        on: [{ event: 'm2.b', rules: [], actions: [{ type: 'emit', event: 'm1.a', payload: {} }] }],
      },
    }),
    moduleOf('m2', {
      tools: [carrierOf('m2', ['event.emit.m2'])],
      events: {
        emit: [{ name: 'm2.b', fields: [] }],
        on: [{ event: 'm1.a', rules: [], actions: [{ type: 'emit', event: 'm2.b', payload: {} }] }],
      },
    }),
  ]
  const { bus, env } = busHarness(t, {
    modules,
    permissions: ['event.emit.m1', 'event.emit.m2'],
  })
  const result = bus.dispatch('m1', [{ event: 'm1.a', payload: {} }], env)
  assert.equal(result.chain.truncated?.reason, 'depth')
})

test('总线：信号已中止时不派发', (t) => {
  const controller = new AbortController()
  controller.abort()
  const modules = [emitterOf('m1', 'm1.ping')]
  const { bus, env } = busHarness(t, { modules })
  const result = bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], {
    ...env,
    signal: controller.signal,
  })
  assert.equal(result.chain.truncated?.reason, 'aborted')
  assert.equal(result.chain.emitted, 0)
})

test('总线：负载来源范围对接收方不可见时整条丢弃', (t) => {
  const modules = [
    moduleOf('m1', {
      events: {
        emit: [{ name: 'm1.ping', fields: [{ name: 'note', type: 'string', required: false }] }],
        on: [],
      },
    }),
    moduleOf('m2', { events: { emit: [], on: [{ event: 'm1.ping', rules: [], actions: [] }] } }),
  ]
  const { bus, env } = busHarness(t, { modules })
  const result = bus.dispatch(
    'm1',
    [
      {
        event: 'm1.ping',
        payload: {
          note: { value: 'secret', source: scopeOf({ subject: 'u2', session: 's2' }) },
        },
      },
    ],
    env,
  )
  assert.equal(result.chain.handled, 0)
  assert.ok(
    result.chain.receipts.some(
      (receipt) => receipt.kind === 'drop' && receipt.reason === 'event.payload_scope',
    ),
  )
})

test('总线：两个 World 实例（两个总线）互不影响', (t) => {
  const modules = [emitterOf('m1', 'm1.ping')]
  const first = busHarness(t, { modules })
  const second = busHarness(t, { modules })
  const result = first.bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], first.env)
  assert.equal(result.chain.emitted, 1)
  // 第二个总线没有共享任何状态：同一份输入得到同一份结果，而不是累加第一份。
  const again = second.bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], second.env)
  assert.equal(again.chain.emitted, 1)
})

test('总线：处理器部分成功后有失败，按未完成收尾（调用方定结果未知）', (t) => {
  const modules = [
    moduleOf('m1', { events: { emit: [{ name: 'm1.ping', fields: [] }], on: [] } }),
    moduleOf('m2', {
      state: [stateOf({ name: 'log', type: 'string', default: '' })],
      events: {
        emit: [],
        on: [
          {
            event: 'm1.ping',
            rules: [],
            actions: [
              { type: 'append', state: 'log', value: 'a'.repeat(3000) },
              // 第二次追加会超过字符串上限：第一条已写，链按未完成收尾。
              { type: 'append', state: 'log', value: 'a'.repeat(3000) },
            ],
          },
        ],
      },
      tools: [carrierOf('m2', ['state.write.m2'])],
    }),
  ]
  const { bus, env } = busHarness(t, { modules, permissions: ['state.write.m2'] })
  const result = bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], env)
  assert.equal(result.chain.handled, 0, result.text)
  assert.equal(result.incomplete, true, result.text)
  assert.equal(result.acted, true, result.text)
  assert.ok(result.text.includes('超过上限') || result.text.includes('失败'), result.text)
})


test('事件处理器的状态写入也通知 after-state 观察口（审查 M30）', (t) => {
  const notices: Array<{ name: string; value: unknown }> = []
  const modules = [
    moduleOf('m1', { events: { emit: [{ name: 'm1.ping', fields: [] }], on: [] } }),
    moduleOf('m2', {
      state: [stateOf({ name: 'mood', type: 'string', default: 'calm' })],
      events: {
        emit: [],
        on: [{ event: 'm1.ping', rules: [], actions: [{ type: 'set', state: 'mood', value: 'close' }] }],
      },
      tools: [carrierOf('m2', ['state.write.m2'])],
    }),
  ]
  const { bus, env } = busHarness(t, { modules, permissions: ['state.write.m2'] })
  const result = bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], {
    ...env,
    stateObserver: (notice) => notices.push({ name: notice.declaration.name, value: notice.value }),
  })
  assert.equal(result.chain.handled, 1, result.text)
  assert.ok(
    notices.some((notice) => notice.name === 'mood' && notice.value === 'close'),
    `处理器写入要通知观察口：${JSON.stringify(notices)}`,
  )
})


test('处理器的状态机撞循环上限：只截断它自己，别的接收方照常收（审查 M37）', (t) => {
  const machine = {
    id: 'loop',
    initial: 'a',
    states: ['a', 'b'],
    transitions: [
      { id: 'ab', from: 'a', to: 'b', when: 'always', actions: [] },
      { id: 'ba', from: 'b', to: 'a', when: 'always', actions: [] },
    ],
  }
  const modules = [
    moduleOf('m1', { events: { emit: [{ name: 'm1.ping', fields: [] }], on: [] } }),
    moduleOf('m2', {
      machine: machine as unknown as ModuleManifest['machine'],
      events: { emit: [], on: [{ event: 'm1.ping', rules: [], actions: [] }] },
      tools: [carrierOf('m2', ['state.write.m2'])],
    }),
    moduleOf('m3', {
      state: [stateOf({ name: 'seen', type: 'string', default: '' })],
      events: {
        emit: [],
        on: [{ event: 'm1.ping', rules: [], actions: [{ type: 'set', state: 'seen', value: 'yes' }] }],
      },
      tools: [carrierOf('m3', ['state.write.m3'])],
    }),
  ]
  const { bus, env } = busHarness(t, { modules, permissions: ['state.write.m2', 'state.write.m3'] })
  const result = bus.dispatch('m1', [{ event: 'm1.ping', payload: {} }], env)
  assert.notEqual(result.chain.truncated?.reason, 'aborted', '循环上限不是中止')
  assert.ok(result.chain.handled >= 1, `另一个接收方要照常处理：${JSON.stringify(result.chain.receipts)}`)
})
