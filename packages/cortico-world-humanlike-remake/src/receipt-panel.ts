import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Clock } from './clock.ts';
import type { ExportAuditStore } from './export-audit.ts';
import type { OperationJournal } from './operation-journal.ts';
import { receiptVersion, type Receipt, type ReceiptView, type ReceiptStore } from './receipts.ts';
import { pending, type ReceiptReview } from './receipt-file.ts';

/* ── 面板 RPC ───────────────────────────────────────────────────── */

const viewOf = (receipt: Receipt): ReceiptView => {
  const {
    dedupeKey: _dedupeKey, legacyDedupeKey: _legacyDedupeKey, replayScope: _replayScope,
    text: _text, error: _error, ...view
  } = receipt;
  return view;
};

/** 面板参数：与台账解析的宽松读取不同，这里必须失败即抛。 */
const requireNonEmptyString = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} 必须是非空字符串`);
  return value;
};

export const RECEIPTS_PANEL = 'receipts';
export const RECEIPTS_PANEL_METHODS = [
  'state', 'recent', 'get', 'pending', 'reviews', 'reviewLinks', 'previewReview', 'confirmReview',
  'previewExport', 'confirmExport', 'cancelPreview', 'packAudit',
] as const;

/** 普通查询不需要写权。只有 World 的管理面板持有核对与导出端口。 */
export function invokeReceipts(
  store: ReceiptStore, method: string, args: unknown[], panel?: ReceiptReviewPanel,
): unknown {
  if (method === 'state') {
    if (args.length !== 0) throw new Error('state 不接受参数');
    const error = store.error() ?? null;
    return { path: store.path, count: store.all().length, error, capacity: error ? null : store.capacity() };
  }

  const loadError = store.error();
  if (loadError !== undefined) throw new Error(loadError);

  if (method === 'recent') {
    if (args.length > 1) throw new Error('recent 只接受一个可选参数 limit');
    let limit = 20;
    if (args.length === 1) {
      const value = args[0];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
        throw new Error('recent 的 limit 必须是 1–100 的整数');
      }
      limit = value;
    }
    return store.recent(limit).map(viewOf);
  }

  if (method === 'get') {
    if (args.length < 1 || args.length > 2) throw new Error('get 接受 operationId，可选 sessionId');
    const raw = requireNonEmptyString(args[0], 'operationId');
    const operationId = args.length === 1 ? raw.trim() : raw;
    const sessionId = args.length === 2 ? requireNonEmptyString(args[1], 'sessionId') : undefined;
    return store.findByOperationId(operationId, sessionId).map((receipt) => ({
      ...viewOf(receipt),
      text: receipt.text,
      ...(receipt.error === undefined ? {} : { error: receipt.error }),
    }));
  }

  if (panel) return panel.invoke(method, args);
  throw new Error(`未知方法：${method}`);
}

type Action =
  | { kind: 'review'; row: Receipt; decision: ReceiptReview['decision'] }
  | { kind: 'export'; pack: string; records: ReceiptReview[] };

interface PanelDeps {
  readonly store: ReceiptStore;
  readonly journal: OperationJournal;
  readonly clock: Clock;
  readonly audit: ExportAuditStore;
  readonly write: <T>(what: string, save: () => T) => T;
}

const PREVIEW_MS = 5 * 60_000;

function exactArgs(args: unknown[], count: number): void {
  if (args.length !== count) throw new Error(`此操作需要 ${count} 个参数`);
}

/** 预览仅存活于本次启用期。只接受预览时绑定的记录、结论或包，不接受提交时换目标。 */
export class ReceiptReviewPanel {
  private readonly previews = new Map<string, { action: Action; wall: number; mono: number }>();

  constructor(private readonly deps: PanelDeps) {}

  clear(): void {
    this.previews.clear();
  }

  private remember(action: Action): string {
    const { clock } = this.deps;
    const token = randomUUID();
    this.previews.set(token, {
      action, wall: clock.wallNow().getTime() + PREVIEW_MS, mono: clock.monotonicMs() + PREVIEW_MS,
    });
    if (this.previews.size > 32) this.previews.delete(this.previews.keys().next().value!);
    return token;
  }

  private take(args: unknown[]): Action {
    exactArgs(args, 1);
    const token = requireNonEmptyString(args[0], '预览编号');
    const saved = this.previews.get(token);
    this.previews.delete(token);
    const { clock } = this.deps;
    if (!saved || clock.wallNow().getTime() >= saved.wall || clock.monotonicMs() >= saved.mono) {
      throw new Error('预览已失效，请重新核对');
    }
    return saved.action;
  }

  private check(row: Receipt): void {
    const { store, journal } = this.deps;
    const current = store.get(row.sessionId, row.operationId);
    if (current === undefined || !isDeepStrictEqual(current, row) || !pending(current)) {
      throw new Error('未决记录已变化，请重新核对');
    }
    if (journal.isActive(row)) throw new Error('工具仍在执行，暂时不能结单');
    const over = store.capacity().over;
    if (over) throw new Error(over);
  }

  invoke(method: string, args: unknown[]): unknown {
    const { store, journal, audit, write } = this.deps;
    if (method === 'pending') {
      exactArgs(args, 0);
      return store.all().filter(pending).map((row) => ({
        sessionId: row.sessionId, operationId: row.operationId, tool: row.tool,
        createdAt: row.createdAt, updatedAt: row.updatedAt, status: row.status,
        active: journal.isActive(row),
        // 不可复用的行版本：只够核对「还是这一条」，不暴露 dedupeKey。
        version: receiptVersion(row),
      }));
    }
    if (method === 'reviews') {
      exactArgs(args, 0);
      return store.recentReviews();
    }
    if (method === 'reviewLinks') {
      exactArgs(args, 0);
      // 只读反查：核对编号 → 账本里仍存在的回执；轮换掉的原回执为 null。
      const linked = new Map<string, Receipt>();
      for (const row of store.all()) {
        if (row.reviewId !== undefined) linked.set(row.reviewId, row);
      }
      return store.recentReviews().map((record) => {
        const receipt = linked.get(record.id);
        return { id: record.id, receipt: receipt === undefined ? null : viewOf(receipt) };
      });
    }
    if (method === 'previewReview') {
      exactArgs(args, 4);
      const [session, operation, decision, version] = args;
      if (decision !== 'executed' && decision !== 'not-executed') throw new Error('请选择核对结论');
      if (typeof version !== 'string' || version === '') {
        throw new Error('缺少待核对记录的行版本，请刷新待核对列表');
      }
      // 主键按原值精确查找，不能用 trim 后的另一个会话代替。
      const row = typeof session === 'string' && typeof operation === 'string' && store.get(session, operation);
      if (!row) throw new Error('找不到这条未决记录');
      // 旧页面缓存的行已不是账本里的这一条（可能已轮换并被同号新工具复用）：拒绝预览并要求刷新。
      if (receiptVersion(row) !== version) {
        throw new Error('这条待核对记录已变化，请刷新待核对列表后重新核对');
      }
      this.check(row);
      const impact = decision === 'executed'
        ? '记为人工核对已执行，释放未决名额。写入保留去重保护，重投不会重复写入。'
        : '只有能证明没有副作用且不会迟到生效时才可确认。记为确定失败，释放预留名额。原号仍为失败，换新号并重新通过授权与去重后才可重试。';
      return {
        token: this.remember({ kind: 'review', row, decision }), decision, impact,
        // 确认框只展示服务端本次绑定的目标，不采信浏览器缓存的旧行。
        target: {
          sessionId: row.sessionId, operationId: row.operationId, tool: row.tool,
          status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt,
        },
      };
    }
    if (method === 'confirmReview') {
      const action = this.take(args);
      if (action.kind !== 'review') throw new Error('核对预览已失效');
      return write('核对回执', () => {
        this.check(action.row);
        const result = store.review(action.row, action.decision);
        journal.reviewed(action.row);
        return result;
      });
    }
    if (method === 'previewExport') {
      exactArgs(args, 1);
      const pack = requireNonEmptyString(args[0], '包 id');
      const records = store.recentReviews().filter((record) => record.tool.pack.id === pack);
      if (!records.length) throw new Error('该包没有可导出的核对记录');
      return { token: this.remember({ kind: 'export', pack, records }), pack, count: records.length };
    }
    if (method === 'confirmExport') {
      const action = this.take(args);
      if (action.kind !== 'export') throw new Error('导出预览已失效');
      return write('导出核对记录', () => {
        store.assertCurrent();
        const { pack, records } = action;
        const current = store.recentReviews().filter((record) => record.tool.pack.id === pack);
        if (current.length !== records.length || current.some((row, i) => !isDeepStrictEqual(row, records[i]))) {
          throw new Error('核对记录已变化，请重新预览');
        }
        const count = records.length;
        const entry = audit.append({
          scope: { pack }, operator: 'panel', sections: [{ name: 'receipt-reviews', count }],
          records: count, confirmedPack: true,
        });
        return { pack, at: entry.at, records };
      });
    }
    if (method === 'cancelPreview') {
      this.take(args);
      return true;
    }
    throw new Error(`未知方法：${method}`);
  }
}
