/**
 * 共同经历（together）预审实现：按「会话 + 发言人」记住一起经历过的事与待续话头。
 *
 * 从旧 src/modules/together 移植的核心语义（不 import 根 src）：
 * - 经历只追加，不重写历史；
 * - 话头有开有结：还悬着的才提醒，结掉时留一句结果；
 * - 数据按作用域分开，别群的经历不串进来。
 *
 * 本票收紧的部分：
 * - 作用域键是结构化 JSON `[会话 id, 发言人 id]`，不用 `|` 拼接（组件里出现分隔符也不碰撞）；
 * - 发言人是当前会话里实际发言的人（ctx.speakerIds），不接受自报的名字；
 * - 每条记录带 kind：本人陈述（statement）、自己的承诺（promise）或猜测（guess），
 *   提醒时分开对待，不把猜测说成事实；
 * - 话头可以改期/修订原文（revise），不只追加或结案；
 * - 暂停话题（pause/resume）与经历、话头一样按会话作用域保存，别的会话读不到；
 *   话题匹配按归一化键，精确优先、其次最长匹配，短于两个字不猜。
 *
 * 一次调用只做一件事（命令 union）：pause/resume、resolve、revise、记经历四类参数
 * 互斥，混在一起直接是参数错误，不静默忽略其中一半。
 *
 * 旧档：
 * - 版本 2 一次性导入（每条作用域补 `pauses: []`）；
 * - 版本 2/3 一次性迁移成版本 4：每条话头补默认约定版本 1；读入时已经到期的开着话头
 *   补 `offeredVersion: 1`（不批量重放逾期旧约定），还没到期的照常到期提醒一次；
 *   不占领取位；下次成功写盘时存成版本 4；
 * - 版本 1 与未知版本不迁移：工具明确失败并保留原档，不拿空档覆盖（文件本身不删）。
 * - 坏档（不是对象、读不出来）同样明确失败，不覆盖。
 *
 * 精简掉的部分：每日条数上限、自动过期标记、跨模块 favored 归属、
 * 前缀注入（这里只提供工具回执，正文提示词由包声明）。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../registry.ts';
import { messageOf } from '../util.ts';
import { decideEntry, moduleScopeFromContext, parsedScopeAxes, type ModuleScope } from './scope-bridge.ts';
import type { ScopeAxes, ScopeDescriptor, ScopeLocation } from 'humanlike-playbook-schema';
import { formatScope, intersectScopes, isScopeLocation } from 'humanlike-playbook-schema';
import {
  ImplementationArgError,
  argText,
  arrayField,
  clampText,
  currentPersonOf,
  nowOf,
  permissionsOf,
  recordOf,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'threads';
/** 4：每个话头持久约定版本 + 已提示版本 + 领取占位（#129）；版本 2/3 档一次性迁移。 */
const STATE_VERSION = 4;
const MOMENT_CAP = 50;
const THREAD_CAP = 30;
const PAUSE_CAP = 50;
const TOPIC_MAX = 72;
const TEXT_MAX = 200;
const RECALL_LIMIT = 10;

/** 一条记录的来源：本人陈述、自己的承诺或猜测。 */
const KINDS = ['statement', 'promise', 'guess'] as const;
type Kind = (typeof KINDS)[number];

const KIND_LABEL: Readonly<Record<Kind, string>> = {
  statement: '陈述',
  promise: '承诺',
  guess: '猜测',
};

function kindOf(value: unknown): Kind | undefined {
  return KINDS.find((kind) => kind === value);
}

interface Moment {
  at: string;
  text: string;
  kind?: Kind;
}

interface Thread {
  id: string;
  text: string;
  kind?: Kind;
  followAfter?: string;
  resolvedAt?: string;
  outcome?: string;
  /**
   * 约定版本（#129）：持久递增。新建 =1；revise 修订（内容或时间）+1（改回原时间也 +1，
   * 不能靠改回旧时间重置版本）；暂停/恢复/结案/重启不换版本。旧定时器回调记得的是
   * 旧版本，到点复核不符即丢弃。旧档没有 → 读入迁移时补默认 1。
   */
  version: number;
  /** 已提示到哪个约定版本（#129）：同一版本最多主动提一次；revise +1 后自然可再提。 */
  offeredVersion?: number;
  /** 领取占位（#129）：壳原子领取时先落盘，投递成功后由 markThreadOffered 清除。 */
  claim?: { at: string };
}

/**
 * 暂停的话题：只存归一化后的话题与时间，不存拒绝的原因和上下文。
 * 与经历、话头同住在 ScopeRecord 里，所以天然按会话（与发言人）分区。
 */
interface TopicPause {
  /** 归一化后的话题键（见 topicKeyOf）。 */
  topic: string;
  at: string;
  /** 已恢复的留一条记录：再次暂停时更新同一条，不攒重复。 */
  released?: boolean;
}

interface ScopeRecord {
  moments: Moment[];
  threads: Thread[];
  pauses: TopicPause[];
  /** 数据作用域的轴：新档写 session + subject；旧档没有时按档案键 [会话, 发言人] 映射。 */
  scope?: ScopeAxes;
  /**
   * 谈话位置单独记：单条判定只按会话+发言人（位置进 scope 会让会话数据永远匹配不上），
   * 跨会话聚合靠它把私聊与别的群挡在外面。旧档没有这一项。
   */
  location?: ScopeLocation;
}

interface TogetherData {
  version: 4;
  byScope: Record<string, ScopeRecord>;
  nextId: number;
}

const emptyData = (): TogetherData => ({ version: STATE_VERSION, byScope: {}, nextId: 1 });

function momentOf(value: unknown): Moment | undefined {
  const item = recordOf(value);
  const text = item === undefined ? undefined : stringField(item, 'text');
  if (item === undefined || text === undefined) return undefined;
  const kind = kindOf(item['kind']);
  return {
    at: stringField(item, 'at') ?? '',
    text,
    ...(kind === undefined ? {} : { kind }),
  };
}

function threadOf(value: unknown): Thread | undefined {
  const item = recordOf(value);
  if (item === undefined) return undefined;
  const id = stringField(item, 'id');
  const text = stringField(item, 'text');
  if (id === undefined || text === undefined) return undefined;
  const kind = kindOf(item['kind']);
  const followAfter = stringField(item, 'followAfter');
  const resolvedAt = stringField(item, 'resolvedAt');
  const outcome = stringField(item, 'outcome');
  // 约定版本缺省由 load 的迁移层补 1（版本 2/3 档没有这个字段）；
  // 这里只认显式的坏值防御：负数或非整数视同缺省，交给迁移层。
  const rawVersion = item['version'];
  const version =
    typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0
      ? rawVersion
      : 1;
  const offeredRaw = item['offeredVersion'];
  const claimRaw = recordOf(item['claim']);
  const claimAt = claimRaw === undefined ? undefined : stringField(claimRaw, 'at');
  return {
    id,
    text,
    ...(kind === undefined ? {} : { kind }),
    ...(followAfter === undefined ? {} : { followAfter }),
    ...(resolvedAt === undefined ? {} : { resolvedAt }),
    ...(outcome === undefined ? {} : { outcome }),
    version,
    ...(typeof offeredRaw === 'number' && Number.isInteger(offeredRaw) && offeredRaw > 0
      ? { offeredVersion: offeredRaw }
      : {}),
    ...(claimAt === undefined ? {} : { claim: { at: claimAt } }),
  };
}

function pauseOf(value: unknown): TopicPause | undefined {
  const item = recordOf(value);
  if (item === undefined) return undefined;
  const topic = stringField(item, 'topic');
  const at = stringField(item, 'at');
  if (topic === undefined || topic === '' || at === undefined) return undefined;
  return { topic, at, ...(item['released'] === true ? { released: true } : {}) };
}

/**
 * 读档结果：旧档要么一次性导入（版本 2），要么明确拒绝（版本 1/未知/坏档）。
 * 拒绝时不返回任何数据，调用方既不读也不写，原档保留。
 */
type LoadResult =
  | {
      readonly ok: true;
      readonly data: TogetherData;
      /** 本次读入的是 v2/v3 旧档（已按迁移口径在内存里补好，等待一次成功写盘落成 v4）。 */
      readonly migrated?: boolean;
    }
  | { readonly ok: false; readonly text: string };

function scopeRecordOf(value: unknown): ScopeRecord | undefined {
  const item = recordOf(value);
  if (item === undefined) return undefined;
  return {
    moments: arrayField(item, 'moments').flatMap((moment) => momentOf(moment) ?? []),
    threads: arrayField(item, 'threads').flatMap((thread) => threadOf(thread) ?? []),
    // 版本 2 没有 pauses：迁移时补空数组，不是丢数据。
    pauses: arrayField(item, 'pauses').flatMap((pause) => pauseOf(pause) ?? []),
    ...(parsedScopeAxes(item['scope']) === undefined ? {} : { scope: parsedScopeAxes(item['scope']) }),
    ...(isScopeLocation(item['location']) ? { location: item['location'] } : {}),
  };
}

/**
 * 档案键 → 范围：键是 JSON [会话, 发言人]。
 * 认不出的键只留包级（不猜会话，也不猜人）。
 */
export function recordScopeOf(
  record: Pick<ScopeRecord, 'scope'>,
  key: string,
  pack: string,
): ScopeDescriptor {
  if (record.scope !== undefined) return { pack, ...record.scope };
  try {
    const value: unknown = JSON.parse(key);
    if (Array.isArray(value) && typeof value[0] === 'string') {
      return {
        pack,
        session: value[0],
        ...(typeof value[1] === 'string' ? { subject: value[1] } : {}),
      };
    }
  } catch {
    // 坏键：不猜。
  }
  return { pack };
}

/**
 * together 的判定请求：它只按「会话 + 发言人」归档，所以请求也只取这两轴。
 * 位置只用于「跨会话聚合能不能开」的守卫，不参与单条判定（否则会话数据永远匹配不上位置）。
 */
function sessionRequestOf(scope: ModuleScope): ScopeDescriptor {
  return {
    pack: scope.pack,
    ...(scope.request.session === undefined ? {} : { session: scope.request.session }),
    ...(scope.request.subject === undefined ? {} : { subject: scope.request.subject }),
  };
}

export function decideTogether(
  scope: ModuleScope,
  data: ScopeDescriptor,
  action: 'read' | 'write' | 'delete',
): boolean {
  const module: ModuleScope = { ...scope, request: sessionRequestOf(scope) };
  return decideEntry(module, data, action).allowed;
}

/**
 * 读档。版本 2/3 一次性迁移成版本 4：每条话头补默认约定版本 1（pauses 缺省补空表）；
 * 读入时已经到期的开着话头补 `offeredVersion: 1`（迁移不重放逾期约定），还没到期的
 * 照常到期提醒一次；迁移一次，保留不删，不占领取位。
 * 领取入口（together-v4 的 claimDueThread）读到旧档会先落盘升 v4（哪怕本轮没领到），
 * 让「读入时已到期」的盖章只在首次迁移时决定一次；回忆路径保持只读，不改原档。
 * 版本 1 与未知版本不迁移，明确失败并保留原档，不拿空档覆盖。坏档同样明确失败。
 */
function load(ctx: ImplementationContext): LoadResult {
  let raw: unknown;
  try {
    raw = ctx.state?.read(STATE_NAME);
  } catch (error) {
    // 坏 JSON / 读失败：说得出口的失败，而不是把异常漏给调用方或当成空档。
    return {
      ok: false,
      text: `共同经历档案读不出来（${messageOf(error)}）：没有读取，也没有覆盖它。`,
    };
  }
  if (raw === undefined) return { ok: true, data: emptyData() };
  const record = recordOf(raw);
  if (record === undefined) {
    return { ok: false, text: '共同经历档案不是对象：没有读取，也没有覆盖它。' };
  }
  const version = record['version'];
  if (version !== 2 && version !== 3 && version !== 4) {
    return {
      ok: false,
      text:
        `共同经历档案版本 ${String(version)} 不认识：不迁移，也没有覆盖它。` +
        '备份或升级后再用；新记录不会写进这份旧档。',
    };
  }
  const byScope: Record<string, ScopeRecord> = {};
  for (const [scope, value] of Object.entries(recordOf(record['byScope']) ?? {})) {
    const item = scopeRecordOf(value);
    if (item !== undefined) byScope[scope] = item;
  }
  // 迁移口径（#129 维护者定 B）：v2/v3 旧档里读入时已经到期的开着话头盖已提示，
  // 升级不重放逾期约定；还没到期的照常到期提醒一次（不因旧档出身吞掉未来的约定）。
  if (version === 2 || version === 3) {
    const nowMs = ctx.now instanceof Date && Number.isFinite(ctx.now.getTime())
      ? ctx.now.getTime()
      : Date.now();
    for (const item of Object.values(byScope)) {
      for (const thread of item.threads) {
        if (thread.resolvedAt !== undefined || thread.offeredVersion !== undefined) continue;
        if (thread.followAfter === undefined) continue;
        const dueMs = Date.parse(thread.followAfter);
        if (Number.isFinite(dueMs) && dueMs <= nowMs) thread.offeredVersion = thread.version;
      }
    }
  }
  const nextId = record['nextId'];
  return {
    ok: true,
    data: {
      version: STATE_VERSION,
      byScope,
      nextId: typeof nextId === 'number' && nextId > 0 ? nextId : 1,
    },
    ...(version === 2 || version === 3 ? { migrated: true } : {}),
  };
}

/** together-v4 的领取/标记共用同一份档：读写入口从这里导出。 */
export const loadThreads = load;

/** 落盘（带声明门禁与去重的 saveState 封装）。v4 领取占位与已提示标记也走这里。 */
export function saveThreads(ctx: ImplementationContext, data: TogetherData): LoadResult {
  try {
    saveState(ctx, STATE_NAME, data);
    return { ok: true, data };
  } catch (error) {
    return {
      ok: false,
      text: `共同经历档案写不进去（${messageOf(error)}）：领取占位没有落盘，这次不投递。`,
    };
  }
}

/** 话题匹配的最短长度：归一化后短于两个字（「好」「的」）不参与包含匹配，不猜。 */
const TOPIC_MIN = 2;

/** 话题归一：夹空格、标点或大小写不同也视作同一话题。 */
function topicKeyOf(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{Z}\p{Cf}]/gu, '');
}

/**
 * 从候选话题里挑最匹配的一个：精确优先，其次最长匹配。
 * allowReverse 为真时也接受「候选被查询包含」（恢复时用户可能贴了更长的一句）；
 * 暂停判定只认「正文包含话题」，不反过来把短正文当成整个话题。
 * 任一侧短于 TOPIC_MIN 不做包含匹配。
 */
function bestTopicOf(
  topics: readonly string[],
  query: string,
  allowReverse: boolean,
): string | undefined {
  const key = topicKeyOf(query);
  if (key.length < TOPIC_MIN) return undefined;
  let exact: string | undefined;
  let longest: string | undefined;
  for (const topic of topics) {
    if (topic.length < TOPIC_MIN) continue;
    if (topic === key) {
      exact = topic;
      continue;
    }
    // 查询包含候选永远算命中；恢复时反过来（候选包含查询）也算。
    const hit = key.includes(topic) || (allowReverse && topic.includes(key));
    if (!hit) continue;
    if (longest === undefined || topic.length > longest.length) longest = topic;
  }
  return exact ?? longest;
}

/** 这条正文命中的暂停话题（只在同一作用域记录里找）；没有就是 undefined。 */
export function pausedTopicOf(record: ScopeRecord, text: string): string | undefined {
  const active = record.pauses
    .filter((pause) => pause.released !== true)
    .map((pause) => pause.topic);
  return bestTopicOf(active, text, false);
}

/** 恢复时匹配暂停话题：精确优先，其次互相包含；歧义时取最长的那一个。 */
function pausedMatchOf(pauses: readonly TopicPause[], query: string): string | undefined {
  const active = pauses.filter((pause) => pause.released !== true).map((pause) => pause.topic);
  return bestTopicOf(active, query, true);
}

/** 暂停/恢复的结果：失败时带可分辨的原因，调用方各给一句准确的文案。 */
type PauseResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'empty' | 'short' | 'too-long' | 'full' };

/**
 * 记录暂停或恢复。同一话题只保留一条：已恢复的再次暂停时改回暂停。
 *
 * 不做时间戳守卫：`at` 是这次调用的处理时刻，不是指令发出的时刻；迟到的旧指令
 * 到达时拿到的是更晚的 now，时间戳永远无法识别它「旧」。真正的去重靠壳的操作日志
 * （同一 operationId 只执行一次）；不同 operationId 的重复指令按新指令处理。
 *
 * 上限是硬上限 PAUSE_CAP：满了先淘汰最旧的已恢复项（按 at）；一条已恢复项都没有时
 * 明确拒绝，不静默丢掉仍在生效的暂停。
 */
function setPause(
  pauses: TopicPause[],
  topic: string,
  at: string,
  change: 'pause' | 'resume',
): PauseResult {
  const key = topicKeyOf(topic);
  if (key === '') return { ok: false, reason: 'empty' };
  if (key.length < TOPIC_MIN) return { ok: false, reason: 'short' };
  if (key.length > TOPIC_MAX) return { ok: false, reason: 'too-long' };
  const old = pauses.find((item) => item.topic === key);
  if (old !== undefined) {
    old.at = at;
    old.released = change === 'resume';
    return { ok: true };
  }
  if (pauses.length >= PAUSE_CAP) {
    // 时间戳解析不了的当最旧（0），不因一条脏时间就拒绝淘汰。
    const atMs = (item: TopicPause): number => {
      const ms = Date.parse(item.at);
      return Number.isFinite(ms) ? ms : 0;
    };
    const released = pauses
      .filter((item) => item.released === true)
      .sort((a, b) => atMs(a) - atMs(b))[0];
    if (released === undefined) return { ok: false, reason: 'full' };
    pauses.splice(pauses.indexOf(released), 1);
  }
  pauses.push({ topic: key, at, ...(change === 'resume' ? { released: true } : {}) });
  return { ok: true };
}

/** 暂停/恢复失败的原因文案：四种原因各说各的，并带上这次是哪个命令。 */
function topicErrorText(
  reason: 'empty' | 'short' | 'too-long' | 'full',
  command: 'pause' | 'resume',
): string {
  switch (reason) {
    case 'empty':
      return `${command} 话题不能为空`;
    case 'short':
      return `${command} 话题太短：归一化后至少 ${TOPIC_MIN} 个字`;
    case 'too-long':
      return `${command} 话题最长 ${TOPIC_MAX} 字（归一化后）`;
    case 'full':
      return `暂停话题已到上限（${PAUSE_CAP} 个）：先 resume 一些不再提的，再暂停新的`;
  }
}

/**
 * 作用域：会话 id + 发言人 id，结构化编码。
 * 发言人必须能在当前会话里确定：显式参数要过 currentPersonOf；
 * 没给时只有恰好一个发言人才能推定，多个就要求指定，不随便挑一个。
 */
function scopeOf(ctx: ImplementationContext, speaker: string): string {
  const who =
    speaker !== ''
      ? speaker
      : ctx.speakerIds.size === 1
        ? [...ctx.speakerIds][0]!
        : undefined;
  if (who === undefined) {
    throw new ImplementationArgError('无法确定当前发言人：请用 speaker 指定本轮实际发言的人');
  }
  return JSON.stringify([ctx.sessionId, who]);
}

function scopeRecord(data: TogetherData, scope: string, axes?: ScopeAxes): ScopeRecord {
  const record = data.byScope[scope];
  if (record !== undefined) return record;
  const created: ScopeRecord = {
    moments: [],
    threads: [],
    pauses: [],
    ...(axes === undefined || Object.keys(axes).length === 0 ? {} : { scope: axes }),
  };
  data.byScope[scope] = created;
  return created;
}

function ago(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '时间不明';
  const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000));
  if (minutes < 2) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  return days === 1 ? '昨天' : `${days} 天前`;
}

const kindTag = (kind: Kind | undefined): string =>
  kind === undefined ? '' : `〔${KIND_LABEL[kind]}〕`;

export const TOGETHER_RECALL: RegisteredImplementation = {
  id: 'builtin.together_recall',
  description:
    '读取当前会话里与这个发言人的共同经历、待续话头与暂停中的话题。只读本地状态，不跨会话；记录会标明是陈述、承诺还是猜测。',
  permissions: permissionsOf('builtin.together_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawLimit = args['limit'];
    if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit))) {
      throw new ImplementationArgError('limit 必须是整数');
    }
    const limit = typeof rawLimit === 'number' ? Math.min(50, Math.max(1, rawLimit)) : RECALL_LIMIT;
    const loaded = load(ctx);
    if (!loaded.ok) return { text: loaded.text, failed: true };
    const data = loaded.data;
    const requestedSpeaker = currentPersonOf(ctx.speakerIds, args['speaker'], 'speaker');
    const speaker =
      requestedSpeaker !== ''
        ? requestedSpeaker
        : ctx.speakerIds.size === 1
          ? [...ctx.speakerIds][0]!
          : '';
    const scope = scopeOf(ctx, speaker);
    const module = moduleScopeFromContext(ctx);

    // 跨会话只读聚合：显式开关、只读、不回写、范围取交集、只在群级请求或管理面。
    if (args['crossSession'] === true) {
      if (speaker === '') {
        return { text: '跨会话聚合需要能确定当前发言人：请用 speaker 指定。', failed: true };
      }
      const group = module.request.location?.kind === 'group' ? module.request.location : undefined;
      if (group === undefined && module.plane !== 'management') {
        return { text: '跨会话聚合只在群级请求或管理面可用：私聊里只看当前会话。', failed: true };
      }
      const entries = Object.entries(data.byScope)
        .map(([key, value]) => ({ key, record: value, scope: recordScopeOf(value, key, module.pack) }))
        // 显式跨会话开关：session 轴由开关本身放弃；主体、包与位置仍必须一致。
        // 群里聚合只收本群的档案：私聊与别的群不能借这个开关流进来。
        // 旧档没有位置：认不出归属就不参与群级聚合（fail-closed）。
        .filter(
          (item) =>
            item.scope.pack === module.pack &&
            item.scope.subject === speaker &&
            (group === undefined ||
              (item.record.location?.kind === 'group' && item.record.location.id === group.id)),
        );
      if (entries.length === 0) {
        return { text: '没有可聚合的共同经历：不跨会话拼凑，也不猜。', failed: true };
      }
      // 交集：主体必须唯一，位置只能来自请求；结果永不含 session，也永不变宽。
      const derived = intersectScopes([
        { source: 'entries', scope: { pack: module.pack, subject: speaker } },
        {
          source: 'request',
          scope: { pack: module.pack, ...(group === undefined ? {} : { location: group }) },
        },
      ]);
      if (!derived.ok) {
        return { text: `跨会话聚合被拒：${derived.reason}`, failed: true };
      }
      const aggregated = entries
        .flatMap((item) =>
          item.record.moments.map((moment) => ({ ...moment, session: item.scope.session ?? '' })),
        )
        .slice(-limit)
        .reverse();
      return {
        text: [
          `跨会话聚合（只读，范围 ${formatScope(derived.scope)}；不回写、不导出）：`,
          ...aggregated.map(
            (moment) =>
              `- ${ago(moment.at, nowOf(ctx.now))}${moment.session === '' ? '' : `（会话 ${moment.session}）`}${kindTag(moment.kind)}：${moment.text}`,
          ),
        ].join('\n'),
      };
    }

    const raw = data.byScope[scope];
    const record =
      raw !== undefined && decideTogether(module, recordScopeOf(raw, scope, module.pack), 'read')
        ? raw
        : undefined;
    const paused = record === undefined ? [] : record.pauses.filter((pause) => pause.released !== true);
    if (
      record === undefined ||
      (record.moments.length === 0 && record.threads.length === 0 && paused.length === 0)
    ) {
      return { text: '这个会话里还没有记下的共同经历或话头：不要假装记得，也别编细节。' };
    }
    const now = nowOf(ctx.now);
    const moments = record.moments.slice(-limit).reverse();
    const open = record.threads.filter((thread) => thread.resolvedAt === undefined);
    // 最近结掉的话头带一句结果：结案后不再追问，但结果还能被引用。
    const resolved = record.threads
      .filter((thread) => thread.resolvedAt !== undefined)
      .slice(-3)
      .reverse();
    /** 话题被暂停时的标记；没有暂停返回 undefined（调用方决定怎么拼）。 */
    const pausedMarkOf = (text: string): string | undefined =>
      pausedTopicOf(record, text) === undefined ? undefined : '（话题已暂停：不主动提）';
    return {
      text: [
        `共同经历 ${record.moments.length} 条，待续话头 ${open.length} 个${
          paused.length === 0 ? '' : `，暂停中的话题 ${paused.length} 个`
        }：`,
        ...moments.map(
          (moment) => `- ${ago(moment.at, now)}${kindTag(moment.kind)}：${moment.text}${pausedMarkOf(moment.text) ?? ''}`,
        ),
        ...open.slice(0, limit).map((thread) => {
          const due = thread.followAfter === undefined ? '' : `（约定 ${thread.followAfter} 之后可接）`;
          return `- 话头 [${thread.id}]${kindTag(thread.kind)}${due}：${thread.text}${pausedMarkOf(thread.text) ?? ''}`;
        }),
        ...resolved.map(
          (thread) =>
            `- 已结 [${thread.id}]：${thread.text}${thread.outcome === undefined ? '' : ` → ${thread.outcome}`}`,
        ),
        ...(paused.length === 0
          ? []
          : [`- 暂停中：${paused.map((pause) => pause.topic).join('、')}（恢复用 together_note resume）`]),
      ].join('\n'),
    };
  },
};

export const TOGETHER_NOTE: RegisteredImplementation = {
  id: 'builtin.together_note',
  description:
    '记一条共同经历或话头，改期/修订一个话头，结掉它，或暂停/恢复一个话题。按当前会话与发言人归档；写成功才回「记下了」。',
  permissions: permissionsOf('builtin.together_note'),
  async run(args, ctx): Promise<ImplementationResult> {
    const text = argText(args['text']);
    const resolveId = argText(args['resolve']);
    const reviseId = argText(args['revise']);
    // 「给了但为空」与「没给」要分开：前者是参数错误，后者是没选这个命令。
    const pauseGiven = args['pause'] !== undefined;
    const resumeGiven = args['resume'] !== undefined;
    const pauseTopic = argText(args['pause']);
    const resumeTopic = argText(args['resume']);
    const outcome = argText(args['outcome']);
    const followAfter = argText(args['followAfter']);
    const rawKind = args['kind'];
    if (rawKind !== undefined && kindOf(rawKind) === undefined) {
      throw new ImplementationArgError('kind 只能是 statement、promise 或 guess');
    }
    const kind = kindOf(rawKind);
    // 命令 union：一次调用只做一件事，参数不互相重叠。
    // text/followAfter 属于 revise 的「要改的字段」，所以只在没有其它命令时才算记经历。
    // 不是「只在暂停」：resume/resolve/revise 也都属于这一类。
    const nonRecordCommand = pauseGiven || resumeGiven || resolveId !== '' || reviseId !== '';
    const commands = [
      pauseGiven ? 'pause' : undefined,
      resumeGiven ? 'resume' : undefined,
      resolveId === '' ? undefined : 'resolve',
      reviseId === '' ? undefined : 'revise',
      !nonRecordCommand && (text !== '' || args['thread'] === true || followAfter !== '') ? 'record' : undefined,
    ].filter((command): command is string => command !== undefined);
    if (commands.length > 1) {
      throw new ImplementationArgError(
        `一次调用只做一件事：${commands.join('、')} 不能混在一起；` +
          'pause/resume 只带话题，resolve 只带编号（可带 outcome），revise 只带编号与要改的字段，记经历用 text/thread/followAfter/kind',
      );
    }
    if (outcome !== '' && resolveId === '') {
      throw new ImplementationArgError('outcome 只与 resolve 一起用：先给要结掉的话头编号');
    }
    if (followAfter !== '' && (resolveId !== '' || pauseGiven || resumeGiven)) {
      throw new ImplementationArgError('followAfter 只用于记经历或修订话头');
    }
    if (commands.length === 0) {
      throw new ImplementationArgError('text、resolve、revise、pause 或 resume 至少给一个');
    }
    if (commands[0] === 'record' && text === '') {
      throw new ImplementationArgError('记经历要有 text：thread/followAfter 不能单独用');
    }
    if (kind !== undefined && ['pause', 'resume', 'resolve'].includes(commands[0]!)) {
      throw new ImplementationArgError('kind 只用于记经历或修订话头');
    }
    if (followAfter !== '' && !Number.isFinite(Date.parse(followAfter))) {
      throw new ImplementationArgError('followAfter 必须是可解析的时间（ISO 字符串）');
    }
    // 统一存成规范 ISO：同一时刻的两种写法不能变成两个不同的约定。
    const followIso = followAfter === '' ? '' : new Date(followAfter).toISOString();

    const loaded = load(ctx);
    if (!loaded.ok) return { text: loaded.text, failed: true };
    const data = loaded.data;
    const scope = scopeOf(ctx, currentPersonOf(ctx.speakerIds, args['speaker'], 'speaker'));
    const module = moduleScopeFromContext(ctx);
    const record = scopeRecord(data, scope, {
      ...(ctx.sessionId === '' ? {} : { session: ctx.sessionId }),
      ...(module.request.subject === undefined ? {} : { subject: module.request.subject }),
    });
    // 位置只落档，不进判定轴：跨会话聚合要用它认出私聊与别的群。
    if (record.location === undefined && module.request.location !== undefined) {
      record.location = module.request.location;
    }
    if (!decideTogether(module, recordScopeOf(record, scope, module.pack), 'write')) {
      return { text: '当前作用域不能写这段共同经历：不写别人的档案。', failed: true };
    }
    const now = nowOf(ctx.now);
    const stamp = now.toISOString();

    if (pauseGiven) {
      const result = setPause(record.pauses, pauseTopic, stamp, 'pause');
      if (!result.ok) throw new ImplementationArgError(topicErrorText(result.reason, 'pause'));
      saveState(ctx, STATE_NAME, data);
      return { text: `暂停了这个话题：${topicKeyOf(pauseTopic)}。本会话里不再主动提它，恢复用 resume。` };
    }

    if (resumeGiven) {
      if (topicKeyOf(resumeTopic) === '') throw new ImplementationArgError('resume 话题不能为空');
      const hit = pausedMatchOf(record.pauses, resumeTopic);
      if (hit === undefined) {
        return { text: `没有暂停中的话题「${resumeTopic}」：用 together_recall 看现有记录。`, failed: true };
      }
      const result = setPause(record.pauses, hit, stamp, 'resume');
      if (!result.ok) {
        // 命中的一定是已有条目，正常不会失败；真失败时如实说原因，不假装恢复。
        return { text: `恢复失败：${topicErrorText(result.reason, 'resume')}。`, failed: true };
      }
      saveState(ctx, STATE_NAME, data);
      return { text: `恢复了这个话题：${hit}。` };
    }

    if (resolveId !== '') {
      const thread = record.threads.find((item) => item.id === resolveId && item.resolvedAt === undefined);
      if (thread === undefined) {
        return { text: `没有编号 ${resolveId} 的待续话头：用 together_recall 看现有编号。`, failed: true };
      }
      thread.resolvedAt = stamp;
      if (outcome !== '') thread.outcome = clampText(outcome, TEXT_MAX);
      saveState(ctx, STATE_NAME, data);
      return { text: `这个话头结了 [${thread.id}]：${thread.text}${outcome === '' ? '' : `\n结果：${outcome}`}` };
    }

    if (reviseId !== '') {
      // 改期/修订的是已有话头：只改它的原文与约定时间，不另开一条，也不顺手结案。
      const thread = record.threads.find((item) => item.id === reviseId && item.resolvedAt === undefined);
      if (thread === undefined) {
        return { text: `没有编号 ${reviseId} 的待续话头：用 together_recall 看现有编号。`, failed: true };
      }
      if (text !== '') thread.text = clampText(text, TEXT_MAX);
      if (kind !== undefined) thread.kind = kind;
      if (args['followAfter'] !== undefined) {
        if (followIso === '') delete thread.followAfter;
        else thread.followAfter = followIso;
      }
      // 约定版本 +1（#129）：revise 是一次新约定——内容或时间变了，旧定时器回调
      // 记的是旧版本，到点复核不符即丢弃；改回原时间也 +1，不能靠它重置版本。
      // 旧领取占位作废（新版本还没有投递在途）；已提示标记保留旧值即可：
      // offeredVersion < version 自然表示新版本还没提过。
      thread.version += 1;
      delete thread.claim;
      saveState(ctx, STATE_NAME, data);
      return {
        text: `改好了话头 [${thread.id}]（约定版本 ${thread.version}）：${thread.text}${
          thread.followAfter === undefined ? '' : `（${thread.followAfter} 之后可以接）`
        }`,
      };
    }

    const clean = clampText(text, TEXT_MAX);
    record.moments.push({ at: stamp, text: clean, ...(kind === undefined ? {} : { kind }) });
    record.moments = record.moments.slice(-MOMENT_CAP);
    const wantsThread = args['thread'] === true || followAfter !== '';
    if (wantsThread) {
      const id = `t${data.nextId++}`;
      record.threads.push({
        id,
        text: clean,
        ...(kind === undefined ? {} : { kind }),
        ...(followIso === '' ? {} : { followAfter: followIso }),
        version: 1,
      });
      record.threads = record.threads.slice(-THREAD_CAP);
      saveState(ctx, STATE_NAME, data);
      return {
        text: `记下了，也留了个话头 [${id}]：${clean}${followIso === '' ? '' : `（${followIso} 之后可以接）`}`,
      };
    }
    saveState(ctx, STATE_NAME, data);
    return { text: `记下了这段经历：${clean}` };
  },
};
