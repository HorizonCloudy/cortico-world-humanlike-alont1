import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { HumanlikeWorld } from '../src/world.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'

const limit = 64 * 1024
interface Check {
  file: string
  status: string
  sampled?: boolean
  skippedFirstLine?: boolean
  bytesRead?: number
  checkedLines?: number
  reason?: string
}

function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'doctor-public-'))
  const world = new HumanlikeWorld({ dataDir, timezone: 'Asia/Shanghai', cfg: HUMANLIKE_DEFAULTS })
  t.after(async () => { await world.stop(); rmSync(dataDir, { recursive: true, force: true }) })
  const doctor = world.tools().find(tool => tool.name === 'humanlike_doctor')!
  return async (text?: string) => {
    if (text !== undefined) writeFileSync(join(dataDir, 'usage.jsonl'), text)
    const result = await doctor.handler({}, {} as never)
    const snapshot = JSON.parse(typeof result === 'string' ? result : result.text)
    return (snapshot.dataFiles as Check[]).find(entry => entry.file === 'usage.jsonl')!
  }
}

test('用量诊断保留缺失和空文件状态，64 KiB 以内的首行和末行都校验', async t => {
  const check = fixture(t)
  assert.equal((await check()).status, 'missing')
  assert.equal((await check('')).status, 'healthy')
  const small = await check('{}\r\n\n{"x":1}')
  assert.equal(small.status, 'healthy')
  assert.equal(small.sampled, false)
  assert.equal(small.checkedLines, 2)
  const boundary = await check('!\n' + ' '.repeat(limit - 4) + '{}')
  assert.equal(boundary.status, 'invalid')
  assert.equal(boundary.bytesRead, limit)
  assert.equal(boundary.sampled, false)
  assert.equal((await check('{}\n{')).status, 'invalid')
})

test('长账本仅检查末端 64 KiB，跨汉字截断的首行不误报，样本内坏行仍报错', async t => {
  const check = fixture(t)
  const prefix = '头部旧坏行\n{"text":"' + '音'.repeat(limit) + '"}\n'
  const sample = await check(prefix + '{}\n{"x":24}')
  assert.equal(sample.sampled, true)
  assert.equal(sample.bytesRead, limit)
  assert.equal(sample.skippedFirstLine, true)
  assert.equal(sample.checkedLines, 2)
  assert.equal(sample.status, 'healthy')
  const bad = await check(prefix + '{}\n{unknown}\n')
  assert.equal(bad.sampled, true)
  assert.equal(bad.status, 'invalid')
  assert.equal(JSON.stringify(bad).includes('unknown'), false)
})

test('一个超长记录占满尾部窗口时，诊断明确说明无法验证', async t => {
  const check = fixture(t)
  const row = JSON.stringify({ note: 'x'.repeat(limit + 1) })
  for (const text of [row, row + '\n']) {
    const result = await check(text)
    assert.equal(result.status, 'unverified')
    assert.equal(result.reason, 'no-complete-line')
    assert.equal(result.sampled, true)
    assert.equal(result.bytesRead, limit)
    assert.equal(result.checkedLines, 0)
  }
})
