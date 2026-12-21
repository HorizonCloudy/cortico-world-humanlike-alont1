/** UI 沙箱：iframe 属性、CSP、srcdoc 与 postMessage 校验。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SANDBOX_ACTION_PATTERN,
  SANDBOX_FORBIDDEN_ACTIONS,
  SANDBOX_FORBIDDEN_TOKENS,
  SANDBOX_IFRAME_SANDBOX,
  SANDBOX_MAX_MESSAGE_BYTES,
  SANDBOX_MESSAGE_TYPE,
  checkSandboxAction,
  checkSandboxMessage,
  checkSandboxReply,
  isForbiddenSandboxAction,
  isSandboxActionPayload,
  isSandboxMessage,
  isSandboxReadyPayload,
  isSandboxReplyPayload,
  sandboxBridgeScript,
  sandboxCsp,
  sandboxDocument,
  sandboxNonce,
  sandboxScriptJson,
} from '../src/sandbox.ts'

test('iframe sandbox 只有 allow-scripts，不含 same-origin/top-navigation/popups', () => {
  assert.equal(SANDBOX_IFRAME_SANDBOX, 'allow-scripts')
  for (const token of SANDBOX_FORBIDDEN_TOKENS) {
    assert.equal(SANDBOX_IFRAME_SANDBOX.includes(token), false, token)
  }
})

test('CSP：默认全禁，挡网络、表单、对象与外部脚本', () => {
  const csp = sandboxCsp()
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /connect-src 'none'/)
  assert.match(csp, /script-src 'none'/)
  assert.match(csp, /object-src 'none'/)
  assert.match(csp, /form-action 'none'/)
  assert.doesNotMatch(csp, /allow-same-origin|unsafe-eval/)

  const withNonce = sandboxCsp({ nonce: 'abc123' })
  assert.match(withNonce, /script-src 'nonce-abc123'/)
  // 不合法的 nonce 不放行脚本。
  assert.match(sandboxCsp({ nonce: 'bad nonce' }), /script-src 'none'/)
})

test('sandboxDocument：CSP meta 在任何内容之前，脚本只在有 nonce 时带 nonce', () => {
  const doc = sandboxDocument({
    html: '<p>包内容</p>',
    svg: '<svg></svg>',
    script: 'parent.postMessage({}, "*")',
    nonce: 'n1',
    title: '<标题>',
  })
  const cspAt = doc.indexOf('Content-Security-Policy')
  const contentAt = doc.indexOf('<p>包内容</p>')
  assert.ok(cspAt > 0 && contentAt > cspAt)
  assert.match(doc, /<script nonce="n1">/)
  assert.match(doc, /&lt;标题&gt;/)

  const noNonce = sandboxDocument({ script: 'x()' })
  assert.match(noNonce, /<script>/)
  assert.match(noNonce, /script-src 'none'/)
})

test('消息校验：来源窗口、schema 与 id 三者都过才收；不看 origin', () => {
  const good = { type: SANDBOX_MESSAGE_TYPE, id: 'req-1', payload: { value: 1 } }
  assert.equal(isSandboxMessage(good), true)
  assert.equal(isSandboxMessage({ ...good, type: 'other' }), false)
  assert.equal(isSandboxMessage({ ...good, id: 'bad id!' }), false)
  assert.equal(isSandboxMessage({ ...good, extra: true }), false)
  assert.equal(isSandboxMessage('text'), false)

  assert.deepEqual(checkSandboxMessage(good, { sourceMatches: true, expectedId: 'req-1' }), {
    ok: true,
    message: good,
  })
  assert.equal(checkSandboxMessage(good, { sourceMatches: false }).ok, false)
  assert.equal(checkSandboxMessage(good, { sourceMatches: true, expectedId: 'req-2' }).ok, false)
  assert.equal(checkSandboxMessage({ type: 'other' }, { sourceMatches: true }).ok, false)
})

test('sandboxDocument：多段脚本各一个 script 标签，共用同一个 nonce', () => {
  const doc = sandboxDocument({
    html: '<button>go</button>',
    scripts: ['bridge()', 'pack()'],
    nonce: 'n2',
  })
  assert.equal((doc.match(/<script nonce="n2">/g) ?? []).length, 2)
  assert.match(doc, /<script nonce="n2">bridge\(\)<\/script>/)
  assert.match(doc, /<script nonce="n2">pack\(\)<\/script>/)
  // 没有 nonce 时多段脚本同样不放行。
  const bare = sandboxDocument({ scripts: ['x()'] })
  assert.match(bare, /script-src 'none'/)
  assert.match(bare, /<script>x\(\)<\/script>/)
})

test('动作负载：ready / action / reply 的 schema 收缩到固定字段', () => {
  assert.equal(isSandboxReadyPayload({ kind: 'ready' }), true)
  assert.equal(isSandboxReadyPayload({ kind: 'ready', extra: 1 }), false)
  assert.equal(isSandboxReadyPayload({ kind: 'action' }), false)

  assert.equal(isSandboxActionPayload({ kind: 'action', action: 'panel.read' }), true)
  assert.equal(isSandboxActionPayload({ kind: 'action', action: 'panel.read', args: ['x'] }), true)
  assert.equal(isSandboxActionPayload({ kind: 'action', action: 'Panel.Read' }), false)
  assert.equal(isSandboxActionPayload({ kind: 'action', action: 'panel.read', args: 'x' }), false)
  assert.equal(isSandboxActionPayload({ kind: 'action', action: 'panel.read', extra: 1 }), false)

  assert.equal(isSandboxReplyPayload({ kind: 'reply', ok: true, result: 1 }), true)
  assert.equal(isSandboxReplyPayload({ kind: 'reply', ok: false, error: '不' }), true)
  assert.equal(isSandboxReplyPayload({ kind: 'reply', ok: 'yes' }), false)
  assert.equal(isSandboxReplyPayload({ kind: 'reply', ok: true, extra: 1 }), false)
  assert.equal(SANDBOX_ACTION_PATTERN.test('module.info'), true)
  assert.equal(SANDBOX_ACTION_PATTERN.test('../escape'), false)
})

test('授权类动作硬拒：名单里的动作永远不转发', () => {
  for (const action of SANDBOX_FORBIDDEN_ACTIONS) {
    assert.equal(isForbiddenSandboxAction(action), true, action)
  }
  assert.equal(isForbiddenSandboxAction('panel.read'), false)
  assert.equal(isForbiddenSandboxAction('confirm '), false)
})

test('checkSandboxAction：来源、schema、白名单、硬拒与体积逐项判定', () => {
  const action = {
    type: SANDBOX_MESSAGE_TYPE,
    id: 'req-1',
    payload: { kind: 'action', action: 'panel.read', args: ['scene'] },
  }
  const allowed = ['panel.read']
  assert.equal(checkSandboxAction(action, { sourceMatches: true, allowedActions: allowed }).ok, true)
  assert.equal(checkSandboxAction(action, { sourceMatches: false, allowedActions: allowed }).ok, false)
  assert.equal(checkSandboxAction(action, { sourceMatches: true, allowedActions: [] }).ok, false)
  assert.equal(
    checkSandboxAction(
      { ...action, payload: { kind: 'action', action: 'confirm', args: ['x'] } },
      // 即使白名单误收了 confirm，也硬拒。
      { sourceMatches: true, allowedActions: ['confirm'] },
    ).ok,
    false,
  )
  assert.equal(
    checkSandboxAction(
      { ...action, payload: { kind: 'action', action: 'panel.read', extra: 1 } },
      { sourceMatches: true, allowedActions: allowed },
    ).ok,
    false,
  )
  const huge = 'x'.repeat(SANDBOX_MAX_MESSAGE_BYTES + 1)
  assert.equal(
    checkSandboxAction(
      { ...action, payload: { kind: 'action', action: 'panel.read', args: [huge] } },
      { sourceMatches: true, allowedActions: allowed },
    ).ok,
    false,
  )
})

test('checkSandboxReply：来源必须是父页，id 必须是待处理请求', () => {
  const reply = { type: SANDBOX_MESSAGE_TYPE, id: 'req-1', payload: { kind: 'reply', ok: true } }
  assert.equal(checkSandboxReply(reply, { sourceMatches: true }).ok, true)
  assert.equal(checkSandboxReply(reply, { sourceMatches: false }).ok, false)
  assert.equal(
    checkSandboxReply(reply, { sourceMatches: true, pendingIds: new Set(['req-2']) }).ok,
    false,
  )
  assert.equal(
    checkSandboxReply(
      { ...reply, payload: { kind: 'reply', ok: true, extra: 1 } },
      { sourceMatches: true },
    ).ok,
    false,
  )
})

test('nonce：16 字节十六进制，缺省随机，字节数不对就拒绝', () => {
  const bytes = Uint8Array.from({ length: 16 }, (_, index) => index)
  assert.equal(sandboxNonce(() => bytes), '000102030405060708090a0b0c0d0e0f')
  assert.equal(sandboxNonce().length, 32)
  assert.match(sandboxNonce(), /^[0-9a-f]{32}$/)
  assert.throws(() => sandboxNonce(() => new Uint8Array(8)), /16 字节/)
})

test('sandboxScriptJson：<、>、& 与行分隔符都不会提前闭合脚本', () => {
  const text = sandboxScriptJson({ html: '</script><img src=x>', sep: '\u2028\u2029' })
  assert.doesNotMatch(text, /<\/script>/)
  assert.match(text, /\\u003c\/script\\u003e/)
  assert.match(text, /\\u2028\\u2029/)
  assert.throws(() => sandboxScriptJson(() => {}), /JSON/)
})

test('bridgeScript：只暴露 action，不暴露 ctx / invoke / ui / 存储', () => {
  const script = sandboxBridgeScript()
  assert.match(script, /Object\.defineProperty\(window, "humanlike"/)
  assert.match(script, /action: action/)
  assert.match(script, /event\.source !== parentWindow/)
  assert.match(script, /kind: 'ready'|kind: "ready"/)
  assert.doesNotMatch(script, /ctx\.invoke|\binvoke\b|ctx\.ui|\bui\./)
  assert.doesNotMatch(script, /localStorage|sessionStorage|document\.cookie/)
  assert.doesNotMatch(script, /<\/script>/i)
})

test('checkSandboxAction：JSON 序列化不了的负载拒绝而不抛错；args 缺省补空数组', () => {
  const cyclic: unknown[] = []
  cyclic.push(cyclic)
  const base = { type: SANDBOX_MESSAGE_TYPE, id: 'req-1' }
  const check = { sourceMatches: true, allowedActions: ['panel.read'] }
  assert.equal(
    checkSandboxAction({ ...base, payload: { kind: 'action', action: 'panel.read', args: cyclic } }, check).ok,
    false,
  )
  assert.equal(
    checkSandboxAction({ ...base, payload: { kind: 'action', action: 'panel.read', args: [1n] } }, check).ok,
    false,
  )
  const filled = checkSandboxAction({ ...base, payload: { kind: 'action', action: 'panel.read' } }, check)
  assert.equal(filled.ok, true)
  if (filled.ok) assert.deepEqual(filled.message.payload.args, [])
})
