import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { admin, signAdmin } from './admin.mjs'
import { signSSH } from './admin-cli.mjs'

test('OpenSSH author grants and revokes moderation rights', t => {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-'))
  const file = join(dir, 'test')
  t.after(() => {
    for (const path of [file, file + '.pub']) rmSync(path, { force: true })
    rmdirSync(dir)
  })
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', file])
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const { privateKey } = generateKeyPairSync('ed25519')
  const query = signAdmin(privateKey, { action: 'read', id: 'b1' })
  const grant = signSSH(file, { action: 'grant', key: query.key })
  const call = input => admin(db, grant.key, input, (op, key) => [op.id, key])
  assert.throws(() => admin(db, '', grant), { status: 503 })
  assert.throws(() => admin(db, 'A'.repeat(43), grant), { status: 503 })
  assert.throws(() => call(query), { status: 403 })
  assert.deepEqual(call(grant).admins, [query.key])
  assert.deepEqual(call(query), ['b1', query.key])
  assert.throws(() => call(grant), { status: 409 })
  assert.throws(() => call(signAdmin(privateKey, { action: 'list' })), { status: 403 })
  assert.throws(() => call({ ...grant, op: { action: 'list' } }), { status: 401 })
  assert.throws(() => call(signAdmin(privateKey, { action: 'queue' }, Date.now() - 121000)), { status: 401 })
  assert.deepEqual(call(signSSH(file, { action: 'revoke', key: query.key })).admins, [])
  assert.throws(() => call(signAdmin(privateKey, { action: 'queue' })), { status: 403 })
  assert.equal(db.prepare('SELECT count(*) n FROM admin_audit').get().n, 3)
})
