/**
 * memory 模块单测：嵌入确定性、向量库持久化、关系簿、脱敏、World 采集与检索。
 * 运行：tsx --test test/memory.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { HashEmbedding, cosine } from '../src/modules/memory/embedding.ts'
import { MEMORY_DEFAULTS } from '../src/modules/memory/config.ts'
import { redactMemoryText } from '../src/modules/memory/redact.ts'
import { RelationshipBook } from '../src/modules/memory/relationship.ts'
import { MemoryStore } from '../src/modules/memory/vector-store.ts'
import { MemoryWorld } from '../src/modules/memory/world.ts'
import type { MemoryRecord } from '../src/modules/memory/types.ts'

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `hl-${name}-`))

const record = (id: string, text: string): MemoryRecord => ({
  id, ns: 'memories', kind: 'message', scene: 'default', at: 1_000, text,
  importance: 0.5, hash: id, modelId: 'test', dim: 4, offset: 0,
  links: [],
})

test('hash 嵌入：确定性、相近文本更相似', () => {
  const emb = new HashEmbedding(128)
  const a = emb.embedOne('今天考试好紧张')
  const b = emb.embedOne('今天考试有点紧张')
  const c = emb.embedOne('猫粮吃完了')
  assert.deepEqual([...a], [...emb.embedOne('今天考试好紧张')])
  assert.equal(a.length, 128)
  assert.ok(cosine(a, b) > cosine(a, c), `${cosine(a, b)} 应大于 ${cosine(a, c)}`)
})

test('向量库：追加、检索、删除、重载、整表替换', () => {
  const dir = tempDir('store')
  const store = new MemoryStore(dir, 'test', 4)
  store.load()
  store.append(record('m1', '第一句'), new Float32Array([1, 0, 0, 0]))
  store.appendMany([
    { record: record('m2', '第二句'), vector: new Float32Array([0, 1, 0, 0]) },
    { record: record('m3', '第三句'), vector: new Float32Array([0.9, 0.1, 0, 0]) },
  ])
  assert.equal(store.stats().records, 3)
  const hits = store.search(new Float32Array([1, 0, 0, 0]), 2)
  assert.equal(hits[0]!.record.id, 'm1')
  assert.ok(store.remove('m1'))
  assert.equal(store.stats().records, 2)

  const reloaded = new MemoryStore(dir, 'test', 4)
  reloaded.load()
  assert.equal(reloaded.stats().records, 2)
  assert.equal(reloaded.get('m1'), undefined)
  assert.deepEqual([...(reloaded.vectorOf('m2') ?? [])], [0, 1, 0, 0])

  reloaded.replaceAll([{ record: record('m9', '新表'), vector: new Float32Array([0, 0, 1, 0]) }])
  assert.equal(reloaded.stats().records, 1)
  assert.equal(reloaded.get('m2'), undefined)
})

test('关系簿：人物质心、关系边与落盘', () => {
  const dir = tempDir('rel')
  const file = join(dir, 'relations.json')
  const book = new RelationshipBook(file, 'test', 4)
  book.load()
  book.observe({ personId: 'p1', vector: new Float32Array([1, 0, 0, 0]), facet: 'topics', at: 1_000 })
  book.observe({ personId: 'p1', vector: new Float32Array([0, 1, 0, 0]), facet: 'style', at: 2_000, peerId: 'p2', sentiment: 0.5, evidenceId: 'm1' })
  assert.equal(book.person('p1')?.sampleCount, 2)
  assert.equal(book.edges().length, 1)
  assert.equal(book.edges()[0]!.evidenceIds[0], 'm1')
  book.save()

  const reloaded = new RelationshipBook(file, 'test', 4)
  reloaded.load()
  assert.equal(reloaded.person('p1')?.sampleCount, 2)
  assert.equal(reloaded.edges().length, 1)
})

test('脱敏：手机号、邮箱、网址、密钥都不留原文', () => {
  const out = redactMemoryText('加我 13800138000 或 a@b.com 看 https://x.com/a/b 密钥 sk-abcdefghijklmnop')
  assert.ok(!out.includes('13800138000'))
  assert.ok(!out.includes('a@b.com'))
  assert.ok(!out.includes('https://x.com'))
  assert.ok(out.includes('[链接:x.com]'))
  assert.ok(!out.includes('sk-abcdefghijklmnop'))
})

test('World：采集事件、快照、语义检索与提示词注入', async () => {
  const dir = tempDir('world')
  let latest = 0
  const events: Array<Record<string, unknown>> = []
  const host = {
    store: {
      latestCursor: () => latest,
      range: ({ fromCursor, toCursor }: { fromCursor: number; toCursor: number }) =>
        events.filter((e) => Number(e.cursor) >= fromCursor && Number(e.cursor) <= toCursor),
      get: (cursor: number) => events.find((e) => e.cursor === cursor),
    },
    blob: () => null,
  }
  const world = new MemoryWorld({
    dataDir: dir,
    cfg: { ...MEMORY_DEFAULTS, syncGapSec: 5 },
    now: () => Date.parse('2026-12-12T00:00:00Z'),
  })
  await world.start(host as never)
  events.push({
    cursor: 1,
    ts: '2026-12-11T12:00:00.000Z',
    type: 'message',
    source: 'qq-official',
    origin: 'external',
    text: '[回复 旧话] @群友 今天天气不错，适合出门',
    meta: { target: { kind: 'group', id: 'g1' }, sender: { openid: 'u1' } },
  })
  latest = 1
  const result = await world.flushSync()
  assert.equal(result.ingested, 1, JSON.stringify(result))
  assert.equal(world.studioSnapshot().records, 1)

  const hits = await world.searchMemory('天气', {}, 5)
  assert.equal(hits.length, 1)
  assert.ok(!hits[0]!.record.text.includes('@'))
  assert.ok(!hits[0]!.record.text.includes('[回复'))

  const vars = await world.envPromptVars()
  assert.match(vars['memory.block'] ?? '', /天气/)
  await world.stop()
})
