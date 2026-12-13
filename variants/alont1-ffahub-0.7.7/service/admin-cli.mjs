import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { endpoint, extractSignature, message, namespace, request, sshPublic } from './admin.mjs'

function publicKey(file) {
  const [type, wire] = readFileSync(file.endsWith('.pub') ? file : file + '.pub', 'utf8').trim().split(/\s+/)
  if (type !== 'ssh-ed25519' || !wire) throw Error('请提供 ssh-ed25519 公钥')
  const key = Buffer.from(wire, 'base64').subarray(-32).toString('base64url')
  if (key.length !== 43 || sshPublic(key).toString('base64') !== wire) throw Error('无效的公钥')
  return key
}

export function signSSH(file, op) {
  const input = request(publicKey(file), op)
  const armor = execFileSync('ssh-keygen', ['-Y', 'sign', '-f', file, '-n', namespace, '-O', 'hashalg=sha512'],
    { input: message(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] })
  return { ...input, signature: extractSignature(input.key, armor) }
}

async function main(path, action, arg, ...extra) {
  const usage = 'node service/admin-cli.mjs <SSH 密钥路径> <gen|pub|list|grant 公钥|revoke 公钥|queue [游标]|read 书号|approve 书号|hide 书号>'
  if (!path || extra.length) throw Error(usage)
  const file = resolve(path)
  if (!arg && ['gen', 'pub'].includes(action)) {
    if (action === 'gen') {
      if (file.endsWith('.pub') || existsSync(file) || existsSync(file + '.pub')) throw Error('请使用全新的密钥路径')
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-C', namespace, '-f', file], { stdio: 'inherit' })
    }
    console.log(publicKey(file))
    return
  }
  const op = { action }
  if (['grant', 'revoke'].includes(action) && /^[\w-]{43}$/.test(arg ?? '')) op.key = arg
  else if (['read', 'approve', 'hide'].includes(action) && /^b[1-9]\d{0,14}$/.test(arg ?? '')) op.id = arg
  else if (action === 'queue' && arg && Number.isSafeInteger(+arg) && +arg > 0) op.cursor = +arg
  else if (arg !== undefined || !['list', 'queue'].includes(action)) throw Error(usage)
  const body = JSON.stringify(signSSH(file, op))
  let res, data
  try {
    res = await fetch(endpoint, { method: 'POST', body, headers: { 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(15000) })
    data = await res.json()
  } catch {
    throw Error('未取得有效响应。写入结果未知，请先核对。')
  }
  console.log(JSON.stringify(data, null, 2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')))
  if (!res.ok || data?.ok !== true) process.exitCode = 1
}

if (import.meta.main) main(...process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
