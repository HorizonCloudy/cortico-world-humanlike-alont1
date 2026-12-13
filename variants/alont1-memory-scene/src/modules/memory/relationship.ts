/**
 * 关系向量簿：每个人的多面质心 + 人与人之间的边。
 *
 * - 人物向量：整体 + 风格/话题/情绪/幽默/黑话/表情六个面，按 EMA 增量更新。
 * - 关系边：同一场景里连续互动、回复链、共同梗都记一次，权重与情绪做 EMA。
 * - 每周留一个快照，drift 用于提示「最近关系变冷/变热」。
 *
 * 体量小（几百人、几千条边），直接存 JSON；向量以普通 number[] 落盘。
 */
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import { cosine, l2normalize } from './embedding.ts'
import type { PersonFacet, PersonVector, RelationEdge } from './types.ts'

interface RelationshipState {
  version: 1
  people: Record<string, PersonVector>
  edges: Record<string, RelationEdge>
}

const WEEK_MS = 7 * 86_400_000

function freshState(): RelationshipState {
  return { version: 1, people: {}, edges: {} }
}

export interface ObserveInput {
  personId: string
  vector: Float32Array
  facet: PersonFacet
  at: number
  /** 对方（另一个人）的 id：有则记一条关系边。 */
  peerId?: string
  groupId?: string
  /** -1~1 的即时情绪信号。 */
  sentiment?: number
  /** 这条互动是不是本人发起的。 */
  initiated?: boolean
  evidenceId?: string
}

export class RelationshipBook {
  private readonly file: string
  private readonly modelId: string
  private readonly dim: number
  private state: RelationshipState = freshState()

  constructor(file: string, modelId: string, dim: number) {
    this.file = file
    this.modelId = modelId
    this.dim = dim
  }

  load(): void {
    const raw = readJsonSafe<Partial<RelationshipState>>(this.file, () => ({}), 'memory/relations.json')
    const state = freshState()
    if (raw.people && typeof raw.people === 'object') {
      for (const [id, value] of Object.entries(raw.people)) {
        if (!value || typeof value !== 'object') continue
        const person = value as PersonVector
        if (!Array.isArray(person.overall) || person.overall.length !== this.dim) continue
        state.people[id] = {
          personId: id,
          modelId: typeof person.modelId === 'string' ? person.modelId : this.modelId,
          dim: this.dim,
          overall: person.overall.map(Number),
          facets: Object.fromEntries(Object.entries(person.facets ?? {}).filter(([, vec]) => Array.isArray(vec) && vec.length === this.dim)) as Partial<Record<PersonFacet, number[]>>,
          sampleCount: Number.isFinite(person.sampleCount) ? Number(person.sampleCount) : 0,
          drift: Number.isFinite(person.drift) ? Number(person.drift) : 0,
          ...(person.snapshot && Array.isArray(person.snapshot.overall) && person.snapshot.overall.length === this.dim
            ? { snapshot: { at: Number(person.snapshot.at) || 0, overall: person.snapshot.overall.map(Number) } }
            : {}),
          updatedAt: Number.isFinite(person.updatedAt) ? Number(person.updatedAt) : 0,
        }
      }
    }
    if (raw.edges && typeof raw.edges === 'object') {
      for (const [id, value] of Object.entries(raw.edges)) {
        if (!value || typeof value !== 'object') continue
        const edge = value as RelationEdge
        if (typeof edge.a !== 'string' || typeof edge.b !== 'string') continue
        state.edges[id] = {
          id,
          a: edge.a,
          b: edge.b,
          type: typeof edge.type === 'string' && edge.type ? edge.type : '群友',
          weight: clamp01(Number(edge.weight)),
          sentiment: clamp(Number(edge.sentiment), -1, 1),
          reciprocity: clamp01(Number(edge.reciprocity)),
          conflict: clamp01(Number(edge.conflict)),
          vector: Array.isArray(edge.vector) ? edge.vector.map(Number).slice(0, this.dim) : [],
          evidenceIds: Array.isArray(edge.evidenceIds) ? edge.evidenceIds.filter((x): x is string => typeof x === 'string').slice(-50) : [],
          firstAt: Number.isFinite(edge.firstAt) ? Number(edge.firstAt) : 0,
          lastAt: Number.isFinite(edge.lastAt) ? Number(edge.lastAt) : 0,
          history: Array.isArray(edge.history) ? edge.history.slice(-50) : [],
        }
      }
    }
    this.state = state
  }

  save(): void {
    writeJsonAtomic(this.file, this.state)
  }

  observe(input: ObserveInput): void {
    const vec = l2normalize(Float32Array.from(input.vector))
    if (vec.length !== this.dim) return
    const person = this.state.people[input.personId] ?? {
      personId: input.personId,
      modelId: this.modelId,
      dim: this.dim,
      overall: [...vec],
      facets: {},
      sampleCount: 0,
      drift: 0,
      updatedAt: input.at,
    }
    const alpha = Math.max(0.02, Math.min(0.2, 1 / Math.max(10, person.sampleCount + 1)))
    person.overall = blend(person.overall, vec, alpha)
    const facet = person.facets[input.facet]
    person.facets[input.facet] = facet && facet.length === this.dim ? blend(facet, vec, Math.min(0.3, alpha * 2)) : [...vec]
    person.sampleCount += 1
    person.updatedAt = input.at
    if (!person.snapshot) person.snapshot = { at: input.at, overall: [...person.overall] }
    else if (input.at - person.snapshot.at >= WEEK_MS) {
      person.drift = 1 - cosine(Float32Array.from(person.overall), Float32Array.from(person.snapshot.overall))
      person.snapshot = { at: input.at, overall: [...person.overall] }
    }
    this.state.people[input.personId] = person

    if (input.peerId && input.peerId !== input.personId) {
      const [a, b] = [input.personId, input.peerId].sort()
      const id = `${a}|${b}`
      const edge = this.state.edges[id] ?? {
        id, a, b, type: '群友', weight: 0, sentiment: 0, reciprocity: 0, conflict: 0,
        vector: [], evidenceIds: [], firstAt: input.at, lastAt: input.at, history: [],
      }
      const sentiment = clamp(input.sentiment ?? 0, -1, 1)
      edge.weight = clamp01(edge.weight * 0.95 + 0.05)
      edge.sentiment = clamp(edge.sentiment * 0.9 + sentiment * 0.1, -1, 1)
      edge.reciprocity = clamp01(edge.reciprocity + (input.initiated ? 0.01 : 0.02))
      edge.conflict = clamp01(edge.conflict * 0.98 + (sentiment < -0.3 ? 0.05 : 0))
      edge.vector = edge.vector.length === this.dim
        ? blend(edge.vector, vec, 0.05)
        : [...vec]
      if (input.evidenceId && !edge.evidenceIds.includes(input.evidenceId)) edge.evidenceIds.push(input.evidenceId)
      edge.evidenceIds = edge.evidenceIds.slice(-50)
      edge.lastAt = input.at
      if (!edge.history.length || input.at - edge.history[edge.history.length - 1]!.at >= 60_000) {
        edge.history.push({ at: input.at, weight: edge.weight, sentiment: edge.sentiment })
        edge.history = edge.history.slice(-50)
      }
      this.state.edges[id] = edge
    }
  }

  people(): PersonVector[] {
    return Object.values(this.state.people).sort((a, b) => b.sampleCount - a.sampleCount)
  }

  person(id: string): PersonVector | undefined {
    return this.state.people[id]
  }

  edges(): RelationEdge[] {
    return Object.values(this.state.edges).sort((a, b) => b.weight - a.weight)
  }

  nearestPeople(personId: string, k = 3): Array<{ id: string; score: number }> {
    const target = this.state.people[personId]
    if (!target) return []
    return Object.values(this.state.people)
      .filter((p) => p.personId !== personId)
      .map((p) => ({ id: p.personId, score: cosine(Float32Array.from(target.overall), Float32Array.from(p.overall)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
  }

  removePerson(personId: string): boolean {
    if (!this.state.people[personId]) return false
    delete this.state.people[personId]
    for (const [id, edge] of Object.entries(this.state.edges)) {
      if (edge.a === personId || edge.b === personId) delete this.state.edges[id]
    }
    return true
  }

  setEdgeType(id: string, type: string): boolean {
    const edge = this.state.edges[id]
    if (!edge) return false
    edge.type = type.slice(0, 20) || '群友'
    return true
  }
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : 0
}

function clamp01(value: number): number {
  return clamp(value, 0, 1)
}

function blend(base: number[] | Float32Array, vec: Float32Array, alpha: number): number[] {
  const out = new Float32Array(base.length)
  for (let i = 0; i < base.length; i += 1) out[i] = base[i]! * (1 - alpha) + vec[i]! * alpha
  const normalized = l2normalize(out)
  return [...normalized]
}

