/**
 * 人味·重制壳：只对模型暴露 humanlike_list 与 humanlike_exec，这里只做编排。
 *
 * 本票的范围（#4）：
 * - 从数据目录读包，静态校验后挂载；未启用/校验失败不挂载。
 * - list 只列当前可用能力；exec 每次都重新校验会话、发言人、包版本、实现、参数与授权。
 * - A 级授权台账（内存 + 设置文件）与最小回执去重。
 * - 双写权只做最小检查：读不到旧世界启用位就 fail-closed；旧世界已启用则拒绝。
 *
 * 不在本票：turn_event 注入通道（#5）、三级授权与面板确认（#8）、完整回执（#10）。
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
import { planTurn } from 'humanlike-playbook-schema';
import type { ModuleManifest, SkipReason, ToolBinding, TurnFacts, TurnPlan } from 'humanlike-playbook-schema';
import { checkArgs } from './args.ts';
import { HUMANLIKE_REMAKE_CONFIG_GROUP, type HumanlikeRemakeSection } from './config.ts';
import { DATA_NAMESPACE, ENV_PROMPT_KEY, WORLD_ID } from './identity.ts';
import { AUTH_LEVEL, AuthorizationLedger } from './ledger.ts';
import { legacyWriteHolderReason, readLegacyEnableGate } from './legacy.ts';
import { loadPack, type LoadedPack, type PackLoadResult } from './loader.ts';
import { StaticPrefixCache } from './prefix.ts';
import { ReceiptStore } from './receipts.ts';
import { IMPLEMENTATIONS, ImplementationArgError, type RegisteredImplementation } from './registry.ts';
import { EXEC_TOOL_PARAMETERS, LIST_TOOL_PARAMETERS, TEXT } from './text.ts';
import { RefreshTicker } from './ticker.ts';
import { isRecord, messageOf } from './util.ts';

export const TOOL_LIST = 'humanlike_list';
export const TOOL_EXEC = 'humanlike_exec';

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PACK_REFRESH_MS = 5000;
const ENV_PREFIX_VAR = 'humanlike_static_prefix';

const SKIP_REASON_TEXT: Record<SkipReason, string> = {
  disabled: '已停用',
  unauthorized: '未授权',
  when_unmatched: '触发条件不满足',
  except_matched: '排除条件命中',
  unknown_trigger: '未知触发词',
  unknown_channel: '未知注入通道',
  conflict_lost: '冲突组未选中',
  duplicate_prompt: '提示词重复合并',
};

export interface HumanlikeRemakeOptions {
  readonly cfg: HumanlikeRemakeSection;
  readonly botDir: string;
  readonly dataDir: string;
  readonly packageDir: string;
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

/**
 * 发言人事实：确认才给 speaker_known，其余（含本票没有当轮事件通道）一律 speaker_unknown。
 * when 与 unless 读同一集合：unless: [speaker_unknown] 因此会正确排除，而不是 fail-open。
 */
function speakerTriggers(speakerKnown: boolean): ReadonlySet<string> {
  return new Set([speakerKnown ? 'speaker_known' : 'speaker_unknown']);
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
  private host: WorldHost | undefined;
  private packState: PackLoadResult;

  constructor(opts: HumanlikeRemakeOptions) {
    this.opts = opts;
    const dir = join(opts.dataDir, DATA_NAMESPACE);
    this.ledger = new AuthorizationLedger(join(dir, 'settings.json'));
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

  /** 定时与启动时重读；配置热改后下一轮生效。 */
  refresh(): void {
    this.ledger.refresh();
    this.packState = this.loadCurrentPack();
    this.refreshPrefix();
  }

  private refreshPrefix(): void {
    const activePack = this.opts.cfg.activePack.trim();
    this.prefix.refresh(activePack, this.packState, (pack) => this.renderStaticPrefix(pack));
  }

  /* ── 事实与挂载计划 ───────────────────────────────────────────── */

  /**
   * 本票的稳定事实：没有当轮事件通道（#5 才接），发言人无法确认。
   * disabledModules 来自设置文件的模块开关；unauthorizedModules 按工具授权判断
   * （有会话时按该会话，静态前缀没有会话时用「任一范围有过有效授权」）。
   */
  private factsFor(pack?: LoadedPack, sessionId?: string): TurnFacts {
    const triggers = speakerTriggers(false);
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

  private renderStaticPrefix(pack: LoadedPack): string {
    const plan = planTurn(pack.modules, this.factsFor(pack));
    const parts: string[] = [];
    if (pack.playbook.always !== undefined) {
      const always = pack.files.get(pack.playbook.always);
      if (always !== undefined && always.trim() !== '') parts.push(always.trim());
    }
    for (const mounted of plan.mounted) {
      if (!mounted.channels.includes('static_prefix')) continue;
      const module = pack.modules.find((item) => item.id === mounted.id);
      if (module === undefined) continue;
      const text = pack.files.get(module.prompt);
      if (text !== undefined && text.trim() !== '') parts.push(text.trim());
    }
    return parts.join('\n\n');
  }

  envPromptVars(): Record<string, string> | null {
    const snapshot = this.prefix.get();
    // 无包（或没有固定内容）时整段省略，不注入模板说明。
    return snapshot.text === '' ? null : { [ENV_PREFIX_VAR]: snapshot.text };
  }

  /* ── 可用性判定：list 与 exec 共用同一套判据 ─────────────────── */

  private checkAvailability(
    pack: LoadedPack,
    plan: TurnPlan,
    moduleId: string,
    toolId: string,
    sessionId: string,
  ): Availability {
    const module = pack.modules.find((item) => item.id === moduleId);
    if (module === undefined) return { ok: false, reason: `模块不存在：${moduleId}` };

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
    const session = sessionOf(ctx);
    if (!session.ok) return `当前没有可用能力：${session.reason}`;

    const blocked = legacyWriteHolderReason(readLegacyEnableGate(this.opts.botDir));
    if (blocked !== undefined) return `当前没有可用能力：${blocked}`;

    if (!this.packState.ok) return `未挂载任何包：${this.packState.reason}`;
    const pack = this.packState.pack;

    // 一次调用只刷新一次台账、只规划一次。
    this.ledger.refresh();
    const plan = planTurn(pack.modules, this.factsFor(pack, session.id));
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
    const header = `可用能力（包 ${pack.playbook.id}@${pack.playbook.version}，会话 ${session.id}）：`;
    return lines.length === 0 ? `${header}\n（没有可用能力）` : `${header}\n${lines.join('\n')}`;
  }

  private async exec(rawArgs: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    const reject = (reason: string): ToolOutcome => failed(`${TOOL_EXEC} 拒绝：${reason}`);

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

    const session = sessionOf(ctx);
    if (!session.ok) return reject(session.reason);

    // 一次调用只刷新一次台账、只规划一次，后面都用这份结果。
    this.ledger.refresh();
    const plan = planTurn(pack.modules, this.factsFor(pack, session.id));
    const availability = this.checkAvailability(pack, plan, moduleId, toolId, session.id);
    if (!availability.ok) return reject(availability.reason);

    const argsProblem = checkArgs(availability.binding, innerArgs);
    if (argsProblem !== undefined) return reject(`参数不合法：${argsProblem}`);

    const blocked = legacyWriteHolderReason(readLegacyEnableGate(this.opts.botDir));
    if (blocked !== undefined) return reject(`${blocked}；本世界暂不执行`);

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

    let text: string;
    try {
      const result = await availability.implementation.run(innerArgs, { host });
      text = result.text;
    } catch (error) {
      return reject(
        error instanceof ImplementationArgError
          ? `参数不合法：${error.message}`
          : `实现执行失败：${messageOf(error)}`,
      );
    }

    try {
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
    } catch (error) {
      return reject(`回执写入失败，结果未知，不重试：${messageOf(error)}`);
    }
    return { text };
  }

  /* ── WebUI ────────────────────────────────────────────────────── */

  webUi(language?: Language): WorldWebUiDecl {
    // 文案只有中文一份；保留参数以符合 World 接口。
    void language;
    return {
      label: TEXT.label,
      lamps: [this.packLamp(), this.prefixLamp()],
      badges: [
        {
          label: '包',
          value: this.packState.ok
            ? `${this.packState.pack.playbook.id}@${this.packState.pack.playbook.version}`
            : '未挂载',
          tone: this.packState.ok ? 'on' : 'off',
        },
        { label: '授权', value: this.ledger.count(), tone: 'plain' },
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

  async start(host: WorldHost): Promise<void> {
    // 重复调用先清掉旧定时器；即使本次被写权拒绝，也不留悬挂的定时器。
    this.ticker.stop();
    const blocked = legacyWriteHolderReason(readLegacyEnableGate(this.opts.botDir));
    if (blocked !== undefined) {
      this.host = undefined;
      throw new Error(blocked);
    }
    this.host = host;
    this.refresh();
    this.ticker.start(() => this.refresh(), PACK_REFRESH_MS);
  }

  async stop(): Promise<void> {
    this.ticker.stop();
    this.host = undefined;
  }
}
