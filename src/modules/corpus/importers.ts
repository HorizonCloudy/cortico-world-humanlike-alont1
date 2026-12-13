/**
 * 导入解析：本地字节/在线网址 → 统一的 ImportPreview。
 *
 * 支持：
 * - 文本 / Markdown / JSON / JSONL / CSV 语料；
 * - 聊天记录（Name: text、[时间] Name: text、{role,content} 等常见形状）；
 * - 普通提示词与 {{变量}} 模板；
 * - SillyTavern / Character Card V2 的 JSON 与 PNG（tEXt/iTXt 里的 chara）；
 * - World Info / Lorebook（含角色卡内嵌 character_book）。
 *
 * 所有解析都是纯函数；联网只发生在 fetchCorpusUrl，且默认拒绝内网地址。
 */
import { lookup } from 'node:dns/promises'
import type { CharacterCard, CorpusDocFormat, CorpusImportKind, ImportPreview, LorebookEntry } from './types.ts'

export function decodeBytes(input: Uint8Array): string {
  let bytes = input
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch { /* 不是 UTF-8，试中文常见编码 */ }
  try {
    return new TextDecoder('gb18030').decode(bytes)
  } catch { /* 运行时不带该编码 */ }
  return new TextDecoder('latin1').decode(bytes)
}

export function detectFormat(name: string, mime: string): CorpusDocFormat {
  const lower = name.toLowerCase()
  if (/\.png$/.test(lower) || /image\/png/.test(mime)) return 'png'
  if (/\.(jsonl|ndjson)$/.test(lower)) return 'jsonl'
  if (/\.json$/.test(lower) || /application\/json/.test(mime)) return 'json'
  if (/\.csv$/.test(lower) || /text\/csv/.test(mime)) return 'csv'
  if (/\.(md|markdown)$/.test(lower)) return 'markdown'
  if (/\.(txt|log|tsv)$/.test(lower) || /^text\//.test(mime)) return 'text'
  return 'unknown'
}

/** 文本里的 {{变量}}，去重保序，最多 20 个。 */
export function extractVars(text: string): string[] {
  const out: string[] = []
  for (const match of String(text ?? '').matchAll(/\{\{\s*([\w.-]{1,40})\s*\}\}/g)) {
    const name = match[1]!
    if (!out.includes(name)) out.push(name)
    if (out.length >= 20) break
  }
  return out
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v ?? '')).filter(Boolean) : []
}

/** Character Card V1（扁平）或 V2（data 包裹）统一成 CharacterCard。 */
export function parseCardJson(raw: unknown): CharacterCard | null {
  if (!raw || typeof raw !== 'object') return null
  const root = raw as Record<string, unknown>
  const data = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : root
  const name = asString(data.name)
  const description = asString(data.description)
  const first = asString(data.first_mes) || asString(data.first_message) || asString(data.greeting)
  if (!name && !description && !first) return null
  const spec = /chara_card_v2/i.test(asString(root.spec)) ? 'v2' : 'v1'
  return {
    spec,
    name,
    description,
    personality: asString(data.personality),
    scenario: asString(data.scenario),
    firstMessage: first,
    exampleDialogue: asString(data.mes_example) || asString(data.example_dialogue),
    systemPrompt: asString(data.system_prompt),
    postHistoryInstructions: asString(data.post_history_instructions),
    creator: asString(data.creator),
    tags: asStringArray(data.tags),
    alternateGreetings: asStringArray(data.alternate_greetings),
  }
}

/** SillyTavern World Info / 角色卡 character_book → 统一世界书条目。 */
export function parseLorebookJson(raw: unknown): Array<Omit<LorebookEntry, 'id' | 'sourceId'>> {
  if (!raw || typeof raw !== 'object') return []
  const root = raw as Record<string, unknown>
  const book = root.entries ?? (root.character_book && typeof root.character_book === 'object'
    ? (root.character_book as Record<string, unknown>).entries
    : root.originalData)
  const out: Array<Omit<LorebookEntry, 'id' | 'sourceId'>> = []
  const push = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object') return
    const e = entry as Record<string, unknown>
    const content = asString(e.content) || asString(e.text)
    const keys = [...asStringArray(e.keys), ...asStringArray(e.key), asString(e.keyword)].filter(Boolean)
    if (!content.trim()) return
    out.push({
      keys: [...new Set(keys.map((k) => k.trim()).filter(Boolean))].slice(0, 20),
      content: content.trim().slice(0, 8000),
      enabled: e.enabled !== false && e.disable !== true,
      constant: e.constant === true,
      order: Number.isFinite(e.insertion_order) ? Number(e.insertion_order) : Number.isFinite(e.order) ? Number(e.order) : 100,
      position: asString(e.position) || 'after',
      comment: asString(e.comment).slice(0, 80),
    })
  }
  if (Array.isArray(book)) book.forEach(push)
  else if (book && typeof book === 'object') Object.values(book as Record<string, unknown>).forEach(push)
  return out.slice(0, 2000)
}

/** 从聊天记录里认出发言人，并归一成「名字：内容」。 */
export function parseChatLines(text: string): { lines: string[]; speakers: string[] } {
  const speakers = new Set<string>()
  const lines: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = line.match(/^(?:\[[^\]]{1,40}\]\s*)?(?:\([^)]{1,20}\)\s*)?([^:：]{1,24})\s*[:：]\s*(.+)$/)
    if (match) {
      const name = match[1]!.trim()
      if (!/^\d{1,2}[-/]\d{1,2}/.test(name)) {
        speakers.add(name)
        lines.push(`${name}：${match[2]!.trim()}`)
        continue
      }
    }
    lines.push(line)
  }
  return { lines, speakers: [...speakers].slice(0, 20) }
}

function csvToText(text: string): string {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1 }
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else if (ch !== '\r') cell += ch
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  if (!rows.length) return ''
  const header = rows[0]!
  const textCol = header.findIndex((h) => /text|content|message|content|正文|内容|message/i.test(h))
  return rows.slice(1).map((cells) => {
    if (textCol >= 0 && cells[textCol]) return cells[textCol]!.trim()
    return cells.filter(Boolean).join(' | ')
  }).filter(Boolean).join('\n')
}

interface PngText { keyword: string; text: string }

/** 读 PNG 的 tEXt / iTXt（不压缩的那种）；zTXt 需要解压，暂不支持。 */
export function pngTextChunks(bytes: Uint8Array): PngText[] {
  const out: PngText[] = []
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return out
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  const decoder = new TextDecoder('latin1')
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset)
    const type = decoder.decode(bytes.subarray(offset + 4, offset + 8))
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    if (type === 'tEXt') {
      const zero = data.indexOf(0)
      if (zero > 0) out.push({ keyword: decoder.decode(data.subarray(0, zero)), text: decoder.decode(data.subarray(zero + 1)) })
    } else if (type === 'iTXt') {
      const zero = data.indexOf(0)
      if (zero > 0) {
        const keyword = decoder.decode(data.subarray(0, zero))
        // keyword\0 compressionFlag compressionMethod languageTag\0 translated\0 text
        const rest = data.subarray(zero + 1)
        const flag = rest[0] === 1
        const langEnd = rest.indexOf(0, 2)
        const transEnd = langEnd >= 0 ? rest.indexOf(0, langEnd + 1) : -1
        if (!flag && transEnd >= 0) out.push({ keyword, text: new TextDecoder('utf-8').decode(rest.subarray(transEnd + 1)) })
      }
    }
    if (type === 'IEND') break
    offset += 12 + length
  }
  return out
}

export function cardFromPng(bytes: Uint8Array): CharacterCard | null {
  for (const chunk of pngTextChunks(bytes)) {
    if (!/^(chara|ccv3|character)$/i.test(chunk.keyword)) continue
    try {
      const json = JSON.parse(Buffer.from(chunk.text, 'base64').toString('utf8')) as unknown
      const card = parseCardJson(json)
      if (card) return card
    } catch { /* 坏卡跳过 */ }
  }
  return null
}

function chatFromJson(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object') return ''
      const row = item as Record<string, unknown>
      const who = asString(row.name) || asString(row.sender) || asString(row.speaker) || asString(row.role)
      const text = asString(row.content) || asString(row.text) || asString(row.message)
      return text ? (who && who !== 'user' && who !== 'assistant' ? `${who}：${text}` : text) : ''
    }).filter(Boolean).join('\n')
  }
  if (value && typeof value === 'object') {
    const root = value as Record<string, unknown>
    if (Array.isArray(root.messages)) return chatFromJson(root.messages)
    if (Array.isArray(root.data)) return chatFromJson(root.data)
  }
  return ''
}

export function analyzeImport(input: {
  bytes: Uint8Array
  name: string
  mime?: string
  kind?: CorpusImportKind
}): ImportPreview {
  const format = detectFormat(input.name, input.mime ?? '')
  const kind = input.kind ?? 'auto'
  const warnings: string[] = []
  const title = input.name.replace(/\.[a-z0-9]+$/i, '').slice(0, 60) || '未命名'

  if (format === 'png') {
    const card = cardFromPng(input.bytes)
    if (!card) {
      return { format, kind: 'corpus', title, bytes: input.bytes.length, chars: 0, lines: 0, speakers: [], vars: [], text: '', warnings: ['这张 PNG 里没有找到 chara/ccv3 角色卡数据。'] }
    }
    const text = renderCard(card)
    return { format, kind: 'card', title: card.name || title, bytes: input.bytes.length, chars: text.length, lines: text.split('\n').length, speakers: [], vars: extractVars(text), card, text, warnings }
  }

  const raw = decodeBytes(input.bytes)
  const trimmed = raw.trim()
  let text = raw
  let speakers: string[] = []
  let card: CharacterCard | undefined
  let lorebook: Array<Omit<LorebookEntry, 'id' | 'sourceId'>> | undefined
  let detected: ImportPreview['kind'] = 'corpus'

  if (format === 'json' || format === 'jsonl') {
    if (format === 'jsonl') {
      const rows = trimmed.split(/\r?\n/).filter(Boolean).map((line) => {
        try { return JSON.parse(line) as unknown } catch { return line }
      })
      text = rows.map((row) => (typeof row === 'string' ? row : chatFromJson([row]))).filter(Boolean).join('\n')
    } else {
      let parsed: unknown
      try { parsed = JSON.parse(trimmed) } catch { warnings.push('JSON 解析失败，按纯文本导入。') }
      if (parsed !== undefined) {
        const maybeCard = parseCardJson(parsed)
        const maybeLore = parseLorebookJson(parsed)
        if (maybeCard && (kind === 'auto' || kind === 'card')) {
          card = maybeCard
          detected = 'card'
          text = renderCard(card)
        } else if (maybeLore.length && (kind === 'auto' || kind === 'lorebook')) {
          lorebook = maybeLore
          detected = 'lorebook'
          text = maybeLore.map((entry) => `${entry.keys.join('、') || '常驻'}：${entry.content}`).join('\n\n')
        } else {
          const chat = chatFromJson(parsed)
          text = chat || (typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2))
        }
      }
    }
  } else if (format === 'csv') {
    text = csvToText(raw) || raw
  } else if (format === 'markdown' || format === 'text' || format === 'unknown') {
    text = raw
  }

  if (detected === 'corpus') {
    const parsed = parseChatLines(text)
    speakers = parsed.speakers
    text = parsed.lines.join('\n')
  }

  let vars = extractVars(text)
  if (kind === 'prompt' || (kind === 'auto' && detected === 'corpus' && vars.length > 0 && text.length < 4000)) {
    detected = 'prompt'
  }  if (kind === 'card' && !card) warnings.push('没有识别出角色卡字段（name/description/first_mes）。')
  if (kind === 'lorebook' && !lorebook) {
    lorebook = parseLorebookJson({ entries: [] })
    warnings.push('没有识别出世界书条目（entries）。')
  }

  const finalKind: ImportPreview['kind'] = kind === 'prompt' ? 'prompt'
    : kind === 'card' ? 'card'
      : kind === 'lorebook' ? 'lorebook'
        : kind === 'corpus' ? 'corpus'
          : detected

  return {
    format: format === 'unknown' ? 'text' : format,
    kind: finalKind,
    title: card?.name || title,
    bytes: input.bytes.length,
    chars: text.length,
    lines: text ? text.split('\n').length : 0,
    speakers,
    vars: vars.length ? vars : (vars = extractVars(text), vars),
    ...(card ? { card } : {}),
    ...(lorebook ? { lorebook } : {}),
    text: text.trim(),
    warnings,
  }
}

export function renderCard(card: CharacterCard): string {
  return [
    card.name ? `# ${card.name}` : '',
    card.description ? `## 人设\n${card.description}` : '',
    card.personality ? `## 性格\n${card.personality}` : '',
    card.scenario ? `## 场景\n${card.scenario}` : '',
    card.systemPrompt ? `## 系统提示词\n${card.systemPrompt}` : '',
    card.firstMessage ? `## 开场白\n${card.firstMessage}` : '',
    card.exampleDialogue ? `## 示例对话\n${card.exampleDialogue}` : '',
    card.postHistoryInstructions ? `## 后置指令\n${card.postHistoryInstructions}` : '',
  ].filter(Boolean).join('\n\n')
}

// ---------------------------------------------------------------------------
// 在线导入
// ---------------------------------------------------------------------------

export interface FetchOptions {
  timeoutSec: number
  maxRedirects: number
  maxBytes: number
  allowPrivateHosts: boolean
}

export function isPrivateAddress(address: string): boolean {
  const clean = address.toLowerCase()
  if (clean === '::1' || clean === '::' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true
  if (clean.startsWith('::ffff:')) return isPrivateAddress(clean.slice(7))
  if (clean === 'localhost' || clean.endsWith('.local')) return true
  const v4 = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!v4) return false
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

/** 只允许 http/https；默认拒绝内网与 localhost，先查字面量再查 DNS。 */
export async function assertSafeUrl(raw: string, allowPrivateHosts: boolean): Promise<URL> {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('网址格式不正确') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http/https')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!allowPrivateHosts) {
    if (isPrivateAddress(host)) throw new Error('默认不允许导入内网 / 本机地址')
    try {
      const addresses = await lookup(host, { all: true })
      if (addresses.some((entry) => isPrivateAddress(entry.address))) throw new Error('该域名解析到内网 / 本机地址，已拒绝')
    } catch (error) {
      if (error instanceof Error && /内网|本机/.test(error.message)) throw error
      // 解析不了交给 fetch 报错。
    }
  }
  return url
}

/** GitHub 的 blob 页面自动换成 raw 地址，省得用户自己找 raw。 */
export function toRawUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.hostname === 'github.com') {
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts.length >= 5 && parts[2] === 'blob') {
        return `https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/${parts[3]}/${parts.slice(4).join('/')}`
      }
    }
    return raw
  } catch {
    return raw
  }
}

export async function fetchCorpusUrl(rawUrl: string, opts: FetchOptions): Promise<{ bytes: Uint8Array; mime: string; finalUrl: string }> {
  let url = toRawUrl(rawUrl)
  for (let hop = 0; hop <= opts.maxRedirects; hop += 1) {
    const safe = await assertSafeUrl(url, opts.allowPrivateHosts)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(3, opts.timeoutSec) * 1000)
    timer.unref?.()
    try {
      const res = await fetch(safe, { redirect: 'manual', signal: controller.signal, headers: { 'user-agent': 'cortico-humanlike-corpus/1' } })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) throw new Error(`HTTP ${res.status} 没有跳转地址`)
        url = new URL(location, safe).toString()
        continue
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const declared = Number(res.headers.get('content-length') ?? 0)
      if (declared > opts.maxBytes) throw new Error(`文件超过上限（${Math.round(opts.maxBytes / 1024 / 1024)} MB）`)
      const buffer = new Uint8Array(await res.arrayBuffer())
      if (buffer.length > opts.maxBytes) throw new Error(`文件超过上限（${Math.round(opts.maxBytes / 1024 / 1024)} MB）`)
      const mime = res.headers.get('content-type') ?? ''
      return { bytes: buffer, mime, finalUrl: safe.toString() }
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('跳转次数过多')
}
