import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { evaluateReplies } from '../src/eval/report.ts'
import { appendConsent, readConsent } from '../src/safety/consent-ledger.ts'

test('eval-report: 分类汇总，实测与构造分开统计', () => {
  const report = evaluateReplies([
    { id: 'a', text: '好的，这条我记下了，后续有需要随时告诉我。', source: 'observed' },
    { id: 'b', text: '这也太倒霉了，没淋着吧', source: 'observed' },
    { id: 'c', text: '不仅让人难受，更希望能帮到你。', source: 'synthesized' },
  ])
  assert.equal(report.total, 3)
  assert.deepEqual(report.bySource, { observed: 2, synthesized: 1 })
  assert.equal(report.flagged, 2)
  assert.ok((report.byCategory['判词/账本腔'] ?? 0) >= 1)
  assert.ok(report.hits.every((hit) => hit.source === 'observed' || hit.source === 'synthesized'))
})

test('eval-report: 空输入不炸', () => {
  const report = evaluateReplies([])
  assert.equal(report.total, 0)
  assert.equal(report.flagged, 0)
})

test('consent-ledger: 追加、读取、按条数截取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'consent-'))
  try {
    appendConsent(dir, { action: 'clearMood', detail: 'pulse.mood', ok: true })
    appendConsent(dir, { action: 'importBackup', detail: 'affinity.json', ok: false })
    const all = readConsent(dir)
    assert.equal(all.length, 2)
    assert.equal(all[1]?.action, 'importBackup')
    assert.equal(all[1]?.ok, false)
    assert.equal(readConsent(dir, 1).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
