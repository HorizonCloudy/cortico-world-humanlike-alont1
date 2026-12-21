/**
 * 群画像的聚合与摘要。
 *
 * 群级聚合（消息数、token、风格、词频、表情、表情包）全部从「按人分开的成员贡献」现算：
 * 删除一个人时只要删掉他的成员项再重算，群摘要与聚合里不会留他的残影。
 * 摘要文字只描述群，不点名任何人的私聊内容。
 */
import {
  SOCIAL_MAX_EMOJI,
  SOCIAL_MAX_IN_JOKES,
  SOCIAL_MAX_MEMBER_WORDS,
  SOCIAL_MAX_MEMBERS,
  SOCIAL_MAX_NORMS,
  SOCIAL_MAX_TABOO,
  SOCIAL_MAX_WORDS,
  type GroupMember,
  type GroupProfile,
  type SocialData,
  type StyleFingerprint,
} from './types.ts';
import { foldStyle, freshStyle, registerOf, styleHintOf } from './text.ts';

/** 计数表按次数取前 N（同次数按字面排，保证重算稳定）。 */
function topCounts(counts: Record<string, number>, max: number): Record<string, number> {
  const entries = Object.entries(counts);
  if (entries.length <= max) return counts;
  return Object.fromEntries(
    entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, max),
  );
}

/** 风格指纹里按权重平均的数值字段（activeHours 单独累加，messages 单独求和）。 */
const STYLE_WEIGHTED_KEYS = [
  'avgChars',
  'shortRatio',
  'questionRatio',
  'exclaimRatio',
  'ellipsisRatio',
  'noPunctRatio',
  'emojiRatio',
  'stickerRatio',
  'kaomojiRatio',
  'latinRatio',
  'repeatRatio',
  'medianGapSec',
] as const satisfies ReadonlyArray<keyof StyleFingerprint>;

export interface MemberStyleInput {
  readonly text: string;
  readonly at: number;
  readonly gapSec: number;
  readonly hasSticker: boolean;
  readonly hour: number;
}

/**
 * 把一条群消息折进成员贡献（成员项本身）。成员已满时返回 false，调用方仍照常处理群级话题。
 */
export function foldMember(
  group: GroupProfile,
  personId: string,
  at: number,
  tokens: readonly string[],
  emojis: readonly string[],
  hasSticker: boolean,
  styleInput: MemberStyleInput,
): boolean {
  let member: GroupMember | undefined = group.members[personId];
  if (member === undefined) {
    if (Object.keys(group.members).length >= SOCIAL_MAX_MEMBERS) return false;
    member = { count: 0, first: at, last: at };
    group.members[personId] = member;
  }
  member.count += 1;
  member.first = Math.min(member.first, at);
  member.last = Math.max(member.last, at);
  member.tokens = (member.tokens ?? 0) + tokens.length;
  const words = member.words ?? (member.words = {});
  for (const token of tokens) words[token] = (words[token] ?? 0) + 1;
  const emoji = member.emoji ?? (member.emoji = {});
  for (const item of emojis) emoji[item] = (emoji[item] ?? 0) + 1;
  // 写入就封顶：只靠读档裁剪的话，长群里每条消息都在把整张表越写越大。
  member.words = topCounts(words, SOCIAL_MAX_MEMBER_WORDS);
  member.emoji = topCounts(emoji, SOCIAL_MAX_EMOJI);
  if (hasSticker) member.stickers = (member.stickers ?? 0) + 1;
  const style = member.style ?? (member.style = freshStyle());
  foldStyle(style, styleInput);
  return true;
}

/** 成员风格按发言数加权平均；旧档没有风格时退回空指纹。 */
function styleFromMembers(group: GroupProfile): StyleFingerprint {
  const out = freshStyle();
  let weight = 0;
  for (const member of Object.values(group.members)) {
    const style = member.style;
    if (style === undefined) continue;
    const w = Math.max(1, member.count);
    weight += w;
    for (const key of STYLE_WEIGHTED_KEYS) out[key] += style[key] * w;
    out.messages += style.messages;
    for (let hour = 0; hour < 24; hour += 1) out.activeHours[hour] += style.activeHours[hour] ?? 0;
  }
  if (weight > 0) {
    for (const key of STYLE_WEIGHTED_KEYS) out[key] = out[key] / weight;
  }
  return out;
}

function topWordsOf(group: GroupProfile): Array<{ word: string; count: number }> {
  const merged: Record<string, number> = {};
  for (const member of Object.values(group.members)) {
    for (const [word, count] of Object.entries(member.words ?? {})) {
      merged[word] = (merged[word] ?? 0) + count;
    }
  }
  return Object.entries(merged)
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0))
    .slice(0, SOCIAL_MAX_WORDS);
}

function emojiOf(group: GroupProfile): Array<{ emoji: string; count: number }> {
  const merged: Record<string, number> = {};
  for (const member of Object.values(group.members)) {
    for (const [emoji, count] of Object.entries(member.emoji ?? {})) {
      merged[emoji] = (merged[emoji] ?? 0) + count;
    }
  }
  return Object.entries(merged)
    .map(([emoji, count]) => ({ emoji, count }))
    .sort((a, b) => b.count - a.count || (a.emoji < b.emoji ? -1 : a.emoji > b.emoji ? 1 : 0))
    .slice(0, SOCIAL_MAX_EMOJI);
}

/** 从成员贡献重算群级聚合；删除成员后调用即可。 */
export function rebuildGroupAggregates(group: GroupProfile): void {
  let messages = 0;
  let tokens = 0;
  let stickers = 0;
  let lastSeen = group.firstSeen;
  for (const member of Object.values(group.members)) {
    messages += member.count;
    tokens += member.tokens ?? 0;
    stickers += member.stickers ?? 0;
    lastSeen = Math.max(lastSeen, member.last);
  }
  group.msgCount = messages;
  group.tokenCount = tokens;
  group.stickerCount = stickers;
  group.lastSeen = lastSeen;
  group.style = styleFromMembers(group);
  group.topWords = topWordsOf(group);
  group.emojiTop = emojiOf(group);
}

function vibeOf(group: GroupProfile): string {
  if (group.msgCount < 10) return '样本还少';
  if (group.style.stickerRatio > 0.15 || group.style.emojiRatio > 0.2) return '热闹、爱用表情';
  if (group.style.avgChars > 40) return '偏长文讨论';
  if (group.style.questionRatio > 0.2) return '爱互相追问';
  return '节奏平稳';
}

function normsOf(group: GroupProfile): string[] {
  const norms: string[] = [];
  if (group.style.noPunctRatio > 0.6) norms.push('不太讲究标点');
  if (group.style.shortRatio > 0.5) norms.push('短句快刷');
  if (group.style.emojiRatio > 0.15) norms.push('表情常见');
  if (group.style.stickerRatio > 0.1) norms.push('表情包常见');
  return norms.slice(0, SOCIAL_MAX_NORMS);
}

/** 群级一句话：只描述群，不点名任何人的私聊内容。 */
export function summarizeGroup(group: GroupProfile): string {
  if (group.msgCount === 0) return '';
  const members = Object.keys(group.members).length;
  const bits = [
    group.name !== '' ? group.name : group.id,
    `${group.msgCount} 条消息、${members} 人`,
    group.register !== '' ? group.register : '',
    group.inJokeIds.length > 0 ? `内部梗 ${group.inJokeIds.length} 条已收录` : '',
  ].filter(Boolean);
  return `${bits.join('；')}。（印象，可能不准）`;
}

function botStanceOf(group: GroupProfile, inJokes: readonly string[]): string {
  const tone = group.vibe === '' ? '群气质待观察' : group.vibe;
  const jokes = inJokes.length === 0 ? '' : `；已知内部梗：${inJokes.slice(0, 5).join('、')}`;
  return `${tone}${jokes}。（印象，可能不准）`;
}

/**
 * 重算群的派生字段与风格卡。词典扫描只做一次：
 * 只认群作用域的条目，按人的同 id 条目不会混进群内部梗。
 */
export function refreshGroup(group: GroupProfile, data: SocialData): void {
  group.register = registerOf(group.style, group.msgCount);
  group.vibe = vibeOf(group);
  group.norms = normsOf(group);
  const entries = data.lexicon.filter(
    (entry) => entry.scope === 'group' && entry.scopeId === group.id && entry.status === 'approved',
  );
  group.inJokeIds = entries
    .filter((entry) => entry.type === 'in-joke')
    .map((entry) => entry.id)
    .slice(0, SOCIAL_MAX_IN_JOKES);
  group.botStance = botStanceOf(group, entries.map((entry) => entry.term));
  group.confidence = Math.min(1, group.msgCount / 100);
  group.summary = summarizeGroup(group);
  const hints = styleHintOf(group.style).split('、').filter(Boolean);
  data.styleCards[`group:${group.id}`] = {
    scope: 'group',
    scopeId: group.id,
    tone: hints[0] ?? '',
    length: group.style.avgChars <= 12 ? '短句' : group.style.avgChars > 40 ? '长段' : '中短句',
    emoji: group.style.emojiRatio > 0.15 ? '常带表情' : '',
    sticker: group.style.stickerRatio > 0.1 ? '爱发表情包' : '',
    punctuation: group.style.noPunctRatio > 0.5 ? '少打句号' : '',
    humor: group.style.repeatRatio > 0.2 ? '爱重复/刷梗' : '',
    taboo: group.taboo.slice(0, SOCIAL_MAX_TABOO),
    confidence: group.confidence,
    updatedAt: group.lastSeen,
  };
}

/** 审核结果或成员变化后重算群摘要。 */
export function refreshGroupSummary(data: SocialData, groupId: string): void {
  const group = data.groups[groupId];
  if (group !== undefined) refreshGroup(group, data);
}
