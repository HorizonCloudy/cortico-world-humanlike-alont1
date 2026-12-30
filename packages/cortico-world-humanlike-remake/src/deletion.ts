/**
 * 删除级联：一次删除不只从记忆档案里摘掉正文，还要把别处留下的副本一起脱敏。
 *
 * 为什么需要它：同一条正文会出现在
 * - 回执账本（工具结果原文与摘要）；
 * - 主动联系台账（待发意图的内容、发送历史的 content/reason/note）。
 * 只删档案，模型上下文里的旧回执和还没发出去的主动联系仍然能读出原文。
 *
 * 边界（文档里也写）：
 * - 这里只覆盖壳**自有文件**。宿主事件库、模型上下文与已经发出去的消息不可撤回；
 * - 回执与历史只脱敏正文：id、状态、时间、工具身份保留，才能继续核对「哪次操作发生过」；
 * - 墓碑先记：记失败时其它脱敏照做，报告里如实写拒绝原因（不静默）。
 *
 * 匹配是「这些针出现在这段文字里」：记录 id、正文前缀、被删的人/群。
 * 宁可多脱敏几条，也不让被删的正文留在回执里。
 *
 * 没有「按范围全脱敏」这一档：回执与主动联系只带会话 id，没有主体/位置，
 * 把改写过的副本归到某个人身上做不到。清空整个范围时也是逐条按针匹配。
 */
import type {
  DeletedRecord,
  DeletionPreview,
  DeletionReport,
  DeletionRequest,
} from './data-plane.ts';
import { formatScope } from 'humanlike-playbook-schema';
import type { ReceiptStore } from './receipts.ts';
import type { ProactiveScheduler } from './proactive/scheduler.ts';
import type { TimeRulesEngine } from './time-rules.ts';
import type { TombstoneLedger } from './tombstones.ts';

/** 脱敏占位：一眼看出是删除造成的，不是原文。 */
export const REDACTED_MARKER = '[已删除：正文已脱敏]';

export type { DeletedRecord, DeletionPreview, DeletionReport, DeletionRequest };

interface DeletionCascadeOptions {
  readonly tombstones: TombstoneLedger;
  readonly receipts: ReceiptStore;
  readonly proactive: ProactiveScheduler;
  /** 时间规则的 occurrence 也按作用域清理（可选：单元测试可以只测前两段）。 */
  readonly timeRules?: TimeRulesEngine;
}

/** 正文针的最短长度：太短的词（「好」「在」）会命中任何回执。 */
const MIN_NEEDLE = 6;
/** 正文针取前缀多长：够认出原文，又不把整段长文塞进匹配器。 */
const NEEDLE_PREFIX = 24;

/** 归一：空白折叠，与墓碑的内容 HMAC 同口径。 */
const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();

export class DeletionCascade {
  private readonly tombstones: TombstoneLedger;
  private readonly receipts: ReceiptStore;
  private readonly proactive: ProactiveScheduler;
  private readonly timeRules: TimeRulesEngine | undefined;

  constructor(options: DeletionCascadeOptions) {
    this.tombstones = options.tombstones;
    this.receipts = options.receipts;
    this.proactive = options.proactive;
    this.timeRules = options.timeRules;
  }

  /** 这次删除会在各处命中多少条：不写任何东西。 */
  preview(request: DeletionRequest): DeletionPreview {
    const needles = needlesOf(request);
    const tombstones = request.records.length;
    // 用账本最新状态判断能否立即清除：超额时只允许不扩大占用的收缩式写回。
    const receiptMatch = this.receipts.previewRedact(
      (receipt) => matches(needles, receipt.text, receipt.summary, receipt.error ?? ''),
      REDACTED_MARKER,
    );
    const receipts = receiptMatch.matched;
    const receiptNote = receiptMatch.blocked === undefined ? undefined
      : `回执：${receipts} 条命中正文当前无法立即清除（${receiptMatch.blocked}）；恢复容量后可重试删除`;
    const { queue, history, reason } = this.proactive.previewRedaction((text) => matches(needles, text));
    const time = this.timeRules?.previewScopes(scopesOf(request)) ?? { removed: 0, refusals: [] };
    const canRecord = this.tombstones.canRecord();
    const refusal = canRecord.ok
      ? [reason, receiptNote, ...time.refusals].filter((item): item is string => item !== undefined).join('；')
      : canRecord.reason;
    return {
      tombstones,
      receipts,
      proactiveQueue: queue,
      proactiveHistory: history,
      timeOccurrences: time.removed,
      ...(refusal === undefined || refusal === '' ? {} : { refusal }),
    };
  }

  /**
   * 执行级联。顺序：先记墓碑（正文的「不可复活」凭据），再脱敏回执与主动联系。
   * 任何一段失败都记进 refusals，不打断其它段；调用方把 refusals 拼进回执。
   */
  commit(request: DeletionRequest): DeletionReport {
    const needles = needlesOf(request);
    const refusals: string[] = [];
    let tombstones = 0;
    for (const record of request.records) {
      try {
        this.tombstones.record({ id: record.id, text: record.text, scope: record.scope });
        tombstones += 1;
      } catch (error) {
        refusals.push(`墓碑：${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
    let receipts = 0;
    try {
      receipts = this.receipts.redact(
        (receipt) => matches(needles, receipt.text, receipt.summary, receipt.error ?? ''),
        REDACTED_MARKER,
      );
    } catch (error) {
      refusals.push(`回执：${error instanceof Error ? error.message : String(error)}`);
    }
    let proactiveQueue = 0;
    let proactiveHistory = 0;
    try {
      const report = this.proactive.redactDeletion((text) => matches(needles, text), REDACTED_MARKER);
      proactiveQueue = report.queue;
      proactiveHistory = report.history;
    } catch (error) {
      refusals.push(`主动联系：${error instanceof Error ? error.message : String(error)}`);
    }
    let timeOccurrences = 0;
    if (this.timeRules !== undefined) {
      const report = this.timeRules.removeScopes(scopesOf(request));
      timeOccurrences = report.removed;
      for (const refusal of report.refusals) refusals.push(`时间规则：${refusal}`);
    }
    return {
      tombstones,
      receipts,
      proactiveQueue,
      proactiveHistory,
      timeOccurrences,
      refusals,
    };
  }
}

/** 这次删除涉及的已存作用域：occurrence 按作用域文本精确匹配。 */
function scopesOf(request: DeletionRequest): ReadonlySet<string> {
  const scopes = new Set<string>();
  for (const record of request.records) scopes.add(formatScope(record.scope));
  if (request.scope !== undefined) scopes.add(formatScope(request.scope));
  return scopes;
}

/** 这次删除的匹配针：id 的两种写法、正文前缀、被删的人与群。 */
export function needlesOf(request: DeletionRequest): ReadonlySet<string> {
  const needles = new Set<string>();
  for (const record of request.records) {
    needles.add(record.id);
    needles.add(`[${record.id}]`);
    const text = normalize(record.text);
    if (text.length >= MIN_NEEDLE) {
      needles.add(text.slice(0, Math.min(text.length, NEEDLE_PREFIX)));
    }
  }
  if (request.person !== undefined && request.person.length >= 4) needles.add(request.person);
  if (request.group !== undefined) {
    needles.add(request.group);
    needles.add(request.group.startsWith('group:') ? request.group.slice('group:'.length) : `group:${request.group}`);
  }
  if (request.scope?.subject !== undefined && request.scope.subject.length >= 4) {
    needles.add(request.scope.subject);
  }
  return needles;
}

/**
 * 任一针出现在任一段文字里就算命中。
 * 针是压过空白的，所以草堆也要逐段压：主动联系的正文原样保留换行，
 * 不压就会漏掉「同一段话换了个折行」的副本。逐段压再用换行拼，针不会跨段误命中。
 */
export function matches(needles: ReadonlySet<string>, ...texts: readonly string[]): boolean {
  if (needles.size === 0) return false;
  const haystack = texts.map((text) => normalize(text)).join('\n');
  for (const needle of needles) {
    if (haystack.includes(needle)) return true;
  }
  return false;
}
