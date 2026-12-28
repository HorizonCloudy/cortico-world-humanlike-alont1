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
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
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
import { isRecord, optionalString } from './util.ts';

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
    return this.usage ??= this.encoder.prepare([...this.entries.values()], this.reviews).capacity;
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
   */
  transition(base: ReceiptBase, patch: ReceiptPatch): Receipt {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    const key = receiptKey(base.sessionId, base.operationId);
    const prior = this.entries.get(key);
    if (prior !== undefined && !sameDedupe(base, prior.dedupeKey)) {
      throw new Error(`operationId ${base.operationId} 已用于另一次调用（去重键不同），拒绝覆盖回执`);
    }
    const at = this.now().toISOString();
    // legacyDedupeKey 只用于比对：落盘会把裸散列（原话验证器）写回文件。
    const { legacyDedupeKey: _legacyDedupeKey, ...identity } = base;
    const receipt: Receipt = {
      ...identity,
      status: patch.status,
      createdAt: prior?.createdAt ?? at,
      updatedAt: at,
      summary: patch.summary,
      text: patch.text ?? prior?.text ?? '',
      ...(patch.error === undefined ? {} : { error: patch.error }),
    };
    this.put(receipt);
    return this.entries.get(key) ?? receipt;
  }

  /**
   * 新增或更新一条；同一键只留一条。
   * 先写盘、成功后才改内存：写盘失败时账本仍是上一条状态，不会留下「幽灵执行中」。
   */
  put(receipt: Receipt): void {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    const key = receiptKey(receipt.sessionId, receipt.operationId);
    const existing = this.entries.get(key);
    if (existing !== undefined && (isTerminal(existing.status) || existing.dedupeKey !== receipt.dedupeKey)) {
      throw new Error('已有终态或去重键不同，拒绝覆盖回执');
    }
    // 不允许借下一次写入触发裁剪来掩盖旧档超额。降档也保持原件可查。
    const over = this.capacity().over;
    if (over) throw new ReceiptCapacityError(over);
    try {
      this.saveRow(receipt);
    } catch (error) {
      // running 已经预留短收尾。只有超长结果才走这里，磁盘或写权失败仍按原路径上报。
      if (!(error instanceof ReceiptCapacityError) || !existing || receipt.status === 'running') throw error;
      this.saveRow(shortResult(receipt));
    }
  }

  /**
   * 删除级联的脱敏：命中的回执只保留 id、状态、时间与工具身份，
   * 正文、摘要与错误原因换成占位符。返回脱敏条数。
   * 账本读不了时抛错（级联据此如实报告，不假装脱敏成功）。
   */
  redact(match: (receipt: Receipt) => boolean, marker: string): number {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    let changed = 0;
    const next = new Map(this.entries);
    for (const [key, receipt] of this.entries) {
      if (receipt.compact || !match(receipt)) continue;
      if (receipt.text === marker && receipt.summary === marker) continue;
      changed += 1;
      next.set(key, snapshotOf({
        ...receipt, summary: marker, text: marker,
        ...(receipt.error === undefined ? {} : { error: marker }),
      }));
    }
    if (changed === 0) return 0;
    this.persist(next);
    return changed;
  }

  recentReviews(): ReceiptReview[] {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    return [...this.reviews].reverse();
  }

  /** 人工结单前重新校验磁盘上的整份记录，防止旧预览覆盖后来补入或修复的账本。 */
  assertCurrent(): void {
    const disk = new ReceiptStore(this.path, { integrity: this.integrity });
    const problem = disk.error();
    if (problem) throw new Error(problem);
    if (!isDeepStrictEqual(this.entries, disk.entries) || !isDeepStrictEqual(this.reviews, disk.reviews)) {
      throw new Error('回执账本已变化，请重新载入后核对');
    }
  }

  /** 由管理面板在写权闸内调用。结果、核对编号和审计共用一次原子替换。 */
  review(row: Receipt, decision: ReceiptReview['decision']): ReceiptReview {
    if (row !== this.get(row.sessionId, row.operationId) || (row.status !== 'running' && row.status !== 'unknown')) {
      throw new Error('未决记录已变化，请重新核对');
    }
    const over = this.capacity().over;
    if (over) throw new ReceiptCapacityError(over);
    this.assertCurrent();
    const review = snapshotOf<ReceiptReview>({
      id: randomUUID(), at: this.now().toISOString(), operator: 'panel',
      tool: row.tool, previous: row.status, decision,
    });
    this.saveRow(reviewedReceipt(row, review), [...this.reviews, review].slice(-REVIEW_LIMIT));
    return review;
  }

  /** 新记录移到末尾，不为长留的旧记录重建所有主键。 */
  private saveRow(row: Receipt, reviews = this.reviews): void {
    const next = new Map(this.entries);
    const key = receiptKey(row.sessionId, row.operationId);
    next.delete(key);
    next.set(key, snapshotOf(row));
    this.trim(next);
    this.persist(next, reviews);
  }

  /** 签名覆盖精简记录。原件替换成功后才交换内存和基线。 */
  private persist(next: Map<string, Receipt>, reviews = this.reviews): void {
    const snapshot = this.encoder.prepare([...next.values()], reviews);
    if (snapshot.capacity.over) throw new ReceiptCapacityError(snapshot.capacity.over);
    writeJsonData(this.path, snapshot.serialize());
    this.entries = next;
    this.reviews = reviews;
    this.usage = snapshot.capacity;
    this.legacy = false;
    this.sawSigned = this.integrity !== undefined;
    this.onWrite?.();
  }

  /** 旧档先完整校验、导入，不在升级时套用新窗口。 */
  sealLegacy(): boolean {
    if (this.integrity === undefined) return false;
    // 没有文件时不提前缓存空账本，允许之后读到补入的旧档。
    if (!existsSync(this.path)) return false;
    this.load();
    if (this.loadError !== undefined || !this.legacy || this.capacity().over) return false;
    this.persist(this.entries);
    return true;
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
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (read.missing) {
        // 没有账本就是空账本。
        this.loaded = true;
        return;
      }
      this.loadError = `回执账本不可读：${read.reason}`;
      return;
    }
    if (!isRecord(read.value)) {
      this.loadError = '回执账本不是合法设置文件：顶层必须是对象';
      return;
    }
    const version = read.value['version'];
    if (version !== 1 && version !== 2 && version !== 3) {
      this.loadError = `回执账本版本不受支持：${JSON.stringify(version)}（只认 1、2 或 3）`;
      return;
    }
    const list = read.value['receipts'];
    if (!Array.isArray(list)) {
      this.loadError = '回执账本不是合法设置文件：receipts 必须是数组';
      return;
    }
    const reviews = version === 3 ? read.value['reviews'] : [];
    if (!Array.isArray(reviews)) {
      this.loadError = '回执账本缺少核对审计';
      return;
    }
    if (this.integrity !== undefined) {
      const problem = this.checkIntegrity(read.value, list, reviews);
      if (problem !== undefined) {
        this.loadError = problem;
        return;
      }
    }
    const audit: ReceiptReview[] = [];
    for (const entry of reviews) {
      const review = this.parseReview(entry);
      if (!review) {
        this.loadError = '回执账本里有损坏的核对审计';
        return;
      }
      audit.push(snapshotOf(review));
    }
    const next = new Map<string, Receipt>();
    for (const item of list) {
      const receipt = this.parseReceipt(item, version);
      if (receipt === undefined) {
        this.loadError = '回执账本里有损坏的记录，拒绝执行（无法确认是否重复）';
        return;
      }
      const key = receiptKey(receipt.sessionId, receipt.operationId);
      if (next.has(key)) {
        this.loadError = '回执账本里的会话和操作号重复，拒绝覆盖记录';
        return;
      }
      next.set(key, snapshotOf(receipt));
    }
    this.entries = next;
    this.reviews = audit;
    this.usage = undefined;
    this.legacy = version !== 3;
    this.loaded = true;
  }

  /**
   * 整份账本的完整性判定；与授权台账同一口径：
   * 签名不符或签名被剥离 → 拒绝执行（无法确认是否重复）；纯旧档 → 一次性导入。
   */
  private checkIntegrity(
    file: Record<string, unknown>, list: readonly unknown[], reviews: readonly unknown[],
  ): string | undefined {
    const integrity = this.integrity;
    if (integrity === undefined) return undefined;
    const rawMarker = file['integrity'];
    if (rawMarker !== undefined && !isIntegrityMarker(rawMarker)) {
      return integrityError('回执账本的完整性标记形状不对', '请恢复完整备份');
    }
    let signed = 0;
    let missing = 0;
    for (const item of [...list, ...reviews]) {
      if (!isRecord(item)) continue;
      const verdict = integrity.verify(item);
      if (verdict === 'invalid') {
        return integrityError(
          '回执账本里有记录的签名不符（记录被改过）',
          '请恢复完整备份',
        );
      }
      if (verdict === 'missing') missing += 1;
      else signed += 1;
    }
    if (missing > 0 && (signed > 0 || rawMarker !== undefined)) {
      return integrityError(
        '回执账本里有记录缺少签名（与已签名记录混在一起）',
        '请恢复完整备份',
      );
    }
    if (signed > 0 && rawMarker === undefined) {
      return integrityError('回执有签名但文件缺少完整性标记', '请恢复完整备份');
    }
    if (file['version'] === 3) {
      const macOf = (row: unknown) => isRecord(row) ? row['mac'] : undefined;
      const index = receiptIndex(list.map(macOf), reviews.map(macOf));
      if (!rawMarker || integrity.verify({ ...index, mac: file['indexMac'] }) !== 'ok') {
        return integrityError('回执账本缺少签名或记录清单不符', '请恢复完整备份');
      }
    }
    if (signed === 0 && rawMarker === undefined) {
      if (this.sawSigned) {
        return integrityError('回执账本的签名被整体移除', '请恢复完整备份');
      }
      // 纯旧档（可能带一批无签名回执）：一次性导入，下一次写入时签名。
      return undefined;
    }
    this.sawSigned = true;
    return undefined;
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
