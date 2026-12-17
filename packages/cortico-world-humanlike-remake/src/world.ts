/**
 * 人味·重制壳：只对模型暴露 humanlike_list 与 humanlike_exec，这里只做编排。
 *
 * 本包的范围（#4、#5；#6 修正多会话与会话范围）：
 * - 从数据目录读包，静态校验后挂载；未启用/校验失败不挂载。
 * - list 只列当前可用能力；exec 每次都重新校验会话、发言人、包版本、实现、参数与授权。
 * - A 级授权台账（内存 + 设置文件）与最小回执去重。
 * - 写权：preflight/start/每个写点前复读旧世界启用位；读不到就 fail-closed。
 *   只读时同时停写、停注入、停推事件，避免与旧世界双口风叠加。
 * - 三条注入通道：静态前缀开包时组装、当轮事件附注经 pushDeferred 随轮投递、
 *   工具详细内容随 exec 回执按需返回。动态内容绝不进系统前缀。
 * - 触发词可评估性：模块引用本轮无法评估的词时不挂载（fail-closed），不再让
 *   unless 永不命中；纯提示词包只用 always，不受影响。
 * - 当轮事实按会话分区：工具入口只取自己的那一份，不跨会话借用。
 *
 * 不在本票：三级授权与面板确认（#8）、完整回执（#10）。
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
import { SKIP_REASON_TEXT } from 'humanlike-playbook-schema';
import type { ModuleManifest, ToolBinding, TurnFacts, TurnPlan } from 'humanlike-playbook-schema';
import { checkArgs } from './args.ts';
import { channelTexts, promptTextOf } from './channels.ts';
import { HUMANLIKE_REMAKE_CONFIG_GROUP, type HumanlikeRemakeSection } from './config.ts';
import { DATA_NAMESPACE, ENV_PROMPT_KEY, WORLD_ID } from './identity.ts';
import { AUTH_LEVEL, AuthorizationLedger } from './ledger.ts';
import {
  holderText,
  readLegacyEnableGate,
  unknownResultText,
  writerBadge,
  writerGateOf,
  writerLamp,
  type ReadLegacyGate,
  type WriteHolder,
  type WritePhase,
  type WriterGate,
} from './writer.ts';
import { loadPack, type LoadedPack, type PackLoadResult } from './loader.ts';
import { TurnNotePump } from './note-pump.ts';
import { StaticPrefixCache } from './prefix.ts';
import { ReceiptStore } from './receipts.ts';
import { IMPLEMENTATIONS, ImplementationArgError, type RegisteredImplementation } from './registry.ts';
import { EXEC_TOOL_PARAMETERS, LIST_TOOL_PARAMETERS, TEXT } from './text.ts';
import { RefreshTicker } from './ticker.ts';
import {
  CONTEXT_FREE_TRIGGERS,
  CONTEXT_FREE_TRIGGER_TOKENS,
  TURN_SCAN_LIMIT,
  incomingEvents,
  latestCursorOf,
  planEvaluated,
  sessionKeyOf,
  turnContextsOf,
  turnNoteText,
} from './turn.ts';
import type { EvaluatedPlan, TurnContext, UnevaluableModule } from './turn.ts';
import { isRecord, messageOf } from './util.ts';

export const TOOL_LIST = 'humanlike_list';
export const TOOL_EXEC = 'humanlike_exec';

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PACK_REFRESH_MS = 5000;
const ENV_PREFIX_VAR = 'humanlike_static_prefix';

export interface HumanlikeRemakeOptions {
  readonly cfg: HumanlikeRemakeSection;
  readonly botDir: string;
  readonly dataDir: string;
  readonly packageDir: string;
  /**
   * @internal 测试缝：旧世界启用位读取器；缺省读 <botDir>/config.json。
   * 它额外收到复读阶段，测试据此在「检查通过之后、提交之前」翻转启用位；
   * 生产读取器忽略阶段参数，生产不传这个选项。
   */
  readonly readLegacyGate?: ReadLegacyGate;
}

/** 写点复读发现写权已不在本世界：不写，且不得重试。 */
class WriteBlocked extends Error {
  constructor(what: string, reason: string) {
    super(`${what}前复读写权：${reason}`);
    this.name = 'WriteBlocked';
  }
}

/* ── 小工具 ───────────────────────────────────────────────────────── */

const failed = (text: string): ToolOutcome => ({ text, failed: true });

type SessionCheck = { readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string };

/** 会话 id 取 ToolCallContext.role；A 级授权按它划范围。 */
function sessionOf(ctx: ToolCallContext): SessionCheck {
  const id = typeof ctx.role === 'string' ? ctx.role.trim() : '';
  return id === '' ? { ok: false, reason: '没有当前会话 id，无法确定授权范围' } : { ok: true, id };
}

const sessionScope = (sessionId: string): string => `session:${sessionId}`;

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
  | { readonly ok: false; readonly reason: string };

/* ── World ──────────────────────────────────────────────────────── */

export class HumanlikeRemakeWorld implements World {
  readonly id = WORLD_ID;

  private readonly opts: HumanlikeRemakeOptions;
  private readonly ledger: AuthorizationLedger;
  private readonly receipts: ReceiptStore;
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
  /**
   * 已执行但结果没落账的操作：键是「会话 + operationId」，值是去重键。
   * 调用方以同一 operationId 重试时只回人工核对，绝不再执行副作用。
   * 只在本次运行的内存里：失去写权时不能再落盘，重启后靠回执账本与人工核对。
   */
  private readonly unknownOperations = new Map<string, string>();
  /** 只读期间前缀不更新；恢复可写后在下一次取值时补刷新。 */
  private prefixSuspended = false;

  constructor(opts: HumanlikeRemakeOptions) {
    this.opts = opts;
    this.activePackId = opts.cfg.activePack.trim();
    const dir = join(opts.dataDir, DATA_NAMESPACE);
    this.ledger = new AuthorizationLedger(join(dir, 'settings.json'), () => this.writerBlocked('ledger'));
    this.receipts = new ReceiptStore(join(dir, 'receipts.json'));
    this.packState = this.loadCurrentPack();
    this.refreshPrefix();
  }

  private loadCurrentPack(): PackLoadResult {
    return loadPack({
      dataDir: this.opts.dataDir,
      packsRoot: this.opts.cfg.packsRoot,
      activePack: this.opts.cfg.activePack,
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
    this.refreshPrefix();
    this.refreshWriter();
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
   * （有会话时按该会话，没有会话时用「任一范围有过有效授权」）。
   */
  private factsFor(
    pack?: LoadedPack,
    sessionId?: string,
    triggers: ReadonlySet<string> = CONTEXT_FREE_TRIGGERS,
  ): TurnFacts {
    if (pack === undefined) return { triggers };

    const disabledModules = new Set<string>();
    const unauthorizedModules = new Set<string>();
    for (const module of pack.modules) {
      if (module.enabledBy !== undefined && this.ledger.isModuleDisabled(module.enabledBy)) {
        disabledModules.add(module.id);
      }
      if (module.tools.length === 0) continue;
      const authorized = module.tools.some((tool) => this.toolAuthorized(pack, tool, sessionId));
      if (!authorized) unauthorizedModules.add(module.id);
    }
    return { triggers, disabledModules, unauthorizedModules };
  }

  private toolAuthorized(pack: LoadedPack, tool: ToolBinding, sessionId?: string): boolean {
    return sessionId === undefined
      ? this.ledger.hasAnyValidGrant(pack.playbook.id, pack.playbook.version, tool.id)
      : this.ledger.isAuthorized({
          packId: pack.playbook.id,
          packVersion: pack.playbook.version,
          toolId: tool.id,
          scope: sessionScope(sessionId),
          level: AUTH_LEVEL,
        });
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
    sessionId: string,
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

    if (!plan.mounted.some((item) => item.id === module.id)) {
      const skipped = plan.skipped.find((item) => item.id === module.id);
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

    const binding = module.tools.find((item) => item.id === toolId);
    if (binding === undefined) return { ok: false, reason: `模块 ${moduleId} 没有工具 ${toolId}` };
    const implementation = IMPLEMENTATIONS.get(binding.implementation);
    if (implementation === undefined) return { ok: false, reason: `实现未登记：${binding.implementation}` };
    if (!this.toolAuthorized(pack, binding, sessionId)) {
      return {
        ok: false,
        reason: `未授权：${binding.id}（A 级，范围 ${sessionScope(sessionId)}）`,
      };
    }
    return { ok: true, pack, module, binding, implementation };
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
    const lines: string[] = [];
    for (const mounted of plan.mounted) {
      const module = pack.modules.find((item) => item.id === mounted.id);
      if (module === undefined) continue;
      // 纯提示词模块没有工具，也要列出来。
      lines.push(`- ${module.id}：模块（通道：${module.inject.join('、')}）`);
      for (const binding of module.tools) {
        if (!this.toolAuthorized(pack, binding, session.id)) continue;
        const implementation = IMPLEMENTATIONS.get(binding.implementation);
        const permissions = binding.permissions.length > 0 ? binding.permissions.join('、') : '无';
        lines.push(
          `- ${module.id}/${binding.id}（${binding.implementation}）：${implementation?.description ?? '实现未登记'} 权限：${permissions}`,
        );
      }
    }
    // 不可评估的模块不挂载，但要在目录里说清原因，不静默消失。
    for (const item of unevaluable) {
      lines.push(`- ${item.id}：未挂载（引用了本次无法评估的触发词：${item.tokens.join('、')}）`);
    }
    const header = `可用能力（包 ${pack.playbook.id}@${pack.playbook.version}，会话 ${session.id}）：`;
    return lines.length === 0 ? `${header}\n（没有可用能力）` : `${header}\n${lines.join('\n')}`;
  }

  private async exec(rawArgs: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    const reject = (reason: string): ToolOutcome => failed(`${TOOL_EXEC} 拒绝：${reason}`);

    // 入口顺序与 list 一致：写权 → 会话 → 包。只读时连包 id、版本与挂载原因都不回显。
    const entryBlock = this.writerBlocked('entry');
    if (entryBlock !== undefined) return reject(entryBlock);

    const session = sessionOf(ctx);
    if (!session.ok) return reject(session.reason);

    if (!this.packState.ok) return reject(`包未挂载：${this.packState.reason}`);
    const pack = this.packState.pack;

    const operationId = rawArgs['operationId'];
    if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId)) {
      return reject('operationId 必须是 1–128 位字母、数字或 . _ : -');
    }
    const packVersion = rawArgs['packVersion'];
    if (typeof packVersion !== 'string') return reject('packVersion 必须是字符串');
    if (packVersion !== pack.playbook.version) {
      return reject(`包版本不匹配：调用方 ${packVersion}，当前挂载 ${pack.playbook.id}@${pack.playbook.version}`);
    }
    const moduleId = rawArgs['moduleId'];
    if (typeof moduleId !== 'string' || moduleId === '') return reject('moduleId 必须是非空字符串');
    const toolId = rawArgs['toolId'];
    if (typeof toolId !== 'string' || toolId === '') return reject('toolId 必须是非空字符串');
    const rawInner = rawArgs['args'];
    if (rawInner !== undefined && !isRecord(rawInner)) return reject('args 必须是对象');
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
    const availability = this.checkAvailability(pack, plan, unevaluable, moduleId, toolId, session.id);
    if (!availability.ok) return reject(availability.reason);

    const argsProblem = checkArgs(availability.binding, innerArgs);
    if (argsProblem !== undefined) return reject(`参数不合法：${argsProblem}`);

    if (this.host === undefined) return reject('World 尚未启动（start 未完成）');
    const host = this.host;

    const dedupeKey = createHash('sha256')
      .update(
        canonicalJson([
          pack.playbook.id,
          pack.playbook.version,
          moduleId,
          toolId,
          sessionScope(session.id),
          innerArgs,
        ]),
      )
      .digest('hex');

    const existing = this.receipts.get(session.id, operationId);
    // 回执读不了就无法确认是否重复：拒绝执行，宁可这次不做，也不重复副作用。
    const receiptError = this.receipts.error();
    if (receiptError !== undefined) {
      return reject(`回执账本不可用，无法确认是否重复：${receiptError}`);
    }
    if (existing !== undefined) {
      if (existing.dedupeKey !== dedupeKey) {
        return reject(`operationId ${operationId} 已用于另一次调用（去重键不同），拒绝执行`);
      }
      return { text: existing.text };
    }

    // 上一次执行了、结果却没落账：同一 operationId 只回人工核对，绝不再执行副作用。
    const operationKey = `${session.id}\u0000${operationId}`;
    const unknown = this.unknownOperations.get(operationKey);
    if (unknown !== undefined) {
      if (unknown !== dedupeKey) {
        return reject(`operationId ${operationId} 已用于另一次调用（去重键不同），拒绝执行`);
      }
      return failed(
        `${TOOL_EXEC}：上一次调用结果未知（工具已执行，未落回执）。同一 operationId 不再执行副作用，请先人工核对。`,
      );
    }

    // 实现调用前复读：从上面的检查到这里，旧世界可能刚被启用。
    try {
      this.assertWriter('执行工具', 'before-implementation');
    } catch (error) {
      if (error instanceof WriteBlocked) return reject(error.message);
      throw error;
    }

    let text: string;
    try {
      const result = await availability.implementation.run(innerArgs, {
        host,
        sessionId: session.id,
        senderKeys: turn?.senderKeys ?? new Set<string>(),
        // 只读历史时排除本批来信：提问里出现词本身不算词条。
        ...(turn === undefined ? {} : { beforeCursor: turn.fromCursor }),
      });
      // tool_receipt 通道按需返回：模块声明了它，详细说明就随这次回执一起给出。
      const detail = availability.module.inject.includes('tool_receipt')
        ? promptTextOf(availability.pack.files, availability.module.prompt)
        : undefined;
      text = detail === undefined ? result.text : `${detail}\n\n${result.text}`;
    } catch (error) {
      return reject(
        error instanceof ImplementationArgError
          ? `参数不合法：${error.message}`
          : `实现执行失败：${messageOf(error)}`,
      );
    }

    // 回执写是本次调用的最后一个写点，也走同一条写点入口。写权在落盘前被切走时
    // 中止并记「结果未知」：不回滚、不重试；同一 operationId 的重试被去重标记挡住。
    try {
      this.writeThrough('写回执', 'before-receipt', () => {
        this.receipts.put({
          sessionId: session.id,
          operationId,
          dedupeKey,
          createdAt: new Date().toISOString(),
          packId: pack.playbook.id,
          packVersion: pack.playbook.version,
          moduleId,
          toolId,
          text,
        });
      });
    } catch (error) {
      this.unknownOperations.set(operationKey, dedupeKey);
      const reason = error instanceof WriteBlocked ? error.message : `回执写入失败（${messageOf(error)}）`;
      return failed(`${TOOL_EXEC}：${unknownResultText(reason)}`);
    }
    return { text };
  }

  /* ── WebUI ────────────────────────────────────────────────────── */

  webUi(language?: Language): WorldWebUiDecl {
    // 文案只有中文一份；保留参数以符合 World 接口。
    void language;
    // 面板每次请求都复读启用位：持有者与只读原因要显示当下的状态。
    const gate = this.writerGate('panel');
    return {
      label: TEXT.label,
      lamps: [this.packLamp(), this.prefixLamp(), writerLamp(gate)],
      badges: [
        {
          label: '包',
          value: this.packState.ok
            ? `${this.packState.pack.playbook.id}@${this.packState.pack.playbook.version}`
            : '未挂载',
          tone: this.packState.ok ? 'on' : 'off',
        },
        { label: '授权', value: this.ledger.count(), tone: 'plain' },
        writerBadge(gate),
      ],
      // 没有浏览器端产物（cortico.webUiClient）时不声明 panels/invoke，避免平台警告。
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
    this.host = host;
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
    this.detachHost();
  }
}
