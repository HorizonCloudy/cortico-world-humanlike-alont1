/**
 * 回执账本：同一会话里的同一 operationId 只执行一次，同一去重键也只执行一次。
 * 键含会话：不同会话复用同一 operationId 不互相占位。
 *
 * 一次操作至少两条记录（同一键的两次状态迁移）：
 * - running：执行前先落盘。进程崩溃、超时或写权被切走时它还在，后来者据此判「结果未知」，
 *   绝不把没落账的操作当成没发生过而重发副作用。
 * - succeeded / failed / unknown：执行后的最终状态。failed 是确定失败（没有副作用，可换新
 *   operationId 重试）；unknown 是结果未知（可能已有副作用，不可重试）。
 *
 * 状态迁移只走 transition()：它保留首次记录时间、盖新的更新时间，调用方不自己拼回执。
 * 文件读不了或有损坏记录时拒绝执行（无法确认是否重复），而不是当作空账本；
 * 读失败不缓存：文件修好后下一次调用会重新读。
 */
import { createHmac } from 'node:crypto';
import type { ToolRef } from './identity.ts';
import { readJsonFile, writeJsonFile } from './io.ts';
import {
  integrityError,
  isIntegrityMarker,
  type IntegrityMarker,
  type RecordIntegrity,
} from './integrity.ts';
import { isRecord, optionalString } from './util.ts';

/** 去重键比对：升级前的回执存的是裸散列，仍认它，避免升级后重复执行副作用。 */
export const sameDedupe = (base: ReceiptBase, key: string): boolean =>
  key === base.dedupeKey || (base.legacyDedupeKey !== undefined && key === base.legacyDedupeKey);

/** 终态回执的保留上限；running/unknown 永不淘汰。 */
export const RECEIPT_LIMIT = 500;

/** 回执面板 id：查询是只读，不经过写权闸。 */
export const RECEIPTS_PANEL = 'receipts';

/**
 * 回执状态：
 * - running：已开始、结果未定（执行中或进程中断）。
 * - succeeded：副作用完成，text 是当时的结果。
 * - failed：确定失败，没有产生副作用；可换新 operationId 重试。
 * - unknown：结果未知（超时、中止、回执写失败）；不可重试，先人工核对。
 */
export type ReceiptStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

const RECEIPT_STATUSES: readonly string[] = ['running', 'succeeded', 'failed', 'unknown'];

export const isReceiptStatus = (value: unknown): value is ReceiptStatus =>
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
  /** 包与工具身份；面板、去重与诊断共用同一组字段。 */
  readonly tool: ToolRef;
}

export interface Receipt extends ReceiptBase {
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

interface ReceiptFile {
  version: 2;
  receipts: Receipt[];
  /** 有它就表示文件已签名；每条回执的签名在各自的 mac 字段上。 */
  integrity?: IntegrityMarker;
}

/** 回执的主键：会话 + operationId。会话之间不互相占位。 */
export const receiptKey = (sessionId: string, operationId: string): string =>
  `${sessionId}\u0000${operationId}`;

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
  private loaded = false;
  private loadError: string | undefined;
  /** 旧的无签名账本：一次性导入，下一次写入时签名。 */
  private legacyUnsigned = false;
  /** 本次实例见过签名文件：之后签名被整体移除要拒绝。 */
  private sawSigned = false;

  constructor(receiptsPath: string, options: ReceiptStoreOptions = {}) {
    this.path = receiptsPath;
    this.now = options.now ?? (() => new Date());
    this.limit = options.limit ?? RECEIPT_LIMIT;
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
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
    return this.all()
      .filter(
        (receipt) =>
          receipt.operationId === operationId &&
          (sessionId === undefined || receipt.sessionId === sessionId),
      )
      .reverse();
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
    return receipt;
  }

  /**
   * 新增或更新一条；同一键只留一条。
   * 先写盘、成功后才改内存：写盘失败时账本仍是上一条状态，不会留下「幽灵执行中」。
   */
  put(receipt: Receipt): void {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    const key = receiptKey(receipt.sessionId, receipt.operationId);
    const next = new Map(this.entries);
    // 先删后插：Map 的插入顺序就是最近写入顺序，recent 直接取尾部。
    next.delete(key);
    next.set(key, receipt);
    this.persist([...next.values()]);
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
    const next = [...this.entries.values()].map((receipt) => {
      if (!match(receipt)) return receipt;
      if (receipt.text === marker && receipt.summary === marker) return receipt;
      changed += 1;
      return {
        ...receipt,
        summary: marker,
        text: marker,
        ...(receipt.error === undefined ? {} : { error: marker }),
      };
    });
    if (changed === 0) return 0;
    this.persist(next);
    return changed;
  }

  /** 落盘一次：裁剪上限、逐条签名、成功后替换内存。 */
  private persist(list: readonly Receipt[]): void {
    const kept = this.trim(list);
    const integrity = this.integrity;
    const body: ReceiptFile = {
      version: 2,
      receipts: kept.map((item) =>
        integrity === undefined
          ? item
          : (integrity.sign(item as unknown as Record<string, unknown>) as unknown as Receipt),
      ),
      ...(integrity === undefined ? {} : { integrity: { version: 1, algorithm: 'hmac-sha256' } }),
    };
    writeJsonFile(this.path, body);
    this.entries = new Map(
      kept.map((item) => [receiptKey(item.sessionId, item.operationId), item] as const),
    );
    this.legacyUnsigned = false;
    this.sawSigned = integrity !== undefined;
    this.onWrite?.();
  }

  /**
   * 旧的无签名账本：一次性导入并签名。
   * version 1 的记录先按解析结果升级成 version 2（状态、工具身份），再签名。
   * 只在完整性开启、读到纯旧档时执行；返回是否迁移了。
   */
  sealLegacy(): boolean {
    const integrity = this.integrity;
    if (integrity === undefined) return false;
    // 先看原文件：没有账本时不要因为「迁移」而把空账本读进缓存，
    // 否则之后出现的损坏文件会被当成已加载而忽略。
    const peek = readJsonFile(this.path);
    if (!peek.ok || !isRecord(peek.value) || !Array.isArray(peek.value['receipts'])) return false;
    this.load();
    if (this.loadError !== undefined || !this.legacyUnsigned) return false;
    const kept = this.trim([...this.entries.values()]);
    const body: ReceiptFile = {
      version: 2,
      receipts: kept.map(
        (item) =>
          integrity.sign(item as unknown as Record<string, unknown>) as unknown as Receipt,
      ),
      integrity: { version: 1, algorithm: 'hmac-sha256' },
    };
    writeJsonFile(this.path, body);
    this.loaded = true;
    this.legacyUnsigned = false;
    this.sawSigned = true;
    this.onWrite?.();
    return true;
  }

  /**
   * 上限只淘汰终态（成功/确定失败）里最旧的；running/unknown 永远保留：
   * 它们是「可能已产生副作用、还没核对」的记录，丢了就无法阻止重发。
   */
  private trim(list: readonly Receipt[]): Receipt[] {
    const terminal = list
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => isTerminal(item.status));
    const overflow = terminal.length - this.limit;
    if (overflow <= 0) return [...list];
    const drop = new Set(terminal.slice(0, overflow).map(({ index }) => index));
    return list.filter((_item, index) => !drop.has(index));
  }

  private load(): void {
    if (this.loaded) return;
    // 每次尝试都重新判定：上一次的错误不缓存，文件修好后能恢复。
    this.loadError = undefined;
    this.legacyUnsigned = false;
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
    if (version !== 1 && version !== 2) {
      this.loadError = `回执账本版本不受支持：${JSON.stringify(version)}（只认 1 或 2）`;
      return;
    }
    const list = read.value['receipts'];
    if (!Array.isArray(list)) {
      this.loadError = '回执账本不是合法设置文件：receipts 必须是数组';
      return;
    }
    if (this.integrity !== undefined) {
      const problem = this.checkIntegrity(read.value, list);
      if (problem !== undefined) {
        this.loadError = problem;
        return;
      }
    }
    const next = new Map<string, Receipt>();
    for (const item of list) {
      const receipt = this.parseReceipt(item, version);
      if (receipt === undefined) {
        this.loadError = '回执账本里有损坏的记录，拒绝执行（无法确认是否重复）';
        return;
      }
      next.set(receiptKey(receipt.sessionId, receipt.operationId), receipt);
    }
    this.entries = next;
    this.loaded = true;
  }

  /**
   * 整份账本的完整性判定；与授权台账同一口径：
   * 签名不符或签名被剥离 → 拒绝执行（无法确认是否重复）；纯旧档 → 一次性导入。
   */
  private checkIntegrity(file: Record<string, unknown>, list: readonly unknown[]): string | undefined {
    const integrity = this.integrity;
    if (integrity === undefined) return undefined;
    const rawMarker = file['integrity'];
    if (rawMarker !== undefined && !isIntegrityMarker(rawMarker)) {
      return integrityError('回执账本的完整性标记形状不对', '恢复备份；或删除 receipts.json 后重试');
    }
    let signed = 0;
    let missing = 0;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const verdict = integrity.verify(item);
      if (verdict === 'invalid') {
        return integrityError(
          '回执账本里有记录的签名不符（记录被改过）',
          '恢复备份；或删除 receipts.json（会失去去重历史）后重试',
        );
      }
      if (verdict === 'missing') missing += 1;
      else signed += 1;
    }
    if (missing > 0 && (signed > 0 || rawMarker !== undefined)) {
      return integrityError(
        '回执账本里有记录缺少签名（与已签名记录混在一起）',
        '恢复备份；或删除 receipts.json 后重试',
      );
    }
    if (signed > 0 && rawMarker === undefined) {
      return integrityError('回执有签名但文件缺少完整性标记', '恢复备份；或删除 receipts.json 后重试');
    }
    if (signed === 0 && rawMarker === undefined) {
      if (this.sawSigned) {
        return integrityError('回执账本的签名被整体移除', '恢复备份；或删除 receipts.json 后重试');
      }
      // 纯旧档（可能带一批无签名回执）：一次性导入，下一次写入时签名。
      this.legacyUnsigned = true;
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
    const replayScope = version === 2 ? item['replayScope'] : undefined;
    if (replayScope !== undefined && (typeof replayScope !== 'string' || replayScope.length !== 64)) {
      return undefined;
    }
    const text = item['text'];
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    if (typeof operationId !== 'string' || operationId === '') return undefined;
    if (typeof dedupeKey !== 'string') return undefined;
    if (typeof text !== 'string') return undefined;

    const rawStatus = item['status'];
    const status = rawStatus === undefined ? (version === 1 ? 'succeeded' : undefined) : rawStatus;
    if (!isReceiptStatus(status)) return undefined;

    const createdAt = optionalString(item['createdAt']);
    if (createdAt === undefined) return undefined;
    const updatedAt = item['updatedAt'] === undefined ? createdAt : optionalString(item['updatedAt']);
    if (updatedAt === undefined) return undefined;

    const tool = this.parseTool(item, version);
    if (tool === undefined) return undefined;

    const rawSummary = item['summary'];
    if (rawSummary !== undefined && typeof rawSummary !== 'string') return undefined;
    const summary = rawSummary ?? '';
    const error = item['error'];
    if (error !== undefined && typeof error !== 'string') return undefined;

    return {
      sessionId,
      operationId,
      dedupeKey,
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
    if (typeof packId !== 'string' || packId === '') return undefined;
    if (typeof packVersion !== 'string' || packVersion === '') return undefined;
    if (typeof toolId !== 'string' || toolId === '') return undefined;
    if (moduleId !== undefined && typeof moduleId !== 'string') return undefined;
    return {
      pack: { id: packId, version: packVersion },
      toolId,
      ...(moduleId === undefined || moduleId === '' ? {} : { moduleId }),
    };
  }
}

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
  return value.trim();
};

/**
 * 回执面板方法：
 * - state：文件路径、条数与读取错误（诊断用）。
 * - recent([limit])：最近若干条，新的在前，limit 1–100，缺省 20。
 * - get(operationId[, sessionId])：按操作 id 查（可限定会话），带完整结果正文。
 *
 * 只读：不经过写权闸。账本读不了时查询直接抛错，不返回空列表冒充「没有记录」。
 */
/** 回执面板的三个只读方法。分派就在下面，名单与它一一对应，测试钉住两个方向。 */
export const RECEIPTS_PANEL_METHODS = ['state', 'recent', 'get'] as const;

export function invokeReceipts(store: ReceiptStore, method: string, args: unknown[]): unknown {
  if (method === 'state') {
    if (args.length !== 0) throw new Error('state 不接受参数');
    return { path: store.path, count: store.all().length, error: store.error() ?? null };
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
    const operationId = requireNonEmptyString(args[0], 'operationId');
    const sessionId = args.length === 2 ? requireNonEmptyString(args[1], 'sessionId') : undefined;
    return store.findByOperationId(operationId, sessionId).map((receipt) => ({
      ...viewOf(receipt),
      text: receipt.text,
      ...(receipt.error === undefined ? {} : { error: receipt.error }),
    }));
  }

  throw new Error(`未知方法：${method}`);
}
