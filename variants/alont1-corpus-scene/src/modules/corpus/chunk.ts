/**
 * 语料切块与检索：中文分词、按段落/句末切块、BM25-lite。
 * 纯函数，零依赖，单测直接引用。
 */

const SEGMENTER: Intl.Segmenter | null = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null

const STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '这个', '那个',
  '就', '也', '都', '和', '与', '跟', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '嘛', '呗', '啦',
  '一个', '一下', '什么', '怎么', '还是', '但是', '然后', '因为', '所以', '如果', '已经', '可以', '没有',
  '不是', '就是', '这样', '那样', '现在', '时候', '自己', '觉得', '知道', '真的', '有点', '一点',
])

export function tokenizeCorpus(text: string): string[] {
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

export interface Chunk { text: string; start: number }

/** 先按段落/句末断开，再保证重叠，避免一句话被切在两块中间。 */
export function chunkText(text: string, opts: { chars: number; overlap: number }): Chunk[] {
  const size = Math.max(200, Math.round(opts.chars))
  const overlap = Math.max(0, Math.min(size - 50, Math.round(opts.overlap)))
  const clean = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (!clean) return []
  if (clean.length <= size) return [{ text: clean, start: 0 }]
  const out: Chunk[] = []
  let start = 0
  while (start < clean.length) {
    let end = Math.min(clean.length, start + size)
    if (end < clean.length) {
      const slice = clean.slice(start, end)
      const candidates = [slice.lastIndexOf('\n\n'), slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('\n')]
      const best = Math.max(...candidates)
      if (best > size * 0.5) end = start + best + 1
    }
    const piece = clean.slice(start, end).trim()
    if (piece) out.push({ text: piece, start })
    if (end >= clean.length) break
    start = Math.max(end - overlap, start + 1)
  }
  return out
}

/** BM25-lite：返回按分数降序的命中，分数已归一化到 0~1。 */
export function bm25Search(query: string, docs: ReadonlyArray<{ id: string; text: string }>, k = 5): Array<{ id: string; score: number }> {
  const q = [...new Set(tokenizeCorpus(query))]
  if (!q.length || !docs.length) return []
  const docTokens = docs.map((doc) => ({ id: doc.id, tokens: tokenizeCorpus(doc.text) }))
  const df = new Map<string, number>()
  for (const doc of docTokens) for (const term of new Set(doc.tokens)) df.set(term, (df.get(term) ?? 0) + 1)
  const n = docTokens.length
  const avg = docTokens.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(1, n)
  const scored: Array<{ id: string; score: number }> = []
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
    if (score > 0) scored.push({ id: doc.id, score })
  }
  scored.sort((a, b) => b.score - a.score)
  const max = scored[0]?.score ?? 0
  return scored.slice(0, Math.max(1, k)).map((hit) => ({ id: hit.id, score: max > 0 ? hit.score / max : 0 }))
}
