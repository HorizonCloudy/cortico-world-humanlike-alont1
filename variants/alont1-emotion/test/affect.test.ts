/**
 * 情绪深化层单测：appraisal、调节、按人分账、情绪记忆与 FeelingModule 的事件同步。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AffectBook, appraise, regulate } from '../src/modules/feeling/affect.ts'
import { FEELING_MODULE_DEFAULTS } from '../src/modules/feeling/config.ts'
import { FeelingModule } from '../src/modules/feeling/world.ts'

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `hl-${name}-`))

test('appraisal：正负、意外、越界与应对潜力', () => {
  const warm = appraise({ text: '谢谢你，今天真的很开心', about: 'u1', personName: '阿云' })
  assert.ok(warm.pleasantness > 0.2)
  assert.ok((warm.axes.joy ?? 0) > 0)
  assert.equal(warm.agency, 'other')

  const hurt = appraise({ text: '你怎么这样，我真的很难受，不知道怎么办', about: 'u1' })
  assert.ok(hurt.pleasantness < 0)
  assert.ok((hurt.axes.sadness ?? 0) > 0 || (hurt.axes.fear ?? 0) > 0)

  const rude = appraise({ text: '滚，闭嘴，废物' })
  assert.ok(rude.norm < 0)
  assert.ok((rude.axes.disgust ?? 0) > 0 || (rude.axes.anger ?? 0) > 0)

  const surprised = appraise({ text: '居然是你，没想到', expected: 0.1 })
  assert.ok(surprised.novelty > 0.5)
  assert.ok((surprised.axes.surprise ?? 0) > 0)
})

test('regulation：按状态选策略，不假装成功', () => {
  const anger = regulate({ pad: { valence: -0.6, arousal: 0.7, dominance: 0.6 }, rumination: false, top: { key: 'anger', label: '愤怒', dev: 0.5 } })
  assert.equal(anger.strategy, 'suppression')
  assert.ok(anger.promptLine)
  const sad = regulate({ pad: { valence: -0.5, arousal: -0.4, dominance: -0.3 }, rumination: false, top: { key: 'sadness', label: '难过', dev: 0.4 } })
  assert.equal(sad.strategy, 'attention')
  const rum = regulate({ pad: { valence: -0.4, arousal: 0.2, dominance: 0 }, rumination: true, top: { key: 'sadness', label: '难过', dev: 0.3 } })
  assert.equal(rum.strategy, 'reappraisal')
  const happy = regulate({ pad: { valence: 0.6, arousal: 0.4, dominance: 0.2 }, rumination: false, top: { key: 'joy', label: '喜悦', dev: 0.5 } })
  assert.equal(happy.strategy, 'expression')
})

test('AffectBook：EMA、持久化、心情一致回忆', () => {
  const dir = tempDir('affect')
  const file = join(dir, 'feeling-affect.json')
  let now = Date.parse('2026-12-13T00:00:00Z')
  const book = new AffectBook(file, { now: () => now, halfLifeDays: 3 })
  book.observe({ personId: 'u1', sentiment: 0.8, intensity: 0.8, why: '被夸了' })
  book.observe({ personId: 'u1', sentiment: 0.6, intensity: 0.6 })
  assert.ok((book.person('u1')?.valence ?? 0) > 0)
  const posNote = book.addMemory({ text: '一起看猫', appraisal: appraise({ text: '好开心，谢谢你' }) })
  const negNote = book.addMemory({ text: '被骂了，很难受', appraisal: appraise({ text: '滚，废物' }) })
  const recalled = book.recall({ valence: posNote.valence, arousal: posNote.arousal, k: 1 })
  assert.equal(recalled[0]?.id, posNote.id)

  now += 10 * 86_400_000
  book.observe({ personId: 'u1', sentiment: 0, intensity: 0 })
  assert.ok(Math.abs(book.person('u1')!.valence) < 0.5)

  book.save()
  const reloaded = new AffectBook(file, { now: () => now })
  assert.ok(reloaded.person('u1'))
  assert.equal(reloaded.memories().length, 2)
  assert.ok(negNote.id)
})

test('FeelingModule：事件同步 → 按人分账与提示词变量', async () => {
  const dir = tempDir('feel-sync')
  let latest = 0
  const events: Array<Record<string, unknown>> = []
  const host = {
    store: {
      latestCursor: () => latest,
      range: ({ fromCursor, toCursor }: { fromCursor: number; toCursor: number }) =>
        events.filter((e) => Number(e.cursor) >= fromCursor && Number(e.cursor) <= toCursor),
      get: (cursor: number) => events.find((e) => e.cursor === cursor),
    },
  }
  const mod = new FeelingModule({ cfg: { ...FEELING_MODULE_DEFAULTS }, dataDir: dir, personName: (id) => (id === 'u1' ? '阿云' : '') })
  await mod.start(host as never)
  events.push(
    { cursor: 1, ts: '2026-12-13T01:00:00.000Z', type: 'message', source: 'qq-official', origin: 'external', text: '今天好开心，谢谢你', meta: { sender: { openid: 'u1' }, target: { kind: 'group', id: 'g1' } } },
    { cursor: 2, ts: '2026-12-13T01:01:00.000Z', type: 'message', source: 'qq-official', origin: 'external', text: '刚才那件事真的很难受', meta: { sender: { openid: 'u1' }, target: { kind: 'group', id: 'g1' } } },
  )
  latest = 2
  const result = await mod.syncInbound()
  assert.equal(result.processed, 2)
  assert.equal(result.people, 1)
  const vars = await mod.envPromptVars()
  assert.match(vars['feeling.person'] ?? '', /阿云/)
  const snap = await mod.studioSnapshot()
  assert.ok(Array.isArray((snap as { people?: unknown[] }).people))
  assert.equal(((snap as { people: unknown[] }).people).length, 1)
  await mod.stop()
})
