/**
 * 社交语义模块的数据模型。
 *
 * 分三层：
 * - 事实层：每人/每群的风格指纹、词频、表情、话题；
 * - 解释层：梗/黑话/内部梗/关系/特质，必须带证据与置信度；
 * - 审核层：候选先进 review，人工确认后才进提示词。
 */

export type LexType = 'slang' | 'meme' | 'jargon' | 'in-joke' | 'acronym' | 'homophone'
export type LexStatus = 'candidate' | 'approved' | 'rejected'
export type ReviewKind = 'slang' | 'meme' | 'in-joke' | 'sticker' | 'relation' | 'trait'
export type ReviewStatus = 'pending' | 'approved' | 'rejected'
export type TopicStatus = 'main' | 'tangent' | 'closed'

export interface StyleFingerprint {
  messages: number
  avgChars: number
  shortRatio: number
  questionRatio: number
  exclaimRatio: number
  ellipsisRatio: number
  noPunctRatio: number
  emojiRatio: number
  stickerRatio: number
  kaomojiRatio: number
  latinRatio: number
  repeatRatio: number
  /** 24 个小时桶的计数。 */
  activeHours: number[]
  medianGapSec: number
}

export interface TopicWeight {
  label: string
  weight: number
  keywords: string[]
  lastAt: number
}

export interface RelationshipView {
  role: string
  /** 0~1。 */
  intimacy: number
  trust: number
  reciprocity: number
  initiativeRatio: number
  conflict: number
  sharedTopics: number
  unresolved: number
}

export interface Trait {
  key: string
  label: string
  confidence: number
  evidence: number
}

export interface PersonProfile {
  id: string
  aliases: string[]
  displayNames: string[]
  firstSeen: number
  lastSeen: number
  msgCount: number
  groupIds: string[]
  style: StyleFingerprint
  topWords: Array<{ word: string; count: number }>
  catchphrases: Array<{ term: string; count: number }>
  emojiTop: Array<{ emoji: string; count: number }>
  stickerCount: number
  topics: TopicWeight[]
  sentiment: { avg: number; trend7d: number; positive: number; negative: number }
  relationship: RelationshipView
  traits: Trait[]
  taboo: string[]
  summary: string
  confidence: number
  updatedAt: number
}

export interface GroupProfile {
  id: string
  name: string
  msgCount: number
  firstSeen: number
  lastSeen: number
  style: StyleFingerprint
  topWords: Array<{ word: string; count: number }>
  emojiTop: Array<{ emoji: string; count: number }>
  stickerCount: number
  topics: TopicWeight[]
  members: Record<string, number>
  inJokeIds: string[]
  register: string
  summary: string
  updatedAt: number
}

export interface LexEntry {
  id: string
  term: string
  normalized: string
  type: LexType
  scope: 'global' | 'group' | 'person'
  scopeId: string
  meaning: string
  usage: string
  origin: string
  examples: string[]
  firstSeen: number
  lastSeen: number
  count: number
  burst: number
  confidence: number
  status: LexStatus
  updatedAt: number
}

export interface StickerUsage {
  personId: string
  groupId: string
  at: number
  sentiment: number
}

export interface StickerAsset {
  id: string
  hash: string
  mime: string
  blobHandle: string
  tags: string[]
  caption: string
  usage: StickerUsage[]
  meaning: string
  confidence: number
  firstSeen: number
  lastSeen: number
}

export interface TopicThread {
  id: string
  channel: string
  label: string
  keywords: string[]
  startedAt: number
  lastAt: number
  messageIds: string[]
  status: TopicStatus
  parentId?: string
  participants: string[]
  summary: string
  count: number
}

export interface StyleCard {
  scope: 'person' | 'group'
  scopeId: string
  tone: string
  length: string
  emoji: string
  sticker: string
  punctuation: string
  humor: string
  taboo: string[]
  confidence: number
  updatedAt: number
}

export interface ReviewItem {
  id: string
  kind: ReviewKind
  term: string
  scope: 'global' | 'group' | 'person'
  scopeId: string
  /** 脱敏后的上下文片段，最多 3 条。 */
  context: string[]
  suggestion: string
  confidence: number
  status: ReviewStatus
  createdAt: number
  decidedAt?: number
}

/** 词条统计：按周分桶，用来算爆发度与衰退。 */
export interface TermStat {
  count: number
  first: number
  last: number
  byWeek: Record<string, number>
}

export interface SocialData {
  version: 1
  cursor: number
  nextId: number
  lastSyncAt: number
  people: Record<string, PersonProfile>
  groups: Record<string, GroupProfile>
  lexicon: LexEntry[]
  stickers: StickerAsset[]
  topics: TopicThread[]
  styleCards: Record<string, StyleCard>
  review: ReviewItem[]
  /** scope → term → 统计；每个 scope 有上限，定期裁剪。 */
  terms: Record<string, Record<string, TermStat>>
  mainTopicByChannel: Record<string, string>
  lastSpeakerByChannel: Record<string, { id: string; at: number }>
}

export interface SocialSyncResult {
  processed: number
  messages: number
  newCandidates: number
  cursor: number
  error: string | null
}

export interface SocialStudioSnapshot {
  cursor: number
  lastError: string
  people: number
  groups: number
  lexicon: number
  pendingReview: number
  stickers: number
  topics: number
  topPeople: Array<{ id: string; name: string; messages: number; summary: string }>
  pending: Array<{ id: string; kind: ReviewKind; term: string; suggestion: string; confidence: number }>
}
