/**
 * 待确认队列：A/B/C 级授权请求的唯一来源。
 * 只有面板 RPC 能确认、拒绝或授予；模型输出、聊天文本、工具参数都不碰这里。
 *
 * 文件放在壳自己的数据命名空间（<dataDir>/humanlike-remake/pending.json），不进包目录。
 * 每次操作都重读文件（面板或外部改动立即生效）；读失败 fail-closed：不确认、不新建。
 *
 * 请求是一次性的：确认后由授权服务创建授权，执行时焚毁；同一 id 不能再次处理。
 * 过期同时看墙上时钟与单调时钟：单调锚点只在同一启用期内可比。
 */
import { randomUUID } from 'node:crypto';
import type { Clock } from './clock.ts';
import { SYSTEM_CLOCK } from './clock.ts';
import { readJsonFile, writeJsonFile } from './io.ts';
import {
  integrityError,
  isIntegrityMarker,
  type IntegrityMarker,
  type RecordIntegrity,
} from './integrity.ts';
import {
  LEVEL_POLICY,
  isAuthLevel,
  type AuthLevel,
} from './authorization/levels.ts';
import {
  isAuthorizationScope,
  type AuthorizationScope,
} from './authorization/scope.ts';
import type { ToolRef } from './identity.ts';
import { isRecord, messageOf } from './util.ts';

export type PendingStatus = 'pending' | 'confirmed' | 'denied';

export interface PendingRequest {
  readonly id: string;
  readonly tool: ToolRef;
  readonly scope: AuthorizationScope;
  readonly level: AuthLevel;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** 创建时的单调读数与启用期；同一启用期内才用来判过期。 */
  readonly createdAtMonoMs?: number;
  readonly enablementId?: string;
  readonly status: PendingStatus;
  readonly decidedAt?: string;
  /** 确认后创建的那条授权；撤销时据此把请求一并作废。 */
  readonly grantKey?: string;
}

export interface PendingFile {
  version: 1;
  pending: PendingRequest[];
  /** 有它就表示文件已签名；每条请求的签名在各自的 mac 字段上。 */
  integrity?: IntegrityMarker;
}

/** 写队列前的守卫：返回原因即拒写（写权不在本世界时由壳传入）。 */
export type PendingWriteGuard = () => string | undefined;

const KEEP_LIMIT = 200;

export interface PendingOptions {
  /** @internal 测试缝：时间来源；缺省用系统时钟。 */
  readonly clock?: Clock;
  /** 当前启用期 id；B 请求与单调锚点只在同一启用期内有效。 */
  readonly enablementId?: () => string | undefined;
  /** 记录完整性：给了就逐条签名并校验；生产由 World 传入。 */
  readonly integrity?: RecordIntegrity;
  /** 落盘成功后的通知：启动基线据此更新。 */
  readonly onWrite?: () => void;
}

export interface PendingCreateInput {
  readonly tool: ToolRef;
  readonly scope: AuthorizationScope;
  readonly level: AuthLevel;
  readonly reason: string;
}

export class PendingStore {
  /** 落盘文件路径；备份/恢复与诊断用。 */
  readonly path: string;
  private readonly guard: PendingWriteGuard;
  private readonly clock: Clock;
  private readonly enablementId: () => string | undefined;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;
  private entries = new Map<string, PendingRequest>();
  private loadError: string | undefined;
  /** 旧的无签名文件：一次性导入，下一次写入时签名。 */
  private legacyUnsigned = false;
  /** 本次实例见过签名文件：之后签名被整体移除要拒绝。 */
  private sawSigned = false;

  constructor(pendingPath: string, guard: PendingWriteGuard, options: PendingOptions = {}) {
    this.path = pendingPath;
    this.guard = guard;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.enablementId = options.enablementId ?? (() => undefined);
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
    this.refresh();
  }

  /** 每次操作前重读：外部改动（面板、另一个进程）不被内存快照盖住。 */
  refresh(): void {
    this.loadError = undefined;
    this.legacyUnsigned = false;
    const read = readJsonFile(this.path);
    if (!read.ok) {
      this.entries = new Map();
      if (!read.missing) this.loadError = `待确认队列不可读：${read.reason}`;
      return;
    }
    const list = isRecord(read.value) ? read.value['pending'] : undefined;
    if (!Array.isArray(list)) {
      this.entries = new Map();
      this.loadError = '待确认队列不是合法设置文件：pending 必须是数组';
      return;
    }
    if (this.integrity !== undefined) {
      const problem = this.checkIntegrity(read.value, list);
      if (problem !== undefined) {
        this.entries = new Map();
        this.loadError = problem;
        return;
      }
    }
    const next = new Map<string, PendingRequest>();
    for (const item of list) {
      const request = this.parseRequest(item);
      if (request === undefined) {
        this.entries = new Map();
        this.loadError = '待确认队列里有损坏的记录，拒绝处理（fail-closed）';
        return;
      }
      next.set(request.id, request);
    }
    this.entries = next;
  }

  /**
   * 整份队列的完整性判定；与授权台账同一口径：
   * 签名不符或签名被剥离 → 拒绝整份文件；纯旧档 → 一次性导入。
   */
  private checkIntegrity(file: unknown, list: readonly unknown[]): string | undefined {
    const integrity = this.integrity;
    if (integrity === undefined) return undefined;
    const rawMarker = isRecord(file) ? file['integrity'] : undefined;
    if (rawMarker !== undefined && !isIntegrityMarker(rawMarker)) {
      return integrityError(
        '待确认队列的完整性标记形状不对',
        '恢复备份；或删除 pending.json 后重新发起请求',
      );
    }
    let signed = 0;
    let missing = 0;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const verdict = integrity.verify(item);
      if (verdict === 'invalid') {
        return integrityError(
          '待确认队列里有请求的签名不符（记录被改过）',
          '恢复备份；或删除 pending.json 后重新发起请求',
        );
      }
      if (verdict === 'missing') missing += 1;
      else signed += 1;
    }
    if (missing > 0 && (signed > 0 || rawMarker !== undefined)) {
      return integrityError(
        '待确认队列里有请求缺少签名（与已签名记录混在一起）',
        '恢复备份；或删除 pending.json 后重新发起请求',
      );
    }
    if (signed > 0 && rawMarker === undefined) {
      return integrityError('请求有签名但文件缺少完整性标记', '恢复备份；或重新发起请求');
    }
    if (signed === 0 && rawMarker === undefined) {
      if (this.sawSigned) {
        return integrityError('待确认队列的签名被整体移除', '恢复备份；或重新发起请求');
      }
      // 纯旧档（可能带一批无签名请求）：一次性导入，下一次写入时签名。
      this.legacyUnsigned = true;
      return undefined;
    }
    this.sawSigned = true;
    return undefined;
  }

  private parseRequest(item: unknown): PendingRequest | undefined {
    if (!isRecord(item)) return undefined;
    if (
      typeof item['id'] !== 'string' ||
      typeof item['reason'] !== 'string' ||
      typeof item['createdAt'] !== 'string' ||
      typeof item['expiresAt'] !== 'string' ||
      !isAuthLevel(item['level']) ||
      (item['status'] !== 'pending' && item['status'] !== 'confirmed' && item['status'] !== 'denied')
    ) {
      return undefined;
    }
    const tool = item['tool'];
    if (!isRecord(tool)) return undefined;
    const pack = tool['pack'];
    if (!isRecord(pack)) return undefined;
    if (
      typeof pack['id'] !== 'string' ||
      typeof pack['version'] !== 'string' ||
      typeof tool['toolId'] !== 'string' ||
      (tool['moduleId'] !== undefined && typeof tool['moduleId'] !== 'string')
    ) {
      return undefined;
    }
    const scope = item['scope'];
    if (!isAuthorizationScope(scope)) return undefined;
    // 结构规则由级别策略决定：A/C 是会话，B 是启用期。
    if (scope.kind !== LEVEL_POLICY[item['level']].scopeKind) return undefined;
    if (item['grantKey'] !== undefined && typeof item['grantKey'] !== 'string') return undefined;
    if (item['decidedAt'] !== undefined && typeof item['decidedAt'] !== 'string') return undefined;
    if (item['createdAtMonoMs'] !== undefined && typeof item['createdAtMonoMs'] !== 'number') {
      return undefined;
    }
    if (item['enablementId'] !== undefined && typeof item['enablementId'] !== 'string') {
      return undefined;
    }
    // 签名只在落盘格式里：内存记录不带 mac，面板、导出与日志都看不到它。
    const { mac: _mac, ...body } = item;
    return body as unknown as PendingRequest;
  }

  error(): string | undefined {
    this.refresh();
    return this.loadError;
  }

  all(): PendingRequest[] {
    this.refresh();
    return [...this.entries.values()];
  }

  get(id: string): PendingRequest | undefined {
    this.refresh();
    return this.entries.get(id);
  }

  find(predicate: (request: PendingRequest) => boolean): PendingRequest | undefined {
    this.refresh();
    for (const request of this.entries.values()) if (predicate(request)) return request;
    return undefined;
  }

  /**
   * 请求是否已过期：墙上到期时刻，或同一启用期内单调读数走完请求寿命。
   * 跨启用期时单调读数不可比，只看墙上时钟。
   */
  isExpired(request: PendingRequest, now: Date = this.clock.wallNow()): boolean {
    const expires = Date.parse(request.expiresAt);
    if (!Number.isFinite(expires) || expires <= now.getTime()) return true;
    if (
      request.enablementId !== undefined &&
      request.enablementId === this.enablementId() &&
      typeof request.createdAtMonoMs === 'number'
    ) {
      const elapsed = this.clock.monotonicMs() - request.createdAtMonoMs;
      if (elapsed >= LEVEL_POLICY[request.level].pendingTtlMs) return true;
    }
    return false;
  }

  /** 新建一条请求；读失败或写权不在本世界时抛错（调用方据此拒绝执行）。 */
  create(input: PendingCreateInput, now: Date = this.clock.wallNow()): PendingRequest {
    this.refresh();
    this.assertUsable();
    const enablementId = this.enablementId();
    const request: PendingRequest = {
      id: randomUUID(),
      ...input,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + LEVEL_POLICY[input.level].pendingTtlMs).toISOString(),
      createdAtMonoMs: this.clock.monotonicMs(),
      ...(enablementId === undefined ? {} : { enablementId }),
      status: 'pending',
    };
    const next = new Map(this.entries);
    next.set(request.id, request);
    this.commit(next, now);
    return request;
  }

  /**
   * 面板要处理的唯一状态检查：存在且仍是 pending。
   * markConfirmed、deny 与授权服务的 confirm 都走这一条，不各写一套文案。
   */
  requirePending(id: string): PendingRequest {
    this.refresh();
    this.assertUsable();
    return this.assertDecidable(id);
  }

  private assertDecidable(id: string): PendingRequest {
    const request = this.entries.get(id);
    if (request === undefined) throw new Error(`没有这条待确认请求：${id}`);
    if (request.status !== 'pending') {
      throw new Error(`请求 ${id} 不是待确认状态（当前：${statusText(request.status)}），不能重复处理`);
    }
    return request;
  }

  /** 面板确认：只有 pending → confirmed；同一 id 不能确认第二次。 */
  markConfirmed(id: string, grantKey: string, now: Date = this.clock.wallNow()): PendingRequest {
    this.refresh();
    this.assertUsable();
    const request = this.assertDecidable(id);
    const updated: PendingRequest = {
      ...request,
      status: 'confirmed',
      decidedAt: now.toISOString(),
      grantKey,
    };
    const next = new Map(this.entries);
    next.set(id, updated);
    this.commit(next, now);
    return updated;
  }

  /** 面板拒绝：只有 pending → denied。 */
  deny(id: string, now: Date = this.clock.wallNow()): PendingRequest {
    this.refresh();
    this.assertUsable();
    const request = this.assertDecidable(id);
    const updated: PendingRequest = { ...request, status: 'denied', decidedAt: now.toISOString() };
    const next = new Map(this.entries);
    next.set(id, updated);
    this.commit(next, now);
    return updated;
  }

  /**
   * 定时清理：写权被拒或落盘失败时不抛错，但把原因放进返回值，
   * 需要「作废必须成功」的调用方（包替换）据此中止，而不是静默继续。
   * 返回实际删掉的条数；error 存在时 removed 为 0（文件与内存都没变）。
   */
  tryVoidWhere(
    predicate: (request: PendingRequest) => boolean,
    now: Date = this.clock.wallNow(),
  ): { readonly removed: number; readonly error?: string } {
    this.refresh();
    const next = new Map(this.entries);
    let removed = 0;
    for (const [id, request] of this.entries) {
      if (!predicate(request)) continue;
      next.delete(id);
      removed += 1;
    }
    if (removed === 0) return { removed: 0 };
    try {
      this.commit(next, now);
      return { removed };
    } catch (error) {
      return { removed: 0, error: messageOf(error) };
    }
  }

  private assertUsable(): void {
    if (this.loadError !== undefined) throw new Error(this.loadError);
  }

  /**
   * 先落盘、后更新内存：写权守卫拒绝或写盘失败时，内存与文件都不变。
   * 落盘前清掉已过期的记录，并按上限保留最近的。
   */
  /**
   * 落盘已成功后的基线通知：它失败不能把已提交的事务报成失败。
   * 基线没记上时守卫下次会看到指纹不符并转只读（fail-closed），不回滚已落盘的内容。
   */
  private notifyWrite(): void {
    try {
      this.onWrite?.();
    } catch {
      // 只影响「下次要重建基线」的判断，不影响这笔已经落盘的写入。
    }
  }

  private commit(next: Map<string, PendingRequest>, now: Date): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`写待确认队列被拒：${blocked}`);
    for (const [id, request] of [...next]) {
      if (this.isExpired(request, now)) next.delete(id);
    }
    const kept = [...next.values()].slice(-KEEP_LIMIT);
    const pruned = new Map(kept.map((request) => [request.id, request] as const));
    const integrity = this.integrity;
    const body: PendingFile = {
      version: 1,
      pending: kept.map((request) =>
        integrity === undefined
          ? request
          : (integrity.sign(request as unknown as Record<string, unknown>) as unknown as PendingRequest),
      ),
      ...(integrity === undefined ? {} : { integrity: { version: 1, algorithm: 'hmac-sha256' } }),
    };
    writeJsonFile(this.path, body);
    this.entries = pruned;
    this.legacyUnsigned = false;
    this.sawSigned = integrity !== undefined;
    this.notifyWrite();
  }

  /**
   * 旧的无签名队列：一次性导入并签名（记录原样保留，不丢请求）。
   * 只在完整性开启、读到纯旧档时执行；返回是否迁移了。
   */
  sealLegacy(): boolean {
    const integrity = this.integrity;
    if (integrity === undefined) return false;
    this.refresh();
    if (this.loadError !== undefined || !this.legacyUnsigned) return false;
    const blocked = this.guard();
    if (blocked !== undefined) return false;
    const raw = readJsonFile(this.path);
    if (!raw.ok || !isRecord(raw.value) || !Array.isArray(raw.value['pending'])) return false;
    const sealed = raw.value['pending'].map((item) =>
      isRecord(item) ? integrity.sign(item) : item,
    );
    const body: PendingFile = {
      version: 1,
      pending: sealed as PendingRequest[],
      integrity: { version: 1, algorithm: 'hmac-sha256' },
    };
    writeJsonFile(this.path, body);
    this.notifyWrite();
    this.refresh();
    return true;
  }
}

function statusText(status: PendingStatus): string {
  if (status === 'confirmed') return '已确认';
  if (status === 'denied') return '已拒绝';
  return '待确认';
}
