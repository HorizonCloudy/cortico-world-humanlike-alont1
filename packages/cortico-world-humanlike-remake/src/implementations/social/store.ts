/**
 * 社交档案：读档清洗、原子保存、保留期、上限淘汰、按人删除与导出。
 *
 * 档案是本模块唯一的状态文件（index.json）。读档只保留能用的字段，坏项丢弃；
 * 版本不符时整档丢弃并把原因交给工具回执（不静默清空）。
 * 写入由 shared.saveState 整体替换；附注渲染路径只读，从不写档案。
 *
 * 作用域正本是「按人分开」的：群词条统计里每个人的计数分开存，
 * 删除一个人时可以精确扣掉他的贡献，而不是只删一张画像、留一堆聚合残影。
 */
import type { ImplementationContext } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { isRecord } from '../../util.ts';
import { DAY_MS, saveState } from '../shared.ts';
import { parsedScopeAxes } from '../scope-bridge.ts';
import {
  LEX_STATUSES,
  LEX_TYPES,
  REVIEW_KINDS,
  REVIEW_STATUSES,
  SOCIAL_MAX_ALIASES,
  SOCIAL_MAX_BY_WEEK,
  SOCIAL_MAX_DISPLAY_NAMES,
  SOCIAL_MAX_EMOJI,
  SOCIAL_MAX_EVIDENCE,
  SOCIAL_MAX_GROUPS,
  SOCIAL_MAX_LEXICON,
  SOCIAL_MAX_MEMBER_WORDS,
  SOCIAL_MAX_MEMBERS,
  SOCIAL_MAX_NEIGHBOR_KEYS,
  SOCIAL_MAX_PEOPLE,
  SOCIAL_MAX_REVIEW,
  SOCIAL_MAX_TABOO,
  SOCIAL_MAX_TERMS_PER_SCOPE,
  SOCIAL_MAX_TOMBSTONES,
  SOCIAL_MAX_TOPIC_KEYWORDS,
  SOCIAL_MAX_TOPIC_MESSAGES,
  SOCIAL_MAX_TOPIC_PARTICIPANTS,
  SOCIAL_MAX_TOPICS,
  SOCIAL_MAX_TOPICS_PER_PROFILE,
  SOCIAL_MAX_WORDS,
  SOCIAL_RETENTION_DAYS,
  SOCIAL_STATE_NAME,
  SOCIAL_STATE_VERSION,
  TOPIC_STATUSES,
  type GroupProfile,
  type LexEntry,
  type PersonProfile,
  type ReviewItem,
  type SocialArchive,
  type SocialData,
  type SocialDeleteReport,
  type StyleCard,
  type TermPersonStat,
  type TermStat,
  type TopicThread,
} from './types.ts';
import { freshStyle, redactSocialText } from './text.ts';
import { rebuildGroupAggregates, refreshGroupSummary } from './group.ts';

/* ── 空档与清洗 ───────────────────────────────────────────────── */

export function emptySocialData(): SocialData {
  return {
    version: SOCIAL_STATE_VERSION,
    nextId: 1,
    lastSyncAt: 0,
    cursors: {},
    people: {},
    groups: {},
    lexicon: [],
    topics: [],
    styleCards: {},
    review: [],
    terms: {},
    mainTopicByChannel: {},
    lastSpeakerByChannel: {},
    tombstones: [],
  };
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

const stringList = (value: unknown, max: number): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, max) : [];

// 昵称与摘要直接拼进附注：旧档里可能存着换行或链接，读档时一并压平脱敏。
const nameList = (value: unknown, max: number): string[] =>
  stringList(value, max).map((item) => redactSocialText(item)).filter((item) => item !== '');

const numberRecord = (value: unknown, max: number): Record<string, number> => {
  if (!isRecord(value)) return {};
  const entries = Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
    .sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, max));
};

function styleOf(value: unknown): PersonProfile['style'] {
  const fresh = freshStyle();
  if (!isRecord(value)) return fresh;
  for (const key of Object.keys(fresh) as Array<keyof typeof fresh>) {
    if (key === 'activeHours') continue;
    const number = finite(value[key]);
    if (number !== undefined) (fresh[key] as number) = Math.max(0, number);
  }
  const hours = value['activeHours'];
  if (Array.isArray(hours)) {
    fresh.activeHours = Array.from({ length: 24 }, (_, index) => finite(hours[index]) ?? 0);
  }
  return fresh;
}

function topicsOf(value: unknown): PersonProfile['topics'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item) => ({
      label: text(item['label']) ?? '',
      weight: finite(item['weight']) ?? 0,
      keywords: stringList(item['keywords'], 8),
      lastAt: finite(item['lastAt']) ?? 0,
    }))
    .filter((item) => item.label !== '')
    .slice(0, SOCIAL_MAX_TOPICS_PER_PROFILE);
}

function wordsOf(value: unknown): Array<{ word: string; count: number }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item) => ({ word: text(item['word']) ?? '', count: finite(item['count']) ?? 0 }))
    .filter((item) => item.word !== '' && item.count > 0)
    .slice(0, SOCIAL_MAX_WORDS);
}

function emojiOf(value: unknown): Array<{ emoji: string; count: number }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item) => ({ emoji: text(item['emoji']) ?? '', count: finite(item['count']) ?? 0 }))
    .filter((item) => item.emoji !== '' && item.count > 0)
    .slice(0, SOCIAL_MAX_EMOJI);
}

function stanceOf(value: unknown): PersonProfile['stance'] {
  const record = isRecord(value) ? value : {};
  const ratio = (key: string, fallback: number): number =>
    Math.max(0, Math.min(1, finite(record[key]) ?? fallback));
  return {
    role: redactSocialText(text(record['role']) ?? '') || '朋友',
    intimacy: ratio('intimacy', 0.1),
    trust: ratio('trust', 0.5),
    reciprocity: ratio('reciprocity', 0.5),
    initiativeRatio: ratio('initiativeRatio', 0.5),
    conflict: ratio('conflict', 0),
  };
}

function personOf(id: string, value: unknown): PersonProfile | undefined {
  if (!isRecord(value)) return undefined;
  const firstSeen = finite(value['firstSeen']) ?? 0;
  const scope = parsedScopeAxes(value['scope']);
  return {
    id,
    ...(scope === undefined ? {} : { scope }),
    aliases: stringList(value['aliases'], SOCIAL_MAX_ALIASES),
    displayNames: nameList(value['displayNames'], SOCIAL_MAX_DISPLAY_NAMES),
    firstSeen,
    lastSeen: finite(value['lastSeen']) ?? firstSeen,
    msgCount: Math.max(0, Math.floor(finite(value['msgCount']) ?? 0)),
    style: styleOf(value['style']),
    topWords: wordsOf(value['topWords']),
    catchphrases: wordsOf(value['catchphrases']),
    emojiTop: emojiOf(value['emojiTop']),
    stickerCount: Math.max(0, Math.floor(finite(value['stickerCount']) ?? 0)),
    topics: topicsOf(value['topics']),
    stance: stanceOf(value['stance']),
    taboo: nameList(value['taboo'], SOCIAL_MAX_TABOO),
    summary: redactSocialText(text(value['summary']) ?? ''),
    confidence: Math.max(0, Math.min(1, finite(value['confidence']) ?? 0)),
    evidenceIds: stringList(value['evidenceIds'], SOCIAL_MAX_EVIDENCE),
  };
}

function groupOf(id: string, value: unknown): GroupProfile | undefined {
  if (!isRecord(value)) return undefined;
  const firstSeen = finite(value['firstSeen']) ?? 0;
  const members: GroupProfile['members'] = {};
  if (isRecord(value['members'])) {
    for (const [personId, raw] of Object.entries(value['members']).slice(0, SOCIAL_MAX_MEMBERS)) {
      if (!isRecord(raw)) continue;
      members[personId] = {
        count: Math.max(0, Math.floor(finite(raw['count']) ?? 0)),
        first: finite(raw['first']) ?? firstSeen,
        last: finite(raw['last']) ?? firstSeen,
        ...(finite(raw['tokens']) === undefined ? {} : { tokens: Math.max(0, Math.floor(finite(raw['tokens'])!)) }),
        ...(isRecord(raw['words']) ? { words: numberRecord(raw['words'], SOCIAL_MAX_MEMBER_WORDS) } : {}),
        ...(isRecord(raw['emoji']) ? { emoji: numberRecord(raw['emoji'], SOCIAL_MAX_EMOJI) } : {}),
        ...(finite(raw['stickers']) === undefined ? {} : { stickers: Math.max(0, Math.floor(finite(raw['stickers'])!)) }),
        ...(isRecord(raw['style']) ? { style: styleOf(raw['style']) } : {}),
      };
    }
  }
  return {
    id,
    ...(parsedScopeAxes(value['scope']) === undefined
      ? {}
      : { scope: parsedScopeAxes(value['scope']) }),
    name: text(value['name']) ?? '',
    msgCount: Math.max(0, Math.floor(finite(value['msgCount']) ?? 0)),
    tokenCount: Math.max(0, Math.floor(finite(value['tokenCount']) ?? 0)),
    firstSeen,
    lastSeen: finite(value['lastSeen']) ?? firstSeen,
    style: styleOf(value['style']),
    topWords: wordsOf(value['topWords']),
    emojiTop: emojiOf(value['emojiTop']),
    stickerCount: Math.max(0, Math.floor(finite(value['stickerCount']) ?? 0)),
    members,
    register: text(value['register']) ?? '',
    vibe: text(value['vibe']) ?? '',
    norms: stringList(value['norms'], 8),
    topics: topicsOf(value['topics']),
    inJokeIds: stringList(value['inJokeIds'], 40),
    taboo: stringList(value['taboo'], 6),
    botStance: text(value['botStance']) ?? '',
    summary: redactSocialText(text(value['summary']) ?? ''),
    confidence: Math.max(0, Math.min(1, finite(value['confidence']) ?? 0)),
    evidenceIds: stringList(value['evidenceIds'], 12),
  };
}

function lexOf(value: unknown): LexEntry | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value['id']);
  const term = text(value['term']);
  const status = LEX_STATUSES.find((item) => item === value['status']);
  if (id === undefined || term === undefined || status === undefined) return undefined;
  return {
    id,
    term,
    normalized: text(value['normalized']) ?? term.toLowerCase(),
    type: LEX_TYPES.find((item) => item === value['type']) ?? 'slang',
    scope: value['scope'] === 'global' || value['scope'] === 'person' ? value['scope'] : 'group',
    scopeId: text(value['scopeId']) ?? '',
    meaning: redactSocialText(text(value['meaning']) ?? ''),
    usage: text(value['usage']) ?? '',
    origin: text(value['origin']) ?? '',
    examples: stringList(value['examples'], 3),
    firstSeen: finite(value['firstSeen']) ?? 0,
    lastSeen: finite(value['lastSeen']) ?? 0,
    count: Math.max(0, Math.floor(finite(value['count']) ?? 0)),
    burst: Math.max(0, finite(value['burst']) ?? 0),
    confidence: Math.max(0, Math.min(1, finite(value['confidence']) ?? 0)),
    status,
    updatedAt: finite(value['updatedAt']) ?? 0,
  };
}

function reviewOf(value: unknown): ReviewItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value['id']);
  const term = text(value['term']);
  const kind = REVIEW_KINDS.find((item) => item === value['kind']);
  const status = REVIEW_STATUSES.find((item) => item === value['status']);
  if (id === undefined || term === undefined || kind === undefined || status === undefined) return undefined;
  const decidedAt = finite(value['decidedAt']);
  return {
    id,
    kind,
    term,
    scope: value['scope'] === 'global' || value['scope'] === 'person' ? value['scope'] : 'group',
    scopeId: text(value['scopeId']) ?? '',
    context: stringList(value['context'], 3),
    suggestion: text(value['suggestion']) ?? '',
    confidence: Math.max(0, Math.min(1, finite(value['confidence']) ?? 0)),
    status,
    createdAt: finite(value['createdAt']) ?? 0,
    ...(decidedAt === undefined ? {} : { decidedAt }),
  };
}

function topicOf(value: unknown): TopicThread | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value['id']);
  const channel = text(value['channel']);
  if (id === undefined || channel === undefined) return undefined;
  const status = TOPIC_STATUSES.find((item) => item === value['status']) ?? 'tangent';
  const parentId = text(value['parentId']);
  return {
    id,
    channel,
    label: text(value['label']) ?? '闲聊',
    keywords: stringList(value['keywords'], SOCIAL_MAX_TOPIC_KEYWORDS),
    startedAt: finite(value['startedAt']) ?? 0,
    lastAt: finite(value['lastAt']) ?? 0,
    messageIds: stringList(value['messageIds'], SOCIAL_MAX_TOPIC_MESSAGES),
    status,
    ...(parentId === undefined ? {} : { parentId }),
    participants: stringList(value['participants'], SOCIAL_MAX_TOPIC_PARTICIPANTS),
    summary: redactSocialText(text(value['summary']) ?? ''),
    count: Math.max(0, Math.floor(finite(value['count']) ?? 0)),
  };
}

function styleCardOf(key: string, value: unknown): StyleCard | undefined {
  if (!isRecord(value)) return undefined;
  const scope = value['scope'] === 'group' ? 'group' : value['scope'] === 'person' ? 'person' : undefined;
  const scopeId = text(value['scopeId']);
  if (scope === undefined || scopeId === undefined || key !== `${scope}:${scopeId}`) return undefined;
  return {
    scope,
    scopeId,
    tone: text(value['tone']) ?? '',
    length: text(value['length']) ?? '',
    emoji: text(value['emoji']) ?? '',
    sticker: text(value['sticker']) ?? '',
    punctuation: text(value['punctuation']) ?? '',
    humor: text(value['humor']) ?? '',
    taboo: stringList(value['taboo'], 6),
    confidence: Math.max(0, Math.min(1, finite(value['confidence']) ?? 0)),
    updatedAt: finite(value['updatedAt']) ?? 0,
  };
}

function termPersonOf(value: unknown): TermPersonStat | undefined {
  if (!isRecord(value)) return undefined;
  return {
    count: Math.max(0, Math.floor(finite(value['count']) ?? 0)),
    first: finite(value['first']) ?? 0,
    last: finite(value['last']) ?? 0,
    byWeek: numberRecord(value['byWeek'], SOCIAL_MAX_BY_WEEK),
    left: numberRecord(value['left'], SOCIAL_MAX_NEIGHBOR_KEYS),
    right: numberRecord(value['right'], SOCIAL_MAX_NEIGHBOR_KEYS),
  };
}

/**
 * 读档：只认同一版本的档案；版本不符/形状不对时返回空档并带原因。
 * 坏的人/群/词条逐项丢弃，不因一条坏数据丢掉整档。
 */
export function readSocialArchive(raw: unknown): SocialArchive {
  if (raw === undefined) return { data: emptySocialData() };
  if (!isRecord(raw)) return { data: emptySocialData(), discarded: '档案不是对象' };
  if (raw['version'] !== SOCIAL_STATE_VERSION) {
    return {
      data: emptySocialData(),
      discarded: `档案版本 ${String(raw['version'])} 与当前 ${SOCIAL_STATE_VERSION} 不符`,
    };
  }
  const data = emptySocialData();
  data.nextId = Math.max(1, Math.floor(finite(raw['nextId']) ?? 1));
  data.lastSyncAt = finite(raw['lastSyncAt']) ?? 0;
  if (isRecord(raw['cursors'])) {
    for (const [key, value] of Object.entries(raw['cursors'])) {
      const cursor = finite(value);
      if (cursor !== undefined) data.cursors[key] = cursor;
    }
  }
  if (isRecord(raw['people'])) {
    for (const [id, value] of Object.entries(raw['people'])) {
      const person = personOf(id, value);
      if (person !== undefined) data.people[id] = person;
    }
  }
  if (isRecord(raw['groups'])) {
    for (const [id, value] of Object.entries(raw['groups'])) {
      const group = groupOf(id, value);
      if (group !== undefined) data.groups[id] = group;
    }
  }
  if (Array.isArray(raw['lexicon'])) {
    data.lexicon = raw['lexicon'].map(lexOf).filter((item): item is LexEntry => item !== undefined);
  }
  if (Array.isArray(raw['topics'])) {
    data.topics = raw['topics'].map(topicOf).filter((item): item is TopicThread => item !== undefined);
  }
  if (isRecord(raw['styleCards'])) {
    for (const [key, value] of Object.entries(raw['styleCards'])) {
      const card = styleCardOf(key, value);
      if (card !== undefined) data.styleCards[key] = card;
    }
  }
  if (Array.isArray(raw['review'])) {
    data.review = raw['review'].map(reviewOf).filter((item): item is ReviewItem => item !== undefined);
  }
  if (isRecord(raw['terms'])) {
    for (const [scope, map] of Object.entries(raw['terms'])) {
      if (!isRecord(map)) continue;
      const cleaned: Record<string, TermStat> = {};
      for (const [term, stat] of Object.entries(map)) {
        if (!isRecord(stat) || !isRecord(stat['byPerson'])) continue;
        const byPerson: Record<string, TermPersonStat> = {};
        for (const [personId, rawPerson] of Object.entries(stat['byPerson'])) {
          const person = termPersonOf(rawPerson);
          if (person !== undefined && person.count > 0) byPerson[personId] = person;
        }
        if (Object.keys(byPerson).length > 0) cleaned[term] = { byPerson };
      }
      data.terms[scope] = cleaned;
    }
  }
  if (isRecord(raw['mainTopicByChannel'])) {
    for (const [key, value] of Object.entries(raw['mainTopicByChannel'])) {
      if (typeof value === 'string') data.mainTopicByChannel[key] = value;
    }
  }
  if (isRecord(raw['lastSpeakerByChannel'])) {
    for (const [key, value] of Object.entries(raw['lastSpeakerByChannel'])) {
      if (!isRecord(value)) continue;
      const id = text(value['id']);
      const at = finite(value['at']);
      if (id !== undefined && at !== undefined) data.lastSpeakerByChannel[key] = { id, at };
    }
  }
  if (Array.isArray(raw['tombstones'])) {
    data.tombstones = raw['tombstones']
      .filter(isRecord)
      .map((item) => {
        const personId = text(item['personId']);
        const groupId = text(item['groupId']);
        return {
          at: finite(item['at']) ?? 0,
          ...(personId === undefined ? {} : { personId }),
          ...(groupId === undefined ? {} : { groupId }),
        };
      })
      .slice(-SOCIAL_MAX_TOMBSTONES);
  }
  return { data };
}

export function loadSocial(state: Pick<ImplementationState, 'read'> | undefined): SocialArchive {
  return readSocialArchive(state?.read(SOCIAL_STATE_NAME));
}

/** 读档并要求档案可用；旧档被丢弃时抛错（不拿空档冒充「没有数据」）。 */
export function requireSocial(state: Pick<ImplementationState, 'read'> | undefined): SocialData {
  const archive = loadSocial(state);
  if (archive.discarded !== undefined) throw new Error(`社交档案不可用：${archive.discarded}`);
  return archive.data;
}

export function saveSocial(ctx: ImplementationContext, data: SocialData): void {
  saveState(ctx, SOCIAL_STATE_NAME, data);
}

export function saveSocialState(state: ImplementationState, data: SocialData): void {
  state.write(SOCIAL_STATE_NAME, data);
}

/* ── 词条统计的聚合（正本是 byPerson） ───────────────────────── */

export function termCount(stat: TermStat): number {
  let total = 0;
  for (const person of Object.values(stat.byPerson)) total += person.count;
  return total;
}

export function termFirst(stat: TermStat): number {
  let first = Number.POSITIVE_INFINITY;
  for (const person of Object.values(stat.byPerson)) first = Math.min(first, person.first);
  return Number.isFinite(first) ? first : 0;
}

export function termLast(stat: TermStat): number {
  let last = 0;
  for (const person of Object.values(stat.byPerson)) last = Math.max(last, person.last);
  return last;
}

export function termWeeks(stat: TermStat): Record<string, number> {
  const weeks: Record<string, number> = {};
  for (const person of Object.values(stat.byPerson)) {
    for (const [week, count] of Object.entries(person.byWeek)) {
      weeks[week] = (weeks[week] ?? 0) + count;
    }
  }
  return weeks;
}

/** 左右邻接的聚合分布：删除某人后自然只剩剩下的人。 */
export function termNeighbors(stat: TermStat): { left: Record<string, number>; right: Record<string, number> } {
  const left: Record<string, number> = {};
  const right: Record<string, number> = {};
  for (const person of Object.values(stat.byPerson)) {
    for (const [token, count] of Object.entries(person.left)) left[token] = (left[token] ?? 0) + count;
    for (const [token, count] of Object.entries(person.right)) right[token] = (right[token] ?? 0) + count;
  }
  return { left, right };
}

/** 这个词在别的群里的总次数（群特异性用）。 */
export function termCountInOtherGroups(data: SocialData, term: string, groupId: string): number {
  let total = 0;
  for (const [scope, map] of Object.entries(data.terms)) {
    if (!scope.startsWith('group:') || scope === `group:${groupId}`) continue;
    const stat = map[term];
    if (stat !== undefined) total += termCount(stat);
  }
  return total;
}

/* ── 保留期与上限 ─────────────────────────────────────────────── */

function dropGroup(data: SocialData, groupId: string): void {
  delete data.groups[groupId];
  delete data.terms[`group:${groupId}`];
  data.topics = data.topics.filter((topic) => topic.channel !== `group:${groupId}`);
  delete data.mainTopicByChannel[`group:${groupId}`];
  delete data.lastSpeakerByChannel[`group:${groupId}`];
  delete data.styleCards[`group:${groupId}`];
}

/** 删一个人的全部数据（不加墓碑）：画像、风格卡、按他归属的词条/审核、群成员与词统计。 */
export function deletePersonData(data: SocialData, personId: string): SocialDeleteReport {
  const report: SocialDeleteReport = {
    person: data.people[personId] !== undefined,
    styleCard: data.styleCards[`person:${personId}`] !== undefined,
    lexicon: 0,
    review: 0,
    groups: 0,
    terms: 0,
    topics: 0,
  };
  delete data.people[personId];
  delete data.styleCards[`person:${personId}`];
  const beforeLex = data.lexicon.length;
  data.lexicon = data.lexicon.filter(
    (entry) => !(entry.scope === 'person' && entry.scopeId === personId),
  );
  report.lexicon = beforeLex - data.lexicon.length;
  const beforeReview = data.review.length;
  data.review = data.review.filter(
    (item) => !(item.scope === 'person' && item.scopeId === personId),
  );
  report.review = beforeReview - data.review.length;
  for (const [groupId, group] of Object.entries(data.groups)) {
    if (group.members[personId] === undefined) continue;
    delete group.members[personId];
    report.groups += 1;
    // 群级聚合从剩下的成员重算：词频、风格、消息数与摘要都不再含被删的人。
    rebuildGroupAggregates(group);
    refreshGroupSummary(data, groupId);
  }
  for (const [scope, map] of Object.entries(data.terms)) {
    for (const [term, stat] of Object.entries(map)) {
      if (stat.byPerson[personId] === undefined) continue;
      delete stat.byPerson[personId];
      report.terms += 1;
      if (Object.keys(stat.byPerson).length === 0) delete map[term];
    }
    if (Object.keys(map).length === 0) delete data.terms[scope];
  }
  const beforeTopics = data.topics.length;
  data.topics = data.topics
    .map((topic) => ({ ...topic, participants: topic.participants.filter((id) => id !== personId) }))
    .filter((topic) => topic.participants.length > 0);
  report.topics = beforeTopics - data.topics.length;
  for (const [channel, last] of Object.entries(data.lastSpeakerByChannel)) {
    if (last.id === personId) delete data.lastSpeakerByChannel[channel];
  }
  return report;
}

/** 显式删除一个人：删数据并留墓碑（保留期不会把墓碑当有效数据）。 */
export function deletePerson(data: SocialData, personId: string, at: number): SocialDeleteReport {
  const report = deletePersonData(data, personId);
  data.tombstones.push({ at, personId });
  data.tombstones = data.tombstones.slice(-SOCIAL_MAX_TOMBSTONES);
  return report;
}

/**
 * 清空全部：不删档，只把档案内容换回空档；墓碑也一起清掉（用户明确要求全部删除）。
 * 游标保留：已经分析过的历史不会因为一次清空而被重新读回来（否则删除只是暂时的）。
 */
export function clearAll(data: SocialData): void {
  const cursors = { ...data.cursors };
  // 字段集合由空档定义：整体替换，不逐个断言字段名。
  Object.assign(data, emptySocialData());
  data.cursors = cursors;
}

/** 词典条目的活跃度跟着群词频正本走：还在天天用的词不该被保留期或上限清掉。 */
function refreshLexiconActivity(data: SocialData): void {
  for (const entry of data.lexicon) {
    if (entry.scope !== 'group') continue;
    const stat = data.terms[`group:${entry.scopeId}`]?.[entry.term];
    if (stat === undefined) continue;
    entry.lastSeen = Math.max(entry.lastSeen, termLast(stat));
    entry.count = Math.max(entry.count, termCount(stat));
  }
}

/**
 * 保留期清理：超期的人/群/词条/审核/话题/风格卡/词统计/墓碑在这个时间点之前一律删掉。
 * 返回清理计数；不写墓碑（超期不是用户删除）。
 */
export function sweepRetention(
  data: SocialData,
  now: number,
  retentionDays: number = SOCIAL_RETENTION_DAYS,
): Record<string, number> {
  const cutoff = now - Math.max(1, retentionDays) * DAY_MS;
  refreshLexiconActivity(data);
  const removed = {
    people: 0,
    groups: 0,
    lexicon: 0,
    review: 0,
    topics: 0,
    styleCards: 0,
    terms: 0,
    tombstones: 0,
  };
  for (const [id, person] of Object.entries(data.people)) {
    if (person.lastSeen >= cutoff) continue;
    deletePersonData(data, id);
    removed.people += 1;
  }
  for (const [id, group] of Object.entries(data.groups)) {
    if (group.lastSeen >= cutoff) continue;
    dropGroup(data, id);
    removed.groups += 1;
  }
  const beforeLex = data.lexicon.length;
  data.lexicon = data.lexicon.filter((entry) => entry.lastSeen >= cutoff);
  removed.lexicon = beforeLex - data.lexicon.length;
  const beforeReview = data.review.length;
  // 刚裁决过的老候选也要留满保留期：按创建时间算会把昨天的裁决今天就清掉。
  data.review = data.review.filter((item) => Math.max(item.createdAt, item.decidedAt ?? 0) >= cutoff);
  removed.review = beforeReview - data.review.length;
  const beforeTopics = data.topics.length;
  data.topics = data.topics.filter((topic) => topic.lastAt >= cutoff);
  removed.topics = beforeTopics - data.topics.length;

  // 风格卡：超期或主人已不存在的都不留（不能只靠删除路径顺手清）。
  for (const [key, card] of Object.entries(data.styleCards)) {
    const [kind, ...rest] = key.split(':');
    const id = rest.join(':');
    const alive =
      kind === 'person' ? data.people[id] !== undefined : kind === 'group' ? data.groups[id] !== undefined : false;
    if (alive && card.updatedAt >= cutoff) continue;
    delete data.styleCards[key];
    removed.styleCards += 1;
  }

  // 词统计：按人分开的正本同样受保留期约束；群没了就整段丢掉。
  for (const [scope, map] of Object.entries(data.terms)) {
    if (scope.startsWith('group:') && data.groups[scope.slice('group:'.length)] === undefined) {
      removed.terms += Object.keys(map).length;
      delete data.terms[scope];
      continue;
    }
    for (const [term, stat] of Object.entries(map)) {
      for (const [personId, person] of Object.entries(stat.byPerson)) {
        if (person.last >= cutoff) continue;
        delete stat.byPerson[personId];
        removed.terms += 1;
      }
      if (Object.keys(stat.byPerson).length === 0) delete map[term];
    }
    if (Object.keys(map).length === 0) delete data.terms[scope];
  }

  // 指向已删话题/超期发言人的指针不留。
  for (const [channel, id] of Object.entries(data.mainTopicByChannel)) {
    if (!data.topics.some((topic) => topic.id === id)) delete data.mainTopicByChannel[channel];
  }
  for (const [channel, last] of Object.entries(data.lastSpeakerByChannel)) {
    if (last.at < cutoff) delete data.lastSpeakerByChannel[channel];
  }

  const beforeTombstones = data.tombstones.length;
  data.tombstones = data.tombstones.filter((item) => item.at >= cutoff);
  removed.tombstones = beforeTombstones - data.tombstones.length;
  return removed;
}

/**
 * 上限淘汰：最近活跃的优先；审核队列先淘汰低置信的 pending。
 * 淘汰与用户删除走同一条删除路径：画像被淘汰时，关联的词条/审核/成员贡献也一起清。
 */
export function pruneCaps(data: SocialData): void {
  refreshLexiconActivity(data);
  const capMap = <T extends { lastSeen: number }>(map: Record<string, T>, max: number): string[] => {
    const entries = Object.entries(map).sort((a, b) => b[1].lastSeen - a[1].lastSeen);
    return entries.slice(max).map(([key]) => key);
  };
  for (const id of capMap(data.people, SOCIAL_MAX_PEOPLE)) deletePersonData(data, id);
  for (const id of capMap(data.groups, SOCIAL_MAX_GROUPS)) dropGroup(data, id);

  data.lexicon.sort((a, b) => b.lastSeen - a.lastSeen || b.confidence - a.confidence);
  if (data.lexicon.length > SOCIAL_MAX_LEXICON) data.lexicon.length = SOCIAL_MAX_LEXICON;

  const pending = data.review
    .filter((item) => item.status === 'pending')
    .sort((a, b) => b.confidence - a.confidence || b.createdAt - a.createdAt);
  const keep = new Set(pending.slice(0, SOCIAL_MAX_REVIEW).map((item) => item.id));
  data.review = data.review.filter((item) => item.status !== 'pending' || keep.has(item.id));

  data.topics.sort((a, b) => b.lastAt - a.lastAt);
  if (data.topics.length > SOCIAL_MAX_TOPICS) data.topics.length = SOCIAL_MAX_TOPICS;

  for (const [scope, map] of Object.entries(data.terms)) {
    const entries = Object.entries(map).sort((a, b) => termCount(b[1]) - termCount(a[1]));
    if (entries.length <= SOCIAL_MAX_TERMS_PER_SCOPE) continue;
    data.terms[scope] = Object.fromEntries(entries.slice(0, SOCIAL_MAX_TERMS_PER_SCOPE));
  }
}

/** 一个人可导出的全部数据：画像、风格卡、按他归属的词条/审核、群成员关系与词贡献。 */
export function exportPerson(data: SocialData, personId: string): Record<string, unknown> {
  const terms: Record<string, Record<string, TermPersonStat>> = {};
  for (const [scope, map] of Object.entries(data.terms)) {
    for (const [term, stat] of Object.entries(map)) {
      const own = stat.byPerson[personId];
      if (own === undefined) continue;
      terms[scope] = { ...(terms[scope] ?? {}), [term]: own };
    }
  }
  return {
    person: data.people[personId] ?? null,
    style: data.styleCards[`person:${personId}`] ?? null,
    lexicon: data.lexicon.filter((entry) => entry.scope === 'person' && entry.scopeId === personId),
    review: data.review.filter((item) => item.scope === 'person' && item.scopeId === personId),
    groups: Object.entries(data.groups)
      .filter(([, group]) => group.members[personId] !== undefined)
      .map(([id, group]) => ({ id, member: group.members[personId] })),
    terms,
    tombstones: data.tombstones.filter((item) => item.personId === personId),
  };
}
