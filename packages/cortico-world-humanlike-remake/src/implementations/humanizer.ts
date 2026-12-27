/**
 * 家族包 humanlike-humanizer 的实现入口（#21）：16 类 AI 腔特征、按模型家族的口风档案、
 * 一行校准附注、维护与面板。
 *
 * 纯提示词模块：包声明 `tools: []`，这里也没有可被模型调用的工具。
 * `builtin.humanizer_calibrate` 只是登记在附注提供者表里的「附注提供者」（TURN_NOTE_PROVIDERS），
 * 壳按「包/模块」找到它（TURN_NOTE_MODULE_PROVIDERS），不把它列进 list/exec。
 *
 * 实现在 humanizer/ 下分文件：
 * - tells.ts：16 类特征的可数判定（纯函数）；
 * - family.ts：模型家族识别；
 * - archive.ts：档案形状、读写、保留期与删除；
 * - hint.ts：统计、权重与一行校准；
 * - panel.ts：面板 RPC（查看、设置与删除）。
 *
 * 数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-humanizer/humanizer/profile.json）。
 * 采样只来自自己发出的回复：他人的来信从不进入统计。档案按谈话保存键、按模型家族
 * 保存模型名，不保存任何原文。零模型调用（只读模型名）、零联网。
 */
import type { EventEnvelope, EventStoreReader } from 'cortico/core/types.ts';
import type {
  RegisteredTurnNoteProvider,
  TurnNoteContext,
  TurnNoteDecision,
  TurnNoteProvider,
} from '../registry.ts';
import type { ImplementationState } from '../state.ts';
import { conversationKeyOf, sceneMatchOf, sceneOf, speakerScopeOf } from './shared.ts';
import { moduleScopeOf } from './scope-bridge.ts';
import { TURN_NOTE_TYPE, isSelfAuthored, messageText, sessionAddressOf, sessionKeyOf } from '../turn.ts';
import { isProactiveSent } from '../proactive/types.ts';
import {
  HUMANIZER_STATE_NAME,
  emptyHumanizerData,
  foldOutput,
  hintFor,
  hintSettingsOf,
  loadHumanizerArchive,
  modelFamilyOf,
  readHumanizerArchive,
  retentionDaysOf,
  saveHumanizerArchive,
  sweepRetention,
  type HumanizerArchive,
  type HumanizerData,
} from './humanizer/profile.ts';

export * from './humanizer/tells.ts';
export * from './humanizer/profile.ts';
export { HUMANIZER_PANEL, HUMANIZER_PANEL_METHODS, HUMANIZER_MODULE_SWITCH_KEY, invokeHumanizerPanel } from './humanizer/panel.ts';

/**
 * 这个家族包在壳里的身份：模块 id、附注实现 id 与包 id 只从这里取，
 * 壳不再一处按模块 id、一处按「包/模块」两种口径认它。
 */
export const HUMANIZER_DESCRIPTOR = {
  packId: 'humanlike-humanizer',
  moduleId: 'humanizer',
  implementationId: 'builtin.humanizer_calibrate',
} as const;

/** 模块 id：包、壳与状态命名空间共用。 */
export const HUMANIZER_MODULE_ID = HUMANIZER_DESCRIPTOR.moduleId;

/** 「包/模块」键：附注提供者按它反查，不手写拼接。 */
export function humanizerModuleKey(packId: string = HUMANIZER_DESCRIPTOR.packId): string {
  return `${packId}/${HUMANIZER_DESCRIPTOR.moduleId}`;
}

/** 维护时一个读取窗口最多多少条事件：长停用后不把整段历史一次拉进内存。 */
export const HUMANIZER_SCAN_LIMIT = 400;

/** 一次维护最多读几个窗口（有界循环）：积压跨多次维护消化，不静默跳过。 */
export const HUMANIZER_SCAN_WINDOWS = 8;

/* ── 自己的回复：只认真正发出去的消息 ──────────────────────────── */

/**
 * 一条事件若是「自己发出的回复」，返回正文；否则 undefined。
 *
 * 「自己发出」的判据只有 turn.ts 的 isSelfAuthored（含原生 QQ 的 qq.self、
 * QQ Better 的 qq.sent + outbound、内部来源）。这里只保留本模块独有的两条：
 * - 当轮附注、回执等内部事件不是回复：内部来源里只有主动联系（isProactiveSent）算；
 * - 附注事件类型明确排除。
 */
export function ownReplyText(event: EventEnvelope): string | undefined {
  const type = typeof event.type === 'string' ? event.type : '';
  if (type === TURN_NOTE_TYPE || type.endsWith('.turn_note')) return undefined;
  if (!isSelfAuthored(event)) return undefined;
  if (event.origin === 'internal' && !isProactiveSent(event)) return undefined;
  const text = messageText(event).trim();
  return text === '' ? undefined : text;
}

/* ── 谈话归属：从目标会话派生，不拿出站的 senderKey ───────────── */

/** 信封上标明目标会话的字段：conv 是 QQ 的 `{kind,id}`，target 是同类形状。 */
const CONVERSATION_META_KEYS = ['conv', 'target'] as const;

/**
 * 一条事件属于哪个谈话。
 *
 * 出站事件的 senderKey 是 bot 自己的账号，不能当谈话键（否则所有会话合并、
 * 档案永远读不到）。优先取目标会话（meta.conv / meta.target，字符串或对象），
 * 其次对入站事件用发送者键（群键 / 私聊键），最后退回宿主会话键。
 */
export function conversationOfEvent(event: EventEnvelope): string {
  const meta = event.meta ?? {};
  for (const key of CONVERSATION_META_KEYS) {
    const address = sessionAddressOf(meta[key]);
    if (address !== undefined) return address;
  }
  if (!isSelfAuthored(event)) {
    const senderKey = typeof event.senderKey === 'string' ? event.senderKey.trim() : '';
    if (senderKey !== '') return conversationKeyOf(new Set([senderKey]), sessionKeyOf(event));
  }
  return sessionKeyOf(event);
}

/** 信封上可能记录模型名的字段（宿主不保证有；没有就用当前模型）。 */
const MODEL_META_KEYS = ['model', 'modelName', 'model_id'] as const;

/**
 * 一条事件对应的模型名：信封上写了就用它，否则用当前模型。
 * 家族因此不再整批取当前值：同一批里模型切换前后的样本各归各的家族。
 */
export function modelOfEvent(event: EventEnvelope, fallback: string): string {
  const meta = event.meta ?? {};
  for (const key of MODEL_META_KEYS) {
    const value = meta[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 120);
  }
  return fallback;
}

/* ── 维护：把新的自己回复折进档案 ─────────────────────────────── */

export interface HumanizerMaintenanceContext {
  /** 只读事件库；维护不写事件。 */
  readonly store: EventStoreReader;
  readonly latestCursor: number;
  readonly state: ImplementationState;
  /** 当前模型名（只读事实，不调模型）；空串按通用家族。 */
  readonly model: string;
  readonly retentionDays: number;
  readonly now: number;
  /** 一个读取窗口的大小。 */
  readonly scanLimit?: number;
  /** 一次维护最多读几个窗口。 */
  readonly scanWindows?: number;
}

export interface HumanizerMaintenanceResult {
  readonly folded: number;
  readonly cursor: number;
  /** 还没读到的积压条数（窗口上限到了）：下次维护继续，不丢。 */
  readonly remaining?: number;
  /** 坏档原因：有值时什么都不写（fail-closed，不覆盖原文件）。 */
  readonly discarded?: string;
}

const eventTimeOf = (event: EventEnvelope, fallback: number): number => {
  const parsed = Date.parse(event.ts);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * 读新事件、只取自己的回复、按谈话 × 模型家族累计，然后落盘。
 *
 * - 首次维护只立游标基线（从当前末尾开始），不追挂载前的历史；
 * - 他人的来信只用于推进游标，正文从不进入档案；
 * - 有界窗口循环：每次只查一段游标区间（区间长度等于窗口大小，事件至多一窗），
 *   按时间顺序折叠；积压超过窗口上限时游标停在已处理的区间末尾，下次继续，
 *   不跳到末尾、不重复、不静默丢样本；
 * - 坏档时不写：保留现场，附注也不据此提示。
 */
export function maintainHumanizerProfile(
  ctx: HumanizerMaintenanceContext,
): HumanizerMaintenanceResult {
  const latest = Math.max(0, Math.floor(ctx.latestCursor));
  let raw: unknown;
  try {
    raw = ctx.state.read(HUMANIZER_STATE_NAME);
  } catch (error) {
    return {
      folded: 0,
      cursor: 0,
      discarded: error instanceof Error ? error.message : String(error),
    };
  }
  // 首次运行：只立游标基线（从当前末尾开始），不追挂载前的历史。
  if (raw === undefined) {
    ctx.state.write(HUMANIZER_STATE_NAME, { ...emptyHumanizerData(), lastCursor: latest });
    return { folded: 0, cursor: latest };
  }
  const archive: HumanizerArchive = readHumanizerArchive(raw);
  if (archive.discarded !== undefined) {
    return { folded: 0, cursor: 0, discarded: archive.discarded };
  }
  const data: HumanizerData = archive.data;
  const retentionDays = retentionDaysOf(ctx.retentionDays);
  const pruned = sweepRetention(data, ctx.now, retentionDays);

  // 事件库回退（换库/清空）：游标跟到末尾，不往回读。
  if (latest < data.lastCursor) {
    data.lastCursor = latest;
    saveHumanizerArchive(ctx.state, data);
    return { folded: 0, cursor: latest };
  }
  if (latest === data.lastCursor) {
    if (pruned > 0) saveHumanizerArchive(ctx.state, data);
    return { folded: 0, cursor: latest };
  }

  const limit = Math.max(1, Math.floor(ctx.scanLimit ?? HUMANIZER_SCAN_LIMIT));
  const maxWindows = Math.max(1, Math.floor(ctx.scanWindows ?? HUMANIZER_SCAN_WINDOWS));
  let from = data.lastCursor + 1;
  let processedThrough = data.lastCursor;
  let folded = 0;
  for (let window = 0; window < maxWindows && from <= latest; window += 1) {
    // 区间宽度正好一窗：宿主至多返回一窗事件，返回的是整个区间，
    // 不依赖「返回最老还是最新」的宿主口径。
    const to = Math.min(latest, from + limit - 1);
    const events = ctx.store.range({ fromCursor: from, toCursor: to, limit });
    for (const event of events) {
      const text = ownReplyText(event);
      if (text === undefined) continue;
      const model = modelOfEvent(event, ctx.model);
      const family = modelFamilyOf(model);
      const profile = foldOutput(data, {
        conversation: conversationOfEvent(event),
        family: family.id,
        label: family.label,
        model,
        text,
        at: eventTimeOf(event, ctx.now),
      });
      if (profile !== undefined) folded += 1;
    }
    // 游标区间内的条目要么已返回、要么不存在：这一段可以整体记为已处理。
    processedThrough = to;
    from = to + 1;
  }
  data.lastCursor = processedThrough;
  const remaining = latest - processedThrough;
  saveHumanizerArchive(ctx.state, data);
  return { folded, cursor: processedThrough, ...(remaining > 0 ? { remaining } : {}) };
}

/* ── 当轮附注：唯一对模型可见的输出 ───────────────────────────── */

/**
 * 当轮附注提供者：按场景裁剪，只读当前谈话的口风档案，给一行校准。
 * - 场景与谈话种类不符（或 quiet）时连模块静态正文一起收掉；
 * - 坏档 fail-closed：不给提示；
 * - 档案按谈话隔离：只读当前谈话，不借别的会话；
 * - 模型家族只由模型名推出，不调模型。
 */
export const humanizerTurnNote: TurnNoteProvider = (
  ctx: TurnNoteContext,
): string | TurnNoteDecision | undefined => {
  // 场景和候选档案取最后一封来信，避免历史群键把后续私聊当成群聊。
  // 下方 moduleScopeOf 仍核对完整的发送者集合，位置混杂时不放宽档案读取。
  const scope = speakerScopeOf(new Set([ctx.latestSenderKey]), ctx.speakerIds, ctx.triggers, ctx.sessionKey);
  // 工作场景不注入：静态说明与校准一起收掉（旧变体的「工作语境不注入」）。
  if (scope.work) return { suppressStatic: true };
  const match = sceneMatchOf(sceneOf(ctx.panel?.('humanizer.scene')), scope.channel, scope.work);
  if (!match.allows) return match.mismatch ? { suppressStatic: true } : undefined;
  const archive = loadHumanizerArchive(ctx.state);
  if (archive.discarded !== undefined) return undefined;
  const family = modelFamilyOf(ctx.modelName?.() ?? '');
  const read = (key: string): unknown => ctx.panel?.(key);
  const module = moduleScopeOf({
    ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
    sessionId: ctx.sessionKey,
    senderKeys: ctx.senderKeys,
    speakerIds: ctx.speakerIds,
    triggers: ctx.triggers,
    scene: sceneOf(ctx.panel?.('humanizer.scene')),
    now: ctx.now.getTime(),
  });
  return hintFor(archive.data, scope.conversationKey, family.id, {
    now: ctx.now.getTime(),
    settings: hintSettingsOf({
      retentionDays: read('humanizer.retentionDays'),
      minSamples: read('humanizer.minSamples'),
      maxTells: read('humanizer.maxTells'),
      budget: read('humanizer.promptBudget'),
    }),
    scope: module,
  });
};

/**
 * 附注提供者：只提供当轮附注，不是工具。
 *
 * 它需要读本会话的档案（session.read.humanizer），但没有可被模型调用的 run：
 * 类型是 RegisteredTurnNoteProvider（只有 provide），不进工具实现表。
 * 工坊的工具校验只看共享包的 BUILTIN_IMPLEMENTATIONS，因此不可能把它绑成
 * 一个永远失败的工具。
 */
export const HUMANIZER_CALIBRATE: RegisteredTurnNoteProvider = {
  id: HUMANIZER_DESCRIPTOR.implementationId,
  description: '口风校准：当轮附注提供者，不暴露为工具。',
  permissions: ['session.read.humanizer'],
  provide: humanizerTurnNote,
};
