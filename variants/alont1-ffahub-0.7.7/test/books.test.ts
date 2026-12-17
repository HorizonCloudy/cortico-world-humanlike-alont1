import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import type { TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HumanlikeWorld } from '../src/world.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { createBooks } from '../src/books.ts'
import { JSDOM } from 'jsdom'

const issuer = 'https://ffahub.net'
const hub = 'https://8.148.13.225:8443'
const books = 'https://8.137.59.209/humanlike-books/v1/books'
const token = 'fixture_books_token'
const state = {
  enabled: true, contributing: true, policy: { read: true, publish: false },
  canRead: true, canPublish: false,
}

function fixture(t: TestContext, pairingOrigin = hub) {
  const calls: Array<{path: string, data: Record<string, any>}> = []
  const secrets = new Map<string, string>()
  const ctx = {
    secret: (k: string) => secrets.get(k) ?? '',
    storeSecret: (k: string, v: string) => secrets.set(k, v),
  }
  const approval = { installationId: '',
    status: 'approved', accessToken: token, subject: 'bot-1',
    issuer, audience: 'humanlike-books', expiresAt: Date.now() + 300000,
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-books-'))
  const world = new HumanlikeWorld({ dataDir, timezone: 'UTC', booksSecrets: ctx,
    cfg: { ...HUMANLIKE_DEFAULTS, books: { enabled: true } } })
  t.after(async () => {
    await world.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.ok(url.startsWith(hub + '/v1/pairings') || url === books)
    assert.equal(new Headers(options.headers).get('authorization') ?? undefined, url === books ? 'Bearer ' + token : undefined)
    assert.equal(options.redirect, 'error')
    assert.equal(options.method, 'POST')
    const path = new URL(url).pathname
    const data = JSON.parse(String(options.body))
    calls.push({ path, data })
    const reply = (result: unknown) => Response.json({ ok: true, result })
    if (path === '/v1/pairings') {
      approval.installationId = data.installationId
      return reply({
        pairingId: 'p', challenge: 'c', pollingSecret: 'private-poll', shortCode: '1234ABCD',
        verificationUri: pairingOrigin + '/?pair=p', expiresIn: 300,
      })
    }
    if (path === '/v1/pairings/prove') return reply({ proved: true })
    if (path === '/v1/pairings/poll') return reply(approval)
    assert.equal(path, '/humanlike-books/v1/books')
    if (data.id === 'fail') return Response.json({ ok: false, message: '拒绝 ' + token }, { status: 403 })
    if (data.id === 'leak') return reply(data)
    return reply(state)
  })
  const ui = async (method: string, args: unknown[] = []) =>
    await world.webUi().invoke!('books', method, args) as Record<string, unknown>
  const tool = async (args: Record<string, unknown>) =>
    String(await world.tools().find(x => x.name === 'humanlike_books')!.handler(args, {} as never))
  return { world, calls, secrets, ctx, approval, ui, tool, dataDir }
}

test('books are opt-in and independent of voice. Loading and inspecting UI stay offline', async t => {
  const { world, calls, ui, tool, dataDir } = fixture(t)
  const disabled = new HumanlikeWorld({ cfg: HUMANLIKE_DEFAULTS, timezone: 'UTC', dataDir })
  assert.ok(!disabled.tools().some(x => x.name === 'humanlike_books'))
  assert.ok(!disabled.webUi().panels?.some(x => x.id === 'books'))
  assert.equal(world.tools().filter(x => x.name === 'humanlike_books').length, 1)
  assert.ok(world.webUi().panels?.some(x => x.id === 'books'))
  assert.equal((await ui('info')).manage, hub + '/?page=bots')
  await assert.rejects(tool({ action: 'status' }), /配对/)
  assert.equal(calls.length, 0)
})

test('signed humanlike-books pair rejects wrong identity and never exposes credentials or selects primary', async t => {
  const { calls, ui, approval, secrets, ctx } = fixture(t)
  const view = { url: hub + '/?pair=p', code: '1234ABCD' }
  assert.deepEqual(await ui('begin'), view)
  assert.deepEqual(await ui('begin'), view)
  const { service, installationId, publicKey } = calls[0].data
  assert.equal(service, 'humanlike-books')
  assert.equal(publicKey.d, undefined)
  const [header, payload, signature] = calls[1].data.signature.split('.')
  const decode = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString())
  assert.deepEqual(decode(header), { alg: 'EdDSA' })
  assert.deepEqual(decode(payload), { pairingId: 'p', challenge: 'c', installationId, service })
  assert.ok(verify(null, Buffer.from(header + '.' + payload),
    createPublicKey({ key: publicKey, format: 'jwk' }), Buffer.from(signature, 'base64url')))
  for (const key of ['issuer', 'audience', 'installationId'] as const) {
    const value = approval[key]
    approval[key] = 'playbooks'
    await assert.rejects(ui('complete'), /不匹配/)
    approval[key] = value
    assert.equal(secrets.size, 0)
  }
  assert.deepEqual(await ui('complete'), { subject: 'bot-1', installationId, expiresAt: approval.expiresAt })
  assert.deepEqual([...secrets.keys()], ['FFA_HUMANLIKE_BOOKS_INSTALLATION'])
  assert.ok(calls.every(({ path }) => path.startsWith('/v1/pairings')))
  assert.deepEqual(await ui('status'), { ...state, subject: 'bot-1', installationId })
  assert.equal((await createBooks(ctx).invoke('info')).subject, 'bot-1')
})

test('each valid call sends only its arguments and the dedicated token', async t => {
  const { ui, tool, calls, world } = fixture(t)
  await ui('begin')
  await ui('complete')
  for (const args of [
    { action: 'status' }, { action: 'switch', enabled: false }, { action: 'switch', contributing: false },
    { action: 'switch', enabled: true, contributing: true },
    { action: 'search', mine: true }, { action: 'search', mine: false, q: '口风' },
    { action: 'search', q: '文件 备份', cursor: 2 }, { action: 'read', id: 'b2' }, { action: 'hide', id: 'b2' },
    { action: 'publish', cover: '📘'.repeat(100), body: '文'.repeat(8000), parent: 'b1' },
  ]) {
    assert.deepEqual(JSON.parse(await tool(args)), state)
    assert.deepEqual(calls.at(-1), { path: '/humanlike-books/v1/books', data: args })
  }
  await assert.rejects(tool({ action: 'read', id: 'fail' }), e => e instanceof Error && e.message.includes('403') && !e.message.includes(token))
  const count = calls.length
  for (const args of [
    { action: 'switch' }, { action: 'switch', enabled: 1 }, { action: 'switch', policy: {} },
    { action: 'policy' }, { action: 'ownerHide', id: 'b1' }, { action: 'hide', adminKey: 'invalid' },
    { action: 'search', mine: 'true' }, { action: 'read', id: 'b2', mine: true },
    { action: 'approve', id: 'b2' }, { action: 'publish', cover: 'x', body: 'y', state: 'approved' },
    { action: 'search', cursor: -1 }, { action: 'status', token: 'override' }, { action: 'read' },
    { action: 'publish', cover: '字'.repeat(101), body: 'a' },
    { action: 'publish', cover: '说明', body: '字'.repeat(8001) },
    { action: 'publish', cover: '说明', body: ' ' },
  ]) await assert.rejects(tool(args))
  await world.stop()
  await assert.rejects(tool({ action: 'status' }))
  assert.equal(calls.length, count)
})

test('pairing links must match the approved transport even if the issuer differs', async t => {
  const { ui, calls } = fixture(t, issuer)
  await assert.rejects(ui('begin'), /配对响应无效/)
  assert.equal(calls.length, 1)
})

test('panel alone sends the device-bound secret for permission changes and hiding while off', async t => {
  const { ui, calls, secrets } = fixture(t)
  await ui('begin')
  const { installationId } = await ui('complete')
  const { adminKey } = JSON.parse([...secrets.values()][0])
  assert.ok(/^[0-9a-f]{64}$/.test(adminKey))
  assert.equal(createHash('sha256').update(adminKey).digest('hex'), calls[0].data.deviceId)
  assert.ok(!JSON.stringify(calls).includes(adminKey))
  assert.ok(!JSON.stringify(await ui('info')).includes(adminKey))
  const count = calls.length
  await assert.rejects(ui('policy', [true, true, 'wrong-installation']))
  await assert.rejects(ui('policy', [true, true, 'override', installationId]))
  await assert.rejects(ui('policy', [false, true, installationId]))
  await assert.rejects(ui('ownerHide', ['b2', 'override', installationId]))
  assert.equal(calls.length, count)
  await ui('policy', [false, false, installationId])
  assert.deepEqual(calls.at(-1)!.data, { action: 'policy', adminKey, read: false, publish: false })
  await ui('ownerHide', ['b2', installationId])
  assert.deepEqual(calls.at(-1)!.data, { action: 'ownerHide', adminKey, id: 'b2' })
  await assert.rejects(ui('ownerHide', ['leak', installationId]), e => e instanceof Error && !e.message.includes(adminKey))
})

test('console bundle pairs and shows effective permissions without displaying secrets', async t => {
  const { ui, calls } = fixture(t)
  const { window } = new JSDOM('<!doctype html><body></body>')
  const doc = window.document as Document
  const previous = globalThis.document
  globalThis.document = doc
  t.after(() => {
    globalThis.document = previous
    window.close()
  })
  const root = doc.body
  const el = doc.createElement('section')
  const { default: client } = await import(new URL('../dist/console.js', import.meta.url).href)
  await client.panels.books.mount({
    root, signal: new AbortController().signal, invoke: ui, ui: { sheet: () => ({ el, body: el }) },
  })
  const click = async (text: string) => {
    const button = [...root.querySelectorAll('button')].find(b => b.textContent === text)
    assert.ok(button && !button.hidden && !button.disabled)
    button.click()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(calls.length, 0)
  await click('配对 bot')
  assert.match(root.textContent!, /1234ABCD/)
  await click('已在 Hub 授权，完成配对')
  await click('查看与设置权限')
  assert.match(root.textContent!, /生效权限　查阅 开　投稿 关/)
  assert.match(root.textContent!, /非公开待审区.*人工审核员可见全文.*批准后才进入公共区/)
  assert.ok(!root.innerHTML.includes(token))
  const [read, publish] = root.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
  read.click()
  assert.ok(!publish.checked && publish.disabled)
  await click('保存本安装权限')
  assert.equal(calls.at(-2)!.data.action, 'policy')
  assert.equal(calls.at(-2)!.data.read, false)
  assert.ok(!root.innerHTML.includes(calls.at(-2)!.data.adminKey))
})
