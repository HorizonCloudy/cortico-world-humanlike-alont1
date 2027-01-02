/**
 * 声明式工具（#54）的壳侧行为：
 *
 * - exec 按内层工具 id 派发，参数走共享子集校验；
 * - 动作序列复用 #53 执行器：入口一次授权、每步核对、上限与中止；
 * - 部分成功与模板并存（模板不能隐藏步骤汇总）；
 * - 有副作用未跑完按结果未知收尾（不 failed:true、不换 operationId），同 id 走 journal 重放；
 * - 声明式工具不改变外层工具面（永远只有 humanlike_list / humanlike_exec）。
 *
 * 包内声明用真实 pack 文件走完整的加载与校验；状态值经状态面板读回。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import {
  TOOL_HARD_LIMITS,
  decideScope,
  readStateDeclaration,
  type DeclarativeTool,
  type ModuleEvents,
  type ScopeAction,
  type ScopeDecision,
  type ScopeDescriptor,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import { declarativeToolImplementation } from '../src/declarative-tools.ts'
import type { DataPlanePort } from '../src/data-plane.ts'
import type { ImplementationContext } from '../src/registry.ts'
import type { ImplementationState } from '../src/state.ts'
import {
  SESSION_A,
  authorizeAndExec,
  askPrivate,
  execArgs,
  invokePanel,
} from './helpers/default-pack.ts'
import { packHarness, type PackHarness } from './helpers/pack-harness.ts'
import { callExec, callList, isFailed, textOf } from './helpers/world.ts'
import { writePack } from './helpers/pack.ts'

const PACK = 'tools-test'
const MODULE = 'm1'
const NOW = Date.parse('2026-12-20T00:00:00Z')
const REQUEST: ScopeDescriptor = {
  pack: PACK,
  location: { kind: 'private', id: 'u-a' },
  session: SESSION_A,
  subject: 'u-a',
}

interface ToolStateRow {
  readonly name: string
  readonly value: unknown
  readonly usedDefault: boolean
  readonly scope?: readonly string[]
}

/** 经状态面板读回本会话的值：与用户看到的同一份读取路径。 */
async function stateRows(
  h: PackHarness,
  moduleId = MODULE,
): Promise<Map<string, ToolStateRow>> {
  const invoke = h.world.webUi().invoke
  assert.ok(invoke !== undefined)
  const result = (await invoke('state', 'list', [{ module: moduleId, scope: REQUEST }])) as {
    states: ToolStateRow[]
  }
  return new Map(result.states.map((row) => [row.name, row] as const))
}

async function toolsHarness(t: TestContext) {
  const h = await packHarness(t, {
    dataDirPrefix: 'declarative-tools-',
    botDirPrefix: 'declarative-tools-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
  })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        state: [
          { name: 'energy', type: 'number', default: 50, min: 0, max: 100 },
          { name: 'mood', type: 'enum', default: 'calm', values: ['calm', 'tired'] },
          { name: 'global_note', type: 'string', default: '', scope: ['pack'] },
          { name: 'log', type: 'string', default: '' },
        ],
        tools: [
          {
            id: 'pet',
            description: '摸摸头：加精力、换心情',
            permissions: ['state.write.m1', 'prompt.inject.m1'],
            input: {
              type: 'object',
              properties: { amount: { type: 'number', description: '幅度' } },
              required: ['amount'],
              additionalProperties: false,
            },
            actions: [
              { type: 'increase', state: 'energy', by: 5 },
              { type: 'set', state: 'mood', value: 'tired' },
              { type: 'set', state: 'global_note', value: 'x' },
              { type: 'expression', text: '心情 {{state.mood}}' },
            ],
            result: '精力 {{state.energy}}，心情 {{state.mood}}，幅度 {{input.amount}}',
          },
          {
            id: 'grow',
            description: '追加两次（第二次会超过字符串上限）',
            permissions: ['state.write.m1'],
            actions: [
              { type: 'append', state: 'log', value: 'a'.repeat(3000) },
              { type: 'append', state: 'log', value: 'a'.repeat(3000) },
            ],
            result: '长度 {{state.log}}',
          },
        ],
      },
    ],
  })
  h.world.refresh()
  await askPrivate(h, '摸摸头？')
  return h
}

test('外层工具面不变：声明式工具只经 humanlike_exec 调度', async (t) => {
  const h = await toolsHarness(t)
  assert.deepEqual(h.world.tools().map((item) => item.name).sort(), ['humanlike_debug', 'humanlike_exec', 'humanlike_list'])
  // list 里能看到声明式工具，但它不是模型可调用的工具名。
  const listed = await callList(h.world, SESSION_A)
  assert.ok(textOf(listed).includes(`${MODULE}/pet`))
})

test('exec 派发声明式工具：参数校验、动作执行、模板与逐步汇总', async (t) => {
  const h = await toolsHarness(t)
  const { after } = await authorizeAndExec(h, MODULE, 'pet', { amount: 7 })
  // 模板在前，逐步汇总在后；汇总不被模板吞掉。
  assert.ok(after.includes('精力 55，心情 tired，幅度 7'), after)
  assert.ok(after.includes('工具 pet 的动作（模块 m1）'), after)
  assert.ok(after.includes('已执行 pet#0'), after)
  assert.ok(after.includes('已执行 pet#1'), after)
  assert.ok(after.includes('表达：心情 tired'), after)

  const rows = await stateRows(h)
  assert.equal(rows.get('energy')?.value, 55)
  assert.equal(rows.get('mood')?.value, 'tired')
  // 包级状态被跳过，不写盘。
  const names = readdirSync(join(h.stateRoot, PACK, MODULE))
  assert.equal(names.some((name) => name.startsWith('state-global_note-')), false, names.join(','))
})

test('参数不合法：共享子集校验在授权与执行之前拒绝', async (t) => {
  const h = await toolsHarness(t)
  await authorizeAndExec(h, MODULE, 'pet', { amount: 1 }, { operationId: 'op-setup' })
  const missing = await callExec(h.world, execArgs(MODULE, 'pet', {}, { operationId: 'op-missing' }))
  assert.ok(isFailed(missing))
  assert.match(textOf(missing), /参数不合法.*amount/)
  const wrongType = await callExec(
    h.world,
    execArgs(MODULE, 'pet', { amount: 'x' }, { operationId: 'op-type' }),
  )
  assert.ok(isFailed(wrongType))
  assert.match(textOf(wrongType), /类型应为 number/)
})

test('部分成功：模板照常渲染，汇总列出未执行原因', async (t) => {
  const h = await toolsHarness(t)
  const { after } = await authorizeAndExec(h, MODULE, 'pet', { amount: 3 })
  assert.ok(after.includes('未执行 pet#2'), after)
  assert.ok(after.includes('包级范围只读'), after)
  assert.ok(after.includes('精力 55，心情 tired，幅度 3'), after)
})

test('结果未知：有副作用未跑完不回 failed:true，同一 operationId 只重放不重跑', async (t) => {
  const h = await toolsHarness(t)

  // 先登记并确认 B 级授权。
  const first = await callExec(
    h.world,
    execArgs(MODULE, 'grow', {}, { operationId: 'op-grow-ask' }),
    SESSION_A,
  )
  assert.ok(isFailed(first))
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>
  const request = pending.find((item) => item.tool.toolId === 'grow')
  assert.ok(request !== undefined)
  await invokePanel(h, 'confirm', [request.id])

  const outcome = await callExec(
    h.world,
    execArgs(MODULE, 'grow', {}, { operationId: 'op-grow' }),
    SESSION_A,
  )
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.match(textOf(outcome), /结果未知/)
  assert.match(textOf(outcome), /人工核对/)
  assert.match(textOf(outcome), /已执行 grow#0/)
  // 第二个动作在计划阶段就越过字符串上限：记一条失败原因，不再产生写。
  assert.match(textOf(outcome), /失败原因：动作无法执行/)
  assert.match(textOf(outcome), /超过上限 4096/)

  const receipts = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), 'utf8'),
  ) as { receipts: Array<{ operationId: string; status: string }> }
  assert.equal(
    receipts.receipts.find((item) => item.operationId === 'op-grow')?.status,
    'unknown',
  )

  // 同一 operationId：只返回已记录的结果，不再执行副作用。
  const replay = await callExec(
    h.world,
    execArgs(MODULE, 'grow', {}, { operationId: 'op-grow' }),
    SESSION_A,
  )
  assert.ok(isFailed(replay))
  assert.match(textOf(replay), /上一次调用结果未知/)
  const rows = await stateRows(h)
  assert.equal((rows.get('log')?.value as string).length, 3000, '第二次追加没有再执行')
})

/* ── 运行时单元：每步核对与参数边界 ───────────────────────────── */

class MapState implements ImplementationState {
  readonly data = new Map<string, unknown>()
  writes: string[] = []
  read(name: string): unknown {
    const value = this.data.get(name)
    return value === undefined ? undefined : structuredClone(value)
  }
  write(name: string, value: unknown): void {
    this.writes.push(name)
    this.data.set(name, structuredClone(value))
  }
  remove(name: string): void {
    this.data.delete(name)
  }
}

function planeOf(request: ScopeDescriptor): DataPlanePort {
  const speakers = request.subject === undefined ? new Set<string>() : new Set<string>([request.subject])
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

const declaration = (): StateDeclaration => {
  const result = readStateDeclaration(
    { name: 'energy', type: 'number', default: 50, min: 0, max: 100 },
    new Set(),
    'state[0]',
  )
  assert.equal(result.problems.length, 0)
  return result.declaration!
}

const tool = (over: Partial<DeclarativeTool> = {}): DeclarativeTool => ({
  id: 'pet',
  description: '摸摸头',
  permissions: ['state.write.m1'],
  callers: ['model'],
  input: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false },
  actions: [{ type: 'increase', state: 'energy', by: 5 }],
  ...over,
})

const runtimeOf = (
  over: {
    tool?: DeclarativeTool
    level?: 'A' | 'B' | 'C'
    state?: MapState
    limits?: { [K in keyof typeof TOOL_HARD_LIMITS]?: number }
    declarations?: readonly StateDeclaration[]
    events?: ModuleEvents
    dispatchEvents?: () => undefined
  } = {},
) => {
  const state = over.state ?? new MapState()
  const implementation = declarativeToolImplementation({
    packId: PACK,
    moduleId: MODULE,
    tool: over.tool ?? tool(),
    declarations: over.declarations ?? [declaration()],
    limits: { ...TOOL_HARD_LIMITS, ...(over.limits ?? {}) },
    state,
    request: REQUEST,
    dataPlane: planeOf(REQUEST),
    now: NOW,
    authorizedLevel: over.level ?? 'B',
    facts: new Set(['always']),
    evaluable: new Set(['always']),
    ...(over.events === undefined ? {} : { events: over.events }),
    ...(over.dispatchEvents === undefined ? {} : { dispatchEvents: over.dispatchEvents }),
    blocked: () => undefined,
  })
  return { implementation, state }
}

test('每步核对：级别不足的动作跳过，已授权的动作照常执行', async () => {
  const { implementation, state } = runtimeOf({ level: 'A' })
  const result = await implementation.run({ amount: 1 }, {} as ImplementationContext)
  assert.ok(result.text.includes('未执行 pet#0'))
  assert.ok(result.text.includes('授权级别不足'))
  assert.equal(state.writes.length, 0)
  assert.equal(result.failed, undefined)
})

test('序列没跑完就不派发事件：失败之后不再产生新的副作用', async () => {
  const logResult = readStateDeclaration(
    { name: 'log', type: 'string', default: '' },
    new Set(),
    'state[1]',
  )
  assert.equal(logResult.problems.length, 0)
  let dispatched = 0
  const { implementation } = runtimeOf({
    declarations: [declaration(), logResult.declaration!],
    tool: tool({
      permissions: ['state.write.m1', 'event.emit.m1'],
      actions: [
        { type: 'emit', event: 'm1.ping', payload: {} },
        { type: 'append', state: 'log', value: 'x'.repeat(5000) },
      ],
    }),
    events: { emit: [{ name: 'm1.ping', fields: [] }], on: [] },
    dispatchEvents: () => {
      dispatched += 1
      return undefined
    },
  })
  await assert.rejects(
    implementation.run({ amount: 1 }, {} as ImplementationContext),
    /失败原因：动作无法执行/,
  )
  assert.equal(dispatched, 0, '动作序列失败之后不许再派发事件')
})

test('每步核对：权限没有覆盖的动作同样整步跳过', async () => {
  const { implementation, state } = runtimeOf({
    tool: tool({ permissions: ['prompt.inject.m1'] }),
  })
  const result = await implementation.run({ amount: 1 }, {} as ImplementationContext)
  assert.ok(result.text.includes('未授权'))
  assert.equal(state.writes.length, 0)
})

test('参数：缺字段与超字节都在动作之前拒绝', async () => {
  await assert.rejects(
    runtimeOf().implementation.run({}, {} as ImplementationContext),
    (error: Error) => error.message.includes('amount'),
  )
  await assert.rejects(
    runtimeOf({
      tool: tool({
        input: {
          type: 'object',
          properties: { amount: { type: 'number' }, note: { type: 'string' } },
          required: ['amount'],
          additionalProperties: false,
        },
      }),
      limits: { maxArgsBytes: 10 },
    }).implementation.run(
      { amount: 1, note: 'x'.repeat(100) },
      {} as ImplementationContext,
    ),
    (error: Error) => error.message.includes('超过上限'),
  )
})

test('回执上限：模板被截断，逐步汇总仍保留', async () => {
  const { implementation } = runtimeOf({
    tool: tool({ result: 'x'.repeat(500) }),
    limits: { maxReceiptChars: 200, maxTemplateChars: 500 },
  })
  const result = await implementation.run({ amount: 1 }, {} as ImplementationContext)
  assert.ok([...result.text].length <= 200)
  assert.ok(result.text.includes('已执行 pet#0'), result.text)
})

/** 集合工具的真世界：工具写一行，集合面板必须读得到同一行。 */
async function collectionHarness(t: TestContext) {
  const h = await packHarness(t, {
    dataDirPrefix: 'declarative-collections-tool-',
    botDirPrefix: 'declarative-collections-tool-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
  })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        collections: [
          {
            name: 'notes',
            panel: true,
            operations: ['add', 'list', 'get'],
            fields: [{ name: 'text', type: 'string', required: true, maxLength: 200 }],
          },
        ],
        tools: [
          {
            id: 'jot',
            description: '记一条',
            permissions: ['collection.write'],
            actions: [{ type: 'collection', collection: 'notes', op: 'add', value: { text: '买牛奶' } }],
            result: '记下了',
          },
        ],
      },
    ],
  })
  h.world.refresh()
  await askPrivate(h, '记一条？')
  return h
}

test('工具写进集合的行，集合面板读得到（同一份 collections 目录）', async (t) => {
  const h = await collectionHarness(t)
  const { after } = await authorizeAndExec(h, MODULE, 'jot', {})
  assert.ok(after.includes('记下了'), after)
  const invoke = h.world.webUi().invoke
  assert.ok(invoke !== undefined)
  const catalog = (await invoke('collections', 'list', [{ module: MODULE }])) as {
    collections: { name: string; rows: number }[]
  }
  assert.equal(catalog.collections[0]?.name, 'notes')
  assert.equal(catalog.collections[0]?.rows, 1, '工具写的行必须被面板数到')
  const page = (await invoke('collections', 'list', [
    { module: MODULE, collection: 'notes', scope: REQUEST },
  ])) as { rows: { fields: { text: string } }[] }
  assert.equal(page.rows.length, 1)
  assert.equal(page.rows[0]?.fields.text, '买牛奶')
})


test('声明式工具的状态机迁移也能写集合：迁移不再被跳过（审查 M33）', async (t) => {
  const h = await packHarness(t, {
    dataDirPrefix: 'declarative-machine-collection-',
    botDirPrefix: 'declarative-machine-collection-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
  })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        collections: [
          {
            name: 'notes',
            panel: true,
            operations: ['add', 'list', 'get'],
            fields: [{ name: 'text', type: 'string', required: true, maxLength: 200 }],
          },
        ],
        machine: {
          id: 'bond',
          initial: 'a',
          states: ['a', 'b'],
          transitions: [
            {
              id: 'ab',
              from: 'a',
              to: 'b',
              actions: [
                { type: 'collection', collection: 'notes', op: 'add', value: { text: '机器记的' } },
              ],
            },
          ],
        },
        tools: [
          {
            id: 'jot',
            description: '推一下状态机',
            // 机器状态也要写：不声明 state.write 时整条迁移不跑（审查 L17）。
            permissions: ['collection.write', 'prompt.inject.m1', 'state.write.m1'],
            actions: [{ type: 'expression', text: '推了一下' }],
            result: '推了',
          },
        ],
      },
    ],
  })
  h.world.refresh()
  await askPrivate(h, '推一下？')
  const { after } = await authorizeAndExec(h, MODULE, 'jot', {})
  assert.ok(after.includes('推了'), after)
  const invoke = h.world.webUi().invoke
  assert.ok(invoke !== undefined)
  const page = (await invoke('collections', 'list', [
    { module: MODULE, collection: 'notes', scope: REQUEST },
  ])) as { rows: { fields: { text: string } }[] }
  assert.equal(page.rows.length, 1, `迁移动作要真的写进集合：${after}`)
  assert.equal(page.rows[0]?.fields.text, '机器记的')
})
