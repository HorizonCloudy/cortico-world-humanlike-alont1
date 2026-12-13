import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VoiceWorld } from '../src/modules/voice/world.ts'

test('口风经验稿只投影当前场合的数值，不泄露场合或样本，不修改口风卡', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'voice-book-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const world = new VoiceWorld({ dataDir })
  const tool = world.tools().find(v => v.name === 'humanlike_voice')!
  const call = (args: Record<string, string>) => tool.handler(args, {} as never)
  const scene = '私人群名'
  await call({ action: 'feed', scene, text: '代号紫鸢。\n其实代号白鹭' })
  await call({ action: 'feed', text: '其他场合的内容' })
  const before = readFileSync(join(dataDir, 'voice.json'))
  const result = String(await call({ action: 'book', scene, text: '额外输入' }))
  assert.doesNotMatch(result, /私人群名|紫鸢|白鹭|其实|其他场合|额外输入/)
  const { search, draft } = JSON.parse(result)
  assert.deepEqual(search, { action: 'search', q: '口风' })
  assert.deepEqual(Object.keys(draft).sort(), ['body', 'cover'])
  assert.ok(draft.cover.includes(search.q) && draft.cover.length <= 100)
  assert.match(draft.body, /观察 2 条.*50% 未以.*待验证/)
  assert.ok(draft.body.length <= 8000)
  for (const absent of ['未录入', 'constructor']) {
    const empty = JSON.parse(String(await call({ action: 'book', scene: absent })))
    assert.equal(empty.draft, undefined)
    assert.deepEqual(empty.search, search)
  }
  assert.deepEqual(readFileSync(join(dataDir, 'voice.json')), before)
})
