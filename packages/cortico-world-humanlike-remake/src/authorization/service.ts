/**
 * 授权服务：三级判定、待确认队列与面板 RPC 的全部语义。
 *
 * 级别由宿主核定，不由包自报：
 * - 权限 → 级别的映射在 levels.ts 的一张表里，未知权限一律最严（C）。
 * - 工具级别只取预审实现声明的权限；包在绑定里多写的权限不加分也不减分。
 *   没有权限声明的实现同样按 C 处理（不知道它能做什么，就按最严来）。
 *
 * 三级语义全部从 LEVEL_POLICY 查表：
 * - A 会话级：范围 = 会话；同范围免重问；≤24h。
 * - B 启用级：范围 = 本次启用期；确认一次；≤8h；stop 后重问。
 * - C 逐次：每次调用一条新确认；确认是一次性令牌，用掉即焚。
 *
 * 确认只认面板 RPC：本服务不读模型输出，也没有「用户已同意」这类文本入口。
 * C 级令牌不在判定时焚毁：判定只返回令牌，调用方在最后一次写权检查通过后、
 * 执行实现前才 consume。
 */
import type { Clock } from '../clock.ts';
import type { Enablement } from '../enablement.ts';
import {
  samePack,
  type PackIdentity,
  type ToolRef,
} from '../identity.ts';
import {
  LEVEL_POLICY,
  type AuthLevel,
} from './levels.ts';
import {
  enablementScope,
  sameScope,
  scopeId,
  scopeLabel,
  sessionScope,
  type AuthorizationScope,
} from './scope.ts';
import {
  authorizationKey,
  type AuthorizationGrant,
  type AuthorizationLedger,
  type ShellSettingsFile,
} from '../ledger.ts';
import type { PendingFile, PendingRequest, PendingStore } from '../pending.ts';
import {
  AUTHORIZATION_PANEL,
  type AGrantInput,
  type AuthorizationExport,
  type PanelEnvironment,
  type PanelTool,
} from './panel.ts';
import { isRecord, messageOf } from '../util.ts';
import { oneStringArg } from '../args.ts';
import { moduleIdOf } from '../presets.ts';
import type { GrantMigrationPreview } from './migration.ts';
import { grantMigrationLines } from './migration.ts';

/* ── 目标与决定 ─────────────────────────────────────────────────── */

export interface AuthorizationTarget {
  readonly tool: ToolRef;
  readonly sessionId: string;
  readonly level: AuthLevel;
  /** 给人看的理由：哪个模块的哪个工具、要做什么。 */
  readonly reason: string;
}

/**
 * 一次判定：
 * - authorized：已授权；C 级附带一次性令牌，由调用方在最终写权检查后 consume。
 * - pending / denied：待确认队列里的请求。
 * - rejected：无法授权（台账坏、没有启用期、参数不合法等）。
 */
type AuthorizationDecision =
  | { readonly state: 'authorized'; readonly level: AuthLevel; readonly token?: AuthorizationGrant }
  | { readonly state: 'pending'; readonly request: PendingRequest }
  | { readonly state: 'denied'; readonly request: PendingRequest }
  | { readonly state: 'rejected'; readonly reason: string };

interface AuthorizationServiceOptions {
  readonly ledger: AuthorizationLedger;
  readonly pending: PendingStore;
  readonly clock: Clock;
  readonly enablement: () => Enablement | undefined;
  /** 最近一次包升级/替换的授权迁移报告；面板只读显示，缺省不显示。 */
  readonly migration?: () => GrantMigrationPreview | undefined;
}

/* ── 面板方法表 ─────────────────────────────────────────────────── */

/** 面板操作的包集合：单个包（旧调用）或整个挂载集合（组合）。 */
type PackSet = PackIdentity | readonly PackIdentity[] | undefined;

const isPackArray = (value: PackIdentity | readonly PackIdentity[]): value is readonly PackIdentity[] =>
  Array.isArray(value);

/** 归一化成数组：undefined 为空集合（没有挂载包）。 */
function packListOf(packs: PackSet): readonly PackIdentity[] {
  if (packs === undefined) return [];
  return isPackArray(packs) ? packs : [packs];
}

interface PanelMethod {
  /** 是否写：true 时先过写权闸。 */
  readonly write: boolean;
  run(service: AuthorizationService, env: PanelEnvironment, args: unknown[]): unknown;
}

const grantInput = (args: unknown[]): AGrantInput => {
  if (args.length !== 1 || !isRecord(args[0])) throw new Error('grant 只接受一个对象参数');
  const input = args[0];
  const toolId = input['toolId'];
  const sessionId = input['sessionId'];
  if (typeof toolId !== 'string' || toolId.trim() === '') throw new Error('grant.toolId 必须是非空字符串');
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new Error('grant.sessionId 必须是非空字符串（A 级按会话授权，不默认全放行）');
  }
  const ttlMs = input['ttlMs'];
  if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0)) {
    throw new Error('grant.ttlMs 必须是正数（毫秒）');
  }
  const packId = input['packId'];
  if (packId !== undefined && (typeof packId !== 'string' || packId.trim() === '')) {
    throw new Error('grant.packId 必须是非空字符串');
  }
  return {
    toolId: toolId.trim(),
    sessionId: sessionId.trim(),
    ...(packId === undefined ? {} : { packId: (packId as string).trim() }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
  };
};

const PANEL_METHODS: Readonly<Record<string, PanelMethod>> = {
  state: { write: false, run: (service, env) => service.panelState(env.packs?.() ?? env.pack()) },
  pending: { write: false, run: (service, env) => service.activePending(env.packs?.() ?? env.pack()) },
  grants: { write: false, run: (service) => service.ledger.list() },
  tools: { write: false, run: (_service, env) => env.tools() },
  confirm: {
    write: true,
    run: (service, env, args) =>
      service.confirm(
        oneStringArg(args, 'confirm', 'id 或授权键'),
        env.packs?.() ?? env.pack(),
        undefined,
        env.moduleBlocked,
      ),
  },
  deny: {
    write: true,
    run: (service, _env, args) => service.deny(oneStringArg(args, 'deny', 'id 或授权键')),
  },
  revoke: {
    write: true,
    run: (service, _env, args) => service.revoke(oneStringArg(args, 'revoke', 'id 或授权键')),
  },
  grant: { write: true, run: (service, env, args) => service.grantSessionLevel(grantInput(args), env) },
  export: { write: false, run: (service) => service.exportState() },
  // 包面板的模块开关：值存在壳设置文件的 modules 段（ADR 0003），逐项可停用。
  // 存储键含包 id：切包不沿用上一包的停用状态。
  modules: {
    write: false,
    run: (service, env) =>
      service.moduleStates(env.pack(), env.moduleKeys(), env.moduleEnabled),
  },
  setModule: {
    write: true,
    run: (service, env, args) =>
      env.moduleChange !== undefined
        ? env.moduleChange(args)
        : service.setModule(args, env.pack(), env.moduleKeys(), env.moduleOwner),
  },
};

/** 授权服务自己处理的方法名；装订台的转发允许表与测试都从这里取，不另抄一份。 */
export const AUTHORIZATION_PANEL_METHODS: readonly string[] = Object.keys(PANEL_METHODS);

/* ── 服务 ───────────────────────────────────────────────────────── */

export class AuthorizationService {
  readonly ledger: AuthorizationLedger;
  private readonly pending: PendingStore;
  private readonly clock: Clock;
  private readonly enablement: () => Enablement | undefined;
  private readonly migration: (() => GrantMigrationPreview | undefined) | undefined;

  constructor(options: AuthorizationServiceOptions) {
    this.ledger = options.ledger;
    this.pending = options.pending;
    this.clock = options.clock;
    this.enablement = options.enablement;
    this.migration = options.migration;
  }

  /* ── 范围 ─────────────────────────────────────────────────────── */

  /** 级别策略决定范围种类；B 在没有启用期时没有范围（fail-closed）。 */
  private scopeFor(level: AuthLevel, sessionId: string): AuthorizationScope | undefined {
    const policy = LEVEL_POLICY[level];
    const enablement = this.enablement();
    // 不跨重启的级别（C）没有启用期就没有范围：世界没启动/已停止时不建待确认请求。
    if (!policy.survivesRestart && enablement === undefined) return undefined;
    if (policy.scopeKind === 'session') return sessionScope(sessionId);
    return enablement === undefined ? undefined : enablementScope(enablement.id);
  }

  private enablementScopeOf(): AuthorizationScope | undefined {
    const enablement = this.enablement();
    return enablement === undefined ? undefined : enablementScope(enablement.id);
  }

  /* ── 判定 ─────────────────────────────────────────────────────── */

  /** 免重问的常驻授权（A、B）。C 是单次令牌，永远不算常驻。 */
  hasStandingGrant(
    tool: ToolRef,
    level: AuthLevel,
    sessionId: string,
    now: Date = this.clock.wallNow(),
  ): boolean {
    if (!LEVEL_POLICY[level].standing) return false;
    const scope = this.scopeFor(level, sessionId);
    if (scope === undefined) return false;
    return this.ledger.isAuthorized({ tool, scope, level }, now);
  }

  /**
   * 当前是否有可用的授权记录（含 C 的一次性令牌，但不焚毁）。
   * 只用于挂载与目录显示；真正执行走 decide。
   */
  hasUsableGrant(
    tool: ToolRef,
    level: AuthLevel,
    sessionId: string,
    now: Date = this.clock.wallNow(),
  ): boolean {
    if (this.hasStandingGrant(tool, level, sessionId, now)) return true;
    const scope = this.scopeFor(level, sessionId);
    if (scope === undefined) return false;
    return this.ledger.isAuthorized({ tool, scope, level }, now);
  }

  /**
   * 任一范围里的有效常驻授权（A 任意会话 / B 当前启用期）。
   * 静态前缀与附注没有会话上下文，只能用它做保守判断；C 级是单次令牌，不算常驻。
   */
  hasAnyStandingGrant(tool: ToolRef, level: AuthLevel, now: Date = this.clock.wallNow()): boolean {
    if (!LEVEL_POLICY[level].standing) return false;
    const currentEnablement = this.enablementScopeOf();
    return this.ledger.hasLiveGrant((grant) => {
      if (grant.level !== level || grant.tool.toolId !== tool.toolId) return false;
      if (
        grant.tool.pack.id !== tool.pack.id ||
        grant.tool.pack.version !== tool.pack.version
      ) {
        return false;
      }
      return LEVEL_POLICY[level].scopeKind === 'session'
        ? grant.scope.kind === 'session'
        : currentEnablement !== undefined && sameScope(grant.scope, currentEnablement);
    }, now);
  }

  /**
   * 三级判定：
   * - A/B 有有效授权就放行；否则复用/新建一条待确认请求。
   * - C 有一次性令牌就返回它（不焚毁）；否则复用/新建一条待确认请求。
   */
  decide(target: AuthorizationTarget, now: Date = this.clock.wallNow()): AuthorizationDecision {
    this.ledger.refresh(now);
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) return { state: 'rejected', reason: ledgerError };
    const pendingError = this.pending.error();
    if (pendingError !== undefined) return { state: 'rejected', reason: pendingError };

    const scope = this.scopeFor(target.level, target.sessionId);
    if (scope === undefined) {
      return {
        state: 'rejected',
        reason: `当前没有启用期，${target.level} 级授权无法判定；请重启本世界后再试。`,
      };
    }
    const parts = { tool: target.tool, scope, level: target.level };

    if (LEVEL_POLICY[target.level].standing) {
      if (this.ledger.isAuthorized(parts, now)) return { state: 'authorized', level: target.level };
    } else {
      const token = this.ledger.get(authorizationKey(parts));
      if (token !== undefined && this.ledger.isGrantLive(token, now)) {
        return { state: 'authorized', level: target.level, token };
      }
    }

    const existing = this.pending.find(
      (request) =>
        (request.status === 'pending' || request.status === 'denied') &&
        !this.pending.isExpired(request, now) &&
        request.level === target.level &&
        sameScope(request.scope, scope) &&
        request.tool.pack.id === target.tool.pack.id &&
        request.tool.pack.version === target.tool.pack.version &&
        request.tool.toolId === target.tool.toolId,
    );
    if (existing !== undefined) {
      return existing.status === 'denied'
        ? { state: 'denied', request: existing }
        : { state: 'pending', request: existing };
    }

    try {
      const request = this.pending.create(
        { tool: target.tool, scope, level: target.level, reason: target.reason },
        now,
      );
      return { state: 'pending', request };
    } catch (error) {
      return { state: 'rejected', reason: `无法登记待确认请求：${messageOf(error)}` };
    }
  }

  /**
   * 焚毁 C 级一次性令牌。调用方必须在最后一次写权检查通过之后、执行实现之前调用；
   * 失败（已被用掉、过期、写权转走）就拒绝执行，令牌不会白耗。
   */
  consume(token: AuthorizationGrant, now: Date = this.clock.wallNow()): AuthorizationGrant {
    const consumed = this.ledger.consume(
      { tool: token.tool, scope: token.scope, level: token.level },
      now,
    );
    if (consumed === undefined) throw new Error('单次授权已失效（可能已被使用或过期），请重新确认');
    this.pending.tryVoidWhere((request) => request.grantKey === consumed.key, now);
    return consumed;
  }

  /* ── 面板读写 ─────────────────────────────────────────────────── */

  /** 方法分派由本服务拥有（含 grants）；面板 id 只认 AUTHORIZATION_PANEL。 */
  invoke(env: PanelEnvironment, panel: string, method: string, args: unknown[]): unknown {
    if (panel !== AUTHORIZATION_PANEL) throw new Error(`未知面板：${panel}`);
    const entry = PANEL_METHODS[method];
    if (entry === undefined) throw new Error(`未知方法：${method}`);
    if (entry.write) env.assertWritable();
    return entry.run(this, env, args);
  }

  /** 只读状态：包、启用期、两级时钟、台账与队列的错误。 */
  panelState(packs: PackSet, now: Date = this.clock.wallNow()): Record<string, unknown> {
    this.ledger.refresh(now);
    const pendingError = this.pending.error();
    const mounted = packListOf(packs);
    return {
      // pack 保留单包口径（旧浏览器端读它）；packs 是组合下的完整集合。
      pack: mounted[0] ?? null,
      packs: mounted,
      clock: now.toISOString(),
      monotonicMs: this.clock.monotonicMs(),
      enablement: this.enablement()?.id ?? null,
      levels: LEVEL_POLICY,
      grants: this.ledger.list(),
      pending: this.activePending(mounted, now),
      // 最近一次包升级的迁移报告：保留哪些、重问哪些、为什么。没有升级时为 null。
      migration: this.migrationView(),
      ledgerError: this.ledger.error() ?? null,
      pendingError: pendingError ?? null,
    };
  }

  /**
   * 迁移报告的面板形状：只下发浏览器真正渲染的行，摘要与原因文案都由壳生成
   * （grantMigrationLines 是唯一文案来源），浏览器端不另拼一份。
   */
  private migrationView(): Record<string, unknown> | null {
    const migration = this.migration?.();
    if (migration === undefined) return null;
    return { lines: grantMigrationLines(migration) };
  }

  /**
   * 待确认（含已拒绝）且仍然有效的请求；旧包、旧启用期、已过期的不列出。
   * packs 是整个挂载集合：组合里任何一个包的请求都列出来，不只是主包。
   */
  activePending(packs: PackSet, now: Date = this.clock.wallNow()): PendingRequest[] {
    const enablement = this.enablement();
    const mounted = packListOf(packs);
    return this.pending.all().filter((request) => {
      if (request.status === 'confirmed') return false;
      if (this.pending.isExpired(request, now)) return false;
      if (mounted.length === 0 || !mounted.some((pack) => samePack(request.tool.pack, pack))) {
        return false;
      }
      if (LEVEL_POLICY[request.level].scopeKind === 'enablement') {
        if (enablement === undefined || scopeId(request.scope) !== enablement.id) return false;
      }
      if (
        !LEVEL_POLICY[request.level].survivesRestart &&
        (enablement === undefined || request.enablementId !== enablement.id)
      ) {
        return false;
      }
      return true;
    });
  }

  /**
   * 面板确认：只处理 pending；逐项复核过期、包版本与启用期。
   * 包升级后旧请求作废，不能拿新版内容执行旧确认。
   *
   * 模块停用时拒绝确认（请求保留到过期，不因停用而作废）：
   * 停用只关执行入口，不撤销授权、也不清待确认队列；重新启用后可以再确认。
   * 台账读不了时 moduleBlocked 返回原因，同样拒绝（fail-closed）。
   */
  confirm(
    id: string,
    packs: PackSet,
    now: Date = this.clock.wallNow(),
    moduleBlocked?: (moduleId: string) => string | undefined,
  ): Record<string, unknown> {
    const request = this.pending.requirePending(id);
    if (this.pending.isExpired(request, now)) {
      this.pending.tryVoidWhere((item) => item.id === id, now);
      throw new Error(`请求 ${id} 已过期，请重新发起`);
    }
    const mounted = packListOf(packs);
    if (mounted.length === 0) throw new Error('当前没有挂载包，无法确认授权');
    if (!mounted.some((pack) => samePack(request.tool.pack, pack))) {
      this.pending.tryVoidWhere((item) => item.id === id, now);
      throw new Error(
        `请求 ${id} 属于 ${request.tool.pack.id}@${request.tool.pack.version}，当前挂载的是 ` +
          `${mounted.map((pack) => `${pack.id}@${pack.version}`).join('、')}：包已升级或切换，旧请求作废`,
      );
    }
    const blocked =
      request.tool.moduleId === undefined ? undefined : moduleBlocked?.(request.tool.moduleId);
    if (blocked !== undefined) {
      throw new Error(`不能确认请求 ${id}：${blocked}。请求保留到过期；重新启用模块后再确认。`);
    }
    const enablement = this.enablement();
    if (
      !LEVEL_POLICY[request.level].survivesRestart &&
      (enablement === undefined || request.enablementId !== enablement.id)
    ) {
      this.pending.tryVoidWhere((item) => item.id === id, now);
      throw new Error(`请求 ${id} 属于上一次启用期（宿主已重启），${request.level} 级授权不跨重启，请重新发起`);
    }
    if (LEVEL_POLICY[request.level].scopeKind === 'enablement') {
      const scope = this.enablementScopeOf();
      if (scope === undefined || !sameScope(request.scope, scope)) {
        this.pending.tryVoidWhere((item) => item.id === id, now);
        throw new Error(`请求 ${id} 的启用期已结束，B 级授权不跨重启，请重新发起`);
      }
    }

    const policy = LEVEL_POLICY[request.level];
    const ttlMs = policy.standing
      ? policy.ttlMs
      : Math.min(policy.ttlMs, Math.max(1, Date.parse(request.expiresAt) - now.getTime()));
    const parts = { tool: request.tool, scope: request.scope, level: request.level };
    // 先记「已确认」再写授权：反过来时若 pending 写失败、回滚又被写权挡住，
    // 盘上就留下一条没人确认过的活授权（deny 只改请求，撤不掉它）。
    this.pending.markConfirmed(id, authorizationKey(parts), now);
    const grant = this.ledger.grant(parts, now, ttlMs);
    return {
      confirmed: id,
      key: grant.key,
      level: grant.level,
      scope: scopeLabel(grant.scope),
      expiresAt: grant.expiresAt,
    };
  }

  /** 面板拒绝：pending → denied；已确认的请用 revoke。 */
  deny(id: string, now: Date = this.clock.wallNow()): Record<string, unknown> {
    // 先核存在与状态：不存在或已确认的请求不能被「拒绝」。
    this.pending.requirePending(id);
    const denied = this.pending.deny(id, now);
    return {
      denied: denied.id,
      level: denied.level,
      toolId: denied.tool.toolId,
      scope: scopeLabel(denied.scope),
    };
  }

  /** 面板撤销：删掉一条授权，并把确认它的请求一并作废。 */
  revoke(key: string, now: Date = this.clock.wallNow()): Record<string, unknown> {
    this.ledger.refresh(now);
    const grant = this.ledger.get(key);
    if (grant === undefined) throw new Error(`没有这条授权：${key}`);
    const removed = this.ledger.revoke(key, now);
    if (removed === undefined) throw new Error(`没有这条授权：${key}`);
    this.pending.tryVoidWhere((request) => request.grantKey === key, now);
    return {
      revoked: key,
      level: grant.level,
      toolId: grant.tool.toolId,
      scope: scopeLabel(grant.scope),
    };
  }

  /**
   * A 级授予：面板直接给一个会话范围，带 TTL（按 A 级上限封顶）。
   * 只接受当前已挂载、且确实判为 A 级的工具；B/C 必须走各自的确认真实路径。
   */
  grantSessionLevel(input: AGrantInput, env: PanelEnvironment, now: Date = this.clock.wallNow()): Record<string, unknown> {
    // 工具面列的是整个挂载集合：授权要记到工具自己的包上，不是一律记主包。
    const primary = env.pack();
    const candidates = env.tools().filter((item) => item.toolId === input.toolId);
    if (candidates.length === 0) {
      throw new Error(
        primary === undefined ? '当前没有挂载包，无法授予 A 级授权' : `当前包没有工具：${input.toolId}`,
      );
    }
    const packOf = (item: PanelTool): string | undefined => item.pack?.id ?? primary?.id;
    const matching =
      input.packId === undefined ? candidates : candidates.filter((item) => packOf(item) === input.packId);
    if (matching.length === 0) throw new Error(`包 ${input.packId} 没有工具：${input.toolId}`);
    const owners = [...new Set(matching.map(packOf))];
    if (owners.length > 1) {
      throw new Error(
        `工具 ${input.toolId} 在多个包里都有：请指明 packId（${owners.join('、')}）`,
      );
    }
    const tool = matching[0]!;
    const pack = tool.pack ?? primary;
    if (pack === undefined) throw new Error('当前没有挂载包，无法授予 A 级授权');
    if (!LEVEL_POLICY[tool.level].panelGrant) {
      throw new Error(`工具 ${input.toolId} 是 ${tool.level} 级：只有 A 级可在这里直接授予，B/C 级请在待确认列表里确认`);
    }
    const ttlMs = Math.min(input.ttlMs ?? LEVEL_POLICY.A.ttlMs, LEVEL_POLICY.A.ttlMs);
    const grant = this.ledger.grant(
      {
        tool: { pack, toolId: tool.toolId, moduleId: tool.moduleId },
        scope: sessionScope(input.sessionId),
        level: 'A',
      },
      now,
      ttlMs,
    );
    return {
      granted: grant.key,
      level: grant.level,
      toolId: grant.tool.toolId,
      scope: scopeLabel(grant.scope),
      expiresAt: grant.expiresAt,
    };
  }

  /**
   * 包身份变化后的清理：过期、不在挂载集合里的包、旧启用期的请求一律作废。
   * 传入的是整个挂载集合（组合下是多个包）：一个包的卸载/升级不牵连别的包。
   * 空集合表示没有挂载任何包，所有请求都失去归属。
   * 清理失败不影响判定：确认与执行路径仍会逐项复核。
   */
  syncPack(packs: readonly PackIdentity[], now: Date = this.clock.wallNow()): void {
    const enablement = this.enablement();
    this.pending.tryVoidWhere(
      (request) =>
        this.pending.isExpired(request, now) ||
        !packs.some((pack) => samePack(request.tool.pack, pack)) ||
        (!LEVEL_POLICY[request.level].survivesRestart &&
          (enablement === undefined || request.enablementId !== enablement.id)) ||
        (LEVEL_POLICY[request.level].scopeKind === 'enablement' &&
          (enablement === undefined || scopeId(request.scope) !== enablement.id)),
      now,
    );
  }

  /**
   * 面板的模块开关：只列当前包声明过的键。
   * 有效值一律由调用方的 enabledOf 给出（含预设矩阵、显式关闭与包默认值），
   * 面板与实际挂载不各判一套。台账读不了时直接报错，不把「读不到停用记录」显示成全部启用。
   */
  moduleStates(
    pack: PackIdentity | undefined,
    keys: readonly string[],
    enabledOf: (key: string) => boolean,
  ): Array<{ key: string; enabled: boolean; moduleId: string | undefined }> {
    // 主包挂载失败但扩展仍在时也要列出开关：键属于哪个包由 moduleOwner 决定。
    if (pack === undefined && keys.length === 0) return [];
    this.ledger.refresh();
    const error = this.ledger.error();
    if (error !== undefined) throw new Error(error);
    return [...new Set(keys)].map((key) => ({
      key,
      enabled: enabledOf(key),
      // 浏览器端不再自己 split('.')：模块 id 的解析只有 moduleIdOf 一处。
      moduleId: moduleIdOf(key),
    }));
  }

  /** 逐项停用/启用；键必须属于当前包，避免写进别的包的面板键。 */
  setModule(
    args: unknown[],
    pack: PackIdentity | undefined,
    keys: readonly string[],
    ownerOf?: (key: string) => PackIdentity | undefined,
  ): Record<string, unknown> {
    if (pack === undefined) throw new Error('当前没有挂载包，无法切换模块');
    if (args.length !== 1 || !isRecord(args[0])) throw new Error('setModule 只接受一个对象参数');
    const input = args[0];
    const key = input['key'];
    const enabled = input['enabled'];
    if (typeof key !== 'string' || key.trim() === '') throw new Error('setModule.key 必须是非空字符串');
    if (typeof enabled !== 'boolean') throw new Error('setModule.enabled 必须是布尔值');
    if (!keys.includes(key)) throw new Error(`当前包没有这个模块开关：${key}`);
    // 组合下键可能属于扩展包：写它自己的包，不然开关看着成功、实际改的是主包。
    const owner = ownerOf?.(key) ?? pack;
    this.ledger.setModule(owner.id, key, enabled);
    return { key, enabled, packId: owner.id };
  }

  /** 导出/备份：设置文件（授权、模块开关与包面板值）与待确认队列各一份，原样读出。 */
  exportState(now: Date = this.clock.wallNow()): AuthorizationExport {
    this.ledger.refresh(now);
    // 读不出来就拒绝导出：空壳备份会把用户的授权与待确认请求静默清掉。
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) throw new Error(`导不出授权台账：${ledgerError}`);
    const pendingError = this.pending.error();
    if (pendingError !== undefined) throw new Error(`导不出待确认队列：${pendingError}`);
    const snapshot = this.ledger.snapshot();
    const settings: ShellSettingsFile = {
      version: 1,
      authorizedTools: [...snapshot.grants],
      ...(Object.keys(snapshot.modules).length === 0 ? {} : { modules: { ...snapshot.modules } }),
      ...(Object.keys(snapshot.panel).length === 0 ? {} : { panel: { ...snapshot.panel } }),
    };
    const pending: PendingFile = { version: 1, pending: this.pending.all() };
    return { version: 1, exportedAt: now.toISOString(), settings, pending };
  }
}
