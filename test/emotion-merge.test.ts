import test from 'node:test'
import assert from 'node:assert/strict'

import { AXIS_BY_KEY } from '../src/modules/feeling/inner/config.ts'
import {
  blendedNext,
  decayed,
  holdTopLabel,
  summarizeMove,
  type FeelingRow,
} from '../src/modules/feeling/inner/world.ts'

const NOW = Date.parse('2026-12-07T12:00:00+08:00')
const iso = (ms: number): string => new Date(ms).toISOString()
const row = (key: string, dev: number): FeelingRow => ({ spec: AXIS_BY_KEY.get(key)!, v: 0.5 + dev, dev })

test('active cause：原因还在时保持记录值', () => {
  const spec = AXIS_BY_KEY.get('joy')!
  const state = { v: 0.8, at: iso(NOW - 3_600_000), causeUntil: iso(NOW + 3_600_000) }
  assert.equal(decayed(spec, state, NOW, 1), 0.8)
})

test('active cause：原因结束后从那一刻重新起算，比朴素衰减高', () => {
  const spec = AXIS_BY_KEY.get('joy')!
  const at = iso(NOW - 3_600_000)
  const causeUntil = iso(NOW + 3_600_000)
  const later = NOW + 3 * 3_600_000
  const resumed = decayed(spec, { v: 0.8, at, causeUntil }, later, 1)
  const naive = decayed(spec, { v: 0.8, at }, later, 1)
  assert.ok(resumed > naive, `${resumed} should exceed ${naive}`)
  assert.ok(resumed < 0.8)
})

test('active cause：没有 causeUntil 时行为不变', () => {
  const spec = AXIS_BY_KEY.get('fear')!
  const state = { v: 0.6, at: iso(NOW - 600_000) }
  assert.ok(Math.abs(decayed(spec, state, NOW, 1) - 0.6 * Math.pow(0.5, 10 / spec.halfLife) - spec.base * (1 - Math.pow(0.5, 10 / spec.halfLife))) < 1e-9)
})

test('惯性：mix 越小走得越少，1 等于直接写入', () => {
  assert.ok(Math.abs(blendedNext(0.2, 0.6, 0.6) - 0.56) < 1e-9)
  assert.ok(Math.abs(blendedNext(0.2, 0.6, 1) - 0.8) < 1e-9)
  assert.equal(blendedNext(0.9, 0.6, 1), 1)
})

test('note 摘要：极性按轴算，显著度按幅度和', () => {
  assert.equal(summarizeMove({ joy: 0.4 }).appraisal, 'positive')
  assert.equal(summarizeMove({ fear: 0.4 }).appraisal, 'negative')
  assert.equal(summarizeMove({ joy: 0.2, fear: 0.2 }).appraisal, 'mixed')
  assert.equal(summarizeMove({ joy: 0.3, fear: 0.2 }).salience, 0.5)
})

test('心情词保持：40 分钟内不换，过期换，消失换', () => {
  const rows = [row('joy', 0.3), row('fear', 0.2)]
  const held = { key: 'fear', at: NOW - 10 * 60_000 }
  const kept = holdTopLabel([rows[0]!], rows, held, NOW, { holdMinutes: 40, floor: 0.03 })
  assert.equal(kept.picked[0]!.spec.key, 'fear')
  assert.deepEqual(kept.held, held)

  const expired = holdTopLabel([rows[0]!], rows, { key: 'fear', at: NOW - 41 * 60_000 }, NOW, { holdMinutes: 40, floor: 0.03 })
  assert.equal(expired.picked[0]!.spec.key, 'joy')
  assert.equal(expired.held?.key, 'joy')

  const vanished = holdTopLabel([rows[0]!], [rows[0]!], held, NOW, { holdMinutes: 40, floor: 0.03 })
  assert.equal(vanished.picked[0]!.spec.key, 'joy')

  const off = holdTopLabel([rows[0]!], rows, held, NOW, { holdMinutes: 0, floor: 0.03 })
  assert.equal(off.picked[0]!.spec.key, 'joy')
})
