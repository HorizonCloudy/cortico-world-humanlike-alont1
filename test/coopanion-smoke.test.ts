import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { Server } from 'node:http'
import test from 'node:test'

const { model, dispatch } = await import(new URL('../scripts/coopanion-smoke/model.mjs', import.meta.url).href) as {
  model: Server
  dispatch(name: string, args: object, send: (tag: string) => Promise<void>): Promise<{
    current: string
    history: string
    output: string
  }>
}

test('宿主冒烟把旧历史单列，工具调用前和回送结果时都查新输入', async t => {
  model.listen(0, '127.0.0.1')
  t.after(() => {
    model.close()
    model.closeAllConnections()
  })
  await once(model, 'listening')
  const address = model.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/v1/responses`
  async function send(input: object[], instructions: string, description: string) {
    const response = await fetch(url, {
      method: 'POST', body: JSON.stringify({ input, instructions, tools: [{ name: 'humanlike_exec', description }] }),
    })
    assert.equal(response.status, 200)
    const lines = (await response.text()).split('\n')
    const completed = lines.indexOf('event: response.completed')
    assert.ok(completed >= 0)
    return JSON.parse(lines[completed + 1].slice('data: '.length)).response.output[0]
  }

  const observation = await dispatch('humanlike_exec', {}, async tag => {
    const input = [
      { type: 'message', role: 'system', content: '刷新后的系统前缀' },
      { type: 'function_call_output', call_id: 'earlier', output: '旧档案标记' },
      { type: 'message', role: 'assistant', content: '上一轮已结束' },
      { type: 'message', role: 'user', content: tag },
    ]
    const call = await send(input, '首轮指令', '原工具说明')
    assert.equal(call.name, 'humanlike_exec')
    const result = { type: 'function_call_output', call_id: call.call_id, output: '已拒绝' }
    await send([...input, call, result], '回送时新增的指令', '回送时新增的工具说明')
  })
  assert.equal(observation.output, '已拒绝')
  assert.ok(observation.history.includes('旧档案标记'))
  assert.ok(!observation.current.includes('旧档案标记'))
  for (const text of ['刷新后的系统前缀', '首轮指令', '原工具说明', '回送时新增的指令', '回送时新增的工具说明']) {
    assert.ok(observation.current.includes(text), '漏检 ' + text)
  }
})
