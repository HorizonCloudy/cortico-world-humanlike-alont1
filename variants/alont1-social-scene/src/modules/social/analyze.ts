/**
 * 社交语义的纯函数：风格指纹、情绪、词条抽取、画像摘要、可见特质。
 * 全部零模型调用，单测直接引用。
 */
import { emojiTags } from '../memory/image.ts'
import type { PersonProfile, RelationshipView, StyleFingerprint, Trait } from './types.ts'

const SEGMENTER: Intl.Segmenter | null = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null

const STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '这个', '那个',
  '就', '也', '都', '和', '与', '跟', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '嘛', '呗', '啦',
  '一个', '一下', '什么', '怎么', '还是', '但是', '然后', '因为', '所以', '如果', '已经', '可以', '没有',
  '不是', '就是', '这样', '那样', '现在', '时候', '自己', '觉得', '知道', '真的', '有点', '一点', '不是吧',
])

const POSITIVE = ['开心', '喜欢', '谢谢', '可爱', '厉害', '哈哈', '笑死', '好耶', '棒', '爱', '舒服', '顺利', '牛', '强', '赞', '6']
const NEGATIVE = ['难过', '烦', '讨厌', '生气', '崩溃', '哭', '累', '压力', '失望', '吵架', '滚', '气死', '无语', '服了', '麻了']

const KAOMOJI_RE = /[（(][^）)]{0,12}[）)]|orz|OTZ|qwq|QAQ|T_T/i

export function isLaughter(text: string): boolean {
  return /(?:哈{2,}|笑死|草|6{3,}|绷不住|乐|hhh|233)/i.test(text)
}

export function sentimentScore(text: string): number {
  let score = 0
  for (const word of POSITIVE) if (text.includes(word)) score += 0.25
  for (const word of NEGATIVE) if (text.includes(word)) score -= 0.3
  if (isLaughter(text)) score += 0.1
  return Math.max(-1, Math.min(1, score))
}

/** 分词后保留有信息量的 token。 */
export function tokenizeSocial(text: string): string[] {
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

/**
 * 候选新词：连续 CJK 串的 2~4 字 n-gram + 2~8 位拉丁词。
 * 只做候选，真正的门槛靠重复次数与群特异性。
 */
export function extractTerms(text: string): string[] {
  const out = new Set<string>()
  const clean = String(text ?? '')
  // 直接按原文的连续汉字段切，避免分词把「绿皮科技」拆成两个词后丢掉 4-gram。
  for (const match of clean.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0]
    for (let n = 2; n <= Math.min(4, run.length); n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) out.add(run.slice(i, i + n))
    }
  }
  for (const token of tokenizeSocial(clean)) {
    if (/^[a-z]{2,8}$/.test(token)) out.add(token)
  }
  return [...out]
}

export function weekKey(ts: number): string {
  const date = new Date(ts)
  const day = Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86_400_000)
  return `${date.getUTCFullYear()}-W${String(Math.floor(day / 7) + 1).padStart(2, '0')}`
}

export function freshStyle(): StyleFingerprint {
  return {
    messages: 0, avgChars: 0, shortRatio: 0, questionRatio: 0, exclaimRatio: 0, ellipsisRatio: 0,
    noPunctRatio: 0, emojiRatio: 0, stickerRatio: 0, kaomojiRatio: 0, latinRatio: 0, repeatRatio: 0,
    activeHours: Array.from({ length: 24 }, () => 0), medianGapSec: 0,
  }
}

function foldRatio(current: number, flag: boolean, n: number): number {
  return current + ((flag ? 1 : 0) - current) / Math.max(1, n)
}

/** 把一条消息折进风格指纹（原地更新）。 */
export function foldStyle(style: StyleFingerprint, input: { text: string; at: number; gapSec: number; hasSticker: boolean }): void {
  const text = input.text
  const n = style.messages + 1
  const len = [...text].length
  style.avgChars += (len - style.avgChars) / n
  style.shortRatio = foldRatio(style.shortRatio, len <= 12, n)
  style.questionRatio = foldRatio(style.questionRatio, /[?？]|吗|呢|怎么|为什么/.test(text), n)
  style.exclaimRatio = foldRatio(style.exclaimRatio, /[!！]/.test(text), n)
  style.ellipsisRatio = foldRatio(style.ellipsisRatio, /…|\.\.\./.test(text), n)
  style.noPunctRatio = foldRatio(style.noPunctRatio, !/[。！？!?.,，、~～…]$/.test(text), n)
  style.emojiRatio = foldRatio(style.emojiRatio, emojiTags(text).length > 0, n)
  style.stickerRatio = foldRatio(style.stickerRatio, input.hasSticker, n)
  style.kaomojiRatio = foldRatio(style.kaomojiRatio, KAOMOJI_RE.test(text), n)
  style.latinRatio = foldRatio(style.latinRatio, /[A-Za-z]/.test(text), n)
  style.repeatRatio = foldRatio(style.repeatRatio, /(.)\1{2,}/.test(text), n)
  style.activeHours[new Date(input.at).getHours()]! += 1
  if (input.gapSec > 0 && input.gapSec < 86_400) {
    style.medianGapSec = style.medianGapSec ? style.medianGapSec * 0.8 + input.gapSec * 0.2 : input.gapSec
  }
  style.messages = n
}

export function freshRelationship(): RelationshipView {
  return { role: '群友', intimacy: 0.1, trust: 0.5, reciprocity: 0.5, initiativeRatio: 0.5, conflict: 0, sharedTopics: 0, unresolved: 0 }
}

/** 一条消息对关系标量的影响；全部是可解释的 EMA。 */
export function foldRelationship(rel: RelationshipView, input: { text: string; gapSec: number; alternated: boolean }): void {
  const sentiment = sentimentScore(input.text)
  rel.intimacy = clamp01(rel.intimacy * 0.995 + 0.005 * (sentiment > 0 ? 1 : 0.4))
  rel.trust = clamp01(rel.trust + sentiment * 0.01)
  rel.reciprocity = clamp01(rel.reciprocity * 0.98 + (input.alternated ? 0.02 : 0))
  rel.initiativeRatio = clamp01(rel.initiativeRatio * 0.98 + (input.gapSec > 600 ? 0.02 : 0))
  rel.conflict = clamp01(rel.conflict * 0.99 + (sentiment < -0.3 ? 0.02 : 0))
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
}

export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let inter = 0
  for (const item of setA) if (setB.has(item)) inter += 1
  return inter / (setA.size + setB.size - inter)
}

/** 可观察的表达特质；不用 MBTI 这类标签。 */
export function traitsOf(person: PersonProfile): Trait[] {
  const traits: Trait[] = []
  const add = (key: string, label: string, hit: boolean, evidence: number): void => {
    if (hit) traits.push({ key, label, confidence: Math.min(1, Math.round(evidence * 100) / 100), evidence: person.msgCount })
  }
  const n = Math.max(1, person.style.messages)
  const confidence = Math.min(1, n / 50)
  add('chatty', '话密', person.style.avgChars > 40, confidence)
  add('terse', '短脆', person.style.avgChars > 0 && person.style.avgChars <= 12, confidence)
  add('curious', '爱问', person.style.questionRatio > 0.2, confidence)
  add('expressive', '情绪外露', person.style.exclaimRatio > 0.2 || person.style.emojiRatio > 0.2, confidence)
  add('sticker', '爱发表情', person.style.stickerRatio > 0.1, confidence)
  add('nightowl', '夜猫子', person.style.activeHours.slice(0, 6).reduce((a, b) => a + b, 0) > n * 0.3, confidence)
  add('burst', '连发型', person.style.medianGapSec > 0 && person.style.medianGapSec < 20, confidence)
  add('careful', '打字认真', person.style.noPunctRatio < 0.3, confidence)
  add('latin', '中英混说', person.style.latinRatio > 0.2, confidence)
  return traits
}

/** 一句话画像：模板合成，带「印象」限定，不写成事实。 */
export function summarizePerson(person: PersonProfile): string {
  const traits = person.traits.slice(0, 4).map((trait) => trait.label)
  const topics = person.topics.slice(0, 3).map((topic) => topic.label)
  const bits = [
    `${person.displayNames[0] || person.id}`,
    `聊过 ${person.msgCount} 句`,
    traits.length ? `印象是${traits.join('、')}` : '',
    topics.length ? `常在意的：${topics.join('、')}` : '',
    person.taboo.length ? `别碰：${person.taboo.slice(0, 3).join('、')}` : '',
  ].filter(Boolean)
  return `${bits.join('；')}。（印象，不一定准）`
}

/** 给提示词用的表达建议：短、可读、不含原始数值。 */
export function styleHintOf(person: PersonProfile): string {
  const hints: string[] = []
  if (person.style.avgChars > 0) hints.push(person.style.avgChars <= 12 ? '短句为主' : person.style.avgChars > 40 ? '能读长段' : '句子长短适中')
  if (person.style.noPunctRatio > 0.5) hints.push('少打句号')
  if (person.style.emojiRatio > 0.15) hints.push('可以带表情')
  if (person.style.stickerRatio > 0.1) hints.push('爱发表情包')
  if (person.style.questionRatio > 0.2) hints.push('爱反问')
  if (person.style.latinRatio > 0.2) hints.push('中英混说')
  return hints.join('、')
}

export function registerOf(group: { style: StyleFingerprint; msgCount: number }): string {
  const style = group.style
  if (style.messages < 10) return '样本还少'
  const parts: string[] = []
  parts.push(style.avgChars <= 15 ? '短快刷屏' : style.avgChars > 45 ? '长文讨论' : '中短句')
  if (style.emojiRatio > 0.15) parts.push('表情多')
  if (style.stickerRatio > 0.1) parts.push('表情包多')
  if (style.questionRatio > 0.2) parts.push('爱互相追问')
  if (style.noPunctRatio > 0.6) parts.push('不讲究标点')
  return parts.join('、')
}

/** 话题标签：取最有信息量的词，最多 6 字。 */
export function topicLabelOf(text: string): string {
  const words = tokenizeSocial(text).filter((word) => word.length >= 2)
  return (words[0] ?? tokenizeSocial(text)[0] ?? '').slice(0, 6)
}
