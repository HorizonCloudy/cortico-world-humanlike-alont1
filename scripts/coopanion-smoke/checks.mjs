import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, desk, panel } from './host.mjs'

export const auth = (method, ...args) => desk('authorization', method, ...args)
export const recent = () => desk('receipts', 'recent', 30)
export const execute = (request, source) => call('humanlike_exec', request, source)

export async function requestsFor(packId, moduleId) {
  const { pack } = await auth('state')
  assert.equal(pack?.id, packId)
  assert.ok(pack.version)
  return (operationId, toolId, args) => ({ packId, packVersion: pack.version, moduleId, operationId, toolId, args })
}

// 卸载后面板不再可用。对照临时档案的全部状态文件，不解析内部格式。
export function state() {
  const dir = '/lab/profile/home/companion/data/humanlike-remake/state'
  if (!existsSync(dir)) return {}
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  return Object.fromEntries(files.map(entry => {
    const path = join(entry.parentPath, entry.name)
    return [path, readFileSync(path)]
  }))
}

export async function authorize(tool, level, source, action = 'confirm') {
  const before = state()
  const { output } = await execute(tool, source)
  assert.ok(output.includes('未授权') && output.includes(level + ' 级'), tool.toolId)
  const pending = (await auth('pending')).find(item => item.status === 'pending' && item.tool.toolId === tool.toolId)
  assert.ok(pending && output.includes(pending.id))
  assert.equal(pending.level, level)
  assert.equal(pending.tool.moduleId, tool.moduleId)
  assert.equal(pending.tool.pack.id, tool.packId)
  assert.equal(pending.tool.pack.version, tool.packVersion)
  assert.equal(pending.scope.kind, level === 'B' ? 'enablement' : 'session')
  const snapshot = await panel('humanlike-remake', 'desk', 'snapshot')
  assert.ok(snapshot.waiting.some(item => item.panel === 'authorization' && item.confirmArgs[0] === pending.id))
  assert.deepEqual(state(), before, '未授权时改动了状态')
  const result = await auth(action, pending.id)
  const { pending: requests, grants } = await auth('state')
  const resolved = requests.find(item => item.id === pending.id)
  if (action === 'deny') {
    assert.equal(result.denied, pending.id)
    assert.equal(resolved?.status, 'denied')
  } else {
    assert.equal(result.confirmed, pending.id)
    assert.equal(resolved, undefined)
  }
  const granted = grants.some(item => item.tool.toolId === tool.toolId && item.tool.pack.id === tool.packId)
  assert.equal(granted, action === 'confirm')
  assert.deepEqual(state(), before, '面板确认或拒绝时执行了工具')
  console.log(`${tool.toolId} · ${level} 级${granted ? '确认' : '拒绝'}，状态未变`)
}
