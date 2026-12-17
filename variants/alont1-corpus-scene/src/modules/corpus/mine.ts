/**
 * 梗词 / 黑话候选挖掘：CJK 2~4 字 n-gram + 拉丁缩写。
 *
 * 统计口径：
 * - 频次：至少出现 minCount 次；
 * - 互信息 PMI：这个组合比随机拼在一起常见多少（过滤「的了是」这类）；
 * - 左右邻字熵：左右能接的字越杂，越像一个独立词（过滤「今天天」这种半截）。
 *
 * 两遍扫描：第一遍数 n-gram 与单字，第二遍只给入围候选统计邻字分布。
 */

const CJK_RUN = /[\u3400-\u9fff]+/g
const LATIN_WORD = /[a-z]{2,8}/g
const MAX_TEXT = 2_000_000
const MAX_GRAM_MAP = 300_000

export interface MinedTerm {
  term: string
  count: number
  pmi: number
  entropy: number
}

export function mineTerms(texts: readonly string[], opts: { minCount: number; maxEntries: number }): MinedTerm[] {
  const text = texts.join('\n').slice(0, MAX_TEXT).toLowerCase()
  const unigrams = new Map<string, number>()
  const grams = new Map<string, number>()
  let totalChars = 0

  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0]
    totalChars += run.length
    for (const ch of run) unigrams.set(ch, (unigrams.get(ch) ?? 0) + 1)
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) {
        const gram = run.slice(i, i + n)
        grams.set(gram, (grams.get(gram) ?? 0) + 1)
      }
    }
    if (grams.size > MAX_GRAM_MAP) {
      for (const [gram, count] of grams) if (count <= 1) grams.delete(gram)
    }
  }
  const latin = new Map<string, number>()
  for (const match of text.matchAll(LATIN_WORD)) latin.set(match[0], (latin.get(match[0]) ?? 0) + 1)

  const minCount = Math.max(2, opts.minCount)
  const total = Math.max(1, totalChars)
  const pmiOf = (gram: string): number => {
    let pmi = Infinity
    for (let i = 0; i + 1 < gram.length; i += 1) {
      const a = gram[i]!
      const b = gram[i + 1]!
      const pA = (unigrams.get(a) ?? 0.5) / total
      const pB = (unigrams.get(b) ?? 0.5) / total
      const pAB = (grams.get(a + b) ?? 0.5) / total
      pmi = Math.min(pmi, Math.log(Math.max(1e-9, pAB) / Math.max(1e-9, pA * pB)))
    }
    return Number.isFinite(pmi) ? pmi : 0
  }

  const candidates = new Map<string, { count: number; pmi: number }>()
  for (const [gram, count] of grams) {
    if (count < minCount) continue
    const pmi = pmiOf(gram)
    if (pmi < 1.2) continue
    candidates.set(gram, { count, pmi })
  }
  for (const [word, count] of latin) if (count >= minCount) candidates.set(word, { count, pmi: 2.5 })

  // 第二遍：只给入围者统计左右邻字分布。
  const left = new Map<string, Map<string, number>>()
  const right = new Map<string, Map<string, number>>()
  for (const key of candidates.keys()) { left.set(key, new Map()); right.set(key, new Map()) }
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0]
    for (const [term, maps] of left) {
      if (/^[a-z]/.test(term)) continue
      let index = run.indexOf(term)
      while (index >= 0) {
        const l = index > 0 ? run[index - 1]! : '^'
        const r = index + term.length < run.length ? run[index + term.length]! : '$'
        maps.set(l, (maps.get(l) ?? 0) + 1)
        right.get(term)!.set(r, (right.get(term)!.get(r) ?? 0) + 1)
        index = run.indexOf(term, index + 1)
      }
    }
  }

  const entropyOf = (map: Map<string, number> | undefined): number => {
    // 边界标记不算「能接的字」：一个词总是出现在句首，并不说明它不是词。
    const counts = [...(map ?? new Map<string, number>()).entries()].filter(([ch]) => ch !== '^' && ch !== '$')
    if (!counts.length) return 1
    const sum = counts.reduce((a, [, n]) => a + n, 0)
    if (!sum) return 1
    let h = 0
    for (const [, count] of counts) {
      const p = count / sum
      h -= p * Math.log2(p)
    }
    return h
  }

  const scored: MinedTerm[] = []
  for (const [term, { count, pmi }] of candidates) {
    const entropy = Math.min(entropyOf(left.get(term)), entropyOf(right.get(term)))
    if (entropy < 0.5 && !/^[a-z]/.test(term)) continue
    scored.push({ term, count, pmi: Math.round(pmi * 100) / 100, entropy: Math.round(entropy * 100) / 100 })
  }
  scored.sort((a, b) => b.count * Math.min(2, b.entropy) * b.pmi - a.count * Math.min(2, a.entropy) * a.pmi)
  return scored.slice(0, Math.max(10, opts.maxEntries))
}
