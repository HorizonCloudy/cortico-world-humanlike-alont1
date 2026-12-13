/**
 * 检索与排序：向量余弦 + 关键词 + 近因 + 重要度 + 关系相似度，再做 MMR 去冗余。
 * 纯本地、单次查询毫秒级；不调模型。
 */
import { bm25, decayScore } from './pipeline.ts'
import { cosine } from './embedding.ts'
import { clipText } from './redact.ts'
import { matches, type MemoryStore, type VectorFilter } from './vector-store.ts'
import type { MemorySearchHit } from './types.ts'

export interface RetrieveOptions {
  query: string
  queryVector: Float32Array
  k: number
  minScore: number
  halfLifeDays: number
  mmrLambda: number
  now: number
  filter?: VectorFilter
  /** 当前对象的关系质心；没有就不加关系分。 */
  personVector?: Float32Array
  /** 交情档位权重 0~1，避免刚认识的人拿到过高关系分。 */
  relationWeight?: number
}

export const WEIGHTS = { cosine: 0.5, recency: 0.15, importance: 0.15, relation: 0.1, lexical: 0.1 } as const

export function retrieve(store: MemoryStore, opts: RetrieveOptions): MemorySearchHit[] {
  const poolSize = Math.max(50, Math.min(400, opts.k * 20))
  const vectorHits = store.search(opts.queryVector, poolSize, opts.filter)
  const pool = new Map(vectorHits.map((hit) => [hit.record.id, hit]))

  // 关键词召回补一批向量漏掉的：只在过滤范围内的记录上做，避免全库扫描失控。
  const lexicalDocs = store.all()
    .filter((record) => matches(record, opts.filter ?? {}))
    .slice(-2000)
    .map((record) => ({ id: record.id, text: record.text }))
  const lexical = bm25(opts.query, lexicalDocs)
  for (const [id, score] of lexical) {
    if (score < 0.15 || pool.has(id)) continue
    const record = store.get(id)
    if (!record) continue
    pool.set(id, { record, score: 0, cosine: 0, lexical: score, recency: 0 })
  }

  const scored: MemorySearchHit[] = []
  for (const hit of pool.values()) {
    const record = hit.record
    if (!matches(record, { ...opts.filter, includeTombstone: false })) continue
    const vec = store.vectorOf(record.id)
    const cosineValue = vec && vec.length === opts.queryVector.length ? Math.max(0, cosine(opts.queryVector, vec)) : 0
    const ageDays = Math.max(0, opts.now - record.at) / 86_400_000
    const recency = Math.pow(0.5, ageDays / Math.max(1, opts.halfLifeDays))
    const relation = opts.personVector && opts.personVector.length === opts.queryVector.length
      ? Math.max(0, cosine(opts.queryVector, opts.personVector)) * (opts.relationWeight ?? 1)
      : 0
    const lex = lexical.get(record.id) ?? 0
    const score = WEIGHTS.cosine * cosineValue
      + WEIGHTS.recency * recency
      + WEIGHTS.importance * record.importance
      + WEIGHTS.relation * relation
      + WEIGHTS.lexical * lex
    if (score < opts.minScore) continue
    scored.push({ record, score, cosine: cosineValue, lexical: lex, recency })
  }
  scored.sort((a, b) => b.score - a.score)
  return mmr(store, scored, opts.k, opts.mmrLambda)
}

/** 最大边际相关：先挑高分，再惩罚和已选项太像的。 */
function mmr(store: MemoryStore, hits: MemorySearchHit[], k: number, lambda: number): MemorySearchHit[] {
  const limit = Math.max(1, Math.min(k, hits.length))
  const picked: MemorySearchHit[] = []
  const rest = [...hits]
  const lambdaClamped = Math.max(0, Math.min(1, lambda))
  while (picked.length < limit && rest.length) {
    let bestIndex = 0
    let bestValue = -Infinity
    for (let i = 0; i < rest.length; i += 1) {
      const candidate = rest[i]!
      const vec = store.vectorOf(candidate.record.id)
      let maxSim = 0
      for (const chosen of picked) {
        const other = store.vectorOf(chosen.record.id)
        if (vec && other && vec.length === other.length) maxSim = Math.max(maxSim, cosine(vec, other))
      }
      const value = lambdaClamped * candidate.score - (1 - lambdaClamped) * maxSim
      if (value > bestValue) { bestValue = value; bestIndex = i }
    }
    picked.push(rest.splice(bestIndex, 1)[0]!)
  }
  return picked
}

/** 淘汰：按衰减分升序给出该删的记录（跳过固定项）。 */
export function evictionCandidates(store: MemoryStore, overBy: number, now: number, halfLifeDays: number): string[] {
  if (overBy <= 0) return []
  return store.all()
    .filter((record) => !record.pinned)
    .map((record) => ({ id: record.id, score: decayScore(record, now, halfLifeDays) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, overBy)
    .map((item) => item.id)
}

export function renderMemoryBullets(hits: ReadonlyArray<MemorySearchHit>, opts: { budgetChars: number; now: number }): string[] {
  const lines: string[] = []
  let used = 0
  for (const hit of hits) {
    const record = hit.record
    const date = new Date(record.at)
    const stamp = Number.isFinite(date.getTime())
      ? `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      : '--'
    const who = record.personId ? ` ${record.personId}:` : ''
    const line = `- ${stamp}${who} ${clipText(record.text, 80)}`
    if (used + line.length > opts.budgetChars && lines.length) break
    lines.push(line)
    used += line.length
  }
  return lines
}
