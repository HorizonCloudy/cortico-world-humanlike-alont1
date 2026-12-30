/**
 * 回执账本：保留写入成功和未决事实，原号和换号重投都受保护。
 * 键含会话：不同会话复用同一 operationId 不互相占位。
 *
 * 一次操作至少两条记录（同一键的两次状态迁移）：
 * - running：执行前先落盘。进程崩溃、超时或写权被切走时它还在，后来者据此判「结果未知」，
 *   绝不把没落账的操作当成没发生过而重发副作用。
 * - succeeded / failed / unknown：执行后的最终状态。failed 是确定失败（没有副作用，可换新
 *   operationId 重试）；unknown 是结果未知（可能已有副作用，不可重试）。
 *
 * 工具状态迁移走 transition()，人工核对走 review()。两者都保留首次记录时间。
 * 文件读不了或有损坏记录时拒绝执行（无法确认是否重复），而不是当作空账本；
 * 读失败不缓存：文件修好后下一次调用会重新读。
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ToolRef } from './identity.ts';
import { readJsonFile, writeJsonData } from './io.ts';
import {
  CLEARED, ReceiptCapacityError, ReceiptEncoder, compactSuccess, receiptIndex, receiptLimits,
  REVIEW_LIMIT, receiptScale, reviewedReceipt, shortResult, type ReceiptCapacity, type ReceiptLimits, type ReceiptReview,
} from './receipt-file.ts';
import {
  integrityError,
  isIntegrityMarker,
  type RecordIntegrity,
} from './integrity.ts';
import { isRecord, messageOf, optionalString, stableJson } from './util.ts';

/** 去重键比对：升级前的回执存的是裸散列，仍认它，避免升级后重复执行副作用。 */
export const sameDedupe = (base: ReceiptBase, key: string): boolean =>
  key === base.dedupeKey || (base.legacyDedupeKey !== undefined && key === base.legacyDedupeKey);

/** 完整终态回执的保留上限。精简写入和未决另计。 */
const RECEIPT_LIMIT = 500;

export { RECEIPTS_PANEL, RECEIPTS_PANEL_METHODS, invokeReceipts } from './receipt-panel.ts';

/**
 * 回执状态：
 * - running：已开始、结果未定（执行中或进程中断）。
 * - succeeded：副作用完成，text 是当时的结果。
 * - failed：确定失败，没有产生副作用；可换新 operationId 重试。
 * - unknown：结果未知（超时、中止、回执写失败）；不可重试，先人工核对。
 */
export type ReceiptStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

const RECEIPT_STATUSES: readonly string[] = ['running', 'succeeded', 'failed', 'unknown'];

const isReceiptStatus = (value: unknown): value is ReceiptStatus =>
  typeof value === 'string' && RECEIPT_STATUSES.includes(value);

/**
 * 每种状态的策略：面板标签、是否可重试、重放说明的唯一来源。
 * 重试只对「确定失败、没有副作用」开放；running 与 unknown 一律先人工核对。
 * 面板（webui/client.js）不能 import 这里，标签照同一文案手抄，改动时两边一起改。
 */
export interface ReceiptStatusPolicy {
  /** 面板与回执文案里的状态名。 */
  readonly label: string;
  /** 是否能换一个新的 operationId 重试。 */
  readonly retryable: boolean;
  /** 重放时给模型的解释（成功状态不用）。 */
  readonly replay: string;
}

export const RECEIPT_STATUS_POLICY: Readonly<Record<ReceiptStatus, ReceiptStatusPolicy>> = {
  running: {
    label: '未完成',
    retryable: false,
    replay:
      '不会重发副作用：它可能仍在执行，也可能是进程中断留下的。请先人工核对，或在面板「回执」里按 operationId 查看。',
  },
  succeeded: {
    label: '成功',
    retryable: false,
    replay: '',
  },
  failed: {
    label: '确定失败',
    retryable: true,
    replay: '可换一个新的 operationId 重试。',
  },
  unknown: {
    label: '结果未知',
    retryable: false,
    replay:
      '不会重发副作用：请先人工核对，或在面板「回执」里按 operationId 查看。',
  },
};

/**
 * 去重键子密钥：与完整性签名同一主密钥做域分离。
 * 裸 sha256 可以对着候选正文离线穷举（聊天短句熵很低），确认某人说过某句话——
 * 与墓碑同一理由（见 tombstones.ts 文件头）。拿不到主密钥时退回裸散列并保留旧行为。
 */
export function deriveReceiptDedupeKey(master: Buffer | undefined): Buffer | undefined {
  return master === undefined
    ? undefined
    : createHmac('sha256', master).update('humanlike-remake/receipt-dedupe/v1').digest();
}

/** 回执里不随状态变化的身份字段：一次操作从开始到结束都用同一份。 */
export interface ReceiptBase {
  readonly sessionId: string;
  readonly operationId: string;
  /** 包 id + 版本 + 模块 + 工具 + 范围 + 参数的稳定摘要；同一 operationId 换了调用就冲突。 */
  readonly dedupeKey: string;
  /** 只用于判断当前范围能否取回原文。旧档没有这个字段，仍参与去重。 */
  readonly replayScope?: string;
  /** 换 keyed 摘要之前存下的裸散列：只用于比对，绝不落盘（否则原话验证器又回来了）。 */
  readonly legacyDedupeKey?: string;
  /** 以执行时的权限为准。v1/v2 没有可靠分类，成功与未决均按可能写入保护。 */
  readonly access?: 'read' | 'write';
  /** 包与工具身份；面板、去重与诊断共用同一组字段。 */
  readonly tool: ToolRef;
}

export interface Receipt extends ReceiptBase {
  /** 精简成功记录在内存里用固定提示兼容原有查询接口，文件里不留任何正文。 */
  readonly compact?: true;
  /** 人工结单后，用它与核对审计对应，不把会话和操作号再抄到审计。 */
  readonly reviewId?: string;
  readonly status: ReceiptStatus;
  /** 首次记录时间（执行前）。 */
  readonly createdAt: string;
  /** 最近一次状态迁移时间。 */
  readonly updatedAt: string;
  /** 给人看的一句话：成功时取结果首行，失败时是原因。 */
  readonly summary: string;
  /** 成功时的完整结果；失败/未知时可为空或沿用已记录的部分。 */
  readonly text: string;
  /** 失败或未知的原因。 */
  readonly error?: string;
}

/** 面板列表里的一条：从 Receipt 派生，不含去重键、完整正文与错误细节。 */
export type ReceiptView = Omit<Receipt, 'dedupeKey' | 'legacyDedupeKey' | 'replayScope' | 'text' | 'error'>;

/** 一次状态迁移：status 必填，正文缺省沿用上一条。 */
export interface ReceiptPatch {
  readonly status: ReceiptStatus;
  readonly summary: string;
  /** 缺省保留上一条正文（结果未知时沿用已记录的部分）。 */
  readonly text?: string;
  readonly error?: string;
}

// 缓存编码只复用不可变行。调用者仍可修改自己传进来的对象，不会改掉已签名的事实。
function snapshotOf<T extends Receipt | ReceiptReview>(row: T): T {
  const pack = Object.freeze({ ...row.tool.pack });
  const tool = Object.freeze({ ...row.tool, pack });
  const copy = { ...row, tool };
  Object.freeze(copy);
  return copy;
}

/** 回执的主键：会话 + operationId。会话之间不互相占位。 */
export const receiptKey = (sessionId: string, operationId: string): string =>
  JSON.stringify([sessionId, operationId]);

/** 状态是否已经结束（可被上限淘汰）。running/unknown 不算：它们是待人工核对的事实。 */
const isTerminal = (status: ReceiptStatus): boolean => status === 'succeeded' || status === 'failed';

/**
 * 重放一条已有回执的说明。成功不回这句（调用方直接返回正文）；
 * 其余状态按策略表解释，带上摘要里记录的原因。
 */
export function replayText(receipt: Receipt): string {
  const policy = RECEIPT_STATUS_POLICY[receipt.status];
  const why = receipt.summary === '' ? '没有记录结果' : receipt.summary;
  return `上一次调用${policy.label}（${why}）。${policy.replay}`;
}

/**
 * 待核对列表交给页面的行版本：只由记录身份字段派生，拿到它也无法还原出 dedupeKey。
 * 旧行被轮换、同一会话与操作号被新工具复用时，新行的身份字段不同，旧页版本必然失配。
 */
export function receiptVersion(row: Receipt): string {
  return createHash('sha256')
    .update('humanlike-remake/receipt-row/v1\0')
    .update(stableJson([
      row.sessionId, row.operationId, row.dedupeKey, row.replayScope ?? null,
      row.createdAt, row.updatedAt, row.status, row.access ?? null, row.compact === true,
      row.reviewId ?? null, row.tool,
    ]))
    .digest('hex');
}

interface LedgerState {
  readonly entries: Map<string, Receipt>;
  readonly reviews: readonly ReceiptReview[];
  readonly legacy: boolean;
  readonly sawSigned: boolean;
  /** 读取时的原件；文件缺失为 null。提交前再与磁盘核对。 */
  readonly raw: string | Buffer | null;
}

interface Prepared {
  readonly entries: Map<string, Receipt>;
  readonly reviews: readonly ReceiptReview[];
  readonly capacity: ReceiptCapacity;
  readonly serialize: () => Buffer;
}

interface Change<T> {
  readonly prepared?: Prepared;
  /** 本次变更产生的行能否按 v3 原样读回。只有普通状态迁移提供这一保证。 */
  readonly rowsRoundTrip?: boolean;
  readonly shrinkOnly?: boolean;
  readonly result: T;
}

/** 脱敏只能改正文相关字段：身份、状态、去重与审计引用一个都不许变。 */
function rowFacts(row: Receipt): Omit<Receipt, 'summary' | 'text' | 'error'> {
  const { summary: _summary, text: _text, error: _error, ...facts } = row;
  return facts;
}

/** 受限用量都不增长、记录身份与审计不变，才算「收缩式脱敏写回」。 */
function shrinkAllowed(
  state: LedgerState, prior: ReceiptCapacity,
  nextEntries: Map<string, Receipt>, nextReviews: readonly ReceiptReview[], next: ReceiptCapacity,
): boolean {
  if (next.writes.used > prior.writes.used || next.pending.used > prior.pending.used) return false;
  if (next.compactBytes.used > prior.compactBytes.used || next.fullBytes.used > prior.fullBytes.used) return false;
  if (next.full !== prior.full || next.compact !== prior.compact) return false;
  if (!isDeepStrictEqual(state.reviews, nextReviews)) return false;
  if (nextEntries.size !== state.entries.size) return false;
  const before = [...state.entries.values()];
  const after = [...nextEntries.values()];
  for (let index = 0; index < before.length; index += 1) {
    const one = before[index]!;
    const other = after[index]!;
    if (!isDeepStrictEqual(rowFacts(one), rowFacts(other))) return false;
  }
  return true;
}

// 同进程内按账本路径串行提交：多个 World 实例指向同一文件时依次「读最新 → 合并 → 写」。
const committingPaths = new Set<string>();

function withLedgerLock<T>(path: string, body: () => T): T {
  const key = resolve(path);
  if (committingPaths.has(key)) throw new Error('回执账本正在提交，请稍后重试');
  committingPaths.add(key);
  try {
    return body();
  } finally {
    committingPaths.delete(key);
  }
}

/** 读盘比对原件。提交前再查一次，期间若有改动则交给上层重读合并。 */
function rawStill(path: string, expected: LedgerState['raw']): boolean {
  try {
    if (Buffer.isBuffer(expected)) return readFileSync(path).equals(expected);
    return readFileSync(path, 'utf8') === expected;
  } catch (error) {
    return expected === null && (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export interface ReceiptStoreOptions {
  /** 时间来源：transition 盖 updatedAt、首次写 createdAt。缺省系统时间。 */
  readonly now?: () => Date;
  /** 终态回执的保留上限；缺省 RECEIPT_LIMIT。测试可调小。 */
  readonly limit?: number;
  readonly scale?: number;
  /** @internal 缩小容量以测试边界。宿主只开放整体倍数。 */
  readonly limits?: Partial<ReceiptLimits>;
  /** 记录完整性：给了就逐条签名并校验；生产由 World 传入。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线把 receipts.json 的新哈希记进去）。 */
  readonly onWrite?: () => void;
}

export class ReceiptStore {
  /** 落盘路径；面板诊断与备份用。 */
  readonly path: string;
  private readonly now: () => Date;
  private readonly limit: number;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;
  private entries = new Map<string, Receipt>();
  private readonly encoder: ReceiptEncoder;
  private reviews: readonly ReceiptReview[] = [];
  private usage?: ReceiptCapacity;
  private loaded = false;
  private canReuseSignedRows = false;
  private loadError: string | undefined;
  /** 已通过原版校验的 v1/v2，不据当前工具目录猜测权限。 */
  private legacy = false;
  /** 本次实例见过签名文件：之后签名被整体移除要拒绝。 */
  private sawSigned = false;

  constructor(receiptsPath: string, options: ReceiptStoreOptions = {}) {
    this.path = receiptsPath;
    this.now = options.now ?? (() => new Date());
    this.limit = options.limit ?? RECEIPT_LIMIT;
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
    const scale = receiptScale(options.scale);
    this.encoder = new ReceiptEncoder(options.integrity, scale, { ...receiptLimits(scale), ...options.limits });
  }

  capacity(): ReceiptCapacity {
    this.load();
    return this.usage ??= this.prepare(this.entries, this.reviews, true).capacity;
  }

  /** 只说明已校验的旧档为何没能迁移。已升级的账本也可能因降档超额。 */
  legacyMigrationBlock(): string | undefined {
    return this.legacy ? this.capacity().over : undefined;
  }

  /** 当前读取错误；没有就 undefined。读失败不缓存，文件修好后这里会变回 undefined。 */
  error(): string | undefined {
    this.load();
    return this.loadError;
  }

  get(sessionId: string, operationId: string): Receipt | undefined {
    this.load();
    return this.entries.get(receiptKey(sessionId, operationId));
  }

  /** 全部回执，按最近写入排序（旧 → 新）。 */
  all(): Receipt[] {
    this.load();
    return [...this.entries.values()];
  }

  /** 最近若干条，新的在前。 */
  recent(limit: number): Receipt[] {
    return this.all().slice(-limit).reverse();
  }

  /** 按 operationId 查；缺省跨会话，给 sessionId 就只查该会话。 */
  findByOperationId(operationId: string, sessionId?: string): Receipt[] {
    if (sessionId !== undefined) {
      const row = this.get(sessionId, operationId);
      return row ? [row] : [];
    }
    return this.all().filter((receipt) => receipt.operationId === operationId).reverse();
  }

  /**
   * 按去重键查（同一内容的另一次投递，operationId 可能不同）。
   * 新的在前：先看到的是最近一次。
   */
  findByDedupeKey(dedupeKey: string, legacyDedupeKey?: string): Receipt[] {
    return this.all()
      .filter(
        (receipt) =>
          receipt.dedupeKey === dedupeKey ||
          (legacyDedupeKey !== undefined && receipt.dedupeKey === legacyDedupeKey),
      )
      .reverse();
  }

  /**
   * 一次状态迁移：保留首次的 createdAt，盖上现在的 updatedAt。
   * 同一键此前属于另一次调用（去重键不同）时报错，不静默覆盖。
   * 写前总是重读磁盘最新账本，只把这一个键合并进去：旧实例不能拿缓存覆盖新一代记录。
   */
  transition(base: ReceiptBase, patch: ReceiptPatch): Receipt {
    const key = receiptKey(base.sessionId, base.operationId);
    return this.transact((state, priorCapacity) => {
      const existing = state.entries.get(key);
      if (existing !== undefined && !sameDedupe(base, existing.dedupeKey)) {
        throw new Error(`operationId ${base.operationId} 已用于另一次调用（去重键不同），拒绝覆盖回执`);
      }
      // 终态不可被覆盖：别的实例已经结单或人工核对过，保留那条事实（含核对编号）。
      if (existing !== undefined && isTerminal(existing.status)) {
        throw new Error('已有终态或去重键不同，拒绝覆盖回执');
      }
      if (priorCapacity.over !== undefined) throw new ReceiptCapacityError(priorCapacity.over);
      const at = this.now().toISOString();
      // legacyDedupeKey 只用于比对：落盘会把裸散列（原话验证器）写回文件。
      const { legacyDedupeKey: _legacyDedupeKey, ...identity } = base;
      const receipt: Receipt = {
        ...identity,
        status: patch.status,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
        summary: patch.summary,
        text: patch.text ?? existing?.text ?? '',
        ...(patch.error === undefined ? {} : { error: patch.error }),
      };
      const { prepared, stored } = this.planRow(state, priorCapacity, key, receipt, existing);
      // 若解析会归一化字段，或因容量限制改存了短结果，下一次仍完整读回。
      const rowsRoundTrip = isDeepStrictEqual(this.parseReceipt(receipt, 3), stored);
      return { prepared, result: stored, rowsRoundTrip };
    });
  }

  /**
   * 新增或更新一条；同一键只留一条。
   * 先读磁盘最新账本、合并、写盘成功后才交换内存：写盘失败时账本仍是上一条状态，不会留下「幽灵执行中」。
   */
  put(receipt: Receipt): void {
    const key = receiptKey(receipt.sessionId, receipt.operationId);
    this.transact((state, priorCapacity) => {
      const existing = state.entries.get(key);
      if (existing !== undefined && (isTerminal(existing.status) || existing.dedupeKey !== receipt.dedupeKey)) {
        throw new Error('已有终态或去重键不同，拒绝覆盖回执');
      }
      // 不允许借下一次写入触发裁剪来掩盖旧档超额。降档也保持原件可查。
      if (priorCapacity.over !== undefined) throw new ReceiptCapacityError(priorCapacity.over);
      const { prepared } = this.planRow(state, priorCapacity, key, receipt, existing);
      return { prepared, result: undefined };
    });
  }

  /**
   * 删除级联的脱敏：命中的回执只保留 id、状态、时间与工具身份，
   * 正文、摘要与错误原因换成占位符。返回脱敏条数。
   * 账本读不了时抛错（级联据此如实报告，不假装脱敏成功）。
   *
   * 存量已超额（降档或旧档超预算）时仍允许一次受控写回：不新增写入、不扩大任何受限用量、
   * 保留全部去重与审计字段。放不下就拒绝，并明确指出仍有几条未清除、可恢复容量后重试。
   */
  redact(match: (receipt: Receipt) => boolean, marker: string): number {
    let hit = 0;
    try {
      return this.transact((state) => {
        let changed = 0;
        const next = new Map(state.entries);
        for (const [key, receipt] of state.entries) {
          if (receipt.compact || !match(receipt)) continue;
          if (receipt.text === marker && receipt.summary === marker) continue;
          changed += 1;
          next.set(key, snapshotOf({
            ...receipt, summary: marker, text: marker,
            ...(receipt.error === undefined ? {} : { error: marker }),
          }));
        }
        hit = changed;
        if (changed === 0) return { result: 0 };
        return { prepared: this.prepare(next, state.reviews), shrinkOnly: true, result: changed };
      });
    } catch (error) {
      const detail = messageOf(error);
      const which = hit > 0 ? `命中 ${hit} 条回执正文尚未清除` : '命中的回执正文尚未清除';
      throw new Error(`${which}（${detail}）；恢复容量或排除写入故障后可重试`);
    }
  }

  /**
   * 只读预检：按磁盘最新账本统计会被脱敏的条数，并判断当前容量下能否立即写回。
   * 不写盘、不改缓存；仍删不掉时由删除预览指出哪份副本未清理。
   */
  previewRedact(match: (receipt: Receipt) => boolean, marker: string): { readonly matched: number; readonly blocked?: string } {
    const read = this.readLedgerState();
    if ('error' in read) return { matched: 0, blocked: read.error };
    const state = read.state;
    let changed = 0;
    const next = new Map(state.entries);
    for (const [key, receipt] of state.entries) {
      if (receipt.compact || !match(receipt)) continue;
      if (receipt.text === marker && receipt.summary === marker) continue;
      changed += 1;
      next.set(key, snapshotOf({
        ...receipt, summary: marker, text: marker,
        ...(receipt.error === undefined ? {} : { error: marker }),
      }));
    }
    if (changed === 0) return { matched: 0 };
    const prior = this.prepare(state.entries, state.reviews, true).capacity;
    const candidate = this.prepare(next, state.reviews).capacity;
    if (candidate.over !== undefined && !shrinkAllowed(state, prior, next, state.reviews, candidate)) {
      return { matched: changed, blocked: prior.over ?? candidate.over };
    }
    return { matched: changed };
  }

  recentReviews(): ReceiptReview[] {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    return [...this.reviews].reverse();
  }

  /**
   * 导出核对记录前重读磁盘：导出只含核对审计（reviews），无关回执行的增删不影响导出内容。
   * 核对审计变了则同步缓存并抛错；只有普通回执行变化时只同步缓存，不误拒导出预览。
   */
  assertCurrent(): void {
    const read = this.readLedgerState();
    if ('error' in read) throw new Error(read.error);
    const fresh = read.state;
    if (!isDeepStrictEqual(this.reviews, fresh.reviews)) {
      this.adopt(fresh, fresh.entries, fresh.reviews, fresh.legacy);
      throw new Error('核对记录已变化，请重新预览');
    }
    if (!isDeepStrictEqual(this.entries, fresh.entries)) {
      this.adopt(fresh, fresh.entries, fresh.reviews, fresh.legacy);
    }
  }

  /** 重读磁盘最新账本并同步缓存后取单条记录；读盘失败返回 undefined（调用方保持保守阻断）。 */
  latestReceipt(sessionId: string, operationId: string): Receipt | undefined {
    const read = this.readLedgerState();
    if ('error' in read) return undefined;
    const fresh = read.state;
    if (!isDeepStrictEqual(this.entries, fresh.entries) || !isDeepStrictEqual(this.reviews, fresh.reviews)) {
      this.adopt(fresh, fresh.entries, fresh.reviews, fresh.legacy);
    }
    return this.get(sessionId, operationId);
  }

  /**
   * 由管理面板在写权闸内调用。结果、核对编号和审计共用一次原子替换。
   * 在磁盘最新账本上核对「这条未决记录仍是预览时那一条」后再合并，保留其他实例的写入与审计。
   */
  review(row: Receipt, decision: ReceiptReview['decision']): ReceiptReview {
    const key = receiptKey(row.sessionId, row.operationId);
    return this.transact((state, priorCapacity) => {
      const cached = this.get(row.sessionId, row.operationId);
      if (
        cached === undefined ||
        !isDeepStrictEqual(cached, row) ||
        (row.status !== 'running' && row.status !== 'unknown')
      ) {
        throw new Error('未决记录已变化，请重新核对');
      }
      const current = state.entries.get(key);
      if (current === undefined || !isDeepStrictEqual(current, row)) {
        throw new Error('未决记录已变化，请重新核对');
      }
      const over = priorCapacity.over;
      if (over !== undefined) throw new ReceiptCapacityError(over);
      const review = snapshotOf<ReceiptReview>({
        id: randomUUID(), at: this.now().toISOString(), operator: 'panel',
        tool: row.tool, previous: row.status, decision,
      });
      const next = new Map(state.entries);
      next.delete(key);
      next.set(key, snapshotOf(reviewedReceipt(row, review)));
      this.trim(next);
      const reviews = [...state.reviews, review].slice(-REVIEW_LIMIT);
      const prepared = this.prepare(next, reviews);
      if (prepared.capacity.over !== undefined) throw new ReceiptCapacityError(prepared.capacity.over);
      return { prepared, result: review };
    });
  }

  /** 旧档先完整校验、导入，不在升级时套用新窗口。 */
  sealLegacy(): boolean {
    if (this.integrity === undefined) return false;
    // 没有文件时不提前缓存空账本，允许之后读到补入的旧档。
    if (!existsSync(this.path)) return false;
    this.load();
    if (this.loadError !== undefined) return false;
    try {
      return this.transact((state, priorCapacity) => {
        if (!state.legacy || priorCapacity.over !== undefined) return { result: false };
        return { prepared: this.prepare(state.entries, state.reviews), result: true };
      });
    } catch (error) {
      if (error instanceof ReceiptCapacityError) return false;
      throw error;
    }
  }

  /** 编码一份候选状态；current 决定超额文案指向「存量」还是「下一次写入」。 */
  private prepare(entries: Map<string, Receipt>, reviews: readonly ReceiptReview[], current = false): Prepared {
    const snapshot = this.encoder.prepare([...entries.values()], reviews, { current });
    return { entries, reviews, capacity: snapshot.capacity, serialize: snapshot.serialize };
  }

  /** 交换进程内缓存；调用前磁盘内容已经确认。 */
  private adopt(
    state: LedgerState,
    entries: Map<string, Receipt>,
    reviews: readonly ReceiptReview[],
    legacy: boolean,
  ): void {
    this.canReuseSignedRows = false;
    this.entries = entries;
    this.reviews = reviews;
    // 读写后都按当前已载入的账本重新判定容量：超额文案要区分「存量已超额」与「排除超额」。
    this.usage = undefined;
    this.legacy = legacy;
    this.sawSigned = state.sawSigned;
    this.loaded = true;
    this.loadError = undefined;
  }

  /** 重读整份文件。只有与本实例上次提交的签名快照逐字节一致，才复用冻结行和已有编码。 */
  private readForWrite(): { state: LedgerState; capacity?: ReceiptCapacity } | { error: string } {
    if (this.canReuseSignedRows) {
      // 用冻结行重建签名文件比对，不在内存中常驻第二份完整账本。
      const snapshot = this.prepare(this.entries, this.reviews, true);
      const raw = snapshot.serialize();
      if (rawStill(this.path, raw)) {
        return {
          state: { entries: this.entries, reviews: this.reviews, legacy: false, sawSigned: true, raw },
          capacity: snapshot.capacity,
        };
      }
      this.canReuseSignedRows = false;
    }
    return this.readLedgerState();
  }

  /**
   * 写事务：独占账本路径 → 读磁盘最新账本 → 交由 build 按本次操作合并 → 核对容量 →
   * 核对磁盘未被其他进程改写 → 原子替换。失败不改进程内缓存；缓存只在成功后换成最新账本。
   */
  private transact<T>(build: (state: LedgerState, prior: ReceiptCapacity) => Change<T>): T {
    return withLedgerLock(this.path, () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const read = this.readForWrite();
        if ('error' in read) {
          this.loadError = read.error;
          this.loaded = false;
          throw new Error(read.error);
        }
        const state = read.state;
        const priorCapacity = read.capacity ?? this.prepare(state.entries, state.reviews, true).capacity;
        let outcome: Change<T>;
        try {
          outcome = build(state, priorCapacity);
        } catch (error) {
          // 已读到最新磁盘状态才进入 build：拒绝旧预览/旧版本时同步刷新进程内缓存再抛，
          // 避免 loaded 标记把旧缓存留在内存里导致后续 pending 反复拿到旧行。
          this.adopt(state, state.entries, state.reviews, state.legacy);
          throw error;
        }
        if (outcome.prepared === undefined) {
          this.adopt(state, state.entries, state.reviews, state.legacy);
          return outcome.result;
        }
        const prepared = outcome.prepared;
        if (outcome.shrinkOnly === true) {
          if (prepared.capacity.over !== undefined &&
            !shrinkAllowed(state, priorCapacity, prepared.entries, prepared.reviews, prepared.capacity)) {
            throw new ReceiptCapacityError(priorCapacity.over ?? prepared.capacity.over);
          }
        } else if (priorCapacity.over !== undefined) {
          throw new ReceiptCapacityError(priorCapacity.over);
        } else if (prepared.capacity.over !== undefined) {
          throw new ReceiptCapacityError(prepared.capacity.over);
        }
        if (!rawStill(this.path, state.raw)) continue;
        writeJsonData(this.path, prepared.serialize());
        this.entries = prepared.entries;
        this.reviews = prepared.reviews;
        this.usage = undefined;
        this.legacy = false;
        this.sawSigned = this.integrity !== undefined;
        this.canReuseSignedRows = this.sawSigned && outcome.rowsRoundTrip === true;
        this.loaded = true;
        this.loadError = undefined;
        this.notifyWrite();
        return outcome.result;
      }
      throw new Error('回执账本正被其他写入方修改，请稍后重试');
    });
  }

  /**
   * 落盘已成功后的基线通知：它失败不能把已提交的事务报成失败（与 AuthorizationLedger 同口径）。
   * 基线没记上时守卫下次会看到指纹不符并转只读（fail-closed），不回滚已落盘的内容。
   */
  private notifyWrite(): void {
    try {
      this.onWrite?.();
    } catch {
      // 只影响基线记录，不影响这笔已经落盘并写入缓存的事务。
    }
  }

  /** 在最新账本上规划单行写入：候选超额时，已有未决的长结果退回短收尾；其余情况如实拒绝。 */
  private planRow(
    state: LedgerState,
    priorCapacity: ReceiptCapacity,
    key: string,
    receipt: Receipt,
    existing: Receipt | undefined,
  ): { readonly prepared: Prepared; readonly stored: Receipt } {
    const attempt = (row: Receipt): Prepared => {
      const next = new Map(state.entries);
      next.delete(key);
      next.set(key, snapshotOf(row));
      this.trim(next);
      return this.prepare(next, state.reviews);
    };
    let row = receipt;
    let prepared = attempt(row);
    if (prepared.capacity.over !== undefined) {
      // running 已经预留短收尾。只有超长结果才走这里，磁盘或写权失败仍按原路径上报。
      if (!existing || row.status === 'running') throw new ReceiptCapacityError(prepared.capacity.over);
      row = shortResult(row);
      prepared = attempt(row);
      if (prepared.capacity.over !== undefined) throw new ReceiptCapacityError(prepared.capacity.over);
    }
    return { prepared, stored: prepared.entries.get(key) ?? snapshotOf(row) };
  }

  /** 解析磁盘上的账本为一份独立状态；不改进程内缓存。 */
  private readLedgerState(): { readonly state: LedgerState } | { readonly error: string } {
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (read.missing) {
        // 没有账本就是空账本。
        return { state: { entries: new Map(), reviews: [], legacy: false, sawSigned: this.sawSigned, raw: null } };
      }
      return { error: `回执账本不可读：${read.reason}` };
    }
    if (!isRecord(read.value)) {
      return { error: '回执账本不是合法设置文件：顶层必须是对象' };
    }
    const version = read.value['version'];
    if (version !== 1 && version !== 2 && version !== 3) {
      return { error: `回执账本版本不受支持：${JSON.stringify(version)}（只认 1、2 或 3）` };
    }
    const list = read.value['receipts'];
    if (!Array.isArray(list)) {
      return { error: '回执账本不是合法设置文件：receipts 必须是数组' };
    }
    const reviews = version === 3 ? read.value['reviews'] : [];
    if (!Array.isArray(reviews)) {
      return { error: '回执账本缺少核对审计' };
    }
    let sawSigned = this.sawSigned;
    if (this.integrity !== undefined) {
      const checked = this.checkIntegrity(read.value, list, reviews);
      if (checked.problem !== undefined) return { error: checked.problem };
      sawSigned = sawSigned || checked.sawSigned;
    }
    const audit: ReceiptReview[] = [];
    for (const entry of reviews) {
      const review = this.parseReview(entry);
      if (!review) {
        return { error: '回执账本里有损坏的核对审计' };
      }
      audit.push(snapshotOf(review));
    }
    const next = new Map<string, Receipt>();
    for (const item of list) {
      const receipt = this.parseReceipt(item, version);
      if (receipt === undefined) {
        return { error: '回执账本里有损坏的记录，拒绝执行（无法确认是否重复）' };
      }
      const key = receiptKey(receipt.sessionId, receipt.operationId);
      if (next.has(key)) {
        return { error: '回执账本里的会话和操作号重复，拒绝覆盖记录' };
      }
      next.set(key, snapshotOf(receipt));
    }
    return { state: { entries: next, reviews: audit, legacy: version !== 3, sawSigned, raw: read.text } };
  }

  /** 只轮换完整终态。成功写入与分类不明的旧成功保留两把查找键。 */
  private trim(next: Map<string, Receipt>): void {
    let overflow = -this.limit;
    for (const item of next.values()) {
      if (!item.compact && isTerminal(item.status)) overflow++;
    }
    if (overflow <= 0) return;
    for (const [key, item] of next) {
      if (item.compact || !isTerminal(item.status)) continue;
      if (item.status === 'succeeded' && item.access !== 'read') {
        next.set(key, snapshotOf(compactSuccess(item)));
      } else {
        next.delete(key);
      }
      if (--overflow === 0) break;
    }
  }

  private load(): void {
    if (this.loaded) return;
    // 每次尝试都重新判定：上一次的错误不缓存，文件修好后能恢复。
    this.loadError = undefined;
    this.legacy = false;
    const read = this.readLedgerState();
    if ('error' in read) {
      this.loadError = read.error;
      return;
    }
    this.entries = read.state.entries;
    this.reviews = read.state.reviews;
    this.usage = undefined;
    this.legacy = read.state.legacy;
    this.sawSigned = read.state.sawSigned;
    this.loaded = true;
  }

  /**
   * 整份账本的完整性判定；与授权台账同一口径：
   * 签名不符或签名被剥离 → 拒绝执行（无法确认是否重复）；纯旧档 → 一次性导入。
   */
  private checkIntegrity(
    file: Record<string, unknown>, list: readonly unknown[], reviews: readonly unknown[],
  ): { readonly problem?: string; readonly sawSigned: boolean } {
    const integrity = this.integrity;
    if (integrity === undefined) return { sawSigned: this.sawSigned };
    const fail = (problem: string) => ({ problem, sawSigned: this.sawSigned });
    const rawMarker = file['integrity'];
    if (rawMarker !== undefined && !isIntegrityMarker(rawMarker)) {
      return fail(integrityError('回执账本的完整性标记形状不对', '请恢复完整备份'));
    }
    let signed = 0;
    let missing = 0;
    for (const item of [...list, ...reviews]) {
      if (!isRecord(item)) continue;
      const verdict = integrity.verify(item);
      if (verdict === 'invalid') {
        return fail(integrityError(
          '回执账本里有记录的签名不符（记录被改过）',
          '请恢复完整备份',
        ));
      }
      if (verdict === 'missing') missing += 1;
      else signed += 1;
    }
    if (missing > 0 && (signed > 0 || rawMarker !== undefined)) {
      return fail(integrityError(
        '回执账本里有记录缺少签名（与已签名记录混在一起）',
        '请恢复完整备份',
      ));
    }
    if (signed > 0 && rawMarker === undefined) {
      return fail(integrityError('回执有签名但文件缺少完整性标记', '请恢复完整备份'));
    }
    if (file['version'] === 3) {
      const macOf = (row: unknown) => isRecord(row) ? row['mac'] : undefined;
      const index = receiptIndex(list.map(macOf), reviews.map(macOf));
      if (!rawMarker || integrity.verify({ ...index, mac: file['indexMac'] }) !== 'ok') {
        return fail(integrityError('回执账本缺少签名或记录清单不符', '请恢复完整备份'));
      }
    }
    if (signed === 0 && rawMarker === undefined) {
      if (this.sawSigned) {
        return fail(integrityError('回执账本的签名被整体移除', '请恢复完整备份'));
      }
      // 纯旧档（可能带一批无签名回执）：一次性导入，下一次写入时签名。
      return { sawSigned: this.sawSigned };
    }
    return { sawSigned: true };
  }

  /**
   * 逐字段解析，不整条断言。version 1 的旧记录没有状态字段，按「成功」读入
   * （旧写入方只在成功后落盘）；version 2 必须带合法状态与嵌套的工具身份。
   */
  private parseReceipt(item: unknown, version: number): Receipt | undefined {
    if (!isRecord(item)) return undefined;
    const sessionId = item['sessionId'];
    const operationId = item['operationId'];
    const dedupeKey = item['dedupeKey'];
    const replayScope = version >= 2 ? item['replayScope'] : undefined;
    if (replayScope !== undefined && (typeof replayScope !== 'string' || replayScope.length !== 64)) {
      return undefined;
    }
    const access = version === 3 ? item['access'] : undefined;
    if (access !== undefined && access !== 'read' && access !== 'write') return undefined;
    const compact = version === 3 ? item['compact'] : undefined;
    if (compact !== undefined && (compact !== true || access === 'read' || item['status'] !== 'succeeded' ||
      'text' in item || 'summary' in item || 'error' in item)) return undefined;
    const text = compact ? CLEARED : item['text'];
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    if (typeof operationId !== 'string' || operationId === '') return undefined;
    if (typeof dedupeKey !== 'string') return undefined;
    if (typeof text !== 'string') return undefined;

    const rawStatus = item['status'];
    const status = rawStatus === undefined ? (version === 1 ? 'succeeded' : undefined) : rawStatus;
    if (!isReceiptStatus(status)) return undefined;

    const reviewId = version === 3 ? item['reviewId'] : undefined;
    if (reviewId !== undefined && (typeof reviewId !== 'string' || reviewId.length !== 36 || !isTerminal(status))) return undefined;

    const createdAt = optionalString(item['createdAt']);
    if (createdAt === undefined) return undefined;
    const updatedAt = item['updatedAt'] === undefined ? createdAt : optionalString(item['updatedAt']);
    if (updatedAt === undefined) return undefined;

    const tool = this.parseTool(item, version);
    if (tool === undefined) return undefined;

    const rawSummary = item['summary'];
    if (rawSummary !== undefined && typeof rawSummary !== 'string') return undefined;
    const summary = compact ? CLEARED : rawSummary ?? '';
    const error = item['error'];
    if (error !== undefined && typeof error !== 'string') return undefined;

    return {
      sessionId,
      operationId,
      dedupeKey,
      ...(access === undefined ? {} : { access }),
      ...(compact ? { compact } : {}),
      ...(reviewId === undefined ? {} : { reviewId }),
      ...(replayScope === undefined ? {} : { replayScope }),
      tool,
      status,
      createdAt,
      updatedAt,
      summary,
      text,
      ...(error === undefined ? {} : { error }),
    };
  }

  private parseReview(item: unknown): ReceiptReview | undefined {
    if (!isRecord(item)) return undefined;
    const { id, at, previous, decision, operator } = item;
    if (typeof id !== 'string' || id.length !== 36 || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return undefined;
    if (previous !== 'running' && previous !== 'unknown') return undefined;
    if ((decision !== 'executed' && decision !== 'not-executed') || operator !== 'panel') return undefined;
    const tool = this.parseTool(item, 3);
    if (!tool) return undefined;
    return { id, at, tool, previous, decision, operator };
  }

  /**
   * 工具身份：v2 是嵌套的 ToolRef；v1 只有零散的展示字段，缺项按空串读入，
   * 只为让旧回执还能在面板里查到，不参与新的去重判断（去重键才是判据）。
   */
  private parseTool(item: Record<string, unknown>, version: number): ToolRef | undefined {
    if (version === 1) {
      const packId = optionalString(item['packId']) ?? '';
      const packVersion = optionalString(item['packVersion']) ?? '';
      const toolId = optionalString(item['toolId']) ?? '';
      const moduleId = optionalString(item['moduleId']);
      return {
        pack: { id: packId, version: packVersion },
        toolId,
        ...(moduleId === undefined || moduleId === '' ? {} : { moduleId }),
      };
    }
    const tool = item['tool'];
    if (!isRecord(tool)) return undefined;
    const pack = tool['pack'];
    if (!isRecord(pack)) return undefined;
    const packId = pack['id'];
    const packVersion = pack['version'];
    const toolId = tool['toolId'];
    const moduleId = tool['moduleId'];
    // v1 允许缺失工具身份，迁移到 v3 后那些空串仍须能读回来。
    const legacy = version === 3 && item['access'] === undefined;
    if (typeof packId !== 'string' || (!legacy && packId === '')) return undefined;
    if (typeof packVersion !== 'string' || (!legacy && packVersion === '')) return undefined;
    if (typeof toolId !== 'string' || (!legacy && toolId === '')) return undefined;
    if (moduleId !== undefined && typeof moduleId !== 'string') return undefined;
    return {
      pack: { id: packId, version: packVersion },
      toolId,
      ...(moduleId === undefined || moduleId === '' ? {} : { moduleId }),
    };
  }
}
