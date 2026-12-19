/** UI 沙箱：iframe 属性、CSP、srcdoc 与 postMessage 校验。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SANDBOX_FORBIDDEN_TOKENS,
  SANDBOX_IFRAME_SANDBOX,
  SANDBOX_MESSAGE_TYPE,
  checkSandboxMessage,
  isSandboxMessage,
  sandboxCsp,
  sandboxDocument,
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
