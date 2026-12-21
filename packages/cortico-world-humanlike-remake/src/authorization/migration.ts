/**
 * 包升级/替换时的授权迁移计划：纯函数，只读输入，不写任何文件。
 *
 * 只迁「跨重启仍有效」的级别（A），且每条都要同时满足（spec 第三轮修订、ADR 0005）：
 * 1. 授权来自当前已安装版本的键：更旧版本的遗留授权直接作废，不做净 diff 迁移；
 * 2. 授权尚未过期（按调用方给的判定时刻，不看台账里的过期记录）；
 * 3. 工具在新包中仍存在（模块清单 + 共享实现表，由 summarizePack 汇总）；
 * 4. 范围种类与 id 完全相同：原样保留同一 scope id。这里不核会话是否还活着，
 *    也不宣称核过——会话结束后授权自然过期，迁移不会给它续命；
 * 5. 该工具所需权限没有新增、没有扩大：用 diffPacks 的逐工具 permissionsAdded
 *    与 broadened 判定。权限缩小或只改口风/提示词不影响保留。
 *
 * 不迁的记录（更旧版本、已过期、B/C、工具消失、权限新增/扩大）都会在升级后失效，
 * 用户下次用到时重新授权；待确认请求由各自的作废步骤处理，不在这里。
 *
 * 本文件同时收着 manager（面板预览/执行）与 world（运行中刷新）共用的策略：
 * 迁移/作废的判定（grantMigrationDecision）、kept → 台账迁移项的映射
 * （grantMigrationMoves）与运行中的迁移跟踪（GrantMigrationTracker）。
 */
import { LEVEL_POLICY, type AuthLevel } from './levels.ts';
import { scopeId, type AuthorizationScope } from './scope.ts';
import type { PackIdentity } from '../identity.ts';
import type {
  AuthorizationGrant,
  GrantMigrationMove,
  GrantMigrationRequest,
  PackGrantMigrationResult,
} from '../ledger.ts';
import {
  broadenedFor,
  diffPacks,
  permissionsAddedFor,
  type PackPermissionDiff,
  type PackSummary,
} from '../packs/diff.ts';
import { compareSemver } from '../packs/semver.ts';
import { byCodePoints, messageOf } from '../util.ts';

/** 一条授权在升级时的去向与原因；原因码是面板与预览的稳定标识。 */
export type GrantMigrationReason =
  | 'unchanged'
  | 'expired'
  | 'permissions-added'
  | 'permissions-broadened'
  | 'tool-missing'
  | 'tool-unknown'
  | 'scope-mismatch'
  | 'old-version'
  | 'level-not-inherited';

/** 两级共有的记录信息：只读快照，不含新的模块身份。 */
interface GrantMigrationRecord {
  readonly grantKey: string;
  readonly toolId: string;
  readonly level: AuthLevel;
  readonly scope: AuthorizationScope;
  readonly expiresAt: string;
}

/** 会保留的记录：原因只有 unchanged，模块身份取新包声明（必填）。 */
export interface KeptGrantMigration extends GrantMigrationRecord {
  readonly outcome: 'keep';
  readonly reason: 'unchanged';
  /** 新包声明的模块 id；旧模块身份不带过去。 */
  readonly moduleId: string;
}

/** 会重问的记录：原因必不是 unchanged，且必须带一句人话说明。 */
export interface ReaskedGrantMigration extends GrantMigrationRecord {
  readonly outcome: 'reask';
  readonly reason: Exclude<GrantMigrationReason, 'unchanged'>;
  /** 给人看的原因补充（权限名、级别变化、版本号）。 */
  readonly detail: string;
}

/** 判别联合：keep 只与 unchanged + moduleId 同在，reask 只与其它原因 + detail 同在。 */
export type GrantMigrationItem = KeptGrantMigration | ReaskedGrantMigration;

/** 升级预览与执行共用的一份计划：kept 逐条迁移，reask 一律作废。 */
export interface GrantMigrationPreview {
  /**
   * migrate：按 kept 逐条迁移；void：安装/降级/来源回退，不迁移任何授权（全部作废）。
   */
  readonly mode: 'migrate' | 'void';
  /** 升级前的包身份；没有已安装包时省略。 */
  readonly from?: PackIdentity;
  readonly to: PackIdentity;
  readonly kept: readonly KeptGrantMigration[];
  readonly reask: readonly ReaskedGrantMigration[];
}

export interface GrantMigrationInput {
  /** 当前台账里的全部授权（调用方先 refresh）。 */
  readonly grants: readonly AuthorizationGrant[];
  /** 当前已安装的包身份；没有已安装包时 undefined（全新安装）。 */
  readonly current: PackIdentity | undefined;
  readonly incoming: PackIdentity;
  readonly before: PackSummary | undefined;
  readonly after: PackSummary;
  /** false = 安装/降级：不迁移（旧授权一律作废）。 */
  readonly migrate: boolean;
  /** 判定时刻：已过期的记录不保留，也不改写。 */
  readonly now: Date;
}

const identityText = (identity: PackIdentity | undefined): string =>
  identity === undefined ? '无' : `${identity.id}@${identity.version}`;

/**
 * 算出这次包变化的授权去向。不迁移的动作（安装、降级、来源回退）返回 mode=void 的空计划：
 * 执行端会作废该包的全部旧授权，不在旧、新键之间做净 diff。
 */
export function planGrantMigration(input: GrantMigrationInput): GrantMigrationPreview {
  const { grants, current, incoming, after } = input;
  const kept: KeptGrantMigration[] = [];
  const reask: ReaskedGrantMigration[] = [];

  if (!input.migrate) {
    return {
      mode: 'void',
      ...(current === undefined ? {} : { from: current }),
      to: incoming,
      kept,
      reask,
    };
  }

  const diff = diffPacks(input.before, after);
  for (const grant of grants) {
    if (grant.tool.pack.id !== incoming.id) continue;
    // 版本不同时，已经在目标版本上的记录不是这次升级的对象：可能是另一条路径刚迁移过。
    // 版本相同时（同版本替换内置包）它们正是这次要重新判定的记录，不能跳过。
    if (current !== undefined && current.version !== incoming.version && grant.tool.pack.version === incoming.version) {
      continue;
    }
    const item = classifyGrant(grant, input, diff);
    if (item.outcome === 'keep') kept.push(item);
    else reask.push(item);
  }

  const order = (a: GrantMigrationItem, b: GrantMigrationItem): number =>
    byCodePoints(a.toolId, b.toolId) ||
    byCodePoints(a.scope.kind, b.scope.kind) ||
    byCodePoints(scopeId(a.scope), scopeId(b.scope)) ||
    byCodePoints(a.level, b.level) ||
    byCodePoints(a.grantKey, b.grantKey);
  kept.sort(order);
  reask.sort(order);

  return {
    mode: 'migrate',
    ...(current === undefined ? {} : { from: current }),
    to: incoming,
    kept,
    reask,
  };
}

/** 单条授权的判定；顺序就是原因的优先级（越靠前越该重问）。 */
function classifyGrant(
  grant: AuthorizationGrant,
  input: GrantMigrationInput,
  diff: PackPermissionDiff,
): GrantMigrationItem {
  const base = {
    grantKey: grant.key,
    toolId: grant.tool.toolId,
    level: grant.level,
    scope: grant.scope,
    expiresAt: grant.expiresAt,
  };
  const current = input.current;
  if (current === undefined || grant.tool.pack.version !== current.version) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'old-version',
      detail: `授权属于 ${grant.tool.pack.version}，当前已安装 ${identityText(current)}；更旧版本的遗留授权直接作废`,
    };
  }
  const expires = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expires) || expires <= input.now.getTime()) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'expired',
      detail: `授权已于 ${grant.expiresAt} 到期，迁移不给它续命`,
    };
  }
  if (!LEVEL_POLICY[grant.level].survivesRestart) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'level-not-inherited',
      detail: `${grant.level} 级不继承（该级别不跨重启；B 级在新启用期重新确认，C 级是单次令牌）`,
    };
  }
  if (grant.scope.kind !== LEVEL_POLICY[grant.level].scopeKind || scopeId(grant.scope) === '') {
    return {
      ...base,
      outcome: 'reask',
      reason: 'scope-mismatch',
      detail: `${grant.level} 级授权必须是 ${LEVEL_POLICY[grant.level].scopeKind} 范围，实际是 ${grant.scope.kind}`,
    };
  }
  const tool = input.after.tools.get(grant.tool.toolId);
  if (tool === undefined) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'tool-missing',
      detail: `新包 ${identityText(input.incoming)} 没有这个工具`,
    };
  }
  if (input.before?.tools.has(grant.tool.toolId) !== true) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'tool-unknown',
      detail: '当前已安装版本没有这个工具，无法证明所需权限没有新增或扩大',
    };
  }
  const broadened = broadenedFor(diff, grant.tool.toolId);
  if (broadened !== undefined) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'permissions-broadened',
      detail: `${broadened.from} → ${broadened.to}`,
    };
  }
  const added = permissionsAddedFor(diff, grant.tool.toolId);
  if (added.length > 0) {
    return {
      ...base,
      outcome: 'reask',
      reason: 'permissions-added',
      detail: added.join('、'),
    };
  }
  return {
    ...base,
    outcome: 'keep',
    reason: 'unchanged',
    moduleId: tool.moduleId,
  };
}

/** 原因码的一句人话；预览与面板共用这一份文案，不在两边各写一套。 */
function grantMigrationReasonText(reason: GrantMigrationReason): string {
  switch (reason) {
    case 'unchanged':
      return '权限与范围未变';
    case 'expired':
      return '授权已过期';
    case 'permissions-added':
      return '所需权限新增';
    case 'permissions-broadened':
      return '所需权限扩大';
    case 'tool-missing':
      return '工具在新包中已不存在';
    case 'tool-unknown':
      return '工具在当前版本中无法核对';
    case 'scope-mismatch':
      return '授权范围不符';
    case 'old-version':
      return '来自更旧版本';
    case 'level-not-inherited':
      return 'B/C 级不继承';
  }
}

/**
 * 预览的几行文字：保留与重问分开，每条重问都带原因。
 * 空计划也写清「不迁移」，不静默省略。
 */
export function grantMigrationLines(preview: GrantMigrationPreview): string[] {
  if (preview.mode === 'void') {
    return [`授权迁移：不迁移（${identityText(preview.from)} → ${identityText(preview.to)}），旧授权一律作废`];
  }
  const lines = [`授权迁移：保留 ${preview.kept.length} 条；重问 ${preview.reask.length} 条`];
  for (const item of preview.kept) {
    lines.push(`  保留：${item.toolId}（${item.level} 级，范围 ${scopeId(item.scope)}，到期 ${item.expiresAt}）`);
  }
  for (const item of preview.reask) {
    lines.push(
      `  重问：${item.toolId}（${item.level} 级，${grantMigrationReasonText(item.reason)}：${item.detail}）`,
    );
  }
  return lines;
}

/* ── 包变化策略（manager 与 world 共用） ────────────────────────── */

/** 包来源；与 loader 的 PackOrigin 同一取值，但这里不依赖加载器。 */
export type PackSource = 'builtin' | 'user';

export interface PackState {
  readonly identity: PackIdentity;
  readonly origin: PackSource;
}

export interface PackChange {
  /** 没有已安装包（全新安装）时省略。 */
  readonly from?: PackState;
  readonly to: PackState;
}

/**
 * 一次包变化该怎么处理授权：
 * - install（没有当前包）：void，清掉同 id 的遗留记录；
 * - 来源变化：只有「内置包被用户包显式替换」且新版本不低于旧版本才 migrate；
 *   用户包退回内置包、或替换成更低版本，一律 void（降级不迁，ADR 0005）；
 * - 同一来源：版本升高 migrate；版本相同 none；版本降低 void。
 */
export type GrantMigrationDecision = 'migrate' | 'void' | 'none';

export function grantMigrationDecision(change: PackChange): GrantMigrationDecision {
  const { from, to } = change;
  if (from === undefined) return 'void';
  const compare = compareSemver(to.identity.version, from.identity.version);
  if (from.origin !== to.origin) {
    return from.origin === 'builtin' && to.origin === 'user' && compare >= 0 ? 'migrate' : 'void';
  }
  if (compare > 0) return 'migrate';
  if (compare < 0) return 'void';
  return 'none';
}

/** kept → 台账迁移项：旧键与新模块身份只在这里拼一次。 */
export function grantMigrationMoves(
  kept: readonly KeptGrantMigration[],
): GrantMigrationMove[] {
  return kept.map((item) => ({ oldKey: item.grantKey, newModuleId: item.moduleId }));
}

/* ── 运行中的迁移跟踪（world 只观察与调用） ─────────────────────── */

/** 迁移需要的台账能力；world 传真的 AuthorizationLedger，测试可传最小桩。 */
export interface GrantMigrationLedger {
  list(): AuthorizationGrant[];
  migratePackGrants(
    request: GrantMigrationRequest,
    now?: Date,
  ): PackGrantMigrationResult;
}

/** 一次真正执行过的迁移；失败时 preview 缺省，原因在 error。 */
export interface GrantMigrationRun {
  readonly preview?: GrantMigrationPreview;
  readonly migrated: number;
  readonly revoked: number;
  readonly skipped: number;
  readonly error?: string;
}

export interface PackObservation extends PackState {
  readonly summary: PackSummary;
}

/**
 * 运行期包变化的授权迁移。
 *
 * - 第一次观察只记基线，不动台账；
 * - 包 id 变了：清掉旧报告与未完成的迁移（那不是当前包的事）；
 * - 版本或来源变了：按 grantMigrationDecision 的计划执行一次；
 * - 执行失败：保留计划，下一次观察重试（不把失败当已完成）；
 * - 同一包状态重复观察且没有待重试项：什么都不做。
 *
 * 进程重启期间的升级不在本类的能力内：它只看见当前包，看不到「升级前是什么」。
 * 经过 PackManager 的安装在同一事务里完成迁移；其余情况旧键授权留在原处、
 * 不再匹配新包（fail-closed），下次包变化时统一清理。
 */
export class GrantMigrationTracker {
  private readonly ledger: GrantMigrationLedger;
  private readonly now: () => Date;
  private seen: PackObservation | undefined;
  /** 上次没做完的迁移：用它原来的起点与摘要重算，不拿半途状态当已完成。 */
  private pendingFrom: PackObservation | undefined;
  private last: GrantMigrationPreview | undefined;

  constructor(ledger: GrantMigrationLedger, now: () => Date) {
    this.ledger = ledger;
    this.now = now;
  }

  /** 最近一次成功迁移的报告；切包、失败后为空。 */
  report(): GrantMigrationPreview | undefined {
    return this.last;
  }

  /**
   * 安装管线已经按这份确认过的计划迁移完授权：把基线推到当前包并记下这份报告。
   * 否则随后的刷新会拿「已经迁完的台账」再算一次，得到空计划把真报告盖掉。
   */
  acknowledge(current: PackObservation, preview: GrantMigrationPreview): void {
    this.seen = current;
    this.pendingFrom = undefined;
    this.last = preview;
  }

  /** 观察当前包状态；返回本次真正执行过的迁移（没有动作时 undefined）。 */
  observe(current: PackObservation): GrantMigrationRun | undefined {
    const previous = this.seen;
    this.seen = current;
    if (previous === undefined) return undefined;
    if (previous.identity.id !== current.identity.id) {
      this.pendingFrom = undefined;
      this.last = undefined;
      return undefined;
    }

    const changed =
      previous.identity.version !== current.identity.version ||
      previous.origin !== current.origin;
    // 未完成的迁移优先：它记着真正的起点。期间包又变了，也按起点对新包重新判定，
    // 不拿「上一次失败的终点」当起点把更早的授权当遗留作废。
    const from = this.pendingFrom ?? (changed ? previous : undefined);
    if (from === undefined) return undefined;

    const decision = grantMigrationDecision({ from, to: current });
    if (decision === 'none') {
      this.pendingFrom = undefined;
      this.last = undefined;
      return undefined;
    }

    const preview = planGrantMigration({
      grants: this.ledger.list(),
      current: from.identity,
      incoming: current.identity,
      before: from.summary,
      after: current.summary,
      migrate: decision === 'migrate',
      now: this.now(),
    });

    try {
      const result = this.ledger.migratePackGrants(
        {
          from: from.identity,
          to: current.identity,
          moves: grantMigrationMoves(preview.kept),
          voidAll: decision === 'void',
        },
        this.now(),
      );
      this.pendingFrom = undefined;
      this.last = preview;
      return { preview, ...result };
    } catch (error) {
      // 失败不算完成：下一次观察重试；旧报告立刻撤下，面板不显示没兑现的承诺。
      this.pendingFrom = from;
      this.last = undefined;
      return { migrated: 0, revoked: 0, skipped: 0, error: messageOf(error) };
    }
  }
}
