/**
 * 审核队列：候选的发现、去重、批准与拒绝。
 *
 * 规则（写进契约）：
 * - 候选只从群词条统计来：次数、群特异性、近期爆发度、PMI 与左右熵都过门槛才入队；
 * - 同一个词只要有词典条目（任何状态）或待审项，就不再重复入队；
 * - 只有 approved 的词典条目会进提示词；拒绝会留下 rejected 条目，尊重用户的决定；
 * - 审核项与词典条目都带脱敏上下文与置信度，面板可以逐条处理。
 */
import { termCount, termCountInOtherGroups } from './store.ts';
import { personScopeVisible } from './scope.ts';
import { refreshGroupSummary } from './group.ts';
import {
  SOCIAL_MAX_CANDIDATES_PER_SYNC,
  SOCIAL_MAX_EXAMPLES,
  SOCIAL_MAX_REVIEW,
  SOCIAL_MEANING_MAX,
  SOCIAL_MIN_BURST,
  SOCIAL_MIN_ENTROPY,
  SOCIAL_MIN_SPECIFICITY,
  SOCIAL_MIN_TERM_COUNT,
  type LexEntry,
  type LexType,
  type ReviewItem,
  type ReviewKind,
  type SocialData,
  type SocialScopeLike,
} from './types.ts';
import { clamp01, pmi, redactSocialText, weekKey } from './text.ts';
import { contextOf, termView } from './analyze.ts';

/**
 * 候选门槛：全部可覆盖，缺省值直接取 types.ts 的常量。
 * 不再单独维护一份 DEFAULT_CANDIDATE_OPTIONS 副本。
 */
export interface CandidateOptions {
  readonly minTermCount: number;
  readonly minEntropy: number;
  readonly minSpecificity: number;
  readonly minBurst: number;
  readonly maxCandidates: number;
}

/** 词典或待审队列里已经有这个词：不再重复提议。 */
export function knownTerm(data: SocialData, term: string): boolean {
  return (
    data.lexicon.some((entry) => entry.term === term) ||
    data.review.some((item) => item.term === term)
  );
}

/** 词的 PMI：按每个切分点取最小值；子词计数缺失时记 0（没有证据就不抬高）。 */
export function pmiOfTerm(data: SocialData, scope: string, term: string): number {
  const chars = [...term];
  if (chars.length < 2) return 0;
  const map = data.terms[scope] ?? {};
  const total = Object.values(map).reduce((sum, stat) => sum + termCount(stat), 0);
  const bothCount = map[term] === undefined ? 0 : termCount(map[term]);
  let best = Number.POSITIVE_INFINITY;
  for (let cut = 1; cut < chars.length; cut += 1) {
    const left = chars.slice(0, cut).join('');
    const right = chars.slice(cut).join('');
    const leftCount = map[left] === undefined ? 0 : termCount(map[left]);
    const rightCount = map[right] === undefined ? 0 : termCount(map[right]);
    best = Math.min(best, pmi(leftCount, rightCount, bothCount, total));
  }
  return Number.isFinite(best) ? best : 0;
}

/** 词条种类 → 审核项种类：一张表，不用嵌套三元。 */
const REVIEW_KIND_BY_LEX: Readonly<Record<LexType, ReviewKind>> = {
  meme: 'meme',
  slang: 'slang',
  jargon: 'slang',
  'in-joke': 'in-joke',
  acronym: 'acronym',
  homophone: 'slang',
};

/** 审核项种类 → 词条种类（批准时回写）。 */
const LEX_TYPE_BY_REVIEW_KIND: Readonly<Record<ReviewKind, LexType>> = {
  slang: 'slang',
  meme: 'meme',
  'in-joke': 'in-joke',
  acronym: 'acronym',
  sticker: 'slang',
  trait: 'slang',
};

function lexTypeOf(term: string, count: number, specificity: number): LexType {
  if (/^[a-z]{2,8}$/.test(term)) return 'acronym';
  if (specificity > 0.8 && count >= 4) return 'in-joke';
  return 'slang';
}

function reviewKindOf(type: LexType): ReviewKind {
  return REVIEW_KIND_BY_LEX[type];
}

export interface NewReviewInput {
  readonly kind: ReviewKind;
  readonly term: string;
  readonly scope: ReviewItem['scope'];
  readonly scopeId: string;
  readonly context: readonly string[];
  readonly suggestion: string;
  readonly confidence: number;
  readonly at: number;
}

export function enqueueReview(data: SocialData, input: NewReviewInput): ReviewItem | undefined {
  if (knownTerm(data, input.term)) return undefined;
  const item: ReviewItem = {
    id: `r${data.nextId++}`,
    kind: input.kind,
    term: input.term,
    scope: input.scope,
    scopeId: input.scopeId,
    context: input.context.slice(0, 3),
    suggestion: input.suggestion,
    confidence: Math.round(clamp01(input.confidence) * 100) / 100,
    status: 'pending',
    createdAt: input.at,
  };
  data.review.push(item);
  if (data.review.length > SOCIAL_MAX_REVIEW * 2) {
    const pending = data.review
      .filter((entry) => entry.status === 'pending')
      .sort((a, b) => b.confidence - a.confidence);
    const keep = new Set(pending.slice(0, SOCIAL_MAX_REVIEW).map((entry) => entry.id));
    data.review = data.review.filter((entry) => entry.status !== 'pending' || keep.has(entry.id));
  }
  return item;
}

/**
 * 扫描群统计，入队新候选。返回入队条数。
 * 每个群独立计算，不跨群共享置信度；同一轮最多 maxCandidates 条。
 */
export function generateCandidates(
  data: SocialData,
  now: number,
  options: Partial<CandidateOptions> = {},
): number {
  const minTermCount = options.minTermCount ?? SOCIAL_MIN_TERM_COUNT;
  const minEntropy = options.minEntropy ?? SOCIAL_MIN_ENTROPY;
  const minSpecificity = options.minSpecificity ?? SOCIAL_MIN_SPECIFICITY;
  const minBurst = options.minBurst ?? SOCIAL_MIN_BURST;
  const maxCandidates = options.maxCandidates ?? SOCIAL_MAX_CANDIDATES_PER_SYNC;
  let added = 0;
  const thisWeek = weekKey(now);
  const scopes = Object.keys(data.terms)
    .filter((scope) => scope.startsWith('group:'))
    .sort();
  for (const scope of scopes) {
    const groupId = scope.slice('group:'.length);
    const group = data.groups[groupId];
    if (group === undefined) continue;
    const context = contextOf(data, groupId);
    const terms = Object.keys(data.terms[scope] ?? {}).sort();
    for (const term of terms) {
      if (added >= maxCandidates) return added;
      if (knownTerm(data, term)) continue;
      const view = termView(data, scope, term);
      if (view === undefined || view.count < minTermCount) continue;
      const other = termCountInOtherGroups(data, term, groupId);
      const specificity = view.count / (view.count + other + 1);
      if (specificity < minSpecificity) continue;
      const weeks = Object.values(view.weeks);
      const avgWeek = weeks.reduce((sum, count) => sum + count, 0) / Math.max(1, weeks.length);
      const burst = avgWeek > 0 ? (view.weeks[thisWeek] ?? 0) / avgWeek : 1;
      if (burst < minBurst) continue;
      if (view.entropy < minEntropy) continue;
      const pmiScore = pmiOfTerm(data, scope, term);
      // PMI 只作置信度的一项：单字重复（「哈哈哈」）也有高 PMI，熵与特异性负责挡住它。
      const confidence = clamp01(
        0.25 +
          specificity * 0.25 +
          Math.min(1, view.entropy / 2) * 0.2 +
          Math.min(1, burst / 2) * 0.15 +
          Math.min(1, view.count / 20) * 0.1 +
          Math.min(1, pmiScore / 4) * 0.05,
      );
      const type = lexTypeOf(term, view.count, specificity);
      const item = enqueueReview(data, {
        kind: reviewKindOf(type),
        term,
        scope: 'group',
        scopeId: groupId,
        context,
        suggestion: `（待补充：${term} 在这个群里的意思）`,
        confidence,
        at: now,
      });
      if (item !== undefined) added += 1;
    }
  }
  return added;
}

/** 审核队列的统一排序：置信度高、新的在前，最后按 id 保证确定性。 */
export function byReviewPriority(a: ReviewItem, b: ReviewItem): number {
  return b.confidence - a.confidence || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * 审核项是否属于本次作用域：群看群、人看本人、全局项人人可见。
 * 按人的条目只在本人私聊里可见：工作场景与群聊（哪怕只有一个发言人）都不列。
 */
export function reviewInScope(
  data: SocialData,
  scope: SocialScopeLike,
  status: ReviewItem['status'] = 'pending',
): ReviewItem[] {
  return data.review
    .filter((item) => {
      if (item.status !== status) return false;
      if (item.scope === 'global') return true;
      if (item.scope === 'group') return scope.group !== undefined && scope.group === `group:${item.scopeId}`;
      return personScopeVisible(scope, item.scopeId);
    })
    .sort(byReviewPriority);
}

export function reviewCounts(data: SocialData): Record<string, number> {
  const counts: Record<string, number> = { pending: 0, approved: 0, rejected: 0 };
  for (const item of data.review) counts[item.status] = (counts[item.status] ?? 0) + 1;
  return counts;
}

/**
 * 已批准的词典条目（提示词只读这个）：群条目按群，全局条目人人可见，
 * 按人的条目只在本人私聊里可见（工作场景、群聊、他人私聊都不行）。
 */
export function approvedForScope(data: SocialData, scope: SocialScopeLike, k: number): LexEntry[] {
  return data.lexicon
    .filter((entry) => entry.status === 'approved')
    .filter((entry) => {
      if (entry.scope === 'global') return true;
      if (entry.scope === 'group') return scope.group !== undefined && scope.group === `group:${entry.scopeId}`;
      return personScopeVisible(scope, entry.scopeId);
    })
    .sort(byCountThenConfidence)
    .slice(0, k);
}

/** 词典/候选的统一排序：次数、置信度，最后按词面保证确定性。 */
export function byCountThenConfidence(
  a: { readonly count?: number; readonly confidence: number; readonly term: string },
  b: { readonly count?: number; readonly confidence: number; readonly term: string },
): number {
  return (
    (b.count ?? 0) - (a.count ?? 0) ||
    b.confidence - a.confidence ||
    (a.term < b.term ? -1 : a.term > b.term ? 1 : 0)
  );
}

/** 批准一条候选：生成 approved 词条并回写群摘要。 */
export function approveReview(data: SocialData, id: string, meaning?: string, at = 0): LexEntry | null {
  const item = data.review.find((entry) => entry.id === id && entry.status === 'pending');
  if (item === undefined) return null;
  item.status = 'approved';
  item.decidedAt = at;
  const existing = data.lexicon.find(
    (entry) => entry.term === item.term && entry.scope === item.scope && entry.scopeId === item.scopeId,
  );
  if (existing !== undefined) {
    existing.status = 'approved';
    existing.updatedAt = at;
    if (meaning !== undefined && meaning.trim() !== '') {
      existing.meaning = redactSocialText(meaning).slice(0, SOCIAL_MEANING_MAX);
    }
    return existing;
  }
  const view = item.scope === 'group' ? termView(data, `group:${item.scopeId}`, item.term) : undefined;
  const cleanMeaning = redactSocialText(meaning ?? '');
  const suggestion = cleanMeaning !== '' ? cleanMeaning : item.suggestion.startsWith('（待补充') ? '' : item.suggestion;
  const weeks = view === undefined ? [] : Object.values(view.weeks);
  const avgWeek = weeks.reduce((sum, count) => sum + count, 0) / Math.max(1, weeks.length);
  const burst = view === undefined || avgWeek <= 0 ? 1 : Math.round((Math.max(...weeks) / avgWeek) * 100) / 100;
  const entry: LexEntry = {
    id: `lx${data.nextId++}`,
    term: item.term,
    normalized: item.term.toLowerCase(),
    type: LEX_TYPE_BY_REVIEW_KIND[item.kind],
    scope: item.scope,
    scopeId: item.scopeId,
    meaning: suggestion.slice(0, SOCIAL_MEANING_MAX),
    usage: '',
    origin: item.scope === 'group' ? `群 ${item.scopeId} 的统计候选` : '',
    examples: item.context.slice(0, SOCIAL_MAX_EXAMPLES),
    firstSeen: view?.first ?? item.createdAt,
    lastSeen: view?.last ?? at,
    count: view?.count ?? 1,
    burst,
    confidence: item.confidence,
    status: 'approved',
    updatedAt: at,
  };
  data.lexicon.push(entry);
  // 群条目批准后立刻重算派生字段：内部梗只认 in-joke 类型，摘要与口风也跟着更新。
  // 工具与面板走同一条路径，不再各推一次 id。
  if (entry.scope === 'group') refreshGroupSummary(data, entry.scopeId);
  return entry;
}

/** 拒绝一条候选：留下 rejected 词条（同一词不再重复提议），不生成 approved 条目。 */
export function rejectReview(data: SocialData, id: string, at = 0): boolean {
  const item = data.review.find((entry) => entry.id === id && entry.status === 'pending');
  if (item === undefined) return false;
  item.status = 'rejected';
  item.decidedAt = at;
  if (!data.lexicon.some((entry) => entry.term === item.term && entry.scope === item.scope && entry.scopeId === item.scopeId)) {
    data.lexicon.push({
      id: `lx${data.nextId++}`,
      term: item.term,
      normalized: item.term.toLowerCase(),
      type: LEX_TYPE_BY_REVIEW_KIND[item.kind],
      scope: item.scope,
      scopeId: item.scopeId,
      meaning: '',
      usage: '',
      origin: '',
      examples: item.context.slice(0, SOCIAL_MAX_EXAMPLES),
      firstSeen: item.createdAt,
      lastSeen: item.createdAt,
      count: 0,
      burst: 0,
      confidence: item.confidence,
      status: 'rejected',
      updatedAt: at,
    });
  }
  return true;
}
