/** 装订台文案：五个把手、八个时刻、十九张卡、58 词、八条规则，以及时刻优先级。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DESK_CARDS,
  DESK_CARD_TIERS,
  DESK_CARD_TIER_SPECS,
  DESK_GLOSSARY,
  DESK_HANDLES,
  DESK_HANDLE_SPECS,
  DESK_MOMENTS,
  DESK_MOMENT_SPECS,
  DESK_RULES,
  deskCardSpec,
  deskCopy,
  deskMomentFor,
  deskMomentSpec,
  deskTermOf,
} from '../src/index.ts'
import type { DeskMomentInput } from '../src/index.ts'

const CALM: DeskMomentInput = {
  hasPack: true,
  mounting: false,
  pendingCount: 0,
  busy: false,
  lastReceiptSucceeded: false,
  hasError: false,
  locked: false,
}

test('五个把手：id 与 panelId 一一对应，顺序就是台面顺序', () => {
  assert.deepEqual(
    DESK_HANDLE_SPECS.map((item) => item.id),
    [...DESK_HANDLES],
  )
  assert.deepEqual(
    DESK_HANDLE_SPECS.map((item) => item.panelId),
    ['desk-now', 'desk-waiting', 'desk-records', 'desk-content', 'desk-settings'],
  )
  for (const spec of DESK_HANDLE_SPECS) {
    assert.match(spec.panelId, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'panel id 合宿主正则')
    assert.ok(spec.question.endsWith('？') || spec.question.endsWith('。'), spec.id)
    assert.ok(spec.plain.length > 0, spec.id)
  }
})

test('八个时刻：编号 01–08 齐全，只有「有事等你」主动打断', () => {
  assert.equal(DESK_MOMENT_SPECS.length, 8)
  assert.deepEqual(
    DESK_MOMENT_SPECS.map((item) => item.id),
    [...DESK_MOMENTS],
  )
  assert.deepEqual(
    DESK_MOMENT_SPECS.map((item) => item.no),
    ['01', '02', '03', '04', '05', '06', '07', '08'],
  )
  assert.deepEqual(
    DESK_MOMENT_SPECS.filter((item) => item.interrupts).map((item) => item.id),
    ['waiting'],
  )
  for (const spec of DESK_MOMENT_SPECS) {
    assert.ok(spec.line.length > 0 && spec.plain.length > 0, spec.id)
    assert.ok(spec.primary.length > 0, spec.id)
  }
})

test('时刻优先级：被锁住 > 出错了 > 有事等你 > 正在忙 > 正在启动 > 还没内容 > 做完了 > 一切正常', () => {
  const all = {
    hasPack: false,
    mounting: true,
    pendingCount: 3,
    busy: true,
    lastReceiptSucceeded: true,
    hasError: true,
    locked: true,
  }
  assert.equal(deskMomentFor(all), 'locked')
  assert.equal(deskMomentFor({ ...all, locked: false }), 'error')
  assert.equal(deskMomentFor({ ...all, locked: false, hasError: false }), 'waiting')
  assert.equal(
    deskMomentFor({ ...all, locked: false, hasError: false, pendingCount: 0 }),
    'busy',
  )
  assert.equal(
    deskMomentFor({ ...all, locked: false, hasError: false, pendingCount: 0, busy: false }),
    'starting',
  )
  assert.equal(
    deskMomentFor({
      ...all,
      locked: false,
      hasError: false,
      pendingCount: 0,
      busy: false,
      mounting: false,
    }),
    'empty',
  )
  assert.equal(deskMomentFor({ ...CALM, lastReceiptSucceeded: true }), 'done')
  assert.equal(deskMomentFor(CALM), 'ok')
})

test('时刻优先级：待确认为 0 不算「有事等你」，负数也不打断路', () => {
  assert.equal(deskMomentFor({ ...CALM, pendingCount: 0 }), 'ok')
  assert.equal(deskMomentFor({ ...CALM, pendingCount: -1 }), 'ok')
  assert.equal(deskMomentFor({ ...CALM, pendingCount: 1 }), 'waiting')
})

test('deskMomentSpec：认得的 id 给回同一条，不认得的抛错不兜底', () => {
  for (const id of DESK_MOMENTS) assert.equal(deskMomentSpec(id).id, id)
  assert.throws(() => deskMomentSpec('nope' as never), /未知时刻/)
})

test('十九张卡：编号 1–19 连续，档位只有 A/B/C，每张一个主按钮加一个次按钮', () => {
  assert.equal(DESK_CARDS.length, 19)
  assert.deepEqual(
    DESK_CARDS.map((item) => item.no),
    Array.from({ length: 19 }, (_, index) => index + 1),
  )
  assert.equal(new Set(DESK_CARDS.map((item) => item.id)).size, 19, 'id 不重复')
  for (const card of DESK_CARDS) {
    assert.ok(DESK_CARD_TIERS.includes(card.tier), card.id)
    assert.ok(card.origin.length > 0 && card.trigger.length > 0, card.id)
    assert.ok(card.preview.length > 0 && card.result.length > 0, card.id)
    assert.ok(card.primary.length > 0 && card.secondary.length > 0, card.id)
    assert.notEqual(card.primary, card.secondary, card.id)
    assert.ok(card.tags.length >= 1, card.id)
  }
})

test('档位边界：A 不预览可撤，B 必须预览，C 要再确认且不可撤', () => {
  const byTier = new Map(DESK_CARD_TIER_SPECS.map((item) => [item.tier, item]))
  assert.equal(byTier.get('A')?.preview, false)
  assert.equal(byTier.get('A')?.undoable, true)
  assert.equal(byTier.get('A')?.reconfirm, false)
  assert.equal(byTier.get('B')?.preview, true)
  assert.equal(byTier.get('C')?.reconfirm, true)
  assert.equal(byTier.get('C')?.undoable, false)
  assert.deepEqual(
    DESK_CARDS.filter((item) => item.tier === 'A').map((item) => item.no),
    [1, 2, 3, 4, 5, 6],
  )
  assert.deepEqual(
    DESK_CARDS.filter((item) => item.tier === 'B').map((item) => item.no),
    [7, 8, 9, 10, 11, 12, 13, 14],
  )
  assert.deepEqual(
    DESK_CARDS.filter((item) => item.tier === 'C').map((item) => item.no),
    [15, 16, 17, 18, 19],
  )
})

test('B 档卡的预览文案都写着预览；A 档不要求预览的写明「不需要预览」', () => {
  for (const card of DESK_CARDS) {
    if (card.tier === 'B') assert.match(card.preview, /^预览/, card.id)
    if (card.tier === 'A') assert.match(card.preview, /^不需要预览/, card.id)
  }
})

test('deskCardSpec：认得的 id 给回同一条，不认得的抛错', () => {
  for (const card of DESK_CARDS) assert.equal(deskCardSpec(card.id).no, card.no)
  assert.throws(() => deskCardSpec('nope'), /未知决策卡/)
})

test('58 词词典：原词不重复，每条一句解释，分组计数 6/5/6/12/17/12', () => {
  assert.equal(DESK_GLOSSARY.length, 58)
  assert.equal(new Set(DESK_GLOSSARY.map((item) => item.term)).size, 58, '原词不重复')
  assert.equal(new Set(DESK_GLOSSARY.map((item) => item.plain)).size, 58, '白话名不重复')
  for (const item of DESK_GLOSSARY) {
    assert.ok(item.note.length > 0, item.term)
    assert.ok(item.plain.length > 0, item.term)
  }
  const count = (handle: string) => DESK_GLOSSARY.filter((i) => i.handle === handle).length
  assert.deepEqual(
    ['now', 'waiting', 'records', 'content', 'settings', 'security'].map(count),
    [6, 5, 6, 12, 17, 12],
  )
})

test('deskTermOf：按原词查得到，查不到给 undefined 不抛', () => {
  assert.equal(deskTermOf('operationId')?.plain, '操作 id')
  assert.equal(deskTermOf('level C')?.plain, 'C 级')
  assert.equal(deskTermOf('不存在的词'), undefined)
})

test('八条规则：红色只给等你、次要动作叫先不、一次只问一件事都在里面', () => {
  assert.equal(DESK_RULES.length, 8)
  assert.ok(DESK_RULES.some((rule) => rule.includes('红色只给「等你」')))
  assert.ok(DESK_RULES.some((rule) => rule.includes('「先不」')))
  assert.ok(DESK_RULES.some((rule) => rule.includes('一次只问一件事')))
  assert.ok(DESK_RULES.some((rule) => rule.includes('只有一张亮着的卡')))
})

test('deskCopy：一次下发全部文案，引用同一份常量，不另抄', () => {
  const copy = deskCopy()
  assert.equal(copy.handles, DESK_HANDLE_SPECS)
  assert.equal(copy.moments, DESK_MOMENT_SPECS)
  assert.equal(copy.tiers, DESK_CARD_TIER_SPECS)
  assert.equal(copy.cards, DESK_CARDS)
  assert.equal(copy.glossary, DESK_GLOSSARY)
  assert.equal(copy.rules, DESK_RULES)
})