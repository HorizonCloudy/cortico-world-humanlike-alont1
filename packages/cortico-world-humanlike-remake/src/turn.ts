/**
 * 当轮事件附注（turn_event 通道）：随轮投递，不写系统前缀，不单独唤醒模型。
 *
 * 归一化只做能从 EventEnvelope 直接读出的事实，不猜：
 * - direct_request：本批任一来信正文非空（附注只在有来信时才有机会渲染）。
 * - speaker_known / speaker_unknown：本批每封来信都能从 meta 里认出发言人 id 才是 known；
 *   有一封认不出就是 unknown（保守合并，不让一封匿名信借另一封的身份）。
 * - scene_private / scene_group：senderKey 的 private: / group: 前缀；一批里两种都出现就都记。
 * 引用、转发、历史等更细的事实留给样包端到端（#6）按真实事件形状补。
 *
 * 与旧世界 src/chat-events.ts、src/modules/affinity/world.ts、src/qq-messages.ts 的有意差异：
 * - 旧 affinity 只排 outbound/self；这里同 qq-messages 一样也排 isSelf/bot/fromSelf。
 * - 旧实现按平台分支；这里是通用壳，只认信封上的通用字段（origin、contextDelivery、
 *   ephemeral、direction、materialKind、sourceEvent、notice/replay/backfill/history、batchCount）。
 * - 旧 ChatObserver 逐事件推进游标；这里一批合并成一份事实，附注只投一条。
 * 上述差异都由 test/turn.test.ts 钉住。
 *
 * 触发词可评估性（fail-closed）：
 * 词表里的词不一定每一轮都能判。模块引用了本轮无法评估的词时，一律不挂载并记入
 * unevaluable，而不是让 unless 永不命中（那等于 fail-open）。纯提示词包只用 always，
 * 不受影响。等 #6 接上引用/转发/历史的真实归一化，再把对应的词加进 TURN_TRIGGER_TOKENS。
 */
import type { EventEnvelope, EventTag } from 'cortico/core/types.ts';
import type { WorldHost } from 'cortico/core/types.ts';
import { TRIGGER_VOCABULARY, planTurn } from 'humanlike-playbook-schema';
import type { ModuleManifest, TurnFacts, TurnPlan } from 'humanlike-playbook-schema';
import { channelTexts } from './channels.ts';
import { WORLD_ID } from './identity.ts';

/** 附注事件类型；describe.events 与推送共用。 */
export const TURN_NOTE_TYPE = `${WORLD_ID}.turn_note`;

/** 只读当前状态；同一 source/type 在交接记录里只保留最后一条。 */
export const TURN_NOTE_TAGS: readonly EventTag[] = ['snapshot'];

/** 壳自己的事件来源；内部来源不是来信（对应旧世界按模块 id 排除的那条判据）。 */
const INTERNAL_SOURCES: ReadonlySet<string> = new Set([WORLD_ID]);

/** 一次附注渲染最多读多少条事件：长停用后不把整段历史一次拉进内存。 */
export const TURN_SCAN_LIMIT = 200;

/**
 * 当轮附注里能评估的触发词。
 * 其余词（quoted_only、forwarded_only、history_only、scene_shared、scene_work、
 * module_disabled、no_authorization、pack_disabled、quiet_hours）要等真实归一化。
 */
export const TURN_TRIGGER_TOKENS: ReadonlySet<string> = new Set([
  'always',
  'direct_request',
  'speaker_known',
  'speaker_unknown',
  'scene_private',
  'scene_group',
]);

/**
 * 没有当轮上下文（静态前缀、list、exec）时能评估的触发词：只有发言人两态。
 * 引用、场景、静默等事实在没有来信时无从判断；引用它们的模块在这些入口不挂载。
 */
export const CONTEXT_FREE_TRIGGER_TOKENS: ReadonlySet<string> = new Set([
  'always',
  'speaker_known',
  'speaker_unknown',
]);

/** 没有当轮上下文时使用的发言人事实：一律 unknown。 */
export const CONTEXT_FREE_TRIGGERS: ReadonlySet<string> = new Set(['speaker_unknown']);

/**
 * 正文取发言人的原话，不取给模型看的完整信封。
 * 群聊信封可能附带历史、其他人的引文或投递说明，不能据此判断本人的口气
 * （与旧 src/chat-events.ts 的 chatText 同一条守卫）。
 */
export function messageText(event: Pick<EventEnvelope, 'text' | 'meta'>): string {
  const text = event.meta?.['messageText'];
  if (typeof text === 'string') return text;
  const conv = event.meta?.['conv'];
  if (
    typeof conv === 'string' &&
    conv.startsWith('group:') &&
    (event.meta?.['channel'] === 'qq' || event.meta?.['senderPrivate'] || event.meta?.['messages'])
  ) {
    return '';
  }
  return typeof event.text === 'string' ? event.text : '';
}

/** 发言人 id；只认旧世界已经在用的 meta 位置，找不到就是空。 */
export function speakerOf(meta: Record<string, unknown> | undefined): string {
  if (meta === undefined) return '';
  const sender =
    typeof meta['sender'] === 'object' && meta['sender'] !== null
      ? (meta['sender'] as Record<string, unknown>)
      : {};
  const user =
    typeof meta['user'] === 'object' && meta['user'] !== null ? (meta['user'] as Record<string, unknown>) : {};
  const candidates = [
    sender['openid'],
    meta['senderId'],
    meta['userId'],
    meta['sender_id'],
    meta['user_id'],
    meta['user'],
    user['id'],
  ];
  for (const id of candidates) {
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return String(id);
    if (typeof id === 'string' && id.trim() !== '' && id.length <= 128) return id.trim();
  }
  return '';
}

/**
 * 真正进上下文的来信：外部来源、未归档、非临时，不是自己发出的，
 * 也不是通知、回放、补拉或内部来源。
 */
export function isIncomingEvent(event: EventEnvelope): boolean {
  if (event.origin !== 'external') return false;
  if (event.contextDelivery === 'archive-only' || event.ephemeral === true) return false;
  const meta = event.meta ?? {};
  if (meta['contextDelivery'] === 'archive-only' || meta['ephemeral'] === true) return false;
  if (
    meta['direction'] === 'outbound' ||
    meta['self'] === true ||
    meta['isSelf'] === true ||
    meta['bot'] === true ||
    meta['fromSelf'] === true
  ) {
    return false;
  }
  if (meta['materialKind'] || meta['sourceEvent']) return false;
  // 通知、拍一拍、补拉、历史、回放都不是这一轮的新来信。
  if (meta['notice_type'] || meta['noticeType'] || meta['pokeFrom'] != null) return false;
  if (meta['backfill'] === true || meta['history'] === true || meta['replay'] === true) return false;
  // QQ Final 的批次信封：batchCount === 0 表示没有真实消息。
  if (event.type === 'qq.message' && meta['batchCount'] === 0) return false;
  if (INTERNAL_SOURCES.has(event.source)) return false;
  const type = typeof event.type === 'string' ? event.type : '';
  return type === 'message' || type === 'console.input' || type.endsWith('.message');
}

/** 一批事件里的来信，保持原序。 */
export function incomingEvents(events: readonly EventEnvelope[]): EventEnvelope[] {
  return events.filter(isIncomingEvent);
}

/**
 * 把一批来信合并成触发事实。
 * direct_request 任一封有正文即成立；发言人有一封认不出就是 unknown；
 * 场景按出现过的前缀逐个记录。
 */
export function turnTriggersOf(incoming: readonly EventEnvelope[]): ReadonlySet<string> {
  const triggers = new Set<string>();
  if (incoming.length === 0) return triggers;
  let speakerKnown = true;
  for (const event of incoming) {
    if (messageText(event).trim() !== '') triggers.add('direct_request');
    if (speakerOf(event.meta) === '') speakerKnown = false;
    const route = typeof event.senderKey === 'string' ? event.senderKey : '';
    if (route.startsWith('private:')) triggers.add('scene_private');
    else if (route.startsWith('group:')) triggers.add('scene_group');
  }
  triggers.add(speakerKnown ? 'speaker_known' : 'speaker_unknown');
  return triggers;
}

/** 引用了本轮无法评估的触发词的模块。 */
export interface UnevaluableModule {
  readonly id: string;
  readonly tokens: readonly string[];
}

export interface EvaluatedPlan {
  readonly plan: TurnPlan;
  /** 不挂载的原因；按模块声明顺序。 */
  readonly unevaluable: readonly UnevaluableModule[];
}

/**
 * 先剔掉引用不可评估触发词的模块，再交给共享 planTurn。
 * 词表外的触发词不在这里拦：让 planTurn 报 unknown_trigger，诊断更准确。
 * 停用/未授权的模块也交给 planTurn，它的 skip 原因更具体。
 */
export function planEvaluated(
  modules: readonly ModuleManifest[],
  evaluable: ReadonlySet<string>,
  facts: TurnFacts,
): EvaluatedPlan {
  const usable: ModuleManifest[] = [];
  const unevaluable: UnevaluableModule[] = [];
  for (const module of modules) {
    if (facts.disabledModules?.has(module.id) || facts.unauthorizedModules?.has(module.id)) {
      usable.push(module);
      continue;
    }
    const tokens = [...module.when, ...module.unless];
    if (tokens.some((token) => !TRIGGER_VOCABULARY.includes(token))) {
      usable.push(module);
      continue;
    }
    const missing = [...new Set(tokens)].filter((token) => token !== 'always' && !evaluable.has(token));
    if (missing.length > 0) {
      unevaluable.push({ id: module.id, tokens: missing });
      continue;
    }
    usable.push(module);
  }
  return { plan: planTurn(usable, facts), unevaluable };
}

/**
 * 只取已挂载且声明 turn_event 的模块正文。
 * 停用、未授权、冲突与去重已由 planTurn 按同一份事实处理；这里不再另判一套。
 */
export function turnNoteText(
  modules: readonly ModuleManifest[],
  files: ReadonlyMap<string, string>,
  plan: TurnPlan,
): string | undefined {
  return channelTexts(modules, files, plan, 'turn_event');
}

/** 宿主事件库的末尾游标；读不到或形状不对时返回 undefined，交给下次重试。 */
export function latestCursorOf(host: WorldHost): number | undefined {
  try {
    const cursor = host.store.latestCursor();
    return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : undefined;
  } catch {
    return undefined;
  }
}
