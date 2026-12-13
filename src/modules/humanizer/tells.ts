/**
 * AI 腔「指纹」检测：把可数、可解释的表层特征列成固定清单。
 *
 * 不是判定「这段是不是 AI 写的」——没有人能可靠判定。它只回答：
 * 这段文字里出现了哪些常见的套路，各几次，节奏是否过于均匀。
 * 结果用于按模型累积画像、给提示词一行建议，以及发送前自检。
 */

export interface TellDef {
  key: string
  label: string
  /** 给模型看的正向改法，一句话。 */
  tip: string
  re: RegExp
}

export const TELLS: readonly TellDef[] = [
  { key: 'dash', label: '破折号', tip: '破折号换成逗号或直接断句', re: /——/g },
  { key: 'parallel', label: '对称否定句', tip: '「不是 A 而是 B」能直陈就直陈，一段最多一次', re: /不是[^。！？\n]{1,14}而是|并非[^。！？\n]{1,14}而是|不仅[^。！？\n]{1,14}更/g },
  { key: 'list', label: '序号清单', tip: '日常聊天不用 1./首先，连着说', re: /(?:^|[。！？\n；;])\s*(?:1[.、]|①|首先[，,、]|第一[，,、])/g },
  { key: 'closer', label: '总结升华', tip: '说完就停，不补总结和祝福', re: /总而言之|总的来说|综上|说到底|归根结底|未来可期|温柔以待|愿你/g },
  { key: 'sycophant', label: '客服/奉承腔', tip: '别道歉别客套，直接说事', re: /希望对你有帮助|希望这能帮到你|如果你需要|需要我[^。！？\n]{0,8}吗|我理解你的感受|非常抱歉/g },
  { key: 'corporate', label: '大词/黑话', tip: '换成具体动作和数字', re: /赋能|闭环|底层逻辑|显著提升|无缝|抓手|颗粒度|对齐一下|组合拳/g },
  { key: 'hedge', label: '模糊限定', tip: '要么确定地说，要么直接说不确定', re: /某种程度上|在某种意义上|或许|也许|大概|可能吧/g },
  { key: 'bracket', label: '括号旁注', tip: '括号里的解释并进句子或删掉', re: /[（(][^）)\n]{2,18}[）)]\s*$/gm },
  { key: 'heading', label: '加粗小标题', tip: '聊天里不用加粗标题和 Markdown 结构', re: /(?:^|\n)#{1,3}\s|\*\*[^*\n]{2,20}\*\*/g },
  { key: 'preamble', label: '说话前摇', tip: '别预告怎么说，直接开口', re: /^(?:我回你一句短的|简单说|直说吧|重说|那我也认真说)[:：。]/gm },
  { key: 'oneWord', label: '单词独句', tip: '短句并进邻句或补主语', re: /(?:^|[。！？])[\u4e00-\u9fff]{1,2}[。！？]/g },
  { key: 'questionEnd', label: '句尾反问', tip: '不是每条都要反问收尾', re: /[吗呢吧][?？]?\s*$/gm },
  { key: 'exclaim', label: '感叹号', tip: '一个就够，别连用', re: /！/g },
  { key: 'latinAdverb', label: '夹英文副词', tip: '日常聊天用中文说', re: /\b(?:actually|basically|literally|overnight|anyway)\b/gi },
  { key: 'colonParen', label: '冒号加括号', tip: '拆成正常句子', re: /[：:]\s*[（(]/g },
  { key: 'emoji', label: '表情符号', tip: '一段最多一个', re: /\p{Extended_Pictographic}/gu },
]

export interface TellHit {
  key: string
  label: string
  count: number
}

export interface TextAnalysis {
  chars: number
  sentences: number
  avgSentence: number
  /** 句长方差 / 均值：越低越像“句式统一的机器文”。 */
  burstiness: number
  tells: TellHit[]
}

export function analyzeText(text: string): TextAnalysis {
  const clean = String(text ?? '').trim()
  const tells: TellHit[] = []
  for (const def of TELLS) {
    const count = (clean.match(def.re) ?? []).length
    if (count) tells.push({ key: def.key, label: def.label, count })
  }
  const sentenceLens = clean
    .split(/[。！？!?.\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => [...part].length)
  const avg = sentenceLens.length ? sentenceLens.reduce((a, b) => a + b, 0) / sentenceLens.length : 0
  const variance = sentenceLens.length
    ? sentenceLens.reduce((sum, len) => sum + (len - avg) ** 2, 0) / sentenceLens.length
    : 0
  return {
    chars: [...clean].length,
    sentences: sentenceLens.length,
    avgSentence: Math.round(avg * 10) / 10,
    burstiness: avg > 0 ? Math.round((Math.sqrt(variance) / avg) * 100) / 100 : 0,
    tells,
  }
}

/** 人话版一行摘要：毛病 + 节奏。 */
export function describeAnalysis(analysis: TextAnalysis): string {
  const tells = analysis.tells.length
    ? analysis.tells.map((hit) => `${hit.label}×${hit.count}`).join('、')
    : '没有命中常见套路'
  const rhythm = analysis.sentences >= 2
    ? analysis.burstiness < 0.35 ? '句式偏均匀' : '节奏正常'
    : '句子太少，看不出节奏'
  return `${analysis.chars} 字，均句 ${analysis.avgSentence} 字；${tells}；${rhythm}。`
}
