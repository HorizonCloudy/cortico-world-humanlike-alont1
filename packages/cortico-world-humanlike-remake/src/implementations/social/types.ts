/**
 * 社交画像的数据模型、上限与面板取值。
 *
 * 分三层（与旧 variants/alont1-social 的模块同一套语义，代码不 import 旧变体）：
 * - 事实层：每人/每群的风格指纹、词频、表情、话题；
 * - 解释层：画像摘要、关系角色、梗/黑话、风格卡，全部带置信度与证据 id；
 * - 审核层：候选先进审核队列，人工批准后才进提示词。
 *
 * 隐私口径（写进契约，不靠注释猜）：
 * - 私聊事件只写该人的私聊画像；群聊事件只写群画像与群内成员计数。
 * - 私聊画像只在本人私聊里注入；群聊只注入群级摘要，绝不把 A 的私聊内容带给 B。
 * - 黑名单（人/群）在分析入口就跳过，画像、词条与审核候选都不产生。
 * - 画像是统计印象，不是事实：摘录一律带「印象，可能不准」。
 */

/** 模块状态文件名：<dataDir>/humanlike-remake/state/humanlike-default/social/index.json（旧键 humanlike-social/social 由壳兜底）。 */
export const SOCIAL_STATE_NAME = 'index';
/** 档案格式版本；形状变化时升版本，旧档整档丢弃并说明原因。 */
export const SOCIAL_STATE_VERSION = 1;

/** 保留期：超期的人、群、词条、话题与审核项在写入/维护时清理。 */
export const SOCIAL_RETENTION_DAYS = 180;
/** 保留期的合法区间：工具与面板共用同一对上下限（一处夹取，不各写一套）。 */
export const SOCIAL_MIN_RETENTION_DAYS = 7;
export const SOCIAL_MAX_RETENTION_DAYS = 3650;
/** 各类上限：超出按最近活跃度/置信度淘汰，不让 JSON 无限长。 */
export const SOCIAL_MAX_PEOPLE = 500;
export const SOCIAL_MAX_GROUPS = 200;
export const SOCIAL_MAX_LEXICON = 800;
export const SOCIAL_MAX_REVIEW = 300;
export const SOCIAL_MAX_TOPICS = 400;
export const SOCIAL_MAX_TERMS_PER_SCOPE = 600;
export const SOCIAL_MAX_WORDS = 30;
export const SOCIAL_MAX_TOPICS_PER_PROFILE = 12;
export const SOCIAL_MAX_EVIDENCE = 12;
export const SOCIAL_MAX_EXAMPLES = 3;
export const SOCIAL_MAX_CONTEXT = 80;
export const SOCIAL_MAX_TABOO = 6;
export const SOCIAL_MAX_MEMBERS = 500;
export const SOCIAL_MAX_NEIGHBORS = 40;
/** 读档清洗用的小上限：与写入端同一组数字，坏档不会把列表撑长。 */
export const SOCIAL_MAX_ALIASES = 20;
export const SOCIAL_MAX_DISPLAY_NAMES = 4;
export const SOCIAL_MAX_EMOJI = 12;
export const SOCIAL_MAX_NORMS = 8;
export const SOCIAL_MAX_IN_JOKES = 40;
export const SOCIAL_MAX_TOPIC_MESSAGES = 200;
export const SOCIAL_MAX_TOPIC_KEYWORDS = 12;
export const SOCIAL_MAX_TOPIC_PARTICIPANTS = 20;
export const SOCIAL_MAX_TOMBSTONES = 1000;
export const SOCIAL_MAX_BY_WEEK = 500;
export const SOCIAL_MAX_NEIGHBOR_KEYS = 40;
/** 单个成员贡献里保留的词表长度：只喂群 topWords，不需要无限长。 */
export const SOCIAL_MAX_MEMBER_WORDS = 200;

/** 注入预算（字）：场景预设可以覆盖，硬上限仍是面板值。 */
export const SOCIAL_DEFAULT_BUDGET = 400;
export const SOCIAL_MIN_BUDGET = 80;
export const SOCIAL_MAX_BUDGET = 2000;
/** 一次同步最多读多少条事件：长停用后不把整段历史拉进内存。 */
export const SOCIAL_OBSERVE_LIMIT = 500;
export const SOCIAL_OBSERVE_MAX = 2000;

/** 审核候选的默认门槛。 */
export const SOCIAL_MIN_TERM_COUNT = 3;
export const SOCIAL_MIN_ENTROPY = 0.5;
export const SOCIAL_MIN_SPECIFICITY = 0.5;
export const SOCIAL_MIN_BURST = 1.2;
export const SOCIAL_MAX_CANDIDATES_PER_SYNC = 40;

/** 画像里的一句话上限。 */
export const SOCIAL_SUMMARY_MAX = 160;
/** 词条释义上限。 */
export const SOCIAL_MEANING_MAX = 200;
/** 关系角色与话题标签的上限。 */
export const SOCIAL_MAX_ROLE = 20;
export const SOCIAL_TOPIC_LABEL_MAX = 6;

/** 词条种类：梗、黑话、行话、内部梗、缩写、谐音。 */
export const LEX_TYPES = ['meme', 'slang', 'jargon', 'in-joke', 'acronym', 'homophone'] as const;
export type LexType = (typeof LEX_TYPES)[number];
/** 词条状态：候选 / 已批准 / 已拒绝。只有 approved 进提示词。 */
export const LEX_STATUSES = ['candidate', 'approved', 'rejected'] as const;
export type LexStatus = (typeof LEX_STATUSES)[number];
/** 审核项状态。 */
export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
/** 审核项种类。 */
export const REVIEW_KINDS = ['slang', 'meme', 'in-joke', 'acronym', 'sticker', 'trait'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
/** 话题状态：主线 / 岔题 / 已结束。 */
export const TOPIC_STATUSES = ['main', 'tangent', 'closed'] as const;
export type TopicStatus = (typeof TOPIC_STATUSES)[number];

/** 场景预设：同包内的面板预设，不是独立包；名字表在 shared.ts 与 emotion 共用。 */
export { SCENE_NAMES, type SceneName } from '../shared.ts';

/** 谈话的种类：由发送者键决定，不是谈话键本身。 */
export type ChannelKind = 'private' | 'group' | 'unknown';

/** 作用域里与可见性/归属有关的最小形状：审核与提示词渲染只依赖这几项。 */
export interface SocialScopeLike {
  readonly group?: string;
  readonly person?: string;
  readonly work: boolean;
  /** 谈话种类：按人的条目只在私聊里可见。 */
  readonly channelKind?: ChannelKind;
}

export interface StyleFingerprint {
  messages: number;
  avgChars: number;
  shortRatio: number;
  questionRatio: number;
  exclaimRatio: number;
  ellipsisRatio: number;
  noPunctRatio: number;
  emojiRatio: number;
  stickerRatio: number;
  kaomojiRatio: number;
  latinRatio: number;
  repeatRatio: number;
  /** 24 个小时桶的计数。 */
  activeHours: number[];
  medianGapSec: number;
}

export interface TopicWeight {
  label: string;
  weight: number;
  keywords: string[];
  lastAt: number;
}

/** 关系标量：全部是可解释的 0~1 值，不存分数档位。 */
interface StanceView {
  role: string;
  /** 0~1。 */
  intimacy: number;
  trust: number;
  reciprocity: number;
  initiativeRatio: number;
  conflict: number;
}

interface WordCount {
  word: string;
  count: number;
}

interface EmojiCount {
  emoji: string;
  count: number;
}

/**
 * 一个人的私聊画像。
 *
 * 只由私聊事件累积（群聊事件写进 GroupProfile），所以它只会在本人私聊里被注入。
 * evidenceIds 是消息游标（`m@<cursor>`），最多 12 条：解释层结论要能指回证据。
 */
export interface PersonProfile {
  id: string;
  /** 数据作用域的轴；旧档没有时按「私聊位置 + 本人主体」映射。 */
  scope?: import('humanlike-playbook-schema').ScopeAxes;
  aliases: string[];
  displayNames: string[];
  firstSeen: number;
  lastSeen: number;
  msgCount: number;
  style: StyleFingerprint;
  topWords: WordCount[];
  catchphrases: WordCount[];
  emojiTop: EmojiCount[];
  stickerCount: number;
  topics: TopicWeight[];
  stance: StanceView;
  taboo: string[];
  summary: string;
  confidence: number;
  evidenceIds: string[];
}

/**
 * 群内成员计数：群级事实，不含该人的私聊画像。
 * 贡献字段（tokens/words/emoji/stickers/style）按人分开存，删除某人后群聚合可以重算，
 * 不留他的词频与风格残影。旧档没有这些字段时按 count 兜底。
 */
export interface GroupMember {
  count: number;
  first: number;
  last: number;
  tokens?: number;
  words?: Record<string, number>;
  emoji?: Record<string, number>;
  stickers?: number;
  style?: StyleFingerprint;
}

/** 一个群的画像：群级事实 + 群内梗。 */
export interface GroupProfile {
  id: string;
  /** 数据作用域的轴；旧档没有时按群位置映射。 */
  scope?: import('humanlike-playbook-schema').ScopeAxes;
  name: string;
  msgCount: number;
  /** 参与群级统计的 token 总数：PMI 的分母。 */
  tokenCount: number;
  firstSeen: number;
  lastSeen: number;
  style: StyleFingerprint;
  topWords: WordCount[];
  emojiTop: EmojiCount[];
  stickerCount: number;
  members: Record<string, GroupMember>;
  register: string;
  vibe: string;
  norms: string[];
  topics: TopicWeight[];
  inJokeIds: string[];
  taboo: string[];
  /** bot 在这个群里的立场（已批准的内部梗 + 群气质），只描述群级印象。 */
  botStance: string;
  summary: string;
  confidence: number;
  evidenceIds: string[];
}

/**
 * 单个人对某个词的统计：按人分开存，删除某人时可以精确扣掉。
 * 左右邻接也按人存：删除某人后熵按剩下的人重算，不留他的上下文残影。
 */
export interface TermPersonStat {
  count: number;
  first: number;
  last: number;
  byWeek: Record<string, number>;
  left: Record<string, number>;
  right: Record<string, number>;
}

/**
 * 一个词的统计（按群作用域）。
 * byPerson 是正本；聚合值一律由它现算，不另存一份会和正本对不上的合计。
 */
export interface TermStat {
  byPerson: Record<string, TermPersonStat>;
}

/** 词典条目：候选/已批准/已拒绝。只有 approved 进提示词。 */
export interface LexEntry {
  id: string;
  term: string;
  normalized: string;
  type: LexType;

  scope: 'global' | 'group' | 'person';
  scopeId: string;
  meaning: string;
  usage: string;
  origin: string;
  examples: string[];
  firstSeen: number;
  lastSeen: number;
  count: number;
  burst: number;
  confidence: number;
  status: LexStatus;
  updatedAt: number;
}

/** 话题线程：按通道分，主线/岔题/结束。 */
export interface TopicThread {
  id: string;
  channel: string;
  label: string;
  keywords: string[];
  startedAt: number;
  lastAt: number;
  messageIds: string[];
  status: TopicStatus;
  parentId?: string;
  participants: string[];
  summary: string;
  count: number;
}

/** 表达风格卡：人/群各一张。 */
export interface StyleCard {
  scope: 'person' | 'group';
  scopeId: string;
  tone: string;
  length: string;
  emoji: string;
  sticker: string;
  punctuation: string;
  humor: string;
  taboo: string[];
  confidence: number;
  updatedAt: number;
}

/** 审核项：候选先进这里，面板批准后才变成 approved 词条。 */
export interface ReviewItem {
  id: string;
  kind: ReviewKind;
  term: string;
  scope: 'global' | 'group' | 'person';
  scopeId: string;
  /** 脱敏后的上下文片段，最多 3 条。 */
  context: string[];
  suggestion: string;
  confidence: number;
  status: ReviewStatus;
  createdAt: number;
  decidedAt?: number;
}

/** 删除墓碑：只留标识与时间，统计与保留期不会把它当成有效数据。 */
interface SocialTombstone {
  at: number;
  personId?: string;
  groupId?: string;
  /** 与档案同口径的作用域轴：只用于按作用域统计（不是正文）。 */
  scope?: import('humanlike-playbook-schema').ScopeAxes;
}

/** 档案：唯一的状态文件。 */
export interface SocialData {
  version: number;
  nextId: number;
  lastSyncAt: number;
  /** 通道/会话键 → 已处理到的事件游标（不含）。按会话推进，不互相吞事件。 */
  cursors: Record<string, number>;
  people: Record<string, PersonProfile>;
  groups: Record<string, GroupProfile>;
  lexicon: LexEntry[];
  topics: TopicThread[];
  styleCards: Record<string, StyleCard>;
  review: ReviewItem[];
  /** `group:<id>` → 词 → 统计。 */
  terms: Record<string, Record<string, TermStat>>;
  mainTopicByChannel: Record<string, string>;
  lastSpeakerByChannel: Record<string, { id: string; at: number }>;
  tombstones: SocialTombstone[];
}

/** 读档结果：旧档被丢弃时带原因，不静默清空。 */
export interface SocialArchive {
  data: SocialData;
  discarded?: string;
}

/** 删除一个人的报告：每一类都给出实际删除的数量。 */
export interface SocialDeleteReport {
  person: boolean;
  styleCard: boolean;
  lexicon: number;
  review: number;
  groups: number;
  terms: number;
  topics: number;
}
