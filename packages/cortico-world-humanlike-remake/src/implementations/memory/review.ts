/**
 * 审核队列：新提取的画像/梗/关系候选先排队，用户在面板批准后才进提示词。
 *
 * - 候选是启发式生成的（不调模型）：profile 看人物质心与常出现的词，idiom 看重复与梗标记，
 *   relation 看关系边权重。
 * - 去重键相同的候选只排一次：拒绝过的不会因新证据自动重排，批准过的也不会重复排。
 * - 只有 approved 会被 reviewLines 渲染进当轮附注；pending / rejected 一律不进。
 * - 队列是用户决定，rebuildDerived 不覆盖它；删除一个人时由 store.deletePerson 连带清掉。
 */
import { DAY_MS, clamp } from '../shared.ts';
import { clipText, compareId } from './embedding.ts';
import { topTermsOf } from './relations.ts';
import type { MemoryScope } from './scope.ts';
import {
  REVIEW_KINDS,
  edgeTouches,
  type MemoryData,
  type MemoryRecord,
  type ReviewCandidate,
  type ReviewKind,
} from './store.ts';

export const REVIEW_TEXT_MAX = 160;
export const REVIEW_CONTEXT_MAX = 120;
/** 批准后进提示词的预算（字符）。 */
export const REVIEW_PROMPT_BUDGET = 240;
/** 队列总上限：超过先丢最老的 rejected，再丢最老的 pending。 */
export const REVIEW_MAX = 1000;

export interface ReviewInput {
  readonly kind: ReviewKind;
  readonly key: string;
  readonly text: string;
  readonly confidence: number;
  readonly evidenceIds?: readonly string[];
  readonly context?: string;
  readonly personId?: string;
  readonly edgeId?: string;
  readonly groupId?: string;
  readonly sessionKey?: string;
}

/** 入队一条候选；同 key 已存在（无论状态）时返回 undefined，不覆盖用户决定。 */
export function enqueueReview(data: MemoryData, input: ReviewInput, now: number): ReviewCandidate | undefined {
  const key = input.key.trim();
  const text = clipText(input.text.replace(/\s+/g, ' ').trim(), REVIEW_TEXT_MAX);
  if (key === '' || text === '') return undefined;
  if (data.review.some((candidate) => candidate.key === key)) return undefined;
  if (data.review.length >= REVIEW_MAX) {
    const rejected = data.review.findIndex((candidate) => candidate.status === 'rejected');
    const pending = data.review.findIndex((candidate) => candidate.status === 'pending');
    const drop = rejected >= 0 ? rejected : pending;
    if (drop < 0) return undefined;
    data.review.splice(drop, 1);
  }
  const candidate: ReviewCandidate = {
    id: `r${data.nextReviewId}`,
    kind: input.kind,
    key,
    text,
    confidence: Math.round(clamp(input.confidence, 0, 1) * 100) / 100,
    status: 'pending',
    at: now,
    ...(input.personId === undefined ? {} : { personId: input.personId }),
    ...(input.edgeId === undefined ? {} : { edgeId: input.edgeId }),
    ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
    ...(input.sessionKey === undefined || input.sessionKey === ''
      ? {}
      : { sessionKey: input.sessionKey }),
    evidenceIds: [...new Set(input.evidenceIds ?? [])].sort(compareId).slice(0, 20),
    context: clipText((input.context ?? '').replace(/\s+/g, ' ').trim(), REVIEW_CONTEXT_MAX),
  };
  data.nextReviewId += 1;
  data.review.push(candidate);
  return candidate;
}

/** 每次写入记忆后从当前派生索引提取候选；同 key 已存在时不重复排。 */
export function generateCandidates(data: MemoryData, record: MemoryRecord, now: number): ReviewCandidate[] {
  const created: ReviewCandidate[] = [];
  // 候选带来源记录的作用域字段：注入时与记录同一套可见性规则，不把私聊印象带进群。
  const scopeFields = {
    ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
    ...(record.sessionKey === '' ? {} : { sessionKey: record.sessionKey }),
  };
  const enqueue = (input: ReviewInput): void => {
    const candidate = enqueueReview(data, input, now);
    if (candidate !== undefined) created.push(candidate);
  };
  const personId = record.personId;
  // 派生只看来源记录所在的那一段谈话：同群同会话。别的群与私聊的原话不进候选。
  const sameScope = (item: MemoryRecord): boolean =>
    (item.groupId ?? '') === (record.groupId ?? '') && item.sessionKey === record.sessionKey;
  const scopeTag = record.groupId ?? (record.sessionKey === '' ? 'nosession' : record.sessionKey);
  const scopedIds = new Set(data.records.filter(sameScope).map((item) => item.id));

  if (personId !== undefined) {
    const vector = data.people[personId];
    const sample = vector?.sampleCount ?? 0;
    const facets = Object.entries(vector?.facets ?? {})
      .filter((entry): entry is [string, NonNullable<typeof entry[1]>] => entry[1] !== undefined)
      .sort((a, b) => b[1].count - a[1].count || compareId(a[0], b[0]))
      .slice(0, 3)
      .map(([facet, item]) => `${facet} ${item.count}`);
    const terms = topTermsOf(data, personId, 5, sameScope);
    enqueue({
      kind: 'profile',
      key: `profile:${scopeTag}:${personId}`,
      text: `印象：${personId} 偏好 ${terms.length === 0 ? '（暂无明显偏好）' : terms.join('、')}`,
      confidence: clamp(0.3 + sample * 0.04, 0.3, 0.9),
      evidenceIds: data.records
        .filter((item) => item.personId === personId && sameScope(item))
        .sort((a, b) => b.at - a.at || compareId(a.id, b.id))
        .slice(0, 10)
        .map((item) => item.id),
      context: `记忆 ${sample} 条${facets.length === 0 ? '' : ` · 面 ${facets.join('、')}`}`,
      personId,
      ...scopeFields,
    });
  }

  if (record.repeatCount >= 1 || /梗|哈哈|笑死|表情|狗头/u.test(record.text)) {
    enqueue({
      kind: 'idiom',
      key: `idiom:${record.hash}`,
      text: `梗：${record.summary}（出现 ${record.repeatCount + 1} 次）`,
      confidence: clamp(0.4 + record.repeatCount * 0.1, 0.4, 0.85),
      evidenceIds: [record.id],
      context: `来源记录 ${record.id}${record.personId === undefined ? '' : ` · ${record.personId}`}`,
      ...(record.personId === undefined ? {} : { personId: record.personId }),
      ...scopeFields,
    });
  }

  if (personId !== undefined) {
    for (const edge of Object.values(data.edges)) {
      if (edge.a !== personId && edge.b !== personId) continue;
      if (edge.weight < 2) continue;
      // 边的证据必须落在同一段谈话里：跨群攒出来的关系不进这个群的候选。
      if (!edge.evidence.some((id) => scopedIds.has(id))) continue;
      enqueue({
        kind: 'relation',
        key: `relation:${scopeTag}:${edge.id}`,
        text: `关系：${edge.a} 与 ${edge.b} 常一起出现（${edge.kinds.join('、') || '互动'}，${edge.weight} 次）`,
        confidence: clamp(0.3 + edge.weight * 0.05, 0.3, 0.9),
        evidenceIds: edge.evidence.slice(0, 10),
        context: `首次 ${new Date(edge.firstAt).toISOString().slice(0, 10)} · 最近 ${new Date(edge.lastAt).toISOString().slice(0, 10)}`,
        personId,
        edgeId: edge.id,
        ...scopeFields,
      });
    }
  }
  return created;
}

export function reviewCounts(data: MemoryData): Record<'pending' | 'approved' | 'rejected', number> {
  const counts = { pending: 0, approved: 0, rejected: 0 };
  for (const candidate of data.review) counts[candidate.status] += 1;
  return counts;
}

/**
 * 候选是否在当前作用域可见：与记录同一套规则（见 scope.ts 文件头）。
 * - 工作场景整段不注入：那里没有私人印象；
 * - 群级候选按群；按人/按边的候选要求发言人在场，群聊里还要求同一谈话；
 * - 没有人物、边或群归属的候选保守地不注入。
 */
export function reviewInScope(candidate: ReviewCandidate, scope: MemoryScope): boolean {
  if (scope.work) return false;
  // 与 sweepRetention 同一截止时间：没到写点也要按保留期收口，不注入过期印象。
  const activity = Math.max(candidate.at, candidate.decidedAt ?? 0);
  if (scope.now > 0 && activity < scope.now - scope.retentionDays * DAY_MS) return false;
  // 群属候选只属于那个群：别的群与私聊一律不注入（先失败关闭，再看发言人）。
  if (candidate.groupId !== undefined && candidate.groupId !== scope.group) return false;
  const sameConversation =
    scope.group === undefined ||
    candidate.sessionKey === undefined ||
    candidate.sessionKey === scope.sessionKey;
  if (!sameConversation) return false;
  if (candidate.personId !== undefined) return scope.speakers.has(candidate.personId);
  if (candidate.edgeId !== undefined) {
    return [...scope.speakers].some((speaker) => edgeTouches(candidate.edgeId!, speaker));
  }
  // 只有群归属、没有人物也没有边的候选：群对上就可见。
  return candidate.groupId !== undefined;
}

/** 当前作用域内的审核计数：统计不报全局数。 */
export function reviewCountsInScope(
  data: MemoryData,
  scope: MemoryScope,
): Record<'pending' | 'approved' | 'rejected', number> {
  const counts = { pending: 0, approved: 0, rejected: 0 };
  for (const candidate of data.review) {
    if (!reviewInScope(candidate, scope)) continue;
    counts[candidate.status] += 1;
  }
  return counts;
}

/** 面板批准/拒绝：只接受 pending，已处理的再点一次是错误而不是静默改口。 */
export function decideReview(
  data: MemoryData,
  id: string,
  status: 'approved' | 'rejected',
  now: number,
): ReviewCandidate {
  const candidate = data.review.find((item) => item.id === id);
  if (candidate === undefined) throw new Error(`没有找到审核候选 ${id}`);
  if (candidate.status !== 'pending') {
    throw new Error(`审核候选 ${id} 已经处理过（${candidate.status}），不能再改`);
  }
  candidate.status = status;
  candidate.decidedAt = now;
  return candidate;
}

/**
 * 批准过的候选渲染成附注行；pending 与 rejected 永不出现。
 * 只渲染当前作用域内的候选（reviewInScope）：工作场景整段不注入，群聊不带别人的私聊印象。
 * 按 kind 固定顺序（REVIEW_KINDS）、再按 key 排序，预算内截断。
 */
export function reviewLines(
  data: MemoryData,
  scope: MemoryScope,
  budget = REVIEW_PROMPT_BUDGET,
): string | undefined {
  const approved = data.review
    .filter((candidate) => candidate.status === 'approved' && reviewInScope(candidate, scope))
    .sort((a, b) => {
      return REVIEW_KINDS.indexOf(a.kind) - REVIEW_KINDS.indexOf(b.kind) || compareId(a.key, b.key);
    });
  if (approved.length === 0) return undefined;
  const label: Record<ReviewKind, string> = { profile: '印象', idiom: '梗', relation: '关系' };
  const lines = ['## 已确认的印象'];
  let used = lines[0]!.length;
  for (const candidate of approved) {
    const line = `- [${label[candidate.kind]}] ${clipText(candidate.text, 80)}`;
    if (used + line.length > budget && lines.length > 1) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length === 1 ? undefined : lines.join('\n');
}
