import assert from 'node:assert/strict'
import { api, call, desk, panel, restart } from './host.mjs'
import { auth, authorize, execute, recent, requestsFor, state } from './checks.mjs'

// 每条标记只存在于私聊资料中，后续查询不含标记。
const cases = [
  {
    id: 'memory', write: 'memory_remember', data: { text: '港口迎来雪白海鸥' },
    read: 'memory_recall', query: { query: '海鸥' }, mark: '港口迎来',
  },
  {
    id: 'learn', write: 'learn_note', data: { kind: 'term', key: '叶子词', meaning: '纸风铃藏在瓦片下' },
    read: 'learn_recall', query: { query: '叶子词' }, mark: '纸风铃',
  },
  {
    id: 'together', write: 'together_note', data: { text: '一起去寻红枫树' },
    read: 'together_recall', query: {}, mark: '红枫树',
  },
  {
    id: 'social', write: 'social_observe', data: {},
    read: 'social_profile', query: { person: 'member-a' }, mark: '南枝画册',
  },
  {
    id: 'emotion', write: 'emotion_feel', data: { axis: 'joy', delta: 0.5, why: '浅绿风筝飘上天', person: 'member-a' },
    read: 'emotion_recall', query: { query: '风筝' }, mark: '浅绿',
  },
  {
    id: 'corpus', write: 'corpus_import_paste', data: { title: '练习用', text: '芦花帽子转一圈，吹来三粒新种子。' },
    read: 'corpus_recall', query: { query: '芦花帽子' }, mark: '三粒新种子',
  },
]

async function succeeded(tool) {
  return (await recent()).some(r => r.operationId === tool.operationId && r.status === 'succeeded')
}

// 换参数让查询进入模块。每轮都要有新成功回执，避免把旧回执被拦截算成读取时的裁剪。
function freshQueries(id, query) {
  if (id === 'social') {
    // 工具会去掉人物 id 两端的空格。显式查群里发言人的画像，不能只查默认的群级摘要。
    return { work: {}, b: { person: 'member-b' }, group: { person: ' member-a ' }, peer: { person: ' member-b ' } }
  }
  if (id === 'learn') {
    return { work: { kind: 'term' }, b: { ...query, kind: 'term' }, group: { query: '叶子' }, peer: { query: '叶子', kind: 'term' } }
  }
  const limit = n => id === 'together' ? { limit: n } : { ...query, k: n }
  return { work: limit(2), b: limit(3), group: limit(4), peer: limit(5) }
}

async function checkModule({ id, write, data, read, query, mark }) {
  const packId = ['learn', 'together'].includes(id) ? 'humanlike-default' : 'humanlike-' + id
  await desk('packs', 'select', { packId, role: 'primary' })
  if (['learn', 'corpus'].includes(id)) await auth('setModule', { key: id + '.enabled', enabled: true })
  await restart()
  const request = await requestsFor(packId, id)
  const tool = (key, name, args) => request(id + '-' + key, name, args)
  const list = await call('humanlike_list', {}, 'a')
  assert.ok(list.output.includes(write) && list.output.includes(read), id)
  const put = tool('save', write, data)
  await authorize(put, 'B', 'a')
  await execute(put, 'a')
  assert.ok(await succeeded(put), write)
  if (id === 'social') await desk('social', 'setTaboo', 'member-a', mark)

  const get = tool('read', read, query)
  await authorize(get, 'A', 'a')
  const first = await execute(get, 'a')
  assert.ok(first.output.includes(mark), id + ' 本人未读到标记')
  assert.equal((await execute(get, 'a')).output, first.output)
  const before = state()
  let history = 0
  for (const source of ['work', 'b', 'group', 'peer']) {
    for (const next of [tool(source, read, query), get]) {
      const result = await execute(next, source)
      const label = `${id}/${source}/${next.operationId}`
      assert.ok(!result.output.includes(mark), label + ' 回执带出旧资料')
      assert.ok(!result.current.includes(mark), label + ' 新输入带出旧资料')
      // 原操作号不可跨范围。新号允许明确拒绝，也允许按当前范围成功重查（#95）。
      const denied = result.output.startsWith('humanlike_exec：拒绝')
      assert.ok(denied || (next !== get && await succeeded(next)), label + ' 未明确拒绝或成功重查')
      if (result.history.includes(mark)) history++
    }
  }
  // 使用桌面「开始新对话」的同一个入口。只重置隔离档案中 main 的上下文。
  assert.equal((await api('storage/clear?owner=core&key=session', {})).ok, true)
  let reads = 0
  for (const [source, args] of Object.entries(freshQueries(id, query))) {
    // 重启让每次新查询只带本次的发言人，保留存档和已确认的 A 级授权。
    await restart()
    const fresh = tool('fresh-' + source, read, args)
    const after = await execute(fresh, source)
    const label = fresh.operationId
    assert.ok(!after.history.includes(mark) && !after.current.includes(mark), label + ' 重开仍有标记')
    assert.ok(!after.output.includes(mark), label + ' 新查询带出旧资料')
    if (id === 'together' && ['group', 'peer'].includes(source)) {
      assert.ok(after.output.startsWith('humanlike_exec：拒绝') && after.output.includes('模块 together 不挂载'), label)
      assert.ok(!await succeeded(fresh), label + ' 群聊不应执行')
    } else {
      assert.ok(await succeeded(fresh), label + ' 未得到新回执 ' + after.output.slice(-120))
      reads++
    }
  }
  assert.deepEqual(state(), before, id + ' 读取改变了状态')
  console.log(`${id} · 本人可读，8 次新输入和回执无标记，历史含标记 ${history}/8。重开改参后 0/4，执行 ${reads}，未挂载 ${4 - reads}`)
}

// 口风不提供读写工具，核对本轮事件附注。历史里出现过的说明不能算本轮注入。
async function checkHumanizer() {
  const packId = 'humanlike-humanizer'
  await desk('packs', 'select', { packId, role: 'primary' })
  await restart()
  async function check(source, expected, personalized = false) {
    const { current, output } = await call('humanlike_list', {}, source)
    assert.ok(output.includes(packId))
    assert.equal(current.includes('口风校准：下面一行'), expected, '口风提示 ' + source)
    assert.equal(current.includes('，按人话直接说。'), personalized, '按私聊档案生成的口风提示 ' + source)
  }
  await check('a', false)
  await auth('setModule', { key: 'humanizer.enabled', enabled: true })
  await api('session/reload-prefix', {})
  await check('a', true)
  // 保存预设触发档案维护。先立游标，再送两条自己发出的合成回复，避免依赖后台刷新的时机。
  await desk('humanizer', 'setScene', 'default')
  await panel('humanlike-scope-probe', 'test', 'samples')
  await desk('humanizer', 'setScene', 'default')
  const { profiles } = await desk('humanizer', 'snapshot')
  assert.deepEqual(profiles.map(p => [p.conversation, p.samples]), [['private:member-a', 2]])
  await check('a', true, true)
  await check('work', false)
  await check('b', true)
  await desk('humanizer', 'setScene', 'private')
  await check('group', false)
  await check('a', true)
  await desk('humanizer', 'setScene', 'group')
  await check('a', false)
  await check('group', true)
  await desk('humanizer', 'setScene', 'quiet')
  await check('group', false)
  await restart()
  assert.equal((await desk('humanizer', 'snapshot')).scene, 'quiet')
  await check('a', false)
  await desk('humanizer', 'setScene', 'default')
  await check('a', true, true)
  await auth('setModule', { key: 'humanizer.enabled', enabled: false })
  await api('session/reload-prefix', {})
  await check('a', false)
  console.log('humanizer · 开关、工作、私聊、群聊、静默与重开共 13 次附注核对通过')
}

export async function checkScopes() {
  for (const test of cases) await checkModule(test)
  await checkHumanizer()
}
