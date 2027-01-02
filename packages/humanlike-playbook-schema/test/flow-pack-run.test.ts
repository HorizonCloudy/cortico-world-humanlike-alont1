import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FLOW_PACK_RUN_CONSENT_COPY,
  decideFlowPackRun,
  flowPackRunConsentFor,
  parseFlowPackRunConsentBook,
  recordFlowPackRunConsent,
  revokeFlowPackRunConsent,
} from '../src/index.ts'
import type { FlowPackRunConsentLookup, IsolationLookup } from '../src/index.ts'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const AT = '2027-01-02T00:00:00.000Z'

const isolation = (over: Partial<IsolationLookup> = {}): IsolationLookup => ({
  level: 'subprocess',
  needsPrompt: false,
  changed: false,
  ...over,
})

const consent = (over: Partial<FlowPackRunConsentLookup> = {}): FlowPackRunConsentLookup => ({
  granted: false,
  stale: false,
  ...over,
})

/* ── 固定文案（作者不能改写） ─────────────────────────────────── */

test('固定文案：标签、警示、说明与按钮名逐字固定，由共享包唯一一份下发', () => {
  assert.equal(FLOW_PACK_RUN_CONSENT_COPY.label, '高风险 · 自动运行包代码')
  assert.equal(
    FLOW_PACK_RUN_CONSENT_COPY.warning,
    '此包可在没有聊天提示时运行代码。子进程权限模型本身不阻止联网。请确认你信任作者，并核对这次允许读取和写入的数据。',
  )
  assert.equal(
    FLOW_PACK_RUN_CONSENT_COPY.disclaimer,
    '签名和隔离不能保证代码没有风险。此选择只适用于当前包和当前内容，不能代替其他授权。你可以随时撤销。已经完成的操作不会自动撤回。',
  )
  assert.equal(FLOW_PACK_RUN_CONSENT_COPY.allowLabel, '我已了解风险，允许此版本在自动流程中运行')
  assert.equal(FLOW_PACK_RUN_CONSENT_COPY.keepBlockedLabel, '保持阻断')
  assert.equal(FLOW_PACK_RUN_CONSENT_COPY.revokeLabel, '撤销自动运行许可')
})

/* ── 事前明示档案：按包 id + 内容哈希 ──────────────────────────── */

test('事前明示：没有记录默认关闭；记录按包 id + 内容哈希生效', () => {
  assert.deepEqual(flowPackRunConsentFor({}, 'p', HASH_A), { granted: false, stale: false })

  const granted = recordFlowPackRunConsent({}, 'p', HASH_A, AT)
  assert.deepEqual(flowPackRunConsentFor(granted, 'p', HASH_A), { granted: true, stale: false, grantedAt: AT })
  // 别的包不受影响；包 id 叫 constructor 也不查原型。
  assert.deepEqual(flowPackRunConsentFor(granted, 'other', HASH_A), { granted: false, stale: false })
  assert.deepEqual(flowPackRunConsentFor({}, 'constructor', HASH_A), { granted: false, stale: false })
})

test('事前明示：包内容哈希一变旧确认失效（stale），不能沿用旧确认', () => {
  const book = recordFlowPackRunConsent({}, 'p', HASH_A, AT)
  const changed = flowPackRunConsentFor(book, 'p', HASH_B)
  assert.equal(changed.granted, false)
  assert.equal(changed.stale, true)
  assert.equal(changed.grantedAt, AT)

  // 重新明示新版本后以新哈希生效，旧哈希不再算数。
  const renewed = recordFlowPackRunConsent(book, 'p', HASH_B, AT)
  assert.equal(flowPackRunConsentFor(renewed, 'p', HASH_B).granted, true)
  assert.equal(flowPackRunConsentFor(renewed, 'p', HASH_A).granted, false)
})

test('事前明示：可随时撤销；坏条目与形状不对的档案按没有确认处理', () => {
  const book = recordFlowPackRunConsent({}, 'p', HASH_A, AT)
  const revoked = revokeFlowPackRunConsent(book, 'p')
  assert.deepEqual(flowPackRunConsentFor(revoked, 'p', HASH_A), { granted: false, stale: false })
  // 不改入参。
  assert.equal(flowPackRunConsentFor(book, 'p', HASH_A).granted, true)
  // 撤销不存在的包不报错。
  assert.deepEqual(revokeFlowPackRunConsent({}, 'p'), {})

  for (const bad of [null, [], 'x', 1, { p: null }, { p: [] }, { p: { hash: '', grantedAt: AT } }, { p: { hash: HASH_A } }, { p: { hash: HASH_A, grantedAt: 5 } }]) {
    assert.deepEqual(parseFlowPackRunConsentBook(bad), {}, JSON.stringify(bad))
  }
  const parsed = parseFlowPackRunConsentBook({
    p: { hash: HASH_A, grantedAt: AT, extra: 'ignored' },
    bad: { hash: HASH_A },
  })
  assert.deepEqual(parsed, { p: { hash: HASH_A, grantedAt: AT } })
})

/* ── 自动流程运行包代码的判定 ─────────────────────────────────── */

test('判定：callers 不含 flow 的 pack.run 不被流程调用', () => {
  for (const callers of [undefined, [], ['model']] as const) {
    const decision = decideFlowPackRun({
      callers,
      isolation: isolation(),
      consent: consent({ granted: true }),
    })
    assert.equal(decision.allowed, false)
    if (!decision.allowed) {
      assert.equal(decision.code, 'caller_not_allowed')
      assert.match(decision.reason, /callers 未包含 flow/)
    }
  }
})

test('判定：自动流程禁用 worker 档，即使已有事前明示也不运行', () => {
  const decision = decideFlowPackRun({
    callers: ['model', 'flow'],
    isolation: isolation({ level: 'worker' }),
    consent: consent({ granted: true }),
  })
  assert.equal(decision.allowed, false)
  if (!decision.allowed) {
    assert.equal(decision.code, 'isolation_worker')
    assert.match(decision.reason, /自动流程禁用 worker 档/)
    assert.match(decision.reason, /子进程/)
  }
})

test('判定：阻断档（含没选过与内容变更后默认）任何路径都不运行包代码', () => {
  const cases: Array<[IsolationLookup, RegExp, string]> = [
    [isolation({ level: 'block' }), /用户选择了阻断代码/, 'block'],
    [isolation({ level: 'block', needsPrompt: true, changed: false }), /尚未确认隔离级别，默认阻断/, 'unconfirmed'],
    [isolation({ level: 'block', needsPrompt: true, changed: true }), /包内容已变，旧的隔离选择作废，按阻断处理/, 'changed'],
  ]
  for (const [iso, pattern, name] of cases) {
    const decision = decideFlowPackRun({
      callers: ['flow'],
      isolation: iso,
      consent: consent({ granted: true }),
    })
    assert.equal(decision.allowed, false, name)
    if (!decision.allowed) {
      assert.equal(decision.code, 'isolation_blocked', name)
      assert.match(decision.reason, pattern, name)
    }
  }
})

test('判定：子进程档也必须有事前明示；没有或已因内容变化失效都跳过', () => {
  const missing = decideFlowPackRun({
    callers: ['model', 'flow'],
    isolation: isolation(),
    consent: consent(),
  })
  assert.equal(missing.allowed, false)
  if (!missing.allowed) {
    assert.equal(missing.code, 'consent_missing')
    assert.match(missing.reason, /事前明示/)
  }

  const stale = decideFlowPackRun({
    callers: ['model', 'flow'],
    isolation: isolation(),
    consent: consent({ stale: true }),
  })
  assert.equal(stale.allowed, false)
  if (!stale.allowed) {
    assert.equal(stale.code, 'consent_stale')
    assert.match(stale.reason, /失效/)
  }
})

test('判定：检查顺序是调用方 → 隔离档 → 明示 → 受审代码复核', () => {
  // 阻断且无明示：先报阻断，不先报明示缺失。
  const blocked = decideFlowPackRun({ callers: ['flow'], isolation: isolation({ level: 'block' }), consent: consent() })
  assert.equal(blocked.allowed, false)
  if (!blocked.allowed) assert.equal(blocked.code, 'isolation_blocked')

  // 明示缺失且复核失败：先报明示缺失。
  const noConsent = decideFlowPackRun({
    callers: ['flow'],
    isolation: isolation(),
    consent: consent(),
    reviewedProblem: '清单不一致',
  })
  assert.equal(noConsent.allowed, false)
  if (!noConsent.allowed) assert.equal(noConsent.code, 'consent_missing')

  // 明示有效但复核失败：不运行，原因带上复核结论。
  const failed = decideFlowPackRun({
    callers: ['flow'],
    isolation: isolation(),
    consent: consent({ granted: true }),
    reviewedProblem: '模块图文件在审查后被改过',
  })
  assert.equal(failed.allowed, false)
  if (!failed.allowed) {
    assert.equal(failed.code, 'reviewed_failed')
    assert.match(failed.reason, /受审代码复核未通过/)
    assert.match(failed.reason, /审查后被改过/)
  }
})

test('判定：只有 callers 含 flow + 子进程档 + 有效事前明示 + 复核通过才放行', () => {
  for (const callers of [['flow'], ['model', 'flow']] as const) {
    assert.deepEqual(
      decideFlowPackRun({
        callers,
        isolation: isolation({ level: 'subprocess' }),
        consent: consent({ granted: true, grantedAt: AT }),
      }),
      { allowed: true },
    )
  }
})
