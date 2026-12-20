/**
 * 社交画像的分析层：把一封来信折进人物/群画像、话题与词条统计。
 *
 * 只读事件信封上的通用字段（senderKey、meta.sender、meta.target、blobs），不猜平台。
 * 群聊事件只写群画像与群内成员计数；私聊事件只写该人的私聊画像。
 * 词条统计只在群里做（与旧版一致）：私聊内容不成为群词典候选。
 */
import type { EventEnvelope } from 'cortico/core/types.ts';
import { localHour } from '../shared.ts';
import { isIncomingEvent, ownBodyOf, speakerOf } from '../../turn.ts';
import {
  SOCIAL_MAX_CONTEXT,
  SOCIAL_MAX_EMOJI,
  SOCIAL_MAX_EVIDENCE,
  SOCIAL_MAX_TABOO,
  SOCIAL_MAX_TOPIC_KEYWORDS,
  SOCIAL_MAX_TOPIC_MESSAGES,
  SOCIAL_MAX_TOPIC_PARTICIPANTS,
  SOCIAL_MAX_TOPICS_PER_PROFILE,
  SOCIAL_SUMMARY_MAX,
  SOCIAL_MAX_WORDS,
  type GroupProfile,
  type PersonProfile,
  type SocialData,
  type TermPersonStat,
  type TopicThread,
} from './types.ts';
import {
  boundaryEntropy,
  clamp01,
  emojiTokens,
  extractNgrams,
  foldNeighbor,
  foldStyle,
  freshStyle,
  jaccard,
  neighborsOf,
  sentimentScore,
  stickerTokens,
  styleHintOf,
  tokenizeSocial,
  topicLabelOf,
  weekKey,
} from './text.ts';
import {
  foldMember,
  rebuildGroupAggregates,
  refreshGroup,
} from './group.ts';
import { termCount, termFirst, termLast, termNeighbors, termWeeks } from './store.ts';

/** 群聊消息的种类（meta.target.kind / meta.message_type）。 */
const GROUP_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  'group',
  'channel',
  // 旧 QQ 形状里 message_type 数字 1 是群聊、0 是私聊
  // （见 variants/alont1-corpus/src/modules/voice/learn.ts 对真实事件的说明）。
  '1',
]);

/** 话题合并/升级的门槛：只在这里写一次。 */
const TOPIC_MERGE_MIN = 0.2;
const TOPIC_PROMOTE_COUNT = 3;

/** 关系标量的每轮衰减与增量：命名后不再散落魔法数。 */
const STANCE = {
  intimacyDecay: 0.995,
  intimacyGain: 0.005,
  positivityFloor: 0.4,
  trustGain: 0.01,
  reciprocityDecay: 0.98,
  reciprocityGain: 0.02,
  initiativeDecay: 0.98,
  initiativeGain: 0.02,
  initiativeGapSec: 600,
  conflictDecay: 0.99,
  conflictGain: 0.02,
  conflictBelow: -0.3,
} as const;

/** 脱敏：链接、邮箱与长号码不进档案；其余原文保留（画像需要词，不需要标识）。 */
export function redactSocialText(value: string): string {
  return String(value ?? '')
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[邮箱]')
    .replace(/\b\d{11,}\b/g, '[号码]')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface Inbound {
  at: number;
  cursor: number;
  personId: string;
  personName: string;
  groupId: string;
  /** 谈话键：group:<id> 或 private:<id>（或宿主会话键）。 */
  channel: string;
  text: string;
  hasSticker: boolean;
}

/** 一封来信 → 可分析的入站事实；不是来信、没有发言人或没有内容时返回 null。 */
export function inboundOf(event: EventEnvelope): Inbound | null {
  if (!isIncomingEvent(event)) return null;
  const personId = speakerOf(event.meta);
  if (personId === '') return null;
  const at = Date.parse(event.ts);
  if (!Number.isFinite(at)) return null;
  const meta = event.meta ?? {};
  const sender =
    typeof meta['sender'] === 'object' && meta['sender'] !== null
      ? (meta['sender'] as Record<string, unknown>)
      : {};
  const target =
    typeof meta['target'] === 'object' && meta['target'] !== null
      ? (meta['target'] as Record<string, unknown>)
      : {};
  const rawKey = typeof event.senderKey === 'string' ? event.senderKey.trim() : '';
  const kind = String(target['kind'] ?? meta['message_type'] ?? '').toLowerCase();
  const groupId =
    rawKey.startsWith('group:')
      ? rawKey.slice('group:'.length)
      : GROUP_MESSAGE_KINDS.has(kind)
        ? String(target['id'] ?? meta['group_id'] ?? '').slice(0, 80)
        : '';
  const channel = groupId !== '' ? `group:${groupId}` : rawKey.startsWith('private:') ? rawKey : `private:${personId}`;
  const body = ownBodyOf(event).text;
  const text = redactSocialText(body);
  const stickers = stickerTokens(event.blobs as readonly unknown[] | undefined);
  if (text === '' && stickers.length === 0) return null;
  const name = [sender['name'], sender['nickname'], sender['card']].find(
    (item): item is string => typeof item === 'string' && item.trim() !== '',
  );
  return {
    at,
    cursor: event.cursor,
    personId,
    personName: (name ?? '').slice(0, 24),
    groupId,
    channel,
    text,
    hasSticker: stickers.length > 0,
  };
}

/* ── 画像构造 ─────────────────────────────────────────────────── */

function freshPerson(id: string, at: number): PersonProfile {
  return {
    id,
    aliases: [id],
    displayNames: [],
    firstSeen: at,
    lastSeen: at,
    msgCount: 0,
    style: freshStyle(),
    topWords: [],
    catchphrases: [],
    emojiTop: [],
    stickerCount: 0,
    topics: [],
    stance: { role: '朋友', intimacy: 0.1, trust: 0.5, reciprocity: 0.5, initiativeRatio: 0.5, conflict: 0 },
    taboo: [],
    summary: '',
    confidence: 0,
    evidenceIds: [],
  };
}

function freshGroup(id: string, at: number): GroupProfile {
  return {
    id,
    name: '',
    msgCount: 0,
    tokenCount: 0,
    firstSeen: at,
    lastSeen: at,
    style: freshStyle(),
    topWords: [],
    emojiTop: [],
    stickerCount: 0,
    members: {},
    register: '',
    vibe: '',
    norms: [],
    topics: [],
    inJokeIds: [],
    taboo: [],
    botStance: '',
    summary: '',
    confidence: 0,
    evidenceIds: [],
  };
}

function ensurePerson(data: SocialData, id: string, at: number): PersonProfile {
  const existing = data.people[id];
  if (existing !== undefined) return existing;
  // 新记录写五词轴：私聊位置 + 本人主体；旧档没有轴时读路径按 id 映射成同一条。
  const person = { ...freshPerson(id, at), scope: { location: { kind: 'private' as const, id }, subject: id } };
  data.people[id] = person;
  return person;
}

function ensureGroup(data: SocialData, id: string, at: number): GroupProfile {
  const existing = data.groups[id];
  if (existing !== undefined) return existing;
  const group = { ...freshGroup(id, at), scope: { location: { kind: 'group' as const, id } } };
  data.groups[id] = group;
  return group;
}

/* ── 计数表 ──────────────────────────────────────────────────── */

function foldWords(
  list: Array<{ word: string; count: number }>,
  tokens: readonly string[],
  max: number,
): void {
  for (const token of tokens) {
    const found = list.find((item) => item.word === token);
    if (found !== undefined) found.count += 1;
    else list.push({ word: token, count: 1 });
  }
  list.sort((a, b) => b.count - a.count || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  if (list.length > max) list.length = max;
}

function foldEmoji(list: Array<{ emoji: string; count: number }>, emojis: readonly string[]): void {
  for (const emoji of emojis) {
    const found = list.find((item) => item.emoji === emoji);
    if (found !== undefined) found.count += 1;
    else list.push({ emoji, count: 1 });
  }
  list.sort((a, b) => b.count - a.count || (a.emoji < b.emoji ? -1 : a.emoji > b.emoji ? 1 : 0));
  if (list.length > SOCIAL_MAX_EMOJI) list.length = SOCIAL_MAX_EMOJI;
}

function foldTopics(
  list: Array<{ label: string; weight: number; keywords: string[]; lastAt: number }>,
  tokens: readonly string[],
  at: number,
): void {
  const label = tokens.find((token) => token.length >= 2) ?? tokens[0];
  if (label === undefined) return;
  const found = list.find((item) => item.label === label);
  if (found !== undefined) {
    found.weight = Math.round((found.weight + 1) * 100) / 100;
    found.lastAt = at;
    found.keywords = [...new Set([...found.keywords, ...tokens.slice(0, 4)])].slice(0, 8);
  } else {
    list.push({ label, weight: 1, keywords: tokens.slice(0, 6), lastAt: at });
  }
  list.sort((a, b) => b.weight - a.weight);
  if (list.length > SOCIAL_MAX_TOPICS_PER_PROFILE) list.length = SOCIAL_MAX_TOPICS_PER_PROFILE;
}

function pushEvidence(list: string[], cursor: number): void {
  list.push(`m@${cursor}`);
  if (list.length > SOCIAL_MAX_EVIDENCE) list.splice(0, list.length - SOCIAL_MAX_EVIDENCE);
}

/* ── 画像汇总 ───────────────────────────────────────────────── */

/** 一句话画像：模板合成，带「印象」限定，不写成事实。 */
export function summarizePerson(person: PersonProfile): string {
  if (person.msgCount === 0) return '';
  const hints = styleHintOf(person.style).split('、').filter(Boolean).slice(0, 3);
  const topics = person.topics.slice(0, 3).map((topic) => topic.label);
  const bits = [
    person.displayNames[0] ?? person.id,
    `聊过 ${person.msgCount} 句`,
    hints.length > 0 ? `印象是${hints.join('、')}` : '',
    topics.length > 0 ? `常聊 ${topics.join('、')}` : '',
    person.taboo.length > 0 ? `别碰 ${person.taboo.slice(0, 3).join('、')}` : '',
  ].filter(Boolean);
  return `${bits.join('；')}。（印象，可能不准）`.slice(0, SOCIAL_SUMMARY_MAX);
}

function refreshPerson(person: PersonProfile, data: SocialData): void {
  person.catchphrases = person.topWords.slice(0, 5).map((item) => ({ ...item }));
  person.confidence = clamp01(person.msgCount / 50);
  person.summary = summarizePerson(person);
  const hints = styleHintOf(person.style).split('、').filter(Boolean);
  data.styleCards[`person:${person.id}`] = {
    scope: 'person',
    scopeId: person.id,
    tone: hints[0] ?? '',
    length: person.style.avgChars <= 12 ? '短句' : person.style.avgChars > 40 ? '长段' : '中短句',
    emoji: person.style.emojiRatio > 0.15 ? '常带表情' : '',
    sticker: person.style.stickerRatio > 0.1 ? '爱发表情包' : '',
    punctuation: person.style.noPunctRatio > 0.5 ? '少打句号' : '',
    humor: person.style.repeatRatio > 0.2 ? '爱重复/刷梗' : '',
    taboo: person.taboo.slice(0, SOCIAL_MAX_TABOO),
    confidence: person.confidence,
    updatedAt: person.lastSeen,
  };
}

/* ── 话题 ────────────────────────────────────────────────────── */

function trackTopic(data: SocialData, input: Inbound, tokens: readonly string[]): void {
  const channel = input.channel;
  const open = data.topics.filter((thread) => thread.channel === channel && thread.status !== 'closed');
  const mainId = data.mainTopicByChannel[channel];
  const main = open.find((thread) => thread.id === mainId) ?? open.find((thread) => thread.status === 'main');
  let best: TopicThread | undefined;
  let bestScore = 0;
  for (const thread of open) {
    const score = jaccard(tokens, thread.keywords);
    if (score > bestScore) {
      bestScore = score;
      best = thread;
    }
  }
  if (best !== undefined && bestScore >= TOPIC_MERGE_MIN) {
    appendTopic(best, input, tokens);
    if (
      best.status === 'tangent' &&
      best.count >= TOPIC_PROMOTE_COUNT &&
      main !== undefined &&
      main.id !== best.id
    ) {
      main.status = 'closed';
      best.status = 'main';
      data.mainTopicByChannel[channel] = best.id;
    }
    return;
  }
  const thread: TopicThread = {
    id: `t${data.nextId++}`,
    channel,
    label: topicLabelOf(input.text) || '闲聊',
    keywords: tokens.slice(0, 8),
    startedAt: input.at,
    lastAt: input.at,
    messageIds: [],
    status: main === undefined ? 'main' : 'tangent',
    ...(main === undefined ? {} : { parentId: main.id }),
    participants: [input.personId],
    summary: '',
    count: 0,
  };
  appendTopic(thread, input, tokens);
  data.topics.push(thread);
  if (main === undefined) data.mainTopicByChannel[channel] = thread.id;
}

function appendTopic(thread: TopicThread, input: Inbound, tokens: readonly string[]): void {
  thread.lastAt = input.at;
  thread.count += 1;
  thread.messageIds = [...thread.messageIds, `m@${input.cursor}`].slice(-SOCIAL_MAX_TOPIC_MESSAGES);
  if (!thread.participants.includes(input.personId)) {
    thread.participants = [...thread.participants, input.personId].slice(0, SOCIAL_MAX_TOPIC_PARTICIPANTS);
  }
  thread.keywords = [...new Set([...thread.keywords, ...tokens])].slice(0, SOCIAL_MAX_TOPIC_KEYWORDS);
  if (thread.count % 3 === 0) thread.summary = thread.keywords.slice(0, 5).join('、');
}

/* ── 词条统计（只在群里） ────────────────────────────────────── */

function foldTerm(
  data: SocialData,
  scope: string,
  term: string,
  personId: string,
  at: number,
  text: string,
): void {
  const map = data.terms[scope] ?? (data.terms[scope] = {});
  const stat = map[term] ?? (map[term] = { byPerson: {} });
  const person: TermPersonStat =
    stat.byPerson[personId] ??
    (stat.byPerson[personId] = { count: 0, first: at, last: at, byWeek: {}, left: {}, right: {} });
  person.count += 1;
  person.first = Math.min(person.first, at);
  person.last = Math.max(person.last, at);
  const week = weekKey(at);
  person.byWeek[week] = (person.byWeek[week] ?? 0) + 1;
  const near = neighborsOf(text, term);
  for (const token of near.left) foldNeighbor(person.left, token);
  for (const token of near.right) foldNeighbor(person.right, token);
}

function recordTerms(data: SocialData, input: Inbound): void {
  if (input.groupId === '') return;
  const scope = `group:${input.groupId}`;
  for (const term of extractNgrams(input.text).keys()) {
    foldTerm(data, scope, term, input.personId, input.at, input.text);
  }
}

/**
 * 候选门槛要用的一个词的聚合视图（只读，不改档案）。
 * 聚合全部走 store 的 byPerson 正本，不在这里另算一套。
 */
export function termView(data: SocialData, scope: string, term: string): {
  count: number;
  first: number;
  last: number;
  weeks: Record<string, number>;
  entropy: number;
} | undefined {
  const stat = data.terms[scope]?.[term];
  if (stat === undefined) return undefined;
  const near = termNeighbors(stat);
  return {
    count: termCount(stat),
    first: termFirst(stat),
    last: termLast(stat),
    weeks: termWeeks(stat),
    entropy: boundaryEntropy(near.left, near.right),
  };
}

/* ── 单封来信 ────────────────────────────────────────────────── */

/**
 * 折进一封来信。
 * 群聊写群画像 + 成员贡献 + 词条统计；私聊只写本人画像。
 * timezone 只用于小时桶：风格指纹必须按宿主时区，不按进程本地时区。
 */
export function applyInbound(data: SocialData, input: Inbound, timezone = 'UTC'): void {
  const tokens = [...tokenizeSocial(input.text), ...(input.hasSticker ? ['[表情包]'] : [])];
  const emojis = emojiTokens(input.text);
  const channel = input.channel;
  const last = data.lastSpeakerByChannel[channel];
  const gapSec = last === undefined ? 0 : Math.max(0, (input.at - last.at) / 1000);
  const alternated = last !== undefined && last.id !== input.personId;
  data.lastSpeakerByChannel[channel] = { id: input.personId, at: input.at };
  const hour = localHour(new Date(input.at), timezone);

  if (input.groupId !== '') {
    const group = ensureGroup(data, input.groupId, input.at);
    group.lastSeen = Math.max(group.lastSeen, input.at);
    foldMember(group, input.personId, input.at, tokens, emojis, input.hasSticker, {
      text: input.text || '[表情]',
      at: input.at,
      gapSec,
      hasSticker: input.hasSticker,
      hour,
    });
    // 群级聚合由成员贡献现算：删除某人后重算同一函数即可，不留残影。
    rebuildGroupAggregates(group);
    foldTopics(group.topics, tokens, input.at);
    pushEvidence(group.evidenceIds, input.cursor);
    refreshGroup(group, data);
    recordTerms(data, input);
  } else {
    const person = ensurePerson(data, input.personId, input.at);
    person.msgCount += 1;
    person.lastSeen = Math.max(person.lastSeen, input.at);
    if (input.personName !== '' && !person.displayNames.includes(input.personName)) {
      person.displayNames = [input.personName, ...person.displayNames].slice(0, 4);
    }
    if (!person.aliases.includes(input.personId)) person.aliases.push(input.personId);
    const sentiment = sentimentScore(input.text);
    const stance = person.stance;
    stance.intimacy = clamp01(
      stance.intimacy * STANCE.intimacyDecay +
        STANCE.intimacyGain * (sentiment > 0 ? 1 : STANCE.positivityFloor),
    );
    stance.trust = clamp01(stance.trust + sentiment * STANCE.trustGain);
    stance.reciprocity = clamp01(
      stance.reciprocity * STANCE.reciprocityDecay + (alternated ? STANCE.reciprocityGain : 0),
    );
    stance.initiativeRatio = clamp01(
      stance.initiativeRatio * STANCE.initiativeDecay +
        (gapSec > STANCE.initiativeGapSec ? STANCE.initiativeGain : 0),
    );
    stance.conflict = clamp01(
      stance.conflict * STANCE.conflictDecay + (sentiment < STANCE.conflictBelow ? STANCE.conflictGain : 0),
    );
    foldStyle(person.style, {
      text: input.text || '[表情]',
      at: input.at,
      gapSec,
      hasSticker: input.hasSticker,
      hour,
    });
    foldWords(person.topWords, tokens, SOCIAL_MAX_WORDS);
    foldEmoji(person.emojiTop, emojis);
    if (input.hasSticker) person.stickerCount += 1;
    foldTopics(person.topics, tokens, input.at);
    pushEvidence(person.evidenceIds, input.cursor);
    refreshPerson(person, data);
  }

  trackTopic(data, input, tokens);
}

/** 上下文只取群话题标签与高频词：不复制原始消息。 */
export function contextOf(data: SocialData, groupId: string): string[] {
  const group = data.groups[groupId];
  if (group === undefined) return [];
  const topics = group.topics.slice(0, 2).map((topic) => topic.label);
  const words = group.topWords.slice(0, 2).map((item) => item.word);
  return [...new Set([...topics, ...words])].slice(0, 3).map((item) => item.slice(0, SOCIAL_MAX_CONTEXT));
}
