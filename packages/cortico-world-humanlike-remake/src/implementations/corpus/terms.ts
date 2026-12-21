/**
 * 梗词候选挖掘：纯函数，零模型、零联网。
 *
 * 中文 2–4 字 n-gram 与拉丁词，按频次、点互信息与左右邻字熵排序；
 * 只回传候选词本身与它的统计量，不回传上下文原文。
 * 邻字熵的香农熵与 social 共用 shared.ts 的一份实现。
 */
import { entropy } from '../shared.ts';
import { TERMS_LIMIT, TERMS_MAX } from './types.ts';

export interface TermCount {
  readonly word: string;
  readonly count: number;
}

export interface MinedTerm {
  readonly term: string;
  readonly count: number;
  readonly pmi: number;
  readonly entropy: number;
}

const CJK_RUN = /[\u3400-\u9fff]+/g;
// 整词匹配：截成 8 字一段会把长词切成碎片当候选。
const LATIN_WORD = /[a-z]{2,}/g;
/** 挖掘的文本与候选表都有上限：语料再大也不让一次调用爆内存。 */
const MAX_MINE_TEXT = 2_000_000;
const MAX_GRAM_MAP = 300_000;
/** 只给最可能入围的候选算邻字熵：第二遍仍是一遍全文扫描。 */
const MAX_ENTROPY_CANDIDATES = 2000;

/** 邻字熵（bit）；边界标记 ^/$ 不算「能接的字」。 */
function neighborEntropy(counts: ReadonlyMap<string, number> | undefined): number {
  const values: number[] = [];
  for (const [char, count] of counts ?? []) {
    if (char !== '^' && char !== '$') values.push(count);
  }
  return values.length === 0 ? 1 : entropy(values);
}

/**
 * 中文 2–4 字 n-gram + 拉丁词：频次门槛、点互信息、左右邻字熵。
 * 排序 = 频次 × min(2, 熵) × PMI；同分按词码点与频次，结果确定。
 */
export function mineTerms(
  texts: readonly string[],
  options: { readonly minCount?: number; readonly limit?: number } = {},
): MinedTerm[] {
  const text = texts.join('\n').slice(0, MAX_MINE_TEXT).toLowerCase();
  const minCount = Math.max(2, options.minCount ?? 2);
  const limit = Math.max(1, Math.min(TERMS_MAX, options.limit ?? TERMS_LIMIT));
  const unigrams = new Map<string, number>();
  const grams = new Map<string, number>();
  let totalChars = 0;
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0];
    totalChars += run.length;
    for (const char of run) unigrams.set(char, (unigrams.get(char) ?? 0) + 1);
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) {
        const gram = run.slice(i, i + n);
        grams.set(gram, (grams.get(gram) ?? 0) + 1);
      }
    }
    if (grams.size > MAX_GRAM_MAP) {
      for (const [gram, count] of grams) if (count <= 1) grams.delete(gram);
    }
  }
  const latin = new Map<string, number>();
  for (const match of text.matchAll(LATIN_WORD)) {
    latin.set(match[0], (latin.get(match[0]) ?? 0) + 1);
  }

  const total = Math.max(1, totalChars);
  const pmiOf = (gram: string): number => {
    let pmi = Number.POSITIVE_INFINITY;
    for (let i = 0; i + 1 < gram.length; i += 1) {
      const a = gram[i]!;
      const b = gram[i + 1]!;
      const pA = (unigrams.get(a) ?? 0.5) / total;
      const pB = (unigrams.get(b) ?? 0.5) / total;
      const pAB = (grams.get(a + b) ?? 0.5) / total;
      pmi = Math.min(pmi, Math.log(Math.max(1e-9, pAB) / Math.max(1e-9, pA * pB)));
    }
    return Number.isFinite(pmi) ? pmi : 0;
  };

  const candidates = new Map<string, { count: number; pmi: number }>();
  for (const [gram, count] of grams) {
    if (count < minCount) continue;
    const pmi = pmiOf(gram);
    if (pmi < 1.2) continue;
    candidates.set(gram, { count, pmi });
  }
  for (const [word, count] of latin) {
    if (count >= minCount) candidates.set(word, { count, pmi: 2.5 });
  }

  const shortlist = [...candidates]
    .sort((a, b) => b[1].count * b[1].pmi - a[1].count * a[1].pmi)
    .slice(0, MAX_ENTROPY_CANDIDATES);
  const wanted = new Set(shortlist.map(([term]) => term));
  const left = new Map<string, Map<string, number>>();
  const right = new Map<string, Map<string, number>>();
  for (const term of wanted) {
    left.set(term, new Map());
    right.set(term, new Map());
  }
  // 第二遍：一遍扫全文，给入围候选数邻字；O(文本长度 × 3)。
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0];
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) {
        const gram = run.slice(i, i + n);
        if (!wanted.has(gram)) continue;
        const l = i > 0 ? run[i - 1]! : '^';
        const r = i + n < run.length ? run[i + n]! : '$';
        const leftMap = left.get(gram)!;
        const rightMap = right.get(gram)!;
        leftMap.set(l, (leftMap.get(l) ?? 0) + 1);
        rightMap.set(r, (rightMap.get(r) ?? 0) + 1);
      }
    }
  }

  const scored: MinedTerm[] = [];
  for (const [term, { count, pmi }] of shortlist) {
    const isLatin = /^[a-z]/.test(term);
    const value = isLatin ? 1 : Math.min(neighborEntropy(left.get(term)), neighborEntropy(right.get(term)));
    if (!isLatin && value < 0.5) continue;
    scored.push({
      term,
      count,
      pmi: Math.round(pmi * 100) / 100,
      entropy: Math.round(value * 100) / 100,
    });
  }
  return scored
    .sort(
      (a, b) =>
        b.count * Math.min(2, b.entropy) * b.pmi - a.count * Math.min(2, a.entropy) * a.pmi ||
        a.term.length - b.term.length ||
        (a.term < b.term ? -1 : a.term > b.term ? 1 : 0) ||
        b.count - a.count,
    )
    .slice(0, limit);
}

/**
 * 梗词回执。distinguish 空库与「查询没有匹配」：
 * 库是空的才说「还是空的」，有语料但没匹配就说没有匹配。
 */
export function renderTerms(
  terms: readonly MinedTerm[],
  scope: { readonly matched: number; readonly total: number; readonly query?: string },
): string {
  if (scope.total === 0) return '语料库还是空的：先导入语料再挖梗词。';
  if (scope.matched === 0) {
    return `没有段落匹配${scope.query === undefined ? '' : `「${scope.query}」`}（共 ${scope.total} 段）：换个词，或不带查询挖全库。`;
  }
  if (terms.length === 0) {
    return `没有够格的梗词候选（${scope.matched} 段）：语料太少或重复不够；多导入一些再说。`;
  }
  return [
    `梗词候选（${scope.matched}/${scope.total} 段语料；只是候选，不是结论）：`,
    ...terms.map(
      (item) =>
        `- ${item.term}（出现 ${item.count} 次，PMI ${item.pmi}，邻字熵 ${item.entropy}）`,
    ),
  ].join('\n');
}
