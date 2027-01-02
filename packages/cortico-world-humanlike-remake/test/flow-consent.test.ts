/**
 * pack.run 事前明示例外通道与自动流程隔离（#122）：壳侧台账、面板与模型路径。
 *
 * 覆盖：
 * - 事前明示按「包 id + 内容哈希」保存；固定警示与免责文案由壳下发（作者不能改写）；
 * - 前置条件未满足（默认阻断 / worker 档 / 没有 flow pack.run）时不能明示；
 * - 可随时撤销；包内容一变旧确认失效（stale）；
 * - 有事前明示但隔离档不符（worker / 阻断）时共享判定仍跳过；
 * - 模型经 humanlike_exec 调 pack.run 的逐次确认不受事前明示影响。
 *
 * 自动流程执行器（#119/#121）落地前，步骤跳过与回执由共享判定 decideFlowPackRun 表达并测试。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import {
  FLOW_PACK_RUN_CONSENT_COPY,
  PACK_IMPLEMENTATION,
  decideFlowPackRun,
  type IsolationLevel,
} from 'humanlike-playbook-schema'
import { FlowConsentStore } from '../src/reviewed/flow-consent.ts'
import { authorizeAndExec, askPrivate, invokePanel } from './helpers/default-pack.ts'
import { packHarness, type PackHarness } from './helpers/pack-harness.ts'
import { writePack } from './helpers/pack.ts'

const PACK = 'flow-consent-test'
const PACK_VERSION = '0.1.0'
const MODULE = 'calc'
const CODE_FILE = 'modules/calc/run.mjs'

/** 包代码：收到工具调用时把工具 id 与入参拼成一句可断言正文。 */
const CODE = [
  'export function run(context) {',
  '  if (context.tool === undefined) return { started: true };',
  '  return `${context.tool}:${context.args.amount}`;',
  '}',
  '',
].join('\n')

interface FlowConsentSnapshot {
  pack: { id: string; version: string; hash: string; author?: string } | null
  runnable: boolean
  isolation: { level: IsolationLevel; needsPrompt: boolean; changed: boolean } | null
  consent: { granted: boolean; stale: boolean; grantedAt?: string }
  canGrant: boolean
  blockers: string[]
  tools: Array<{
    moduleId: string
    toolId: string
    callers: string[]
    flowCallable: boolean
    permissions: string[]
  }>
  copy: typeof FLOW_PACK_RUN_CONSENT_COPY
  saved?: boolean
}

const readConsent = (h: PackHarness): Promise<FlowConsentSnapshot> =>
  invokePanel(h, 'flowConsent') as Promise<FlowConsentSnapshot>

async function consentHarness(t: TestContext): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'flow-consent-',
    botDirPrefix: 'flow-consent-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
    start: false,
  })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    version: PACK_VERSION,
    code: { [CODE_FILE]: CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        tools: [
          {
            id: 'double',
            implementation: PACK_IMPLEMENTATION,
            permissions: ['state.write.calc'],
            callers: ['model', 'flow'],
            input: {
              type: 'object',
              properties: { amount: { type: 'number' } },
              required: ['amount'],
              additionalProperties: false,
              description: '把幅度交给包内代码算一遍',
            },
          },
          {
            id: 'model_only',
            implementation: PACK_IMPLEMENTATION,
            permissions: [],
            callers: ['model'],
          },
        ],
      },
    ],
  })
  h.world.refresh()
  await h.world.start(h.host)
  await askPrivate(h, '算一下？')
  return h
}

async function chooseIsolation(h: PackHarness, level: IsolationLevel): Promise<FlowConsentSnapshot> {
  const snapshot = await readConsent(h)
  assert.ok(snapshot.pack !== null, '应有当前包')
  await invokePanel(h, 'setIsolation', [{ packId: snapshot.pack.id, hash: snapshot.pack.hash, level }])
  return readConsent(h)
}

test('初始快照：固定文案由壳下发；默认阻断（前置条件不满足）不能做也不能存事前明示', async (t) => {
  const h = await consentHarness(t)
  const snapshot = await readConsent(h)
  assert.ok(snapshot.pack !== null)
  assert.equal(snapshot.pack.id, PACK)
  assert.equal(snapshot.pack.version, PACK_VERSION)
  assert.match(snapshot.pack.hash, /^[0-9a-f]{64}$/)
  assert.equal(snapshot.runnable, true)
  assert.deepEqual(snapshot.isolation, { level: 'block', needsPrompt: true, changed: false })
  assert.deepEqual(snapshot.consent, { granted: false, stale: false })
  assert.equal(snapshot.canGrant, false)
  assert.ok(snapshot.blockers.some((item) => /子进程/.test(item)), JSON.stringify(snapshot.blockers))
  // 固定文案由壳下发，与共享包常量逐字一致。
  assert.deepEqual(snapshot.copy, FLOW_PACK_RUN_CONSENT_COPY)
  // 工具与权限如实列出：只有 callers 含 flow 的 pack.run 工具可被自动流程调用。
  const double = snapshot.tools.find((tool) => tool.toolId === 'double')
  const modelOnly = snapshot.tools.find((tool) => tool.toolId === 'model_only')
  assert.deepEqual(double, {
    moduleId: MODULE,
    toolId: 'double',
    callers: ['model', 'flow'],
    flowCallable: true,
    permissions: ['state.write.calc'],
  })
  assert.equal(modelOnly?.flowCallable, false)
  assert.deepEqual(modelOnly?.callers, ['model'])

  // 前置条件未满足：肯定按钮对应的写入被服务端拒绝。
  await assert.rejects(
    invokePanel(h, 'setFlowConsent', [
      { packId: snapshot.pack.id, hash: snapshot.pack.hash, granted: true },
    ]),
    /子进程/,
  )
  // 面板看到的包与当前包不一致：不能保存给别的版本。
  await assert.rejects(
    invokePanel(h, 'setFlowConsent', [
      { packId: PACK, hash: 'f'.repeat(64), granted: true },
    ]),
    /重新读取/,
  )
  // 没带布尔值：参数错误。
  await assert.rejects(
    invokePanel(h, 'setFlowConsent', [{ packId: PACK, hash: snapshot.pack.hash, granted: 'yes' }]),
    /布尔/,
  )
})

test('子进程档后可保存事前明示：按包 id + 内容哈希落盘，可随时撤销', async (t) => {
  const h = await consentHarness(t)
  const afterIsolation = await chooseIsolation(h, 'subprocess')
  assert.equal(afterIsolation.isolation?.level, 'subprocess')
  assert.equal(afterIsolation.canGrant, true, JSON.stringify(afterIsolation.blockers))
  assert.deepEqual(afterIsolation.blockers, [])

  const snapshot = afterIsolation
  const saved = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: snapshot.pack?.hash, granted: true },
  ])) as FlowConsentSnapshot
  assert.equal(saved.saved, true)
  assert.equal(saved.consent.granted, true)
  assert.equal(saved.consent.stale, false)
  assert.equal(typeof saved.consent.grantedAt, 'string')
  assert.match(saved.consent.grantedAt ?? '', /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(saved.copy.label, '高风险 · 自动运行包代码')

  // 落盘：按包 id + 内容哈希保存，且经过签名（顶层含 mac）。
  const path = join(h.dataDir, 'humanlike-remake', 'flow-consent.json')
  assert.equal(existsSync(path), true)
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  assert.equal(typeof raw['mac'], 'string')
  const book = new FlowConsentStore(h.dataDir).book()
  assert.deepEqual(book[PACK], { hash: snapshot.pack?.hash, grantedAt: saved.consent.grantedAt })
  assert.equal(new FlowConsentStore(h.dataDir).lookup(PACK, snapshot.pack?.hash ?? '').granted, true)
  assert.equal(new FlowConsentStore(h.dataDir).lookup(PACK, 'b'.repeat(64)).stale, true)

  // 重新读取快照仍是已允许。
  assert.equal((await readConsent(h)).consent.granted, true)

  // 随时撤销：记录清除，快照回到未允许。
  const revoked = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: snapshot.pack?.hash, granted: false },
  ])) as FlowConsentSnapshot
  assert.equal(revoked.saved, true)
  assert.deepEqual(revoked.consent, { granted: false, stale: false })
  assert.deepEqual(new FlowConsentStore(h.dataDir).book(), {})
})

test('有事前明示但隔离档不符（worker / 阻断）不运行：共享判定跳过', async (t) => {
  const h = await consentHarness(t)
  await chooseIsolation(h, 'subprocess')
  const before = await readConsent(h)
  await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: before.pack?.hash, granted: true },
  ])

  const asWorker = await chooseIsolation(h, 'worker')
  // 同包同哈希：事前明示记录还在，但前置条件已不满足（worker 档被自动流程禁用）。
  assert.equal(asWorker.consent.granted, true)
  assert.equal(asWorker.canGrant, false)
  assert.ok(asWorker.blockers.some((item) => /worker/.test(item)), JSON.stringify(asWorker.blockers))
  const workerDecision = decideFlowPackRun({
    callers: ['model', 'flow'],
    isolation: asWorker.isolation ?? { level: 'worker', needsPrompt: false, changed: false },
    consent: asWorker.consent,
  })
  assert.equal(workerDecision.allowed, false)
  if (!workerDecision.allowed) assert.equal(workerDecision.code, 'isolation_worker')

  const asBlock = await chooseIsolation(h, 'block')
  assert.equal(asBlock.consent.granted, true)
  const blockDecision = decideFlowPackRun({
    callers: ['model', 'flow'],
    isolation: asBlock.isolation ?? { level: 'block', needsPrompt: false, changed: false },
    consent: asBlock.consent,
  })
  assert.equal(blockDecision.allowed, false)
  if (!blockDecision.allowed) assert.equal(blockDecision.code, 'isolation_blocked')

  // 子进程档 + 有效事前明示才放行（受审代码复核通过）。
  const back = await chooseIsolation(h, 'subprocess')
  assert.deepEqual(
    decideFlowPackRun({
      callers: ['model', 'flow'],
      isolation: back.isolation ?? { level: 'subprocess', needsPrompt: false, changed: false },
      consent: back.consent,
    }),
    { allowed: true },
  )
  // 仅模型工具即使有明示，callers 不含 flow 也不被自动流程调用。
  assert.equal(
    decideFlowPackRun({
      callers: ['model'],
      isolation: back.isolation ?? { level: 'subprocess', needsPrompt: false, changed: false },
      consent: back.consent,
    }).allowed,
    false,
  )
})

test('包内容一变旧事前明示失效（stale），需对新内容重新明示', async (t) => {
  const h = await consentHarness(t)
  const first = await chooseIsolation(h, 'subprocess')
  const granted = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: first.pack?.hash, granted: true },
  ])) as FlowConsentSnapshot
  assert.equal(granted.consent.granted, true)

  // 改动包代码：内容哈希变化，旧的隔离选择与事前明示都不能沿用。
  writeFileSync(join(h.dataDir, 'humanlike-remake', 'packs', PACK, CODE_FILE), `${CODE}\n// changed\n`)
  h.world.refresh()
  const changed = await readConsent(h)
  assert.notEqual(changed.pack?.hash, first.pack?.hash)
  assert.equal(changed.consent.granted, false)
  assert.equal(changed.consent.stale, true)
  assert.equal(changed.consent.grantedAt, granted.consent.grantedAt)
  assert.equal(changed.isolation?.needsPrompt, true)
  assert.equal(changed.isolation?.changed, true)

  // 旧面板身份不能保存到新内容，也不能借旧确认放行。
  await assert.rejects(
    invokePanel(h, 'setFlowConsent', [
      { packId: PACK, hash: first.pack?.hash, granted: true },
    ]),
    /重新读取/,
  )
  const staleDecision = decideFlowPackRun({
    callers: ['model', 'flow'],
    isolation: changed.isolation ?? { level: 'block', needsPrompt: true, changed: true },
    consent: changed.consent,
  })
  assert.equal(staleDecision.allowed, false)
  if (!staleDecision.allowed) assert.equal(staleDecision.code, 'isolation_blocked')

  // 新内容重新选子进程档并重新明示：新哈希生效。
  const renewedIsolation = await chooseIsolation(h, 'subprocess')
  assert.equal(renewedIsolation.isolation?.needsPrompt, false)
  const renewed = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: renewedIsolation.pack?.hash, granted: true },
  ])) as FlowConsentSnapshot
  assert.equal(renewed.consent.granted, true)
  assert.equal(renewed.consent.stale, false)
  assert.notEqual(renewed.consent.grantedAt === undefined, true)
})

test('台账签名：缺签名或被改的 flow-consent.json 不算确认（fail-closed）', async (t) => {
  const h = await consentHarness(t)
  const snapshot = await chooseIsolation(h, 'subprocess')
  const path = join(h.dataDir, 'humanlike-remake', 'flow-consent.json')
  const granted = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: snapshot.pack?.hash, granted: true },
  ])) as FlowConsentSnapshot
  assert.equal(granted.consent.granted, true)

  // 未签名伪造记录（删掉 mac）：世界带完整性校验，不能当作已确认。
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  delete parsed['mac']
  writeFileSync(path, JSON.stringify(parsed))
  const unsigned = await readConsent(h)
  assert.equal(unsigned.consent.granted, false)
  assert.equal(unsigned.consent.stale, false)

  // 签名不符的记录：同样不算确认。
  const forged = { ...parsed, mac: '0'.repeat(64) }
  writeFileSync(path, JSON.stringify(forged))
  const invalid = await readConsent(h)
  assert.equal(invalid.consent.granted, false)
  assert.equal(invalid.consent.stale, false)
})

test('包改成纯数据后：旧的事前明示记录仍在面板可见并可撤销', async (t) => {
  const h = await consentHarness(t)
  const before = await chooseIsolation(h, 'subprocess')
  const granted = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: before.pack?.hash, granted: true },
  ])) as FlowConsentSnapshot
  assert.equal(granted.consent.granted, true)

  // 同名包换成纯数据包（没有代码与 pack.run 工具）：内容哈希变化，旧明示 stale。
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK)
  rmSync(packDir, { recursive: true, force: true })
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    version: PACK_VERSION,
    modules: [{ id: 'm1', when: ['always'], inject: ['turn_event'], tools: [] }],
  })
  h.world.refresh()
  const after = await readConsent(h)
  assert.equal(after.runnable, false)
  assert.equal(after.consent.granted, false)
  assert.equal(after.consent.stale, true)
  assert.equal(after.consent.grantedAt, granted.consent.grantedAt)
  // 纯数据包不能再明示（grants 分支拒绝）……
  await assert.rejects(
    invokePanel(h, 'setFlowConsent', [
      { packId: PACK, hash: after.pack?.hash, granted: true },
    ]),
    /没有代码或脚本/,
  )
  // ……但旧记录仍可按当前包身份撤销。
  const revoked = (await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: after.pack?.hash, granted: false },
  ])) as FlowConsentSnapshot
  assert.equal(revoked.saved, true)
  assert.deepEqual(revoked.consent, { granted: false, stale: false })
  assert.deepEqual(new FlowConsentStore(h.dataDir).book(), {})
  assert.deepEqual((await readConsent(h)).consent, { granted: false, stale: false })
})

test('模型经 humanlike_exec 调 pack.run 的逐次确认不受事前明示影响', async (t) => {
  const h = await consentHarness(t)
  const snapshot = await chooseIsolation(h, 'subprocess')
  await invokePanel(h, 'setFlowConsent', [
    { packId: PACK, hash: snapshot.pack?.hash, granted: true },
  ])
  assert.equal((await readConsent(h)).consent.granted, true)

  // 即使已有事前明示，模型调用仍先登记 C 级逐次确认请求、不执行。
  const { before, after } = await authorizeAndExec(h, MODULE, 'double', { amount: 7 })
  assert.match(before, /未授权|C 级确认|已登记请求/)
  assert.ok(!before.includes('double:7'), before)
  assert.ok(after.includes('double:7'), after)
})

test('没有代码或没有 flow pack.run 工具的包：不能做也不需要事前明示', async (t) => {
  const dataOnly = await packHarness(t, {
    dataDirPrefix: 'flow-consent-data-',
    botDirPrefix: 'flow-consent-data-bot-',
    cfg: { enabled: true, activePack: 'data-only', packsRoot: '' },
    writeSettings: () => {},
  })
  writePack(join(dataOnly.dataDir, 'humanlike-remake', 'packs'), {
    id: 'data-only',
    modules: [{ id: 'm1', when: ['always'], inject: ['turn_event'], tools: [] }],
  })
  dataOnly.world.refresh()
  const snapshot = (await invokePanel(dataOnly, 'flowConsent')) as FlowConsentSnapshot
  assert.ok(snapshot.pack !== null)
  assert.equal(snapshot.runnable, false)
  assert.equal(snapshot.canGrant, false)
  assert.ok(snapshot.blockers.some((item) => /没有代码或脚本/.test(item)), JSON.stringify(snapshot.blockers))
  await assert.rejects(
    invokePanel(dataOnly, 'setFlowConsent', [
      { packId: 'data-only', hash: snapshot.pack.hash, granted: true },
    ]),
    /不需要事前明示/,
  )

  const noFlow = await packHarness(t, {
    dataDirPrefix: 'flow-consent-noflow-',
    botDirPrefix: 'flow-consent-noflow-bot-',
    cfg: { enabled: true, activePack: 'no-flow', packsRoot: '' },
    writeSettings: () => {},
    start: false,
  })
  writePack(join(noFlow.dataDir, 'humanlike-remake', 'packs'), {
    id: 'no-flow',
    version: PACK_VERSION,
    code: { [CODE_FILE]: CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        tools: [{ id: 'double', implementation: PACK_IMPLEMENTATION, permissions: [], callers: ['model'] }],
      },
    ],
  })
  noFlow.world.refresh()
  await noFlow.world.start(noFlow.host)
  const noFlowInitial = (await invokePanel(noFlow, 'flowConsent')) as FlowConsentSnapshot
  assert.equal(noFlowInitial.runnable, true)
  // 先选子进程档，此时才只剩「没有 callers 含 flow 的 pack.run 工具」这一条阻断项。
  const afterIsolation = await chooseIsolation(noFlow, 'subprocess')
  assert.equal(afterIsolation.canGrant, false)
  assert.ok(
    afterIsolation.blockers.some((item) => /没有 callers 含 flow 的 pack\.run 工具/.test(item)),
    JSON.stringify(afterIsolation.blockers),
  )
  await assert.rejects(
    invokePanel(noFlow, 'setFlowConsent', [
      { packId: 'no-flow', hash: afterIsolation.pack?.hash, granted: true },
    ]),
    /callers 含 flow/,
  )
})
