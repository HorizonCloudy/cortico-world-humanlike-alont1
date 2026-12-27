// 本机服务只选工具。回执来自 Coopanion 的下一次请求，不由这里生成。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

let serial = 0
let pending

export async function dispatch(name, args, send) {
  assert.equal(pending, undefined, '一次只发一封来信')
  const id = ++serial
  const tag = `[验收-${id}]`
  const call = { tag, callId: `call_${id}`, name, args, ...Promise.withResolvers() }
  pending = call
  const timeout = setTimeout(() => call.reject(Error(`未收到 ${name} 的回执 ${tag}`)), 20000)
  try {
    const [, output] = await Promise.all([send(tag), call.promise])
    assert.ok(typeof output === 'string' && output.trim().length > 0, `${name} 的回执为空`)
    return { output, current: call.current, history: call.history }
  } finally {
    clearTimeout(timeout)
    pending = undefined
  }
}

// 调用工具前和回送工具结果时，模型各收到一份请求。两份都要检查，包括系统提示和工具描述。
function collect(call, { input, instructions, tools }) {
  const start = input.findLastIndex(item => item.type === 'message' && item.role === 'assistant') + 1
  const turn = input.slice(start)
  if (!call.current && !JSON.stringify(turn).includes(call.tag)) return false
  const prefix = input.slice(0, start)
  const system = item => item.role === 'system' || item.role === 'developer'
  call.current = (call.current ?? '') + JSON.stringify([instructions, tools, ...prefix.filter(system), ...turn])
  call.history = (call.history ?? '') + JSON.stringify(prefix.filter(item => !system(item)))
  return true
}

function respond(body, id) {
  const call = pending
  const last = body.input.at(-1)
  if (call && last?.type === 'function_call_output' && last.call_id === call.callId) {
    assert.ok(call.current, '工具调用与回执顺序错误')
    collect(call, body)
    call.resolve(last.output)
  } else if (call && !call.current && collect(call, body)) {
    assert.ok(body.tools.some(tool => tool.name === call.name), `宿主未提供工具 ${call.name}`)
    return { type: 'function_call', id: `fc_${id}`, status: 'completed',
      name: call.name, call_id: call.callId, arguments: JSON.stringify(call.args) }
  }
  return { type: 'message', id: `msg_${id}`, status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: '本地验收结束。', annotations: [] }] }
}

export const model = createServer(async (req, res) => {
  try {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'local-fixture' }] }))
    }
    if (req.url !== '/v1/responses') return res.writeHead(204).end()
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    const id = ++serial
    const item = respond(JSON.parse(body), id)
    const response = {
      id: `resp_${id}`, object: 'response', model: 'local-fixture', created_at: Math.floor(Date.now() / 1000),
      status: 'completed', output: [item], usage: { input_tokens: 510, output_tokens: 20, total_tokens: 530 },
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let sequence = 0
    function send(type, fields) {
      const data = JSON.stringify({ type, sequence_number: sequence++, ...fields })
      res.write(`event: ${type}\ndata: ${data}\n\n`)
    }
    send('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } })
    send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response })
    res.end()
  } catch (error) {
    pending?.reject(error)
    res.writeHead(500).end()
  }
})
