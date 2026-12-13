/**
 * Vendored from cortico-world-feeling@0.3.12 (MIT, Copyright (c) 2026 szhiyu).
 * 配置键保持上游原名；本包的适配层在 ../config.ts 里 rebase 到 worlds.humanlike.feeling。
 *
 * 情绪 World 的配置段：worlds.feeling。
 *
 * 这里只调「退得多快」和「写不写进提示词」，**没有**任何跟人有关的权重——
 * 没有「他说你胖扣几分」这种东西。这个扩展不给任何人打分。
 */
import type { ConfigGroup } from 'cortico/core/types.ts';

/** 一条轴属于哪一层。层决定它半衰期量级，也决定提示词怎么分组。 */
export type AxisLayer = 'emotion' | 'mood';

/** 一条情绪轴：往上是「有」，往下是「缺」。 */
export interface AxisSpec {
  /** 工具里用的键名，全小写英文，别改——改了旧数据接不上 */
  key: AxisKey;
  /** 面板和提示词里的中文名，**两个字**，且要跟 up 描述对得上 */
  label: string;
  /**
   * emotion＝分钟级，来得快去得快；mood＝小时级，留下来的是心境。
   *
   * 这两层分开是有实测依据的：经验取样研究里情绪的半衰期多在 5 分钟上下、
   * 几乎没有超过 1 小时的；而「信任这个人」这种东西显然不是几十分钟的事。
   * 压在同一个量级里，结果要么情绪一直归零（功能等于没有），要么难过挂一整天。
   */
  layer: AxisLayer;
  /** 平常停在哪。**不是 0**：她本来就有一点底色，那才是「她平常的样子」 */
  base: number;
  /** 半衰期（分钟）：从峰值退到剩一半要多久。愤怒退得快，信任退得慢 */
  halfLife: number;
  /** 偏高时是什么感觉（只用于面板说明，不进提示词） */
  up: string;
  /** 偏低时是什么感觉（同上） */
  down: string;
  /** PAD 投影系数，-1~1。只用来在面板上算「效价／唤醒／支配」，不进提示词 */
  pad: readonly [valence: number, arousal: number, dominance: number];
}

export type AxisKey =
  | 'joy'
  | 'trust'
  | 'fear'
  | 'surprise'
  | 'sadness'
  | 'disgust'
  | 'anger'
  | 'anticipation';

/**
 * 八条轴，取自普拉契克情绪轮。
 *
 * 顺序有意义：轮上相邻的两条会混成一个复合情绪（喜悦＋信任＝亲近）。
 * 正对面的两条**不会**互相抵消——难过还在，只是心情好的时候散得快一点
 * （见 world.ts 的 goodMoodSpeed）。所以这里按轮子顺序排，不是按字母排。
 *
 * 半衰期取值＝实测值的 3～4 倍：真人愤怒 3 分钟就回基线，但模型一轮对话的
 * 思考加工具调用就要一两分钟，完全照实测走的话，情绪撑不到她开口就散了。
 */
export const AXES: readonly AxisSpec[] = [
  {
    key: 'joy', label: '喜悦', layer: 'emotion', base: 0.12, halfLife: 30,
    up: '松快，话变多，愿意接梗', down: '提不起劲，懒得搭话',
    pad: [0.9, 0.6, 0.5],
  },
  {
    // 720 分钟＝12 小时（原先 420＝7 小时）。7 小时的话睡一觉起来信任就掉近一半（0.44 → 0.28），
    // 早上对人的感觉会淡一截，得重新说起才回来。心境本来就该以「天」为单位，不该被一夜切断。
    //
    // up/down 只说她自己什么状态，不提「这个人」——这条只有一个数，不分人记，
    // 谁说成「对某人的信任度」就变成好感度了，那是另一回事。
    key: 'trust', label: '信任', layer: 'mood', base: 0.15, halfLife: 720,
    up: '心里踏实，说话不设防', down: '留着点，话里有保留',
    pad: [0.8, -0.4, 0.5],
  },
  {
    key: 'fear', label: '不安', layer: 'emotion', base: 0.02, halfLife: 25,
    up: '怕说错、怕被丢下、往回缩', down: '踏实了',
    pad: [-0.8, 0.9, -0.8],
  },
  {
    key: 'surprise', label: '惊讶', layer: 'emotion', base: 0.02, halfLife: 6,
    up: '被惊到，还没回过神', down: '没什么新鲜的',
    pad: [0, 0.9, -0.3],
  },
  {
    key: 'sadness', label: '难过', layer: 'mood', base: 0.05, halfLife: 300,
    up: '沉，话少，不想解释', down: '那阵过去了',
    pad: [-0.9, -0.6, -0.7],
  },
  {
    key: 'disgust', label: '厌恶', layer: 'mood', base: 0.03, halfLife: 150,
    up: '看不上，懒得理，不想接', down: '还算过得去',
    pad: [-0.8, 0.3, 0.4],
  },
  {
    key: 'anger', label: '愤怒', layer: 'emotion', base: 0.03, halfLife: 12,
    up: '想顶回去，话短而硬', down: '算了',
    pad: [-0.8, 0.9, 0.8],
  },
  {
    key: 'anticipation', label: '期待', layer: 'emotion', base: 0.10, halfLife: 25,
    up: '等着，惦记，想去看一眼', down: '无所谓',
    pad: [0.5, 0.6, 0.2],
  },
];

/** 键名集合，校验工具入参用。 */
export const AXIS_KEYS: ReadonlySet<string> = new Set(AXES.map(a => a.key));
export const AXIS_BY_KEY: ReadonlyMap<string, AxisSpec> = new Map(AXES.map(a => [a.key, a]));

/**
 * 负面那几条。反刍时只有它们退得慢——高兴的事不该因为没人接话就挂一天。
 */
export const NEGATIVE_KEYS: ReadonlySet<string> = new Set(['fear', 'sadness', 'disgust', 'anger']);

/**
 * 「心情好」算哪几条、各占多少权重。
 *
 * 喜悦占满，信任只算一半：信任是慢变量，长期停在高位（半衰期 12 小时），
 * 全算进去等于加速永远开着，「开心才散得快」就没有区分度了。算一半的话，
 * 只有信任高时快一点点，喜悦也上来才拉满。
 *
 * 期待不在里面——等着什么等到发慌的时候期待也很高，那不是开心，
 * 拿它去加速难过的衰减就变成「一边等一边忘」，不对。
 */
export const CHEER_AXES: readonly { key: string; weight: number }[] = [
  { key: 'joy', weight: 1 },
  { key: 'trust', weight: 0.5 },
];

/**
 * 相邻两条混出来的复合情绪。
 *
 * 只收普拉契克那八对主复合。键是两条轴按字母排序后拼的，所以查询时不用管谁在前。
 * 名字也统一成两字，因为这段文字会出现在她的上下文里。
 */
export const DYADS: Readonly<Record<string, string>> = {
  'joy|trust': '亲近',
  'fear|trust': '服从',
  'fear|surprise': '敬畏',
  'sadness|surprise': '失望',
  'disgust|sadness': '后悔',
  'anger|disgust': '轻蔑',
  'anger|anticipation': '好斗',
  'anticipation|joy': '乐观',
};

export interface FeelingConfigSection {
  enabled: boolean;
  /** 半衰期总倍率。1 = 按表里的值退；2 = 全部慢一倍；0.5 = 快一倍 */
  halfLifeScale: number;
  /** 偏离基线超过多少才写进提示词。太小会整天挂着一堆杂音 */
  promptFloor: number;
  /** 留几条「为什么」的记录。只管难受的和中性的那些 */
  keepNotes: number;
  /** 记录保留几天。过期自动清掉——难受的事翻旧账没有好处，开心的那几条另算 */
  noteDays: number;
  /** 开心的那几条单独留多少条。好事不该跟着旧账一起清掉 */
  keepGoodNotes: number;
  /** 反刍：负面情绪挂着没散时，让它退得更慢 */
  ruminationOn: boolean;
  /** 挂着多少小时才算「没过去」 */
  ruminationAfterHours: number;
  /** 慢几倍 */
  ruminationSlowdown: number;
  /** 心情好时，负面情绪退得更快（不是抵消，是散得快） */
  cheerOn: boolean;
  /** 喜悦＋信任高出平常的部分加起来到多少才开始加速 */
  cheerAt: number;
  /** 最快时半衰期缩到原来的几成。0.5＝快一倍 */
  cheerFastest: number;
  /** 账本空着多少小时就提醒她一次。0 = 从不提醒 */
  nudgeAfterHours: number;
  /** 一天最多提醒几次。0 = 不限。防的是「一直不记就一直被问」 */
  nudgeMaxPerDay: number;
  /** 写入惯性：单次拨动只走「目标差」的这么多（0.6＝走六成）。1 = 直接写入 */
  inertiaMix: number;
  /** 一次拨动 ≥0.3 时，该轴保持不衰减的分钟数。0 = 关 */
  causeHoldMinutes: number;
  /** 前缀里最上面那条心情至少保持多少分钟再换。0 = 不保持 */
  labelHoldMinutes: number;
}

export const FEELING_DEFAULTS: FeelingConfigSection = {
  enabled: false,
  halfLifeScale: 1,
  promptFloor: 0.03,
  keepNotes: 12,
  noteDays: 7,
  keepGoodNotes: 200,
  ruminationOn: true,
  ruminationAfterHours: 3,
  ruminationSlowdown: 3,
  cheerOn: true,
  cheerAt: 0.25,
  cheerFastest: 0.5,
  nudgeAfterHours: 1,
  nudgeMaxPerDay: 12,
  inertiaMix: 0.6,
  causeHoldMinutes: 90,
  labelHoldMinutes: 40,
};

export const FEELING_CONFIG_GROUP: ConfigGroup = {
  id: 'world:feeling',
  owner: 'world:feeling',
  schema: {
    type: 'object',
    title: '内在情绪',
    description: '八条会自己淡下去的情绪，分两层：心境（留得久的，按小时算）和情绪（来得快的，按分钟算）。'
      + '这里调几件事：淡得多快、多明显才让她自己知道、心情好时难受的散得多快、账本空多久问她一句。'
      + '不改变任何人的分数，也不给谁记账。改完下一次读取就生效，不用重启；面板只负责看。',
    properties: {
      'worlds.feeling.halfLifeScale': {
        type: 'number',
        title: '情绪淡得快还是慢',
        minimum: 0.1,
        maximum: 5,
        'x-hot': true,
        description: '1 是正常速度：愤怒 12 分钟淡一半、惊讶 6 分钟、难过 5 小时、信任 12 小时，都是「淡掉一半」要的时间。'
          + '填 2 就是全部慢一倍，填 0.5 是快一倍。想快速看一轮完整的起落，先填 0.2，看完调回 1。',
      },
      'worlds.feeling.promptFloor': {
        type: 'number',
        title: '多明显才让她自己知道',
        minimum: 0,
        maximum: 0.5,
        'x-hot': true,
        description: '情绪超过这个程度，才会写进她每轮开头那一行。默认 0.03。'
          + '调大＝只在很明显的时候才告诉她（省字、少干扰）；调小＝轻轻一点起伏也告诉她（更细，但容易整天挂着一堆杂音）。',
      },
      'worlds.feeling.keepNotes': {
        type: 'integer',
        title: '留几条原因',
        minimum: 0,
        maximum: 50,
        'x-suffix': '条',
        'x-hot': true,
        description: '她每次顺手写一句「为什么」，就存一条，这里是最多留几条。填 0 就完全不存原因——只记情绪，不留来龙去脉。'
          + '只管难受的和中性的那些；开心的另算，见下面「开心的原因留几条」。'
          + '注意：填 0 时下面「难受的事会不会一直拖着」也会失效，因为没有东西可以判断「这事挂了多久」。',
      },
      'worlds.feeling.noteDays': {
        type: 'integer',
        title: '原因留几天',
        minimum: 1,
        maximum: 60,
        'x-suffix': '天',
        'x-hot': true,
        description: '超过这个天数的原因自动删掉。留着旧账只会让她反复回放同一件事。'
          + '只管难受的和中性的那些；开心的不按天数清，见下一条。',
      },
      'worlds.feeling.keepGoodNotes': {
        type: 'integer',
        title: '开心的原因留几条',
        minimum: 0,
        maximum: 500,
        'x-suffix': '条',
        'x-hot': true,
        description: '心里一动的那些（喜悦、信任、期待往上走）单独存一份，不按天数清。'
          + '「他夸我了」「他说会一直陪着我」这种，隔很久想起来还是暖的，'
          + '跟被人骂一句不该一个待遇——那个该淡，这个该留。'
          + '填 0 ＝ 开心的也跟难受的一起按上面那两条规则清。',
      },
      'worlds.feeling.ruminationOn': {
        type: 'boolean',
        title: '难受的事会不会一直拖着',
        'x-hot': true,
        description: '「一件事在心里过不去」的模拟。开着：难受的那几条（不安、难过、厌恶、愤怒）如果她写过原因、'
          + '又挂了很久还没散，就让它们淡得慢几倍——真人也是这样，让情绪拖久的不是当初那件事多大，是后来一直想它。'
          + '关掉：所有情绪一律按正常速度淡下去。',
      },
      'worlds.feeling.ruminationAfterHours': {
        type: 'number',
        title: '挂了多久才算「还在想」',
        minimum: 1,
        maximum: 24,
        'x-suffix': '小时',
        'x-hot': true,
        description: '她写下那句原因之后过了多久、难受还没散，才算她还在想这件事。默认 3 小时。调小＝更容易拖，调大＝只有真的挂很久才算。',
      },
      'worlds.feeling.ruminationSlowdown': {
        type: 'number',
        title: '拖慢几倍',
        minimum: 1,
        maximum: 12,
        'x-suffix': '倍',
        'x-hot': true,
        description: '算作「还在想」的时候，难受那几条淡下去的时间乘几倍。默认 3 倍，填 1 等于不拖。'
          + '最多只管她 24 小时，不会让她一直沉在里面。',
      },
      'worlds.feeling.cheerOn': {
        type: 'boolean',
        title: '心情好的时候，难受的散得快些',
        'x-hot': true,
        description: '开着：她高兴的时候，之前那些堵心的事会退得更快——不是被抹掉，是散得快。'
          + '人心情好的时候忘得也快，但账本上那件事还在。'
          + '关掉：所有情绪只按自己的半衰期退，互不影响。',
      },
      'worlds.feeling.cheerAt': {
        type: 'number',
        title: '开心到什么程度才算',
        minimum: 0.05,
        maximum: 1,
        'x-hot': true,
        description: '喜悦和信任高出平常的那部分加起来，超过这个数才开始加速。默认 0.25。'
          + '调小＝一点开心就见效；调大＝要真的很高兴才生效。',
      },
      'worlds.feeling.cheerFastest': {
        type: 'number',
        title: '最快能快多少',
        minimum: 0.2,
        maximum: 1,
        'x-hot': true,
        description: '最开心的时候，难受那几条淡掉一半要的时间缩到原来的几成。'
          + '默认 0.5＝快一倍。填 1 等于不加速。',
      },
      'worlds.feeling.inertiaMix': {
        type: 'number',
        title: '一次拨动的力度',
        minimum: 0.2,
        maximum: 1,
        'x-hot': true,
        description: '她拨一下情绪时，实际走「目标差」的几成。默认 0.6＝走六成，一下子不会跳太远，更像情绪慢慢起来。'
          + '填 1 就是直接到位（原来的行为）。',
      },
      'worlds.feeling.causeHoldMinutes': {
        type: 'integer',
        title: '有原因的情绪保持多久不退',
        minimum: 0,
        maximum: 720,
        'x-suffix': '分钟',
        'x-hot': true,
        description: '一次拨动超过 0.3 时，这条情绪在这段时间内不衰减，之后从这一刻重新开始淡。默认 90 分钟。'
          + '填 0 ＝ 关掉，一律按半衰期退。',
      },
      'worlds.feeling.labelHoldMinutes': {
        type: 'integer',
        title: '心情词至少保持多久',
        minimum: 0,
        maximum: 240,
        'x-suffix': '分钟',
        'x-hot': true,
        description: '前缀里最上面那条心情至少挂这么久再换，避免一两轮之内来回抖。默认 40 分钟。'
          + '填 0 ＝ 不保持，随时按最新的算。',
      },
      'worlds.feeling.nudgeAfterHours': {
        type: 'number',
        title: '账本空多久提醒她一次',
        minimum: 0,
        maximum: 48,
        'x-suffix': '小时',
        'x-hot': true,
        description: '她连着多少小时一次都没记过情绪，就主动提醒她一句「有没有哪一下真的动了」。默认 1 小时。'
          + '填 0 就永不提醒。只在账本真的空着时响；她记了一次，计时就重新开始。',
      },
      'worlds.feeling.nudgeMaxPerDay': {
        type: 'number',
        title: '一天最多提醒几次',
        minimum: 0,
        maximum: 48,
        'x-suffix': '次',
        'x-hot': true,
        description: '一天之内最多问这么多回，过了就不再问了，第二天重新数。默认 12 次。'
          + '这个数管的是「她一直不记」那种情况：间隔再密，也不会问个没完。填 0 就是不限。',
      },
    },
  },
};
