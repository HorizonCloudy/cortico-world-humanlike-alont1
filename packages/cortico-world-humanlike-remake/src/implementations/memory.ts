/**
 * 家族包 humanlike-memory 的实现入口（#16）：文本记忆闭环。
 *
 * 本文件只是出口清单；实现在 memory/ 下分六个文件：
 * - embedding.ts：hash 嵌入、余弦、分词/BM25、脱敏与重要度等文本处理；
 * - store.ts：档案类型、读档清洗、原子保存、墓碑、上限淘汰、保留期与压缩；
 * - scope.ts：作用域（按人/按会话/按群/工作场景）与墓碑归属；
 * - retrieve.ts：融合打分、MMR 与「在作用域里检索」的唯一管线；
 * - note.ts：当轮附注注入；
 * - tools.ts：五个工具的薄封装。
 *
 * 两个键不是一回事，别混用：
 * - 会话键（host session key）：`ToolCallContext.role`，附注里是 `TurnNoteContext.sessionKey`
 *   （来信 meta 的显式会话字段，缺省 senderKey）。它只用于授权、待确认与回执。
 * - 谈话键（conversation key）：由发送者键派生，群聊 `group:<群 id>`、私聊 `private:<人 id>`；
 *   发送者键为空时退回宿主会话键。记录归档与作用域过滤只用它（conversationKeyOf）。
 *   同一个人换私聊会话仍是同一份记忆；同一个群换会话仍对得上。
 *
 * 作用域语义（scope.ts 文件头有完整定义）：私聊按人跨会话；群聊群级 + 本群内当前发言人；
 * 工作场景只给群级；保留期外一律不可见。删除是墓碑：正文立即从索引里消失，墓碑只留标识。
 *
 * 嵌入是纯 JS 的 hash（零模型、零网络、零依赖），模型 id 带特征版本：算法一改就换 id，
 * 旧向量不会混用。数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-memory/memory/index.json）。
 *
 * 本票不做（#17 以及后续可选）：图片嵌入、关系向量、审核队列、API/ONNX 嵌入。
 */
export {
  MEMORY_DIM,
  MEMORY_EMBEDDING,
  MEMORY_MODEL_ID,
  bm25,
  clipText,
  compareId,
  cosine,
  hashEmbed,
  importanceOf,
  l2Normalize,
  memoryFeatures,
  memoryHash,
  memoryTagOf,
  normalizeImportance,
  normalizeMime,
  redactMemoryText,
  singleLine,
  tokenize,
} from './memory/embedding.ts';
export type {
  MemoryArchive,
  MemoryData,
  MemoryKind,
  MemoryMedia,
  MemoryRecord,
  MemoryTombstone,
  NewMemoryInput,
  PersonFacet,
  PersonFacetVector,
  PersonVector,
  RelationEdge,
  RememberOutcome,
  RetentionReport,
  ReviewCandidate,
  ReviewKind,
  ReviewStatus,
  WeekSnapshot,
} from './memory/store.ts';
export {
  EDGE_KINDS,
  MEMORY_MENTIONS_MAX,
  MEMORY_TAG_ITEMS_MAX,
  MEMORY_TAG_MAX,
  MEMORY_TOMBSTONE_CAP,
  PERSON_FACETS,
  REVIEW_KINDS,
  REVIEW_STATUSES,
  edgeIdOf,
  edgeTouches,
  mediaOf,
  newMemoryRecord,
  recordFieldsOf,
  stringListOf,
} from './memory/store.ts';
export type { EdgeKind } from './memory/store.ts';
export {
  DAY_MS,
  MEMORY_HALF_LIFE_DAYS,
  MEMORY_MAX_RECORDS,
  MEMORY_RETENTION_DAYS,
  MEMORY_STATE_NAME,
  MEMORY_STATE_VERSION,
  MEMORY_SUMMARY_MAX,
  MEMORY_TEXT_MAX,
  compactMemory,
  deleteGroup,
  deleteMemory,
  deletePerson,
  emptyMemoryData,
  evictOver,
  loadMemory,
  readMemoryArchive,
  rememberRecord,
  requireMemory,
  saveMemory,
  sweepRetention,
} from './memory/store.ts';
export type { MemoryScope } from './memory/scope.ts';
export {
  canTouch,
  conversationKeyOf,
  inMemoryScope,
  memoryScopeOf,
  personCentroid,
  tombstoneInScope,
  tombstonesInScope,
} from './memory/scope.ts';
export type { MemoryHit, RetrieveOptions, ScopedRetrieveOptions } from './memory/retrieve.ts';
export {
  MEMORY_MIN_SCORE,
  MEMORY_MMR_LAMBDA,
  MEMORY_RELATION_WEIGHT,
  MEMORY_TOP_K,
  MEMORY_WEIGHTS,
  mmr,
  retrieveInScope,
  retrieveMemory,
  scoreMemory,
} from './memory/retrieve.ts';
export {
  MEMORY_PROMPT_BUDGET,
  MEMORY_TURN_NOTE,
  dateStamp,
  renderMemoryInjection,
  whoTag,
} from './memory/note.ts';
export type { ContextTagInput, ImageDescriptor, ImageDescriptorInput } from './memory/images.ts';
export { contextTags, emojiTags, imageDescriptor, latestImageBlob, resolveBlob, sha256Prefix } from './memory/images.ts';
export type { RebuildReport } from './memory/relations.ts';
export {
  driftHints,
  facetOf,
  isoWeekKey,
  personMetaOf,
  previousWeek,
  rebuildDerived,
  topTermsOf,
  weekStartMs,
} from './memory/relations.ts';
export type { ReviewInput } from './memory/review.ts';
export {
  REVIEW_CONTEXT_MAX,
  REVIEW_MAX,
  REVIEW_PROMPT_BUDGET,
  REVIEW_TEXT_MAX,
  decideReview,
  enqueueReview,
  generateCandidates,
  reviewCounts,
  reviewCountsInScope,
  reviewInScope,
  reviewLines,
} from './memory/review.ts';
export type { BundleOptions, BundlePerson, BundleRecord, ImportMode, ImportReport, MemoryBundle } from './memory/bundle.ts';
export {
  MEMORY_BUNDLE_FORMAT,
  MEMORY_BUNDLE_VERSION,
  buildMemoryBundle,
  importMemoryBundle,
} from './memory/bundle.ts';
export { MEMORY_PANEL, MEMORY_PANEL_FACTS, invokeMemoryPanel } from './memory/panel.ts';
export type { MemoryPanelEnvironment } from './memory/panel.ts';
export { MEMORY_IMPLEMENTATIONS } from './memory/tools.ts';
