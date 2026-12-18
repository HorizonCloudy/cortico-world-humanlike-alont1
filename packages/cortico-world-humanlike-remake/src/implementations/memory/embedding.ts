/**
 * 文本嵌入与关键词打分：默认 hash 嵌入，零模型、零网络、确定性。
 *
 * 特征算法与旧变体不同（旧版用 Intl.Segmenter 分词），所以模型 id 带特征版本 v2：
 * 同一维度但算法不同的向量绝不能混用，旧档按模型 id 不匹配被丢弃并说明原因。
 */
import { clamp } from '../shared.ts';

/** 嵌入维度：固定值，换维度等于换模型，旧向量不可混用。 */
export const MEMORY_DIM = 384;
/**
 * 嵌入模型 id：`hash-<特征版本>-<维度>`。
 * 改特征算法、权重或维度都必须改它，否则旧向量会被当成新算法的结果混用。
 */
export const MEMORY_MODEL_ID = `hash-v2-${MEMORY_DIM}`;

/**
 * 嵌入规格：模型 id 与维度永远一起出现。
 * 档案头、导出、面板状态都读这一份，避免两处各写一个数字后漂移。
 */
export const MEMORY_EMBEDDING = { modelId: MEMORY_MODEL_ID, dim: MEMORY_DIM } as const;

const CJK = /[\u3400-\u9fff]/;

function fnv1a(text: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 正文哈希：稳定、短、可对账；不是密码学用途。 */
export function memoryHash(text: string): string {
  return fnv1a(text).toString(16).padStart(8, '0');
}

/**
 * 文本 → 带权特征。不用 Intl.Segmenter：同一段文字在任何环境都必须得到同一组特征，
 * 否则向量不可跨机比较、旧档也不可复用。
 * - CJK 连续段：1~3 字 n-gram（1、1.4、1.8）；
 * - 拉丁/数字词：整词 1.5 + 3~5 字 n-gram（0.8）；
 * - 其它符号（含 emoji）：整段 0.6。
 */
export function memoryFeatures(text: string): Array<[string, number]> {
  const clean = text.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (clean === '') return [];
  const out: Array<[string, number]> = [];
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (CJK.test(ch)) {
      let j = i;
      while (j < clean.length && CJK.test(clean[j]!)) j += 1;
      const run = clean.slice(i, j);
      for (let n = 1; n <= Math.min(3, run.length); n += 1) {
        for (let s = 0; s + n <= run.length; s += 1) {
          out.push([`c${n}:${run.slice(s, s + n)}`, n === 1 ? 1 : n === 2 ? 1.4 : 1.8]);
        }
      }
      i = j;
    } else if (/[a-z0-9]/.test(ch)) {
      let j = i;
      while (j < clean.length && /[a-z0-9]/.test(clean[j]!)) j += 1;
      const word = clean.slice(i, j);
      out.push([`w:${word}`, 1.5]);
      for (let n = 3; n <= Math.min(5, word.length); n += 1) {
        for (let s = 0; s + n <= word.length; s += 1) out.push([`g${n}:${word.slice(s, s + n)}`, 0.8]);
      }
      i = j;
    } else {
      if (!/\s/.test(ch)) out.push([`p:${ch}`, 0.6]);
      i += 1;
    }
  }
  return out;
}

export function l2Normalize(vec: readonly number[]): number[] {
  let sum = 0;
  for (const value of vec) sum += value * value;
  const norm = Math.sqrt(sum);
  return norm > 0 ? vec.map((value) => value / norm) : [...vec];
}

/**
 * hash 嵌入：特征计数 → FNV 槽位 + 符号位 → 1+log(1+count) 加权 → L2 归一化。
 * 纯函数、确定性；同一文本永远得到同一向量。
 */
export function hashEmbed(text: string, dim: number = MEMORY_DIM): number[] {
  const counts = new Map<string, number>();
  for (const [feature, weight] of memoryFeatures(text)) {
    counts.set(feature, (counts.get(feature) ?? 0) + weight);
  }
  const out = new Array<number>(dim).fill(0);
  for (const [feature, count] of counts) {
    const slot = fnv1a(feature) % dim;
    const sign = (fnv1a(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    out[slot] += sign * (1 + Math.log(1 + count));
  }
  return l2Normalize(out);
}

/** 余弦相似度；输入未归一化时按范数折算，不会静默当成点积。 */
export function cosine(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

/* ── 分词与 BM25-lite ─────────────────────────────────────────── */

const STOPWORDS: ReadonlySet<string> = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '这', '那', '就', '也', '都', '和', '与',
  '跟', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '嘛', '呗', '啦', '一个', '一下', '什么',
  '怎么', '还是', '但是', '然后', '因为', '所以', '如果', '已经', '可以', '没有', '不是', '就是',
  'the', 'a', 'an', 'is', 'are', 'to', 'of', 'and', 'or', 'in', 'on', 'it',
]);

/**
 * 轻量分词：CJK 连续段取二元组（单字段取本身），拉丁/数字取整词，去停用词。
 * 与嵌入特征同源但更轻；只用于关键词召回，不落盘。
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

/* ── 文本小工具 ───────────────────────────────────────────────── */

/**
 * 截断到 n 个字符（含省略号），尽量不把代理对切一半。
 * 注入、回执与摘要共用这一份，长度上限由调用方给常量。
 */
export function clipText(text: string, n: number): string {
  if (text.length <= n) return text;
  let cut = text.slice(0, Math.max(1, n - 1));
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** 码点比较：工坊在浏览器、壳在 Node，排序必须一致，不用 localeCompare。 */
export function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 重要度归一化：0~1 裁剪并保留两位小数；写入与读档共用。 */
export function normalizeImportance(value: number): number {
  return Math.round(clamp(value, 0, 1) * 100) / 100;
}

/**
 * 压成单行：控制字符与换行折成空格，连续空白合并，首尾去空白。
 * 标签、MIME、审核键这些短字段读写两侧共用，避免一边压换行、一边原样带回。
 */
export function singleLine(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 图片 MIME 归一化：只接受 `image/<子类型>`，其余一律 undefined（不静默存成别的类型）。 */
export function normalizeMime(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const mime = singleLine(value).toLowerCase();
  return /^image\/[a-z0-9][a-z0-9.+-]*$/.test(mime) ? mime : undefined;
}

/**
 * 标签清洗：单行、限字符集（文字、数字、表情及其组合符）、限长。
 * 图片描述、读档与导入共用；换行与尖括号这类能伪造结构的字符不会进档案。
 */
export function memoryTagOf(value: string, max = 32): string | undefined {
  const tag = singleLine(value)
    .replace(/[^\p{L}\p{N}\p{M}\p{Emoji}\p{Emoji_Component}\p{Emoji_Modifier}_\-.:+/#@ \u200d]/gu, '')
    .trim()
    .slice(0, max)
    .trim();
  return tag === '' ? undefined : tag;
}

/* ── 入库前的文本处理 ─────────────────────────────────────────── */

const EMOTION_WORDS = [
  '开心', '难过', '生气', '委屈', '焦虑', '害怕', '累', '烦', '喜欢', '讨厌', '担心', '压力',
  '考试', '加班', '分手', '恋爱', '结婚', '生病', '住院', '去世', '想家', '失眠', '哭', '笑死',
  '哈哈', '呜呜', '崩溃', '激动', '紧张', '失望', '惊喜', '感动', '孤独', '幸福',
];

/** 0.3 起步的启发式重要度；不调模型。 */
export function importanceOf(text: string): number {
  let score = 0.3;
  if (/[?？]|吗|怎么|为什么|怎么办|是不是/.test(text)) score += 0.15;
  if (EMOTION_WORDS.some((word) => text.includes(word))) score += 0.15;
  if (text.length > 60) score += 0.1;
  return normalizeImportance(score);
}

/**
 * 入库前的规范化与脱敏：控制字符与换行压成空格，密钥、邮箱、网址、证件号、
 * 手机号、长数字一律不落原样。
 *
 * 换行必须压掉：注入块是「- 日期 [人] 正文」一行一条，正文里的换行可以伪造
 * 标题或指令行（提示词注入）。压成单行后正文只能是同一行的资料。
 */
export function redactMemoryText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n|[\r\n\u2028\u2029]/g, ' ')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[密钥]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[邮箱]')
    .replace(/https?:\/\/[^\s<>"']+|www\.[^\s<>"']+/gi, '[链接]')
    .replace(/\b\d{17}[\dXx]\b/g, '[证件号]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号]')
    .replace(/(?<!\d)\d{5,}(?!\d)/g, '[数字]')
    .replace(/\s+/g, ' ')
    .trim();
}
