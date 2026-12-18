/**
 * 情绪档案：类型清洗、读档/保存、半衰期衰减、作用域、保留期、按人删除与导出。
 *
 * 档案是本模块唯一的状态文件（index.json）。读档只保留能用的记录，坏字段丢弃；
 * 版本不符时整档丢弃并把原因交给工具回执（不静默清空）。
 * 这里不 import memory 包的任何代码或状态：情绪记忆是自己的档案，
 * 与 affinity 的交情分也是两份文件、互不写入。
 */
import type { ImplementationContext } from '../../registry.ts';
import type { ImplementationState } from '../../state.ts';
import { compareCodePoints, isRecord } from '../../util.ts';
import {
  arrayField,
  clamp,
  clampRetentionDays,
  personVisibleIn,
  recordOf,
  saveState,
  sceneOf,
} from '../shared.ts';
import {
  AXIS_KEYS,
  activeAxes,
  axisMapOf,
  band,
  decayedValue,
  snapshotAxes,
  type ActiveAxis,
  type AxisKey,
} from '../axes.ts';
import { tokenize } from '../bm25.ts';
import {
  DAY_MS,
  EMOTION_CHANNEL_MAX,
  EMOTION_EVIDENCE_MAX,
  EMOTION_ID_MAX,
  EMOTION_LABEL_MAX,
  EMOTION_MEMORY_CAP,
  EMOTION_PERSON_CAP,
  EMOTION_PERSON_ID_MAX,
  EMOTION_REGULATION_CAP,
  EMOTION_RETENTION_DAYS,
  EMOTION_STATE_NAME,
  EMOTION_STATE_VERSION,
  EMOTION_TOMBSTONE_CAP,
  EMOTION_WHY_MAX,
  REGULATION_STRATEGIES,
  type EmotionData,
  type EmotionMemory,
  type EmotionTombstone,
  type PersonEmotion,
  type RegulationLogEntry,
  type RegulationStrategy,
  type SceneName,
} from './types.ts';

/** 与 feeling/emotion 共用的纯函数原样再导出：外层模块的公开面不变。 */
export { activeAxes, band, decayedValue, snapshotAxes };
export type { ActiveAxis };

/* ── 空档与清洗 ────────────────────────────────────────────────── */

export function emptyEmotionData(): EmotionData {
  return {
    version: EMOTION_STATE_VERSION,
    nextId: 1,
    self: {},
    people: {},
    memories: [],
    tombstones: [],
    regulationLog: [],
  };
}

const singleLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

const shortOf = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = singleLine(value);
  return text === '' ? undefined : text.slice(0, max);
};

const axisKeyOf = (value: unknown): AxisKey | undefined =>
  AXIS_KEYS.find((key) => key === value);

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function personOf(id: string, value: unknown): PersonEmotion | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const axes = axisMapOf(record['axes']);
  const at = finite(record['at']) ?? 0;
  const samples = finite(record['samples']);
  const lastWhy = shortOf(record['lastWhy'], EMOTION_WHY_MAX);
  return {
    id,
    at,
    samples: samples === undefined ? 0 : Math.max(0, Math.floor(samples)),
    axes,
    ...(lastWhy === undefined ? {} : { lastWhy }),
  };
}

function memoryOf(value: unknown): EmotionMemory | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const id = shortOf(record['id'], EMOTION_ID_MAX);
  const at = finite(record['at']);
  const channel = shortOf(record['channel'], EMOTION_CHANNEL_MAX);
  const label = shortOf(record['label'], EMOTION_LABEL_MAX);
  if (id === undefined || at === undefined || channel === undefined || label === undefined) {
    return undefined;
  }
  const personId = shortOf(record['personId'], EMOTION_PERSON_ID_MAX);
  const groupId = shortOf(record['groupId'], EMOTION_PERSON_ID_MAX);
  const axis = axisKeyOf(record['axis']);
  const delta = finite(record['delta']);
  const why = shortOf(record['why'], EMOTION_WHY_MAX) ?? '';
  const who = shortOf(record['who'], EMOTION_PERSON_ID_MAX);
  const evidence = shortOf(record['evidence'], EMOTION_EVIDENCE_MAX);
  const axes: Partial<Record<AxisKey, number>> = {};
  const rawAxes = recordOf(record['axes']);
  if (rawAxes !== undefined) {
    for (const key of AXIS_KEYS) {
      const level = finite(rawAxes[key]);
      if (level !== undefined) axes[key] = clamp(level, 0, 1);
    }
  }
  return {
    id,
    at,
    channel,
    ...(personId === undefined ? {} : { personId }),
    ...(groupId === undefined ? {} : { groupId }),
    label,
    ...(axis === undefined ? {} : { axis }),
    ...(delta === undefined ? {} : { delta: clamp(delta, -1, 1) }),
    axes,
    why,
    ...(who === undefined ? {} : { who }),
    ...(evidence === undefined ? {} : { evidence }),
    salience: clamp(finite(record['salience']) ?? 0, 0, 1),
  };
}

function tombstoneOf(value: unknown): EmotionTombstone | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const id = shortOf(record['id'], EMOTION_ID_MAX);
  if (id === undefined) return undefined;
  const at = finite(record['at']) ?? 0;
  const personId = shortOf(record['personId'], EMOTION_PERSON_ID_MAX);
  const groupId = shortOf(record['groupId'], EMOTION_PERSON_ID_MAX);
  const channel = shortOf(record['channel'], EMOTION_CHANNEL_MAX);
  return {
    id,
    at,
    ...(personId === undefined ? {} : { personId }),
    ...(groupId === undefined ? {} : { groupId }),
    ...(channel === undefined ? {} : { channel }),
  };
}

function regulationOf(value: unknown): RegulationLogEntry | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const at = finite(record['at']);
  const strategy = record['strategy'];
  const intensity = finite(record['intensity']);
  if (at === undefined || intensity === undefined) return undefined;
  const found = REGULATION_STRATEGIES.find((item) => item === strategy);
  if (found === undefined) return undefined;
  return { at, strategy: found, intensity: clamp(intensity, 0, 1) };
}

/** 读档结果：可用档案 + 被丢弃时的原因（工具回执要说明）。 */
export interface EmotionArchive {
  readonly data: EmotionData;
  readonly discarded?: string;
}

/**
 * 读档：版本不符整档丢弃；坏条目逐条丢弃；上限在读取时就生效。
 * 不迁移旧版本（没有更旧的已发布格式）。
 */
export function readEmotionArchive(value: unknown): EmotionArchive {
  if (value === undefined) return { data: emptyEmotionData() };
  if (!isRecord(value)) return { data: emptyEmotionData(), discarded: '档案不是对象，无法识别' };
  if (value['version'] !== EMOTION_STATE_VERSION) {
    return {
      data: emptyEmotionData(),
      discarded: `档案版本 ${String(value['version'])} 与当前版本 ${EMOTION_STATE_VERSION} 不符`,
    };
  }
  const data = emptyEmotionData();
  data.nextId = Math.max(1, Math.floor(finite(value['nextId']) ?? 1));
  data.self = axisMapOf(value['self']);
  const rawPeople = recordOf(value['people']) ?? {};
  for (const id of Object.keys(rawPeople)) {
    const person = personOf(id, rawPeople[id]);
    if (person !== undefined) data.people[id] = person;
  }
  // 按人上限与淘汰规则和写路径共用一份：读档不按 id 字典序丢人。
  trimPeople(data);
  const rawMemories = Array.isArray(value['memories']) ? value['memories'] : [];
  const seen = new Set<string>();
  for (const item of rawMemories) {
    const memory = memoryOf(item);
    if (memory === undefined || seen.has(memory.id)) continue;
    seen.add(memory.id);
    data.memories.push(memory);
    const numeric = Number.parseInt(memory.id.replace(/^e/, ''), 10);
    if (Number.isSafeInteger(numeric) && numeric >= data.nextId) data.nextId = numeric + 1;
  }
  data.memories = data.memories
    .sort((a, b) => a.at - b.at || compareId(a.id, b.id))
    .slice(-EMOTION_MEMORY_CAP);
  for (const item of arrayField(value, 'tombstones')) {
    const tombstone = tombstoneOf(item);
    if (tombstone !== undefined) data.tombstones.push(tombstone);
  }
  data.tombstones = data.tombstones.slice(-EMOTION_TOMBSTONE_CAP);
  for (const item of arrayField(value, 'regulationLog')) {
    const entry = regulationOf(item);
    if (entry !== undefined) data.regulationLog.push(entry);
  }
  data.regulationLog = data.regulationLog.slice(-EMOTION_REGULATION_CAP);
  return { data };
}

/**
 * 附注路径的宽松读档：入口没有状态或档案坏了都按空档继续，但把原因带出来，
 * 附注据此标记「已跳过」，不静默。工具路径仍用 requireEmotion 明确报错。
 */
export function loadEmotion(state: Pick<ImplementationState, 'read'> | undefined): EmotionArchive {
  if (state === undefined) {
    return { data: emptyEmotionData(), discarded: '当前入口没有模块状态存储' };
  }
  try {
    return readEmotionArchive(state.read(EMOTION_STATE_NAME));
  } catch (error) {
    return {
      data: emptyEmotionData(),
      discarded: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 工具路径的严格读档：坏档要报出来，而不是当成空档（那会静默丢数据）。 */
export function requireEmotion(state: ImplementationState | undefined): EmotionArchive {
  if (state === undefined) throw new Error('当前入口没有模块状态存储');
  return readEmotionArchive(state.read(EMOTION_STATE_NAME));
}

/** 写档案：整档原子替换；入口没有状态存储时抛错，不静默丢。 */
export function saveEmotion(ctx: ImplementationContext, data: EmotionData): void {
  saveState(ctx, EMOTION_STATE_NAME, data);
}

/* ── 比较 ────────────────────────────────────────────────────── */

/** 码点比较（委托 util.compareCodePoints）：同一批数据在任何机器上排序一致。 */
export function compareId(a: string, b: string): number {
  return compareCodePoints(a, b);
}

/** 一句人话：喜悦中、期待低。没有明显的轴就是空串。 */
export function describeAxes(active: readonly ActiveAxis[], max = 4): string {
  return active
    .slice(0, max)
    .map((axis) => `${axis.label}${band(axis.value)}`)
    .join('、');
}

/* ── 作用域 ────────────────────────────────────────────────────── */

/**
 * 一次情绪操作的作用域。
 * - 按人的感受与情绪记忆只在本人私聊里可见；
 * - 群聊只读写群级情绪记忆，不带任何人的私聊内容；
 * - 工作场景不读按人的私人内容（群级仍可用）。
 */
export interface EmotionScope {
  readonly conversationKey: string;
  readonly channel: 'private' | 'group' | 'unknown';
  /** 唯一可确定的当前发言人；一批里有多个就不猜。 */
  readonly person?: string;
  readonly group?: string;
  readonly work: boolean;
  readonly scene: SceneName;
}

/** 场景归一在 shared.ts（emotion 与 social 共用），这里原样再导出。 */
export { sceneOf };

/** 保留期归一：面板值非数字时用默认；夹到 7–3650 天（与 social 共用夹取）。 */
export function retentionDaysOf(value: unknown): number {
  return clampRetentionDays(value, EMOTION_RETENTION_DAYS);
}

/** 情绪记忆在当前作用域是否可见（保留期外一律不可见）。 */
export function memoryInScope(
  memory: EmotionMemory,
  scope: EmotionScope,
  now: number,
  retentionDays: number = EMOTION_RETENTION_DAYS,
): boolean {
  if (memory.at < now - retentionDays * DAY_MS) return false;
  // 工作场景只碰群级：与 memory 的作用域同一口径（私人档案不读也不删）。
  if (scope.work) return scope.group !== undefined && memory.groupId === scope.group;
  if (memory.personId !== undefined) {
    if (scope.channel !== 'private') return false;
    return scope.person !== undefined && scope.person === memory.personId;
  }
  if (memory.groupId !== undefined) {
    return scope.group !== undefined && scope.group === memory.groupId;
  }
  return scope.conversationKey === memory.channel;
}

/** 当前作用域可见的情绪记忆（新的在前）。 */
export function memoriesInScope(
  data: EmotionData,
  scope: EmotionScope,
  now: number,
  retentionDays: number = EMOTION_RETENTION_DAYS,
): EmotionMemory[] {
  return data.memories
    .filter((memory) => memoryInScope(memory, scope, now, retentionDays))
    .sort((a, b) => b.at - a.at || compareId(a.id, b.id));
}

/** 这个人的相处感受在当前作用域是否可见（与 social 同一条规则）。 */
export function personVisible(scope: EmotionScope, personId: string): boolean {
  return personVisibleIn(scope, personId);
}

/* ── 墓碑、保留期与上限 ────────────────────────────────────────── */

function tombstoneFor(data: EmotionData, memory: EmotionMemory, now: number): void {
  data.tombstones.push({
    id: memory.id,
    at: now,
    ...(memory.personId === undefined ? {} : { personId: memory.personId }),
    ...(memory.groupId === undefined ? {} : { groupId: memory.groupId }),
    ...(memory.channel === '' ? {} : { channel: memory.channel }),
  });
  if (data.tombstones.length > EMOTION_TOMBSTONE_CAP) {
    data.tombstones = data.tombstones.slice(-EMOTION_TOMBSTONE_CAP);
  }
}

/** 删除一条记忆：正文立即消失，只留墓碑。 */
export function deleteMemory(data: EmotionData, id: string, now: number): boolean {
  const index = data.memories.findIndex((memory) => memory.id === id);
  if (index < 0) return false;
  const [memory] = data.memories.splice(index, 1);
  tombstoneFor(data, memory!, now);
  return true;
}

/** 按人删除：相处感受与这个人的全部情绪记忆一起消失，只留墓碑。 */
export function deletePersonEmotion(data: EmotionData, personId: string, now: number): number {
  delete data.people[personId];
  const doomed = data.memories.filter((memory) => memory.personId === personId);
  for (const memory of doomed) deleteMemory(data, memory.id, now);
  return doomed.length;
}

/** 超过条数上限时淘汰最老的记忆（不是用户删除，不记墓碑）；返回淘汰数。 */
export function trimMemories(data: EmotionData): number {
  const over = data.memories.length - EMOTION_MEMORY_CAP;
  if (over <= 0) return 0;
  data.memories.sort((a, b) => a.at - b.at || compareId(a.id, b.id));
  data.memories.splice(0, over);
  return over;
}

/**
 * 按人感受的上限：淘汰最久没活动的人，同刻再比样本数（置信度的代理），
 * 最后才用 id 做确定性裁决。读档与写路径共用这一份，不各定一套规则。
 */
export function trimPeople(data: EmotionData): number {
  const ids = Object.keys(data.people);
  const over = ids.length - EMOTION_PERSON_CAP;
  if (over <= 0) return 0;
  ids.sort((a, b) => {
    const pa = data.people[a]!;
    const pb = data.people[b]!;
    return pa.at - pb.at || pa.samples - pb.samples || compareId(a, b);
  });
  for (const id of ids.slice(0, over)) delete data.people[id];
  return over;
}

/** 保留期清理的分项结果：回执要如实说明清了哪些段。 */
export interface EmotionRetentionReport {
  readonly memories: number;
  readonly people: number;
  readonly tombstones: number;
  readonly regulation: number;
}

/** 直接丢掉一条记忆，不留墓碑：只给非用户删除（保留期、上限）用。 */
function dropMemory(data: EmotionData, id: string): boolean {
  const index = data.memories.findIndex((memory) => memory.id === id);
  if (index < 0) return false;
  data.memories.splice(index, 1);
  return true;
}

/**
 * 保留期清理：记忆、按人感受、墓碑与调节日志按同一截止时间清理。
 * 写路径（feel/forget）调用，读路径只过滤。
 * 清理不是用户删除：不写墓碑（与 social/memory 的保留期先例一致）。
 */
export function sweepRetention(
  data: EmotionData,
  now: number,
  retentionDays: number = EMOTION_RETENTION_DAYS,
): EmotionRetentionReport {
  const cutoff = now - retentionDays * DAY_MS;
  const doomed = data.memories.filter((memory) => memory.at < cutoff);
  for (const memory of doomed) dropMemory(data, memory.id);

  const peopleBefore = Object.keys(data.people).length;
  for (const [id, person] of Object.entries(data.people)) {
    if (person.at < cutoff) delete data.people[id];
  }
  const tombstonesBefore = data.tombstones.length;
  data.tombstones = data.tombstones.filter((item) => item.at >= cutoff);
  const regulationBefore = data.regulationLog.length;
  data.regulationLog = data.regulationLog.filter((item) => item.at >= cutoff);
  return {
    memories: doomed.length,
    people: peopleBefore - Object.keys(data.people).length,
    tombstones: tombstonesBefore - data.tombstones.length,
    regulation: regulationBefore - data.regulationLog.length,
  };
}

/* ── 检索与导出 ────────────────────────────────────────────────── */

/**
 * 关键词分词复用共享的 tokenize（CJK 二元组 + 拉丁整词去停用词），
 * 不再维护第三套正则。返回去重后的词表：重合度按不同词算，不按出现次数灌水。
 */
export function tokenizeEmotion(text: string): string[] {
  return [...new Set(tokenize(text))].slice(0, 64);
}

/**
 * 一条记忆的相关度。
 *
 * 三个分量：关键词重合 0.6、近因 0.25（30 天半衰）、事件显著度 0.15。
 * 权重是本团的取舍而不是测量值：关键词决定「是不是同一件事」，近因决定
 * 「先提哪件」，显著度只在同分时偏向当时起伏更大的事件；三者相加为 1，
 * 便于解释分数。查询有词而一个都没命中时直接 0：不允许不相干也凑够 k 条。
 */
export function memoryScore(
  memory: EmotionMemory,
  queryTokens: readonly string[],
  now: number,
): number {
  const text = `${memory.why} ${memory.evidence ?? ''} ${memory.label}`.toLowerCase();
  const matched = queryTokens.filter((token) => text.includes(token)).length;
  if (queryTokens.length > 0 && matched === 0) return 0;
  const overlap = queryTokens.length === 0 ? 0 : matched / queryTokens.length;
  const ageDays = Math.max(0, now - memory.at) / DAY_MS;
  const recency = 0.5 ** (ageDays / 30);
  return 0.6 * overlap + 0.25 * recency + 0.15 * memory.salience;
}

/** 检索的最低相关度：低于它不返回，也不在附注里说「想起」。 */
export const EMOTION_RECALL_MIN_SCORE = 0.2;

/**
 * 按相关度排序的记忆。没有可用查询词时返回空数组：
 * 空查询不是「全都相关」，工具与附注都据此不说「想起了」。
 *
 * 分词复用共享 tokenize；这里不套 bm25 的语料级归一化：情绪记忆最多几千条，
 * 每条分数要能解释给用户听，重合度 + 近因 + 显著度的加权和就是排序依据。
 */
export function rankMemories(
  memories: readonly EmotionMemory[],
  query: string,
  k: number,
  now: number,
): EmotionMemory[] {
  const tokens = tokenizeEmotion(query);
  if (tokens.length === 0) return [];
  return [...memories]
    .map((memory) => ({ memory, score: memoryScore(memory, tokens, now) }))
    .filter((item) => item.score >= EMOTION_RECALL_MIN_SCORE)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.memory.at - a.memory.at ||
        compareId(a.memory.id, b.memory.id),
    )
    .slice(0, k)
    .map((item) => item.memory);
}

/** 一次导出最多带多少条记忆进模型回执：档案本身不删，只是不一次倒完。 */
export const EMOTION_EXPORT_MAX = 200;

/** 导出里的记忆：轴上保留三位小数（数据出口），检索与普通回执仍只给档位词。 */
export interface EmotionExportMemory extends Omit<EmotionMemory, 'axes'> {
  readonly axes: Record<string, number>;
}

/** 导出结果：两种形状共有的说明字段 + 要么按人、要么按群的载荷。 */
export interface EmotionExportBundle {
  readonly format: 'humanlike-emotion-export';
  readonly version: 1;
  readonly at: string;
  readonly person?: string;
  readonly group?: string | null;
  readonly axes?: Record<string, number>;
  readonly samples?: number;
  readonly memories: EmotionExportMemory[];
  /** 作用域内一共多少条（不是导出条数）。 */
  readonly total: number;
  /** 导出上限；truncated 时说明只给了最近的一段。 */
  readonly limit: number;
  readonly truncated: boolean;
  readonly note?: string;
}

/** 导出：一个人（或一个群）的情绪档案，JSON 友好；不含别人的数据。 */
export function exportBundle(
  data: EmotionData,
  scope: EmotionScope,
  now: number,
  retentionDays: number,
): EmotionExportBundle {
  const visible = memoriesInScope(data, scope, now, retentionDays);
  const memories: EmotionExportMemory[] = visible.slice(0, EMOTION_EXPORT_MAX).map((memory) => ({
    ...memory,
    axes: Object.fromEntries(
      Object.entries(memory.axes).map(([key, value]) => [key, Math.round(value * 1000) / 1000]),
    ),
  }));
  const truncated = visible.length > memories.length;
  const common = {
    format: 'humanlike-emotion-export',
    version: 1,
    at: new Date(now).toISOString(),
    memories,
    total: visible.length,
    limit: EMOTION_EXPORT_MAX,
    truncated,
    ...(truncated
      ? { note: `只导出最近 ${EMOTION_EXPORT_MAX} 条（共 ${visible.length} 条）；更早的仍在档案里，可缩小作用域或按保留期清理。` }
      : {}),
  } as const;
  if (scope.person !== undefined && personVisible(scope, scope.person)) {
    const person = data.people[scope.person];
    return {
      ...common,
      person: scope.person,
      axes:
        person === undefined
          ? {}
          : Object.fromEntries(
              [...snapshotAxes(person.axes, now)].map(([key, value]) => [key, Math.round(value * 1000) / 1000]),
            ),
      samples: person?.samples ?? 0,
    };
  }
  return { ...common, group: scope.group ?? null };
}
