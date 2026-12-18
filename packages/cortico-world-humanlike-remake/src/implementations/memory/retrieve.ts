/**
 * 检索：融合打分（余弦 + 新鲜度 + 重要度 + 关系 + 关键词）、MMR 去冗余，
 * 以及「在作用域里检索」的唯一管线（附注与 memory_recall 共用，不各写一套）。
 */
import { clamp } from '../shared.ts';
import { compareId, cosine, hashEmbed, bm25 } from './embedding.ts';
import { inMemoryScope, personCentroid, type MemoryScope } from './scope.ts';
import { DAY_MS, MEMORY_HALF_LIFE_DAYS, type MemoryData, type MemoryRecord } from './store.ts';

export const MEMORY_TOP_K = 8;
export const MEMORY_MIN_SCORE = 0.2;
export const MEMORY_MMR_LAMBDA = 0.7;
export const MEMORY_RELATION_WEIGHT = 0.6;

/** 融合权重：与旧版一致，改它就是改检索语义（同时要改嵌入模型 id 的说明）。 */
export const MEMORY_WEIGHTS = {
  cosine: 0.5,
  recency: 0.15,
  importance: 0.15,
  relation: 0.1,
  lexical: 0.1,
} as const;

export interface MemoryHit {
  record: MemoryRecord;
  score: number;
  cosine: number;
  lexical: number;
  recency: number;
  relation: number;
}

export interface RetrieveOptions {
  query: string;
  queryVector: readonly number[];
  k: number;
  minScore: number;
  halfLifeDays: number;
  mmrLambda: number;
  now: number;
  /** 记录是否在本次作用域内；越权过滤在进入打分前完成。 */
  accept: (record: MemoryRecord) => boolean;
  personVector?: readonly number[];
  relationWeight?: number;
}

/**
 * 融合打分并排序（未做 MMR）：
 * 0.5*cos + 0.15*recency + 0.15*importance + 0.1*relation + 0.1*lexical。
 * 新鲜度按「记忆时刻与最后一次重复记」的较晚者算：刚被强化的记忆不因原写入时间变旧。
 */
export function scoreMemory(data: MemoryData, opts: RetrieveOptions): MemoryHit[] {
  const pool = data.records.filter(opts.accept);
  if (pool.length === 0) return [];
  // 关键词召回只看最近的 2000 条：长档案不整库分词。
  const lexicalDocs = [...pool]
    .sort((a, b) => b.at - a.at || compareId(a.id, b.id))
    .slice(0, 2000)
    .map((record) => ({ id: record.id, text: record.text }));
  const lexical = bm25(opts.query, lexicalDocs);
  const hits: MemoryHit[] = [];
  for (const record of pool) {
    const cos = Math.max(0, cosine(opts.queryVector, record.vector));
    const reference = Math.max(record.at, record.lastRepeatAt);
    const ageDays = Math.max(0, opts.now - reference) / DAY_MS;
    const recency = Math.pow(0.5, ageDays / Math.max(1, opts.halfLifeDays));
    const relation =
      opts.personVector === undefined
        ? 0
        : Math.max(0, cosine(opts.queryVector, opts.personVector)) * (opts.relationWeight ?? 1);
    const lex = lexical.get(record.id) ?? 0;
    const score =
      MEMORY_WEIGHTS.cosine * cos +
      MEMORY_WEIGHTS.recency * recency +
      MEMORY_WEIGHTS.importance * record.importance +
      MEMORY_WEIGHTS.relation * relation +
      MEMORY_WEIGHTS.lexical * lex;
    if (score < opts.minScore) continue;
    hits.push({ record, score, cosine: cos, lexical: lex, recency, relation });
  }
  hits.sort((a, b) => b.score - a.score || compareId(a.record.id, b.record.id));
  return hits;
}

/** 最大边际相关：先挑高分，再惩罚与已选项太像的。 */
export function mmr(hits: readonly MemoryHit[], k: number, lambda: number): MemoryHit[] {
  const limit = Math.max(1, Math.min(k, hits.length));
  const picked: MemoryHit[] = [];
  const rest = [...hits];
  const l = clamp(lambda, 0, 1);
  while (picked.length < limit && rest.length > 0) {
    let bestIndex = 0;
    let bestValue = -Infinity;
    for (let i = 0; i < rest.length; i += 1) {
      const candidate = rest[i]!;
      let maxSim = 0;
      for (const chosen of picked) {
        maxSim = Math.max(maxSim, cosine(candidate.record.vector, chosen.record.vector));
      }
      const value = l * candidate.score - (1 - l) * maxSim;
      if (value > bestValue) {
        bestValue = value;
        bestIndex = i;
      }
    }
    picked.push(rest.splice(bestIndex, 1)[0]!);
  }
  return picked;
}

/** 检索入口：融合打分后 MMR 去冗余。 */
export function retrieveMemory(data: MemoryData, opts: RetrieveOptions): MemoryHit[] {
  return mmr(scoreMemory(data, opts), opts.k, opts.mmrLambda);
}

export interface ScopedRetrieveOptions {
  readonly k: number;
  readonly now: number;
  readonly minScore?: number;
  readonly halfLifeDays?: number;
  readonly mmrLambda?: number;
}

/**
 * 在作用域里检索：越权过滤、查询向量、关系质心与默认参数只在这里拼一次。
 * 附注渲染与 memory_recall 都走它，保证两条路径同源。
 */
export function retrieveInScope(
  data: MemoryData,
  scope: MemoryScope,
  query: string,
  options: ScopedRetrieveOptions,
): MemoryHit[] {
  const text = query.trim();
  if (text === '') return [];
  const personVector = personCentroid(data, scope, options.now);
  return retrieveMemory(data, {
    query: text,
    queryVector: hashEmbed(text),
    k: options.k,
    minScore: options.minScore ?? MEMORY_MIN_SCORE,
    halfLifeDays: options.halfLifeDays ?? MEMORY_HALF_LIFE_DAYS,
    mmrLambda: options.mmrLambda ?? MEMORY_MMR_LAMBDA,
    now: options.now,
    accept: (record) => inMemoryScope(record, scope, options.now),
    ...(personVector === undefined
      ? {}
      : { personVector, relationWeight: MEMORY_RELATION_WEIGHT }),
  });
}
