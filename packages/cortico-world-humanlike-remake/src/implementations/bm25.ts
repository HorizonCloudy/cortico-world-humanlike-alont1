/**
 * 关键词检索的共享层：轻量分词与 BM25-lite。
 *
 * memory 与 social 都只做本地关键词检索，不调模型、不联网。
 * 放在 implementations 根而不是某个家族包里：social 单装（没有 memory 包）也能用，
 * 不需要深层 import memory 的内部文件。
 */

export const CJK = /[\u3400-\u9fff]/;

const STOPWORDS: ReadonlySet<string> = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '这', '那', '就', '也', '都', '和', '与',
  '跟', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '嘛', '呗', '啦', '一个', '一下', '什么',
  '怎么', '还是', '但是', '然后', '因为', '所以', '如果', '已经', '可以', '没有', '不是', '就是',
  'the', 'a', 'an', 'is', 'are', 'to', 'of', 'and', 'or', 'in', 'on', 'it',
]);

/**
 * 轻量分词：CJK 连续段取二元组（单字段取本身），拉丁/数字取整词，去停用词。
 * 只用于关键词召回，不落盘。
 */
export function tokenize(text: string): string[] {
  const clean = text.toLowerCase().normalize('NFKC');
  const out: string[] = [];
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (CJK.test(ch)) {
      let j = i;
      while (j < clean.length && CJK.test(clean[j]!)) j += 1;
      const run = clean.slice(i, j);
      if (run.length === 1) out.push(run);
      else for (let s = 0; s + 2 <= run.length; s += 1) out.push(run.slice(s, s + 2));
      i = j;
    } else if (/[a-z0-9]/.test(ch)) {
      let j = i;
      while (j < clean.length && /[a-z0-9]/.test(clean[j]!)) j += 1;
      out.push(clean.slice(i, j));
      i = j;
    } else {
      i += 1;
    }
  }
  return out.filter((token) => !STOPWORDS.has(token));
}

/** BM25-lite：返回 0~1 归一化分数，供融合排序。 */
export function bm25(query: string, docs: ReadonlyArray<{ id: string; text: string }>): Map<string, number> {
  const terms = [...new Set(tokenize(query))];
  const out = new Map<string, number>();
  if (terms.length === 0 || docs.length === 0) return out;
  const docTokens = docs.map((doc) => ({ id: doc.id, tokens: tokenize(doc.text) }));
  const df = new Map<string, number>();
  for (const doc of docTokens) {
    for (const term of new Set(doc.tokens)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const n = docTokens.length;
  const avg = docTokens.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(1, n);
  let max = 0;
  for (const doc of docTokens) {
    if (doc.tokens.length === 0) continue;
    const tf = new Map<string, number>();
    for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    let score = 0;
    for (const term of terms) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const dfi = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - dfi + 0.5) / (dfi + 0.5));
      score += (idf * (f * 2.2)) / (f + 1.2 * (0.25 + 0.75 * (doc.tokens.length / Math.max(1, avg))));
    }
    if (score > 0) {
      out.set(doc.id, score);
      max = Math.max(max, score);
    }
  }
  if (max > 0) for (const [id, value] of out) out.set(id, value / max);
  return out;
}
