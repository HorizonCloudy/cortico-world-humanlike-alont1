/**
 * 记忆管线的纯函数：重要度、分词、BM25-lite、衰减、聚类摘要。
 * 不碰文件、不碰宿主，方便单测。
 */
import { clipText } from './redact.ts'
import type { MemoryKind, MemoryRecord } from './types.ts'

const EMOTION_WORDS = [
  '开心', '难过', '生气', '委屈', '焦虑', '害怕', '累', '爽', '烦', '喜欢', '讨厌', '担心',
  '压力', '考试', '加班', '分手', '恋爱', '结婚', '生病', '住院', '去世', '想家', '失眠', '哭',
  '笑死', '哈哈', '呜呜', '崩溃', '激动', '紧张', '失望', '惊喜', '感动', '孤独', '幸福',
]

const STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '这个', '那个',
  '就', '也', '都', '和', '与', '跟', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '嘛', '呗', '啦',
  '一个', '一下', '什么', '怎么', '还是', '但是', '然后', '因为', '所以', '如果', '已经', '可以', '没有',
  '不是', '就是', '这样', '那样', '现在', '时候', '自己', '觉得', '知道', '真的', '有点', '一点',
])

const SEGMENTER: Intl.Segmenter | null = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null

/** 检索/关键词用的轻量分词：CJK 词 + 拉丁词，去停用词与纯标点。 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  const clean = String(text ?? '').toLowerCase()
  if (SEGMENTER) {
    for (const part of SEGMENTER.segment(clean)) {
      const word = part.segment.trim()
      if (!word || STOPWORDS.has(word)) continue
      if (/^[\p{P}\p{S}\s]+$/u.test(word)) continue
      if (/[\u3400-\u9fff]/.test(word) || /[a-z0-9]/.test(word)) out.push(word)
    }
  } else {
    for (const word of clean.split(/[\s，。！？、,.!?;；:：()（）\[\]【】]+/)) {
      if (word && !STOPWORDS.has(word)) out.push(word)
    }
  }
  return out
}

/** 0.3 起步的启发式重要度；不调模型。 */
export function importanceOf(input: { text: string; kind: MemoryKind; personName?: string; recentSim?: number }): number {
  let score = 0.3
  if (input.personName && input.personName.length > 1 && input.text.includes(input.personName)) score += 0.2
  if (/[?？]|吗|怎么|为什么|怎么办|是不是/.test(input.text)) score += 0.15
  if (EMOTION_WORDS.some((word) => input.text.includes(word))) score += 0.15
  if (input.kind === 'moment' || input.kind === 'profile' || input.kind === 'summary') score += 0.15
  if (input.text.length > 60) score += 0.1
  if ((input.recentSim ?? 0) > 0.6) score += 0.1
  return Math.max(0, Math.min(1, Math.round(score * 100) / 100))
}

/** 艾宾浩斯式衰减 + 访问加成；用于淘汰与排序。 */
export function decayScore(record: Pick<MemoryRecord, 'importance' | 'at'>, now: number, halfLifeDays = 30): number {
  const ageDays = Math.max(0, now - record.at) / 86_400_000
  const decayed = record.importance * Math.pow(0.5, ageDays / Math.max(1, halfLifeDays))
  return decayed
}

export function shouldMerge(cosineValue: number, ageMs: number): boolean {
  return cosineValue >= 0.95 && ageMs >= 0 && ageMs <= 7 * 86_400_000
}

/** BM25-lite：返回 0~1 归一化分数，供融合排序。 */
export function bm25(query: string, docs: ReadonlyArray<{ id: string; text: string }>): Map<string, number> {
  const q = [...new Set(tokenize(query))]
  const out = new Map<string, number>()
  if (!q.length || !docs.length) return out
  const docTokens = docs.map((doc) => ({ id: doc.id, tokens: tokenize(doc.text) }))
  const df = new Map<string, number>()
  for (const doc of docTokens) for (const term of new Set(doc.tokens)) df.set(term, (df.get(term) ?? 0) + 1)
  const n = docTokens.length
  const avg = docTokens.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(1, n)
  let max = 0
  for (const doc of docTokens) {
    if (!doc.tokens.length) continue
    const tf = new Map<string, number>()
    for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
    let score = 0
    for (const term of q) {
      const f = tf.get(term) ?? 0
      if (!f) continue
      const dfi = df.get(term) ?? 0
      const idf = Math.log(1 + (n - dfi + 0.5) / (dfi + 0.5))
      score += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * doc.tokens.length / Math.max(1, avg)))
    }
    if (score > 0) { out.set(doc.id, score); max = Math.max(max, score) }
  }
  if (max > 0) for (const [id, value] of out) out.set(id, value / max)
  return out
}

/** 提取式摘要：高频关键词 + 一条代表原话，≤ maxChars。 */
export function summarizeCluster(records: ReadonlyArray<MemoryRecord>, maxChars = 120): string {
  if (!records.length) return ''
  const freq = new Map<string, number>()
  for (const record of records) for (const token of tokenize(record.text)) freq.set(token, (freq.get(token) ?? 0) + 1)
  const keywords = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([word]) => word)
  const rep = [...records].sort((a, b) => b.importance - a.importance)[0]!
  const head = keywords.length ? `近 ${records.length} 次提到「${keywords.join('、')}」` : `近 ${records.length} 条相近记忆`
  const room = Math.max(20, maxChars - head.length - 2)
  return `${head}：${clipText(rep.text, room)}`
}

/** 竖线分隔的场合白名单。 */
export function parseScenes(raw: string): string[] {
  return raw.split('|').map((s) => s.trim()).filter(Boolean)
}
