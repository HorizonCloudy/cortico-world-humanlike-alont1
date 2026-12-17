import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto'

export const namespace = 'humanlike-books'
export const endpoint = 'https://8.137.59.209/humanlike-books/v1/admin'
const encode = bytes => bytes.toString('base64url')
const decode = s => Buffer.from(s, 'base64url')
const encoded = (s, length) => typeof s === 'string' && s.length === Math.ceil(length * 4 / 3)
  && encode(decode(s)) === s

// OpenSSL can accept trivial signatures for small-order Ed25519 points.
// Reject noncanonical y and the y coordinates of all eight torsion points.
function usableKey(key) {
  if (!encoded(key, 32)) return false
  const bytes = decode(key)
  bytes[31] &= 127
  const hex = bytes.toString('hex')
  const y = BigInt('0x' + bytes.reverse().toString('hex'))
  return y > 1n && y < 2n ** 255n - 20n
    && hex !== '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05'
    && hex !== 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'
}

function fail(status, message) {
  throw Object.assign(Error(message), { status })
}

export function request(key, op, time = Date.now()) {
  return { key, op, time, nonce: encode(randomBytes(24)) }
}

export function message({ key, time, nonce, op }) {
  return JSON.stringify([endpoint, key, time, nonce, op])
}

function sshString(value) {
  const bytes = Buffer.from(value)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(bytes.length)
  return Buffer.concat([size, bytes])
}

// Fixed OpenSSH SSHSIG v1 profile. Only the final 64-byte signature travels over HTTP.
const magic = Buffer.from('SSHSIG')
const metadata = Buffer.concat([sshString(namespace), sshString(''), sshString('sha512')])
const algorithm = sshString('ssh-ed25519')
export const sshPublic = key => Buffer.concat([algorithm, sshString(decode(key))])
function preimage(input) {
  const digest = createHash('sha512').update(message(input)).digest()
  return Buffer.concat([magic, metadata, sshString(digest)])
}

export function extractSignature(key, armor) {
  const match = /^-----BEGIN SSH SIGNATURE-----\s+([A-Za-z0-9+/=\s]+)-----END SSH SIGNATURE-----$/.exec(armor.trim())
  if (!match) throw Error('无效的 SSH 签名')
  const wire = Buffer.from(match[1], 'base64')
  const raw = wire.subarray(-64)
  const expected = Buffer.concat([magic, Buffer.from([0, 0, 0, 1]), sshString(sshPublic(key)),
    metadata, sshString(Buffer.concat([algorithm, sshString(raw)]))])
  if (raw.length !== 64 || !wire.equals(expected)) throw Error('SSH 签名格式或公钥不匹配')
  return encode(raw)
}

export function signAdmin(privateKey, op, time) {
  const input = request(createPublicKey(privateKey).export({ format: 'jwk' }).x, op, time)
  return { ...input, signature: encode(sign(null, preimage(input), privateKey)) }
}

const fields = { grant: 'key', revoke: 'key', list: '', queue: 'cursor', read: 'id', approve: 'id', hide: 'id' }

// Caller encloses authorization, moderation and audit in one SQLite write transaction.
export function admin(db, authorKey, input, moderate) {
  if (!usableKey(authorKey)) fail(503, '未配置有效作者公钥')
  const { key, op, nonce, time, signature } = input ?? {}
  const now = Date.now()
  if (!usableKey(key) || !encoded(nonce, 24) || !encoded(signature, 64)
    || !Number.isSafeInteger(time) || Math.abs(time - now) > 120_000) fail(401, '签名无效或已过期')
  const action = op?.action
  if (typeof action !== 'string' || !Object.hasOwn(fields, action)) fail(400, '未知管理操作')
  const field = fields[action]
  if (Object.keys(op).some(k => k !== 'action' && (!field || k !== field))
    || field === 'key' && (!usableKey(op.key) || op.key === authorKey)
    || field === 'id' && (typeof op.id !== 'string' || !/^b[1-9]\d{0,14}$/.test(op.id))
    || field === 'cursor' && op.cursor !== undefined && (!Number.isSafeInteger(op.cursor) || op.cursor < 1)) {
    fail(400, '管理操作参数错误')
  }
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key } })
  if (!verify(null, preimage(input), pub, decode(signature))) fail(401, '签名无效')
  db.exec(`CREATE TABLE IF NOT EXISTS admins(author TEXT, key TEXT, PRIMARY KEY(author, key));
    CREATE TABLE IF NOT EXISTS admin_audit(nonce TEXT PRIMARY KEY, at INTEGER, author TEXT, actor TEXT, action TEXT, target TEXT)`)
  if (key !== authorKey && (['grant', 'revoke', 'list'].includes(action)
    || !db.prepare('SELECT 1 FROM admins WHERE author=? AND key=?').get(authorKey, key))) fail(403, '没有管理权限')
  const audit = db.prepare('INSERT OR IGNORE INTO admin_audit VALUES(?,?,?,?,?,?)')
  if (!audit.run(nonce, now, authorKey, key, action, op.key ?? op.id ?? null).changes) fail(409, '请求已处理')
  if (action === 'grant') db.prepare('INSERT OR IGNORE INTO admins VALUES(?,?)').run(authorKey, op.key)
  else if (action === 'revoke') db.prepare('DELETE FROM admins WHERE author=? AND key=?').run(authorKey, op.key)
  else if (action !== 'list') return moderate(op, key)
  const rows = db.prepare('SELECT key FROM admins WHERE author=? ORDER BY key').all(authorKey)
  return { author: authorKey, admins: rows.map(row => row.key) }
}
