import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { dispatch, model } from './model.mjs'

const origin = 'http://127.0.0.1:7789'
const profile = '/lab/profile'
const app = '/opt/Coopanion/resources/app'
let desktop
let registry

function seed(file, value) {
  const path = `${profile}/home/${file}.json`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value), { flag: 'wx' })
}

export async function setup() {
  assert.equal(process.cwd(), '/lab', '请通过 run.sh 运行')
  assert.equal(process.env.CORTICO_COMPANION_DATA, profile)
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], '需要独立的回环网络')
  mkdirSync(profile)
  seed('companion/config', {
    displayName: '人味验收', language: 'zh', activeProvider: 'fixture', providerSchemaVersion: 3,
    web: { port: 7789 }, companion: { autoUpdate: false, telemetry: false },
    worlds: { console: { enabled: true }, 'desktop-pet': { enabled: false } },
  })
  seed('companion/guide', { done: true })
  seed('providers/fixture/config', {
    kind: 'openai-responses-compat', baseUrl: 'http://127.0.0.1:4481/v1',
    spec: { model: 'local-fixture', contextWindow: 128000 },
  })

  // 安装、卸载时 pnpm 会重新解析桌面自带的包，只提供安装目录里的版本。
  const { readPayload, serveRegistry } = await import(`${app}/core/builtin-packages.ts`)
  const dir = `${app}/build/builtin-packages`
  registry = await serveRegistry(dir, readPayload(dir))
  model.listen(4481, '127.0.0.1')
  await once(model, 'listening')
  await start()
}

export async function api(path, body, timeout = 60000) {
  const response = await fetch(`${origin}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-cortico-language': 'zh', origin },
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw Error(`${path} 返回 HTTP ${response.status}：${(await response.text()).slice(0, 300)}`)
  return response.json()
}

async function waitForIdle() {
  const end = Date.now() + 35000
  while (Date.now() < end) {
    if (desktop.exitCode !== null || desktop.signalCode) break
    const status = await api('status', undefined, 1500).catch(() => null)
    if (status?.loop.phase.state === 'idle') {
      assert.equal(status.modelConnection.model, 'local-fixture')
      assert.equal(status.loop.paused, false)
      return
    }
    await delay(150)
  }
  throw Error(`Coopanion 未就绪\n${readFileSync('/tmp/host.log', 'utf8').slice(-1200)}`)
}

async function start() {
  const fd = openSync('/tmp/host.log', 'w')
  desktop = spawn('/opt/Coopanion/coopanion', ['--disable-gpu', '--disable-dev-shm-usage', '--ozone-platform=x11', '--lang=zh-CN'],
    { stdio: ['ignore', fd, fd] })
  closeSync(fd)
  await waitForIdle()
  await api('extensions/registry', { registry: registry.origin + '/' })
}

async function stop() {
  if (!desktop) return
  const child = desktop
  desktop = undefined
  if (child.exitCode !== null || child.signalCode) {
    throw Error(`Coopanion 提前退出 (${child.exitCode ?? child.signalCode})\n${readFileSync('/tmp/host.log', 'utf8').slice(-1200)}`)
  }
  const done = once(child, 'exit')
  const timer = setTimeout(() => child.kill('SIGKILL'), 18000)
  try {
    child.kill('SIGTERM')
    assert.deepEqual(await done, [0, null], 'Coopanion 未正常退出')
  } finally {
    clearTimeout(timer)
  }
}

export async function restart() {
  await stop()
  await start()
}

export async function close() {
  try {
    await stop()
  } finally {
    model.close()
    model.closeAllConnections()
    await registry?.close()
  }
}

export function panel(world, panel, method, args = []) {
  return api(`webui/providers/${encodeURIComponent('world:' + world)}/panels/${panel}/${method}`, { args })
}

export const desk = (section, method, ...args) => panel('humanlike-remake', 'desk', 'call', [section, method, args])

export async function call(name, args, source) {
  await waitForIdle()
  if (source) {
    return dispatch(name, args, tag => panel('humanlike-scope-probe', 'test', 'send', [source, tag]))
  }
  const ws = new WebSocket('ws://127.0.0.1:7789/ws/providers/world%3Aconsole/panels/chat')
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
    ws.send(JSON.stringify({ type: 'hello', name: 'test-member' }))
    return await dispatch(name, args, tag => ws.send(JSON.stringify({ type: 'msg', text: tag })))
  } finally {
    ws.close()
  }
}
