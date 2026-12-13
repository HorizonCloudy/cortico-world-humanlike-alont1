/**
 * 语料与提示词导入模块的自包含类型。
 *
 * 两类资产分开存：
 * - 语料（CorpusDoc）：长文本，喂风格统计、RAG-lite 检索与梗词挖掘；
 * - 提示词资产（PromptEntry / LorebookEntry）：短文本，按开关与关键词注入。
 * 所有内容都只在本机，导入是显式动作，默认不联网。
 */

export type CorpusDocFormat = 'text' | 'markdown' | 'json' | 'jsonl' | 'csv' | 'png' | 'unknown'
export type CorpusImportKind = 'auto' | 'corpus' | 'prompt' | 'card' | 'lorebook'
export type PromptKind = 'prompt' | 'card' | 'lorebook' | 'template'

export interface CorpusSource {
  id: string
  kind: 'file' | 'url' | 'paste'
  label: string
  /** 展示用来源：本地路径或脱敏后的网址。 */
  origin: string
  format: CorpusDocFormat
  importedAt: number
  bytes: number
  docIds: string[]
}

export interface CorpusDoc {
  id: string
  sourceId: string
  title: string
  text: string
  at: number
  tags: string[]
  /** 从聊天记录里认出的发言人之和（最多 20 个）。 */
  speakers: string[]
  chars: number
}

export interface CharacterCard {
  spec: 'v1' | 'v2'
  name: string
  description: string
  personality: string
  scenario: string
  firstMessage: string
  exampleDialogue: string
  systemPrompt: string
  postHistoryInstructions: string
  creator: string
  tags: string[]
  alternateGreetings: string[]
}

export interface PromptEntry {
  id: string
  kind: PromptKind
  title: string
  text: string
  /** 文本里出现的 {{变量}}，导入时列出、注入时尽量填充。 */
  vars: string[]
  enabled: boolean
  scope: 'all' | 'private' | 'group'
  card?: CharacterCard
  createdAt: number
  updatedAt: number
}

export interface LorebookEntry {
  id: string
  sourceId: string
  keys: string[]
  content: string
  enabled: boolean
  /** 常驻条目：不看关键词，总是注入。 */
  constant: boolean
  order: number
  position: string
  comment: string
}

export interface LexCandidate {
  term: string
  count: number
  /** 点互信息：这个词比随机组合更常见多少。 */
  pmi: number
  /** 左右邻字熵：越低越像固定搭配。 */
  entropy: number
  status: 'candidate' | 'approved' | 'rejected'
  meaning: string
  firstAt: number
  lastAt: number
}

export interface CorpusMeta {
  version: 1
  nextId: number
  sources: CorpusSource[]
  prompts: PromptEntry[]
  lorebook: LorebookEntry[]
  lexicon: LexCandidate[]
  lastImportAt: number
}

export interface ImportPreview {
  format: CorpusDocFormat
  kind: 'corpus' | 'prompt' | 'card' | 'lorebook'
  title: string
  bytes: number
  chars: number
  lines: number
  speakers: string[]
  vars: string[]
  card?: CharacterCard
  lorebook?: Array<Omit<LorebookEntry, 'id' | 'sourceId'>>
  text: string
  warnings: string[]
}

export interface CorpusImportResult {
  ok: boolean
  kind: ImportPreview['kind']
  title: string
  docId?: string
  promptIds: string[]
  lorebookIds: string[]
  chars: number
  warnings: string[]
  message: string
}

export interface CorpusStudioSnapshot {
  sources: number
  docs: number
  chars: number
  prompts: number
  lorebook: number
  terms: number
  approvedTerms: number
  styleLine: string
  recentDocs: Array<{ id: string; title: string; chars: number; at: number; tags: string[] }>
  promptList: Array<{ id: string; title: string; kind: PromptKind; enabled: boolean; scope: string; vars: string[] }>
  topTerms: Array<{ term: string; count: number; status: string; meaning: string }>
}

export interface CorpusSearchHit {
  id: string
  title: string
  text: string
  score: number
}

/** FFA Hub 内容分发里的一条已发布版本。 */
export interface FfaEntry {
  item: string
  version: string
  title: string
  format: string
  bytes: number
  sha256: string
  visibility: string
  publishedAt: number
}
