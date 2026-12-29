/**
 * 回执 v3 的容量与落盘格式。预留和落盘共用同一个编码器，按 UTF-8 计入转义、
 * 签名和分隔符。准备新快照不会修改旧快照，原子替换成功后才对查询可见。
 */
import { type RecordIntegrity } from './integrity.ts';
import type { Receipt } from './receipts.ts';
import type { ToolRef } from './identity.ts';

const MIB = 1024 * 1024;
export const REVIEW_LIMIT = 500;
export const CLEARED = '已执行过，原文已清理，本次未重复执行。';

export interface ReceiptLimits {
  readonly writes: number;
  readonly pending: number;
  readonly compactBytes: number;
  readonly fullBytes: number;
}

export interface ReceiptReview {
  readonly id: string;
  readonly at: string;
  readonly tool: ToolRef;
  readonly previous: 'running' | 'unknown';
  readonly decision: 'executed' | 'not-executed';
  readonly operator: 'panel';
}

export function receiptScale(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4 ? value : 1;
}

export function receiptLimits(scale: number): ReceiptLimits {
  return {
    writes: 10_000 * scale, pending: 256 * scale,
    compactBytes: 16 * MIB * scale, fullBytes: 48 * MIB * scale,
  };
}

export const pending = (row: Receipt): boolean => row.status === 'running' || row.status === 'unknown';

export function compactSuccess(item: Receipt): Receipt {
  const { error: _error, ...kept } = item;
  return { ...kept, status: 'succeeded', compact: true, text: CLEARED, summary: CLEARED };
}

/** 结果异常大时保留确定的执行状态。只改回执，首次调用仍拿实现返回的原文。 */
export function shortResult(row: Receipt): Receipt {
  if (row.status === 'succeeded' && row.access !== 'read') return compactSuccess(row);
  const { error: _error, ...identity } = row;
  const summary = row.status === 'unknown' ? '结果未知，详情过长，请人工核对。'
    : row.status === 'failed' ? '确定未执行，详情过长。' : '查询已完成，结果过长，未保留原文。';
  return { ...identity, summary, text: summary };
}

export function reviewedReceipt(row: Receipt, review: ReceiptReview): Receipt {
  const { error: _error, ...identity } = row;
  const executed = review.decision === 'executed';
  const summary = executed
    ? '人工核对已执行，未保留原文，本次未重复执行。'
    : '人工核对未执行且不会迟到生效。';
  return {
    ...identity, status: executed ? 'succeeded' : 'failed', reviewId: review.id,
    updatedAt: review.at, summary, text: summary,
  };
}

/** 文件不存兼容比对键，精简行也不存展示用的固定提示。 */
function stored(row: Receipt) {
  const { legacyDedupeKey: _legacy, ...record } = row;
  if (!record.compact) return record;
  const { summary: _summary, text: _text, error: _error, ...small } = record;
  return small;
}

const quota = (used: number, limit: number) => Object.freeze({ used, limit, remaining: Math.max(0, limit - used) });
export interface ReceiptCapacity {
  readonly scale: number;
  readonly full: number;
  readonly compact: number;
  readonly writes: ReturnType<typeof quota>;
  readonly pending: ReturnType<typeof quota>;
  readonly compactBytes: ReturnType<typeof quota>;
  readonly fullBytes: ReturnType<typeof quota>;
  readonly over: string | undefined;
}

export class ReceiptCapacityError extends Error {}

interface Encoded {
  readonly json: Buffer;
  readonly mac?: string;
  readonly compactBytes: number;
  readonly fullBytes: number;
}

const MARKER = { version: 1, algorithm: 'hmac-sha256' } as const;
const PLACEHOLDER = '0'.repeat(64);
const FUTURE_ID = '0'.repeat(36);
// ISO 时间戳的最大长度，覆盖扩展年份，旧档的 updatedAt 可能更短。
const FUTURE_TIME = '+010000-01-01T00:00:00.000Z';
const bytes = (json: string) => Buffer.byteLength(json, 'utf8') + 1;

/** 每行单独签名，另签两组有序签名，删去一行或挪到另一组也要拒绝。 */
export function receiptIndex(receipts: readonly unknown[], reviews: readonly unknown[]) {
  return { purpose: 'humanlike-remake/receipts/v3', receipts, reviews };
}

export interface PrepareOptions {
  /**
   * 判定的是当前已载入的账本而不是一次新写入：超额来自存量（降档或旧档超预算），
   * 文案要指向恢复容量，不能建议「先核对待处理的操作」——超额时结单也会被拒。
   */
  readonly current?: boolean;
}

/** 刚好满额时下一次写入的提示；存量已超额时恢复容量的提示。 */
function overReason(
  scale: number,
  current: boolean,
  unresolved: number,
  writes: number,
  compactBytes: number,
  fullBytes: number,
  limit: ReceiptLimits,
): string | undefined {
  const reason = current
    ? unresolved > limit.pending
      ? `已有未决记录超过未决名额（${unresolved} / ${limit.pending}）`
      : writes > limit.writes
        ? `已有记录超过写入名额（${writes} / ${limit.writes}）`
        : compactBytes > limit.compactBytes
          ? `已有精简记录超过精简记录空间（${compactBytes} / ${limit.compactBytes} 字节）`
          : fullBytes > limit.fullBytes
            ? `已有记录超过完整记录空间（${fullBytes} / ${limit.fullBytes} 字节）`
            : undefined
    : unresolved > limit.pending
      ? '未决名额不足，请先核对待处理的操作'
      : writes > limit.writes
        ? '写入名额不足'
        : compactBytes > limit.compactBytes
          ? '精简记录空间不足'
          : fullBytes > limit.fullBytes
            ? '完整记录空间不足，无法为操作收尾'
            : undefined;
  if (reason === undefined) return undefined;
  const hint = current
    ? scale === 4
      ? '。已达最高容量，仍可查询回执；超额期间暂停新执行与结单。'
      : '。请恢复原「回执容量倍数」或在宿主配置中调高后重启。'
    : scale === 4
      ? '。已达最高容量，仍可查询回执。'
      : '。可在宿主配置中调高「回执容量倍数」并重启。';
  return reason + hint;
}

export class ReceiptEncoder {
  private readonly cache = new WeakMap<Receipt, Encoded>();

  constructor(
    private readonly integrity: RecordIntegrity | undefined,
    private readonly scale: number,
    private readonly limits: ReceiptLimits,
  ) {}

  /** 尚未发生的状态只算大小，签名和核对编号按实际固定宽度预留。 */
  private size(row: object): number {
    return bytes(JSON.stringify(this.integrity ? { ...row, mac: PLACEHOLDER } : row));
  }

  private encode(row: Receipt): Encoded {
    const cached = this.cache.get(row);
    if (cached) return cached;
    const data = stored(row);
    const mac = this.integrity?.mac(data);
    // 每行连同一个分隔符编码一次。小量中文不会让整份账本变成双字节大字符串。
    const json = Buffer.from(JSON.stringify(mac === undefined ? data : { ...data, mac }) + ',');
    let fullBytes = row.compact ? 0 : json.length;
    let compactBytes = row.compact ? json.length : 0;
    if (pending(row)) {
      // 相同的执行只能有一个结局。即使别的调用先完成，也给它保留人工核对和审计的空间。
      const review: ReceiptReview = {
        id: FUTURE_ID, at: FUTURE_TIME, operator: 'panel', tool: row.tool,
        previous: 'unknown', decision: 'not-executed',
      };
      const executed = reviewedReceipt(row, { ...review, decision: 'executed' });
      const failed = reviewedReceipt(row, review);
      fullBytes = Math.max(fullBytes, this.size(review) + Math.max(this.size(stored(executed)), this.size(stored(failed))));
      if (row.access !== 'read') compactBytes = this.size(stored(compactSuccess(executed)));
    } else if (row.status === 'succeeded' && row.access !== 'read' && !row.compact) {
      compactBytes = this.size(stored(compactSuccess(row)));
    }
    const encoded = { json, mac, compactBytes, fullBytes };
    this.cache.set(row, encoded);
    return encoded;
  }

  prepare(rows: readonly Receipt[], reviews: readonly ReceiptReview[], options: PrepareOptions = {}) {
    const encoded = rows.map((item) => this.encode(item));
    const audit = reviews.map((entry) => this.integrity?.sign({ ...entry }) ?? entry);
    const index = this.integrity?.mac(receiptIndex(
      encoded.map((item) => item.mac), audit.map((item) => 'mac' in item ? item.mac : undefined),
    ));
    const header = index === undefined ? { version: 3 } : { version: 3, integrity: MARKER, indexMac: index };
    const prefix = JSON.stringify(header).slice(0, -1) + ',"reviews":' + JSON.stringify(audit) + ',"receipts":[';
    const suffix = ']}\n';
    let fullBytes = Buffer.byteLength(prefix + suffix);
    let compactBytes = 0;
    let writes = 0;
    let unresolved = 0;
    let compact = 0;
    for (const [i, row] of rows.entries()) {
      fullBytes += encoded[i].fullBytes;
      compactBytes += encoded[i].compactBytes;
      if (row.access !== 'read' && row.status !== 'failed') writes++;
      if (pending(row)) unresolved++;
      if (row.compact) compact++;
    }
    const limit = this.limits;
    const current = options.current === true;
    const capacity: ReceiptCapacity = {
      scale: this.scale, full: rows.length - compact - unresolved, compact,
      writes: quota(writes, limit.writes), pending: quota(unresolved, limit.pending),
      compactBytes: quota(compactBytes, limit.compactBytes), fullBytes: quota(fullBytes, limit.fullBytes),
      over: overReason(this.scale, current, unresolved, writes, compactBytes, fullBytes, limit),
    };
    return {
      capacity: Object.freeze(capacity),
      serialize: () => {
        const parts = encoded.map((item) => item.json);
        // 最后一行不带逗号。预算仍多留这一个字节，后续并发收尾无需向别的行借空间。
        const last = parts.length - 1;
        if (last >= 0) parts[last] = parts[last].subarray(0, -1);
        return Buffer.concat([Buffer.from(prefix), ...parts, Buffer.from(suffix)]);
      },
    };
  }
}
