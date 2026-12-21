/**
 * 社交画像的纯函数层：分词、n-gram、TF-IDF、PMI、左右熵、表情 token、情绪与风格指纹。
 *
 * 全部零模型调用、零网络、零依赖：
 * - 分词优先 Intl.Segmenter（Node 自带），没有就按标点切；
 * - 新词发现只用可解释的统计量（PMI × 左右熵 × 群特异性 × 爆发度）；
 * - 情绪是词典计分 + 笑声上下文，不假装是模型判断。
 */
import { DAY_MS, entropy } from '../shared.ts';
import type { StyleFingerprint } from './types.ts';
import { SOCIAL_MAX_NEIGHBORS, SOCIAL_TOPIC_LABEL_MAX } from './types.ts';

// 香农熵与 corpus 共用 shared.ts 的一份实现；这里保留导出，旧的导入路径不变。
export { entropy };

/** 脱敏：链接、邮箱与长号码不进档案；其余原文保留（画像需要词，不需要标识）。 */
export function redactSocialText(value: string): string {
  return String(value ?? '')
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[邮箱]')
    .replace(/\b\d{11,}\b/g, '[号码]')
    .replace(/\s+/g, ' ')
    .trim();
}

const SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('zh', { granularity: 'word' })
    : null;

/** 停用词：只挡没有信息量的虚词，不挡人名或专有名词。 */
const STOPWORDS: ReadonlySet<string> = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '这个', '那个',
  '就', '也', '都', '和', '与', '跟', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '嘛', '呗', '啦',
  '一个', '一下', '什么', '怎么', '还是', '但是', '然后', '因为', '所以', '如果', '已经', '可以', '没有',
  '不是', '就是', '这样', '那样', '现在', '时候', '自己', '觉得', '知道', '真的', '有点', '一点',
]);

const POSITIVE = ['开心', '喜欢', '谢谢', '可爱', '厉害', '哈哈', '笑死', '好耶', '棒', '爱', '舒服', '顺利', '牛', '强', '赞'];
const NEGATIVE = ['难过', '烦', '讨厌', '生气', '崩溃', '哭', '累', '压力', '失望', '吵架', '滚', '气死', '无语', '服了', '麻了'];
const KAOMOJI_RE = /[（(][^）)]{0,12}[）)]|orz|OTZ|qwq|QAQ|T_T/i;
const EMOJI_RE = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;

export function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

export function weekKey(ts: number): string {
  const date = new Date(ts);
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  const day = Math.floor(
    (Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - start) / DAY_MS,
  );
  return `${date.getUTCFullYear()}-W${String(Math.floor(day / 7) + 1).padStart(2, '0')}`;
}

/** 分词后保留有信息量的 token（小写化）。 */
export function tokenizeSocial(text: string): string[] {
  const out: string[] = [];
  const clean = String(text ?? '').toLowerCase();
  if (SEGMENTER !== null) {
    for (const part of SEGMENTER.segment(clean)) {
      const word = part.segment.trim();
      if (word === '' || STOPWORDS.has(word)) continue;
      if (/^[\p{P}\p{S}\s]+$/u.test(word)) continue;
      if (/[\u3400-\u9fff]/.test(word) || /[a-z0-9]/.test(word)) out.push(word);
    }
  } else {
    for (const word of clean.split(/[\s，。！？、,.!?;；:：()（）[\]【】]+/)) {
      if (word !== '' && !STOPWORDS.has(word)) out.push(word);
    }
  }
  return out;
}

/** 连续汉字段与拉丁词的 2~4 字 n-gram（只做候选，门槛在审核层）。 */
export function extractNgrams(text: string): Map<string, number> {
  const out = new Map<string, number>();
  const add = (term: string): void => {
    out.set(term, (out.get(term) ?? 0) + 1);
  };
  const clean = String(text ?? '');
  for (const match of clean.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0];
    for (let n = 2; n <= Math.min(4, run.length); n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) add(run.slice(i, i + n));
    }
  }
  for (const token of tokenizeSocial(clean)) {
    if (/^[a-z]{2,8}$/.test(token)) add(token);
  }
  return out;
}

/**
 * 一个 n-gram 在原文里每一次出现的左右邻接字符；用于左右熵。
 * 与 n-gram 计数同口径：每次出现都算，不只看第一次。
 */
export function neighborsOf(text: string, term: string): { left: string[]; right: string[] } {
  const left: string[] = [];
  const right: string[] = [];
  if (term === '') return { left, right };
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at < 0) break;
    const before = at > 0 ? [...text.slice(0, at)].pop() : undefined;
    const after = at + term.length < text.length ? [...text.slice(at + term.length)][0] : undefined;
    if (before !== undefined) left.push(before);
    if (after !== undefined) right.push(after);
    from = at + term.length;
  }
  return { left, right };
}

export function isLaughter(text: string): boolean {
  return /(?:哈{2,}|笑死|草|6{3,}|绷不住|乐|hhh|233)/i.test(text);
}

/** 词典情绪：命中加分/减分，笑声略加，夹到 -1~1。 */
export function sentimentScore(text: string): number {
  let score = 0;
  for (const word of POSITIVE) if (text.includes(word)) score += 0.25;
  for (const word of NEGATIVE) if (text.includes(word)) score -= 0.3;
  if (isLaughter(text)) score += 0.1;
  return Math.max(-1, Math.min(1, score));
}

/** 表情 token：只认 Unicode 表情，不做图片识别。 */
export function emojiTokens(text: string): string[] {
  return [...String(text ?? '').matchAll(EMOJI_RE)].map((match) => match[0]);
}

/** 附件 token：有图片附件就是贴纸，不读字节、不做 OCR。 */
export function stickerTokens(blobs: readonly unknown[] | undefined): string[] {
  if (blobs === undefined) return [];
  const out: string[] = [];
  for (const blob of blobs) {
    if (typeof blob !== 'object' || blob === null) continue;
    const mime = (blob as { mime?: unknown }).mime;
    if (typeof mime === 'string' && /^image\//i.test(mime)) out.push('[表情包]');
  }
  return out;
}

/** 把一组 token 折成计数表。 */
export function countTokens(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/**
 * TF-IDF：给每个文档一组 token，返回每篇文档的 top 词。
 * 只用本地计数，不调模型；同分按码点排序，结果确定。
 */
export function tfidfTop(
  docs: ReadonlyArray<readonly string[]>,
  index: number,
  k: number,
): Array<{ word: string; score: number }> {
  const target = docs[index];
  if (target === undefined) return [];
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const word of new Set(doc)) df.set(word, (df.get(word) ?? 0) + 1);
  }
  const tf = countTokens(target);
  const total = Math.max(1, target.length);
  const scored: Array<{ word: string; score: number }> = [];
  for (const [word, count] of tf) {
    const idf = Math.log2((docs.length + 1) / ((df.get(word) ?? 0) + 1)) + 1;
    scored.push({ word, score: (count / total) * idf });
  }
  scored.sort((a, b) => b.score - a.score || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  return scored.slice(0, k);
}

/**
 * 点互信息：log2(P(ab) / (P(a)P(b)))。
 * 计数为零或总数不为正时返回 0（没有证据就是没有证据）。
 */
export function pmi(countA: number, countB: number, countAB: number, total: number): number {
  if (countA <= 0 || countB <= 0 || countAB <= 0 || total <= 0) return 0;
  const pAB = countAB / total;
  const pA = countA / total;
  const pB = countB / total;
  return Math.max(0, Math.log2(pAB / (pA * pB)));
}

/** 左右邻接分布里取熵较保守的一侧：两边都得像边界才算新词。 */
export function boundaryEntropy(left: Record<string, number>, right: Record<string, number>): number {
  return Math.min(entropy(Object.values(left)), entropy(Object.values(right)));
}

/** 邻接计数加一项；超过上限时只保留计数最高的那些（同分按码点）。 */
export function foldNeighbor(map: Record<string, number>, token: string | undefined): void {
  if (token === undefined || token === '') return;
  map[token] = (map[token] ?? 0) + 1;
  const keys = Object.keys(map);
  if (keys.length <= SOCIAL_MAX_NEIGHBORS) return;
  keys.sort((a, b) => (map[b] ?? 0) - (map[a] ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys.slice(SOCIAL_MAX_NEIGHBORS)) delete map[key];
}

export function freshStyle(): StyleFingerprint {
  return {
    messages: 0,
    avgChars: 0,
    shortRatio: 0,
    questionRatio: 0,
    exclaimRatio: 0,
    ellipsisRatio: 0,
    noPunctRatio: 0,
    emojiRatio: 0,
    stickerRatio: 0,
    kaomojiRatio: 0,
    latinRatio: 0,
    repeatRatio: 0,
    activeHours: Array.from({ length: 24 }, () => 0),
    medianGapSec: 0,
  };
}

function foldRatio(current: number, flag: boolean, n: number): number {
  return current + ((flag ? 1 : 0) - current) / Math.max(1, n);
}

/** 把一条消息折进风格指纹（原地更新）。 */
export function foldStyle(
  style: StyleFingerprint,
  input: { text: string; at: number; gapSec: number; hasSticker: boolean; hour?: number },
): void {
  const text = input.text;
  const n = style.messages + 1;
  const len = [...text].length;
  style.avgChars += (len - style.avgChars) / n;
  style.shortRatio = foldRatio(style.shortRatio, len <= 12, n);
  style.questionRatio = foldRatio(style.questionRatio, /[?？]|吗|呢|怎么|为什么/.test(text), n);
  style.exclaimRatio = foldRatio(style.exclaimRatio, /[!！]/.test(text), n);
  style.ellipsisRatio = foldRatio(style.ellipsisRatio, /…|\.\.\./.test(text), n);
  style.noPunctRatio = foldRatio(style.noPunctRatio, !/[。！？!?.,，、~～…]$/.test(text), n);
  style.emojiRatio = foldRatio(style.emojiRatio, emojiTokens(text).length > 0, n);
  style.stickerRatio = foldRatio(style.stickerRatio, input.hasSticker, n);
  style.kaomojiRatio = foldRatio(style.kaomojiRatio, KAOMOJI_RE.test(text), n);
  style.latinRatio = foldRatio(style.latinRatio, /[A-Za-z]/.test(text), n);
  style.repeatRatio = foldRatio(style.repeatRatio, /(.)\1{2,}/.test(text), n);
  // 小时桶由调用方按宿主时区算好传入；不在这里用进程本地时区（单测与部署可能不同）。
  const hour = input.hour ?? new Date(input.at).getUTCHours();
  style.activeHours[((hour % 24) + 24) % 24] += 1;
  if (input.gapSec > 0 && input.gapSec < 86_400) {
    style.medianGapSec = style.medianGapSec > 0 ? style.medianGapSec * 0.8 + input.gapSec * 0.2 : input.gapSec;
  }
  style.messages = n;
}

/** 表达建议：短、可读、不含原始数值。 */
export function styleHintOf(style: StyleFingerprint): string {
  const hints: string[] = [];
  if (style.avgChars > 0) {
    hints.push(style.avgChars <= 12 ? '短句为主' : style.avgChars > 40 ? '能读长段' : '句子长短适中');
  }
  if (style.noPunctRatio > 0.5) hints.push('少打句号');
  if (style.emojiRatio > 0.15) hints.push('可以带表情');
  if (style.stickerRatio > 0.1) hints.push('爱发表情包');
  if (style.questionRatio > 0.2) hints.push('爱反问');
  if (style.latinRatio > 0.2) hints.push('中英混说');
  return hints.join('、');
}

/** 群语域：样本少时只说样本少，不硬贴标签。 */
export function registerOf(style: StyleFingerprint, messages: number): string {
  if (messages < 10) return '样本还少';
  const parts: string[] = [];
  parts.push(style.avgChars <= 15 ? '短快刷屏' : style.avgChars > 45 ? '长文讨论' : '中短句');
  if (style.emojiRatio > 0.15) parts.push('表情多');
  if (style.stickerRatio > 0.1) parts.push('表情包多');
  if (style.questionRatio > 0.2) parts.push('爱互相追问');
  if (style.noPunctRatio > 0.6) parts.push('不讲究标点');
  return parts.join('、');
}

/** 话题标签：取最有信息量的词，最多 6 字。只分词一次。 */
export function topicLabelOf(text: string): string {
  const tokens = tokenizeSocial(text);
  const words = tokens.filter((word) => word.length >= 2);
  return (words[0] ?? tokens[0] ?? '').slice(0, SOCIAL_TOPIC_LABEL_MAX);
}

/** 杰卡德相似度：话题合并与去重用。 */
export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const item of setA) if (setB.has(item)) inter += 1;
  return inter / (setA.size + setB.size - inter);
}
