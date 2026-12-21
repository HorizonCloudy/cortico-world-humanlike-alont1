/**
 * 时间规则在壳侧的执行（#59）：occurrence 存档、tick 求值、意图登记与 after-state 的起算。
 *
 * 职责划分：
 * - 共享包 time.ts 是纯解释器：算到期规则、意图、去重与上限，不读盘、不发送；
 * - 本文件只做持久化与登记：读/写模块命名空间里的 occurrence 存档、把到期意图
 *   交给 ProactiveScheduler.enqueue，并把 after-state 的 armedAt 维护好。
 *
 * 关键约束：
 * - **只登记意图**：本文件不持有 pushEvent，也不调用它；发送、静默、间隔、额度、
 *   授权复核都在调度器里。登记用的授权身份是「本模块声明 proactive 权限的工具 +
 *   B 级启用期授权」：后台 tick 没有会话，sessionId 固定为 `background`；
 *   B 级授权按启用期判定，不需要会话。没有 B 级授权时调度器会在发送前复核丢弃，
 *   这里不登记新的待确认请求，也不提升级别。
 * - **没有每规则定时器**：只在壳现有的 5 秒 tick 里跑一次（world.refresh）。
 * - **惰性**：occurrence 在内存里缓存；同一 tick 只做比较。第一次见到模块时读一次档，
 *   之后只有真正发生变化才写盘。没有时间规则时连档都不读。
 * - **fail-closed**：档读不出来、签名不符、字段损坏都整份拒绝，本模块本轮不产生意图；
 *   修复后重新挂载（重启）才恢复。写前复读写权守卫。
 * - 记录带 RecordIntegrity 的 HMAC（与其它台账共用同一套密钥）；删除级联按作用域
 *   清理 occurrence，避免删除后的数据继续驱动提醒。
 * - 时区只来自 WorldContext.timezone，本地部件复用 proactive/local-time.ts；
 *   比较一律绝对毫秒。时区变更时清掉去重键（lastKey）但保留绝对时刻，
 *   间隔/冷却不受影响，每天/每周在新时区最多再触发一次（不会无限等待，也不会重复）。
 */
import {
  TIME_RULE_ID_PATTERN,
  TIME_SCHEDULE_KINDS,
  evaluateTimeRules,
  timeOccurrenceKey,
  weekdayOfDayKey,
  type ModuleManifest,
  type StateDeclaration,
  type TimeIntent,
  type TimeLocalParts,
  type TimeOccurrence,
  type TimeOccurrences,
  type TimeRule,
  type TimeScheduleKind,
  type TimeStateObservation,
} from 'humanlike-playbook-schema';
import type { Clock } from './clock.ts';
import type { StateWriteNotice } from './declarative-state.ts';
import { integrityError, type RecordIntegrity } from './integrity.ts';
import { localTimeOf } from './proactive/local-time.ts';
import type {
  ProactiveAuthorization,
  ProactiveDeclaration,
  ProactiveEnqueue,
  ProactiveOrigin,
} from './proactive/types.ts';
import type { ImplementationState } from './state.ts';
import { isAborted, isRecord, messageOf } from './util.ts';

/* ── 常量 ───────────────────────────────────────────────────────── */

/** occurrence 存档的文件名：固定小写标识，实现不拿用户输入拼路径。 */
export const TIME_OCCURRENCE_STATE_NAME = 'time-occurrences';

/** occurrence 存档格式版本。 */
export const TIME_OCCURRENCE_VERSION = 1;

/** 后台 tick 没有会话：登记意图时固定用这个 sessionId（B 级授权按启用期判定）。 */
export const TIME_BACKGROUND_SESSION = 'background';

/** 一次 tick 最多处理多少个声明了时间规则的模块。 */
export const TIME_MAX_MODULES_PER_TICK = 8;

/** 一次 tick 全包最多登记多少条意图（每个模块还有自己的 maxIntentsPerTick）。 */
export const TIME_MAX_INTENTS_PER_TICK = 8;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/* ── 存档形状 ───────────────────────────────────────────────────── */

/** 模块命名空间里的 occurrence 存档（整份签名）。 */
export interface TimeOccurrenceFile {
  readonly version: typeof TIME_OCCURRENCE_VERSION;
  /** 计算去重键时的时区；与当前不同就重算键（见文件头）。 */
  readonly timezone: string;
  /** 上次 tick 看到的高水位时刻：now 比它小就是时钟回拨。 */
  readonly lastSeenAt?: number;
  readonly occurrences: TimeOccurrences;
  readonly mac?: string;
}

export type TimeOccurrenceRead =
  | { readonly ok: true; readonly file: TimeOccurrenceFile }
  | { readonly ok: false; readonly reason: string };

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const OCCURRENCE_KEY_PATTERN = /^[a-z0-9][a-z0-9._@-]{0,199}$/;

function parseOccurrence(key: string, value: unknown): TimeOccurrence | string {
  if (!isRecord(value)) return `occurrence ${key} 不是对象`;
  const ruleId = value['ruleId'];
  if (typeof ruleId !== 'string' || !TIME_RULE_ID_PATTERN.test(ruleId)) {
    return `occurrence ${key} 的 ruleId 不合法`;
  }
  const kind = value['kind'];
  if (kind !== undefined && !(TIME_SCHEDULE_KINDS as readonly string[]).includes(kind as string)) {
    return `occurrence ${key} 的 kind 不受支持：${String(kind)}`;
  }
  const seenAt = value['seenAt'];
  if (!isTime(seenAt)) return `occurrence ${key} 的 seenAt 不是合法时刻`;
  const optionalTime = (name: 'lastFiredAt' | 'armedAt'): number | undefined | string => {
    const raw = value[name];
    if (raw === undefined) return undefined;
    return isTime(raw) ? raw : `occurrence ${key} 的 ${name} 不是合法时刻`;
  };
  const lastFiredAt = optionalTime('lastFiredAt');
  if (typeof lastFiredAt === 'string') return lastFiredAt;
  const armedAt = optionalTime('armedAt');
  if (typeof armedAt === 'string') return armedAt;
  const lastKey = value['lastKey'];
  if (lastKey !== undefined && (typeof lastKey !== 'string' || lastKey.length > 200)) {
    return `occurrence ${key} 的 lastKey 不合法`;
  }
  const scope = value['scope'];
  if (scope !== undefined && (typeof scope !== 'string' || scope.length > 500)) {
    return `occurrence ${key} 的 scope 不合法`;
  }
  return {
    ruleId,
    seenAt,
    ...(kind === undefined ? {} : { kind: kind as TimeScheduleKind }),
    ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
    ...(lastKey === undefined ? {} : { lastKey }),
    ...(armedAt === undefined ? {} : { armedAt }),
    ...(scope === undefined ? {} : { scope }),
  };
}

/**
 * 严格解析 occurrence 存档：版本、字段形状、键名逐项核对。
 * 任何一条坏记录都拒绝整份文件（fail-closed），不跳过坏记录继续用剩下的。
 */
export function parseTimeOccurrenceFile(value: unknown): TimeOccurrenceRead {
  if (!isRecord(value)) return { ok: false, reason: 'occurrence 存档顶层必须是对象' };
  if (value['version'] !== TIME_OCCURRENCE_VERSION) {
    return {
      ok: false,
      reason: `occurrence 存档版本不受支持：${JSON.stringify(value['version'])}（只认 ${TIME_OCCURRENCE_VERSION}）`,
    };
  }
  const timezone = value['timezone'];
  if (typeof timezone !== 'string' || timezone.trim() === '') {
    return { ok: false, reason: 'occurrence 存档的 timezone 必须是非空字符串' };
  }
  const lastSeenAt = value['lastSeenAt'];
  if (lastSeenAt !== undefined && !isTime(lastSeenAt)) {
    return { ok: false, reason: 'occurrence 存档的 lastSeenAt 不是合法时刻' };
  }
  const raw = value['occurrences'];
  if (!isRecord(raw)) return { ok: false, reason: 'occurrence 存档缺少 occurrences 对象' };
  const occurrences: Record<string, TimeOccurrence> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (!OCCURRENCE_KEY_PATTERN.test(key)) {
      return { ok: false, reason: `occurrence 键名不合法：${JSON.stringify(key)}` };
    }
    const parsed = parseOccurrence(key, item);
    if (typeof parsed === 'string') return { ok: false, reason: parsed };
    occurrences[key] = parsed;
  }
  const mac = value['mac'];
  if (mac !== undefined && typeof mac !== 'string') {
    return { ok: false, reason: 'occurrence 存档的 mac 不是字符串' };
  }
  return {
    ok: true,
    file: {
      version: TIME_OCCURRENCE_VERSION,
      timezone,
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      occurrences,
      ...(mac === undefined ? {} : { mac }),
    },
  };
}

/* ── 本地部件 ───────────────────────────────────────────────────── */

/**
 * 某一时刻的本地部件：复用壳的 localTimeOf（WorldContext.timezone），
 * 星期由本地日期推出来。时区不合法时 undefined（调用方 fail-closed）。
 */
export function timeLocalParts(date: Date, timezone: string): TimeLocalParts | undefined {
  const local = localTimeOf(date, timezone);
  if (local === undefined) return undefined;
  const weekday = weekdayOfDayKey(local.dayKey);
  if (weekday === undefined) return undefined;
  return { dayKey: local.dayKey, minutes: local.minutes, weekday };
}

/* ── 引擎 ───────────────────────────────────────────────────────── */

/** 当前包身份：意图来源与模块缓存键都用它。 */
export interface TimePackIdentity {
  readonly id: string;
  readonly version: string;
}

/** 启动核对时读到的状态条目（壳从 #52 存档读出）。 */
export interface TimeStateEntry {
  readonly scopeKey: string;
  readonly scopeText: string;
  readonly value: unknown;
  readonly at: number;
}

export type TimeStateEntryRead =
  | { readonly ok: true; readonly entries: readonly TimeStateEntry[] }
  | { readonly ok: false; readonly reason: string };

/** 一次 tick 的结果：处理了几条规则、登记了几条意图、被挡的原因。 */
export interface TimeTickReport {
  readonly evaluated: number;
  readonly intents: number;
  readonly blocked: readonly string[];
  readonly skipped: boolean;
}

export interface TimeRulesEngineOptions {
  readonly clock: Clock;
  /** 宿主时区（WorldContext.timezone）。 */
  readonly timezone: () => string;
  /** 写权判定：返回原因表示当前不可写。每个写点前调用。 */
  readonly canWrite: () => string | undefined;
  /** 本模块的状态命名空间（与 #52 同一个 ModuleStateStore）。 */
  readonly stateFor: (moduleId: string) => ImplementationState;
  readonly pack: () => TimePackIdentity | undefined;
  /**
   * 某个模块所属的包（组合下按模块查）：给了就优先于 pack，
   * 缓存键与意图来源按它逐模块判定，一个包的卸载不牵连别的包（#61）。
   */
  readonly packOf?: (moduleId: string) => TimePackIdentity | undefined;
  /** 当前挂载的、声明了时间规则的模块。 */
  readonly modules: () => readonly ModuleManifest[];
  /** 意图登记入口：只能是壳的 ProactiveScheduler.enqueue。 */
  readonly enqueue: (
    declaration: ProactiveDeclaration,
    origin: ProactiveOrigin,
    authorization: ProactiveAuthorization,
  ) => ProactiveEnqueue;
  /** 当前启用期 id：授权身份的一部分。 */
  readonly enablement: () => string | undefined;
  readonly integrity?: RecordIntegrity;
  readonly onWrite?: () => void;
  readonly log?: (message: string) => void;
  /** 启动核对：读某模块某状态的全部已存条目；缺省不核对。 */
  readonly readStateEntries?: (
    moduleId: string,
    declaration: StateDeclaration,
  ) => TimeStateEntryRead;
}

interface ModuleCache {
  /** 已尝试读档（成功或失败都算）：失败后不再每 tick 重读。 */
  loaded: boolean;
  error?: string;
  timezone: string;
  lastSeenAt?: number;
  occurrences: TimeOccurrences;
  dirty: boolean;
  /** 启动核对做过的包版本；变化时再核对一次。 */
  reconciledFor?: string;
  /** 核对失败的原因：每个 tick 继续报，但不重读。 */
  reconcileError?: string;
}

export class TimeRulesEngine {
  private readonly opts: TimeRulesEngineOptions;
  private active = false;
  private generation = 0;
  private inflight = false;
  /** 模块轮转起点：每次 tick 前移，保证超过上限的模块也轮得到。 */
  private moduleCursor = 0;
  private readonly caches = new Map<string, ModuleCache>();

  constructor(opts: TimeRulesEngineOptions) {
    this.opts = opts;
  }

  /** 进入启用期；与 detach 成对。 */
  attach(): void {
    if (this.active) return;
    this.active = true;
    this.generation += 1;
    this.inflight = false;
    for (const cache of this.caches.values()) cache.reconciledFor = undefined;
  }

  /** 离开启用期：在途 tick 不再登记，也不再写盘。 */
  detach(): void {
    if (!this.active) return;
    this.active = false;
    this.generation += 1;
    this.inflight = false;
  }

  private isCurrent(generation: number): boolean {
    return this.active && this.generation === generation;
  }

  private cacheKey(packId: string, moduleId: string): string {
    return `${packId}/${moduleId}`;
  }

  /* ── 存档 ────────────────────────────────────────────────────── */

  /** 读一次模块的 occurrence 存档；结果（含失败）缓存在内存里。 */
  private loadCache(key: string, moduleId: string): ModuleCache {
    const cached = this.caches.get(key);
    if (cached !== undefined) return cached;
    const timezone = this.opts.timezone();
    const cache: ModuleCache = {
      loaded: false,
      timezone,
      occurrences: {},
      dirty: false,
    };
    let raw: unknown;
    try {
      raw = this.opts.stateFor(moduleId).read(TIME_OCCURRENCE_STATE_NAME);
    } catch (error) {
      cache.loaded = true;
      cache.error = `occurrence 存档不可读：${messageOf(error)}`;
      this.caches.set(key, cache);
      return cache;
    }
    if (raw === undefined) {
      cache.loaded = true;
      this.caches.set(key, cache);
      return cache;
    }
    const integrity = this.opts.integrity;
    if (integrity !== undefined && isRecord(raw)) {
      const verdict = integrity.verify(raw);
      if (verdict !== 'ok') {
        cache.loaded = true;
        cache.error = integrityError(
          verdict === 'missing' ? 'occurrence 存档没有签名' : 'occurrence 存档被改过（签名不符）',
          '从备份恢复；或删掉这份 occurrence 后重新计时',
        );
        this.caches.set(key, cache);
        return cache;
      }
    }
    const parsed = parseTimeOccurrenceFile(raw);
    if (!parsed.ok) {
      cache.loaded = true;
      cache.error = `occurrence 存档损坏（整份拒绝）：${parsed.reason}`;
      this.caches.set(key, cache);
      return cache;
    }
    cache.loaded = true;
    cache.timezone = parsed.file.timezone;
    cache.occurrences = parsed.file.occurrences;
    if (parsed.file.lastSeenAt !== undefined) cache.lastSeenAt = parsed.file.lastSeenAt;
    this.caches.set(key, cache);
    return cache;
  }

  /** 落盘一份 occurrence 存档；返回 undefined 表示成功，否则是原因。 */
  private saveCache(cache: ModuleCache, moduleId: string): string | undefined {
    if (!cache.dirty) return undefined;
    const blocked = this.opts.canWrite();
    if (blocked !== undefined) return `写权不在本世界：${blocked}`;
    const body = {
      version: TIME_OCCURRENCE_VERSION as 1,
      timezone: cache.timezone,
      ...(cache.lastSeenAt === undefined ? {} : { lastSeenAt: cache.lastSeenAt }),
      occurrences: cache.occurrences,
    };
    const value =
      this.opts.integrity === undefined ? body : this.opts.integrity.sign({ ...body });
    try {
      this.opts.stateFor(moduleId).write(TIME_OCCURRENCE_STATE_NAME, value);
    } catch (error) {
      return `occurrence 存档不可写：${messageOf(error)}`;
    }
    cache.dirty = false;
    this.opts.onWrite?.();
    return undefined;
  }

  /* ── 状态写入观察（after-state） ─────────────────────────────── */

  /**
   * 壳在每次 #52 状态写入/删除后通知这里：维护 after-state 的 armedAt。
   * 不抛错：观察失败只记日志，绝不把异常带进状态写入路径。
   */
  observeStateWrite(notice: StateWriteNotice): void {
    if (!this.active) return;
    try {
      // 与 tickOnce 同一份归属判定：扩展包的模块要认它自己的包，否则缓存键对不上。
      const pack = this.opts.packOf?.(notice.moduleId) ?? this.opts.pack();
      if (pack === undefined) return;
      const module = this.opts.modules().find((item) => item.id === notice.moduleId);
      if (module === undefined) return;
      const rules = (module.timeRules ?? []).filter(
        (rule) =>
          rule.schedule.kind === 'after-state' &&
          rule.schedule.state === notice.declaration.name,
      );
      if (rules.length === 0) return;
      const cache = this.loadCache(this.cacheKey(pack.id, module.id), module.id);
      if (cache.error !== undefined) return;
      const now = this.opts.clock.wallNow().getTime();
      let changed = false;
      for (const rule of rules) {
        if (rule.schedule.kind !== 'after-state') continue;
        const key = timeOccurrenceKey(rule.id, notice.scopeKey);
        const record: TimeOccurrence = cache.occurrences[key] ?? {
          ruleId: rule.id,
          seenAt: now,
        };
        const inTarget =
          !notice.removed &&
          (notice.value as unknown) === (rule.schedule.value as unknown);
        if (inTarget && record.armedAt === undefined) {
          cache.occurrences = {
            ...cache.occurrences,
            [key]: {
              ...record,
              armedAt: now,
              seenAt: now,
              scope: notice.scopeText,
            },
          };
          changed = true;
        } else if (!inTarget && record.armedAt !== undefined) {
          const { armedAt: _armed, ...rest } = record;
          cache.occurrences = {
            ...cache.occurrences,
            [key]: { ...rest, seenAt: now, scope: notice.scopeText },
          };
          changed = true;
        }
      }
      if (!changed) return;
      cache.dirty = true;
      const failure = this.saveCache(cache, module.id);
      if (failure !== undefined) {
        this.opts.log?.(`时间规则：${failure}（下个 tick 重试）`);
      }
    } catch (error) {
      this.opts.log?.(`时间规则：观察状态写入失败：${messageOf(error)}`);
    }
  }

  /* ── 删除级联 ────────────────────────────────────────────────── */

  /**
   * 删除级联：清掉作用域命中的 occurrence，返回处理条数与拒绝原因。
   * 删除路径不在 tick 里，允许读档；读不出来的模块如实记原因。
   */
  removeScopes(scopes: ReadonlySet<string>): {
    readonly removed: number;
    readonly refusals: readonly string[];
  } {
    return this.scopeCleanup(scopes, true);
  }

  /** 删除预览：只数命中条数，不写任何东西。 */
  previewScopes(scopes: ReadonlySet<string>): {
    readonly removed: number;
    readonly refusals: readonly string[];
  } {
    return this.scopeCleanup(scopes, false);
  }

  private scopeCleanup(
    scopes: ReadonlySet<string>,
    commit: boolean,
  ): { readonly removed: number; readonly refusals: readonly string[] } {
    if (scopes.size === 0) return { removed: 0, refusals: [] };
    const primary = this.opts.pack();
    if (primary === undefined && this.opts.packOf === undefined) return { removed: 0, refusals: [] };
    const refusals: string[] = [];
    let removed = 0;
    for (const module of this.opts.modules()) {
      if ((module.timeRules ?? []).length === 0) continue;
      const pack = this.opts.packOf?.(module.id) ?? primary;
      if (pack === undefined) continue;
      const cache = this.loadCache(this.cacheKey(pack.id, module.id), module.id);
      if (cache.error !== undefined) {
        refusals.push(`${module.id}：${cache.error}`);
        continue;
      }
      let changed = false;
      const kept: Record<string, TimeOccurrence> = {};
      for (const [key, record] of Object.entries(cache.occurrences)) {
        if (record.scope !== undefined && scopes.has(record.scope)) {
          removed += 1;
          changed = true;
          continue;
        }
        kept[key] = record;
      }
      if (!changed || !commit) continue;
      cache.occurrences = kept;
      cache.dirty = true;
      const failure = this.saveCache(cache, module.id);
      if (failure !== undefined) refusals.push(`${module.id}：${failure}`);
    }
    return { removed, refusals };
  }

  /* ── tick ────────────────────────────────────────────────────── */

  /**
   * 一次 tick：对挂载模块求值时间规则并登记意图。
   * 同一次只跑一份（inflight 守卫）；detach 后旧代次不再登记也不再写。
   */
  tick(signal?: AbortSignal): TimeTickReport {
    if (!this.active) return { evaluated: 0, intents: 0, blocked: [], skipped: true };
    if (this.inflight) return { evaluated: 0, intents: 0, blocked: [], skipped: true };
    this.inflight = true;
    const generation = this.generation;
    try {
      return this.tickOnce(generation, signal);
    } finally {
      if (this.generation === generation) this.inflight = false;
    }
  }

  private tickOnce(generation: number, signal?: AbortSignal): TimeTickReport {
    const blocked: string[] = [];
    const primary = this.opts.pack();
    if (primary === undefined && this.opts.packOf === undefined) {
      return { evaluated: 0, intents: 0, blocked, skipped: true };
    }
    const withRules = this.opts
      .modules()
      .filter((module) => (module.timeRules ?? []).length > 0);
    // 每次 tick 换起点轮转：固定取前 8 个会让第 9 个模块永远轮不到。
    const start = withRules.length === 0 ? 0 : this.moduleCursor % withRules.length;
    this.moduleCursor = (this.moduleCursor + TIME_MAX_MODULES_PER_TICK) % Math.max(1, withRules.length);
    const modules = Array.from(
      { length: Math.min(TIME_MAX_MODULES_PER_TICK, withRules.length) },
      (_, index) => withRules[(start + index) % withRules.length]!,
    );
    // 没有时间规则：一次比较都不做，也不读任何存档。
    if (modules.length === 0) return { evaluated: 0, intents: 0, blocked, skipped: true };

    const timezone = this.opts.timezone();
    const now = this.opts.clock.wallNow();
    const nowMs = now.getTime();
    const local = timeLocalParts(now, timezone);
    let evaluated = 0;
    let intents = 0;

    for (const module of modules) {
      if (!this.isCurrent(generation)) break;
      if (signal?.aborted === true) {
        blocked.push('调用已中止：不再处理时间规则');
        break;
      }
      // 每个模块用自己的包身份：组合下不同模块属于不同的包。
      const pack = this.opts.packOf?.(module.id) ?? primary;
      if (pack === undefined) {
        blocked.push(`${module.id}：所属包不在挂载集合，本次不判定`);
        continue;
      }
      const cache = this.loadCache(this.cacheKey(pack.id, module.id), module.id);
      if (cache.error !== undefined) {
        blocked.push(`${module.id}：${cache.error}`);
        continue;
      }
      // 时区不合法：本模块本轮不判定，也不写盘（不反复刷新 lastSeenAt）。
      if (local === undefined) {
        blocked.push(`${module.id}：无法按时区 ${timezone} 计算本地时间，本次不判定`);
        continue;
      }
      // 写权不在本世界：occurrence 落不了盘，就不登记意图（否则下个 tick 会重复登记）。
      const writeBlocked = this.opts.canWrite();
      if (writeBlocked !== undefined) {
        blocked.push(`${module.id}：写权不在本世界，本次不登记（${writeBlocked}）`);
        continue;
      }
      // 时区变更：保留绝对时刻，清去重键；间隔/冷却不受影响，每天/每周按新时区重算。
      if (cache.timezone !== timezone) {
        const previousZone = cache.timezone;
        const cleared: Record<string, TimeOccurrence> = {};
        for (const [key, record] of Object.entries(cache.occurrences)) {
          const { lastKey: _lastKey, ...rest } = record;
          cleared[key] = rest;
        }
        cache.occurrences = cleared;
        cache.timezone = timezone;
        cache.dirty = true;
        blocked.push(
          `${module.id}：时区已变更（${previousZone} → ${timezone}），去重键已重算；间隔/冷却按绝对时间继续`,
        );
      }

      // 全包上限已经用尽：判定都不做，否则 occurrence 前进而意图丢了（每天规则当天不再重试）。
      if (intents >= TIME_MAX_INTENTS_PER_TICK) {
        blocked.push(`${module.id}：本次 tick 意图数已达全包上限，整个模块留到下次`);
        continue;
      }
      this.reconcile(pack, module, cache, nowMs);

      const rules = module.timeRules ?? [];
      const before = cache.occurrences;
      const result = evaluateTimeRules({
        rules,
        facts: { nowMs, local },
        occurrences: cache.occurrences,
        // 只给剩余预算：解释器据此截断，不会产出登记不下的意图（包声明的更小上限仍然优先）。
        limits: {
          ...(module.timeLimits ?? {}),
          maxIntentsPerTick: Math.min(
            module.timeLimits?.maxIntentsPerTick ?? TIME_MAX_INTENTS_PER_TICK,
            TIME_MAX_INTENTS_PER_TICK - intents,
          ),
        },
        observations: this.observationsOf(rules, cache.occurrences),
        ...(cache.lastSeenAt === undefined ? {} : { lastSeenAt: cache.lastSeenAt }),
      });
      evaluated += result.examined;
      for (const block of result.blocked) {
        blocked.push(`${module.id}/${block.ruleId}：${block.reason}`);
      }
      if (result.rolledBack) {
        blocked.push(`${module.id}：时钟回拨，本次不触发（等待时钟追平）`);
        continue;
      }
      // 解释器只在变化时换新对象：引用不同就说明要落盘（触发、起算、解除都算）。
      if (result.occurrences !== cache.occurrences) cache.dirty = true;
      cache.occurrences = result.occurrences;
      if (result.pruned.length > 0) {
        cache.dirty = true;
        blocked.push(`${module.id}：occurrence 超过保留上限，已淘汰 ${result.pruned.length} 条`);
      }
      cache.lastSeenAt = nowMs;

      const ruleById = new Map(rules.map((rule) => [rule.id, rule] as const));
      for (const intent of result.intents) {
        if (!this.isCurrent(generation)) break;
        if (isAborted(signal)) break;
        if (intents >= TIME_MAX_INTENTS_PER_TICK) {
          blocked.push(`${module.id}/${intent.ruleId}：本次 tick 意图数已达全包上限`);
          break;
        }
        const outcome = this.enqueueIntent(intent, module, pack, ruleById.get(intent.ruleId));
        if (outcome.ok) {
          intents += 1;
        } else {
          blocked.push(`${module.id}/${intent.ruleId}：${outcome.text}`);
          // 登记失败且不是重复：把这条 occurrence 退回 tick 前，下次还能重试。
          if (outcome.dedupe !== true) {
            const previous = before[intent.occurrenceKey];
            const restored = { ...cache.occurrences };
            if (previous === undefined) delete restored[intent.occurrenceKey];
            else restored[intent.occurrenceKey] = previous;
            cache.occurrences = restored;
            cache.dirty = true;
          }
        }
      }

      if (!this.isCurrent(generation)) break;
      const failure = this.saveCache(cache, module.id);
      if (failure !== undefined) blocked.push(`${module.id}：${failure}`);
    }
    return { evaluated, intents, blocked, skipped: false };
  }

  /** 启动核对：只做一次（每个包版本一次），从 #52 存档恢复 after-state 的 armedAt。 */
  private reconcile(
    pack: TimePackIdentity,
    module: ModuleManifest,
    cache: ModuleCache,
    nowMs: number,
  ): void {
    const marker = `${pack.id}@${pack.version}`;
    if (cache.reconciledFor === marker) {
      if (cache.reconcileError !== undefined) {
        this.opts.log?.(`时间规则：${module.id} 的启动核对仍失败：${cache.reconcileError}`);
      }
      return;
    }
    cache.reconciledFor = marker;
    const reader = this.opts.readStateEntries;
    if (reader === undefined) return;
    const afterState = (module.timeRules ?? []).filter(
      (rule) => rule.schedule.kind === 'after-state',
    );
    if (afterState.length === 0) return;
    let error: string | undefined;
    for (const rule of afterState) {
      const schedule = rule.schedule;
      if (schedule.kind !== 'after-state') continue;
      const declaration = (module.state ?? []).find(
        (item) => item.name === schedule.state,
      );
      if (declaration === undefined) continue;
      const read = reader(module.id, declaration);
      if (!read.ok) {
        error = `${module.id}/${rule.id}：${read.reason}`;
        continue;
      }
      const matching = read.entries
        .filter((entry) => (entry.value as unknown) === (schedule.value as unknown))
        .sort((a, b) => b.at - a.at);
      const latest = matching[0];
      // 清之前先记下这条规则原来的起算：重启不重新计时（下面的 stripping 会把它抹掉）。
      const prevArmed =
        latest === undefined
          ? undefined
          : cache.occurrences[timeOccurrenceKey(rule.id, latest.scopeKey)]?.armedAt;
      // 同一规则只保留一个 armedAt：先清掉其它作用域的旧起算。
      const prefix = `${rule.id}@`;
      const next: Record<string, TimeOccurrence> = {};
      for (const [key, record] of Object.entries(cache.occurrences)) {
        if (key === rule.id || key.startsWith(prefix)) {
          const { armedAt: _armed, ...rest } = record;
          next[key] = rest;
        } else {
          next[key] = record;
        }
      }
      cache.occurrences = next;
      if (latest !== undefined) {
        const key = timeOccurrenceKey(rule.id, latest.scopeKey);
        const record: TimeOccurrence = cache.occurrences[key] ?? {
          ruleId: rule.id,
          seenAt: nowMs,
        };
        // 停机期间已过到期时刻：夹到当前时刻，不立即补发，也不无限等待；
        // 已经有 armedAt 的记录保持原值（重启不重新计时）。
        const due = latest.at + schedule.minutes * MINUTE_MS;
        const armedAt = record.armedAt ?? prevArmed ?? (due <= nowMs ? nowMs : latest.at);
        cache.occurrences = {
          ...cache.occurrences,
          [key]: { ...record, armedAt, seenAt: nowMs, scope: latest.scopeText },
        };
      }
      cache.dirty = true;
    }
    cache.reconcileError = error;
    if (error !== undefined) this.opts.log?.(`时间规则：启动核对失败：${error}`);
  }

  /** after-state 的观察：已起算的记录仍在目标值（离开时由写观察立即解除）。 */
  private observationsOf(
    rules: readonly TimeRule[],
    occurrences: TimeOccurrences,
  ): TimeStateObservation[] {
    const out: TimeStateObservation[] = [];
    for (const rule of rules) {
      if (rule.schedule.kind !== 'after-state') continue;
      const prefix = `${rule.id}@`;
      for (const [key, record] of Object.entries(occurrences)) {
        if (key !== rule.id && !key.startsWith(prefix)) continue;
        if (record.armedAt === undefined) continue;
        out.push({
          ruleId: rule.id,
          scopeKey: key === rule.id ? '' : key.slice(prefix.length),
          inTarget: true,
          ...(record.scope === undefined ? {} : { scope: record.scope }),
        });
      }
    }
    return out;
  }

  /** 登记一条意图：来源与授权身份在这里补齐；只登记，不发送。 */
  private enqueueIntent(
    intent: TimeIntent,
    module: ModuleManifest,
    pack: TimePackIdentity,
    rule: TimeRule | undefined,
  ): ProactiveEnqueue {
    const enablementId = this.opts.enablement();
    if (enablementId === undefined) {
      return { ok: false, text: '未登记：当前没有启用期，无法绑定授权身份' };
    }
    // 授权载体：本模块声明 proactive 权限的工具（校验器已保证存在；旧包兜底拒绝）。
    const tool = module.tools.find((item) =>
      item.permissions.some((permission) => permission.startsWith('proactive.')),
    );
    if (tool === undefined) {
      return { ok: false, text: '未登记：本模块没有声明 proactive 权限的工具' };
    }
    const sessionId = TIME_BACKGROUND_SESSION;
    const expiresAt = new Date(
      intent.dueAt + intentTtlMs(rule),
    ).toISOString();
    return this.opts.enqueue(
      {
        // 共享解释器不知道模块身份：同名规则在这里带上包/模块前缀才不会撞键。
        eventKey: `${pack.id}/${module.id}:${intent.eventKey}`,
        content: intent.content,
        reason: intent.reason,
        expiresAt,
      },
      {
        pack,
        moduleId: module.id,
        toolId: tool.id,
        sessionId,
      },
      // 后台没有会话：B 级授权按启用期判定，不需要 sessionId；
      // 没有有效 B 级授权时由调度器复核丢弃，不在这里登记请求或提升级别。
      { level: 'B', sessionId, enablementId },
    );
  }

  /* ── 只读视图 ────────────────────────────────────────────────── */

  /** 面板/诊断：某模块的 occurrence（只读；读不出来时给原因）。 */
  snapshot(moduleId: string): { readonly occurrences: TimeOccurrences; readonly error?: string } {
    const pack = this.opts.packOf?.(moduleId) ?? this.opts.pack();
    if (pack === undefined) return { occurrences: {} };
    const cache = this.loadCache(this.cacheKey(pack.id, moduleId), moduleId);
    return {
      occurrences: cache.occurrences,
      ...(cache.error === undefined ? {} : { error: cache.error }),
    };
  }
}

/** 意图在队列里最多等多久：过期就不该再发（早上问候不该晚上才到）。 */
export function intentTtlMs(rule: TimeRule | undefined): number {
  if (rule === undefined) return 12 * HOUR_MS;
  switch (rule.schedule.kind) {
    case 'daily':
      return 12 * HOUR_MS;
    case 'weekly':
      return 24 * HOUR_MS;
    case 'interval':
    case 'cooldown':
    case 'after-state': {
      const minutes =
        rule.schedule.kind === 'interval'
          ? rule.schedule.everyMinutes
          : rule.schedule.kind === 'cooldown'
            ? rule.schedule.minutes
            : rule.schedule.minutes;
      // 至少一小时、至多一天：短间隔不因过期太快丢意图，长间隔不无限等待。
      return Math.min(Math.max(minutes * MINUTE_MS, HOUR_MS), 24 * HOUR_MS);
    }
  }
}
