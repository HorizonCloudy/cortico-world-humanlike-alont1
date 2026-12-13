/**
 * 记忆存储 + 扁平向量索引。
 *
 * 元数据：memory/records.jsonl（追加，按 id 后写覆盖前写，tombstone 删除）
 * 向量：  memory/vectors.bin（连续 Float32，记录里存槽位）
 * 清单：  memory/manifest.json（模型、维度、计数，原子写）
 *
 * 规模按 2 万条 × 384 维设计：暴力余弦在 JS 里是毫秒级，先不引入 HNSW。
 * VectorIndex 的接口留着，将来可换 hnsw / Orama / sqlite-vec。
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import { cosine } from './embedding.ts'
import type { MemoryManifest, MemoryRecord, MemorySearchHit } from './types.ts'

export interface VectorFilter {
  personId?: string
  groupId?: string
  kinds?: ReadonlyArray<MemoryRecord['kind']>
  ns?: string
  minAt?: number
  maxAt?: number
  includeTombstone?: boolean
}

export interface StoreStats {
  records: number
  pinned: number
  bytes: number
  dim: number
  modelId: string
}

const MANIFEST = 'manifest.json'
const RECORDS = 'records.jsonl'
const VECTORS = 'vectors.bin'

export class MemoryStore {
  private readonly dir: string
  private manifest: MemoryManifest
  private readonly records = new Map<string, MemoryRecord>()
  private readonly vectors = new Map<string, Float32Array>()
  private totalFloats = 0
  private vectorsBytes = 0

  constructor(dir: string, modelId = 'hash-v1-384', dim = 384) {
    this.dir = dir
    this.manifest = { version: 1, modelId, dim, count: 0, nextSlot: 0, createdAt: Date.now(), updatedAt: Date.now() }
  }

  private path(name: string): string { return join(this.dir, name) }

  load(): void {
    mkdirSync(this.dir, { recursive: true })
    const manifest = readJsonSafe<Partial<MemoryManifest>>(this.path(MANIFEST), () => ({}), 'memory/manifest.json')
    if (typeof manifest.modelId === 'string' && manifest.modelId) this.manifest.modelId = manifest.modelId
    if (Number.isFinite(manifest.dim) && Number(manifest.dim) > 0) this.manifest.dim = Number(manifest.dim)
    this.manifest.createdAt = Number.isFinite(manifest.createdAt) ? Number(manifest.createdAt) : Date.now()
    const raw = existsSync(this.path(VECTORS)) ? readFileSync(this.path(VECTORS)) : Buffer.alloc(0)
    this.vectorsBytes = raw.byteLength
    this.totalFloats = Math.floor(raw.byteLength / 4)
    const floats = new Float32Array(raw.buffer, raw.byteOffset, this.totalFloats)
    if (existsSync(this.path(RECORDS))) {
      for (const line of readFileSync(this.path(RECORDS), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        let parsed: unknown
        try { parsed = JSON.parse(line) } catch { continue }
        if (!parsed || typeof parsed !== 'object') continue
        const value = parsed as Partial<MemoryRecord>
        if (typeof value.id !== 'string') continue
        if (value.tombstone) {
          this.records.delete(value.id)
          this.vectors.delete(value.id)
          continue
        }
        if (typeof value.text !== 'string' || !Number.isFinite(value.offset)) continue
        const record = value as MemoryRecord
        const dim = Number.isFinite(record.dim) ? record.dim : this.manifest.dim
        const offset = Number(record.offset)
        if (offset + dim <= this.totalFloats) {
          const vec = new Float32Array(floats.subarray(offset, offset + dim))
          this.vectors.set(record.id, vec)
        }
        record.links = Array.isArray(record.links) ? record.links.filter((x): x is string => typeof x === 'string') : []
        this.records.set(record.id, record)
      }
    }
    this.manifest.count = this.records.size
    this.manifest.nextSlot = this.totalFloats
  }

  stats(): StoreStats {
    const first = this.vectors.values().next().value as Float32Array | undefined
    return {
      records: this.records.size,
      pinned: [...this.records.values()].filter((r) => r.pinned).length,
      bytes: this.vectorsBytes,
      dim: first?.length ?? this.manifest.dim,
      modelId: this.manifest.modelId,
    }
  }

  modelId(): string { return this.manifest.modelId }
  dim(): number { return this.manifest.dim }

  setModel(modelId: string, dim: number): void {
    this.manifest.modelId = modelId
    this.manifest.dim = dim
  }

  get(id: string): MemoryRecord | undefined { return this.records.get(id) }
  vectorOf(id: string): Float32Array | undefined { return this.vectors.get(id) }
  all(): MemoryRecord[] { return [...this.records.values()] }

  recent(n = 20): MemoryRecord[] {
    return [...this.records.values()].sort((a, b) => b.at - a.at).slice(0, n)
  }

  /** 批量追加：一次打开文件、一次 fsync，避免每条消息都刷盘。 */
  appendMany(items: ReadonlyArray<{ record: MemoryRecord; vector: Float32Array }>): void {
    if (!items.length) return
    mkdirSync(this.dir, { recursive: true })
    const vecFd = openSync(this.path(VECTORS), 'a')
    try {
      for (const { record, vector } of items) {
        record.offset = this.totalFloats
        record.dim = vector.length
        record.modelId = this.manifest.modelId
        writeSync(vecFd, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength))
        this.totalFloats += vector.length
        this.vectorsBytes += vector.byteLength
        this.records.set(record.id, record)
        this.vectors.set(record.id, vector)
      }
      fsyncSync(vecFd)
    } finally {
      closeSync(vecFd)
    }
    const recFd = openSync(this.path(RECORDS), 'a')
    try {
      writeSync(recFd, items.map(({ record }) => JSON.stringify(record)).join('\n') + '\n')
      fsyncSync(recFd)
    } finally {
      closeSync(recFd)
    }
    this.manifest.count = this.records.size
    this.manifest.nextSlot = this.totalFloats
    this.manifest.updatedAt = Date.now()
    this.saveManifest()
  }

  append(record: MemoryRecord, vector: Float32Array): void {
    this.appendMany([{ record, vector }])
  }

  /** 只改元数据（固定、链接、重要度）：沿用原向量槽位，不重复写二进制。 */
  update(record: MemoryRecord): boolean {
    const vector = this.vectors.get(record.id)
    if (!vector) return false
    record.offset = this.records.get(record.id)?.offset ?? record.offset
    record.dim = vector.length
    record.modelId = this.manifest.modelId
    this.records.set(record.id, record)
    const fd = openSync(this.path(RECORDS), 'a')
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return true
  }

  remove(id: string): boolean {
    if (!this.records.has(id)) return false
    this.records.delete(id)
    this.vectors.delete(id)
    const fd = openSync(this.path(RECORDS), 'a')
    try {
      writeSync(fd, `${JSON.stringify({ id, tombstone: true })}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    this.manifest.count = this.records.size
    this.saveManifest()
    return true
  }

  /** 把内存里的修改写回：整表压缩重写。 */
  compact(): void {
    const live = [...this.records.values()]
    const chunks: Buffer[] = []
    let floatOffset = 0
    const lines: string[] = []
    for (const record of live) {
      const vec = this.vectors.get(record.id)
      if (!vec) continue
      record.offset = floatOffset
      record.dim = vec.length
      floatOffset += vec.length
      chunks.push(Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength))
      lines.push(JSON.stringify(record))
    }
    const fd = openSync(this.path(VECTORS), 'w')
    try { if (chunks.length) writeSync(fd, Buffer.concat(chunks)); fsyncSync(fd) } finally { closeSync(fd) }
    const recFd = openSync(this.path(RECORDS), 'w')
    try { if (lines.length) writeSync(recFd, `${lines.join('\n')}\n`); fsyncSync(recFd) } finally { closeSync(recFd) }
    this.totalFloats = floatOffset
    this.vectorsBytes = floatOffset * 4
    this.manifest.count = live.length
    this.manifest.nextSlot = floatOffset
    this.manifest.updatedAt = Date.now()
    this.saveManifest()
  }

  /** 模型换代或手工重建：丢掉旧二进制，按新向量整表重写。 */
  replaceAll(items: ReadonlyArray<{ record: MemoryRecord; vector: Float32Array }>): void {
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(this.path(VECTORS), Buffer.alloc(0))
    writeFileSync(this.path(RECORDS), '')
    this.records.clear()
    this.vectors.clear()
    this.totalFloats = 0
    this.vectorsBytes = 0
    this.appendMany(items)
    this.compact()
  }

  saveManifest(): void {
    writeJsonAtomic(this.path(MANIFEST), this.manifest)
  }

  clear(): void {
    this.records.clear()
    this.vectors.clear()
    this.totalFloats = 0
    this.vectorsBytes = 0
    this.compact()
  }

  /**
   * 余弦 top-k：向量写入前已归一化，点积即余弦。
   * 用一个长度为 k 的最小堆，避免为全部记录分配对象。
   */
  search(query: Float32Array, k: number, filter: VectorFilter = {}): MemorySearchHit[] {
    const limit = Math.max(1, Math.min(200, Math.round(k)))
    const heap: Array<{ id: string; score: number }> = []
    const siftDown = (): void => {
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let smallest = i
        if (l < heap.length && heap[l]!.score < heap[smallest]!.score) smallest = l
        if (r < heap.length && heap[r]!.score < heap[smallest]!.score) smallest = r
        if (smallest === i) return
        ;[heap[i], heap[smallest]] = [heap[smallest]!, heap[i]!]
        i = smallest
      }
    }
    for (const record of this.records.values()) {
      if (!matches(record, filter)) continue
      const vec = this.vectors.get(record.id)
      if (!vec || vec.length !== query.length) continue
      const score = cosine(query, vec)
      if (heap.length < limit) {
        heap.push({ id: record.id, score })
        let i = heap.length - 1
        while (i > 0) {
          const parent = (i - 1) >> 1
          if (heap[parent]!.score <= heap[i]!.score) break
          ;[heap[parent], heap[i]] = [heap[i]!, heap[parent]!]
          i = parent
        }
      } else if (score > heap[0]!.score) {
        heap[0] = { id: record.id, score }
        siftDown()
      }
    }
    return heap
      .sort((a, b) => b.score - a.score)
      .map(({ id, score }) => {
        const record = this.records.get(id)!
        return {
          record,
          score,
          cosine: score,
          lexical: 0,
          recency: 0,
        }
      })
  }
}

export function matches(record: MemoryRecord, filter: VectorFilter): boolean {
  if (record.tombstone && !filter.includeTombstone) return false
  if (filter.ns && record.ns !== filter.ns) return false
  if (filter.personId && record.personId !== filter.personId) return false
  if (filter.groupId && record.groupId !== filter.groupId) return false
  if (filter.kinds && !filter.kinds.includes(record.kind)) return false
  if (filter.minAt !== undefined && record.at < filter.minAt) return false
  if (filter.maxAt !== undefined && record.at > filter.maxAt) return false
  return true
}
