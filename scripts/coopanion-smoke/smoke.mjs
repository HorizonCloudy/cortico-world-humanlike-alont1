import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { api, call, close, restart, setup } from './host.mjs'
import { auth, authorize, execute, recent, requestsFor, state } from './checks.mjs'
import { checkScopes } from './scopes.mjs'

const paths = { 'humanlike-remake': '/lab/remake', 'humanlike-workshop': '/lab/workshop' }
const mode = process.argv[2]
assert.ok(['default', 'scopes'].includes(mode))
if (mode === 'scopes') paths['humanlike-scope-probe'] = '/smoke/probe'
const ids = Object.keys(paths)
const worlds = async () => (await api('worlds')).worlds

async function install() {
  assert.ok(!(await worlds()).some(world => ids.includes(world.id)))
  for (const [id, path] of Object.entries(paths)) {
    const pkg = JSON.parse(readFileSync(`${path}/package.json`, 'utf8'))
    const check = await api('extensions/check', { target: { path }, kind: 'world' })
    assert.equal(check.name, 'cortico-world-' + id)
    assert.equal(check.version, pkg.version)
    assert.equal(check.kind, 'world')
    assert.equal((await api('extensions/install', { path })).ok, true)
    const extensions = (await api('extensions')).extensions
    assert.ok(extensions.some(item => item.name === check.name && item.loaded))
    await api('worlds/activation', { id, enabled: true })
    const world = (await worlds()).find(item => item.id === id)
    assert.equal(world?.status, 'active', id)
    assert.ok(!world.envPromptError, id)
    const { providers } = await api('webui/manifest')
    const provider = providers.find(item => item.id === 'world:' + id)
    const panel = id === 'humanlike-scope-probe' ? 'test' : 'desk'
    assert.ok(provider?.panels.some(item => item.id === panel), id + ' 面板未出现')
    console.log(`已安装并启用 ${id}@${check.version}，面板 ${panel} 可见`)
  }
  await api('session/reload-prefix', {})
}

async function checkDefault() {
  const schema = await call('workshop_schema', {})
  assert.ok(schema.output.includes('World API') && schema.output.includes('static_prefix'))
  const life = await requestsFor('humanlike-default', 'life')
  const list = await call('humanlike_list', {})
  assert.ok(list.output.includes('humanlike-default@') && list.output.includes('life_update'))
  console.log('控制台来信触发人味工坊与壳的工具')

  const activity = '照顾窗台的薄荷'
  const write = life('write', 'life_update', { activity })
  await authorize(write, 'B')
  const saved = await execute(write)
  assert.ok(saved.output.includes(activity))
  const receipts = await recent()
  assert.deepEqual(receipts.map(r => [r.operationId, r.status]), [['write', 'succeeded']])
  const files = state()
  assert.ok(Object.values(files).some(data => data.includes(activity)))
  assert.equal((await execute(write)).output, saved.output)
  assert.deepEqual(await recent(), receipts)
  assert.deepEqual(state(), files)
  console.log('重新调用才写入，相同操作号再投仍只有一条回执')

  const read = life('read', 'life_now', {})
  await authorize(read, 'A')
  assert.ok((await execute(read)).output.includes(activity))
  console.log('已通过 life_now 读回本次写入')
  await restart()
  for (const id of ids) assert.ok((await worlds()).some(w => w.id === id && w.status === 'active'))
  assert.deepEqual(state(), files)
  assert.ok(!(await auth('grants')).some(item => item.tool.toolId === 'life_update'))
  console.log('重启保留状态，B 级授权失效')
  await authorize(life('denied', 'life_update', { activity: '不应写入' }), 'B', undefined, 'deny')
  assert.deepEqual(state(), files)
}

async function uninstall() {
  const files = state()
  assert.ok(Object.keys(files).length > 0)
  for (const id of ids.toReversed()) {
    await api('worlds/activation', { id, enabled: false })
    assert.equal((await worlds()).find(w => w.id === id)?.status, 'inactive')
    const result = await api('extensions/uninstall', { name: 'cortico-world-' + id })
    assert.equal(result.ok, true)
    console.log(`已停用并卸载 ${id}`)
  }
  await restart()
  const { extensions } = await api('extensions')
  const { providers } = await api('webui/manifest')
  assert.ok(!(await worlds()).some(w => ids.includes(w.id)))
  for (const id of ids) {
    assert.ok(!extensions.some(item => item.name === 'cortico-world-' + id))
    assert.ok(!providers.some(item => item.id === 'world:' + id))
  }
  assert.deepEqual(state(), files)
  console.log('卸载后重启，扩展、World 和面板均消失，测试存档保留')
}

try {
  await setup()
  await install()
  if (mode === 'default') await checkDefault()
  else await checkScopes()
  await uninstall()
} catch (error) {
  // 桌面进程已经退出时，清理错误不能盖掉最先失败的断言或启动诊断。
  await close().catch(cleanup => console.error(cleanup.message))
  throw error
}
await close()
console.log(mode + ' OK')
