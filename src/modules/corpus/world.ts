/**
 * 「语料与提示词导入」World（可选子模块，默认关闭）。
 *
 * - 语料：本地文件 / 在线网址 / FFA 工坊 → 解析、去重、切块、BM25 检索；
 * - 提示词：普通提示词、角色卡、世界书、模板变量 → 提示词库，按开关与关键词注入；
 * - 风格：用 voice 的纯函数统计语料里的句长/标点/口语词，输出一行参考；
 * - 梗词：n-gram + 互信息 + 邻字熵 → 候选，人工确认后进术语表。
 *
 * 默认不联网：在线导入只在用户填网址或从 FFA 拉取时发生。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Language } from 'cortico/core/language.ts'
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts'
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import { CORPUS_DEFAULTS, type CorpusConfigSection } from './config.ts'
import { analyzeImport, extractVars, fetchCorpusUrl } from './importers.ts'
import { ffaDownload, ffaList, ffaUsage, type FfaOptions } from './ffa.ts'
import { bm25Search, chunkText } from './chunk.ts'
import { mineTerms } from './mine.ts'
import { freshLearnState, ingestMessages, renderLearnLine, type LearnMessage } from '../voice/learn.ts'
import type {
  CharacterCard, CorpusDoc, CorpusImportResult, CorpusMeta, CorpusSource, CorpusStudioSnapshot,
  CorpusSearchHit, FfaEntry, ImportPreview, LexCandidate, LorebookEntry, PromptEntry,
} from './types.ts'

export interface CorpusWorldOptions {
  dataDir: string
  timezone?: string
  cfg?: CorpusConfigSection
  now?: () => number
  activeChannel?: () => string
  secret?: (name: string) => string | undefined
  botName?: () => string
}

export const CORPUS_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_corpus',
  description:
    '导入与管理语料/提示词。import_text=导入粘贴的文本；import_url=从网址导入；ffa_list=看 FFA 工坊可下载版本；'
    + 'ffa_import=从 FFA 下载并导入；list=列出已导入文档；search=在语料里检索；mine=挖掘梗词；status=统计；forget=按 id 删除文档。',
  tags: ['read', 'write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['import_text', 'import_url', 'ffa_list', 'ffa_import', 'list', 'search', 'mine', 'status', 'forget'], description: '操作类型。' },
      text: { type: 'string', description: '[import_text] 文本内容。' },
      title: { type: 'string', description: '[import_text] 标题。' },
      url: { type: 'string', description: '[import_url] http/https 地址。' },
      item: { type: 'string', description: '[ffa_import] 作品 ID。' },
      version: { type: 'string', description: '[ffa_import] 版本号。' },
      id: { type: 'string', description: '[forget] 文档 id。' },
      query: { type: 'string', description: '[search] 检索语句。' },
      kind: { type: 'string', enum: ['auto', 'corpus', 'prompt', 'card', 'lorebook'], description: '导入类型，默认 auto。' },
      k: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数。' },
    },
    required: ['action'],
  },
}

function freshMeta(): CorpusMeta {
  return { version: 1, nextId: 1, sources: [], prompts: [], lorebook: [], lexicon: [], lastImportAt: 0 }
}

function clip(text: string, n: number): string {
  if (text.length <= n) return text
  const cut = text.slice(0, n)
  const last = cut.charCodeAt(cut.length - 1)
  return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}…`
}

export class CorpusWorld implements World {
  readonly id = 'corpus'
  private readonly cfg: CorpusConfigSection
  private readonly dir: string
  private readonly docsFile: string
  private readonly metaFile: string
  private readonly now: () => number
  private readonly secret?: (name: string) => string | undefined
  private readonly botName?: () => string
  private readonly activeChannel?: () => string
  private meta: CorpusMeta = freshMeta()
  private docs = new Map<string, CorpusDoc>()
  private chunks: Array<{ id: string; docId: string; text: string }> = []
  private host: WorldHost | null = null
  private styleCache: { key: string; line: string } | null = null
  private queryCache: { cursor: number; text: string } | null = null

  constructor(opts: CorpusWorldOptions) {
    this.cfg = {
      ...CORPUS_DEFAULTS,
      ...opts.cfg,
      import: { ...CORPUS_DEFAULTS.import, ...opts.cfg?.import },
      chunk: { ...CORPUS_DEFAULTS.chunk, ...opts.cfg?.chunk },
      retrieval: { ...CORPUS_DEFAULTS.retrieval, ...opts.cfg?.retrieval },
      style: { ...CORPUS_DEFAULTS.style, ...opts.cfg?.style },
      mine: { ...CORPUS_DEFAULTS.mine, ...opts.cfg?.mine },
      prompt: { ...CORPUS_DEFAULTS.prompt, ...opts.cfg?.prompt },
      privacy: { ...CORPUS_DEFAULTS.privacy, ...opts.cfg?.privacy },
      ffa: { ...CORPUS_DEFAULTS.ffa, ...opts.cfg?.ffa },
    }
    this.dir = join(opts.dataDir, 'corpus')
    this.docsFile = join(this.dir, 'docs.jsonl')
    this.metaFile = join(this.dir, 'meta.json')
    this.now = opts.now ?? (() => Date.now())
    this.secret = opts.secret
    this.botName = opts.botName
    this.activeChannel = opts.activeChannel
    this.load()
  }

  // ── 存储 ────────────────────────────────────────────────────────────────

  private load(): void {
    mkdirSync(this.dir, { recursive: true })
    const meta = readJsonSafe<Partial<CorpusMeta>>(this.metaFile, () => ({}), 'corpus/meta.json')
    const out = freshMeta()
    out.nextId = Number.isSafeInteger(meta.nextId) && Number(meta.nextId) > 0 ? Number(meta.nextId) : 1
    out.lastImportAt = Number.isFinite(meta.lastImportAt) ? Number(meta.lastImportAt) : 0
    if (Array.isArray(meta.sources)) out.sources = meta.sources.filter((x): x is CorpusSource => Boolean(x && typeof x === 'object' && typeof (x as CorpusSource).id === 'string'))
    if (Array.isArray(meta.prompts)) out.prompts = meta.prompts.filter((x): x is PromptEntry => Boolean(x && typeof x === 'object' && typeof (x as PromptEntry).id === 'string'))
    if (Array.isArray(meta.lorebook)) out.lorebook = meta.lorebook.filter((x): x is LorebookEntry => Boolean(x && typeof x === 'object' && typeof (x as LorebookEntry).id === 'string'))
    if (Array.isArray(meta.lexicon)) out.lexicon = meta.lexicon.filter((x): x is LexCandidate => Boolean(x && typeof x === 'object' && typeof (x as LexCandidate).term === 'string'))
    this.meta = out
    this.docs.clear()
    if (existsSync(this.docsFile)) {
      for (const line of readFileSync(this.docsFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const doc = JSON.parse(line) as CorpusDoc
          if (doc && typeof doc.id === 'string' && typeof doc.text === 'string') this.docs.set(doc.id, doc)
        } catch { /* 坏行跳过 */ }
      }
    }
    this.rebuildChunks()
  }

  private saveMeta(): void {
    writeJsonAtomic(this.metaFile, this.meta)
  }

  private rewriteDocs(): void {
    writeFileSync(this.docsFile, [...this.docs.values()].map((doc) => JSON.stringify(doc)).join('\n') + (this.docs.size ? '\n' : ''))
  }

  private rebuildChunks(): void {
    this.chunks = []
    for (const doc of this.docs.values()) {
      for (const [index, chunk] of chunkText(doc.text, { chars: this.cfg.chunk.chars, overlap: this.cfg.chunk.overlap }).entries()) {
        this.chunks.push({ id: `${doc.id}#${index}`, docId: doc.id, text: chunk.text })
      }
    }
    this.styleCache = null
  }

  // ── 导入 ────────────────────────────────────────────────────────────────

  preview(input: { bytes: Uint8Array; name: string; mime?: string; kind?: string }): ImportPreview {
    const kinds = ['auto', 'corpus', 'prompt', 'card', 'lorebook'] as const
    const kind = kinds.find((item) => item === input.kind) ?? 'auto'
    return analyzeImport({ bytes: input.bytes, name: input.name, mime: input.mime, kind })
  }

  async importUrl(rawUrl: string, kind: 'auto' | 'corpus' | 'prompt' | 'card' | 'lorebook' = 'auto'): Promise<CorpusImportResult> {
    if (!this.cfg.import.allowUrl) return this.fail('在线导入已在配置里关闭。')
    try {
      const fetched = await fetchCorpusUrl(rawUrl, {
        timeoutSec: this.cfg.import.urlTimeoutSec,
        maxRedirects: this.cfg.import.maxRedirects,
        maxBytes: this.cfg.import.maxDocMb * 1024 * 1024,
        allowPrivateHosts: this.cfg.import.allowPrivateHosts,
      })
      const name = decodeURIComponent(new URL(fetched.finalUrl).pathname.split('/').pop() || 'online') || 'online'
      const preview = analyzeImport({ bytes: fetched.bytes, name, mime: fetched.mime, kind })
      const origin = (() => { try { const u = new URL(fetched.finalUrl); return `${u.origin}${u.pathname}` } catch { return rawUrl } })()
      return this.apply(preview, { kind: 'url', label: preview.title, origin })
    } catch (error) {
      return this.fail(`在线导入失败：${String(error)}`)
    }
  }

  importBytes(input: { bytes: Uint8Array; name: string; mime?: string; kind?: 'auto' | 'corpus' | 'prompt' | 'card' | 'lorebook' }): CorpusImportResult {
    if (input.bytes.byteLength > this.cfg.import.maxDocMb * 1024 * 1024) return this.fail(`文件超过上限（${this.cfg.import.maxDocMb} MB）。`)
    const preview = analyzeImport({ bytes: input.bytes, name: input.name, mime: input.mime, kind: input.kind })
    return this.apply(preview, { kind: 'file', label: preview.title, origin: input.name })
  }

  importPaste(text: string, title = '粘贴文本', kind: 'auto' | 'corpus' | 'prompt' = 'auto'): CorpusImportResult {
    const bytes = new TextEncoder().encode(text)
    const preview = analyzeImport({ bytes, name: `${title}.txt`, kind })
    return this.apply(preview, { kind: 'paste', label: title, origin: '粘贴' })
  }

  private apply(preview: ImportPreview, source: { kind: CorpusSource['kind']; label: string; origin: string }): CorpusImportResult {
    if (!preview.text.trim() && !preview.card) return this.fail('没有解析出可导入的内容。')
    const sourceId = `s${this.meta.nextId++}`
    const record: CorpusSource = {
      id: sourceId, kind: source.kind, label: source.label.slice(0, 80), origin: source.origin.slice(0, 300),
      format: preview.format, importedAt: this.now(), bytes: preview.bytes, docIds: [],
    }
    const promptIds: string[] = []
    const lorebookIds: string[] = []
    let docId: string | undefined

    if (preview.kind === 'corpus') {
      const id = `d${this.meta.nextId++}`
      const doc: CorpusDoc = {
        id, sourceId, title: preview.title.slice(0, 80), text: preview.text, at: this.now(),
        tags: [], speakers: preview.speakers.slice(0, 20), chars: preview.text.length,
      }
      this.docs.set(id, doc)
      appendFileSync(this.docsFile, `${JSON.stringify(doc)}\n`)
      record.docIds.push(id)
      docId = id
    } else if (preview.kind === 'prompt') {
      const entry = this.makePrompt(preview.title, 'prompt', preview.text)
      promptIds.push(entry.id)
    } else if (preview.kind === 'card' && preview.card) {
      const entry = this.makePrompt(preview.card.name || preview.title, 'card', preview.text, preview.card)
      promptIds.push(entry.id)
      if (preview.lorebook?.length) lorebookIds.push(...this.addLorebook(preview.lorebook, sourceId))
    } else if (preview.kind === 'lorebook' && preview.lorebook?.length) {
      lorebookIds.push(...this.addLorebook(preview.lorebook, sourceId))
    }

    if (record.docIds.length || promptIds.length || lorebookIds.length) {
      this.meta.sources.push(record)
      this.meta.sources = this.meta.sources.slice(-200)
    }
    this.meta.lastImportAt = this.now()
    this.rebuildChunks()
    this.prune()
    this.saveMeta()
    const parts = [
      docId ? `语料 1 篇（${preview.chars} 字）` : '',
      promptIds.length ? `提示词 ${promptIds.length} 条` : '',
      lorebookIds.length ? `世界书 ${lorebookIds.length} 条` : '',
    ].filter(Boolean)
    return {
      ok: true,
      kind: preview.kind,
      title: preview.title,
      ...(docId ? { docId } : {}),
      promptIds,
      lorebookIds,
      chars: preview.chars,
      warnings: preview.warnings,
      message: `已导入「${preview.title}」：${parts.join('、')}。`,
    }
  }

  private makePrompt(title: string, kind: PromptEntry['kind'], text: string, card?: CharacterCard): PromptEntry {
    const entry: PromptEntry = {
      id: `p${this.meta.nextId++}`,
      kind,
      title: title.slice(0, 60) || '未命名提示词',
      text: text.slice(0, 200_000),
      vars: extractVars(text),
      enabled: false,
      scope: 'all',
      ...(card ? { card } : {}),
      createdAt: this.now(),
      updatedAt: this.now(),
    }
    this.meta.prompts.push(entry)
    return entry
  }

  private addLorebook(entries: Array<Omit<LorebookEntry, 'id' | 'sourceId'>>, sourceId: string): string[] {
    const ids: string[] = []
    for (const entry of entries.slice(0, 500)) {
      const id = `l${this.meta.nextId++}`
      this.meta.lorebook.push({ ...entry, id, sourceId })
      ids.push(id)
    }
    return ids
  }

  private fail(message: string): CorpusImportResult {
    return { ok: false, kind: 'corpus', title: '', promptIds: [], lorebookIds: [], chars: 0, warnings: [], message }
  }

  // ── FFA 工坊 ────────────────────────────────────────────────────────────

  private ffaOptions(): FfaOptions {
    return {
      hubUrl: this.cfg.ffa.hubUrl,
      serviceId: this.secret?.(this.cfg.ffa.serviceIdSecret) ?? process.env[this.cfg.ffa.serviceIdSecret] ?? '',
      serviceSecret: this.secret?.(this.cfg.ffa.serviceSecretSecret) ?? process.env[this.cfg.ffa.serviceSecretSecret] ?? '',
      timeoutSec: this.cfg.ffa.timeoutSec,
    }
  }

  ffaConfigured(): boolean {
    const opts = this.ffaOptions()
    return Boolean(opts.serviceId && opts.serviceSecret)
  }

  async ffaEntries(offset = 0): Promise<FfaEntry[]> {
    return ffaList(this.ffaOptions(), offset)
  }

  async ffaUsage(): Promise<Record<string, unknown>> {
    return ffaUsage(this.ffaOptions())
  }

  async ffaImport(item: string, version: string, kind: 'auto' | 'corpus' | 'prompt' | 'card' | 'lorebook' = 'auto'): Promise<CorpusImportResult> {
    if (!item.trim() || !version.trim()) return this.fail('需要作品 ID 和版本号。')
    try {
      const file = await ffaDownload(this.ffaOptions(), { item: item.trim(), version: version.trim() })
      const name = file.name.includes('.') ? file.name : `${item}-${version}`
      const preview = analyzeImport({ bytes: file.bytes, name, kind })
      return this.apply(preview, { kind: 'url', label: preview.title, origin: `ffa://${item}@${version}` })
    } catch (error) {
      return this.fail(`FFA 导入失败：${String(error)}`)
    }
  }

  // ── 管理 ────────────────────────────────────────────────────────────────

  private prune(): void {
    const cutoff = this.now() - this.cfg.privacy.retentionDays * 86_400_000
    for (const doc of [...this.docs.values()]) if (doc.at < cutoff) this.docs.delete(doc.id)
    const keep = [...this.docs.values()].sort((a, b) => b.at - a.at).slice(0, this.cfg.import.maxDocs).map((doc) => doc.id)
    for (const doc of [...this.docs.values()]) if (!keep.includes(doc.id)) this.docs.delete(doc.id)
    this.meta.sources = this.meta.sources.filter((source) => source.docIds.some((id) => this.docs.has(id)) || source.docIds.length === 0)
    this.meta.lexicon = this.meta.lexicon.slice(0, this.cfg.mine.maxEntries)
    this.rewriteDocs()
  }

  listDocs(limit = 50): CorpusDoc[] {
    return [...this.docs.values()].sort((a, b) => b.at - a.at).slice(0, Math.max(1, limit))
  }

  getDoc(id: string): CorpusDoc | undefined {
    return this.docs.get(id)
  }

  deleteDoc(id: string): boolean {
    if (!this.docs.delete(id)) return false
    this.meta.sources = this.meta.sources.map((source) => ({ ...source, docIds: source.docIds.filter((docId) => docId !== id) }))
    this.rewriteDocs()
    this.rebuildChunks()
    this.saveMeta()
    return true
  }

  deleteSource(id: string): boolean {
    const source = this.meta.sources.find((item) => item.id === id)
    if (!source) return false
    for (const docId of source.docIds) this.docs.delete(docId)
    this.meta.lorebook = this.meta.lorebook.filter((entry) => entry.sourceId !== id)
    this.meta.sources = this.meta.sources.filter((item) => item.id !== id)
    this.rewriteDocs()
    this.rebuildChunks()
    this.saveMeta()
    return true
  }

  listPrompts(): PromptEntry[] {
    return [...this.meta.prompts].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  togglePrompt(id: string, enabled: boolean): boolean {
    const entry = this.meta.prompts.find((item) => item.id === id)
    if (!entry) return false
    entry.enabled = enabled
    entry.updatedAt = this.now()
    this.saveMeta()
    return true
  }

  updatePrompt(id: string, patch: { title?: string; text?: string; scope?: PromptEntry['scope'] }): boolean {
    const entry = this.meta.prompts.find((item) => item.id === id)
    if (!entry) return false
    if (typeof patch.title === 'string') entry.title = patch.title.slice(0, 60)
    if (typeof patch.text === 'string') { entry.text = patch.text.slice(0, 200_000); entry.vars = extractVars(entry.text) }
    if (patch.scope === 'all' || patch.scope === 'private' || patch.scope === 'group') entry.scope = patch.scope
    entry.updatedAt = this.now()
    this.saveMeta()
    return true
  }

  deletePrompt(id: string): boolean {
    const before = this.meta.prompts.length
    this.meta.prompts = this.meta.prompts.filter((item) => item.id !== id)
    if (this.meta.prompts.length === before) return false
    this.saveMeta()
    return true
  }

  listLorebook(): LorebookEntry[] {
    return [...this.meta.lorebook].sort((a, b) => a.order - b.order)
  }

  toggleLorebook(id: string, enabled: boolean): boolean {
    const entry = this.meta.lorebook.find((item) => item.id === id)
    if (!entry) return false
    entry.enabled = enabled
    this.saveMeta()
    return true
  }

  deleteLorebook(id: string): boolean {
    const before = this.meta.lorebook.length
    this.meta.lorebook = this.meta.lorebook.filter((item) => item.id !== id)
    if (this.meta.lorebook.length === before) return false
    this.saveMeta()
    return true
  }

  mineLexicon(): number {
    const mined = mineTerms([...this.docs.values()].map((doc) => doc.text), { minCount: this.cfg.mine.minCount, maxEntries: this.cfg.mine.maxEntries })
    const byTerm = new Map(this.meta.lexicon.map((entry) => [entry.term, entry]))
    for (const term of mined) {
      const existing = byTerm.get(term.term)
      if (existing) {
        existing.count = term.count
        existing.pmi = term.pmi
        existing.entropy = term.entropy
        existing.lastAt = this.now()
      } else {
        byTerm.set(term.term, {
          term: term.term, count: term.count, pmi: term.pmi, entropy: term.entropy,
          status: 'candidate', meaning: '', firstAt: this.now(), lastAt: this.now(),
        })
      }
    }
    this.meta.lexicon = [...byTerm.values()].sort((a, b) => b.count - a.count).slice(0, this.cfg.mine.maxEntries)
    this.saveMeta()
    return mined.length
  }

  setTerm(term: string, patch: { status?: LexCandidate['status']; meaning?: string }): boolean {
    const entry = this.meta.lexicon.find((item) => item.term === term)
    if (!entry) return false
    if (patch.status) entry.status = patch.status
    if (typeof patch.meaning === 'string') entry.meaning = patch.meaning.slice(0, 200)
    this.saveMeta()
    return true
  }

  listTerms(status?: LexCandidate['status']): LexCandidate[] {
    return this.meta.lexicon
      .filter((entry) => !status || entry.status === status)
      .slice(0, 200)
  }

  search(query: string, k = 5): CorpusSearchHit[] {
    const hits = bm25Search(query, this.chunks.map((chunk) => ({ id: chunk.id, text: chunk.text })), k)
    return hits.map((hit) => {
      const chunk = this.chunks.find((item) => item.id === hit.id)!
      const doc = this.docs.get(chunk.docId)
      return { id: hit.id, title: doc?.title ?? chunk.docId, text: chunk.text, score: hit.score }
    })
  }

  /** 用 voice 的纯函数从语料统计一行风格参考；不足门槛返回空串。 */
  styleLine(): string {
    if (!this.cfg.style.enabled || !this.docs.size) return ''
    const key = `${this.docs.size}:${this.chunks.length}:${this.cfg.style.minSamples}`
    if (this.styleCache?.key === key) return this.styleCache.line
    const state = freshLearnState()
    let cursor = 0
    const messages: LearnMessage[] = []
    for (const doc of this.docs.values()) {
      for (const line of doc.text.split(/\r?\n/)) {
        const text = line.trim()
        if (text.length < 4) continue
        messages.push({ cursor: cursor++, ts: doc.at, scene: 'default', speakerHash: 'corpus', text, source: 'corpus', inbound: true })
        if (messages.length >= 5000) break
      }
      if (messages.length >= 5000) break
    }
    ingestMessages(state, messages, {
      timezone: 'Asia/Shanghai', now: this.now(), sources: [], speakerCap: 1_000_000,
      bufferCap: 10, keepDays: 3650,
    })
    const line = renderLearnLine('default', state.scenes.default, {
      halfLifeDays: 3650, keepDays: 3650, minMessages: this.cfg.style.minSamples,
      timezone: 'Asia/Shanghai', now: this.now(),
    }) ?? ''
    const cleaned = line.replace(/近 \d+ 天/, '语料库')
    this.styleCache = { key, line: cleaned }
    return cleaned
  }

  // ── 提示词 ──────────────────────────────────────────────────────────────

  private recentText(limit = 3): string {
    const host = this.host
    if (!host) return ''
    try {
      const latest = host.store.latestCursor()
      if (typeof latest !== 'number' || latest <= 0) return ''
      if (this.queryCache?.cursor === latest) return this.queryCache.text
      const events = host.store.range({ fromCursor: Math.max(1, latest - 40), toCursor: latest })
      const texts: string[] = []
      for (let i = events.length - 1; i >= 0 && texts.length < limit; i -= 1) {
        const event = events[i]!
        if (event.origin !== 'external') continue
        const text = String(event.text ?? '').trim()
        if (text) texts.unshift(text)
      }
      const joined = texts.join('\n').slice(0, 2000)
      this.queryCache = { cursor: latest, text: joined }
      return joined
    } catch {
      return ''
    }
  }

  private fillTemplate(text: string): string {
    if (!this.cfg.prompt.fillVars) return text
    const now = new Date(this.now())
    const person = this.activeChannel?.() ?? ''
    const values: Record<string, string> = {
      char: this.botName?.() ?? 'Coo',
      bot: this.botName?.() ?? 'Coo',
      user: person || '你',
      name: person || '你',
      time: now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      date: now.toLocaleDateString('zh-CN'),
      weekday: now.toLocaleDateString('zh-CN', { weekday: 'long' }),
      scene: /(?:^|[.:])(?:group|channel)[.:]/.test(person) ? '群聊' : '私聊',
    }
    return text.replace(/\{\{\s*([\w.-]{1,40})\s*\}\}/g, (whole, name: string) => values[name] ?? whole)
  }

  private scopeNow(): 'group' | 'private' {
    return /(?:^|[.:])(?:group|channel)[.:]/.test(this.activeChannel?.() ?? '') ? 'group' : 'private'
  }

  promptBlock(): string {
    const budget = Math.max(100, this.cfg.prompt.budgetChars)
    const parts: string[] = []
    let used = 0
    const push = (line: string): boolean => {
      if (used + line.length > budget) return false
      parts.push(line)
      used += line.length + 1
      return true
    }
    const recent = this.recentText(3)
    const scene = this.scopeNow()

    if (recent) {
      for (const hit of this.search(recent, this.cfg.retrieval.topK)) {
        if (hit.score < this.cfg.retrieval.minScore) continue
        if (!push(`- 《${clip(hit.title, 24)}》${clip(hit.text.replace(/\s+/g, ' '), 180)}`)) break
      }
    }

    for (const entry of this.meta.prompts.filter((item) => item.enabled && (item.scope === 'all' || item.scope === scene))) {
      const text = this.fillTemplate(entry.text).trim()
      if (!text) continue
      if (!push(`【${entry.title}】${clip(text.replace(/\s+/g, ' '), 220)}`)) break
    }

    if (this.cfg.prompt.lorebookEnabled) {
      const probe = recent.toLowerCase()
      const matched = this.meta.lorebook
        .filter((entry) => entry.enabled && (entry.constant || (entry.keys.length > 0 && entry.keys.some((key) => key && probe.includes(key.toLowerCase())))))
        .sort((a, b) => a.order - b.order)
        .slice(0, 6)
      for (const entry of matched) {
        if (!push(`- ${entry.comment || entry.keys[0] || '世界书'}：${clip(entry.content.replace(/\s+/g, ' '), 180)}`)) break
      }
    }

    const approved = this.meta.lexicon.filter((entry) => entry.status === 'approved').slice(0, 5)
    if (approved.length) push(`术语：${approved.map((entry) => `${entry.term}${entry.meaning ? `=${entry.meaning}` : ''}`).join('；')}`)
    return parts.join('\n')
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  envPromptVars(): Record<string, string> {
    const block = this.promptBlock()
    const style = this.styleLine()
    return {
      ...(block ? { 'corpus.block': block } : {}),
      ...(style ? { 'corpus.style': style } : {}),
    }
  }

  tools(): ToolDef[] {
    return [{
      ...CORPUS_TOOL_DECL,
      handler: async (args) => {
        const action = String(args.action ?? 'status')
        const k = Number.isSafeInteger(args.k) ? Number(args.k) : 5
        if (action === 'import_text') return this.importPaste(String(args.text ?? ''), String(args.title ?? '粘贴文本')).message
        if (action === 'import_url') return (await this.importUrl(String(args.url ?? ''))).message
        if (action === 'ffa_list') {
          if (!this.ffaConfigured()) return 'FFA 服务凭据未配置：把服务 ID / 密钥放进部署 secret。'
          try {
            const entries = await this.ffaEntries()
            return entries.length ? entries.slice(0, k).map((entry) => `- ${entry.item}@${entry.version} ${entry.title}（${entry.format || '?'} · ${entry.bytes} B）`).join('\n') : 'FFA 工坊里没有可下载的公开版本。'
          } catch (error) { return `FFA 列表失败：${String(error)}` }
        }
        if (action === 'ffa_import') return (await this.ffaImport(String(args.item ?? ''), String(args.version ?? ''))).message
        if (action === 'list') return this.listDocs(k).map((doc) => `- ${doc.id} ${doc.title}（${doc.chars} 字）`).join('\n') || '还没有导入语料。'
        if (action === 'search') {
          const hits = this.search(String(args.query ?? ''), k)
          return hits.length ? hits.map((hit) => `- 《${hit.title}》${clip(hit.text, 100)}（${hit.score.toFixed(2)}）`).join('\n') : '没有搜到。'
        }
        if (action === 'mine') return `已挖掘 ${this.mineLexicon()} 个梗词候选，可在养成台确认。`
        if (action === 'forget') return this.deleteDoc(String(args.id ?? '')) ? '已删除该文档。' : '没有找到该文档。'
        return `语料 ${this.docs.size} 篇 / ${this.chunks.length} 块 · 提示词 ${this.meta.prompts.length} 条 · 世界书 ${this.meta.lorebook.length} 条 · 梗词 ${this.meta.lexicon.length} 条`
      },
    }]
  }

  webUi(_language?: Language): WorldWebUiDecl {
    return {
      lamps: [{
        label: '语料',
        state: this.docs.size ? 'online' : 'offline',
        hint: `${this.docs.size} 篇 · ${this.chunks.length} 块 · 提示词 ${this.meta.prompts.length}`,
      }],
      promptDocs: [{
        key: 'worlds.humanlike.corpus',
        title: '人味 · 语料与提示词',
        description: '从导入的语料里检索相关片段，并按开关注入提示词与世界书；只给摘要，不给全文。',
        path: '',
        role: 'envPrompt',
        vars: [
          { name: 'corpus.block', description: '检索片段 + 启用的提示词 + 命中的世界书 + 已确认术语。', multiline: true },
          { name: 'corpus.style', description: '从语料统计出的一行口风参考；样本不足时为空。' },
        ],
      }],
    }
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host
  }

  async stop(): Promise<void> {
    this.saveMeta()
    this.host = null
  }

  reload(): void { this.load() }
  flushPending(): void { this.saveMeta() }

  // ── 面板 ────────────────────────────────────────────────────────────────

  studioSnapshot(): CorpusStudioSnapshot {
    const styleLine = this.styleLine()
    return {
      sources: this.meta.sources.length,
      docs: this.docs.size,
      chars: [...this.docs.values()].reduce((sum, doc) => sum + doc.chars, 0),
      prompts: this.meta.prompts.length,
      lorebook: this.meta.lorebook.length,
      terms: this.meta.lexicon.length,
      approvedTerms: this.meta.lexicon.filter((entry) => entry.status === 'approved').length,
      styleLine,
      recentDocs: this.listDocs(10).map((doc) => ({ id: doc.id, title: doc.title, chars: doc.chars, at: doc.at, tags: doc.tags })),
      promptList: this.listPrompts().slice(0, 20).map((entry) => ({ id: entry.id, title: entry.title, kind: entry.kind, enabled: entry.enabled, scope: entry.scope, vars: entry.vars })),
      topTerms: this.meta.lexicon.slice(0, 20).map((entry) => ({ term: entry.term, count: entry.count, status: entry.status, meaning: entry.meaning })),
    }
  }

  exportData(kind: 'all' | 'docs' | 'prompts' | 'lexicon' = 'all'): Record<string, unknown> {
    return {
      exportedAt: new Date(this.now()).toISOString(),
      ...(kind === 'all' || kind === 'docs' ? { docs: [...this.docs.values()] } : {}),
      ...(kind === 'all' || kind === 'prompts' ? { prompts: this.meta.prompts, lorebook: this.meta.lorebook } : {}),
      ...(kind === 'all' || kind === 'lexicon' ? { lexicon: this.meta.lexicon } : {}),
    }
  }
}
