/**
 * corpus 模块单测：解析（文本/JSONL/CSV/角色卡/PNG/世界书）、切块检索、梗词挖掘、
 * FFA 票据与下载校验、以及 CorpusWorld 的导入/检索/提示词注入。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { bm25Search, chunkText } from '../src/modules/corpus/chunk.ts'
import { CORPUS_DEFAULTS } from '../src/modules/corpus/config.ts'
import { ffaDownload, ffaList, type FfaOptions } from '../src/modules/corpus/ffa.ts'
import { analyzeImport, assertSafeUrl, decodeBytes, parseChatLines } from '../src/modules/corpus/importers.ts'
import { mineTerms } from '../src/modules/corpus/mine.ts'
import { CorpusWorld } from '../src/modules/corpus/world.ts'

const enc = new TextEncoder()
const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `hl-${name}-`))

test('解码与聊天行解析', () => {
  assert.equal(decodeBytes(enc.encode('你好')), '你好')
  // 「你好」的 GBK 字节：应回退到 gb18030，而不是乱码。
  assert.equal(decodeBytes(Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3])), '你好')
  const parsed = parseChatLines('[12:00] 阿云: 你好呀\n阿强：在吗')
  assert.deepEqual(parsed.speakers, ['阿云', '阿强'])
  assert.match(parsed.lines.join('\n'), /阿云：你好呀/)
})

test('导入识别：纯文本 / JSONL / CSV / 角色卡 / 世界书', () => {
  const text = analyzeImport({ bytes: enc.encode('今天好开心\n第二行'), name: 'a.txt' })
  assert.equal(text.kind, 'corpus')

  const jsonl = analyzeImport({ bytes: enc.encode('{"role":"user","content":"你好"}\n{"role":"assistant","content":"在的"}'), name: 'chat.jsonl' })
  assert.match(jsonl.text, /你好/)
  assert.match(jsonl.text, /在的/)

  const csv = analyzeImport({ bytes: enc.encode('name,text\n阿云,你好\n阿强,在吗'), name: 'log.csv' })
  assert.equal(csv.text, '你好\n在吗')

  const cardJson = JSON.stringify({
    spec: 'chara_card_v2',
    data: { name: '阿云', description: '考研的大学生', first_mes: '在吗', personality: '话短', tags: ['朋友'], mes_example: '<START>\n阿云：我去图书馆了' },
  })
  const card = analyzeImport({ bytes: enc.encode(cardJson), name: 'card.json' })
  assert.equal(card.kind, 'card')
  assert.equal(card.card?.name, '阿云')
  assert.match(card.text, /考研的大学生/)

  const lore = analyzeImport({
    bytes: enc.encode(JSON.stringify({ entries: { 0: { keys: ['猫'], content: '她养了一只橘猫', enabled: true, insertion_order: 3 } } })),
    name: 'world.json',
  })
  assert.equal(lore.kind, 'lorebook')
  assert.equal(lore.lorebook?.length, 1)
  assert.deepEqual(lore.lorebook?.[0]?.keys, ['猫'])
})

test('PNG 角色卡：从 tEXt 的 chara 里读出 V2 卡', () => {
  const card = { spec: 'chara_card_v2', data: { name: '小味', description: '一只桌宠', first_mes: '嗨' } }
  const png = pngWithText('chara', Buffer.from(JSON.stringify(card)).toString('base64'))
  const preview = analyzeImport({ bytes: png, name: 'card.png' })
  assert.equal(preview.kind, 'card')
  assert.equal(preview.card?.name, '小味')
})

function pngWithText(keyword: string, text: string): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    new DataView(out.buffer).setUint32(0, data.length)
    out.set(enc.encode(type), 4)
    out.set(data, 8)
    return out
  }
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = chunk('IHDR', new Uint8Array(13))
  const textData = new Uint8Array([...enc.encode(keyword), 0, ...enc.encode(text)])
  const txt = chunk('tEXt', textData)
  const iend = chunk('IEND', new Uint8Array(0))
  const out = new Uint8Array(signature.length + ihdr.length + txt.length + iend.length)
  let offset = 0
  for (const part of [signature, ihdr, txt, iend]) { out.set(part, offset); offset += part.length }
  return out
}

test('切块与 BM25：相关文档排前面', () => {
  const chunks = chunkText('第一段。'.repeat(300), { chars: 200, overlap: 20 })
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every((chunk) => chunk.text.length <= 201))
  assert.equal(chunks[0]!.start, 0)
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(chunks[i]!.start > chunks[i - 1]!.start)
    assert.ok(chunks[i]!.start < chunks[i - 1]!.start + chunks[i - 1]!.text.length)
  }

  const hits = bm25Search('猫咪 疫苗', [
    { id: 'cat', text: '猫咪打疫苗要提前预约' },
    { id: 'food', text: '今天吃了火锅' },
    { id: 'dog', text: '狗粮吃完了' },
  ], 2)
  assert.equal(hits[0]?.id, 'cat')
})

test('梗词挖掘：重复出现的组合进候选', () => {
  const text = '绿皮科技真的强。绿皮科技又来了。绿皮科技太香了。绿皮科技无敌。'
  const mined = mineTerms([text], { minCount: 3, maxEntries: 50 })
  assert.ok(mined.some((term) => term.term === '绿皮科技'), mined.slice(0, 8).map((t) => t.term).join(','))
})

test('FFA：票据请求、列表解析与 SHA-256 校验', async () => {
  const opts: FfaOptions = {
    hubUrl: 'https://8.148.13.225:8443',
    serviceId: 'svc',
    serviceSecret: 'secret',
    timeoutSec: 5,
  }
  const calls: Array<{ url: string; init: RequestInit }> = []
  const payload = Uint8Array.from([1, 2, 3, 4])
  const sha = createHash('sha256').update(payload).digest('hex')
  let step = 0
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    if (String(url).endsWith('/v1/content/tickets')) {
      return new Response(JSON.stringify({ ok: true, result: { url: 'https://8.137.59.209/content/v1/work', ticket: 'TICKET-1', expiresAt: '2026-12-13T00:02:00Z' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    step += 1
    if (step === 1) {
      return new Response(JSON.stringify({ items: [{ item: 'midnight-letter', version: '1.0', title: '午夜来信', format: 'json', bytes: 4, sha256: sha }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(payload, { status: 200, headers: { sha256: sha, 'content-disposition': 'attachment; filename="letter.json"' } })
  }) as typeof fetch

  const list = await ffaList({ ...opts, fetchImpl })
  assert.equal(list.length, 1)
  assert.equal(list[0]?.item, 'midnight-letter')
  const ticketCall = calls[0]!
  assert.equal(ticketCall.init.method, 'POST')
  assert.match(String((ticketCall.init.headers as Record<string, string>).authorization), /^Basic /)
  assert.match(String(ticketCall.init.body), /"action":"list"/)

  const file = await ffaDownload({ ...opts, fetchImpl }, { item: 'midnight-letter', version: '1.0' })
  assert.deepEqual([...file.bytes], [...payload])
  assert.equal(file.name, 'letter.json')
  assert.equal(file.sha256, sha)

  await assert.rejects(() => assertSafeUrl('http://127.0.0.1/x', false))
  await assert.rejects(() => assertSafeUrl('http://localhost/x', false))
})

test('World：导入语料与提示词、检索、世界书命中、风格行', async () => {
  const dir = tempDir('corpus-world')
  const host = {
    store: {
      latestCursor: () => 1,
      range: () => [{ cursor: 1, origin: 'external', text: '今天聊到猫咪疫苗' }],
    },
  }
  const world = new CorpusWorld({
    dataDir: dir,
    cfg: { ...CORPUS_DEFAULTS, style: { enabled: true, minSamples: 5 } },
    now: () => Date.parse('2026-12-13T00:00:00Z'),
    botName: () => '小味',
  })
  await world.start(host as never)

  const chat = Array.from({ length: 30 }, (_, i) => `阿云：今天第${i}句，猫咪真可爱呀`).join('\n')
  const imported = world.importPaste(chat, '聊天记录')
  assert.equal(imported.ok, true)
  assert.equal(world.studioSnapshot().docs, 1)
  assert.ok(world.search('猫咪', 3).length >= 1)

  const prompt = world.importPaste('你是{{char}}，正在和{{user}}聊天。', '模板', 'prompt')
  assert.equal(prompt.promptIds.length, 1)
  assert.equal(world.togglePrompt(prompt.promptIds[0]!, true), true)

  world.importPaste(JSON.stringify({ entries: { 0: { keys: ['疫苗'], content: '打疫苗要提前预约', enabled: true } } }), '世界书', 'auto')
  const vars = world.envPromptVars()
  assert.match(vars['corpus.block'] ?? '', /你是小味/)
  assert.match(vars['corpus.block'] ?? '', /打疫苗要提前预约/)
  assert.ok((vars['corpus.style'] ?? '').length > 0)
  await world.stop()
})
