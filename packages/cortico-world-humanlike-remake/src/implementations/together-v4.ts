/**
 * 话题暂停与约定版本（threads.json v4）的领取与标记（#129）。
 *
 * 状态仍由 together.ts 的 threads 档持有（v4 新增每话头的约定版本、
 * 已提示版本与领取占位）；本文件只做「到点唤醒 → 复核 → 原子领取 → 提示标记」，
 * 供壳的定时唤醒与投递调度调用，不暴露给模型。
 *
 * 语义与 #129 对齐：
 * - 去重键 = 包 id + 模块 id + 会话 + 发言人 + 话头 id + 约定版本；
 * - 原子领取：先把领取占位落盘，再交给投递；占位新鲜期内（默认 60s）同一话头
 *   不会被第二次领取（两次并发投递最多一条）；占位过期说明领取后投递前中断
 *   （渲染成功必同步标记已提示），可证明还没发出，允许复领；
 * - 已提示标记（offeredVersion）在投递成功时落盘：同一约定版本最多主动提一次；
 * - 定向唤醒只带身份 + 版本：版本与当前档不符（revise 后旧定时器到点）直接丢弃；
 * - 复核项：作用域授权（与回忆路径同一 decideTogether 判定）、未取消未结束、已到期、
 *   同版本未提示、占位不新鲜、话题未暂停、flows 仍有效（可选复核接口，#119 未落地时
 *   缺省＝恒有效）、外部闸放行（宿主暂停 / 投递闸门由调用方注入；两类暂停互不混淆、互不清除）。
 */
import type { ImplementationContext } from '../registry.ts';
import { decideTogether, loadThreads, pausedTopicOf, recordScopeOf, saveThreads } from './together.ts';
import { DEFAULT_MODULE_PACK, moduleScopeFromContext } from './scope-bridge.ts';

/** 一次成功领取：投递方拿它去渲染提示，并在成功后调用 markThreadOffered。 */
export interface DuePick {
  /** 作用域档案键（JSON [会话, 发言人]），markThreadOffered 按它回写。 */
  readonly scopeKey: string;
  readonly threadId: string;
  readonly version: number;
  readonly text: string;
  readonly followAfter: string;
  /** 包+模块+会话+发言人+话头+版本：投递日志与外部去重用同一个键。 */
  readonly dedupeKey: string;
}

export interface DueThreadOptions {
  /** 默认 ctx.now。测试与定时器回调可注入当前时刻（迁移盖章与到期判断共用这一刻）。 */
  readonly now?: Date;
  /** 定向唤醒（Persona 定时器回调）：只带身份 + 版本，不符即丢弃。 */
  readonly thread?: { readonly id: string; readonly version: number };
  /** flows 有效性复核（#119 未落地时不传＝恒有效；不要在这里实现 flows）。 */
  readonly flowValid?: (input: { readonly threadId: string; readonly version: number }) => boolean;
  /**
   * 外部闸：宿主暂停、投递闸门等壳侧判定，返回拒绝原因则跳过该话头。
   * 话题暂停（pauses）不经过它：两类暂停互不混淆。
   */
  readonly gate?: (input: { readonly threadId: string; readonly version: number }) =>
    | string
    | undefined;
  /** 领取占位的新鲜窗口（毫秒），默认 60_000；测试可注入更小的时钟间隔。 */
  readonly staleMs?: number;
  /** 模块 id：去重键的模块段。调度器从当轮挂载信息显式传入。 */
  readonly moduleId?: string;
  /** 包 id：去重键的包段；缺省默认包。壳侧与定时器回调显式传入挂载包。 */
  readonly packId?: string;
}

export type ClaimResult =
  | { readonly ok: true; readonly pick?: DuePick }
  | { readonly ok: false; readonly text: string };

/** 领取占位的新鲜窗口：窗口内视为并发在途，不重复领取。 */
const CLAIM_STALE_MS = 60_000;

/**
 * 扫描当前作用域（会话 + 发言人），返回第一条「到期待提示」的话头并原子领取。
 * 领取 = 先把占位落盘（先占位再投递）；调用方投递成功后必须调 markThreadOffered。
 */
export function claimDueThread(
  ctx: ImplementationContext,
  options: DueThreadOptions = {},
): ClaimResult {
  // 生效时刻：options.now 覆盖 ctx.now，迁移盖章与到期判断用同一刻，不各取各的时钟。
  const now = options.now ?? ctx.now ?? new Date();
  const nowMs = now.getTime();
  const effectiveCtx = options.now === undefined ? ctx : { ...ctx, now: options.now };
  const loaded = loadThreads(effectiveCtx);
  if (!loaded.ok) return { ok: false, text: loaded.text };
  const data = loaded.data;
  // 旧档（v2/v3）在领取入口读到就先一次性落盘升 v4，哪怕这一轮没领到话头：
  // 「读入时已到期」的盖章只在首次迁移这一刻决定，不随之后的轮次按新时刻重算，
  // 否则升级当天没到期、几天后才到期的旧话头会被盖成已提示而永远不漏面。写失败
  // 退回旧行为（本轮若领到会随领取占位一起写盘；没领到则下次再试迁移）。
  if (loaded.migrated === true) saveThreads(effectiveCtx, data);
  // 发言人无法唯一确定时不猜作用域：没有可领取的（fail-closed，不跨作用域扫）。
  if (ctx.speakerIds.size !== 1) return { ok: true, pick: undefined };
  const speaker = [...ctx.speakerIds][0]!;
  const scopeKey = JSON.stringify([ctx.sessionId, speaker]);
  const record = data.byScope[scopeKey];
  if (record === undefined) return { ok: true, pick: undefined };
  // 作用域授权：与回忆路径（together.ts 的 TOGETHER_RECALL）同一份 decideTogether 判定。
  // 工作场景不读按人数据：被拒的话头保持未领取、未标记，等符合条件的那一轮再投。
  const module = moduleScopeFromContext(effectiveCtx);
  if (!decideTogether(module, recordScopeOf(record, scopeKey, module.pack), 'read')) {
    return { ok: true, pick: undefined };
  }

  const staleMs = options.staleMs ?? CLAIM_STALE_MS;
  for (const thread of record.threads) {
    // 定向唤醒：身份 + 版本都要对得上，旧回调（revise 前的版本）直接丢弃。
    if (options.thread !== undefined) {
      if (options.thread.id !== thread.id) continue;
      if (options.thread.version !== thread.version) continue;
    }
    // 未取消未结束。
    if (thread.resolvedAt !== undefined) continue;
    // 已到期（解析不了的约定时间当作没约定）。
    if (thread.followAfter === undefined) continue;
    const dueMs = Date.parse(thread.followAfter);
    if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;
    // 同一约定版本最多主动提一次。
    if ((thread.offeredVersion ?? 0) >= thread.version) continue;
    // 并发窗口内的占位 = 已有投递在途，最多一条；过期占位 = 崩溃恢复，可复领。
    if (thread.claim !== undefined) {
      const claimMs = Date.parse(thread.claim.at);
      if (Number.isFinite(claimMs) && nowMs - claimMs < staleMs) continue;
    }
    // 话题暂停（壳的状态，与宿主闸互不混淆）。
    if (pausedTopicOf(record, thread.text) !== undefined) continue;
    // flows 有效性（可选复核接口；缺省恒有效，不越界实现 #119）。
    if (options.flowValid !== undefined && !options.flowValid({ threadId: thread.id, version: thread.version })) {
      continue;
    }
    // 宿主暂停 / 投递闸门（调用方注入的壳侧判定）。
    if (options.gate?.({ threadId: thread.id, version: thread.version }) !== undefined) continue;

    // 原子领取：先把占位落盘，再返回给投递方。
    thread.claim = { at: new Date(nowMs).toISOString() };
    const saved = saveThreads(effectiveCtx, data);
    if (!saved.ok) return { ok: false, text: saved.text };
    return {
      ok: true,
      pick: {
        scopeKey,
        threadId: thread.id,
        version: thread.version,
        text: thread.text,
        followAfter: thread.followAfter,
        dedupeKey: `${options.packId ?? DEFAULT_MODULE_PACK}|${options.moduleId ?? ''}|${ctx.sessionId}|${speaker}|${thread.id}|v${thread.version}`,
      },
    };
  }
  return { ok: true, pick: undefined };
}

/**
 * 投递成功（提示已随轮渲染出去）后标记：记录已提示版本并清掉领取占位。
 * 版本已变（投递期间被 revise）则不标记——旧版本的结果对新约定没有意义。
 */
export function markThreadOffered(ctx: ImplementationContext, pick: DuePick): boolean {
  const loaded = loadThreads(ctx);
  if (!loaded.ok) return false;
  const data = loaded.data;
  const thread = data.byScope[pick.scopeKey]?.threads.find((item) => item.id === pick.threadId);
  if (thread === undefined || thread.version !== pick.version) return false;
  thread.offeredVersion = pick.version;
  delete thread.claim;
  return saveThreads(ctx, data).ok;
}
