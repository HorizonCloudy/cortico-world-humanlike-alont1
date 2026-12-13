/**
 * social 模块单测：分词/情绪/风格纯函数，以及 World 的画像、词条候选、审核、提示词与表情包。
 * 运行：tsx --test test/social.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { extractTerms, foldStyle, freshStyle, isLaughter, sentimentScore } from '../src/modules/social/analyze.ts'
import { SOCIAL_DEFAULTS } from '../src/modules/social/config.ts'
import { SocialWorld } from '../src/modules/social/world.ts'

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `hl-${name}-`))

test('纯函数：词条抽取、情绪、笑声、风格指纹', () => {
  const terms = extractTerms('绿皮科技真的强')
  assert.ok(terms.includes('绿皮科技'))
  assert.ok(terms.includes('科技'))
  assert.ok(sentimentScore('开心 喜欢 哈哈') > 0)
  assert.ok(sentimentScore('难过 崩溃') < 0)
  assert.ok(isLaughter('哈哈哈哈'))
  const style = freshStyle()
  foldStyle(style, { text: '短句！', at: Date.parse('2026-12-12T03:00:00Z'), gapSec: 5, hasSticker: true })
  assert.equal(style.messages, 1)
  assert.ok(style.shortRatio > 0.9)
  assert.ok(style.stickerRatio > 0.9)
  assert.equal(style.activeHours.reduce((a, b) => a + b, 0), 1)
})

test('World：画像、话题、梗候选、审核、提示词与表情包', async () => {
  const dir = tempDir('social')
  let latest = 0
  const events: Array<Record<string, unknown>> = []
  const host = {
    store: {
      latestCursor: () => latest,
      range: ({ fromCursor, toCursor }: { fromCursor: number; toCursor: number }) =>
        events.filter((e) => Number(e.cursor) >= fromCursor && Number(e.cursor) <= toCursor),
      get: (cursor: number) => events.find((e) => e.cursor === cursor),
    },
    blob: (handle: string) => (handle === 'img1' ? { bytes: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' } : null),
  }
  const world = new SocialWorld({
    dataDir: dir,
    cfg: { ...SOCIAL_DEFAULTS },
    now: () => Date.parse('2026-12-12T00:00:00Z'),
  })
  await world.start(host as never)

  const push = (cursor: number, ts: string, text: string, sender: string, blobs?: unknown[]): void => {
    events.push({
      cursor, ts, type: 'message', source: 'qq-official', origin: 'external', text,
      meta: { target: { kind: 'group', id: 'g1' }, sender: { openid: sender, name: `昵称${sender}` } },
      ...(blobs ? { blobs } : {}),
    })
    latest = cursor
  }
  push(1, '2026-11-20T10:00:00.000Z', '绿皮科技是啥', 'u1')
  push(2, '2026-11-27T10:00:00.000Z', '绿皮科技又来了', 'u2')
  push(3, '2026-12-01T10:00:00.000Z', '绿皮科技真香', 'u1')
  push(4, '2026-12-02T10:00:00.000Z', '笑死 绿皮科技', 'u2')
  push(5, '2026-12-03T10:00:00.000Z', '绿皮科技 哈哈哈哈', 'u1', [{ handle: 'img1', mime: 'image/png' }])

  const result = await world.flushSync()
  assert.equal(result.messages, 5, JSON.stringify(result))
  assert.ok(world.personDetail('u1'))
  assert.equal(world.personDetail('u1')?.msgCount, 3)
  assert.ok(world.topicList().length >= 1)
  assert.equal(world.stickerList().length, 1)

  const pending = world.reviewList('pending')
  const target = pending.find((item) => item.term === '绿皮科技')
  assert.ok(target, `应该发现「绿皮科技」候选，实际：${pending.slice(0, 10).map((p) => p.term).join(',')}`)
  const entry = world.approveReview(target!.id, '指做性能优化')
  assert.ok(entry)
  assert.equal(world.lexiconList('approved').some((item) => item.term === '绿皮科技'), true)

  const vars = await world.envPromptVars()
  assert.match(vars['social.block'] ?? '', /绿皮科技/)

  // 重载后仍在：公开修改方法必须自己落盘。
  const reloaded = new SocialWorld({ dataDir: dir, cfg: { ...SOCIAL_DEFAULTS }, now: () => Date.parse('2026-12-12T00:00:00Z') })
  assert.equal(reloaded.lexiconList('approved').some((item) => item.term === '绿皮科技'), true)
  await world.stop()
})
