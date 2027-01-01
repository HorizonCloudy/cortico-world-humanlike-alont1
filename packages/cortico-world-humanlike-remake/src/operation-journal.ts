/**
 * 操作日志：一次 humanlike_exec 从「执行中」到最终回执的生命周期。
 *
 * world.ts 只做入口编排（写权、会话、挂载、授权）；这里负责回执状态机：
 * - 同一 operationId 的并发投递共用一份执行，每个调用仍与自己的中止信号赛跑；
 * - 同一去重键的另一次投递先查回执：成功直接返回，未完成/未知拒绝，绝不重发副作用；
 * - 执行前落「执行中」，执行后落成功/确定失败/结果未知；
 * - 结果未知的内存标记：回执写不进去时也不重发。
 *
 * 「执行中」与「成功」两条回执过写权闸；失败/未知的收尾记录不过闸：
 * 它们只是壳自己命名空间里的账本（不碰旧世界数据），丢了会让重启后把在途写误读成
 * 「还在跑」。写权闸保护的是共享状态与对外副作用，不是这份账本。
 *
 * 「不过闸」只限这份回执账本：实现自己的模块状态写入仍由 ModuleStateStore 的守卫
 * （写权复读 + 中止信号）逐次检查，不因收尾记录不过闸而放宽。
 */
import type { EventStoreReader, ToolOutcome } from 'cortico/core/types.ts';
import { PACK_IMPLEMENTATION } from 'humanlike-playbook-schema';
import type { DataPlanePort } from './data-plane.ts';
import type { Clock } from './clock.ts';
import type { PackAuditOutcome, PackAuditStore } from './pack-audit.ts';
import {
  receiptKey,
  replayText,
  sameDedupe,
  type Receipt,
  type ReceiptBase,
  type ReceiptStore,
  type ReceiptStatus,
} from './receipts.ts';
import { ReceiptCapacityError } from './receipt-file.ts';
import { ImplementationArgError } from './implementations/shared.ts';
import {
  type FetchPort,
  type PanelPort,
  type PersonProfile,
  type RegisteredImplementation,
  type ServiceFetchPort,
} from './registry.ts';
import type { ProactiveDeclaration, ProactiveEnqueue } from './proactive/types.ts';
import type { ImplementationState } from './state.ts';
import { TOOL_EXEC } from './text.ts';
import type { TurnContext } from './turn.ts';
import { isAborted, messageOf, raceAbort } from './util.ts';
import { ABORTED_BEFORE_TEXT, WriteBlocked, unknownResultText, type WritePhase } from './writer.ts';

/** 面向模型的失败回执：统一带工具名前缀。 */
export const execFailure = (text: string): ToolOutcome => ({
  text: `${TOOL_EXEC}：${text}`,
  failed: true,
});

/** 拒绝执行（前置条件不满足，没有产生副作用）。 */
export const execRejection = (reason: string): ToolOutcome => execFailure(`拒绝：${reason}`);

/**
 * 执行已经产生（或可能产生）副作用、但结果不完整：声明式动作序列部分成功、中途中止
 * 或触及上限。操作日志按「结果未知」收尾：不回滚，也不允许换 operationId 重试；
 * report 是给人看的完整回执（已执行/未执行逐条列出）。
 */
export class PartialExecutionError extends Error {
  readonly report: string

  constructor(report: string) {
    super(report)
    this.name = 'PartialExecutionError'
    this.report = report
  }
}

/**
 * 结果未知且调用方不应把它当「确定失败」：声明式工具的动作序列在中止、写失败或
 * 触及上限时可能已有副作用。操作日志按 unknown 收尾，但返回值不带 failed:true
 * （failed 的契约是「确定失败、没有副作用、可换 operationId 重试」，这里三条都不成立）。
 */
export class IndeterminateExecutionError extends Error {
  readonly report: string

  constructor(report: string) {
    super(report)
    this.name = 'IndeterminateExecutionError'
    this.report = report
  }
}

const SUMMARY_LIMIT = 160;

/** 回执摘要：压成一行，超长截断。 */
function summarize(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= SUMMARY_LIMIT ? line : `${line.slice(0, SUMMARY_LIMIT - 1)}…`;
}

/** 工具的人读名：模块 id 只用于诊断，缺省时只写工具 id。 */
const toolLabel = (tool: ReceiptBase['tool']): string =>
  tool.moduleId === undefined ? tool.toolId : `${tool.moduleId}/${tool.toolId}`;

/**
 * 执行一次已通过全部前置检查的操作所需的上下文。
 * base 已构造好（会话、operationId、去重键、工具身份），执行器不再拼字段。
 */
export interface OperationContext {
  readonly base: ReceiptBase;
  readonly implementation: RegisteredImplementation;
  readonly args: Readonly<Record<string, unknown>>;
  /** 只读事件库：实现只拿它，不拿整个宿主。 */
  readonly store: EventStoreReader;
  readonly turn: TurnContext | undefined;
  readonly signal: AbortSignal | undefined;
  /** tool_receipt 通道：模块详细正文，随回执返回。 */
  readonly detail?: string;
  /** 主动联系意图的登记入口（只登记、不发送）；由 World 注入。 */
  readonly enqueueProactive?: (declaration: ProactiveDeclaration) => ProactiveEnqueue;
  /** 本模块的状态存储；由 World 按包与模块命名空间注入。 */
  readonly state?: ImplementationState;
  /** 调用时刻与宿主时区；实现据此估算作息/精力，不读本机时区。 */
  readonly now?: Date;
  readonly timezone?: string;
  /** 网络端口；由 World 注入（生产全局 fetch，测试假实现）。 */
  readonly fetch?: FetchPort;
  readonly resolveHost?: import('./net/guarded.ts').ResolveHost;
  /** 内容服务端口；由 World 用 FFA 配对客户端注入。 */
  readonly serviceFetch?: ServiceFetchPort;
  /** 附件句柄解析端口；由 World 注入（host.blob）。 */
  readonly blob?: (handle: string) => { bytes: Uint8Array; mime: string } | null;
  /** 同包人物档案只读端口；由 World 按当前包与挂载计划注入。 */
  readonly personProfile?: (person: string) => PersonProfile | null;
  /** 本包面板里的原始偏好（只读）；由 World 按当前包注入。 */
  readonly panel?: PanelPort;
  /** 数据面端口：作用域判定、墓碑抑制、删除级联与导出审计；由 World 按当轮事实注入。 */
  readonly dataPlane?: DataPlanePort;
  /** C 级一次性令牌的焚毁动作；在「执行中」落盘、最后一次写权复读之后调用。 */
  readonly consumeToken?: () => void;
}

export interface OperationJournalDeps {
  readonly receipts: ReceiptStore;
  readonly clock: Clock;
  /** 写点入口：先复读写权，可写时执行 body；不可写时抛 WriteBlocked。同步，不吞错。 */
  readonly write: (what: string, phase: WritePhase, body: () => void) => void;
  /**
   * 受审代码审计（#124）：给出时，每次 pack.run 工具调用结束都写一条审计记录
   * （结果码、耗时、包与工具标识、回执引用）。不给就不记（单测直接构造日志时）。
   */
  readonly packAudit?: PackAuditStore;
}

/** 旧档、无密钥或范围变化时，不能向模型返回正文、失败摘要或别的操作号。 */
function canReplay(base: ReceiptBase, prior: { readonly replayScope?: string }): boolean {
  return base.replayScope !== undefined && base.replayScope === prior.replayScope;
}

function outsideScope(status: ReceiptStatus): ToolOutcome {
  if (status === 'running' || status === 'unknown') {
    return execFailure('上一次调用结果未知，无法核对作用域，不返回旧详情，也不会重新执行。请在面板「回执」中人工核对。');
  }
  return execRejection('无法确认旧回执属于当前作用域，本次未执行，也未返回旧内容。请在面板「回执」中人工核对。');
}

// 调用方中止等待时，实现仍可能稍后落地。按账本路径共享在途标记，覆盖同进程重新挂载。
const live = new Map<string, number>();

export class OperationJournal {
  /** 已执行但结果没落账的操作：键是「会话 + operationId」，值是去重键。 */
  private readonly unresolvedOperations = new Map<string, string>();
  /** 正在执行的 operationId → 去重键与同一个结果。 */
  private readonly inflight = new Map<
    string,
    { readonly base: ReceiptBase; readonly promise: Promise<ToolOutcome> }
  >();
  private readonly deps: OperationJournalDeps;

  constructor(deps: OperationJournalDeps) {
    this.deps = deps;
  }

  /**
   * 并发重复投递：同一 operationId 只执行一次，后到者等同一份结果；
   * 但等待与自己的 signal 赛跑，调用方被中止时不替它继续等。
   */
  join(base: ReceiptBase, signal: AbortSignal | undefined): Promise<ToolOutcome> | undefined {
    const entry = this.inflight.get(receiptKey(base.sessionId, base.operationId));
    if (entry === undefined) return undefined;
    if (!sameDedupe(base, entry.base.dedupeKey)) {
      return Promise.resolve(
        execRejection(`operationId ${base.operationId} 已用于另一次调用（去重键不同），拒绝执行`),
      );
    }
    if (!canReplay(base, entry.base)) return Promise.resolve(outsideScope('running'));
    return this.waitFor(entry.promise, signal);
  }

  private async waitFor(shared: Promise<ToolOutcome>, signal: AbortSignal | undefined): Promise<ToolOutcome> {
    const raced = await raceAbort(shared, signal);
    if (!raced.aborted) return raced.value;
    return execFailure(
      '调用已中止：不再等待这次重复投递的结果。同一 operationId 的执行结果仍记录在回执里（面板「回执」可查）。',
    );
  }

  /** 本次运行里「执行过、结果没落账」的 operationId：只回人工核对，绝不再执行。 */
  unresolved(base: ReceiptBase): ToolOutcome | undefined {
    const key = receiptKey(base.sessionId, base.operationId);
    const known = this.unresolvedOperations.get(key);
    if (known === undefined) return undefined;
    if (!sameDedupe(base, known)) {
      return execRejection(`operationId ${base.operationId} 已用于另一次调用（去重键不同），拒绝执行`);
    }
    // 另一个 World（或本 World 的另一面板实例）可能已在账本里落盘了人工核对结论：
    // 已落盘的核对终态优先于内存标记，对齐后放行正常回放；没落盘时保留标记继续挡住重投。
    const persisted = this.deps.receipts.latestReceipt(base.sessionId, base.operationId);
    if (
      persisted !== undefined &&
      persisted.reviewId !== undefined &&
      (persisted.status === 'succeeded' || persisted.status === 'failed') &&
      !this.isActive(persisted)
    ) {
      this.unresolvedOperations.delete(key);
      return undefined;
    }
    return execFailure(
      '上一次调用结果未知（工具已执行，未落回执）。同一 operationId 不再执行副作用，请先人工核对。',
    );
  }

  /** 已有回执（同一 operationId）：成功回结果，失败回原因，未完成/未知只回人工核对。 */
  replay(base: ReceiptBase): ToolOutcome | undefined {
    const receipt = this.deps.receipts.get(base.sessionId, base.operationId);
    return receipt === undefined ? undefined : this.replayReceipt(receipt, base);
  }

  private replayReceipt(receipt: Receipt, base: ReceiptBase): ToolOutcome {
    if (!sameDedupe(base, receipt.dedupeKey)) {
      return execRejection(
        `operationId ${receipt.operationId} 已用于另一次调用（去重键不同），拒绝执行`,
      );
    }
    if (!canReplay(base, receipt)) return outsideScope(receipt.status);
    if (receipt.status === 'succeeded') return { text: receipt.text };
    return execFailure(replayText(receipt));
  }

  /**
   * 同一去重键的另一次投递（operationId 不同）：
   * 先在所有同范围回执里按原规则选中——同范围成功回执照旧返回原文，同范围未完成
   * 回执照旧回人工核对；同范围没有可用回执时才看范围外的：只读工具（readonly）换新
   * 操作号放行重新执行（返回 undefined，由调用方正常执行并落一条当前范围的新回执），
   * 会写入的工具照旧拒绝。同范围优先是因为 findByDedupeKey 新的在前：乙放行重跑之后
   * 最新成功回执是乙的，甲再调必须选中自己的同范围回执回放，而不是再放行第三次执行。
   */
  duplicate(base: ReceiptBase, options?: { readonly?: boolean }): ToolOutcome | undefined {
    const priors = this.deps.receipts.findByDedupeKey(base.dedupeKey, base.legacyDedupeKey);
    if (priors.length === 0) return undefined;
    // 无法判定读写的旧记录也会精简。A 级换号仍可重查，不能让旧占位遮住当前未决。
    const sameScope = priors.filter((item) =>
      canReplay(base, item) && !(item.compact && options?.readonly),
    );
    const succeeded = sameScope.find((item) => item.status === 'succeeded');
    if (succeeded !== undefined) return this.replayReceipt(succeeded, base);
    const unresolved = sameScope.find(
      (item) => item.status === 'unknown' || item.status === 'running',
    );
    if (unresolved !== undefined) {
      return execFailure(
        `${replayText(unresolved)} 这次投递的 operationId 是 ${base.operationId}，已有记录是 ${unresolved.operationId}；同一内容不会重新执行。`,
      );
    }
    // 同范围没有可用回执：剩下的只能是范围外的（或全是确定失败，此时直接放行重试，
    // 与原行为一致）。只读工具重新执行没有副作用，结果只属于当前范围，旧回执原样留存；
    // 会写入的工具照旧拒绝，不返回旧内容也不重发副作用。
    const readonlyCall = options?.readonly === true;
    const outsideSucceeded = priors.find((item) => item.status === 'succeeded');
    if (outsideSucceeded !== undefined) {
      if (readonlyCall) return undefined;
      return this.replayReceipt(outsideSucceeded, base);
    }
    const outsideUnresolved = priors.find(
      (item) => item.status === 'unknown' || item.status === 'running',
    );
    if (outsideUnresolved !== undefined) {
      if (readonlyCall) return undefined;
      return outsideScope(outsideUnresolved.status);
    }
    return undefined;
  }

  private workerKey(base: ReceiptBase): string {
    return JSON.stringify([this.deps.receipts.path, base.sessionId, base.operationId]);
  }

  isActive(base: ReceiptBase): boolean {
    return live.has(this.workerKey(base));
  }

  /** 仅在人工结论与审计均已落盘后清理会挡住原号的本次运行标记。 */
  reviewed(row: Receipt): void {
    this.unresolvedOperations.delete(receiptKey(row.sessionId, row.operationId));
  }

  /** 外层收尾和底层实现两者都停下之后，才允许人工释放未决名额。 */
  private hold(base: ReceiptBase): () => void {
    const key = this.workerKey(base);
    live.set(key, (live.get(key) ?? 0) + 1);
    return () => {
      const left = (live.get(key) ?? 1) - 1;
      if (left === 0) live.delete(key);
      else live.set(key, left);
    };
  }

  /** 执行并在内存里登记在途；结束（含失败）后撤销登记。 */
  async execute(context: OperationContext): Promise<ToolOutcome> {
    const key = receiptKey(context.base.sessionId, context.base.operationId);
    const release = this.hold(context.base);
    // 受审代码审计（#124）：只对 pack.run 工具调用计时并落一条壳生成的审计。
    const audited = this.deps.packAudit !== undefined && context.implementation.id === PACK_IMPLEMENTATION;
    const startedMs = audited ? this.deps.clock.monotonicMs() : 0;
    const promise = this.run(context);
    this.inflight.set(key, { base: context.base, promise });
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
      release();
      if (audited) this.recordPackAudit(context, startedMs);
    }
  }

  /**
   * 壳统一生成审计（#75 §1.3）：不记参数、输出或正文，只记结果码、耗时、
   * 包与工具标识和回执引用。结果码从已落盘的回执状态推出（与失败两分同构）；
   * 审计写不进去不改变工具结果，下一条审计仍可对照回执。
   */
  private recordPackAudit(context: OperationContext, startedMs: number): void {
    const store = this.deps.packAudit;
    if (store === undefined) return;
    const base = context.base;
    let outcome: PackAuditOutcome = 'unknown';
    try {
      const receipt = this.deps.receipts.get(base.sessionId, base.operationId);
      if (receipt?.status === 'succeeded') outcome = 'succeeded';
      else if (receipt?.status === 'failed') outcome = 'refused';
    } catch {
      // 回执读不出来按结果未知记，不猜成功。
    }
    try {
      store.append({
        packId: base.tool.pack.id,
        packVersion: base.tool.pack.version,
        toolId: base.tool.toolId,
        ...(base.tool.moduleId === undefined ? {} : { moduleId: base.tool.moduleId }),
        outcome,
        durationMs: Math.max(0, Math.round(this.deps.clock.monotonicMs() - startedMs)),
        sessionId: base.sessionId,
        operationId: base.operationId,
      });
    } catch {
      // 审计写失败（磁盘或签名问题）不让已完成的工具调用改口；面板查审计会如实报错。
    }
  }

  /* ── 状态机 ──────────────────────────────────────────────────── */

  private async run(context: OperationContext): Promise<ToolOutcome> {
    const { base, implementation, args, store, turn, signal, detail, enqueueProactive, consumeToken, state, now, timezone, fetch, serviceFetch, blob, personProfile, panel, dataPlane } = context;

    // 先落「执行中」：之后无论崩溃、超时还是失去写权，同一 operationId / 同一去重键都会
    // 按未知挡住重发。写不进去就说明写权或磁盘有问题，此时还没执行，可以直接拒绝。
    try {
      this.deps.write('写回执', 'before-running-receipt', () => {
        this.deps.receipts.transition(base, {
          status: 'running',
          summary: `执行中：${toolLabel(base.tool)}`,
          text: '',
        });
      });
    } catch (error) {
      if (error instanceof ReceiptCapacityError) return execRejection(`回执容量不足，未执行工具。${error.message}`);
      return execRejection(
        `回执不可写（写权不在本世界或磁盘失败），未执行工具，没有产生副作用；修好后可用同一 operationId 重试：${messageOf(error)}`,
      );
    }

    if (isAborted(signal)) {
      this.settle('failed', base, ABORTED_BEFORE_TEXT, '已中止，未执行');
      return execFailure(ABORTED_BEFORE_TEXT);
    }

    // 执行实现前最后一次写权复读；失败时确定没有副作用，令牌也不焚毁。
    try {
      // 只复读、不写：真正要写的是下面的令牌焚毁与实现调用。
      this.deps.write('执行工具', 'before-implementation', () => {});
    } catch (error) {
      const reason = error instanceof WriteBlocked ? error.message : messageOf(error);
      this.settle('failed', base, reason, reason);
      return execRejection(reason);
    }

    // 实现自带的无副作用前置检查（如 pack.run 的隔离/入口/快照/清单）在焚毁令牌前跑完：
    // 前置拒绝是确定未启动，令牌必须保留给修好后换新 operationId 的重试。
    if (implementation.preflight !== undefined) {
      let refusal: string | undefined;
      try {
        refusal = implementation.preflight(args);
      } catch (error) {
        refusal = `前置检查未通过：${messageOf(error)}`;
      }
      if (refusal !== undefined) {
        this.settle('failed', base, refusal, summarize(refusal));
        return execFailure(refusal);
      }
    }

    // C 级令牌在「执行中」落盘、最后一次写权复读之后才焚毁：前面的检查失败时令牌保留。
    if (consumeToken !== undefined) {
      try {
        consumeToken();
      } catch (error) {
        const reason = `单次授权不可用：${messageOf(error)}`;
        this.settle('failed', base, reason, reason);
        return execRejection(reason);
      }
    }

    let text: string;
    try {
      const work = implementation.run(args, {
        // 实现只拿只读事件库，不拿整个宿主：没有 pushEvent 之类的写入口。
        store,
        sessionId: base.sessionId,
        senderKeys: turn?.senderKeys ?? new Set<string>(),
        speakerIds: turn?.speakerIds ?? new Set<string>(),
        triggers: turn?.triggers ?? new Set<string>(),
        ...(state === undefined ? {} : { state }),
        ...(now === undefined ? {} : { now }),
        ...(timezone === undefined ? {} : { timezone }),
        ...(fetch === undefined ? {} : { fetch }),
        ...(context.resolveHost === undefined ? {} : { resolveHost: context.resolveHost }),
        ...(serviceFetch === undefined ? {} : { serviceFetch }),
        ...(blob === undefined ? {} : { blob }),
        ...(personProfile === undefined ? {} : { personProfile }),
        ...(panel === undefined ? {} : { panel }),
        ...(dataPlane === undefined ? {} : { dataPlane }),
        ...(enqueueProactive === undefined ? {} : { enqueueProactive }),
        // 只读历史时排除本批来信：提问里出现词本身不算词条。
        ...(turn === undefined ? {} : { beforeCursor: turn.fromCursor }),
        // 自动选图只看当轮来信的附件引用：历史附件不属于这一轮。
        ...(turn === undefined ? {} : { imageBlobs: turn.imageBlobs }),
        // 闲置判定只看本批来信的信封时刻，不拿进程时钟猜。
        ...(turn?.lastIncomingAt === undefined ? {} : { lastActivityAt: turn.lastIncomingAt }),
        ...(signal === undefined ? {} : { signal }),
      });
      const done = this.hold(base);
      void work.then(done, done);
      const outcome = await raceAbort(work, signal);
      if (outcome.aborted) {
        this.settleUnknown(base, '调用在执行中被中止（超时或宿主放弃）');
        return execFailure(unknownResultText('调用在中途被中止（超时或宿主放弃）'));
      }
      // 实现自报「确定失败且没有副作用」：按失败收尾，允许换新 operationId 重试。
      if (outcome.value.failed === true) {
        const message = outcome.value.text;
        this.settle('failed', base, message, summarize(message));
        return execFailure(message);
      }
      text = detail === undefined ? outcome.value.text : `${detail}\n\n${outcome.value.text}`;
    } catch (error) {
      // 声明式工具的动作序列部分成功：同样按结果未知收尾，但不回 failed:true
      // （那不是「确定失败」，也不允许换 operationId 重试）。
      if (error instanceof IndeterminateExecutionError) {
        this.settleUnknown(base, error.report)
        return {
          text: `${error.report}\n本次结果未知：不回滚、不重试；同一 operationId 只会返回这条记录，请先人工核对（面板「回执」可按 operationId 查看）。`,
        }
      }
      // 声明式动作部分成功：副作用可能已发生，按结果未知收尾，不给重试入口。
      if (error instanceof PartialExecutionError) {
        this.settleUnknown(base, error.report)
        return execFailure(
          `${error.report}\n本次结果未知：不回滚、不重试；同一 operationId 只会返回这条记录，请先人工核对（面板「回执」可按 operationId 查看）。`,
        );
      }
      // ImplementationArgError 的契约是「在任何副作用之前抛出」（见 registry.ts）；
      // 调用已中止时无法确认，按结果未知处理。
      if (error instanceof ImplementationArgError && !isAborted(signal)) {
        const message = `参数不合法：${error.message}`;
        this.settle('failed', base, message, message);
        return execRejection(message);
      }
      this.settleUnknown(base, `实现执行失败（${messageOf(error)}）`);
      return execFailure(unknownResultText(`实现执行失败（${messageOf(error)}）`));
    }

    // 实现已返回、但调用被中止：宿主可能已丢弃结果，不谎报成功。
    if (isAborted(signal)) {
      this.settleUnknown(base, '实现已返回，但调用在写回执前被中止');
      return execFailure(unknownResultText('调用在写回执前被中止'));
    }

    // 最后一个写点：成功回执。
    try {
      this.deps.write('写回执', 'before-final-receipt', () => {
        this.deps.receipts.transition(base, { status: 'succeeded', summary: summarize(text), text });
      });
    } catch (error) {
      const reason =
        error instanceof WriteBlocked ? error.message : `回执写入失败（${messageOf(error)}）`;
      this.settleUnknown(base, reason);
      return execFailure(unknownResultText(reason));
    }
    return { text };
  }

  /**
   * 收尾记录（失败/未知）直接写账本，不过写权闸：见文件头。写不进去也不改返回值。
   */
  private settle(
    status: 'failed' | 'unknown',
    base: ReceiptBase,
    reason: string,
    summary: string,
  ): void {
    if (status === 'unknown') {
      this.unresolvedOperations.set(receiptKey(base.sessionId, base.operationId), base.dedupeKey);
    }
    try {
      this.deps.receipts.transition(base, {
        status,
        summary,
        // 未知时沿用已记录的正文；确定失败时正文就是原因。
        ...(status === 'unknown' ? { error: reason } : { text: reason }),
      });
    } catch {
      // 账本写不进去只能靠返回值与内存标记；不重试副作用。
    }
  }

  /** 结果未知：先立内存标记，再尽力把回执改成 unknown（重启后也按未知处理）。 */
  private settleUnknown(base: ReceiptBase, reason: string): void {
    this.settle('unknown', base, reason, reason);
  }
}
