/**
 * memory 模块的公开出口：World、配置与可复用的纯函数。
 */
export { MemoryWorld, MEMORY_TOOL_DECL, type MemoryWorldOptions } from './world.ts'
export { MEMORY_CONFIG_GROUP, MEMORY_DEFAULTS, type MemoryConfigSection } from './config.ts'
export { HashEmbedding, EmbeddingService, cosine, l2normalize, centroid } from './embedding.ts'
export { MemoryStore } from './vector-store.ts'
export { RelationshipBook } from './relationship.ts'
export { retrieve, renderMemoryBullets } from './retrieve.ts'
export { redactMemoryText, normalizeMemoryText, memoryHash } from './redact.ts'
export type {
  MemoryKind, MemoryRecord, MemoryMedia, MemoryManifest, MemoryStudioSnapshot, MemorySyncResult,
  MemorySearchHit, PersonFacet, PersonVector, RelationEdge, PersonSeed,
} from './types.ts'
