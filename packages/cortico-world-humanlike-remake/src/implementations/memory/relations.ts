/**
 * 关系向量：人物多面质心、关系边、每周快照与 drift。
 *
 * 只做可解释的标量与质心，不做分类器或模型：
 * - 人物向量 = 此人记忆的 L2 归一化质心；facet 按启发式归类
 *   （style / topics / emotion / humor / stickers），各存质心与条数。
 * - 关系边 = 同群共同出现、回复链、@、共同梗四类证据的计数；
 *   权重是证据条数，weekly 记每周证据数。
 * - 每周快照从记录里现算：同一批记录重建得到同一份快照，所以
 *   「重建索引后检索结果一致」是构造上的保证，不靠手工对账。
 * - drift：人物看本周质心与上周快照的余弦差；关系边看本周与上周证据数之差。
 *
 * 全部确定性：记录先按 id 排序再累加（浮点求和顺序固定），对象键按码点排序。
 */
import { DAY_MS } from '../shared.ts';
import {
  PERSON_FACETS,
  edgeIdOf,
  recordTime,
  type EdgeKind,
  type MemoryData,
  type MemoryRecord,
  type PersonFacet,
  type PersonFacetVector,
  type PersonVector,
  type RelationEdge,
  type WeekSnapshot,
} from './store.ts';
import { cosine, l2Normalize } from './embedding.ts';

/** 一条边最多留多少条证据记录。 */
const EDGE_EVIDENCE_CAP = 100;
/** 每周快照保留几周。 */
const SNAPSHOT_WEEKS = 12;
/** 同一对人在同一个群里最多取多少对证据。 */
const GROUP_PAIR_CAP = 50;

const EMOTION_RE = /开心|难过|生气|委屈|焦虑|害怕|累|烦|喜欢|讨厌|担心|压力|考试|加班|分手|恋爱|结婚|生病|住院|去世|想家|失眠|哭|笑死|哈哈|呜呜|崩溃|激动|紧张|失望|惊喜|感动|孤独|幸福/u;
const HUMOR_RE = /哈哈|笑死|梗|段子|狗头|doge|🤣|😂|😆|😹|🤪/iu;
const TOPIC_RE = /代码|报错|函数|部署|模型|测试|接口|bug|error|api|类型|编译|仓库|提交/iu;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

/** 这条记录主要属于哪个面：图片是 stickers，其余按文本线索。 */
export function facetOf(record: MemoryRecord): PersonFacet {
  if (record.kind === 'image') return 'stickers';
  if (HUMOR_RE.test(record.text) || EMOJI_RE.test(record.text)) return 'humor';
  if (EMOTION_RE.test(record.text)) return 'emotion';
  if (TOPIC_RE.test(record.text)) return 'topics';
  return 'style';
}

/* ── ISO 周 ───────────────────────────────────────────────────── */

const WEEK_PATTERN = /^(\d{4})-W(\d{2})$/;

/** ISO 周键 `YYYY-Www`（UTC，周一开始）；坏时间退回 epoch。 */
export function isoWeekKey(at: number): string {
  const date = new Date(Number.isFinite(at) ? at : 0);
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((day.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** 周键的周一零点（UTC）；格式不合法返回 undefined。 */
export function weekStartMs(week: string): number | undefined {
  const match = WEEK_PATTERN.exec(week);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const index = Number(match[2]);
  if (index < 1 || index > 53) return undefined;
  // 1 月 4 日永远在第 1 周：从它回退到周一，再按周偏移。
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const weekday = jan4.getUTCDay() || 7;
  return jan4.getTime() - (weekday - 1) * DAY_MS + (index - 1) * 7 * DAY_MS;
}

export function previousWeek(week: string): string {
  const start = weekStartMs(week);
  return isoWeekKey((start ?? 0) - 7 * DAY_MS);
}

/* ── 重建 ─────────────────────────────────────────────────────── */

export interface RebuildReport {
  readonly people: number;
  readonly edges: number;
  readonly snapshots: number;
}

/** 质心累加器：求和向量与条数总是一起出现。 */
interface CentroidAcc {
  readonly sum: number[];
  count: number;
}

interface PersonAcc extends CentroidAcc {
  updatedAt: number;
  readonly facets: Map<PersonFacet, CentroidAcc>;
}

interface EdgeAcc {
  readonly a: string;
  readonly b: string;
  readonly kinds: Set<EdgeKind>;
  readonly evidence: Set<string>;
  weight: number;
  firstAt: number;
  lastAt: number;
  readonly weekly: Map<string, number>;
}

const addInto = (target: number[], vector: readonly number[]): void => {
  for (let i = 0; i < target.length; i += 1) target[i] = (target[i] ?? 0) + (vector[i] ?? 0);
};

const sorted = (values: Iterable<string>): string[] => [...values].sort();

/** 记录按 id 排序：浮点累加顺序固定，重建结果逐字节确定。 */
const stableRecords = (data: MemoryData): MemoryRecord[] =>
  [...data.records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** 人物质心与分面：只累加，不写档案。 */
function rebuildPeople(records: readonly MemoryRecord[], dim: number): Map<string, PersonAcc> {
  const people = new Map<string, PersonAcc>();
  for (const record of records) {
    if (record.personId === undefined) continue;
    const person = people.get(record.personId) ?? {
      sum: new Array<number>(dim).fill(0),
      count: 0,
      updatedAt: 0,
      facets: new Map<PersonFacet, CentroidAcc>(),
    };
    addInto(person.sum, record.vector);
    person.count += 1;
    person.updatedAt = Math.max(person.updatedAt, Math.max(record.at, record.lastRepeatAt));
    const facet = facetOf(record);
    const slot = person.facets.get(facet) ?? { sum: new Array<number>(dim).fill(0), count: 0 };
    addInto(slot.sum, record.vector);
    slot.count += 1;
    person.facets.set(facet, slot);
    people.set(record.personId, person);
  }
  return people;
}

/** 关系边：同群、回复、@、共同梗。只累加可解释证据。 */
function rebuildEdges(records: readonly MemoryRecord[]): Map<string, EdgeAcc> {
  const edges = new Map<string, EdgeAcc>();
  const edgeOf = (a: string, b: string): EdgeAcc | undefined => {
    const id = edgeIdOf(a, b);
    if (id === undefined) return undefined;
    const edge = edges.get(id) ?? {
      a: a < b ? a : b,
      b: a < b ? b : a,
      kinds: new Set<EdgeKind>(),
      evidence: new Set<string>(),
      weight: 0,
      firstAt: Number.POSITIVE_INFINITY,
      lastAt: 0,
      weekly: new Map<string, number>(),
    };
    edges.set(id, edge);
    return edge;
  };
  const addEvidence = (edge: EdgeAcc, kind: EdgeKind, record: MemoryRecord, at: number): void => {
    edge.kinds.add(kind);
    if (edge.evidence.size < EDGE_EVIDENCE_CAP) edge.evidence.add(record.id);
    edge.weight += 1;
    edge.firstAt = Math.min(edge.firstAt, at);
    edge.lastAt = Math.max(edge.lastAt, at);
    const week = isoWeekKey(at);
    edge.weekly.set(week, (edge.weekly.get(week) ?? 0) + 1);
  };

  // 同群：同一群里两个人都说过话，按两人消息数的较小者配对（保守，不夸大）。
  // 每个人自己的记录按时间排序：配对的是同一时间段的往来，而不是 id 顺序。
  const byGroup = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    if (record.groupId === undefined || record.personId === undefined) continue;
    const list = byGroup.get(record.groupId) ?? [];
    list.push(record);
    byGroup.set(record.groupId, list);
  }
  for (const group of [...byGroup.keys()].sort()) {
    const byPerson = new Map<string, MemoryRecord[]>();
    for (const record of byGroup.get(group)!) {
      const items = byPerson.get(record.personId!) ?? [];
      items.push(record);
      byPerson.set(record.personId!, items);
    }
    const ordered = (list: MemoryRecord[]): MemoryRecord[] =>
      [...list].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const persons = [...byPerson.keys()].sort();
    for (let i = 0; i < persons.length; i += 1) {
      for (let j = i + 1; j < persons.length; j += 1) {
        const left = ordered(byPerson.get(persons[i]!)!);
        const right = ordered(byPerson.get(persons[j]!)!);
        const edge = edgeOf(persons[i]!, persons[j]!);
        if (edge === undefined) continue;
        const pairs = Math.min(left.length, right.length, GROUP_PAIR_CAP);
        for (let n = 0; n < pairs; n += 1) {
          addEvidence(edge, '同群', left[n]!, Math.max(left[n]!.at, right[n]!.at));
        }
      }
    }
  }

  // 回复链与 @：身份由写入时的当轮事实限制，记录里只存稳定 id。
  for (const record of records) {
    if (record.personId === undefined) continue;
    if (record.replyTo !== undefined) {
      const edge = edgeOf(record.personId, record.replyTo);
      if (edge !== undefined) addEvidence(edge, '回复', record, record.at);
    }
    for (const mention of record.mentions ?? []) {
      const edge = edgeOf(record.personId, mention);
      if (edge !== undefined) addEvidence(edge, '@', record, record.at);
    }
  }

  // 共同梗：同一条内容（hash）被不同的人记过。
  const byHash = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    if (record.personId === undefined) continue;
    const list = byHash.get(record.hash) ?? [];
    list.push(record);
    byHash.set(record.hash, list);
  }
  for (const hash of [...byHash.keys()].sort()) {
    const list = byHash.get(hash)!;
    const persons = [...new Set(list.map((record) => record.personId!))].sort();
    for (let i = 0; i < persons.length; i += 1) {
      for (let j = i + 1; j < persons.length; j += 1) {
        const edge = edgeOf(persons[i]!, persons[j]!);
        if (edge === undefined) continue;
        const left = list.find((record) => record.personId === persons[i]!)!;
        const right = list.find((record) => record.personId === persons[j]!)!;
        addEvidence(edge, '共同梗', right, Math.max(left.at, right.at));
      }
    }
  }
  return edges;
}

/** 周快照：人物条数按周聚合，边计数按周汇总；只留最近 SNAPSHOT_WEEKS 周。 */
function rebuildSnapshots(
  records: readonly MemoryRecord[],
  edges: ReadonlyMap<string, EdgeAcc>,
  dim: number,
): { snapshots: WeekSnapshot[]; weekCentroids: Map<string, Map<string, number[]>> } {
  const weeks = new Map<string, { people: Map<string, CentroidAcc>; edges: Map<string, number> }>();
  const weekSlot = (week: string) => {
    const slot = weeks.get(week) ?? { people: new Map<string, CentroidAcc>(), edges: new Map<string, number>() };
    weeks.set(week, slot);
    return slot;
  };
  for (const record of records) {
    const week = isoWeekKey(record.at);
    const slot = weekSlot(week);
    if (record.personId !== undefined) {
      const person = slot.people.get(record.personId) ?? { sum: new Array<number>(dim).fill(0), count: 0 };
      addInto(person.sum, record.vector);
      person.count += 1;
      slot.people.set(record.personId, person);
    }
  }
  for (const [id, edge] of edges) {
    for (const [week, count] of edge.weekly) {
      const slot = weekSlot(week);
      slot.edges.set(id, (slot.edges.get(id) ?? 0) + count);
    }
  }

  // 质心只在重建期间用于算 drift；快照落盘只留计数，不把 384 维数组按周存一份。
  const weekCentroids = new Map<string, Map<string, number[]>>();
  for (const [week, slot] of weeks) {
    weekCentroids.set(
      week,
      new Map([...slot.people].map(([person, acc]) => [person, l2Normalize(acc.sum)] as const)),
    );
  }

  const snapshots = sorted(weeks.keys())
    .slice(-SNAPSHOT_WEEKS)
    .map((week) => {
      const slot = weeks.get(week)!;
      const people: WeekSnapshot['people'] = {};
      for (const person of sorted(slot.people.keys())) people[person] = { count: slot.people.get(person)!.count };
      const edgesOfWeek: Record<string, number> = {};
      for (const id of sorted(slot.edges.keys())) edgesOfWeek[id] = slot.edges.get(id)!;
      const start = weekStartMs(week) ?? 0;
      return { week, at: start + 6 * DAY_MS, people, edges: edgesOfWeek };
    });
  return { snapshots, weekCentroids };
}

/** 关系边 drift：本周与上周证据数之差。 */
function applyEdgeDrift(edges: Record<string, RelationEdge>, now: number): void {
  const current = isoWeekKey(now);
  const previous = previousWeek(current);
  for (const edge of Object.values(edges)) {
    edge.drift = (edge.weekly[current] ?? 0) - (edge.weekly[previous] ?? 0);
  }
}

/**
 * 从 records 重建人物向量、关系边与周快照。幂等：同一批记录同一 now 得到同一结果。
 * 不读网络、不调模型、不碰审核队列（那是用户决定）。
 */
export function rebuildDerived(data: MemoryData, now: number): RebuildReport {
  const records = stableRecords(data);
  const dim = data.dim > 0 ? data.dim : 1;

  const peopleAcc = rebuildPeople(records, dim);
  const edgesAcc = rebuildEdges(records);
  const { snapshots, weekCentroids } = rebuildSnapshots(records, edgesAcc, dim);

  const peopleOut: Record<string, PersonVector> = {};
  for (const personId of sorted(peopleAcc.keys())) {
    const acc = peopleAcc.get(personId)!;
    const facets: Partial<Record<PersonFacet, PersonFacetVector>> = {};
    for (const facet of PERSON_FACETS) {
      const slot = acc.facets.get(facet);
      if (slot === undefined) continue;
      facets[facet] = { vector: l2Normalize(slot.sum), count: slot.count };
    }
    peopleOut[personId] = {
      personId,
      overall: l2Normalize(acc.sum),
      facets,
      sampleCount: acc.count,
      updatedAt: acc.updatedAt,
      drift: 0,
    };
  }

  const edgesOut: Record<string, RelationEdge> = {};
  for (const id of sorted(edgesAcc.keys())) {
    const acc = edgesAcc.get(id)!;
    const weekly: Record<string, number> = {};
    for (const week of sorted(acc.weekly.keys()).slice(-SNAPSHOT_WEEKS)) weekly[week] = acc.weekly.get(week)!;
    edgesOut[id] = {
      id,
      a: acc.a,
      b: acc.b,
      kinds: [...acc.kinds].sort(),
      weight: acc.weight,
      evidence: sorted(acc.evidence),
      firstAt: Number.isFinite(acc.firstAt) ? acc.firstAt : 0,
      lastAt: acc.lastAt,
      weekly,
      drift: 0,
    };
  }

  // 人物 drift：当前整体质心对上一周质心；质心只在本次重建里存在，不落盘。
  const previousCentroids = weekCentroids.get(previousWeek(isoWeekKey(now)));
  for (const vector of Object.values(peopleOut)) {
    const before = previousCentroids?.get(vector.personId);
    vector.drift =
      before === undefined ? 0 : Math.round((1 - cosine(vector.overall, before)) * 1000) / 1000;
  }
  applyEdgeDrift(edgesOut, now);

  data.people = peopleOut;
  data.edges = edgesOut;
  data.snapshots = snapshots;
  data.derivedAt = now;
  return {
    people: Object.keys(peopleOut).length,
    edges: Object.keys(edgesOut).length,
    snapshots: snapshots.length,
  };
}

/**
 * 给人看的 drift 提示：关系变冷/变热（边）、互动变多/变少（人）、话题漂移（质心）。
 * 只在幅度够大时提示，最多 limit 行；排序按幅度降序、再按 id，结果确定。
 * only 给定时只提示与这些人物相关的项（工具入口按当前作用域裁剪，不报别人）。
 */
export function driftHints(
  data: MemoryData,
  now: number,
  limit = 5,
  only?: ReadonlySet<string>,
): string[] {
  const current = isoWeekKey(now);
  const previous = previousWeek(current);
  const currentSnapshot = data.snapshots.find((snapshot) => snapshot.week === current);
  const previousSnapshot = data.snapshots.find((snapshot) => snapshot.week === previous);
  const hints: Array<{ magnitude: number; id: string; text: string }> = [];

  for (const edge of Object.values(data.edges)) {
    // 两端都要在场：只认一端会把不在场的人名带进提示。
    if (only !== undefined && (!only.has(edge.a) || !only.has(edge.b))) continue;
    const nowCount = edge.weekly[current] ?? 0;
    const beforeCount = edge.weekly[previous] ?? 0;
    // edge.drift 是上次重建那一周存的：跨周后按当前两周重算，不拿旧差值配新次数。
    const delta = nowCount - beforeCount;
    if (Math.abs(delta) < 2) continue;
    hints.push({
      magnitude: Math.abs(delta),
      id: edge.id,
      text: `最近关系${delta > 0 ? '变热' : '变冷'}：${edge.a} 与 ${edge.b}（本周 ${nowCount} 次，上周 ${beforeCount} 次）`,
    });
  }
  for (const vector of Object.values(data.people)) {
    if (only !== undefined && !only.has(vector.personId)) continue;
    const nowCount = currentSnapshot?.people[vector.personId]?.count ?? 0;
    const beforeCount = previousSnapshot?.people[vector.personId]?.count ?? 0;
    const delta = nowCount - beforeCount;
    if (Math.abs(delta) >= 3) {
      hints.push({
        magnitude: Math.abs(delta),
        id: `person:${vector.personId}`,
        text: `最近互动${delta > 0 ? '变多' : '变少'}：${vector.personId}（本周 ${nowCount} 条，上周 ${beforeCount} 条）`,
      });
    }
    // 质心只在重建时存在：drift 不是本周算的就不报，免得拿上周的漂移当本周的。
    const driftWeek = data.derivedAt === undefined ? undefined : isoWeekKey(data.derivedAt);
    if (driftWeek === current && vector.drift >= 0.25) {
      hints.push({
        magnitude: vector.drift * 10,
        id: `drift:${vector.personId}`,
        text: `最近话题漂移较大：${vector.personId}（${vector.drift.toFixed(2)}）`,
      });
    }
  }
  return hints
    .sort((a, b) => b.magnitude - a.magnitude || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit)
    .map((hint) => hint.text);
}

/** 一个人最常出现的词：从本人记录分词统计，给面板与审核候选解释用。 */
export function topTermsOf(
  data: MemoryData,
  personId: string,
  limit = 5,
  accept?: (record: MemoryRecord) => boolean,
): string[] {
  const counts = new Map<string, number>();
  for (const record of data.records) {
    if (record.personId !== personId) continue;
    // 调用方可以限定作用域：派生印象不能把别的群或私聊的原话带过来。
    if (accept !== undefined && !accept(record)) continue;
    for (const term of record.text.toLowerCase().split(/[^0-9a-z\u3400-\u9fff]+/u)) {
      if (term.length < 2 || term.length > 12) continue;
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([term]) => term);
}

/**
 * 人物向量的对外元数据：不含向量本体。
 * 面板与按人导出都只给可解释的计数、面名与 drift，384 维数组不出世界进程。
 */
export function personMetaOf(person: PersonVector): {
  personId: string;
  sampleCount: number;
  updatedAt: number;
  drift: number;
  facets: Array<{ name: string; count: number }>;
} {
  return {
    personId: person.personId,
    sampleCount: person.sampleCount,
    updatedAt: person.updatedAt,
    drift: person.drift,
    facets: PERSON_FACETS.filter((facet) => person.facets[facet] !== undefined)
      .map((facet) => ({ name: facet, count: person.facets[facet]!.count }))
      .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
}

/**
 * 按范围投影的人物元数据：只统计 accept 放行的记录。
 *
 * 直接导出全量人物质心会把范围外的记录（别的群、别的会话）带出去，
 * 所以导出时按当前范围重算条数与面计数，而不是复用整份档案的聚合。
 * drift 相对的是全量周快照，范围投影里不报它（记 0），避免带出范围外的波动。
 */
export function personMetaInScope(
  data: MemoryData,
  personId: string,
  accept: (record: MemoryRecord) => boolean,
): ReturnType<typeof personMetaOf> | undefined {
  const records = stableRecords(data).filter(
    (record) => record.personId === personId && accept(record),
  );
  if (records.length === 0) return undefined;
  const counts = new Map<PersonFacet, number>();
  let updatedAt = 0;
  for (const record of records) {
    const facet = facetOf(record);
    counts.set(facet, (counts.get(facet) ?? 0) + 1);
    updatedAt = Math.max(updatedAt, recordTime(record));
  }
  return {
    personId,
    sampleCount: records.length,
    updatedAt,
    drift: 0,
    facets: PERSON_FACETS.filter((facet) => counts.has(facet))
      .map((facet) => ({ name: facet, count: counts.get(facet)! }))
      .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
}
