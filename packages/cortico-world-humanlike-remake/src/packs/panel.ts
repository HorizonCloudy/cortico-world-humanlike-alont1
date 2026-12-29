/**
 * 包管理面板（#67）：列表、选包、四源导入、替换与卸载。
 *
 * 边界：
 * - 面板只是 PackManager 安装与卸载流程的 RPC 外壳：校验、签名/信任、权限差异、
 *   一次性令牌与安装事务仍在 manager.ts；本文件不另写一套判定。
 * - 每个写方法在写点前复读写权闸（ports.writeBlocked），只读时拒绝并说明；
 *   包/模块停用判据由 ports.moduleBlocked 提供，与挂载计划同一份。
 * - 切包由宿主持久化。卸载当前包先清空选择，回收运行态后再删目录；授权、
 *   回执、替换台账等包档案一律不删，预览里逐项写明。
 * - 网址导入的 B 级授权由入口（World）用同一套授权服务与台账完成；本文件不画
 *   「已授权」，只消费入口给出的判定结果。
 * - 不 import 包内代码，不执行包内代码，不摸全局 fetch。
 */
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BUILTIN_TEMPLATE_KINDS,
  ISOLATION_OPTIONS,
  PACK_ID_PATTERN,
  isIsolationLevel,
  parseTemplateRef,
  validatePack,
  type ImplementationInfo,
  type IsolationLevel,
  type ModuleManifest,
  type TemplateDeclaration,
} from 'humanlike-playbook-schema';
import type { Clock } from '../clock.ts';
import { SYSTEM_CLOCK } from '../clock.ts';
import { grantMigrationLines } from '../authorization/migration.ts';
import { MODULE_REGISTRY, IMPLEMENTATION_INFOS } from '../registry.ts';
import { TOKEN_TTL_MS, byCodePoints, isRecord, messageOf } from '../util.ts';
import { DATA_NAMESPACE } from '../identity.ts';
import {
  builtinPacksRoot,
  isInsideRoot,
  locatePack,
  readPackDirectory,
  realOrUndefined,
} from '../loader.ts';
import type { LoadedPack, PackOrigin } from '../loader.ts';
import type { PackImportSource } from './import.ts';
import type { PackManager, PackProposal } from './manager.ts';
import { fingerprintFiles } from './fingerprint.ts';
import { readOverrides } from './overrides.ts';
import {
  activeVersion,
  readTemplateRegistry,
  templateCandidates,
  withTemplatePin,
  withTemplateVersion,
  withoutTemplatePin,
  withoutTemplateVersion,
  writeTemplateRegistry,
  type TemplateCandidate,
  type TemplateRegistry,
} from './templates.ts';
import {
  packStorageBytes,
  type MountedPacks,
  type MountSlot,
} from './mounts.ts';

/** 包管理面板 id；world.ts 的面板声明与浏览器端产物共用。 */
export const PACKS_PANEL = 'packs';

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

/* ── 端口 ───────────────────────────────────────────────────────── */

/** 网址导入的 B 级授权结果：未授权时带上已登记的待确认请求 id（如果有）。 */
export type UrlImportAuthorization =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly requestId?: string };

/**
 * 面板依赖的壳能力。全部由 World 注入；本文件不自己读配置、不自己判写权。
 */
export interface PacksPanelPorts {
  readonly dataDir: string;
  readonly packageDir: string;
  /** 用户包根（已按数据目录解析）；传函数就每次现读（配置段热改）。 */
  readonly packsRoot: string | (() => string);
  readonly manager: PackManager;
  readonly activePack: () => string;
  readonly storedPack: () => string;
  readonly clearForUninstall: () => void;
  readonly selectionHint: () => string | undefined;
  readonly mounts: () => MountedPacks;
  readonly selectPack: (id: string) => void;
  readonly refresh: () => void;
  /** 磁盘上真正生效的当前包与配置段摘要；读不回来给 undefined（135-01 / 135-02）。 */
  readonly diskSelection: () => { pack: string; digest: string } | undefined;
  /** 复核磁盘上的启动基线文件是否仍然有效；无效返回拒绝原因（135-02）。 */
  readonly verifyBaseline?: () => string | undefined;
  /** 选包前用真实加载逻辑核对目标能否挂载；不能挂载返回原因（135-07）。 */
  readonly packMountProblem?: (id: string) => string | undefined;
  /** 旧组合档是否落在待删包目录里；在就返回它的真实路径（135-03）。 */
  readonly legacyInPackDir?: (dir: string) => string | undefined;
  /** 安装/升级已落盘并刷新完：把确认过的授权迁移计划交给入口，报告不被空计划盖掉。 */
  readonly onApplied?: (proposal: PackProposal) => void;
  /** 卸载删掉包目录后通知入口：包根哈希变了，启动基线要跟着记一笔。 */
  readonly onUninstalled?: () => void;
  /** 写权闸：返回原因即拒绝写。 */
  readonly writeBlocked: () => string | undefined;
  /** 网址导入的 B 级授权：由入口用授权服务与台账判定/登记。 */
  readonly authorizeUrlImport: (url: string) => UrlImportAuthorization;
  /** 私人原话核对：缺省时网址导入 fail-closed（PackManager 自己拒绝）。 */
  readonly privateLeakCheck?: (text: string) => string | undefined;
  /** 与挂载计划同一份停用判据；只读查询用。 */
  readonly moduleBlocked?: (pack: LoadedPack, module: ModuleManifest) => string | undefined;
  /** @internal 测试缝：实现目录；缺省用壳的预审实现。 */
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>;
  /** @internal 测试缝：时间来源。 */
  readonly clock?: Clock;
}

/* ── 小工具 ─────────────────────────────────────────────────────── */

const nowOf = (clock: Clock): number => clock.wallNow().getTime();

const isoOf = (ms: number): string => new Date(ms).toISOString();

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${key} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalBoolean(input: Record<string, unknown>, key: string): boolean {
  const value = input[key];
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(`${key} 必须是布尔值`);
  return value;
}

/** 一次性预览令牌：缺了就明确说「先预览」，不是泛泛的参数错误。 */
function requireToken(input: Record<string, unknown>, method: string): string {
  const value = input['token'];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${method} 缺少预览令牌：请先预览`);
  }
  return value.trim();
}

/** 只接受恰好一个对象参数，且键集合完全一致：多余字段一律拒绝。 */
function singleObject(
  args: readonly unknown[],
  allowed: readonly string[],
  method: string,
): Record<string, unknown> {
  if (args.length !== 1 || !isRecord(args[0])) {
    throw new Error(`${method} 只接受一个对象参数`);
  }
  const input = args[0];
  const extra = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new Error(`${method} 不接受字段：${extra.join('、')}`);
  return input;
}

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/** 只绑定该版号的声明、已有版和钉版，别的模板变化不让当前预览作废。 */
function templatePreviewId(candidate: TemplateCandidate, registry: TemplateRegistry): string {
  return digestOf(JSON.stringify([
    candidate.ref, candidate.version, candidate.fingerprint,
    candidate.existing.map(({ fingerprint, version, registeredAt }) => [fingerprint, version, registeredAt]),
    registry.pins[candidate.ref] ?? null,
  ]));
}

function directoryNames(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(byCodePoints);
  } catch {
    return [];
  }
}

/* ── 包清单 ────────────────────────────────────────────────────── */

interface PackSide {
  readonly installed: boolean;
  readonly dir: string;
  readonly version: string | null;
  readonly error: string | null;
  /** 校验通过时的模块（只读摘要用）。 */
  readonly modules?: readonly ModuleManifest[];
}

interface PackSummaryView {
  readonly modules: number;
  readonly tools: number;
  readonly panelItems: number;
  readonly storageBytes: number;
  readonly retentionDays: number | null;
  readonly blockedModules: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

interface PackListEntry {
  readonly id: string;
  readonly version: string | null;
  readonly builtin: { readonly version: string | null; readonly dir: string } | null;
  readonly user: { readonly version: string | null; readonly dir: string } | null;
  readonly effectiveOrigin: PackOrigin | 'none';
  readonly replaced: boolean;
  readonly shadowed: { readonly dir: string; readonly reason: string } | null;
  readonly selected: boolean;
  readonly mount: {
    readonly role: 'primary';
    readonly status: string;
    readonly reason: string | null;
    readonly droppedModules: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
  } | null;
  /** 最近一次观察到的错误（挂载/读取/校验；不是持久日志）。 */
  readonly recentError: string | null;
  readonly summary: PackSummaryView | null;
}

function panelItemsOf(packId: string, modules: readonly ModuleManifest[]): number {
  const keys = new Set<string>();
  for (const module of modules) {
    const registration = MODULE_REGISTRY.get(module.id);
    if (registration === undefined || registration.packId !== packId) {
      if (module.enabledBy !== undefined) keys.add(module.enabledBy);
      continue;
    }
    if (registration.panelId !== undefined) keys.add(registration.panelId);
    if (registration.switchKey !== undefined) keys.add(registration.switchKey);
    for (const key of registration.panelKeys ?? []) keys.add(key);
  }
  return keys.size;
}

function retentionDaysOf(modules: readonly ModuleManifest[]): number | null {
  let max: number | null = null;
  const note = (value: number | undefined): void => {
    if (value === undefined) return;
    max = max === null ? value : Math.max(max, value);
  };
  for (const module of modules) {
    for (const declaration of module.state ?? []) note(declaration.retentionDays);
    for (const collection of module.collections ?? []) note(collection.retentionDays);
  }
  return max;
}

interface ProposalEntry {
  readonly proposal: PackProposal;
  readonly expiresAt: number;
}

interface UninstallEntry {
  readonly expiresAt: number;
  readonly packId: string;
  readonly version: string | null;
  readonly dir: string;
  readonly fingerprint: string;
  readonly activePack: string;
  /** 预览时磁盘配置段的摘要：确认与删除前都要再读一次（135-01）。 */
  readonly diskDigest: string;
  readonly changed: boolean;
  readonly keeps: readonly string[];
}

/** 包管理面板的方法。分派在 PacksPanel.invoke，名单与它一一对应。 */
export const PACKS_PANEL_METHODS = [
  'list',
  'selectPack',
  'importPlan',
  'importApply',
  'importCancel',
  'uninstallPlan',
  'uninstallApply',
  // 模板版柜：只读认版 + 登记 / 撤销 / 钉版。既有方法名与参数形状一个都没改。
  'templates',
  'templateRegister',
  'templateRevoke',
  'templatePin',
] as const;

export class PacksPanel {
  private readonly ports: PacksPanelPorts;
  private readonly clock: Clock;
  /** 导入提案：令牌是 PackManager 发出的一次性 nonce；只在本进程内存里。 */
  private readonly proposals = new Map<string, ProposalEntry>();
  /** 卸载预览绑定当前选择与包内容。 */
  private readonly uninstallPreviews = new Map<string, UninstallEntry>();

  constructor(ports: PacksPanelPorts) {
    this.ports = ports;
    this.clock = ports.clock ?? SYSTEM_CLOCK;
  }

  private now(): number {
    return nowOf(this.clock);
  }

  private implementations(): ReadonlyMap<string, ImplementationInfo> {
    return this.ports.implementations ?? IMPLEMENTATION_INFOS;
  }

  /** 用户包根现读：热改 packsRoot 后面板与 World 必须看同一个根。 */
  private userRoot(): string {
    const root = this.ports.packsRoot;
    return typeof root === 'function' ? root() : root;
  }

  private builtinRoot(): string {
    return builtinPacksRoot(this.ports.packageDir);
  }

  private prune(): void {
    const now = this.now();
    for (const map of [this.proposals, this.uninstallPreviews]) {
      for (const [token, entry] of map) {
        if (entry.expiresAt <= now) map.delete(token);
      }
    }
  }

  /* ── 分派 ─────────────────────────────────────────────────────── */

  invoke(method: string, args: readonly unknown[]): unknown {
    switch (method) {
      case 'list':
        return this.list(args);
      case 'selectPack': return this.selectPack(args);
      case 'importPlan':
        return this.importPlan(args);
      case 'importApply':
        return this.importApply(args);
      case 'importCancel':
        return this.importCancel(args);
      case 'uninstallPlan':
        return this.uninstallPlan(args);
      case 'uninstallApply':
        return this.uninstallApply(args);
      case 'templates':
        return this.templates(args);
      case 'templateRegister':
        return this.templateRegister(args);
      case 'templateRevoke':
        return this.templateRevoke(args);
      case 'templatePin':
        return this.templatePin(args);
      default:
        throw new Error(`未知的包管理面板方法：${method}`);
    }
  }

  /* ── 列表 ─────────────────────────────────────────────────────── */

  private list(args: readonly unknown[]): unknown {
    const window = listWindow(args);
    const ids = this.installedIds();
    const packs = ids
      .slice(window.offset, window.offset + window.limit)
      .map((id) => this.describePack(id));
    return {
      total: ids.length,
      offset: window.offset,
      limit: window.limit,
      packs,
      activePack: this.ports.activePack(),
      hint: this.ports.selectionHint() ?? (this.ports.activePack() ? null : '请选择一个包'),
      blockedReason: this.ports.writeBlocked() ?? null,
    };
  }

  /**
   * 卸载只能删包根下的一个子目录：根自己、壳命名空间或它的祖先都不是包。
   * 包根被配歪时（'.' 或 'humanlike-remake'）这道闸兜底，不让 rmSync 碰到台账与状态。
   */
  private uninstallDirProblem(dir: string): string | undefined {
    const rootReal = realOrUndefined(this.userRoot());
    const dirReal = realOrUndefined(dir);
    if (rootReal === undefined || dirReal === undefined) return `包目录不可读：${dir}`;
    if (!isInsideRoot(rootReal, dirReal)) return `包目录不在包根内，拒绝删除：${dir}`;
    if (isInsideRoot(dirReal, rootReal) && isInsideRoot(rootReal, dirReal)) {
      return `包目录就是包根本身，拒绝删除：${dir}`;
    }
    const namespace = resolve(this.ports.dataDir, DATA_NAMESPACE);
    if (isInsideRoot(dirReal, namespace)) {
      return `包目录压到了壳自己的数据目录上，拒绝删除：${dir}`;
    }
    return undefined;
  }

  private installedIds(): string[] {
    const ids = new Set<string>();
    for (const root of [this.builtinRoot(), this.userRoot()]) {
      for (const name of directoryNames(root)) {
        if (PACK_ID_PATTERN.test(name)) ids.add(name);
      }
    }
    return [...ids].sort(byCodePoints);
  }

  private inspectSide(dir: string, expectedId: string): PackSide {
    const real = realOrUndefined(dir);
    if (real === undefined) return { installed: false, dir, version: null, error: null };
    try {
      const files = readPackDirectory(real);
      const validation = validatePack({ files }, { implementations: this.implementations() });
      if (!validation.ok) {
        return {
          installed: true,
          dir: real,
          version: null,
          error: `包 ${expectedId} 校验失败（${validation.issues.length} 处）：${validation.issues
            .map((issue) => issue.code)
            .join('、')}`,
        };
      }
      if (validation.playbook.id !== expectedId) {
        return {
          installed: true,
          dir: real,
          version: validation.playbook.version,
          error: `包目录 ${expectedId} 里的清单 id 是 ${validation.playbook.id}，与目录名不一致`,
        };
      }
      return {
        installed: true,
        dir: real,
        version: validation.playbook.version,
        error: null,
        modules: validation.modules,
      };
    } catch (error) {
      return { installed: true, dir, version: null, error: `包不可读：${messageOf(error)}` };
    }
  }

  private describePack(id: string): PackListEntry {
    const builtin = this.inspectSide(join(this.builtinRoot(), id), id);
    const user = this.inspectSide(join(this.userRoot(), id), id);

    let effectiveOrigin: PackOrigin | 'none' = 'none';
    let shadowed: { dir: string; reason: string } | null = null;
    let locationError: string | null = null;
    try {
      const located = locatePack({
        dataDir: this.ports.dataDir,
        packsRoot: this.userRoot(),
        activePack: id,
        builtinPacksRoot: this.builtinRoot(),
        implementations: this.implementations(),
      });
      if (located.ok) {
        effectiveOrigin = located.location.origin;
        shadowed = located.location.shadowed ?? null;
      } else if (located.code !== 'missing') {
        locationError = located.reason;
      }
    } catch (error) {
      locationError = messageOf(error);
    }

    const mounts = this.ports.mounts();
    const slot: MountSlot | undefined = mounts.slots.find((item) => item.packId === id);
    const mounted = mounts.byId(id);
    const overrides = readOverrides(this.ports.dataDir);

    const modules = mounted?.modules ?? (effectiveOrigin === 'user' ? user.modules : builtin.modules);
    const summary: PackSummaryView | null =
      modules === undefined
        ? null
        : {
            modules: modules.length,
            tools: modules.reduce((total, module) => total + module.tools.length, 0),
            panelItems: panelItemsOf(id, modules),
            storageBytes: packStorageBytes(this.ports.dataDir, id),
            retentionDays: retentionDaysOf(modules),
            blockedModules:
              mounted === undefined
                ? []
                : modules.flatMap((module) => {
                    const reason = this.ports.moduleBlocked?.(mounted, module);
                    return reason === undefined ? [] : [{ id: module.id, reason }];
                  }),
          };

    const version =
      mounted?.playbook.version ??
      (effectiveOrigin === 'user' ? user.version : effectiveOrigin === 'builtin' ? builtin.version : null);

    return {
      id,
      version,
      builtin: builtin.installed ? { version: builtin.version, dir: builtin.dir } : null,
      user: user.installed ? { version: user.version, dir: user.dir } : null,
      effectiveOrigin,
      replaced:
        effectiveOrigin === 'user' &&
        builtin.installed &&
        overrides.overrides[id] !== undefined,
      shadowed,
      selected: this.ports.activePack() === id,
      mount:
        slot === undefined
          ? null
          : {
              role: slot.role,
              status: slot.status,
              reason: slot.reason ?? null,
              droppedModules: slot.droppedModules.map((item) => ({ ...item })),
            },
      recentError:
        slot !== undefined && slot.status === 'failed'
          ? (slot.reason ?? '原因未知')
          : (locationError ?? user.error ?? builtin.error ?? null),
      summary,
    };
  }

  private requireWritable(what: string): void {
    const blocked = this.ports.writeBlocked();
    if (blocked !== undefined) throw new Error(`${what}被拒：${blocked}`);
  }

  private requireInstalled(packId: string): void {
    const located = locatePack({
      dataDir: this.ports.dataDir,
      packsRoot: this.userRoot(),
      activePack: packId,
      builtinPacksRoot: this.builtinRoot(),
      implementations: this.implementations(),
    });
    if (!located.ok) throw new Error(`包不可用：${packId}（${located.reason}）`);
  }

  private selectPack(args: readonly unknown[]): unknown {
    const packId = requireString(singleObject(args, ['packId'], 'selectPack'), 'packId');
    this.requireWritable('选择包');
    this.requireInstalled(packId);
    // 能定位不等于能挂载：先用真实加载逻辑核对，别把当前可用的包换成一个空挂载（135-07）。
    const problem = this.ports.packMountProblem?.(packId);
    if (problem !== undefined) {
      throw new Error(`选择包被拒：${packId} 无法挂载（${problem}）。当前选择未改变。`);
    }
    this.ports.selectPack(packId);
    this.ports.refresh();
    const slot = this.ports.mounts().slots.find((item) => item.packId === packId);
    return {
      activePack: this.ports.activePack(),
      mounted: slot !== undefined && slot.status === 'mounted',
      mountReason: slot?.reason ?? null,
    };
  }

  /* ── 导入与替换 ───────────────────────────────────────────────── */

  private async importPlan(args: readonly unknown[]): Promise<unknown> {
    const input = singleObject(args, ['source', 'replaceBuiltin', 'acceptNewKey'], 'importPlan');
    const source = parseImportSource(input['source']);
    const replaceBuiltin = optionalBoolean(input, 'replaceBuiltin');
    const acceptNewKey = optionalBoolean(input, 'acceptNewKey');

    if (source.kind === 'url') {
      const authorization = this.ports.authorizeUrlImport(source.url);
      if (!authorization.ok) {
        return {
          ok: false,
          code: 'unauthorized',
          reason: authorization.reason,
          ...(authorization.requestId === undefined ? {} : { requestId: authorization.requestId }),
        };
      }
    }

    const plan = await this.ports.manager.planImport(source, {
      ...(replaceBuiltin ? { replaceBuiltin: true } : {}),
      ...(acceptNewKey ? { acceptNewKey: true } : {}),
    });
    if (!plan.ok) {
      return {
        ok: false,
        code: plan.code,
        reason: plan.reason,
        issues: plan.issues ?? [],
        replaceBuiltinRequired: plan.code === 'same-id-builtin',
      };
    }
    const proposal = plan.proposal;
    this.prune();
    const expiresAt = this.now() + TOKEN_TTL_MS;
    this.proposals.set(proposal.confirmToken, { proposal, expiresAt });
    return { ok: true, preview: this.proposalView(proposal, expiresAt) };
  }

  private proposalView(proposal: PackProposal, expiresAt: number): Record<string, unknown> {
    return {
      token: proposal.confirmToken,
      expiresAt: isoOf(expiresAt),
      action: proposal.action,
      id: proposal.id,
      version: proposal.incoming.version,
      source: proposal.source,
      current:
        proposal.current === undefined
          ? null
          : {
              id: proposal.current.id,
              version: proposal.current.version,
              origin: proposal.current.origin,
            },
      meta: proposal.meta ?? null,
      permissionDiff: proposal.permissionDiff,
      grantMigration: {
        mode: proposal.grantMigration.mode,
        lines: grantMigrationLines(proposal.grantMigration),
      },
      review:
        proposal.review === undefined
          ? null
          : {
              signature: proposal.review.signature,
              trust: proposal.review.trust,
              publicKey: proposal.review.publicKey ?? null,
              codeFiles: proposal.review.codeFiles,
              scriptFiles: proposal.review.scriptFiles,
              uiFiles: proposal.review.uiFiles,
              isolation: proposal.review.isolation === undefined
                ? null
                : { ...proposal.review.isolation, options: ISOLATION_OPTIONS },
              previewText: proposal.review.previewText,
            },
      summary: proposal.summary,
      lines: proposal.lines,
    };
  }

  private importApply(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['token', 'isolation', 'packId'], 'importApply');
    const token = requireToken(input, 'importApply');
    const isolation = input['isolation'];
    if (isolation !== undefined && !isIsolationLevel(isolation)) {
      throw new Error('isolation 只能是 worker / subprocess / block');
    }
    const entry = this.proposals.get(token);
    this.proposals.delete(token);
    if (entry === undefined) {
      return { ok: false, reason: '确认令牌无效或已使用：请重新预览' };
    }
    if (input['packId'] !== undefined && input['packId'] !== entry.proposal.id) {
      return { ok: false, reason: '确认的包与预览不一致，请重新预览' };
    }
    if (entry.expiresAt <= this.now()) {
      return { ok: false, reason: '确认令牌已过期：请重新预览' };
    }
    const blocked = this.ports.writeBlocked();
    if (blocked !== undefined) {
      return { ok: false, reason: `安装包被拒：${blocked}（未做任何改动）` };
    }
    const result = this.ports.manager.apply(
      entry.proposal,
      token,
      isolation === undefined ? {} : { isolation: isolation as IsolationLevel },
    );
    if (result.ok) {
      this.ports.refresh();
      this.ports.onApplied?.(entry.proposal);
    }
    return result;
  }

  private importCancel(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['token'], 'importCancel');
    const token = requireToken(input, 'importCancel');
    return { cancelled: this.proposals.delete(token) };
  }

  /* ── 模板版柜 ─────────────────────────────────────────────────── */

  /**
   * 读一个包的模板声明。只读目录 + 静态校验，不 import 也不执行包内任何内容。
   * 包读不到或校验不过就带回原因，不猜它有哪些版。
   */
  private declarationsOf(packId: string): {
    readonly packId: string;
    readonly declarations: readonly TemplateDeclaration[];
    readonly error: string | null;
  } {
    const located = locatePack({
      dataDir: this.ports.dataDir,
      packsRoot: this.userRoot(),
      activePack: packId,
      builtinPacksRoot: this.builtinRoot(),
      implementations: this.implementations(),
    });
    if (!located.ok) {
      return { packId, declarations: [], error: `包不可用：${packId}（${located.reason}）` };
    }
    try {
      const validation = validatePack(
        { files: readPackDirectory(located.location.dir) },
        { implementations: this.implementations() },
      );
      if (!validation.ok) {
        return {
          packId,
          declarations: [],
          error: `包 ${packId} 校验失败（${validation.issues.length} 处）：${validation.issues
            .map((issue) => issue.code)
            .join('、')}`,
        };
      }
      return { packId, declarations: validation.playbook.templates ?? [], error: null };
    } catch (error) {
      return { packId, declarations: [], error: `包不可读：${messageOf(error)}` };
    }
  }

  /** 版柜读不懂时一律拒绝写：不拿一份看不懂的记录去覆盖别人的登记。 */
  private registryForWrite(what: string): TemplateRegistry {
    const snapshot = readTemplateRegistry(this.ports.dataDir);
    if (snapshot.error !== undefined) throw new Error(`${what}被拒：${snapshot.error}`);
    this.requireWritable(what);
    return snapshot.registry;
  }

  private templatesView(
    registry: TemplateRegistry,
    candidates: readonly TemplateCandidate[],
    packs: readonly { packId: string; error: string | null }[],
    error?: string,
  ): Record<string, unknown> {
    const blocked = error ?? this.ports.writeBlocked();
    const refs = [...new Set(registry.versions.map((item) => item.ref))].sort(byCodePoints);
    return {
      builtin: [...BUILTIN_TEMPLATE_KINDS],
      versions: registry.versions,
      pins: registry.pins,
      active: refs.map((ref) => ({ ref, version: activeVersion(registry, ref) ?? null })),
      candidates: candidates.map((item) => ({ ...item, previewId: templatePreviewId(item, registry) })),
      packs,
      error: error ?? null,
      writable: blocked === undefined,
      blockedReason: blocked ?? null,
    };
  }

  private templates(args: readonly unknown[]): unknown {
    const input = args.length === 0 ? {} : singleObject(args, ['packId'], 'templates');
    const only = input['packId'] === undefined ? undefined : requireString(input, 'packId');
    const snapshot = readTemplateRegistry(this.ports.dataDir);
    const ids = only === undefined ? this.installedIds() : [only];
    const scanned = ids.map((id) => this.declarationsOf(id));
    const candidates = scanned.flatMap((item) =>
      templateCandidates(item.packId, item.declarations, snapshot.registry),
    );
    return this.templatesView(
      snapshot.registry,
      candidates,
      scanned.map((item) => ({ packId: item.packId, error: item.error })),
      snapshot.error,
    );
  }

  /** 找一块待登记的版；找不到就把原因说清楚，不静默登记别的东西。 */
  private candidateOf(packId: string, name: string, registry: TemplateRegistry): TemplateCandidate {
    const scanned = this.declarationsOf(packId);
    if (scanned.error !== null) throw new Error(scanned.error);
    const candidate = templateCandidates(packId, scanned.declarations, registry).find(
      (item) => item.name === name,
    );
    if (candidate === undefined) {
      throw new Error(`包 ${packId} 没有声明模板 ${name}：先在包根清单的 templates 里写它`);
    }
    return candidate;
  }

  private templateRegister(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['packId', 'name', 'resolve', 'previewId'], 'templateRegister');
    const packId = requireString(input, 'packId');
    const name = requireString(input, 'name');
    const resolve = input['resolve'];
    if (resolve !== undefined && resolve !== 'replace' && resolve !== 'keep') {
      throw new Error('resolve 只能是 replace 或 keep');
    }
    const registry = this.registryForWrite('登记模板');
    const candidate = this.candidateOf(packId, name, registry);
    if (input['previewId'] !== undefined && input['previewId'] !== templatePreviewId(candidate, registry)) {
      throw new Error('包内模板或版柜在预览后发生变化，请重读后再登记');
    }
    if (candidate.match === 'same') {
      return { ok: true, registered: false, ref: candidate.ref, lines: candidate.lines };
    }
    // 同名不同版：先把两块版摆出来，用户没明确选就不写。
    if (candidate.match === 'conflict' && resolve === undefined) {
      return {
        ok: false,
        code: 'conflict',
        ref: candidate.ref,
        incoming: { version: candidate.version, fingerprint: candidate.fingerprint, files: candidate.files },
        existing: candidate.existing,
        lines: candidate.lines,
      };
    }
    if (resolve === 'keep') {
      return { ok: true, registered: false, ref: candidate.ref, lines: ['留旧的。版柜没有改动。'] };
    }
    const next = withTemplateVersion(registry, candidate, isoOf(this.now()));
    writeTemplateRegistry(this.ports.dataDir, next);
    return {
      ok: true,
      registered: true,
      ref: candidate.ref,
      fingerprint: candidate.fingerprint,
      lines: [...candidate.lines, '已登记。撤销登记只删版柜条目，不删包文件。'],
    };
  }

  private templateRevoke(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['ref', 'fingerprint'], 'templateRevoke');
    const ref = requireString(input, 'ref');
    const parsed = parseTemplateRef(ref);
    if (parsed === undefined || parsed.packId === null) {
      throw new Error(`版号不合法或属于内置版：${ref}（内置版不可覆盖也不可撤销）`);
    }
    const fingerprint = input['fingerprint'] === undefined ? undefined : requireString(input, 'fingerprint');
    const registry = this.registryForWrite('撤销登记');
    const before = registry.versions.filter(
      (item) => item.ref === ref && (fingerprint === undefined || item.fingerprint === fingerprint),
    );
    if (before.length === 0) throw new Error(`版柜里没有这块版：${ref}`);
    const next = withoutTemplateVersion(registry, ref, fingerprint);
    writeTemplateRegistry(this.ports.dataDir, next);
    return {
      ok: true,
      ref,
      revoked: before.length,
      lines: [`撤销 ${before.length} 块版的登记。包文件一个都没删。`],
    };
  }

  private templatePin(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['ref', 'fingerprint', 'previousPin'], 'templatePin');
    const ref = requireString(input, 'ref');
    const parsed = parseTemplateRef(ref);
    if (parsed === undefined || parsed.packId === null) {
      throw new Error(`版号不合法或属于内置版：${ref}`);
    }
    const fingerprint = input['fingerprint'] === undefined ? undefined : requireString(input, 'fingerprint');
    const registry = this.registryForWrite(fingerprint === undefined ? '解除钉版' : '钉住模板版');
    if (input['previousPin'] !== undefined && input['previousPin'] !== (registry.pins[ref] ?? null)) {
      throw new Error('钉版在预览后发生变化，请重读后再操作');
    }
    if (fingerprint === undefined) {
      writeTemplateRegistry(this.ports.dataDir, withoutTemplatePin(registry, ref));
      return { ok: true, ref, pinned: null, lines: ['已解除钉版：回到最新登记的那块。'] };
    }
    const next = withTemplatePin(registry, ref, fingerprint);
    if (next === registry) {
      throw new Error(`版柜里没有这块版：${ref}（指纹 ${fingerprint.slice(0, 8)}）`);
    }
    writeTemplateRegistry(this.ports.dataDir, next);
    return {
      ok: true,
      ref,
      pinned: fingerprint,
      lines: [`已钉住指纹 ${fingerprint.slice(0, 8)}。换版不会静默换掉它。`],
    };
  }

  /* ── 卸载 ─────────────────────────────────────────────────────── */

  private uninstallPlan(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['packId'], 'uninstallPlan');
    const packId = requireString(input, 'packId');
    const located = locatePack({
      dataDir: this.ports.dataDir,
      packsRoot: this.userRoot(),
      activePack: packId,
      builtinPacksRoot: this.builtinRoot(),
      implementations: this.implementations(),
    });
    if (!located.ok) {
      return {
        ok: false,
        code: located.code === 'missing' ? 'not-installed' : 'unreadable',
        reason: `包不可用：${packId}（${located.reason}）`,
      };
    }
    if (located.location.origin === 'builtin') {
      return {
        ok: false,
        code: 'builtin',
        reason: `内置包不可卸载：${packId} 随壳分发。可切到另一个包；要换内容请用 importPlan（同 id 需 replaceBuiltin）。`,
      };
    }

    const dir = located.location.dir;
    const dirProblem = this.uninstallDirProblem(dir);
    if (dirProblem !== undefined) return { ok: false, code: 'unreadable', reason: dirProblem };
    let fingerprint: string;
    let version: string | null = null;
    let readError: string | null = null;
    try {
      const files = readPackDirectory(dir);
      fingerprint = fingerprintFiles(files);
      const validation = validatePack({ files }, { implementations: this.implementations() });
      version = validation.ok ? validation.playbook.version : null;
      if (!validation.ok) {
        readError = `包校验失败（${validation.issues.length} 处）：${validation.issues
          .map((issue) => issue.code)
          .join('、')}；仍可卸载，数据不删。`;
      }
    } catch (error) {
      // 两次读取失败不能当成“内容相同”。能读但校验不通过的包仍可按指纹卸载。
      return { ok: false, code: 'unreadable', reason: `包不可读，无法核对卸载内容：${messageOf(error)}` };
    }

    const activePack = this.ports.storedPack();
    // 预览必须绑定磁盘上的配置：只看内存时，外部把选择改成这个包也照样删（135-01）。
    const disk = this.ports.diskSelection();
    if (disk === undefined) {
      return { ok: false, code: 'unreadable', reason: '磁盘配置读不回来：先核对宿主配置，再卸载' };
    }
    if (disk.pack !== activePack) {
      return {
        ok: false,
        code: 'disk-drift',
        reason: `磁盘上的当前包（${disk.pack || '未选'}）与本次会话（${activePack || '未选'}）不一致：请刷新面板核对后再卸载`,
      };
    }
    const legacy = this.ports.legacyInPackDir?.(dir);
    if (legacy !== undefined) {
      return {
        ok: false,
        code: 'legacy-in-pack',
        reason: `旧组合档在包目录内（${legacy}）：卸载会连它一起删。先把旧档移出包目录或完成迁移，再卸载`,
      };
    }
    const changed = activePack === packId;
    const mounts = this.ports.mounts();
    const blocked = this.ports.writeBlocked();
    const keeps = [
      `包数据：humanlike-remake/state/${packId}、humanlike-remake/collections/${packId}`,
      '授权台账（settings.json）里的授权记录',
      '待确认队列（pending.json）',
      '回执（receipts.json）',
      '替换台账（overrides.json）',
      '导出审计与其他数据',
    ];
    const lines = [
      `卸载 ${packId}${version === null ? '' : `@${version}`}（用户包）`,
      changed ? '卸载当前包后需重新选包' : '保留当前选择',
      '删除包目录：是（只删包文件本身）',
      '确认与删除前会再核对磁盘配置、包内容、旧组合档位置与启动基线；任一项变了就保留目录',
      `保留：${keeps.join('；')}`,
      mounts.byId(packId) === undefined
        ? '运行态：当前未挂载'
        : '运行态：先取消选择并 refresh 回收（前缀、当轮事实、待确认请求），包数据不动',
    ];

    this.prune();
    const token = randomBytes(24).toString('hex');
    const expiresAt = this.now() + TOKEN_TTL_MS;
    this.uninstallPreviews.set(token, {
      expiresAt,
      packId,
      version,
      dir,
      fingerprint,
      activePack,
      diskDigest: disk.digest,
      changed,
      keeps,
    });
    return {
      ok: true,
      preview: {
        token,
        expiresAt: isoOf(expiresAt),
        packId,
        version,
        origin: 'user',
        dir,
        fingerprint,
        readError,
        clearsSelection: changed,
        deleteDirectory: true,
        keeps,
        lines,
        writable: blocked === undefined,
        blockedReason: blocked ?? null,
      },
    };
  }

  private uninstallApply(args: readonly unknown[]): unknown {
    const input = singleObject(args, ['token', 'packId'], 'uninstallApply');
    const token = requireToken(input, 'uninstallApply');
    const entry = this.uninstallPreviews.get(token);
    this.uninstallPreviews.delete(token);
    if (entry === undefined) {
      return { ok: false, reason: '卸载令牌无效或已使用：请重新预览' };
    }
    if (input['packId'] !== undefined && input['packId'] !== entry.packId) {
      return { ok: false, reason: '确认的包与预览不一致，请重新预览' };
    }
    if (entry.expiresAt <= this.now()) {
      return { ok: false, reason: '卸载预览已过期：请重新预览' };
    }
    const blocked = this.ports.writeBlocked();
    if (blocked !== undefined) {
      return { ok: false, reason: `卸载被拒：${blocked}（未做任何改动）` };
    }

    const located = locatePack({
      dataDir: this.ports.dataDir,
      packsRoot: this.userRoot(),
      activePack: entry.packId,
      builtinPacksRoot: this.builtinRoot(),
      implementations: this.implementations(),
    });
    if (
      !located.ok ||
      located.location.origin !== 'user' ||
      resolve(located.location.dir) !== resolve(entry.dir)
    ) {
      return {
        ok: false,
        reason: '包在预览后已变化（不存在、被内置包取代或换成了别的目录）：请重新预览',
      };
    }
    let fingerprint: string | null = null;
    try {
      fingerprint = fingerprintFiles(readPackDirectory(located.location.dir));
    } catch {
      fingerprint = null;
    }
    // 旧档若已落进包目录，删除会连它一起删：先于内容指纹给出明确原因（135-03）。
    const legacyAtConfirm = this.ports.legacyInPackDir?.(entry.dir);
    if (legacyAtConfirm !== undefined) {
      return {
        ok: false,
        reason: `旧组合档在包目录内（${legacyAtConfirm}）：已保留目录，请先迁移旧档`,
      };
    }
    if (fingerprint !== entry.fingerprint) {
      return { ok: false, reason: '包内容在预览后已变化：请重新预览' };
    }
    if (this.ports.storedPack() !== entry.activePack) {
      return { ok: false, reason: '当前包在预览后已变化：请重新预览' };
    }
    // 只核对内存不够：外部把磁盘选择改成这个包时，旧预览仍会删掉正在用的包（135-01）。
    const diskAtConfirm = this.ports.diskSelection();
    if (diskAtConfirm === undefined) {
      return { ok: false, reason: '磁盘配置读不回来：未做任何改动，请核对宿主配置后重新预览' };
    }
    if (diskAtConfirm.digest !== entry.diskDigest || diskAtConfirm.pack !== entry.activePack) {
      return {
        ok: false,
        reason: `磁盘配置在预览后已变化（当前包：${diskAtConfirm.pack || '未选'}）：请重新预览，包目录未删`,
      };
    }
    // 启动基线在运行中丢失时不能继续删包（135-02）。
    const baselineProblem = this.ports.verifyBaseline?.();
    if (baselineProblem !== undefined) {
      return { ok: false, reason: `卸载被拒：${baselineProblem}（未做任何改动）` };
    }

    if (entry.changed) {
      try {
        this.ports.clearForUninstall();
      } catch (error) {
        if (this.ports.storedPack() === '') {
          return { ok: false, partial: true, reason: `已清空选择，但保存流程报错：${messageOf(error)}（包目录未删）` };
        }
        return { ok: false, reason: `取消选择失败：${messageOf(error)}（包目录未删）` };
      }
    }
    this.ports.refresh();

    // 删目录是第二个写点：再过一次写权闸，防止 refresh 之后写权被收回。
    const blockedAgain = this.ports.writeBlocked();
    if (blockedAgain !== undefined) {
      return {
        ok: false,
        partial: true,
        reason:
          `已取消选择并回收运行态，但删除包目录前写权被收回：${blockedAgain}；` +
          `包目录仍在 ${entry.dir}，重新获得写权后再试。`,
      };
    }
    const dirProblem = this.uninstallDirProblem(entry.dir);
    const dirReal = realOrUndefined(entry.dir);
    if (dirProblem !== undefined || dirReal === undefined) {
      return {
        ok: false,
        partial: true,
        reason: `已取消选择并回收运行态，但${dirProblem ?? `包目录不可读：${entry.dir}`}`,
      };
    }
    // 删目录前的最后一次核对：磁盘选择、旧档位置与启动基线（135-01 / 135-02 / 135-03）。
    const diskBeforeDelete = this.ports.diskSelection();
    const expectedDiskPack = entry.changed ? '' : entry.activePack;
    const digestMatches = entry.changed || diskBeforeDelete?.digest === entry.diskDigest;
    if (diskBeforeDelete === undefined || diskBeforeDelete.pack !== expectedDiskPack || !digestMatches) {
      return {
        ok: false,
        partial: entry.changed,
        reason: `磁盘上的当前包（${diskBeforeDelete ? diskBeforeDelete.pack || '未选' : '读不回'}）与预览不符：已保留包目录`,
      };
    }
    if (this.ports.legacyInPackDir?.(entry.dir) !== undefined) {
      return { ok: false, partial: entry.changed, reason: '旧组合档位于该包目录内：已保留包目录，请先迁移旧档' };
    }
    const baselineBeforeDelete = this.ports.verifyBaseline?.();
    if (baselineBeforeDelete !== undefined) {
      return {
        ok: false,
        partial: entry.changed,
        reason: `启动基线在卸载期间失效：已保留包目录。${baselineBeforeDelete}`,
      };
    }
    try {
      // 取消选择与 refresh 可能触发其它写入，最终删除前再核对一次内容。
      if (fingerprintFiles(readPackDirectory(entry.dir)) !== entry.fingerprint) {
        return { ok: false, partial: entry.changed, reason: '包目录在卸载期间发生变化，已保留文件，请重新预览' };
      }
      rmSync(dirReal, { recursive: true, force: true });
    } catch (error) {
      return {
        ok: false,
        partial: true,
        reason: `已取消选择并回收运行态，但删除包目录失败：${messageOf(error)}；可手动删除 ${entry.dir}`,
      };
    }
    this.ports.onUninstalled?.();
    return {
      ok: true,
      id: entry.packId,
      version: entry.version,
      clearedSelection: entry.changed,
      deletedDirectory: true,
      kept: entry.keeps,
    };
  }
}

/* ── 参数解析 ──────────────────────────────────────────────────── */

function listWindow(args: readonly unknown[]): { offset: number; limit: number } {
  if (args.length === 0) return { offset: 0, limit: DEFAULT_LIST_LIMIT };
  if (args.length !== 1 || !isRecord(args[0])) {
    throw new Error('list 只接受一个对象参数');
  }
  const input = args[0];
  const extra = Object.keys(input).filter((key) => key !== 'offset' && key !== 'limit');
  if (extra.length > 0) throw new Error(`list 不接受字段：${extra.join('、')}`);
  const offset = input['offset'] ?? 0;
  const limit = input['limit'] ?? DEFAULT_LIST_LIMIT;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw new Error('offset 必须是非负整数');
  }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new Error(`limit 必须是 1–${MAX_LIST_LIMIT} 的整数`);
  }
  return { offset, limit };
}

/**
 * 导入来源：四种形状各自只收自己的字段。
 * 取值与校验口径仍在 import.ts（字节上限、网址守卫、bundle 解析），这里只做形状。
 */
export function parseImportSource(value: unknown): PackImportSource {
  if (!isRecord(value)) throw new Error('source 必须是对象');
  const kind = value['kind'];
  switch (kind) {
    case 'local': {
      onlyFields(value, ['kind', 'path'], 'local 来源');
      return { kind: 'local', path: requireString(value, 'path') };
    }
    case 'url': {
      onlyFields(value, ['kind', 'url'], 'url 来源');
      return { kind: 'url', url: requireString(value, 'url') };
    }
    case 'paste': {
      onlyFields(value, ['kind', 'text'], 'paste 来源');
      const text = value['text'];
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('paste 来源的 text 必须是非空字符串');
      }
      return { kind: 'paste', text };
    }
    case 'ffa': {
      onlyFields(value, ['kind', 'envelope'], 'ffa 来源');
      const envelope = value['envelope'];
      if (typeof envelope === 'string') {
        if (envelope.trim() === '') throw new Error('ffa 来源的 envelope 必须是非空字符串');
        return { kind: 'ffa', envelope };
      }
      if (isRecord(envelope)) return { kind: 'ffa', envelope };
      throw new Error('ffa 来源的 envelope 必须是字符串或对象');
    }
    default:
      throw new Error('source.kind 只能是 local / url / paste / ffa');
  }
}

function onlyFields(
  input: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  const extra = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new Error(`${what}不接受字段：${extra.join('、')}`);
}

/* ── 供 world 复用的类型 ───────────────────────────────────────── */

export type { PackListEntry, PackSummaryView, PackSide };
