/**
 * 嵌入层：hash（零依赖默认）→ API → ONNX 的可插拔实现与降级链。
 *
 * 约束：任何嵌入失败都不能抛出到聊天主流程。Service 永远保留 hash 兜底，
 * 其余后端失败只记 lastError，并在快照里显示降级原因。
 */
import { classifyRetry } from '../../safety/retry-policy.ts'

export interface EmbeddingInfo {
  id: string
  backend: 'hash' | 'api' | 'onnx'
  dim: number
  label: string
}

export interface ImageInput {
  bytes: Uint8Array
  mime: string
  hint?: string
}

export interface EmbeddingBackend {
  info(): EmbeddingInfo
  ready(): Promise<boolean>
  embedText(texts: readonly string[]): Promise<Float32Array[]>
  embedImage?(images: readonly ImageInput[]): Promise<Float32Array[]>
  close?(): Promise<void>
}

export function l2normalize(vec: Float32Array): Float32Array {
  let sum = 0
  for (let i = 0; i < vec.length; i += 1) sum += vec[i]! * vec[i]!
  const norm = Math.sqrt(sum)
  if (!(norm > 0)) return vec
  for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! / norm
  return vec
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < n; i += 1) sum += a[i]! * b[i]!
  return sum
}

/** 加权平均并归一化；空输入返回 null。 */
export function centroid(vectors: ReadonlyArray<{ vec: Float32Array; weight: number }>, dim: number): Float32Array | null {
  const out = new Float32Array(dim)
  let total = 0
  for (const { vec, weight } of vectors) {
    if (!(weight > 0) || vec.length !== dim) continue
    total += weight
    for (let i = 0; i < dim; i += 1) out[i]! += vec[i]! * weight
  }
  if (!(total > 0)) return null
  for (let i = 0; i < dim; i += 1) out[i]! /= total
  return l2normalize(out)
}

// ---------------------------------------------------------------------------
// hash 后端：特征哈希，确定性、零依赖、可离线。
// ---------------------------------------------------------------------------

const WORD_SEGMENTER: Intl.Segmenter | null = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null

function fnv1a(text: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** 文本 → 带权特征：CJK 1~3 字 n-gram，拉丁词 + 3~5 字 n-gram。 */
function hashFeatures(text: string): Array<[string, number]> {
  const out: Array<[string, number]> = []
  const clean = text.toLowerCase().replace(/\s+/g, ' ').trim()
  if (!clean) return out
  const words: string[] = []
  if (WORD_SEGMENTER) {
    for (const part of WORD_SEGMENTER.segment(clean)) {
      const word = part.segment.trim()
      if (word) words.push(word)
    }
  } else {
    words.push(...clean.split(/[\s，。！？、,.!?;；:：()（）\[\]【】]+/).filter(Boolean))
  }
  for (const word of words) {
    if (/[\u3400-\u9fff]/.test(word)) {
      const max = Math.min(3, word.length)
      for (let n = 1; n <= max; n += 1) {
        for (let i = 0; i + n <= word.length; i += 1) {
          out.push([`c${n}:${word.slice(i, i + n)}`, n === 1 ? 1 : n === 2 ? 1.4 : 1.8])
        }
      }
    } else if (/[a-z0-9]/.test(word)) {
      out.push([`w:${word}`, 1.5])
      for (let n = 3; n <= Math.min(5, word.length); n += 1) {
        for (let i = 0; i + n <= word.length; i += 1) out.push([`g${n}:${word.slice(i, i + n)}`, 0.8])
      }
    } else if (word.length > 1) {
      out.push([`p:${word}`, 0.6])
    }
  }
  return out
}

export class HashEmbedding implements EmbeddingBackend {
  readonly dim: number
  constructor(dim = 384) {
    this.dim = Math.max(64, Math.min(1536, Math.round(dim)))
  }

  info(): EmbeddingInfo {
    return { id: `hash-v1-${this.dim}`, backend: 'hash', dim: this.dim, label: `内置哈希（${this.dim} 维）` }
  }

  async ready(): Promise<boolean> {
    return true
  }

  async embedText(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedOne(text))
  }

  embedOne(text: string): Float32Array {
    const counts = new Map<string, number>()
    for (const [feature, weight] of hashFeatures(text)) {
      counts.set(feature, (counts.get(feature) ?? 0) + weight)
    }
    const out = new Float32Array(this.dim)
    for (const [feature, count] of counts) {
      const h = fnv1a(feature)
      const sign = (fnv1a(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1
      out[h % this.dim]! += sign * (1 + Math.log(1 + count))
    }
    return l2normalize(out)
  }
}

// ---------------------------------------------------------------------------
// API 后端：OpenAI 兼容 /embeddings。
// ---------------------------------------------------------------------------

export interface ApiEmbeddingOptions {
  baseUrl: string
  model: string
  apiKey?: string
  timeoutMs?: number
  batchSize?: number
  dimHint?: number
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export class ApiEmbedding implements EmbeddingBackend {
  private dim = 0
  private readonly opts: Required<Omit<ApiEmbeddingOptions, 'apiKey' | 'dimHint'>> & { apiKey?: string }

  constructor(opts: ApiEmbeddingOptions) {
    this.opts = {
      baseUrl: opts.baseUrl.replace(/\/+$/, ''),
      model: opts.model,
      apiKey: opts.apiKey,
      timeoutMs: opts.timeoutMs ?? 20_000,
      batchSize: Math.max(1, Math.min(128, opts.batchSize ?? 16)),
    }
    this.dim = Math.max(0, opts.dimHint ?? 0)
  }

  info(): EmbeddingInfo {
    return { id: `api:${this.opts.model || 'unknown'}`, backend: 'api', dim: this.dim, label: `API（${this.opts.model || '未命名'}）` }
  }

  async ready(): Promise<boolean> {
    return Boolean(this.opts.baseUrl && this.opts.model)
  }

  async embedText(texts: readonly string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = []
    for (let i = 0; i < texts.length; i += this.opts.batchSize) {
      out.push(...await this.embedBatch(texts.slice(i, i + this.opts.batchSize)))
    }
    return out
  }

  private async embedBatch(texts: readonly string[]): Promise<Float32Array[]> {
    if (!texts.length) return []
    let lastError: unknown = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`
        const res = await fetchWithTimeout(`${this.opts.baseUrl}/embeddings`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: this.opts.model, input: texts, encoding_format: 'float' }),
        }, this.opts.timeoutMs)
        if (!res.ok) throw Object.assign(new Error(`embeddings HTTP ${res.status}`), { code: res.status === 401 ? 'AUTH' : res.status === 429 ? 'QUOTA' : undefined })
        const body = await res.json() as { data?: Array<{ embedding?: number[] }> }
        const rows = (body.data ?? []).map((row) => l2normalize(Float32Array.from(row.embedding ?? [])))
        if (rows.length !== texts.length || rows.some((row) => row.length === 0)) throw new Error('embeddings 返回条数或维度不符')
        this.dim = rows[0]!.length
        return rows
      } catch (error) {
        lastError = error
        if (classifyRetry(error) === 'stop') break
        await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'embeddings 失败'))
  }
}

// ---------------------------------------------------------------------------
// ONNX 后端（可选）：动态导入运行时，不打包进扩展。
// ---------------------------------------------------------------------------

const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>

interface OnnxTensorLike { data: Float32Array | BigInt64Array | Int32Array; dims: readonly number[] }
interface OnnxSessionLike {
  inputNames: readonly string[]
  outputNames: readonly string[]
  run(feeds: Record<string, unknown>): Promise<Record<string, OnnxTensorLike>>
}
interface OnnxRuntimeLike {
  InferenceSession: { create(path: string): Promise<OnnxSessionLike> }
  Tensor: new (type: string, data: ArrayLike<number> | BigInt64Array, dims: readonly number[]) => unknown
}

export interface OnnxEmbeddingOptions {
  modelDir: string
  maxTokens?: number
}

/** 极简 WordPiece：够跑 BERT 系中文嵌入模型；只支持 vocab.txt。 */
class WordPiece {
  private readonly vocab: Map<string, number>
  private readonly maxLen: number
  constructor(vocabText: string, maxLen: number) {
    this.vocab = new Map()
    vocabText.split(/\r?\n/).forEach((token, index) => {
      if (token && !this.vocab.has(token)) this.vocab.set(token, index)
    })
    this.maxLen = maxLen
  }

  private basicTokenize(text: string): string[] {
    const out: string[] = []
    for (const ch of text.toLowerCase().normalize('NFKC')) {
      if (/\s/.test(ch)) continue
      if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) out.push(ch)
      else if (/[a-z0-9]/.test(ch)) out.push(ch)
      else out.push(ch)
    }
    // 连续字母数字合成一个词。
    const merged: string[] = []
    for (const token of out) {
      const prev = merged[merged.length - 1]
      if (prev && /[a-z0-9]/.test(token) && /[a-z0-9]$/.test(prev)) merged[merged.length - 1] = prev + token
      else merged.push(token)
    }
    return merged
  }

  private wordPiece(word: string): string[] {
    if (word.length > 100) return ['[UNK]']
    let start = 0
    const pieces: string[] = []
    while (start < word.length) {
      let end = word.length
      let found = ''
      while (start < end) {
        const piece = (start > 0 ? '##' : '') + word.slice(start, end)
        if (this.vocab.has(piece)) { found = piece; break }
        end -= 1
      }
      if (!found) return ['[UNK]']
      pieces.push(found)
      start = end
    }
    return pieces
  }

  encode(text: string): { ids: number[]; mask: number[] } {
    const tokens = ['[CLS]']
    for (const word of this.basicTokenize(text)) tokens.push(...this.wordPiece(word))
    tokens.push('[SEP]')
    const trimmed = tokens.slice(0, this.maxLen)
    const ids = trimmed.map((token) => this.vocab.get(token) ?? this.vocab.get('[UNK]') ?? 0)
    return { ids, mask: ids.map(() => 1) }
  }
}

export class OnnxEmbedding implements EmbeddingBackend {
  private readonly opts: Required<OnnxEmbeddingOptions>
  private session: OnnxSessionLike | null = null
  private runtime: OnnxRuntimeLike | null = null
  private tokenizer: WordPiece | null = null
  private dim = 0
  private initError = ''

  constructor(opts: OnnxEmbeddingOptions) {
    this.opts = { modelDir: opts.modelDir, maxTokens: Math.max(16, Math.min(8192, opts.maxTokens ?? 512)) }
  }

  info(): EmbeddingInfo {
    return { id: `onnx:${this.opts.modelDir || 'none'}`, backend: 'onnx', dim: this.dim, label: `本地 ONNX（${this.opts.modelDir || '未配置'}）` }
  }

  async ready(): Promise<boolean> {
    if (this.session) return true
    if (!this.opts.modelDir) return false
    try {
      const { readFile } = await import('node:fs/promises')
      const { join } = await import('node:path')
      const runtime = await dynamicImport('onnxruntime-node') as OnnxRuntimeLike
      const files = await (await import('node:fs')).promises.readdir(this.opts.modelDir)
      const modelFile = files.find((f) => f.endsWith('.onnx'))
      const vocabFile = files.find((f) => /^(vocab\.txt|vocab\.json)$/.test(f))
      if (!modelFile || !vocabFile) throw new Error('ONNX 目录需要 .onnx 模型与 vocab.txt')
      this.tokenizer = new WordPiece(await readFile(join(this.opts.modelDir, vocabFile), 'utf8'), this.opts.maxTokens)
      this.session = await runtime.InferenceSession.create(join(this.opts.modelDir, modelFile))
      this.runtime = runtime
      return true
    } catch (error) {
      this.initError = String(error)
      return false
    }
  }

  error(): string {
    return this.initError
  }

  async embedText(texts: readonly string[]): Promise<Float32Array[]> {
    if (!this.session || !this.tokenizer || !this.runtime) throw new Error(this.initError || 'ONNX 未就绪')
    const out: Float32Array[] = []
    for (const text of texts) {
      const { ids, mask } = this.tokenizer.encode(text)
      const feeds: Record<string, unknown> = {}
      for (const name of this.session.inputNames) {
        if (/input_ids/i.test(name)) feeds[name] = new this.runtime.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length])
        else if (/attention_mask/i.test(name)) feeds[name] = new this.runtime.Tensor('int64', BigInt64Array.from(mask.map(BigInt)), [1, ids.length])
        else if (/token_type_ids/i.test(name)) feeds[name] = new this.runtime.Tensor('int64', new BigInt64Array(ids.length), [1, ids.length])
      }
      const result = await this.session.run(feeds)
      const hidden = result[this.session.outputNames[0]!]!
      const [batch = 1, seq = ids.length, hiddenDim = 1] = hidden.dims as number[]
      const pooled = new Float32Array(hiddenDim)
      let count = 0
      for (let t = 0; t < seq; t += 1) {
        if (!mask[t]) continue
        count += 1
        for (let d = 0; d < hiddenDim; d += 1) pooled[d]! += Number(hidden.data[(batch - 1) * seq * hiddenDim + t * hiddenDim + d]!)
      }
      for (let d = 0; d < hiddenDim; d += 1) pooled[d]! /= Math.max(1, count)
      this.dim = hiddenDim
      out.push(l2normalize(pooled))
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// Service：批量、缓存、降级。
// ---------------------------------------------------------------------------

export interface EmbeddingServiceOptions {
  primary?: EmbeddingBackend[]
  fallback?: EmbeddingBackend
  cacheLimit?: number
}

export class EmbeddingService {
  private readonly primary: EmbeddingBackend[]
  private readonly fallback: EmbeddingBackend
  private readonly cache = new Map<string, Float32Array>()
  private readonly cacheLimit: number
  private active: EmbeddingBackend
  private lastError = ''
  private usedFallback = false

  constructor(opts: EmbeddingServiceOptions) {
    this.primary = opts.primary ?? []
    this.fallback = opts.fallback ?? new HashEmbedding()
    this.cacheLimit = Math.max(64, opts.cacheLimit ?? 2000)
    this.active = this.fallback
  }

  async init(): Promise<void> {
    for (const backend of this.primary) {
      try {
        if (await backend.ready()) { this.active = backend; return }
      } catch { /* 下一个 */ }
    }
    this.active = this.fallback
    this.usedFallback = true
  }

  info(): EmbeddingInfo {
    return this.active.info()
  }

  status(): { info: EmbeddingInfo; fallback: boolean; lastError: string } {
    return { info: this.active.info(), fallback: this.usedFallback, lastError: this.lastError }
  }

  async embedTexts(texts: readonly string[]): Promise<Float32Array[]> {
    if (!texts.length) return []
    const out: Array<Float32Array | null> = texts.map((text) => this.cacheGet(text) ?? null)
    const missing = texts.map((text, i) => ({ text, i })).filter(({ i }) => !out[i])
    if (missing.length) {
      const unique = [...new Set(missing.map((m) => m.text))]
      let embedded: Float32Array[] | null = null
      try {
        embedded = await this.active.embedText(unique)
      } catch (error) {
        this.lastError = String(error)
        if (this.active !== this.fallback) {
          this.active = this.fallback
          this.usedFallback = true
          embedded = await this.fallback.embedText(unique)
        } else {
          embedded = unique.map(() => new Float32Array(this.fallback.info().dim))
        }
      }
      const byText = new Map(unique.map((text, i) => [text, embedded![i]!]))
      for (const { text, i } of missing) {
        const vec = byText.get(text)
        if (vec) { out[i] = vec; this.cacheSet(text, vec) }
      }
    }
    return out.map((vec) => vec ?? new Float32Array(this.active.info().dim))
  }

  async embedOne(text: string): Promise<Float32Array> {
    return (await this.embedTexts([text]))[0]!
  }

  async embedImages(images: readonly ImageInput[]): Promise<Array<Float32Array | null>> {
    if (!images.length) return []
    if (!this.active.embedImage) return images.map(() => null)
    try {
      const rows = await this.active.embedImage(images)
      return rows.map((row) => row ?? null)
    } catch (error) {
      this.lastError = String(error)
      return images.map(() => null)
    }
  }

  private cacheGet(text: string): Float32Array | undefined {
    const key = `${this.active.info().id}:${text}`
    const hit = this.cache.get(key)
    if (hit) { this.cache.delete(key); this.cache.set(key, hit) }
    return hit
  }

  private cacheSet(text: string, vec: Float32Array): void {
    const key = `${this.active.info().id}:${text}`
    this.cache.set(key, vec)
    while (this.cache.size > this.cacheLimit) {
      const first = this.cache.keys().next().value
      if (first === undefined) break
      this.cache.delete(first)
    }
  }

  async close(): Promise<void> {
    for (const backend of [...this.primary, this.fallback]) {
      try { await backend.close?.() } catch { /* 忽略 */ }
    }
  }
}

