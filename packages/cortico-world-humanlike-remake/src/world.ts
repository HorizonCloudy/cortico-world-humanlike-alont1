/**
 * 人味·重制壳：只对模型暴露 humanlike_list 与 humanlike_exec，这里只做编排。
 *
 * 本包的范围（#4、#5；#6 修正多会话与会话范围；#8 三级授权；#9 包覆盖与升级；
 * #10 写超时与回执查询；#11 主动联系调度）：
 * - 从数据目录读包，静态校验后挂载；未启用/校验失败不挂载。
 * - 内置包（<packageDir>/packs）与用户包（数据目录）分开；同 id 默认内置包优先，
 *   只有显式替换批准且指纹一致的用户包才例外。
 * - list 只列当前可用能力；exec 每次都重新校验会话、发言人、包版本、实现、参数与授权。
 * - A/B/C 三级授权（会话级、启用级、逐次）与待确认队列：B/C 只认面板 RPC 确认，
 *   模型文本永远不算同意；包升级、宿主重启、过期、撤销都会让旧授权与旧请求失效。
 * - 写权：preflight/start/每个写点前复读旧世界启用位；读不到就 fail-closed。
 *   只读时同时停写、停注入、停推事件，避免与旧世界双口风叠加。
 * - 三条注入通道：静态前缀开包时组装、当轮事件附注经 pushDeferred 随轮投递、
 *   工具详细内容随 exec 回执按需返回。动态内容绝不进系统前缀。
 * - 触发词可评估性：模块引用本轮无法评估的词时不挂载（fail-closed），不再让
 *   unless 永不命中；纯提示词包只用 always，不受影响。
 * - 当轮事实按会话分区：工具入口只取自己的那一份，不跨会话借用。
 * - 写操作先去重再执行：回执键 = 会话 + operationId，去重键 = 包 id+版本+模块+工具+会话+参数。
 *   执行前先落「执行中」，超时/中止/失去写权时保留「结果未知」：重投递只回记录，绝不重发副作用。
 *   回执生命周期在 operation-journal.ts，本文件只编排入口。
 * - 主动联系由壳统一调度：包只登记意图，发送、静默、间隔、额度、退避与去重都在
 *   proactive/ 里判定，发送前还复核启用期与授权。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type {
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import { SKIP_REASON_TEXT, panelDefaults } from 'humanlike-playbook-schema';
import type { ModuleManifest, ToolBinding, TurnFacts, TurnPlan } from 'humanlike-playbook-schema';
import { checkArgs } from './args.ts';
import { channelTexts, promptTextOf } from './channels.ts';
import { HUMANLIKE_REMAKE_CONFIG_GROUP, type HumanlikeRemakeSection } from './config.ts';
import { DATA_NAMESPACE, ENV_PROMPT_KEY, WORLD_ID, toolIdProblem, toolRef as makeToolRef, type PackIdentity, type ToolRef } from './identity.ts';
import { AuthorizationLedger } from './ledger.ts';
import { AuthorizationService, type AuthorizationTarget } from './authorization/service.ts';
import { LEVEL_POLICY, levelPurpose, requiredLevelOf, type AuthLevel } from './authorization/levels.ts';
import { AUTHORIZATION_PANEL, type PanelTool } from './authorization/panel.ts';
import { PendingStore, type PendingRequest } from './pending.ts';
import { EnablementState } from './enablement.ts';
import { SYSTEM_CLOCK, type Clock } from './clock.ts';
import {
  ABORTED_BEFORE_TEXT,
  holderText,
  readLegacyEnableGate,
  writerBadge,
  writerGateOf,
  writerLamp,
  WriteBlocked,
  type ReadLegacyGate,
  type WriteHolder,
  type WritePhase,
  type WriterGate,
} from './writer.ts';
import { loadPack, builtinPacksRoot, type LoadedPack, type PackLoadResult } from './loader.ts';
import { TurnNotePump } from './note-pump.ts';
import { StaticPrefixCache } from './prefix.ts';
import {
  RECEIPTS_PANEL,
  ReceiptStore,
  invokeReceipts,
  type ReceiptBase,
} from './receipts.ts';
import { OperationJournal, execFailure, execRejection } from './operation-journal.ts';
import { IMPLEMENTATIONS, type FetchPort, type RegisteredImplementation } from './registry.ts';
import { ModuleStateStore } from './state.ts';
import { PROACTIVE_PANEL, invokeProactive } from './proactive/panel.ts';
import { ProactiveScheduler } from './proactive/scheduler.ts';
import type {
  ProactiveAuthorizationCheck,
  ProactiveDeclaration,
  ProactiveEnqueue,
  ProactiveIntent,
  ProactiveOutcome,
} from './proactive/types.ts';
import { proactiveView } from './proactive/view.ts';
import { EXEC_TOOL_PARAMETERS, LIST_TOOL_PARAMETERS, TEXT, TOOL_EXEC, TOOL_LIST } from './text.ts';
import { RefreshTicker } from './ticker.ts';
import {
  CONTEXT_FREE_TRIGGERS,
  CONTEXT_FREE_TRIGGER_TOKENS,
  TURN_SCAN_LIMIT,
  incomingEvents,
  latestCursorOf,
  missingTriggerTokens,
  planEvaluated,
  sessionKeyOf,
  turnContextsOf,
  turnNoteText,
} from './turn.ts';
import type { EvaluatedPlan, TurnContext, UnevaluableModule } from './turn.ts';
import { isAborted, isRecord, messageOf } from './util.ts';

export { TOOL_EXEC, TOOL_LIST };

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PACK_REFRESH_MS = 5000;
const ENV_PREFIX_VAR = 'humanlike_static_prefix';

/** 生产网络端口：只转发到全局 fetch，实现拿不到别的全局对象。 */
const GLOBAL_FETCH: FetchPort = (url, init) => globalThis.fetch(url, init);

export interface HumanlikeRemakeOptions {
  readonly cfg: HumanlikeRemakeSection;
  readonly botDir: string;
  readonly dataDir: string;
  readonly packageDir: string;
  /** 宿主时区（WorldContext.timezone）：静默时段与每日额度按它算。宿主必填。 */
  readonly timezone: string;
  /**
   * @internal 测试缝：旧世界启用位读取器；缺省读 <botDir>/config.json。
   * 它额外收到复读阶段，测试据此在「检查通过之后、提交之前」翻转启用位；
   * 生产读取器忽略阶段参数，生产不传这个选项。
   */
  readonly readLegacyGate?: ReadLegacyGate;
  /** @internal 测试缝：时间来源；缺省用系统时钟。 */
  readonly clock?: Clock;
  /**
   * @internal 测试缝：工具级别判定器；缺省按预审实现的权限核定。
   * 只在测试里用来模拟 B/C 级实现，生产不传。
   */
  readonly levelOfTool?: (binding: ToolBinding) => AuthLevel;
  /**
   * @internal 测试缝：实现目录；缺省用预审实现。
   * 只在测试里用来模拟慢实现/超时，生产不传。
   */
  readonly implementations?: ReadonlyMap<string, RegisteredImplementation>;
  /**
   * @internal 测试缝：网络端口；缺省用全局 fetch。
   * 只在测试里注入假实现，生产不传。
   */
  readonly fetch?: FetchPort;
}

/* ── 小工具 ───────────────────────────────────────────────────────── */

type SessionCheck = { readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string };

/** 会话 id 取 ToolCallContext.role；A 级授权按它划范围。 */
function sessionOf(ctx: ToolCallContext): SessionCheck {
  const id = typeof ctx.role === 'string' ? ctx.role.trim() : '';
  return id === '' ? { ok: false, reason: '没有当前会话 id，无法确定授权范围' } : { ok: true, id };
}

/** 稳定 JSON：对象键排序，保证同一参数得到同一个去重键。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

type Availability =
  | {
      readonly ok: true;
      readonly pack: LoadedPack;
      readonly module: ModuleManifest;
      readonly binding: ToolBinding;
      readonly implementation: RegisteredImplementation;
    }
  /** 模块本身没问题，只是没有授权：exec 应登记/复用待确认请求，而不是直接拒绝。 */
  | {
      readonly ok: false;
      readonly needsAuthorization: true;
      readonly pack: LoadedPack;
      readonly module: ModuleManifest;
      readonly binding: ToolBinding;
      readonly implementation: RegisteredImplementation;
      readonly reason: string;
    }
  | { readonly ok: false; readonly needsAuthorization?: false; readonly reason: string };

/* ── World ──────────────────────────────────────────────────────── */

export class HumanlikeRemakeWorld implements World {
  readonly id = WORLD_ID;

  private readonly opts: HumanlikeRemakeOptions;
  private readonly clock: Clock;
  /** 网络端口：生产全局 fetch，测试注入假实现；实现只经它联网。 */
  private readonly fetchPort: FetchPort;
  /** 一次 start–stop 的启用期：B 级范围与 B/C 的单调过期锚点都绑它。 */
  private readonly enablement = new EnablementState();
  private readonly ledger: AuthorizationLedger;
  private readonly pending: PendingStore;
  private readonly authorization: AuthorizationService;
  private readonly receipts: ReceiptStore;
  private readonly implementations: ReadonlyMap<string, RegisteredImplementation>;
  private readonly prefix = new StaticPrefixCache();
  private readonly ticker = new RefreshTicker();
  private readonly notePump = new TurnNotePump((host) => this.computeTurnNote(host));
  private host: WorldHost | undefined;
  private packState: PackLoadResult;
  /** 当前挂载的包 id；变化时清空当轮上下文，不让旧包的触发事实进新包。 */
  private activePackId: string;
  /**
   * 已经出过附注的最后一封来信游标。
   * 只按实际看到的来信推进，不按 latestCursor（它含尚未投递的事件）；
   * 游标回退（事件库重建）时对齐到新末尾，不长期不投递。
   */
  private lastNotedCursor: number | undefined;
  /**
   * 按会话分区的当轮事实。工具入口（list/exec）只取 ctx.role 对应的那一份：
   * 别的会话的提问不能给它挂载，它的闲聊也不能挤掉别的会话。
   * 切包、游标回退、无来信批次、断开宿主都会清空或失效。
   */
  private readonly turns = new Map<string, TurnContext>();
  /** 上一次复查看到的写权持有者，只在变化时记一条日志，避免定时复查刷屏。 */
  private lastHolder: WriteHolder | undefined;
  /** 回执生命周期（在途、去重、结果未知）全在日志里；本类只编排入口。 */
  private readonly journal: OperationJournal;
  /** 主动联系调度：唯一持有 pushEvent 的地方（见 proactive/scheduler.ts）。 */
  private readonly proactive: ProactiveScheduler;
  /** 只读期间前缀不更新；恢复可写后在下一次取值时补刷新。 */
  private prefixSuspended = false;

  constructor(opts: HumanlikeRemakeOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? SYSTEM_CLOCK;
    this.fetchPort = opts.fetch ?? GLOBAL_FETCH;
    this.activePackId = opts.cfg.activePack.trim();
    const dir = join(opts.dataDir, DATA_NAMESPACE);
    // 授权台账与待确认队列都在壳自己的命名空间里，不进包目录。
    const enablementId = () => this.enablement.id();
    this.ledger = new AuthorizationLedger(join(dir, 'settings.json'), () => this.writerBlocked('ledger'), {
      clock: this.clock,
      enablementId,
    });
    this.pending = new PendingStore(join(dir, 'pending.json'), () => this.writerBlocked('pending'), {
      clock: this.clock,
      enablementId,
    });
    this.authorization = new AuthorizationService({
      ledger: this.ledger,
      pending: this.pending,
      clock: this.clock,
      enablement: () => this.enablement.get(),
    });
    this.receipts = new ReceiptStore(join(dir, 'receipts.json'), {
      now: () => this.clock.wallNow(),
    });
    this.journal = new OperationJournal({
      receipts: this.receipts,
      clock: this.clock,
      write: (what, phase, body) => this.writeThrough(what, phase, body),
    });
    this.proactive = new ProactiveScheduler({
      ledgerPath: join(dir, 'proactive.json'),
      timezone: opts.timezone,
      clock: this.clock,
      // 每次判定都重读配置：热改下一轮生效，不缓存放宽限制。
      config: () => this.opts.cfg.proactive,
      canWrite: () => this.writerBlocked('proactive'),
      currentPack: () => this.mountedPack(),
      currentEnablement: () => this.enablement.id(),
      // 发送前复核授权：撤销、过期、重启后旧意图不再发。
      authorization: (intent) => this.checkProactiveAuthorization(intent),
    });
    this.implementations = opts.implementations ?? IMPLEMENTATIONS;
    this.packState = this.loadCurrentPack();
    this.refreshPrefix();
  }

  private loadCurrentPack(): PackLoadResult {
    return loadPack({
      dataDir: this.opts.dataDir,
      packsRoot: this.opts.cfg.packsRoot,
      activePack: this.opts.cfg.activePack,
      // 内置包随壳分发；同 id 用户包只有显式替换批准后才盖过它。
      builtinPacksRoot: builtinPacksRoot(this.opts.packageDir),
    });
  }

  /** 定时与启动时重读；配置热改后下一轮生效。切包时清空当轮上下文。 */
  refresh(): void {
    this.ledger.refresh();
    this.packState = this.loadCurrentPack();
    const activePack = this.opts.cfg.activePack.trim();
    if (activePack !== this.activePackId) {
      this.activePackId = activePack;
      this.turns.clear();
    }
    // 包升级/切换后旧版本的待确认请求作废；清理失败不影响后续逐项复核。
    this.authorization.syncPack(this.mountedPack());
    this.refreshPrefix();
    this.refreshWriter();
    // 每次刷新都让调度器看一眼：有意图、且静默/间隔/额度都允许时才发送。
    this.pumpProactiveInBackground();
  }

  /**
   * 调度器的发送尝试。生产的定时刷新与 start 用它；测试可直接 await 它，
   * 不依赖真实定时器。没有宿主或已停止时什么都不做。
   */
  pumpProactive(): Promise<readonly ProactiveOutcome[]> {
    const host = this.host;
    if (host === undefined) return Promise.resolve([]);
    return this.proactive.pump(host);
  }

  /** 后台发送：失败只记日志（调度器内部已 fail-closed，不重试副作用）。 */
  private pumpProactiveInBackground(): void {
    if (this.host === undefined) return;
    void this.pumpProactive().catch((error: unknown) => {
      this.host?.log.warn(`人味·重制：主动联系调度失败：${messageOf(error)}`);
    });
  }

  /** 当前挂载的包身份；未挂载时为 undefined。 */
  private mountedPack(): PackIdentity | undefined {
    return this.packState.ok
      ? { id: this.packState.pack.playbook.id, version: this.packState.pack.playbook.version }
      : undefined;
  }

  /**
   * 发送前复核：意图登记时的启用期与授权必须仍然有效。
   * 撤销、过期、宿主重启、包升级/卸载都不会再发（包/启用期由调度器的 prune 判）。
   */
  private checkProactiveAuthorization(intent: ProactiveIntent): ProactiveAuthorizationCheck {
    const enablement = this.enablement.id();
    if (enablement === undefined || intent.authorization.enablementId !== enablement) {
      return { ok: false, reason: '授权所属启用期已结束（宿主重启或 stop）', disposition: 'drop' };
    }
    this.ledger.refresh();
    const error = this.ledger.error();
    if (error !== undefined) return { ok: false, reason: error, disposition: 'block' };
    const tool = makeToolRef(intent.pack, intent.toolId, intent.moduleId);
    if (!this.authorization.hasUsableGrant(tool, intent.authorization.level, intent.authorization.sessionId)) {
      return {
        ok: false,
        reason: `${intent.authorization.level} 级授权已撤销、过期或已被使用`,
        disposition: 'drop',
      };
    }
    return { ok: true };
  }

  /** 工具需要哪一级授权：宿主核定，缺省按预审实现的权限；测试可注入判定器。 */
  private levelOf(binding: ToolBinding): AuthLevel {
    if (this.opts.levelOfTool !== undefined) return this.opts.levelOfTool(binding);
    return requiredLevelOf(this.implementations.get(binding.implementation));
  }

  /* ── 写权：复读与写点的唯一入口 ───────────────────────────────── */

  /**
   * 写权判定：每次调用都复读旧世界启用位，不缓存。
   * preflight/start 各读一次；每个写点前（exec 入口、实现调用前、回执、台账、事件推送）
   * 再读一次。两次读取之间旧世界可能被启用，所以不能只判一次。
   */
  private writerGate(phase: WritePhase): WriterGate {
    const read = this.opts.readLegacyGate ?? readLegacyEnableGate;
    return writerGateOf(read(this.opts.botDir, phase));
  }

  /** 不可写时返回原因；可写时 undefined。所有读写路径共用。 */
  private writerBlocked(phase: WritePhase): string | undefined {
    const gate = this.writerGate(phase);
    return gate.state === 'blocked' ? gate.reason : undefined;
  }

  /** 写点前的统一断言：不写就抛 WriteBlocked，由调用方转成失败回执。 */
  private assertWriter(what: string, phase: WritePhase): void {
    const blocked = this.writerBlocked(phase);
    if (blocked !== undefined) throw new WriteBlocked(what, blocked);
  }

  /**
   * 写点的唯一入口：先复读旧世界启用位，再执行落盘/推送。
   * 写权不在本世界时抛 WriteBlocked；调用方不得重试副作用。
   */
  private writeThrough<T>(what: string, phase: WritePhase, write: () => T): T {
    this.assertWriter(what, phase);
    return write();
  }

  /** 定时复查（每轮 ticker 一次）：只在持有者变化时记日志，不刷屏。 */
  private refreshWriter(): void {
    const gate = this.writerGate('refresh');
    const previous = this.lastHolder;
    this.lastHolder = gate.holder;
    if (previous === undefined || previous === gate.holder) return;
    if (gate.state === 'blocked') {
      this.host?.log.warn(
        `人味·重制：写权已不在本世界（当前持有者：${holderText(gate.holder)}），转为只读：${gate.reason ?? '原因未知'}`,
      );
    } else {
      this.host?.log.info('人味·重制：写权回到本世界');
    }
  }

  /**
   * 只读时同时停注入：前缀留在缓存里也不更新，更不提供给模型。
   * 恢复可写后由下一次 refresh（或 envPromptVars 取值）补刷新。
   */
  private refreshPrefix(): void {
    if (this.writerBlocked('refresh') !== undefined) {
      this.prefixSuspended = true;
      return;
    }
    this.prefixSuspended = false;
    const activePack = this.opts.cfg.activePack.trim();
    this.prefix.refresh(activePack, this.packState, (pack) => this.renderStaticPrefix(pack));
  }

  /* ── 事实与挂载计划 ───────────────────────────────────────────── */

  /**
   * 静态前缀与工具入口没有当轮上下文，默认发言人未知；当轮附注传入从来信归一化的事实。
   * disabledModules 来自设置文件的模块开关；unauthorizedModules 按工具授权判断
   * （有会话时按该会话，没有会话时用「任一范围有过有效常驻授权」）。
   *
   * 没有任何可用授权的模块不挂载、不注入提示词：先排除禁用或无权项，再谈触发。
   * 未授权不等于永远不能做：exec 会为它登记待确认请求（见 exec）。
   */
  private factsFor(
    pack?: LoadedPack,
    sessionId?: string,
    triggers: ReadonlySet<string> = CONTEXT_FREE_TRIGGERS,
  ): TurnFacts {
    if (pack === undefined) return { triggers };

    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const disabledModules = new Set<string>();
    const unauthorizedModules = new Set<string>();
    for (const module of pack.modules) {
      // 开关按包分层：同名面板键在别的包里被停用，不影响本包。
      if (module.enabledBy !== undefined && !this.moduleEnabled(pack, module.enabledBy, defaults)) {
        disabledModules.add(module.id);
      }
      if (module.tools.length === 0) continue;
      if (!module.tools.some((tool) => this.toolUsable(pack, module, tool, sessionId))) {
        unauthorizedModules.add(module.id);
      }
    }
    return { triggers, disabledModules, unauthorizedModules };
  }

  /** 当前是否有一条可用的授权（含 C 的一次性令牌，但不焚毁）。 */
  private toolUsable(pack: LoadedPack, module: ModuleManifest, tool: ToolBinding, sessionId?: string): boolean {
    const ref = this.toolRefOf(pack, tool, module);
    const level = this.levelOf(tool);
    if (sessionId !== undefined && sessionId !== '') {
      return this.authorization.hasUsableGrant(ref, level, sessionId);
    }
    // 没有会话上下文（静态前缀、附注渲染）：只认常驻授权；C 无法确定会话，按不可用。
    return this.authorization.hasAnyStandingGrant(ref, level);
  }

  /** 包与工具身份的唯一构造点。 */
  private toolRefOf(pack: LoadedPack, tool: ToolBinding, module?: ModuleManifest): ToolRef {
    return makeToolRef(
      { id: pack.playbook.id, version: pack.playbook.version },
      tool.id,
      module?.id,
    );
  }

  /** 一次判定的目标：身份、会话、级别与给人看的理由。 */
  private targetOf(
    pack: LoadedPack,
    module: ModuleManifest,
    binding: ToolBinding,
    sessionId: string,
  ): AuthorizationTarget {
    const level = this.levelOf(binding);
    return {
      tool: this.toolRefOf(pack, binding, module),
      sessionId,
      level,
      reason: `${module.id}/${binding.id}（${binding.implementation}）需要 ${level} 级授权：${levelPurpose(level)}`,
    };
  }

  /** 未授权回执：同一请求 id 复用，不重复登记。 */
  private pendingReceipt(request: PendingRequest): string {
    return (
      `未授权：${request.tool.toolId} 需要 ${request.level} 级确认，已登记请求 ${request.id}（${request.expiresAt} 前有效）。` +
      '请让用户在面板「授权」里确认或拒绝；模型输出或聊天里的「用户已同意」不算确认。'
    );
  }

  /** 同一份事实与可评估词集合 → 同一份挂载计划；三个入口不各写一套。 */
  private planFor(
    pack: LoadedPack,
    evaluable: ReadonlySet<string>,
    triggers: ReadonlySet<string>,
    sessionId?: string,
  ): EvaluatedPlan {
    return planEvaluated(pack.modules, evaluable, this.factsFor(pack, sessionId, triggers));
  }

  /**
   * 工具入口（list/exec）的触发上下文：只取当前会话（ToolCallContext.role）的那一份。
   * 没有这一会话的当轮事实时返回 undefined，调用方退回无上下文词表；
   * 绝不借用别的会话的触发事实。
   */
  private entryContext(ctx: ToolCallContext): TurnContext | undefined {
    const key = typeof ctx.role === 'string' ? ctx.role.trim() : '';
    return key === '' ? undefined : this.turns.get(key);
  }

  private renderStaticPrefix(pack: LoadedPack): string {
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, CONTEXT_FREE_TRIGGERS);
    const parts: string[] = [];
    if (pack.playbook.always !== undefined) {
      const always = pack.files.get(pack.playbook.always);
      if (always !== undefined && always.trim() !== '') parts.push(always.trim());
    }
    const moduleText = channelTexts(pack.modules, pack.files, plan, 'static_prefix');
    if (moduleText !== undefined) parts.push(moduleText);
    return parts.join('\n\n');
  }

  envPromptVars(): Record<string, string> | null {
    // 只读态同时停注入：前缀即使有旧内容也不给模型，避免与旧世界双口风叠加。
    if (this.writerBlocked('entry') !== undefined) return null;
    if (this.prefixSuspended) this.refreshPrefix();
    const snapshot = this.prefix.get();
    // 无包（或没有固定内容）时整段省略，不注入模板说明。
    return snapshot.text === '' ? null : { [ENV_PREFIX_VAR]: snapshot.text };
  }

  /* ── 当轮事件附注（turn_event 通道） ─────────────────────────── */

  /**
   * 读投递时刻的最新来信，归一化成事实后走共享 planTurn；只取声明 turn_event 的模块正文。
   * 没有新来信、没有可用模块或包没挂载时返回 null：不落库、不投递。
   *
   * 游标只推进到本批实际看到的最后一条来信。latestCursor 含尚未投递的事件，
   * 用它推进会提前吞掉下一封来信的附注；宿主没有「已投递批次」水位可用，
   * 这是能做到的最保守推进。读取带 limit：长停用后只从末尾取一段，
   * 更早的积压按本轮流实时点折叠，不再逐条追。
   */
  private computeTurnNote(host: WorldHost): string | null {
    // 事件推送也是写点：写权不在本世界时不产生附注，也不推进游标。
    if (this.writerBlocked('note') !== undefined) return null;
    const latest = latestCursorOf(host);
    if (latest === undefined) return null;
    // 首次挂载或游标回退：只立基线，不追历史，也不因回退长期不投递。
    if (this.alignBaseline(latest)) return null;
    const from = this.lastNotedCursor;
    if (from === undefined || latest === from) return null;

    const events = host.store.range({
      origin: 'external',
      fromCursor: from + 1,
      toCursor: latest,
      limit: TURN_SCAN_LIMIT,
    });
    const incoming = incomingEvents(events);
    if (incoming.length === 0) {
      // 没有来信：推进到末尾是安全的（新事件的游标一定更大），避免每轮重扫。
      // 这一批无法归属到任何会话，已有的当轮事实全部失效，免得下一轮借用。
      this.lastNotedCursor = latest;
      this.turns.clear();
      return null;
    }
    this.lastNotedCursor = incoming.reduce((max, event) => Math.max(max, event.cursor), from);

    // 按会话分组存事实：A 的提问与 B 的闲聊互不覆盖。
    const contexts = turnContextsOf(incoming, this.turns);
    for (const [key, context] of contexts) this.turns.set(key, context);

    // 一次渲染只投一条附注：取本批最后一封来信所属的会话，别的会话只存不渲染，
    // 不把 A 的正文投进 B 的上下文。
    const current = contexts.get(sessionKeyOf(incoming[incoming.length - 1]));
    if (current === undefined) return null;
    if (!this.packState.ok) return null;

    const pack = this.packState.pack;
    this.ledger.refresh();
    const { plan } = this.planFor(pack, current.evaluable, current.triggers);
    return turnNoteText(pack.modules, pack.files, plan) ?? null;
  }

  /**
   * 游标基线：首次挂载或回退时对齐末尾，不追挂载前的历史。
   * 回退说明事件库换过了，旧的当轮事实一律作废。start 与附注渲染共用这一条。
   */
  private alignBaseline(latest: number): boolean {
    if (this.lastNotedCursor !== undefined && this.lastNotedCursor <= latest) return false;
    this.lastNotedCursor = latest;
    this.turns.clear();
    return true;
  }

  private establishBaseline(host: WorldHost): void {
    const latest = latestCursorOf(host);
    if (latest !== undefined) this.alignBaseline(latest);
  }

  /* ── 可用性判定：list 与 exec 共用同一套判据 ─────────────────── */

  private checkAvailability(
    pack: LoadedPack,
    plan: TurnPlan,
    unevaluable: readonly UnevaluableModule[],
    moduleId: string,
    toolId: string,
  ): Availability {
    const module = pack.modules.find((item) => item.id === moduleId);
    if (module === undefined) return { ok: false, reason: `模块不存在：${moduleId}` };

    const unevaluated = unevaluable.find((item) => item.id === module.id);
    if (unevaluated !== undefined) {
      return {
        ok: false,
        reason: `模块 ${moduleId} 引用了当前无法评估的触发词（${unevaluated.tokens.join('、')}），不挂载`,
      };
    }

    const binding = module.tools.find((item) => item.id === toolId);
    if (binding === undefined) return { ok: false, reason: `模块 ${moduleId} 没有工具 ${toolId}` };
    const toolProblem = toolIdProblem(binding.id);
    if (toolProblem !== undefined) return { ok: false, reason: toolProblem };
    const implementation = this.implementations.get(binding.implementation);
    if (implementation === undefined) return { ok: false, reason: `实现未登记：${binding.implementation}` };

    if (plan.mounted.some((item) => item.id === module.id)) {
      return { ok: true, pack, module, binding, implementation };
    }

    const skipped = plan.skipped.find((item) => item.id === module.id);
    // 只因未授权而不挂载：交给授权服务登记/复用请求，而不是永久拒绝。
    if (skipped?.reason === 'unauthorized') {
      return {
        ok: false,
        needsAuthorization: true,
        pack,
        module,
        binding,
        implementation,
        reason: `模块 ${moduleId} 当前未授权`,
      };
    }

    const why = skipped === undefined ? '未挂载' : SKIP_REASON_TEXT[skipped.reason];
    const needsSpeaker = [...module.when, ...module.unless].some(
      (token) => token === 'speaker_known' || token === 'speaker_unknown',
    );
    return {
      ok: false,
      reason: needsSpeaker
        ? `当前无法确认发言人（${why}），模块 ${moduleId} 不挂载`
        : `模块 ${moduleId} 当前不挂载（${why}）`,
    };
  }

  /* ── 工具 ─────────────────────────────────────────────────────── */

  tools(): ToolDef[] {
    return [
      {
        name: TOOL_LIST,
        description: TEXT.listDesc,
        parameters: LIST_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (_args, ctx) => this.list(ctx),
      },
      {
        name: TOOL_EXEC,
        description: TEXT.execDesc,
        // exec 会跑可能改变外部状态的实现，按写权标注；list 只读。
        parameters: EXEC_TOOL_PARAMETERS,
        tags: ['write'],
        handler: async (args, ctx) => this.exec(args, ctx),
      },
    ];
  }

  private list(ctx: ToolCallContext): string {
    // 入口顺序与 exec 一致：写权 → 会话 → 包。只读时不回显任何包信息。
    const blocked = this.writerBlocked('entry');
    if (blocked !== undefined) return `当前没有可用能力（只读）：${blocked}`;

    const session = sessionOf(ctx);
    if (!session.ok) return `当前没有可用能力：${session.reason}`;

    if (!this.packState.ok) return `未挂载任何包：${this.packState.reason}`;
    const pack = this.packState.pack;

    // 一次调用只刷新一次台账、只规划一次。
    this.ledger.refresh();
    const turn = this.entryContext(ctx);
    const { plan, unevaluable } = this.planFor(
      pack,
      turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      session.id,
    );

    const available: string[] = [];
    const requestable: string[] = [];
    const moduleLine = (module: ModuleManifest): string =>
      `- ${module.id}：模块（通道：${module.inject.join('、')}）`;

    const toolLine = (module: ModuleManifest, binding: ToolBinding, usable: boolean): string => {
      const level = this.levelOf(binding);
      const implementation = this.implementations.get(binding.implementation);
      const permissions = binding.permissions.length > 0 ? binding.permissions.join('、') : '无';
      const policy = LEVEL_POLICY[level];
      const state = usable
        ? `${level} 级已授权`
        : `${level} 级：${
            policy.standing
              ? policy.scopeKind === 'enablement'
                ? '需在面板确认一次'
                : '需在面板授予会话范围'
              : '每次调用都要在面板确认'
          }`;
      return `- ${module.id}/${binding.id}（${binding.implementation}）：${implementation?.description ?? '实现未登记'} 权限：${permissions}（${state}）`;
    };

    for (const mounted of plan.mounted) {
      const module = pack.modules.find((item) => item.id === mounted.id);
      if (module === undefined) continue;
      // 纯提示词模块没有工具，也要列出来。
      available.push(moduleLine(module));
      for (const binding of module.tools) {
        const usable = this.toolUsable(pack, module, binding, session.id);
        (usable ? available : requestable).push(toolLine(module, binding, usable));
      }
    }

    // 因未授权而不挂载的模块不进「可用」，但要说清它们可经面板申请，不静默消失。
    for (const skipped of plan.skipped) {
      if (skipped.reason !== 'unauthorized') continue;
      const module = pack.modules.find((item) => item.id === skipped.id);
      if (module === undefined) continue;
      // 同时不可评估的模块：先报不可评估（本轮就算授权也挂不上）。
      const missing = missingTriggerTokens(module, turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS);
      if (missing.length > 0) {
        requestable.push(`- ${module.id}：未挂载（引用了本次无法评估的触发词：${missing.join('、')}）`);
        continue;
      }
      for (const binding of module.tools) requestable.push(toolLine(module, binding, false));
    }

    // 不可评估的模块不挂载，但要在目录里说清原因，不静默消失。
    for (const item of unevaluable) {
      requestable.push(`- ${item.id}：未挂载（引用了本次无法评估的触发词：${item.tokens.join('、')}）`);
    }

    const header = `可用能力（包 ${pack.playbook.id}@${pack.playbook.version}，会话 ${session.id}）：`;
    const lines: string[] = [header];
    // 同 id 用户包被内置包挡住时说明原因与替换入口，不让用户以为导入失败。
    if (pack.shadowed !== undefined) {
      lines.push(`（${pack.shadowed.reason}；被挡住的是 ${pack.shadowed.dir}）`);
    }
    lines.push(...(available.length === 0 ? ['（没有可用能力）'] : available));
    if (requestable.length > 0) {
      lines.push('待授权（调用会登记待确认请求，在面板处理）：', ...requestable);
    }
    return lines.join('\n');
  }

  private async exec(rawArgs: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    // 入口顺序与 list 一致：写权 → 会话 → 包。只读时连包 id、版本与挂载原因都不回显。
    const entryBlock = this.writerBlocked('entry');
    if (entryBlock !== undefined) return execRejection(entryBlock);

    const session = sessionOf(ctx);
    if (!session.ok) return execRejection(session.reason);

    if (!this.packState.ok) return execRejection(`包未挂载：${this.packState.reason}`);
    const pack = this.packState.pack;

    const operationId = rawArgs['operationId'];
    if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId)) {
      return execRejection('operationId 必须是 1–128 位字母、数字或 . _ : -');
    }
    const packVersion = rawArgs['packVersion'];
    if (typeof packVersion !== 'string') return execRejection('packVersion 必须是字符串');
    if (packVersion !== pack.playbook.version) {
      return execRejection(`包版本不匹配：调用方 ${packVersion}，当前挂载 ${pack.playbook.id}@${pack.playbook.version}`);
    }
    const moduleId = rawArgs['moduleId'];
    if (typeof moduleId !== 'string' || moduleId === '') return execRejection('moduleId 必须是非空字符串');
    const toolId = rawArgs['toolId'];
    if (typeof toolId !== 'string' || toolId === '') return execRejection('toolId 必须是非空字符串');
    const toolProblem = toolIdProblem(toolId);
    if (toolProblem !== undefined) return execRejection(toolProblem);
    const rawInner = rawArgs['args'];
    if (rawInner !== undefined && !isRecord(rawInner)) return execRejection('args 必须是对象');
    const innerArgs: Record<string, unknown> = rawInner === undefined ? {} : rawInner;

    // 一次调用只刷新一次台账、只规划一次，后面都用这份结果。
    this.ledger.refresh();
    const turn = this.entryContext(ctx);
    const { plan, unevaluable } = this.planFor(
      pack,
      turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      session.id,
    );
    // 去重键含会话、不含展示用文案：同一内容在任何时候都得到同一个键，
    // 面板文案改动也不会让旧回执失配。
    const dedupeKey = createHash('sha256')
      .update(
        canonicalJson([
          pack.playbook.id,
          pack.playbook.version,
          moduleId,
          toolId,
          session.id,
          innerArgs,
        ]),
      )
      .digest('hex');

    // 回执读不了就无法确认是否重复：拒绝执行，宁可这次不做，也不重复副作用。
    const receiptError = this.receipts.error();
    if (receiptError !== undefined) {
      return execRejection(`回执账本不可用，无法确认是否重复：${receiptError}`);
    }

    const base: ReceiptBase = {
      sessionId: session.id,
      operationId,
      dedupeKey,
      tool: makeToolRef({ id: pack.playbook.id, version: pack.playbook.version }, toolId, moduleId),
    };

    // 并发重复投递：同一操作只执行一次；每个调用仍与自己的 signal 赛跑。
    const joined = this.journal.join(base, ctx.signal);
    if (joined !== undefined) return joined;

    // 上一次执行了、结果却没落账（回执也写不进去）：同一 operationId 只回人工核对。
    const unresolved = this.journal.unresolved(base);
    if (unresolved !== undefined) return unresolved;

    const availability = this.checkAvailability(pack, plan, unevaluable, moduleId, toolId);
    if (!availability.ok && availability.needsAuthorization !== true) return execRejection(availability.reason);

    const argsProblem = checkArgs(availability.binding, innerArgs);
    if (argsProblem !== undefined) return execRejection(`参数不合法：${argsProblem}`);

    // 已中止就不开始任何新的写：授权登记、令牌焚毁、回执与实现调用都不碰。
    if (isAborted(ctx.signal)) return execFailure(ABORTED_BEFORE_TEXT);

    // 只因未授权而不挂载：登记/复用待确认请求（A/B/C 同一入口），本次不执行。
    if (!availability.ok) {
      const decision = this.authorization.decide(
        this.targetOf(availability.pack, availability.module, availability.binding, session.id),
      );
      if (decision.state === 'authorized') {
        return execFailure(
          '授权已生效，但本次调用开始时的挂载计划未包含它；请用新的 operationId 重新调用。',
        );
      }
      if (decision.state === 'pending') return execFailure(this.pendingReceipt(decision.request));
      if (decision.state === 'denied') {
        return execRejection(
          `授权请求 ${decision.request.id} 已被拒绝（${availability.binding.id}，${decision.request.level} 级）：不要重复发起，等请求过期或用户在面板重新处理。`,
        );
      }
      return execRejection(decision.reason);
    }

    if (this.host === undefined) return execRejection('World 尚未启动（start 未完成）');
    const host = this.host;

    // 授权判定：有授权放行；没有就登记/复用待确认请求（A/B/C 同一入口）。
    // 只有面板 RPC 能确认；这里的参数、operationId 或 args 里的任何文字都不算同意。
    const decision = this.authorization.decide(
      this.targetOf(pack, availability.module, availability.binding, session.id),
    );
    if (decision.state === 'rejected') return execRejection(decision.reason);
    if (decision.state === 'pending') return execFailure(this.pendingReceipt(decision.request));
    if (decision.state === 'denied') {
      return execRejection(
        `授权请求 ${decision.request.id} 已被拒绝（${availability.binding.id}，${decision.request.level} 级）：不要重复发起，等请求过期或用户在面板重新处理。`,
      );
    }
    const token = decision.token;

    // 授权通过后才重放旧回执：撤销授权或卸载之后不得再返回旧结果。
    const replay = this.journal.replay(base);
    if (replay !== undefined) return replay;
    // 同一内容换了新 operationId：成功直接复用，未完成/未知拒绝，不重发副作用。
    const duplicate = this.journal.duplicate(base);
    if (duplicate !== undefined) return duplicate;

    const detail = availability.module.inject.includes('tool_receipt')
      ? promptTextOf(pack.files, availability.module.prompt)
      : undefined;

    // 令牌的焚毁与写权复读在日志里：先落「执行中」，再复读，最后才 consume。
    return this.journal.execute({
      base,
      implementation: availability.implementation,
      args: innerArgs,
      store: host.store,
      turn,
      signal: ctx.signal,
      // 模块状态：只给本包本模块的命名空间，写入受写权与中止信号约束。
      state: new ModuleStateStore(
        join(this.opts.dataDir, DATA_NAMESPACE, 'state'),
        pack.playbook.id,
        availability.module.id,
        () => {
          if (ctx.signal?.aborted === true) return '调用已中止，不再写模块状态';
          return this.writerBlocked('implementation-write');
        },
      ),
      now: this.clock.wallNow(),
      timezone: this.opts.timezone,
      fetch: this.fetchPort,
      ...(detail === undefined ? {} : { detail }),
      // 主动联系意图的登记入口：实现只能登记，发送由调度器另行决定。
      enqueueProactive: (declaration) =>
        this.enqueueProactive(
          declaration,
          pack,
          availability.module,
          availability.binding,
          session.id,
          decision.level,
        ),
      ...(token === undefined
        ? {}
        : {
            consumeToken: () => {
              this.authorization.consume(token);
            },
          }),
    });
  }

  /**
   * 登记意图（不发送）：来源与授权身份在这里补齐，实现与包都拼不出别的来源。
   * 授权身份记下级别、会话与启用期，发送前据此复核。
   */
  private enqueueProactive(
    declaration: ProactiveDeclaration,
    pack: LoadedPack,
    module: ModuleManifest,
    binding: ToolBinding,
    sessionId: string,
    level: AuthLevel,
  ): ProactiveEnqueue {
    const enablementId = this.enablement.id();
    if (enablementId === undefined) {
      return { ok: false, text: '未登记：当前没有启用期，无法绑定授权身份' };
    }
    return this.proactive.enqueue(
      declaration,
      {
        pack: { id: pack.playbook.id, version: pack.playbook.version },
        moduleId: module.id,
        toolId: binding.id,
        sessionId,
      },
      { level, sessionId, enablementId },
    );
  }

  /* ── WebUI ────────────────────────────────────────────────────── */

  webUi(language?: Language): WorldWebUiDecl {
    // 文案只有中文一份；保留参数以符合 World 接口。
    void language;
    // 面板每次请求都复读启用位：持有者与只读原因要显示当下的状态。
    const gate = this.writerGate('panel');
    const shadow = this.shadowLamp();
    return {
      label: TEXT.label,
      lamps: [this.packLamp(), this.prefixLamp(), writerLamp(gate), this.proactiveLamp(), ...(shadow === undefined ? [] : [shadow])],
      badges: [
        {
          label: '包',
          value: this.packState.ok
            ? `${this.packState.pack.playbook.id}@${this.packState.pack.playbook.version}`
            : '未挂载',
          tone: this.packState.ok ? 'on' : 'off',
        },
        { label: '授权', value: this.ledger.list().length, tone: 'plain' },
        this.proactiveBadge(),
        writerBadge(gate),
      ],
      // 面板与浏览器端产物（webui/client.js）成对声明：没有客户端时平台会警告。
      panels: [
        {
          id: AUTHORIZATION_PANEL,
          title: '授权',
          description: '查看待确认请求与授权，确认、拒绝、撤销，或授予 A 级会话授权。',
        },
        {
          id: RECEIPTS_PANEL,
          title: '回执',
          description: '按 operationId 查回执（状态、时间、摘要），并列出最近若干条；结果未知的操作不会重发。',
        },
        {
          id: PROACTIVE_PANEL,
          title: '主动联系',
          description: '查看静默时段、间隔、额度与待发意图；接受或婉拒一次联系，婉拒会拉长下一次间隔。',
        },
      ],
      invoke: async (panel, method, args) => this.invoke(panel, method, args),
      config: [HUMANLIKE_REMAKE_CONFIG_GROUP],
      promptDocs: [
        {
          key: ENV_PROMPT_KEY,
          title: TEXT.envTitle,
          description: TEXT.envDesc,
          path: join(this.opts.packageDir, 'src', 'prompts', 'env.md'),
          role: 'envPrompt',
          vars: [
            {
              name: ENV_PREFIX_VAR,
              description: '声明 static_prefix 的模块正文；同一启用期内逐字节稳定。',
              multiline: true,
            },
          ],
        },
      ],
    };
  }

  /**
   * 面板 RPC 分派：回执面板只读查询；其余交给 AuthorizationService
   * （含 grants、confirm、grant 等）。B/C 级确认的唯一入口也在那边：
   * 没有从模型文本到这里的路径。
   */
  private async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (panel === RECEIPTS_PANEL) return invokeReceipts(this.receipts, method, args);
    if (panel === PROACTIVE_PANEL) {
      return invokeProactive(
        this.proactive,
        {
          assertWritable: () => {
            const blocked = this.writerBlocked('panel');
            if (blocked !== undefined) throw new Error(`主动联系操作被拒：${blocked}`);
          },
        },
        method,
        args,
      );
    }
    return this.authorization.invoke(
      {
        pack: () => this.mountedPack(),
        tools: () => this.panelTools(),
        moduleKeys: () => this.panelModuleKeys(),
        moduleDefaults: () => this.moduleDefaults(),
        assertWritable: () => {
          const blocked = this.writerBlocked('panel');
          if (blocked !== undefined) throw new Error(`授权操作被拒：${blocked}`);
        },
      },
      panel,
      method,
      args,
    );
  }

  /**
   * 模块开关的最终判定：设置文件里的显式值优先，其次是包面板声明的 default，
   * 都没有时启用。real.enabled 的 default: false 因此真正生效，而不只是文档。
   */
  private moduleEnabled(
    pack: LoadedPack,
    panelKey: string,
    defaults: ReadonlyMap<string, unknown> = panelDefaults(pack.files, pack.playbook.panel),
  ): boolean {
    const explicit = this.ledger.moduleSetting(pack.playbook.id, panelKey);
    if (explicit !== undefined) return explicit;
    return defaults.get(panelKey) !== false;
  }

  /** 当前包面板字段声明的默认值；包没挂载或没有 panel 时为空表。 */
  private moduleDefaults(): ReadonlyMap<string, unknown> {
    if (!this.packState.ok) return new Map();
    return panelDefaults(this.packState.pack.files, this.packState.pack.playbook.panel);
  }

  /**
   * 当前包模块声明过的面板键（enabledBy），去重并保持声明顺序。
   * 模块开关面板只列这些键：不把别的包的键写进本包设置。
   */
  private panelModuleKeys(): readonly string[] {
    if (!this.packState.ok) return [];
    const keys = this.packState.pack.modules.flatMap((module) =>
      module.enabledBy === undefined ? [] : [module.enabledBy],
    );
    return [...new Set(keys)];
  }

  /** 面板可见的已挂载工具：id、级别、说明与权限。 */
  private panelTools(): PanelTool[] {
    if (!this.packState.ok) return [];
    const pack = this.packState.pack;
    const tools: PanelTool[] = [];
    for (const module of pack.modules) {
      for (const binding of module.tools) {
        tools.push({
          moduleId: module.id,
          toolId: binding.id,
          level: this.levelOf(binding),
          description: this.implementations.get(binding.implementation)?.description ?? '实现未登记',
          permissions: binding.permissions,
        });
      }
    }
    return tools;
  }

  private packLamp(): WorldLamp {
    if (this.opts.cfg.activePack.trim() === '') {
      return { label: '包', state: 'offline', hint: '没有启用任何包' };
    }
    if (!this.packState.ok) return { label: '包', state: 'error', hint: this.packState.reason };
    return {
      label: '包',
      state: 'online',
      hint: `${this.packState.pack.playbook.id}@${this.packState.pack.playbook.version}`,
    };
  }

  /** 同 id 用户包被内置包挡住时的状态灯；没有遮挡时不显示。 */
  private shadowLamp(): WorldLamp | undefined {
    if (!this.packState.ok) return undefined;
    const shadowed = this.packState.pack.shadowed;
    if (shadowed === undefined) return undefined;
    return {
      label: '包覆盖',
      state: 'offline',
      hint: `${shadowed.reason}（被挡住的是 ${shadowed.dir}）`,
    };
  }

  private prefixLamp(): WorldLamp {
    const snapshot = this.prefix.get();
    if (snapshot.status === 'ok') {
      return { label: '前缀', state: 'online', hint: '静态前缀已就绪，本启用期内逐字节稳定' };
    }
    if (snapshot.status === 'stale') {
      return {
        label: '前缀',
        state: 'error',
        hint: `沿用上一份好前缀：${snapshot.reason ?? '当前包读取失败'}`,
      };
    }
    return { label: '前缀', state: 'offline', hint: snapshot.reason ?? '没有可注入的静态前缀' };
  }

  /** 主动联系的状态灯：判定在 proactiveView，这里只做映射。 */
  private proactiveLamp(): WorldLamp {
    const view = proactiveView(this.proactive.status());
    const state: WorldLamp['state'] =
      view.state === 'error' ? 'error' : view.state === 'ready' ? 'online' : 'offline';
    return { label: '主动联系', state, hint: view.hint };
  }

  /** 主动联系的徽标：与状态灯共用同一个 proactiveView 结论。 */
  private proactiveBadge(): { label: string; value: string | number; tone: 'on' | 'off' | 'plain' } {
    const view = proactiveView(this.proactive.status());
    return { label: '主动联系', value: view.badgeValue, tone: view.badgeTone };
  }

  /* ── 生命周期 ────────────────────────────────────────────────── */

  /** 断开宿主并作废旧附注：队列里还没渲染的项一律变成 null，各会话的当轮事实也一并失效。 */
  private detachHost(): void {
    this.notePump.detach();
    this.host = undefined;
    this.turns.clear();
  }

  async start(host: WorldHost): Promise<void> {
    // 重复调用先清掉旧定时器与旧附注；即使本次被写权拒绝，也不留悬挂的项。
    this.ticker.stop();
    this.detachHost();
    // preflight 与 start 各复读一次，不共用一次判断。
    const blocked = this.writerBlocked('start');
    if (blocked !== undefined) throw new Error(blocked);
    // 启用期从 start 开始：B 级范围与 B/C 的单调过期锚点都绑它；stop 后失效。
    this.enablement.begin(this.clock.wallNow(), this.clock.monotonicMs());
    this.host = host;
    // 新的启用期允许调度器发送；stop 时立刻收回。
    this.proactive.attach();
    // 新的启用期重新计持有者变化，不在第一轮 refresh 里误报「写权回到本世界」。
    this.lastHolder = undefined;
    // 首次挂载或游标回退只记基线：不追挂载前的历史，也不因回退长期不投递。
    this.establishBaseline(host);
    this.refresh();
    this.notePump.arm(host);
    this.ticker.start(() => this.refresh(), PACK_REFRESH_MS);
  }

  async stop(): Promise<void> {
    this.ticker.stop();
    // 先收回发送权，再断开宿主：在途 pump 的下一次检查不会再推送。
    this.proactive.detach();
    this.detachHost();
    // 启用期结束：B 级授权与 B/C 待确认请求不再有效（文件里的旧记录下次读入也不匹配）。
    const previous = this.enablement.id();
    this.enablement.end();
    if (previous !== undefined) {
      this.pending.tryVoidWhere(
        (request) => !LEVEL_POLICY[request.level].survivesRestart && request.enablementId === previous,
      );
    }
  }
}
