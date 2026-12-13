/**
 * 记忆与向量模块的自包含类型：不依赖宿主 SDK，纯函数与单测可以直接引用。
 *
 * 设计口径：
 * - 向量统一 L2 归一化后存 Float32Array，余弦相似度就是点积。
 * - 记录元数据进 JSONL，向量进连续二进制文件；人物/关系向量体量小，留在 JSON。
 * - 任何字段都当作可缺失：旧文件、坏文件、模型换代都只能降级，不能炸掉 World。
 */

export type MemoryKind = 'message' | 'moment' | 'note' | 'summary' | 'profile' | 'slang' | 'sticker'

/** 图片/贴纸类记忆的轻量媒体信息；不存像素本体。 */
export interface MemoryMedia {
  blobHandle?: string
  mime?: string
  contentHash?: string
  perceptualHash?: string
  tags?: string[]
  caption?: string
}

/** 关系向量按用途拆开，避免“聊技术”和“爱用狗头”混进同一个质心。 */
export type PersonFacet = 'style' | 'topics' | 'emotion' | 'humor' | 'slang' | 'stickers'

export interface MemoryRecord {
  id: string
  /** 命名空间：memories / people / groups / edges / lexicon / stickers。 */
  ns: string
  kind: MemoryKind
  scene: string
  personId?: string
  groupId?: string
  at: number
  cursor?: number
  source?: string
  /** 已脱敏的正文；storeRawText=false 时只留摘要。 */
  text: string
  /** 0~1，纯启发式，不调模型。 */
  importance: number
  hash: string
  modelId: string
  dim: number
  /** 在 vectors.bin 中的槽位（不是字节偏移）。 */
  offset: number
  links: string[]
  pinned?: boolean
  tombstone?: boolean
  media?: MemoryMedia
}

export interface PersonVector {
  personId: string
  modelId: string
  dim: number
  /** 整体质心（归一化）。 */
  overall: number[]
  facets: Partial<Record<PersonFacet, number[]>>
  sampleCount: number
  /** 1 - cos(now, 上周快照)，越大说明关系/话题漂移越明显。 */
  drift: number
  /** 上一次周快照；只在内存/JSON 里留一份，用于算 drift。 */
  snapshot?: { at: number; overall: number[] }
  updatedAt: number
}

export interface RelationEdge {
  id: string
  a: string
  b: string
  /** 群友 / 朋友 / 同事 / 家人 / 恋人 / 对头 / 师生 / 主人。 */
  type: string
  weight: number
  /** -1（负面）~ 1（正面）。 */
  sentiment: number
  reciprocity: number
  conflict: number
  vector: number[]
  evidenceIds: string[]
  firstAt: number
  lastAt: number
  history: Array<{ at: number; weight: number; sentiment: number }>
}

export interface MemoryManifest {
  version: 1
  modelId: string
  dim: number
  count: number
  nextSlot: number
  createdAt: number
  updatedAt: number
}

/** 养成台首屏用的快照；不包含任何向量本体，避免把几 MB 数据塞进 UI。 */
export interface MemoryStudioSnapshot {
  backend: string
  modelId: string
  dim: number
  ready: boolean
  fallback: boolean
  lastError: string
  records: number
  pinned: number
  bytes: number
  cursor: number
  people: Array<{ id: string; samples: number; drift: number; facets: string[] }>
  edges: Array<{ id: string; a: string; b: string; type: string; weight: number; sentiment: number }>
  recent: Array<{ id: string; kind: MemoryKind; text: string; at: number; importance: number; personId?: string; groupId?: string }>
}

/** 交情模块能提供的轻量人物种子；没有 affinity 时传空。 */
export interface PersonSeed {
  id: string
  callAs: string
  tags: string[]
  avoid: string
  score: number
  tier: string
}

/** 事件库给到 World 的最小形状（与 EventEnvelope 的字段名对齐）。 */
export interface MemoryEventLike {
  cursor?: unknown
  ts?: unknown
  type?: unknown
  source?: unknown
  origin?: unknown
  contextDelivery?: unknown
  ephemeral?: unknown
  text?: unknown
  senderKey?: unknown
  meta?: Record<string, unknown>
  blobs?: unknown
}

export interface MemoryBlobRef {
  handle: string
  mime: string
  name?: string
  fallbackText?: string
}

export interface MemorySyncResult {
  processed: number
  ingested: number
  merged: number
  cursor: number
  error: string | null
}

export interface MemorySearchHit {
  record: MemoryRecord
  score: number
  cosine: number
  lexical: number
  recency: number
}
