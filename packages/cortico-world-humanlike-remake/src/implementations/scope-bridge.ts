/**
 * 模块作用域桥：把 #48 的五词模型接到各家族模块（social/emotion/corpus/humanizer/
 * learn/together/affinity 与默认包的 pulse/mind/feeling/voice）。
 *
 * 为什么放在壳里：五个词、组合规则与判定只有共享包一处定义；各模块只描述
 * 「这条数据自己的范围」与「这次请求的范围」，不各写一套裁剪规则。
 *
 * 旧口径映射规则（与壳 scope.ts 的 legacyScopeOf 同一份）：
 * - 群键/群字段 → group 位置；私聊键 → private 位置；personId → subject；
 * - 认不出前缀的谈话键 → 仅 session，不猜 person/group；
 * - 新记录先看 `scope` 轴，没有才按旧字段映射（不反向覆盖）。
 *
 * 没有数据面端口时（直接单测实现）按最小范围降级：判定仍用共享包 decideScope，
 * 只是没有墓碑台账与删除级联；绝不因为端口缺失就放宽。
 */
import {
  buildScopeExportManifest,
  decideScope,
  parseScopeAxes,
  scopeAxesOf,
  scopeWithPack,
  type ScopeAction,
  type ScopeAxes,
  type ScopeDecision,
  type ScopeDescriptor,
  type ScopeExportManifest,
  type ScopePlane,
  type ScopeScene,
} from 'humanlike-playbook-schema';
import type { DataPlanePort, SuppressionTarget } from '../data-plane.ts';
import { conversationScopeFacts, legacyScopeOf } from '../scope.ts';

/** 没有包上下文时（直接单测实现）的身份标签；生产一律由 dataPlane.packId 给出。 */
export const DEFAULT_MODULE_PACK = 'humanlike-remake';

/** 一次模块调用的作用域：请求范围 + 活事实 + 可选的壳端口。 */
export interface ModuleScope {
  /** 当前挂载包的 id（记录范围里的根容器）。 */
  readonly pack: string;
  /** 请求方范围（当轮归一化的结果；管理面来自显式参数）。 */
  readonly request: ScopeDescriptor;
  readonly speakers: ReadonlySet<string>;
  /** 工作/技术场景：只给群级、无主体的数据。 */
  readonly work: boolean;
  readonly scene: ScopeScene;
  readonly plane: ScopePlane;
  readonly now: number;
  /** 保留期（天）；模块没有保留期概念时不传。 */
  readonly retentionDays?: number;
  readonly dataPlane?: DataPlanePort;
  /** 归一化时被放弃的字段（诊断用；不含正文）。 */
  readonly notes: readonly string[];
}

export interface ModuleScopeInput {
  readonly pack?: string;
  /** 宿主会话键（ToolCallContext.role / TurnNoteContext.sessionKey）。 */
  readonly sessionId?: string;
  readonly senderKeys: ReadonlySet<string>;
  readonly speakerIds: ReadonlySet<string>;
  readonly triggers?: ReadonlySet<string>;
  readonly scene?: ScopeScene;
  readonly plane?: ScopePlane;
  readonly now?: number;
  readonly retentionDays?: number;
  readonly dataPlane?: DataPlanePort;
}

/** 当轮事实 → 模块作用域。谈话面唯一的归一化入口。 */
export function moduleScopeOf(input: ModuleScopeInput): ModuleScope {
  const pack = input.pack ?? input.dataPlane?.packId ?? DEFAULT_MODULE_PACK;
  const facts = conversationScopeFacts({
    pack,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    senderKeys: input.senderKeys,
    speakerIds: input.speakerIds,
    triggers: input.triggers ?? new Set(),
    scene: input.scene ?? 'default',
    plane: input.plane ?? 'conversation',
  });
  return {
    pack,
    request: facts.scope,
    speakers: facts.speakers,
    work: facts.work,
    scene: facts.scene,
    plane: facts.plane,
    now: input.now ?? 0,
    ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
    ...(input.dataPlane === undefined ? {} : { dataPlane: input.dataPlane }),
    notes: facts.notes,
  };
}

/** 宿主上下文里构造作用域需要的字段。sessionId 与 sessionKey 二选一。 */
export interface ContextScopeInput {
  readonly dataPlane?: DataPlanePort;
  readonly sessionId?: string;
  readonly sessionKey?: string;
  readonly senderKeys: ReadonlySet<string>;
  readonly speakerIds: ReadonlySet<string>;
  readonly triggers?: ReadonlySet<string>;
  readonly scene?: ScopeScene;
  readonly now?: Date | number;
}

/** 从宿主上下文构造模块作用域：默认包沿用 moduleScopeOf，未给时刻时取当前时间。 */
export function moduleScopeFromContext(ctx: ContextScopeInput): ModuleScope {
  const sessionId = ctx.sessionId ?? ctx.sessionKey;
  return moduleScopeOf({
    ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
    ...(sessionId === undefined ? {} : { sessionId }),
    senderKeys: ctx.senderKeys,
    speakerIds: ctx.speakerIds,
    ...(ctx.triggers === undefined ? {} : { triggers: ctx.triggers }),
    ...(ctx.scene === undefined ? {} : { scene: ctx.scene }),
    now: typeof ctx.now === 'number' ? ctx.now : ctx.now?.getTime() ?? Date.now(),
  });
}

/** 旧条目上能映射到五词的字段（各模块的档案字段名不同，调用方逐项给出）。 */
export interface LegacyEntryFields {
  readonly sessionKey?: string;
  /** 谈话键的别名（emotion 的 channel、humanizer 的 conversation、corpus 的 owner.conversation）。 */
  readonly channel?: string;
  readonly personId?: string;
  readonly groupId?: string;
  /** 谈话键为空时兜底用的会话（面板显式参数）；没有就只留包级。 */
  readonly fallbackSession?: string;
}

/** 旧口径 → 新描述符：只有一处规则（壳的 legacyScopeOf）。 */
export function legacyEntryScopeOf(pack: string, fields: LegacyEntryFields): ScopeDescriptor {
  const sessionKey = fields.sessionKey ?? fields.channel;
  return legacyScopeOf({
    pack,
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(fields.personId === undefined ? {} : { personId: fields.personId }),
    ...(fields.groupId === undefined ? {} : { groupId: fields.groupId }),
    ...(fields.fallbackSession === undefined ? {} : { fallbackSession: fields.fallbackSession }),
  });
}

/** 条目自己的范围：新字段 `scope` 优先，没有才按旧字段映射（读路径不猜）。 */
export function entryScopeOf(
  pack: string,
  entry: { readonly scope?: unknown },
  legacy: LegacyEntryFields,
): ScopeDescriptor {
  if (entry.scope !== undefined) {
    const parsed = parseScopeAxes(entry.scope);
    if (parsed.ok) return scopeWithPack(pack, parsed.axes);
  }
  return legacyEntryScopeOf(pack, legacy);
}

/** 写路径：数据范围只保留轴，pack 由运行期补。 */
export function axesOfScope(scope: ScopeDescriptor): ScopeAxes {
  return scopeAxesOf(scope);
}

/** 读档：条目里的 `scope` 轴；坏值当缺失（旧字段仍能映射），不丢整条记录。 */
export function parsedScopeAxes(value: unknown): ScopeAxes | undefined {
  const parsed = parseScopeAxes(value);
  return parsed.ok ? parsed.axes : undefined;
}

export interface DecideExtra {
  readonly dataAt?: number;
  readonly retentionDays?: number;
  /** 给了就查抑制表：被压制的数据在判定第一步就拒绝。 */
  readonly tombstone?: SuppressionTarget;
  /** 数据是包级：只按包隔离（pulse/mind/feeling/voice）。 */
  readonly packLevel?: boolean;
}

/**
 * 判定一条数据：有数据面端口就交给它（墓碑、保留期、工作收窄都在同一处），
 * 否则用共享包 decideScope 按最小范围降级。
 */
export function decideEntry(
  scope: ModuleScope,
  data: ScopeDescriptor,
  action: ScopeAction,
  extra: DecideExtra = {},
): ScopeDecision {
  if (scope.dataPlane !== undefined) {
    return scope.dataPlane.decide(scope.request, data, action, {
      ...(extra.dataAt === undefined ? {} : { dataAt: extra.dataAt }),
      ...(extra.retentionDays === undefined ? {} : { retentionDays: extra.retentionDays }),
      ...(extra.tombstone === undefined ? {} : { tombstone: extra.tombstone }),
      ...(extra.packLevel === true ? { packLevel: true } : {}),
    });
  }
  return decideScope(data, scope.request, {
    action,
    now: scope.now,
    ...(extra.dataAt === undefined ? {} : { dataAt: extra.dataAt }),
    ...(extra.retentionDays === undefined ? {} : { retentionDays: extra.retentionDays }),
    ...(extra.packLevel === true ? { packLevel: true } : {}),
    workScene: scope.work,
    speakers: scope.speakers,
    scene: scope.scene,
    plane: scope.plane,
  });
}

/** 导出过滤结果：放行的条目与因范围被拒的条数（回执要说清，不静默少给）。 */
export interface ScopedFilter<T> {
  readonly allowed: T[];
  readonly denied: number;
}

/** 按动作过滤一批条目；scopeOf 必须是条目自己的范围（不是请求范围）。 */
export function filterByScope<T>(
  scope: ModuleScope,
  entries: readonly T[],
  scopeOf: (entry: T) => ScopeDescriptor,
  action: ScopeAction,
  extraOf?: (entry: T) => DecideExtra,
): ScopedFilter<T> {
  const allowed: T[] = [];
  let denied = 0;
  for (const entry of entries) {
    const decision = decideEntry(scope, scopeOf(entry), action, extraOf?.(entry) ?? {});
    if (decision.allowed) allowed.push(entry);
    else denied += 1;
  }
  return { allowed, denied };
}

/**
 * 导出清单：谁、何时、按什么范围导出了哪些段。
 * 段范围必须被上限范围覆盖（共享包 buildScopeExportManifest 逐段核对）。
 */
export function manifestOf(input: {
  readonly now: number;
  readonly operator: string;
  readonly operatorPack: string;
  readonly scope: ScopeDescriptor;
  readonly sections: readonly {
    readonly name: string;
    readonly count: number;
    /** 段自己的范围；缺省就是上限范围（不会更宽）。 */
    readonly scope?: ScopeDescriptor;
  }[];
}): { readonly ok: true; readonly manifest: ScopeExportManifest } | { readonly ok: false; readonly reason: string } {
  return buildScopeExportManifest({
    ...input,
    sections: input.sections.map((section) => ({
      name: section.name,
      count: section.count,
      scope: section.scope ?? input.scope,
    })),
  });
}

/** 导出审计：有端口就记一条元数据（谁/何时/范围/段名与计数），没有就跳过。 */
export function auditExport(
  scope: ModuleScope,
  input: {
    readonly scope: ScopeDescriptor;
    readonly sections: readonly { readonly name: string; readonly count: number }[];
    readonly confirmedPack: boolean;
    readonly operator?: string;
  },
): void {
  scope.dataPlane?.audit?.record(input);
}

/**
 * 包级模块（pulse/mind/feeling/voice）的作用域：数据就是包根容器。
 * 没有位置与主体，所以群聊、私聊、工作场景里都按同一个包判定；
 * 跨包不可见由状态命名空间（<包>/<模块>）与 pack 判定共同保证。
 */
export function packLevelScopeOf(ctx: {
  readonly dataPlane?: DataPlanePort;
  readonly sessionId: string;
  readonly senderKeys: ReadonlySet<string>;
  readonly speakerIds: ReadonlySet<string>;
  readonly triggers: ReadonlySet<string>;
  readonly now?: Date;
}): { readonly module: ModuleScope; readonly data: ScopeDescriptor } {
  const module = moduleScopeFromContext({ ...ctx, now: ctx.now ?? 0 });
  // 判定请求收到包根：包级数据没有位置/会话/主体，拿谈话叶子去比只会得到「位置不一致」。
  return { module: { ...module, request: { pack: module.pack } }, data: { pack: module.pack } };
}
