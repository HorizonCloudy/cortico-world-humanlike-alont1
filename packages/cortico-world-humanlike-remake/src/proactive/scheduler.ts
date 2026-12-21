/**
 * 主动联系调度器：壳里唯一持有 pushEvent 的地方。
 *
 * 硬限制按顺序判定，任何一条不满足都不发送：
 * 1. 总开关（proactive.enabled）；
 * 2. 静默时段（按宿主时区，左闭右开，支持跨午夜）；
 * 3. 最小间隔 + 婉拒退避（从最后一次发送或婉拒起算）；
 * 4. 每日额度（按宿主时区的自然日）；
 * 5. 同一事件去重（已提醒或婉拒过的 eventKey 永不重复）。
 *
 * 全部状态持久化在台账里，跨重启有效。台账读失败 fail-closed：不发送、不登记。
 *
 * 发送路径只有一条：本类的 pump 里调用 host.pushEvent。包能做的只是通过
 * builtin.proactive_intent 登记意图（见 registry.ts），拿不到这个出口。
 *
 * 至多一次：发送前先把「已占用额度、已记事件键、已出队」落盘，再推送。
 * 进程若在推送前后中断，重放看到的是 unknown 记录，绝不重发；代价是极端情况下
 * 可能少发一条，而不是重复打扰。
 *
 * 启用期与授权：每次 start 是一个新启用期，意图记下登记时的启用期与授权级别；
 * 宿主重启、stop、授权撤销/过期、包升级/卸载之后，旧意图一律作废，不再发送。
 */
import { createHash } from 'node:crypto';
import type { WorldHost } from 'cortico/core/types.ts';
import type { Clock } from '../clock.ts';
import { WORLD_ID, type PackIdentity } from '../identity.ts';
import type { RecordIntegrity } from '../integrity.ts';
import { messageOf } from '../util.ts';
import { effectiveIntervalMinutes, readProactiveConfig, type ProactiveConfig } from './config.ts';
import { ProactiveLedger } from './ledger.ts';
import { inQuietWindow, localTimeOf, parseClock, type LocalTime } from './local-time.ts';
import {
  PROACTIVE_HISTORY_LIMIT,
  PROACTIVE_QUEUE_LIMIT,
  type ProactiveRecord,
  type ProactiveState,
} from './state.ts';
import {
  PROACTIVE_TYPE,
  type ProactiveActionResult,
  type ProactiveAuthorization,
  type ProactiveAuthorizationCheck,
  type ProactiveDeclaration,
  type ProactiveEnqueue,
  type ProactiveIntent,
  type ProactiveOrigin,
  type ProactiveOutcome,
} from './types.ts';

export interface ProactiveSchedulerOptions {
  readonly ledgerPath: string;
  /** 宿主时区（WorldContext.timezone）；静默时段与每日额度都按它算。 */
  readonly timezone: string;
  readonly clock: Clock;
  /** 当前配置段原文；每次判定都重读，热改立即生效。 */
  readonly config: () => unknown;
  /** 写权判定：返回原因表示当前不可写。每个写点前调用。 */
  readonly canWrite: () => string | undefined;
  /** 当前挂载的包；包升级/切换/卸载后，旧版本登记的意图作废。 */
  readonly currentPack?: () => PackIdentity | undefined;
  /** 组合的挂载集合；给了就优先于 currentPack，意图按 id+版本逐条核对（#61）。 */
  readonly currentPacks?: () => readonly PackIdentity[];
  /** 当前启用期 id；宿主重启或 stop 后，旧意图作废。 */
  readonly currentEnablement?: () => string | undefined;
  /** 发送前复核授权；缺省不复核（只有测试会省略）。 */
  readonly authorization?: (intent: ProactiveIntent) => ProactiveAuthorizationCheck;
  /** 台账完整性：给了就签名并核签（生产由 World 传入）。 */
  readonly integrity?: RecordIntegrity;
  /** 台账成功落盘后的通知（基线更新）。 */
  readonly onWrite?: () => void;
}

export interface ProactiveQuotaView {
  readonly day: string | null;
  readonly used: number;
  readonly limit: number | null;
}

export interface ProactiveIntervalView {
  readonly baseMinutes: number | null;
  readonly backoffMinutes: number | null;
  readonly declines: number;
  readonly effectiveMinutes: number | null;
  readonly lastSentAt: string | null;
  readonly lastDeclineAt: string | null;
  readonly nextAllowedAt: string | null;
}

/** 面板与诊断用的只读状态。 */
export interface ProactiveStatus {
  readonly timezone: string;
  readonly now: string;
  readonly local: LocalTime | null;
  readonly config: ProactiveConfig | null;
  readonly configError: string | null;
  readonly ledgerPath: string;
  readonly ledgerError: string | null;
  readonly quiet: boolean | null;
  readonly quota: ProactiveQuotaView;
  readonly interval: ProactiveIntervalView;
  readonly pending: readonly ProactiveIntent[];
  readonly history: readonly ProactiveRecord[];
  /** 现在若要发送会被哪条硬限制挡住；null 表示可以发送。 */
  readonly blockReason: string | null;
}

export type ProactiveFeedbackResult =
  | {
      readonly ok: true;
      readonly declines: number;
      readonly effectiveIntervalMinutes: number;
      readonly text: string;
    }
  | { readonly ok: false; readonly text: string };

const MINUTE_MS = 60_000;

const pushBounded = <T>(list: readonly T[], item: T, limit: number): T[] =>
  [...list, item].slice(-limit);

/** 待发意图的正文匹配：内容、理由与事件键都算（旧键可能写着原话）。 */
const matchesIntent = (intent: ProactiveIntent, match: (text: string) => boolean): boolean =>
  match(intent.content) || match(intent.reason) || match(intent.eventKey);

/** 发送历史的正文匹配：内容、理由、备注与事件键。 */
const matchesRecord = (record: ProactiveRecord, match: (text: string) => boolean): boolean =>
  match(record.content) ||
  match(record.reason) ||
  (record.note !== undefined && match(record.note)) ||
  match(record.eventKey);

/** 记下事件键；已存在时原样返回，不重复追加。 */
const withKey = (keys: readonly string[], key: string): readonly string[] =>
  keys.includes(key) ? keys : [...keys, key];

const intentIdOf = (declaration: ProactiveDeclaration, origin: ProactiveOrigin): string =>
  `intent-${createHash('sha256')
    .update(
      JSON.stringify([
        origin.pack.id,
        origin.pack.version,
        origin.moduleId,
        origin.toolId,
        declaration.eventKey,
      ]),
    )
    .digest('hex')
    .slice(0, 16)}`;

/** 四条硬限制（开关、静默、间隔、额度）的唯一判定。 */
type ProactiveGate =
  | { readonly kind: 'ready' }
  | { readonly kind: 'disabled'; readonly reason: string }
  | { readonly kind: 'quiet'; readonly reason: string }
  | { readonly kind: 'interval'; readonly reason: string }
  | { readonly kind: 'quota'; readonly reason: string };

export class ProactiveScheduler {
  private readonly ledger: ProactiveLedger;
  private readonly opts: ProactiveSchedulerOptions;
  /** start 到 stop 之间才可发送；stop 后即使还有在途 pump 也不推。 */
  private active = false;
  /** 启用期代次：attach/detach 各加一，旧代次的 pump 不再推送。 */
  private generation = 0;
  /** 正在跑的 pump；重复调用复用它，不排队。 */
  private inflight: Promise<readonly ProactiveOutcome[]> | undefined;
  private inflightToken: object | undefined;

  constructor(opts: ProactiveSchedulerOptions) {
    this.opts = opts;
    this.ledger = new ProactiveLedger(opts.ledgerPath, {
      ...(opts.integrity === undefined ? {} : { integrity: opts.integrity }),
      ...(opts.onWrite === undefined ? {} : { onWrite: opts.onWrite }),
    });
  }

  get ledgerPath(): string {
    return this.ledger.path;
  }

  /** 进入启用期；与 detach 成对。 */
  attach(): void {
    if (this.active) return;
    this.active = true;
    this.generation += 1;
    this.resetInflight();
  }

  /** 离开启用期：在途 pump 的下一次检查不再推送。 */
  detach(): void {
    if (!this.active) return;
    this.active = false;
    this.generation += 1;
    this.resetInflight();
  }

  /** 换代后允许新的 pump 立刻开始；旧 pump 仍会按自己的代次收尾。 */
  private resetInflight(): void {
    this.inflight = undefined;
    this.inflightToken = undefined;
  }

  private isCurrent(generation: number): boolean {
    return this.active && this.generation === generation;
  }

  /* ── 意图队列 ────────────────────────────────────────────────── */

  /**
   * 登记一条意图：只落队列，不发送。
   * 台账读不了就拒绝登记（无法确认是否重复）；同一事件（eventKey）只登记一次。
   */
  enqueue(
    declaration: ProactiveDeclaration,
    origin: ProactiveOrigin,
    authorization: ProactiveAuthorization,
  ): ProactiveEnqueue {
    const blocked = this.opts.canWrite();
    if (blocked !== undefined) return { ok: false, text: `未登记：写权不在本世界（${blocked}）` };

    const load = this.ledger.load();
    if (!load.ok) {
      return { ok: false, text: `未登记：主动联系台账不可读，无法确认是否重复：${load.reason}` };
    }
    const state = load.state;
    if (state.sentKeys.includes(declaration.eventKey)) {
      return {
        ok: false,
        dedupe: true,
        text: `未登记：同一事件（${declaration.eventKey}）已经提醒或婉拒过，不重复发送。`,
      };
    }
    const queued = state.queue.find((intent) => intent.eventKey === declaration.eventKey);
    if (queued !== undefined) {
      return {
        ok: false,
        dedupe: true,
        text: `未登记：同一事件（${declaration.eventKey}）已在待发队列（${queued.id}）。`,
      };
    }
    if (state.queue.length >= PROACTIVE_QUEUE_LIMIT) {
      return {
        ok: false,
        text: `未登记：待发意图已满（${PROACTIVE_QUEUE_LIMIT} 条），等调度器处理后再试。`,
      };
    }

    const intent: ProactiveIntent = {
      ...declaration,
      ...origin,
      id: intentIdOf(declaration, origin),
      enqueuedAt: this.opts.clock.wallNow().toISOString(),
      authorization,
    };
    try {
      this.ledger.save({ ...state, queue: [...state.queue, intent] });
    } catch (error) {
      return { ok: false, text: `未登记：主动联系台账不可写：${messageOf(error)}` };
    }
    return {
      ok: true,
      id: intent.id,
      text:
        `已登记主动联系意图 ${intent.id}：尚未发送。` +
        '由壳的调度器在静默时段外、间隔与每日额度允许时统一发送；包不能直接发送。',
    };
  }

  /* ── 调度与发送 ──────────────────────────────────────────────── */

  /**
   * 尝试发送：同一时间只跑一次，重复调用复用正在进行的那次，不排队。
   * host 只用于 pushEvent；调用方不拿它做别的事。
   */
  pump(host: WorldHost): Promise<readonly ProactiveOutcome[]> {
    if (this.inflight !== undefined) return this.inflight;
    const token = {};
    this.inflightToken = token;
    const clear = (): void => {
      if (this.inflightToken === token) this.resetInflight();
    };
    const run = this.pumpOnce(host, this.generation).then(
      (outcomes) => {
        clear();
        return outcomes;
      },
      (error: unknown) => {
        clear();
        throw error;
      },
    );
    this.inflight = run;
    return run;
  }

  private async pumpOnce(host: WorldHost, generation: number): Promise<readonly ProactiveOutcome[]> {
    const stale = (): ProactiveOutcome => ({
      kind: 'blocked',
      reason: 'World 已停止或已换代，本次调度作废',
    });
    if (!this.isCurrent(generation)) return [stale()];

    const writeBlocked = this.opts.canWrite();
    if (writeBlocked !== undefined) {
      return [{ kind: 'blocked', reason: `写权不在本世界：${writeBlocked}` }];
    }

    const cfgRead = readProactiveConfig(this.opts.config());
    if (!cfgRead.ok) {
      return [{ kind: 'blocked', reason: `主动联系配置不可用：${cfgRead.reason}` }];
    }
    const cfg = cfgRead.value;

    const load = this.ledger.load();
    if (!load.ok) {
      return [{ kind: 'blocked', reason: `主动联系台账不可读，不发送：${load.reason}` }];
    }
    const now = this.opts.clock.wallNow();
    const local = localTimeOf(now, this.opts.timezone);
    if (local === undefined) {
      return [
        { kind: 'blocked', reason: `无法按时区 ${this.opts.timezone} 计算本地时间，不发送` },
      ];
    }

    const outcomes: ProactiveOutcome[] = [];
    const pruned = this.prune(load.state, now, outcomes);
    if (pruned === undefined) {
      return [...outcomes, { kind: 'blocked', reason: '主动联系台账不可写，不发送' }];
    }
    if (pruned.queue.length === 0) return outcomes;

    const gate = this.gateOf(cfg, local, pruned, now);
    if (gate.kind !== 'ready') return [...outcomes, { kind: 'blocked', reason: gate.reason }];

    const selection = this.select(pruned, now);
    if (selection.kind === 'blocked') return [...outcomes, { kind: 'blocked', reason: selection.reason }];
    if (selection.kind === 'none') {
      return [...outcomes, { kind: 'blocked', reason: '待发意图的时机偏好都还没到' }];
    }

    // 丢弃失效意图也要落盘：写不进去就不继续发送，免得每轮重复判同一批。
    if (selection.state !== pruned) {
      try {
        this.ledger.save(selection.state);
      } catch (error) {
        return [...outcomes, { kind: 'blocked', reason: `主动联系台账不可写，不发送：${messageOf(error)}` }];
      }
    }
    outcomes.push(...selection.dropped);
    if (selection.kind === 'empty') return outcomes;
    const intent = selection.intent;

    // 预留前的写点复读。
    const blockedBeforeReserve = this.opts.canWrite();
    if (blockedBeforeReserve !== undefined) {
      return [...outcomes, { kind: 'blocked', reason: `写权不在本世界：${blockedBeforeReserve}` }];
    }

    // 先落盘预留，再推送：中断后重放看到 unknown，绝不重发。
    const record = this.recordOf(intent, 'unknown', now, '已预留发送，结果未落账');
    const reserved: ProactiveState = {
      ...selection.state,
      queue: selection.state.queue.filter((item) => item.id !== intent.id),
      sentKeys: withKey(selection.state.sentKeys, intent.eventKey),
      history: pushBounded(selection.state.history, record, PROACTIVE_HISTORY_LIMIT),
      lastSentAt: now.toISOString(),
      day: local.dayKey,
      sentToday: (selection.state.day === local.dayKey ? selection.state.sentToday : 0) + 1,
    };
    try {
      this.ledger.save(reserved);
    } catch (error) {
      return [...outcomes, { kind: 'blocked', reason: `主动联系台账不可写，不发送：${messageOf(error)}` }];
    }

    if (!this.isCurrent(generation)) return [...outcomes, stale()];
    // 推送前再复读一次：预留已落盘，写不了就不推，也不重发（保持 unknown）。
    const blockedBeforePush = this.opts.canWrite();
    if (blockedBeforePush !== undefined) {
      return [
        ...outcomes,
        { kind: 'blocked', reason: `写权不在本世界，已预留的意图不发送：${blockedBeforePush}` },
      ];
    }

    try {
      // 唯一发送路径：origin internal（正文进入 user 消息），不带 tags
      // （既不是状态快照，也不是对外发言的播放结果），flush 让它在下一批投递。
      const envelope = await host.pushEvent(
        {
          type: PROACTIVE_TYPE,
          ts: now.toISOString(),
          source: WORLD_ID,
          origin: 'internal',
          text: intent.content,
          meta: {
            intentId: intent.id,
            eventKey: intent.eventKey,
            reason: intent.reason,
            pack: { id: intent.pack.id, version: intent.pack.version },
            moduleId: intent.moduleId,
            toolId: intent.toolId,
            ...(intent.sessionId === undefined ? {} : { sessionId: intent.sessionId }),
            // 谈话键进 meta.conv：口风校准按它归档，不按宿主会话键。
            ...(intent.conversationKey === undefined ? {} : { conv: intent.conversationKey }),
            scheduledAt: now.toISOString(),
          },
        },
        { trigger: 'flush' },
      );
      const sent: ProactiveRecord = { ...record, outcome: 'sent', cursor: envelope.cursor };
      // 推送是 await 点：写权可能已转走。写不了就保留 unknown，绝不重发。
      if (this.opts.canWrite() === undefined) this.updateRecord(sent, record);
      outcomes.push({ kind: 'sent', intent, cursor: envelope.cursor });
      return outcomes;
    } catch (error) {
      const unknown: ProactiveRecord = {
        ...record,
        outcome: 'unknown',
        note: `推送失败，结果未知：${messageOf(error)}`,
      };
      if (this.opts.canWrite() === undefined) this.updateRecord(unknown, record);
      outcomes.push({ kind: 'unknown', intent, error: messageOf(error) });
      return outcomes;
    }
  }

  /**
   * 重新读台账后只替换那一条历史记录。
   * 推送失败或台账写不进去时保留预留记录：sentKeys 已占位，绝不重发。
   */
  private updateRecord(record: ProactiveRecord, base: ProactiveRecord): void {
    // 回执落盘也是写点：写权不在本世界就不写（unknown 预留记录已防重发）。
    if (this.opts.canWrite() !== undefined) return;
    const load = this.ledger.load();
    if (!load.ok) return;
    try {
      this.ledger.save({
        ...load.state,
        history: this.replaceRecord(load.state.history, record, base),
      });
    } catch {
      // 已发送但回执没更新：保留 unknown 预留记录，不重试。
    }
  }

  /**
   * 丢弃过期、属于旧包/旧启用期的意图并落盘。
   * 返回 undefined 表示台账写不进去（调用方不发送）；没有可丢的就原样返回。
   */
  private prune(
    state: ProactiveState,
    now: Date,
    outcomes: ProactiveOutcome[],
  ): ProactiveState | undefined {
    const single = this.opts.currentPack?.();
    const packs =
      this.opts.currentPacks === undefined
        ? single === undefined
          ? undefined
          : [single]
        : this.opts.currentPacks();
    const enablement = this.opts.currentEnablement?.();
    const keep: ProactiveIntent[] = [];
    const dropped: Array<{ intent: ProactiveIntent; reason: string }> = [];
    for (const intent of state.queue) {
      if (intent.expiresAt !== undefined && Date.parse(intent.expiresAt) <= now.getTime()) {
        dropped.push({ intent, reason: '意图已过期' });
        continue;
      }
      // 未知不等于匹配：没有挂载包/没有启用期时 fail-closed，旧意图一律作废。
      if (packs === undefined || packs.length === 0) {
        dropped.push({ intent, reason: '当前没有挂载包，旧意图作废' });
        continue;
      }
      if (!packs.some((pack) => intent.pack.id === pack.id && intent.pack.version === pack.version)) {
        dropped.push({ intent, reason: `包 ${intent.pack.id} 已卸载或升级，旧版本的意图作废` });
        continue;
      }
      if (enablement === undefined || intent.authorization.enablementId !== enablement) {
        dropped.push({ intent, reason: '授权所属启用期已结束（宿主重启或 stop），旧意图作废' });
        continue;
      }
      keep.push(intent);
    }
    if (dropped.length === 0) return state;

    let history = state.history;
    for (const item of dropped) {
      history = pushBounded(
        history,
        this.recordOf(item.intent, 'dropped', now, item.reason),
        PROACTIVE_HISTORY_LIMIT,
      );
    }
    const next: ProactiveState = { ...state, queue: keep, history };
    try {
      this.ledger.save(next);
    } catch {
      return undefined;
    }
    for (const item of dropped) {
      outcomes.push({ kind: 'dropped', intent: item.intent, reason: item.reason });
    }
    return next;
  }

  /** 选一条到点的意图；授权失效的当场丢弃并记账，暂时读不到就整轮不发。 */
  private select(
    state: ProactiveState,
    now: Date,
  ):
    | {
        readonly kind: 'intent';
        readonly intent: ProactiveIntent;
        readonly state: ProactiveState;
        readonly dropped: readonly ProactiveOutcome[];
      }
    | {
        readonly kind: 'empty';
        readonly state: ProactiveState;
        readonly dropped: readonly ProactiveOutcome[];
      }
    | { readonly kind: 'none' }
    | { readonly kind: 'blocked'; readonly reason: string } {
    const dropped: ProactiveOutcome[] = [];
    const droppedIds = new Set<string>();
    let history = state.history;

    const stateAfterDrops = (): ProactiveState =>
      droppedIds.size === 0
        ? state
        : {
            ...state,
            queue: state.queue.filter((item) => !droppedIds.has(item.id)),
            history,
          };

    for (const intent of state.queue) {
      if (intent.notBefore !== undefined && Date.parse(intent.notBefore) > now.getTime()) continue;
      const check = this.opts.authorization?.(intent);
      if (check === undefined || check.ok) {
        return { kind: 'intent', intent, state: stateAfterDrops(), dropped };
      }
      if (check.disposition === 'block') return { kind: 'blocked', reason: check.reason };
      droppedIds.add(intent.id);
      history = pushBounded(
        history,
        this.recordOf(intent, 'dropped', now, `授权失效：${check.reason}`),
        PROACTIVE_HISTORY_LIMIT,
      );
      dropped.push({ kind: 'dropped', intent, reason: check.reason });
    }

    if (droppedIds.size > 0) return { kind: 'empty', state: stateAfterDrops(), dropped };
    return { kind: 'none' };
  }

  /** 四条硬限制的唯一判定；状态与发送路径共用。 */
  private gateOf(
    cfg: ProactiveConfig,
    local: LocalTime,
    state: ProactiveState,
    now: Date,
  ): ProactiveGate {
    if (!cfg.enabled) {
      return { kind: 'disabled', reason: '主动联系已在配置里关闭（proactive.enabled=false）' };
    }

    const start = parseClock(cfg.quietStart);
    const end = parseClock(cfg.quietEnd);
    if (start === undefined || end === undefined) {
      return {
        kind: 'quiet',
        reason: `静默时段配置不合法（${cfg.quietStart}–${cfg.quietEnd}，需要 HH:MM）`,
      };
    }
    if (inQuietWindow(local.minutes, start, end)) {
      return {
        kind: 'quiet',
        reason: `当前是静默时段（${cfg.quietStart}–${cfg.quietEnd}，时区 ${this.opts.timezone}）`,
      };
    }

    const anchor = this.anchorMs(state);
    if (anchor !== undefined) {
      const effective = effectiveIntervalMinutes(cfg, state.declines);
      if (now.getTime() < anchor + effective * MINUTE_MS) {
        return {
          kind: 'interval',
          reason:
            `距上次联系或婉拒不足 ${effective} 分钟` +
            `（基础 ${cfg.minIntervalMinutes} 分钟 + ${state.declines} 次婉拒 × ${cfg.backoffMinutes} 分钟退避）`,
        };
      }
    }

    const used = state.day === local.dayKey ? state.sentToday : 0;
    if (used >= cfg.dailyQuota) {
      return {
        kind: 'quota',
        reason: `今日额度已用尽（${used}/${cfg.dailyQuota}，按 ${this.opts.timezone} 的日期计）`,
      };
    }
    return { kind: 'ready' };
  }

  /** 间隔的起算点：最后一次发送与最后一次婉拒里较晚的那个。 */
  private anchorMs(state: ProactiveState): number | undefined {
    const times = [state.lastSentAt, state.lastDeclineAt]
      .filter((item): item is string => item !== undefined)
      .map((item) => Date.parse(item))
      .filter((item) => Number.isFinite(item));
    return times.length === 0 ? undefined : Math.max(...times);
  }

  private recordOf(
    intent: ProactiveIntent,
    outcome: ProactiveRecord['outcome'],
    at: Date,
    note?: string,
  ): ProactiveRecord {
    return {
      id: intent.id,
      eventKey: intent.eventKey,
      content: intent.content,
      reason: intent.reason,
      pack: intent.pack,
      moduleId: intent.moduleId,
      toolId: intent.toolId,
      ...(intent.sessionId === undefined ? {} : { sessionId: intent.sessionId }),
      outcome,
      at: at.toISOString(),
      ...(note === undefined ? {} : { note }),
    };
  }

  /**
   * 用最终记录替换同一意图的预留记录（最后一条同 id 的）。
   * base 是推送前那份预留记录：推送是 await 点，期间可能跑过删除级联把盘上正文换成占位符。
   * 那种情况下只接结局/游标/时间，正文、理由与备注保留盘上那份，绝不把明文写回去。
   */
  private replaceRecord(
    history: readonly ProactiveRecord[],
    record: ProactiveRecord,
    base: ProactiveRecord,
  ): ProactiveRecord[] {
    const next = [...history];
    for (let index = next.length - 1; index >= 0; index -= 1) {
      const existing = next[index];
      if (existing?.id === record.id) {
        const { note: _pushed, ...rest } = record;
        const note = existing.note === base.note ? _pushed : existing.note;
        next[index] = {
          ...rest,
          content: existing.content === base.content ? record.content : existing.content,
          reason: existing.reason === base.reason ? record.reason : existing.reason,
          ...(note === undefined ? {} : { note }),
        };
        return next;
      }
    }
    return pushBounded(history, record, PROACTIVE_HISTORY_LIMIT);
  }

  /* ── 反馈与撤销 ──────────────────────────────────────────────── */

  /**
   * 记录用户对一次主动联系的反馈：
   * accepted=false → 连续婉拒 +1、退避拉长、事件键占位；accepted=true → 退避清零。
   * 只认面板 RPC（webui/client.js → invoke），模型文本不能改这些计数。
   */
  feedback(eventKey: string, accepted: boolean): ProactiveFeedbackResult {
    const blocked = this.opts.canWrite();
    if (blocked !== undefined) return { ok: false, text: `反馈被拒：${blocked}` };
    const load = this.ledger.load();
    if (!load.ok) return { ok: false, text: `主动联系台账不可读：${load.reason}` };
    const state = load.state;
    const queued = state.queue.find((intent) => intent.eventKey === eventKey);
    const known = queued !== undefined || state.history.some((record) => record.eventKey === eventKey);
    if (!known) return { ok: false, text: `没有事件 ${eventKey} 的记录，无法记录反馈` };

    const now = this.opts.clock.wallNow();
    let next: ProactiveState;
    if (accepted) {
      next = { ...state, declines: 0, lastDeclineAt: undefined };
    } else {
      next = {
        ...state,
        declines: state.declines + 1,
        lastDeclineAt: now.toISOString(),
        // 婉拒也占键：同一事件不能再登记、再提醒。
        sentKeys: withKey(state.sentKeys, eventKey),
        // 婉拒一条还没发出的意图：直接撤销，不再打扰，并留下记录。
        queue: state.queue.filter((intent) => intent.eventKey !== eventKey),
        history:
          queued === undefined
            ? state.history
            : pushBounded(
                state.history,
                this.recordOf(queued, 'declined', now, '用户婉拒：不再发送同一事件'),
                PROACTIVE_HISTORY_LIMIT,
              ),
      };
    }
    try {
      this.ledger.save(next);
    } catch (error) {
      return { ok: false, text: `反馈未记录：主动联系台账不可写：${messageOf(error)}` };
    }

    const cfgRead = readProactiveConfig(this.opts.config());
    const cfg = cfgRead.ok ? cfgRead.value : undefined;
    const effective =
      cfg === undefined ? next.declines : effectiveIntervalMinutes(cfg, next.declines);
    return {
      ok: true,
      declines: next.declines,
      effectiveIntervalMinutes: effective,
      text: accepted
        ? `已记录接受：退避清零，间隔恢复${cfg === undefined ? '' : `为 ${effective} 分钟`}。`
        : `已记录婉拒：同一事件不再提醒；下一次联系至少间隔 ${effective} 分钟（连续第 ${next.declines} 次）。`,
    };
  }

  /** 撤销一条还没发出的意图（用户主动取消，不计入婉拒）。 */
  cancel(eventKey: string): ProactiveActionResult {
    const blocked = this.opts.canWrite();
    if (blocked !== undefined) return { ok: false, text: `未撤销：写权不在本世界（${blocked}）` };
    const load = this.ledger.load();
    if (!load.ok) return { ok: false, text: `未撤销：主动联系台账不可读：${load.reason}` };
    const state = load.state;
    const target = state.queue.find((intent) => intent.eventKey === eventKey);
    if (target === undefined) return { ok: false, text: `没有待发意图：${eventKey}` };
    const next: ProactiveState = {
      ...state,
      queue: state.queue.filter((intent) => intent.id !== target.id),
      history: pushBounded(
        state.history,
        this.recordOf(target, 'cancelled', this.opts.clock.wallNow(), '用户撤销'),
        PROACTIVE_HISTORY_LIMIT,
      ),
    };
    try {
      this.ledger.save(next);
    } catch (error) {
      return { ok: false, text: `未撤销：主动联系台账不可写：${messageOf(error)}` };
    }
    return { ok: true, text: `已撤销待发意图 ${target.id}（${eventKey}）。` };
  }

  /* ── 只读视图 ────────────────────────────────────────────────── */

  pending(): ProactiveIntent[] {
    const load = this.ledger.load();
    if (!load.ok) throw new Error(`主动联系台账不可读：${load.reason}`);
    return [...load.state.queue];
  }

  history(limit = 20): ProactiveRecord[] {
    const load = this.ledger.load();
    if (!load.ok) throw new Error(`主动联系台账不可读：${load.reason}`);
    return load.state.history.slice(-Math.max(1, limit)).reverse();
  }

  /* ── 删除级联的脱敏 ─────────────────────────────────────────── */

  /**
   * 预览：命中正文的待发意图与历史各有多少条。只读，不改台账。
   * 台账不可读时返回 reason（不把「读不到」当成 0）。
   */
  previewRedaction(match: (text: string) => boolean): {
    readonly queue: number;
    readonly history: number;
    readonly reason?: string;
  } {
    const load = this.ledger.load();
    if (!load.ok) return { queue: 0, history: 0, reason: load.reason };
    return {
      queue: load.state.queue.filter((intent) => matchesIntent(intent, match)).length,
      history: load.state.history.filter((record) => matchesRecord(record, match)).length,
    };
  }

  /**
   * 删除级联：命中正文的待发意图**作废**（留在队列里可能被发出去），
   * 发送历史的 content/reason/note 换成占位符；id、结局与时间保留。
   * 命中正文的事件键一并换掉，并从已发键里摘掉（否则键本身就是原话的验证器）。
   * 写点前复读写权；台账不可读或不可写时抛错（调用方如实报告，不假装脱敏成功）。
   */
  redactDeletion(
    match: (text: string) => boolean,
    marker: string,
  ): { readonly queue: number; readonly history: number } {
    const load = this.ledger.load();
    if (!load.ok) throw new Error(`主动联系台账不可读：${load.reason}`);
    const blocked = this.opts.canWrite();
    if (blocked !== undefined) throw new Error(`主动联系台账不可写：${blocked}`);
    const queue = load.state.queue.filter((intent) => matchesIntent(intent, match));
    const keep = load.state.queue.filter((intent) => !matchesIntent(intent, match));
    let changed = queue.length;
    const droppedKeys = new Set<string>();
    for (const intent of queue) if (match(intent.eventKey)) droppedKeys.add(intent.eventKey);
    const history = load.state.history.map((record) => {
      if (!matchesRecord(record, match)) return record;
      changed += 1;
      const keyHit = match(record.eventKey);
      if (keyHit) droppedKeys.add(record.eventKey);
      return {
        ...record,
        content: marker,
        reason: marker,
        ...(record.note === undefined ? {} : { note: marker }),
        ...(keyHit ? { eventKey: marker } : {}),
      };
    });
    if (changed === 0) return { queue: 0, history: 0 };
    this.ledger.save({
      ...load.state,
      queue: keep,
      history,
      sentKeys: load.state.sentKeys.filter((key) => !droppedKeys.has(key)),
    });
    return { queue: queue.length, history: changed - queue.length };
  }

  status(): ProactiveStatus {
    const now = this.opts.clock.wallNow();
    const local = localTimeOf(now, this.opts.timezone) ?? null;
    const cfgRead = readProactiveConfig(this.opts.config());
    const cfg = cfgRead.ok ? cfgRead.value : null;
    const load = this.ledger.load();
    const state = load.ok ? load.state : undefined;

    const declines = state?.declines ?? 0;
    const effective = cfg === null ? null : effectiveIntervalMinutes(cfg, declines);
    const anchor = state === undefined ? undefined : this.anchorMs(state);
    const nextAllowedAt =
      anchor === undefined || effective === null
        ? null
        : new Date(anchor + effective * MINUTE_MS).toISOString();

    // 一次判定：静默与阻塞原因都取同一份 gate，不再各算一套。
    const gate =
      cfg !== null && local !== null && state !== undefined
        ? this.gateOf(cfg, local, state, now)
        : undefined;
    let blockReason: string | null = null;
    if (!load.ok) blockReason = `主动联系台账不可读：${load.reason}`;
    else if (!cfgRead.ok) blockReason = `主动联系配置不可用：${cfgRead.reason}`;
    else if (local === null) blockReason = `无法按时区 ${this.opts.timezone} 计算本地时间`;
    else if (gate !== undefined && gate.kind !== 'ready') blockReason = gate.reason;

    return {
      timezone: this.opts.timezone,
      now: now.toISOString(),
      local,
      config: cfg,
      configError: cfgRead.ok ? null : cfgRead.reason,
      ledgerPath: this.ledger.path,
      ledgerError: load.ok ? null : load.reason,
      quiet: gate === undefined ? null : gate.kind === 'quiet',
      quota: {
        // 展示今天真正算数的额度：台账里的日期不是本地今天时从 0 起算。
        day: local?.dayKey ?? state?.day ?? null,
        used: state !== undefined && local !== null && state.day === local.dayKey ? state.sentToday : 0,
        limit: cfg?.dailyQuota ?? null,
      },
      interval: {
        baseMinutes: cfg?.minIntervalMinutes ?? null,
        backoffMinutes: cfg?.backoffMinutes ?? null,
        declines,
        effectiveMinutes: effective,
        lastSentAt: state?.lastSentAt ?? null,
        lastDeclineAt: state?.lastDeclineAt ?? null,
        nextAllowedAt,
      },
      pending: state?.queue ?? [],
      history: state?.history ?? [],
      blockReason,
    };
  }
}
