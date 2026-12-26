// test/fixtures/public-text/scan-cases.jsonl 逐条固定 docs/agents/public-text-gate.md
// 「已知限制」第 1 到 8 条的当前行为，场景来自 PR #87 各轮验证手写的矩阵。
// 夹具是 .jsonl，不在门禁扫描范围内。改判定规则时先改实现，再更新夹具的预期值。
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { fixtureLines } from './helpers/fixture-lines.ts'

interface Hit {
  rule: string
  level: 'error' | 'warn'
  start: number
  end: number
  match: string
}

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-public-text.mjs')
const { scanLine, isCandidate } = (await import(pathToFileURL(script).href)) as {
  scanLine: (line: string) => Hit[]
  isCandidate: (file: string) => boolean
}

const fixtureRel = 'test/fixtures/public-text/scan-cases.jsonl'

function requireString(row: Record<string, unknown>, field: string): string {
  const value = row[field]
  if (typeof value !== 'string') throw new Error(`夹具行的 ${field} 字段应是字符串：${JSON.stringify(row)}`)
  return value
}

interface ScanCase {
  id: string
  input: string
  expect: string
  rule?: string
  absentRule?: string
}

const cases: ScanCase[] = fixtureLines(fixtureRel).map((row) => ({
  id: requireString(row, 'id'),
  input: requireString(row, 'input'),
  expect: requireString(row, 'expect'),
  rule: row.rule === undefined ? undefined : requireString(row, 'rule'),
  absentRule: row.absentRule === undefined ? undefined : requireString(row, 'absentRule'),
}))

function describeHits(hits: Hit[]): string {
  return hits.length === 0 ? '（无命中）' : hits.map((hit) => `${hit.level}:${hit.rule}`).join(',')
}

for (const item of cases) {
  test(`${item.expect} ${item.id}`, () => {
    const hits = scanLine(item.input)
    const context = `id=${item.id} input=${JSON.stringify(item.input)} 实际命中=${describeHits(hits)}`
    if (item.expect === 'none') {
      assert.deepEqual(hits, [], context)
    } else if (item.expect === 'error') {
      assert.ok(hits.some((hit) => hit.level === 'error'), context)
    } else if (item.expect === 'warn') {
      assert.ok(hits.length > 0 && !hits.some((hit) => hit.level === 'error'), context)
    } else {
      assert.fail(`expect 应是 none/warn/error 之一：${context}`)
    }
    if (item.rule !== undefined) {
      // 规则与级别要落在同一条命中上。分开查的话，「别的规则报 error、这条规则只报 warn」也能通过。
      assert.ok(hits.some((hit) => hit.rule === item.rule && hit.level === item.expect), context)
    }
    if (item.absentRule !== undefined) {
      assert.ok(!hits.some((hit) => hit.rule === item.absentRule), context)
    }
  })
}

test('夹具不在门禁的扫描范围内', () => {
  assert.equal(isCandidate(fixtureRel), false)
})

test('夹具的转义没有写错', () => {
  const escaped = cases.find((item) => item.id === 'limit2-json-escaped-slashes')
  assert.ok(escaped !== undefined, '夹具缺 limit2-json-escaped-slashes')
  assert.ok(escaped.input.includes('\\/'), `limit2-json-escaped-slashes 的 input 应含字面反斜杠+斜杠：${JSON.stringify(escaped.input)}`)
  const unc = cases.find((item) => item.id === 'limit5-backslash-unc-control')
  assert.ok(unc !== undefined, '夹具缺 limit5-backslash-unc-control')
  assert.ok(unc.input.startsWith('\\\\'), `limit5-backslash-unc-control 的 input 应以两个反斜杠开头：${JSON.stringify(unc.input)}`)
})

test('夹具每条的 id 不重复', () => {
  const ids = cases.map((item) => item.id)
  assert.equal(new Set(ids).size, ids.length)
})
