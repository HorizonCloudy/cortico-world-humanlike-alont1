/**
 * AI 腔「指纹」：16 类可数、可解释的表层特征。
 *
 * 不是判定「这段是不是 AI 写的」——没有人能可靠判定。它只回答：
 * 这段文字里出现了哪些常见的套路，各几次，句子长短是不是过于均匀。
 * 结果用于按模型家族累积档案、给提示词一行校准，以及面板展示。
 *
 * 16 类与产品清单一一对应（顺序就是档案里的固定顺序，不随输入变化）：
 * 过度排比、三连列表、空洞总结句、套话引导、过度礼貌、每段都总结、破折号连发、
 * 夸张形容词堆叠、emoji 规律、服务性反问结尾、重复开头、过度 hedge、
 * 机械连接词、句长均匀、名词化负载、模板化收尾。
 *
 * 只看表层、只在本地：不调模型、不联网、不读别人的话。
 */

export const TELL_KEYS = [
  'parallel',
  'triple_list',
  'empty_summary',
  'boilerplate',
  'over_polite',
  'paragraph_summary',
  'dash_chain',
  'hype_adjectives',
  'emoji_pattern',
  'service_question',
  'repeated_opening',
  'over_hedge',
  'mechanical_connector',
  'uniform_sentences',
  'nominalization',
  'templated_closing',
] as const;

export type TellKey = (typeof TELL_KEYS)[number];

export interface TellDef {
  readonly key: TellKey;
  /** 短名：一行校准提示里用它（「少用三连列表…」）。 */
  readonly label: string;
  /** 给模型看的正向改法，一句话。 */
  readonly tip: string;
  /** 命中次数；0 表示这一类没有出现。必须是纯函数、确定性。 */
  count(text: string): number;
}

/**
 * 句界：中英文标点、分号与换行。空句丢弃。
 *
 * 英文句点只在后面是空白或末尾时才断句：`3.14`、`e.g.` 里的点不断，
 * 省略号 `...` 也只在最后一个点后断。中文 `。` 不受影响。
 */
export function splitSentences(text: string): string[] {
  return text
    .split(/[。！？!?；;\n]+|(?<!\.)\.(?=\s|$)/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** 段落：空行分段；没有空行时整段算一段。 */
export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** 码点长度：中英混排、emoji 都按一个字算。 */
export function charLength(text: string): number {
  return [...text].length;
}

function byRegex(re: RegExp): (text: string) => number {
  return (text) => (text.match(re) ?? []).length;
}

/** 总结/收束类的开头词：段落末句以它起头就算「这一段又总结了一遍」。 */
const SUMMARY_LEAD = /^(?:总之|所以|因此|由此可见|总的来说|一句话|总结|希望|综上|说到底)/;

const DASH_RUN = /[—–]+|--+/g;

/**
 * 破折号「连发」：出现两段以上破折号，或一段特别长的破折号。
 * 单个破折号不算（那是正常断句）；返回值是超出第一次的连发次数。
 */
function dashChainCount(text: string): number {
  const runs = text.match(DASH_RUN) ?? [];
  const long = runs.filter((run) => run.length >= (run.startsWith('--') ? 2 : 4)).length;
  return Math.max(0, runs.length - 1) + long;
}

/**
 * 重复开头：相邻两句的前两个码点相同（且是文字）。
 * 只数相邻对，不跨段猜；返回重复的对数。
 */
function repeatedOpeningCount(text: string): number {
  const sentences = splitSentences(text);
  let count = 0;
  for (let index = 1; index < sentences.length; index += 1) {
    const previous = [...sentences[index - 1]!].slice(0, 2).join('');
    const current = [...sentences[index]!].slice(0, 2).join('');
    if (previous.length < 2 || current.length < 2) continue;
    if (!/[\p{L}\p{N}]/u.test(previous)) continue;
    if (previous === current) count += 1;
  }
  return count;
}

/**
 * 每段都总结：段内至少两句，且末句以总结词起头（或含总结套话）。
 * 只有一段时不判（没有「每段」可言）。
 */
function paragraphSummaryCount(text: string): number {
  const paragraphs = splitParagraphs(text);
  if (paragraphs.length < 2) return 0;
  let count = 0;
  for (const paragraph of paragraphs) {
    const sentences = splitSentences(paragraph);
    if (sentences.length < 2) continue;
    const last = sentences[sentences.length - 1]!;
    if (SUMMARY_LEAD.test(last) || /(?:总的来说|总而言之|综上|希望)/.test(last)) count += 1;
  }
  return count;
}

/** 各句的码点长度（空句已由 splitSentences 丢弃）。 */
export function sentenceLengthsOf(text: string): number[] {
  return splitSentences(text)
    .map(charLength)
    .filter((length) => length > 0);
}

/** 句长节奏：均长与变异系数（标准差 / 均值）。句长统计只此一份。 */
export interface SentenceRhythm {
  readonly count: number;
  readonly mean: number;
  readonly cv: number;
}

export function rhythmOf(lengths: readonly number[]): SentenceRhythm {
  if (lengths.length === 0) return { count: 0, mean: 0, cv: 0 };
  const mean = lengths.reduce((sum, value) => sum + value, 0) / lengths.length;
  if (mean === 0) return { count: lengths.length, mean: 0, cv: 0 };
  const variance = lengths.reduce((sum, value) => sum + (value - mean) ** 2, 0) / lengths.length;
  return { count: lengths.length, mean, cv: Math.sqrt(variance) / mean };
}

/**
 * 句长均匀：至少四句、平均不短于六字时，变异系数低于 0.35 就算。
 * 返回句数（表示「这么多句都一样长」）；不均匀返回 0。
 */
function uniformSentenceCount(text: string): number {
  const rhythm = rhythmOf(sentenceLengthsOf(text));
  if (rhythm.count < 4) return 0;
  if (rhythm.mean < 6) return 0;
  return rhythm.cv < 0.35 ? rhythm.count : 0;
}

/** 模板化收尾：只看最后两句，避免正文中间的祝福词被误算。 */
function templatedClosingCount(text: string): number {
  const tail = splitSentences(text).slice(-2).join('。');
  return (
    tail.match(
      /(?:愿你|未来可期|温柔以待|共勉|加油|祝好|期待与你|期待下次|希望(?:能|这)[^。！？\n]{0,12}(?:帮到|帮助)你|一切都会(?:好|顺利))/g,
    ) ?? []
  ).length;
}

export const TELLS: readonly TellDef[] = [
  {
    key: 'parallel',
    label: '排比',
    tip: '「不是 A 而是 B」能直陈就直陈，一段最多一次',
    count: byRegex(/不是[^。！？\n]{1,16}而是|并非[^。！？\n]{1,16}而是|不仅[^。！？\n]{1,16}(?:而且|更|还)|既[^。！？\n]{1,12}又[^。！？\n]{1,12}/g),
  },
  {
    key: 'triple_list',
    label: '三连列表',
    tip: '日常聊天不用「首先/其次/最后」，连着说',
    count: (text) =>
      (text.match(/(?:[^，。！？；：\n、]{1,14}、){2}[^，。！？；：\n、]{1,14}/g) ?? []).length +
      (text.match(/(?:^|\n)\s*(?:1[.、]|①)[^\n]{0,40}\n\s*(?:2[.、]|②)[^\n]{0,40}\n\s*(?:3[.、]|③)/g) ?? []).length +
      (text.match(/首先[^。！？\n]{0,24}[，,][^。！？\n]{0,24}(?:其次|然后)[^。！？\n]{0,24}[，,][^。！？\n]{0,24}最后/g) ?? []).length,
  },
  {
    key: 'empty_summary',
    label: '总结句',
    tip: '说完就停，不补总结和升华',
    count: byRegex(/总而言之|综上(?:所述)?|由此可见|说到底|归根结底|一句话总结|总结一下|总之/g),
  },
  {
    key: 'boilerplate',
    label: '套话引导',
    tip: '「总的来说」「值得注意的是」直接删掉，说具体的事',
    count: byRegex(/总的来说|值得注意的是|值得一提的是|需要指出的是|不得不说|众所周知|换句话说|简而言之/g),
  },
  {
    key: 'over_polite',
    label: '过度礼貌',
    tip: '别道歉别客套，直接说事',
    count: byRegex(/希望对你有帮助|希望这能帮到你|如果你需要|非常抱歉|感谢你的提问|不好意思|辛苦了|麻烦你了/g),
  },
  {
    key: 'paragraph_summary',
    label: '每段都总结',
    tip: '一段说完就往下走，不要每段都收一遍',
    count: paragraphSummaryCount,
  },
  {
    key: 'dash_chain',
    label: '破折号连发',
    tip: '破折号换成逗号或直接断句',
    count: dashChainCount,
  },
  {
    key: 'hype_adjectives',
    label: '夸张形容词',
    tip: '形容词换成具体动作和数字',
    count: byRegex(/令人惊叹|惊艳|完美|极致|无与伦比|不可思议|难以置信|震撼|璀璨|绝了|超级|狠狠|强大|深刻/g),
  },
  {
    key: 'emoji_pattern',
    label: 'emoji 规律',
    tip: '一段最多一个表情，别每句都配一个',
    count: byRegex(/\p{Extended_Pictographic}/gu),
  },
  {
    key: 'service_question',
    label: '服务性反问',
    tip: '不是每条都要「需要我…吗？」收尾',
    count: byRegex(/(?:需要我|要不要我|还需要我|你希望我|想让我|有什么(?:可以|能)帮)[^。！？\n]{0,24}[?？]/g),
  },
  {
    key: 'repeated_opening',
    label: '重复开头',
    tip: '相邻两句别用同一个开头',
    count: repeatedOpeningCount,
  },
  {
    key: 'over_hedge',
    label: '模糊限定',
    tip: '要么确定地说，要么直接说不确定',
    count: byRegex(/某种程度上|在某种意义上|或许|也许|大概|可能吧|似乎|看起来|应该是|我觉得可能|不一定|算是吧/g),
  },
  {
    key: 'mechanical_connector',
    label: '机械连接词',
    tip: '「首先/其次/另外/因此」少用，句子自己接上',
    count: byRegex(/(?:^|[。！？\n])\s*(?:首先|其次|然后|另外|此外|与此同时|因此|所以|然而|不过|而且|并且)[，,]/g),
  },
  {
    key: 'uniform_sentences',
    label: '句长均匀',
    tip: '长短句错开，别每句都一样长',
    count: uniformSentenceCount,
  },
  {
    key: 'nominalization',
    label: '名词化大词',
    tip: '「进行优化」写成「改」，「赋能/闭环」写成具体做了什么',
    count: byRegex(/(?:进行|实施|开展|推进|落实|实现|完成|做出|加以|予以)[^。！？\n]{0,8}(?:优化|提升|改进|分析|处理|评估|调整|赋能)|赋能|闭环|抓手|颗粒度|底层逻辑|组合拳|对齐一下|维度|层面/g),
  },
  {
    key: 'templated_closing',
    label: '模板收尾',
    tip: '别用祝福和「未来可期」收尾，说完就停',
    count: templatedClosingCount,
  },
];

export const TELL_BY_KEY: ReadonlyMap<TellKey, TellDef> = new Map(
  TELLS.map((tell) => [tell.key, tell] as const),
);

export interface TellHit {
  readonly key: TellKey;
  readonly label: string;
  readonly count: number;
}

export interface TextAnalysis {
  readonly chars: number;
  readonly sentences: number;
  readonly avgSentence: number;
  /** 句长标准差 / 均值：越低越像「句式统一的机器文」。 */
  readonly burstiness: number;
  /** 只含命中（count > 0）的类别，顺序与 TELL_KEYS 一致。 */
  readonly tells: readonly TellHit[];
}

/** 分析一段文字：16 类逐项计数 + 节奏。纯函数，不读外部状态。 */
export function analyzeText(text: string): TextAnalysis {
  const clean = String(text ?? '').trim();
  const hits: TellHit[] = [];
  for (const tell of TELLS) {
    const count = tell.count(clean);
    if (count > 0) hits.push({ key: tell.key, label: tell.label, count });
  }
  const rhythm = rhythmOf(sentenceLengthsOf(clean));
  return {
    chars: charLength(clean),
    sentences: rhythm.count,
    avgSentence: Math.round(rhythm.mean * 10) / 10,
    burstiness: Math.round(rhythm.cv * 100) / 100,
    tells: hits,
  };
}
