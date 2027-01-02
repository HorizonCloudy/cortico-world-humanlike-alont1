/**
 * 工具的调用方 callers 与可见性分层（#120）：壳侧行为。
 *
 * 覆盖：
 * - 两类工具的模型可见调用（callers 含 model+flow）各执行一次（声明式走确认流程）；
 * - 仅流程工具对模型等于不存在：list 不列、不进待授权段、exec 直接拒、无副作用、
 *   不登记待确认请求、不落 unknown 回执；
 * - 只有仅流程工具的模块按纯提示词模块挂载；
 * - 授权面板不过滤仅流程工具，并带 callers 标记；授权级别仍只由 permissions 算。
 *
 * flow 调同工具等独立流程执行器落地后再验（#119/#121）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { sessionScope } from '../src/index.ts'
import { writeSettings } from './helpers/grants.ts'
import { packHarness, type PackHarness } from './helpers/pack-harness.ts'
import { writePack } from './helpers/pack.ts'
import { callExec, callList, isFailed, textOf } from './helpers/world.ts'
import { askPrivate, invokePanel } from './helpers/default-pack.ts'

const PACK = 'callers-test'
const PACK_VERSION = '0.1.0'
const MODULE = 'm1'
const QUIET_MODULE = 'quiet_flow'
const SESSION = 'sess-a'

interface ToolRow {
  readonly name: string
  readonly value: unknown
}

/** 经状态面板读回本会话的值（与用户看到的同一份读取路径）。 */
async function stateRows(h: PackHarness, moduleId = MODULE): Promise<Map<string, ToolRow>> {
  const invoke = h.world.webUi().invoke
  assert.ok(invoke !== undefined)
  const result = (await invoke('state', 'list', [
    {
      module: moduleId,
      scope: {
        pack: PACK,
        location: { kind: 'private', id: 'u-a' },
        session: SESSION,
        subject: 'u-a',
      },
    },
  ])) as { states: ToolRow[] }
  return new Map(result.states.map((row) => [row.name, row] as const))
}

async function callersHarness(t: TestContext): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'tool-callers-',
    botDirPrefix: 'tool-callers-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: (path) =>
      writeSettings(path, {
        grants: [
          // A 级授权给实现绑定工具：仅流程的那个也故意授予，证明谓词先于授权生效。
          { packId: PACK, packVersion: PACK_VERSION, toolId: 'lookup_both', moduleId: MODULE, scope: sessionScope(SESSION), level: 'A' },
          { packId: PACK, packVersion: PACK_VERSION, toolId: 'lookup_flow', moduleId: MODULE, scope: sessionScope(SESSION), level: 'A' },
        ],
      }),
  })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    version: PACK_VERSION,
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        state: [{ name: 'energy', type: 'number', default: 50, min: 0, max: 100 }],
        tools: [
          {
            id: 'lookup_both',
            implementation: 'builtin.local_dictionary',
            permissions: ['dictionary.read_current_session'],
            callers: ['model', 'flow'],
          },
          {
            id: 'lookup_flow',
            implementation: 'builtin.local_dictionary',
            permissions: ['dictionary.read_current_session'],
            callers: ['flow'],
          },
          {
            id: 'pet_both',
            description: '加点精力',
            permissions: ['state.write.m1'],
            callers: ['model', 'flow'],
            actions: [{ type: 'increase', state: 'energy', by: 1 }],
            result: '精力 {{state.energy}}',
          },
          {
            id: 'pet_flow',
            description: '仅流程加点精力',
            permissions: ['state.write.m1'],
            callers: ['flow'],
            actions: [{ type: 'increase', state: 'energy', by: 1 }],
            result: '精力 {{state.energy}}',
          },
        ],
      },
      {
        id: QUIET_MODULE,
        when: ['always'],
        inject: ['turn_event'],
        prompt: '只有仅流程工具的模块提示。\n',
        tools: [
          {
            id: 'flow_secret',
            implementation: 'builtin.local_dictionary',
            permissions: ['dictionary.read_current_session'],
            callers: ['flow'],
          },
        ],
      },
    ],
  })
  h.world.refresh()
  // 建立当轮上下文：本地词典要历史边界，状态写入要作用域轴（地点与主体）。
  await askPrivate(h, '开场')
  return h
}

const execArgs = (moduleId: string, toolId: string, operationId: string, args: Record<string, unknown> = {}) => ({
  operationId,
  packVersion: PACK_VERSION,
  moduleId,
  toolId,
  args,
})

const readReceipts = (h: PackHarness): Array<{ operationId: string; status: string; tool?: { toolId?: string } }> => {
  const path = join(h.dataDir, 'humanlike-remake', 'receipts.json')
  if (!existsSync(path)) return []
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { receipts?: Array<{ operationId: string; status: string; tool?: { toolId?: string } }> }
  return parsed.receipts ?? []
}

test('list：模型视角隐藏仅流程工具；只有仅流程工具的模块按纯提示词模块列出', async (t) => {
  const h = await callersHarness(t)
  const listed = textOf(await callList(h.world, SESSION))

  // model+flow 的工具照常列出（B 级未授权时进待授权段）。
  assert.match(listed, /m1\/lookup_both/)
  assert.match(listed, /m1\/pet_both/)
  // 仅流程工具不列、不进待授权段。
  assert.doesNotMatch(listed, /lookup_flow/)
  assert.doesNotMatch(listed, /pet_flow/)
  assert.doesNotMatch(listed, /flow_secret/)
  // 只有仅流程工具的模块按纯提示词模块列出：有模块行、无工具行、不缺授权。
  assert.match(listed, new RegExp(`- ${QUIET_MODULE}：模块`))
  assert.ok(!listed.includes(`${QUIET_MODULE}：未挂载`), listed)
})

test('只有仅流程工具的模块按纯提示词模块挂载：未授权也照常注入正文', async (t) => {
  const h = await callersHarness(t)
  const note = await askPrivate(h, '在吗')
  assert.ok(note !== null)
  assert.match(note, /只有仅流程工具的模块提示/)
  // 模块里的仅流程工具没有授权，但不该登记待确认请求。
  const pending = (await invokePanel(h, 'pending')) as unknown[]
  assert.equal(pending.length, 0)
})

test('模型调 callers 含 model+flow 的实现绑定工具：执行一次', async (t) => {
  const h = await callersHarness(t)
  const outcome = await callExec(
    h.world,
    execArgs(MODULE, 'lookup_both', 'op-lookup-both', { term: '苹果' }),
    SESSION,
  )
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.match(textOf(outcome), /本地没查到「苹果」/)
})

test('模型调 callers 含 model+flow 的声明式工具：确认后执行一次', async (t) => {
  const h = await callersHarness(t)
  const first = await callExec(h.world, execArgs(MODULE, 'pet_both', 'op-pet-both-ask'), SESSION)
  assert.ok(isFailed(first), textOf(first))
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>
  const request = pending.find((item) => item.tool.toolId === 'pet_both')
  assert.ok(request !== undefined, 'B 级工具应登记待确认请求')
  await invokePanel(h, 'confirm', [request.id])

  const outcome = await callExec(h.world, execArgs(MODULE, 'pet_both', 'op-pet-both'), SESSION)
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.match(textOf(outcome), /精力 51/)
  const rows = await stateRows(h)
  assert.equal(rows.get('energy')?.value, 51)
})

test('模型调仅流程的实现绑定工具：谓词先于授权，直接拒、不登记待确认、不落 unknown', async (t) => {
  const h = await callersHarness(t)
  const outcome = await callExec(
    h.world,
    execArgs(MODULE, 'lookup_flow', 'op-lookup-flow', { term: '苹果' }),
    SESSION,
  )
  assert.ok(isFailed(outcome), textOf(outcome))
  assert.match(textOf(outcome), /仅流程可调/)
  assert.match(textOf(outcome), /拒绝/)

  // 没有待授权的新请求被登记（A 级已有授权，也不该执行）。
  const pending = (await invokePanel(h, 'pending')) as unknown[]
  assert.equal(pending.length, 0)
  // 回执账本不落 unknown。
  const receipts = readReceipts(h)
  assert.equal(
    receipts.some((item) => item.operationId === 'op-lookup-flow' && item.status === 'unknown'),
    false,
    JSON.stringify(receipts),
  )

  // 只有仅流程工具的模块里的工具同样直接拒。
  const secret = await callExec(
    h.world,
    execArgs(QUIET_MODULE, 'flow_secret', 'op-flow-secret', { term: '苹果' }),
    SESSION,
  )
  assert.ok(isFailed(secret), textOf(secret))
  assert.match(textOf(secret), /仅流程可调/)
})

test('模型调仅流程的声明式工具：直接拒、无副作用、不登记待确认、不落 unknown', async (t) => {
  const h = await callersHarness(t)
  const outcome = await callExec(h.world, execArgs(MODULE, 'pet_flow', 'op-pet-flow'), SESSION)
  assert.ok(isFailed(outcome), textOf(outcome))
  assert.match(textOf(outcome), /仅流程可调/)

  // B 级未授权时本会登记待确认请求；谓词先于授权，所以不该出现请求。
  const pending = (await invokePanel(h, 'pending')) as unknown[]
  assert.equal(pending.length, 0, JSON.stringify(pending))

  // 无副作用：状态没有被动作改过。
  const rows = await stateRows(h)
  assert.equal(rows.get('energy')?.value, 50)

  // 不落 unknown 回执。
  const receipts = readReceipts(h)
  assert.equal(
    receipts.some((item) => item.operationId === 'op-pet-flow' && item.status === 'unknown'),
    false,
    JSON.stringify(receipts),
  )
})

test('授权面板列出仅流程工具并带 callers 标记；授权级别仍只由 permissions 算', async (t) => {
  const h = await callersHarness(t)
  const tools = (await invokePanel(h, 'tools')) as Array<{
    moduleId: string
    toolId: string
    level: string
    callers: string[]
  }>

  const byId = new Map(tools.map((tool) => [tool.toolId, tool] as const))
  for (const toolId of ['lookup_both', 'lookup_flow', 'pet_both', 'pet_flow', 'flow_secret']) {
    assert.ok(byId.has(toolId), `授权面板不该过滤工具：缺 ${toolId}`)
  }
  assert.deepEqual(byId.get('lookup_flow')?.callers, ['flow'])
  assert.deepEqual(byId.get('pet_flow')?.callers, ['flow'])
  assert.deepEqual(byId.get('flow_secret')?.callers, ['flow'])
  assert.deepEqual(byId.get('lookup_both')?.callers, ['model', 'flow'])
  assert.deepEqual(byId.get('pet_both')?.callers, ['model', 'flow'])

  // 级别只由 permissions 算，与 callers 无关：同为 dictionary 读 → A；state.write → B。
  assert.equal(byId.get('lookup_both')?.level, 'A')
  assert.equal(byId.get('lookup_flow')?.level, 'A')
  assert.equal(byId.get('pet_both')?.level, 'B')
  assert.equal(byId.get('pet_flow')?.level, 'B')
})

test('未授权的仅流程 affinity 工具不提供人物档案端口：别的工具读不到已存档案', async (t) => {
  const packId = 'profile-test'
  const version = '0.1.0'
  const h = await packHarness(t, {
    dataDirPrefix: 'profile-port-',
    botDirPrefix: 'profile-port-bot-',
    cfg: { enabled: true, activePack: packId, packsRoot: '' },
    writeSettings: () => {},
  })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: packId,
    version,
    modules: [
      {
        id: 'affinity',
        when: ['always'],
        inject: ['tool_receipt'],
        prompt: '交情模块正文。\n',
        tools: [
          {
            id: 'affinity_lookup',
            implementation: 'builtin.affinity_lookup',
            permissions: ['session.read.affinity'],
            callers: ['flow'],
          },
        ],
      },
      {
        id: 'learn',
        when: ['always'],
        inject: ['tool_receipt'],
        prompt: '学习模块正文。\n',
        tools: [
          {
            id: 'learn_note',
            implementation: 'builtin.learn_note',
            permissions: ['state.write.learn'],
            callers: ['model'],
          },
        ],
      },
    ],
  })
  // 预置一份已存的 affinity 人物档案（例如上一次授权期间写入，之后授权被撤销）。
  const affinityDir = join(h.stateRoot, packId, 'affinity')
  mkdirSync(affinityDir, { recursive: true })
  writeFileSync(
    join(affinityDir, 'bonds.json'),
    JSON.stringify({
      version: 1,
      people: {
        'u-a': {
          score: 50,
          callAs: '小 A',
          avoid: '别提加班',
          tags: ['熟人'],
          firstAt: '2027-01-01T00:00:00.000Z',
          lastAt: '2027-01-01T00:00:00.000Z',
          scope: { location: { kind: 'private', id: 'u-a' } },
        },
      },
      groups: {},
    }),
  )
  h.world.refresh()
  await askPrivate(h, '开场')

  // affinity 模块只有仅流程工具：没有授权也按纯提示词模块挂载。
  const listed = textOf(await callList(h.world, SESSION))
  assert.match(listed, /- affinity：模块/)

  // learn_note（有授权）走真实确认流程：没有 affinity 的可用授权，档案端口不该提供。
  const args = { kind: 'person', key: 'u-a', meaning: '最近在学吉他' }
  const first = await callExec(
    h.world,
    { operationId: 'op-learn-ask', packVersion: version, moduleId: 'learn', toolId: 'learn_note', args },
    SESSION,
  )
  assert.ok(isFailed(first), textOf(first))
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>
  const request = pending.find((item) => item.tool.toolId === 'learn_note')
  assert.ok(request !== undefined, 'learn_note 应登记待确认请求')
  await invokePanel(h, 'confirm', [request.id])

  const outcome = await callExec(
    h.world,
    { operationId: 'op-learn', packVersion: version, moduleId: 'learn', toolId: 'learn_note', args },
    SESSION,
  )
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.match(textOf(outcome), /记住了：\[人\] u-a/)
  assert.doesNotMatch(textOf(outcome), /人物档案正本/)
  assert.doesNotMatch(textOf(outcome), /小 A/)
})
