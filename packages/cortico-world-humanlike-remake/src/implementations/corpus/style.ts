/**
 * 口风统计：纯函数，零模型、零联网。
 *
 * 只产出派生值（句长、标点比例、语气词、口头语、emoji、用字多样度），
 * 不回传任何原文。梗词挖掘在 terms.ts，两者分开。
 */
import type { TermCount } from './terms.ts';

/* ── 口风统计 ────────────────────────────────────────────────── */

/** 句尾语气词闭集：只数这些，不猜。 */
export const TAIL_WORDS = ['吧', '呀', '啊', '哈', '呢', '哦', '啦', '呗', '哒', '嘛', '喽', '哇', '诶', '欸'] as const;
/** 口头语闭集：只数这些（多字词按子串出现计）。 */
export const FILLER_WORDS = ['嗯', '呃', '那个', '就是', '其实', '反正', '然后', '嘛', '呗', '大概', '可能', '觉得'] as const;

export interface CorpusStyleStats {
  readonly docs: number;
  readonly chars: number;
  readonly sentences: number;
  readonly avgSentenceLen: number;
  readonly medianSentenceLen: number;
  readonly shortRatio: number;
  readonly longRatio: number;
  readonly noEndRatio: number;
  readonly questionRatio: number;
  readonly exclaimRatio: number;
  readonly ellipsisRatio: number;
  readonly waveRatio: number;
  readonly commaPerSentence: number;
  readonly emojiPer100: number;
  readonly uniqueCharRatio: number;
  readonly tails: readonly TermCount[];
  readonly fillers: readonly TermCount[];
}

interface Sentence {
  readonly text: string;
  readonly ended: boolean;
}

/** 按句末标点与换行断句；保留「有没有句末标点」这一事实。 */
function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  for (const line of text.split(/\n+/)) {
    let rest = line;
    while (rest !== '') {
      const match = /[。！？!?…]+/.exec(rest);
      if (match === null) {
        const tail = rest.trim();
        if (tail !== '') out.push({ text: tail, ended: false });
        break;
      }
      const end = match.index + match[0].length;
      const piece = rest.slice(0, end).trim();
      if (piece !== '') out.push({ text: piece, ended: true });
      rest = rest.slice(end);
    }
  }
  return out;
}

const codePoints = (text: string): number => [...text].length;
const round1 = (value: number): number => Math.round(value * 10) / 10;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : round2(part / whole));

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : round1((sorted[middle - 1]! + sorted[middle]!) / 2);
}

/** 统计一段（或多段）文本的派生值；空输入返回全零。 */
export function styleStatsOf(texts: readonly string[]): CorpusStyleStats {
  const joined = texts.join('\n');
  const sentences = sentencesOf(joined);
  const lengths = sentences.map((sentence) => codePoints(sentence.text));
  const totalLen = lengths.reduce((sum, value) => sum + value, 0);
  const chars = codePoints(joined);
  const countOf = (pattern: RegExp): number => (joined.match(pattern) ?? []).length;

  const tailCounts = new Map<string, number>();
  for (const sentence of sentences) {
    // 句子留着句末标点：先剥掉标点与收尾引号，否则「好吧。」永远算不出语气词。
    const body = sentence.text.replace(/[。！？!?…~～"'”’」』）).]+$/u, '');
    const last = [...body].at(-1) ?? '';
    if ((TAIL_WORDS as readonly string[]).includes(last)) {
      tailCounts.set(last, (tailCounts.get(last) ?? 0) + 1);
    }
  }
  const fillerCounts = new Map<string, number>();
  for (const word of FILLER_WORDS) {
    let index = joined.indexOf(word);
    let count = 0;
    while (index >= 0) {
      count += 1;
      index = joined.indexOf(word, index + word.length);
    }
    if (count > 0) fillerCounts.set(word, count);
  }
  const ranked = (map: Map<string, number>): TermCount[] =>
    [...map.entries()]
      .map(([word, count]) => ({ word, count }))
      .sort((a, b) => b.count - a.count || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));

  const unique = new Set([...joined]).size;
  return {
    docs: texts.length,
    chars,
    sentences: sentences.length,
    avgSentenceLen: sentences.length === 0 ? 0 : round1(totalLen / sentences.length),
    medianSentenceLen: median(lengths),
    shortRatio: ratio(lengths.filter((value) => value <= 10).length, lengths.length),
    longRatio: ratio(lengths.filter((value) => value >= 40).length, lengths.length),
    noEndRatio: ratio(sentences.filter((sentence) => !sentence.ended).length, sentences.length),
    questionRatio: ratio(sentences.filter((sentence) => /[？?]/.test(sentence.text)).length, sentences.length),
    exclaimRatio: ratio(sentences.filter((sentence) => /[！!]/.test(sentence.text)).length, sentences.length),
    // 与其它比例同口径：数「含这个记号的句子」，不数字符，免得出现 200%。
    ellipsisRatio: ratio(
      sentences.filter((sentence) => /…|\.\.\./.test(sentence.text)).length,
      sentences.length,
    ),
    waveRatio: ratio(
      sentences.filter((sentence) => /[～~]/.test(sentence.text)).length,
      sentences.length,
    ),
    commaPerSentence: sentences.length === 0 ? 0 : round2(countOf(/[，,]/g) / sentences.length),
    emojiPer100: chars === 0 ? 0 : round1((countOf(/\p{Extended_Pictographic}/gu) / chars) * 100),
    uniqueCharRatio: ratio(unique, Math.max(1, chars)),
    tails: ranked(tailCounts),
    fillers: ranked(fillerCounts),
  };
}

const percent = (value: number): string => `${Math.round(value * 100)}%`;

const wordList = (items: readonly TermCount[]): string =>
  items.length === 0 ? '（没有）' : items.map((item) => `${item.word}×${item.count}`).join('、');

/** 统计回执：只有标签与数字，没有任何原文。 */
export function renderStats(stats: CorpusStyleStats): string {
  if (stats.docs === 0) return '没有可统计的段落：先导入语料，或换一个来源。';
  return [
    `派生统计（${stats.docs} 段、${stats.chars} 字；只给数字，不回原文）：`,
    `- 句子 ${stats.sentences} 句，平均句长 ${stats.avgSentenceLen} 字，中位 ${stats.medianSentenceLen} 字`,
    `- 短句（≤10 字）${percent(stats.shortRatio)}，长句（≥40 字）${percent(stats.longRatio)}，无句末标点 ${percent(stats.noEndRatio)}`,
    `- 问句 ${percent(stats.questionRatio)}，感叹 ${percent(stats.exclaimRatio)}，省略号 ${percent(stats.ellipsisRatio)}，波浪号 ${percent(stats.waveRatio)}`,
    `- 每句逗号 ${stats.commaPerSentence} 个，每百字 emoji ${stats.emojiPer100} 个，用字不重复率 ${percent(stats.uniqueCharRatio)}`,
    `- 句尾语气词：${wordList(stats.tails)}`,
    `- 口头语：${wordList(stats.fillers)}`,
  ].join('\n');
}
