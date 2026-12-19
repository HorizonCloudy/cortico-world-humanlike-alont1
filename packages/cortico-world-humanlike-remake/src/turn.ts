/**
 * 当轮事件附注（turn_event 通道）：随轮投递，不写系统前缀，不单独唤醒模型。
 *
 * 归一化只做能从 EventEnvelope 直接读出的事实，不猜：
 * - direct_request：本批任一封来信的「本人正文」带问句/请求标记（问号、明确的疑问或请求
 *   用词），或被显式 @。不再把私聊里的每句话都算请求：私聊闲聊和群聊一样要过同一套标记。
 * - speaker_known / speaker_unknown：本批每封来信都能从 meta 里认出发言人 id 才是 known；
 *   有一封认不出就是 unknown（保守合并，不让一封匿名信借另一封的身份）。
 * - scene_private / scene_group：senderKey 的 private: / group: 前缀；一批里两种都出现就都记。
 *
 * 引用与本人正文：
 * - 平台常把引用原话并进正文。本人正文 = 信封正文去掉引用原话（全部出现）。
 * - 引用只从信封上明确标出的 quote / quoted / reply 字段读（字符串，或对象里的
 *   text / messageText / content）。这些是当前已知的信封形状；没有真实信封样例前属
 *   Speculative，由 test/turn.test.ts 钉住假设，拿到真实样例（可脱敏）后再补。
 * - 引用被截断（带省略号）或在正文里找不到时，无法可靠剥离：本人正文记为空、记 ambiguous。
 *   宁可当「只有引用」（不挂载），也不把别人的提问当成本人的请求。
 *
 * 多会话：事件信封没有 session id（ToolCallContext.role 是 Persona 的 session id，与事件
 * 没有公开映射）。TurnContext 按 sessionKeyOf 分组，键优先取 meta 里的显式会话字段，
 * 再退到 senderKey（会话/频道键）。工具入口用 ctx.role 精确取自己的那一份；取不到就按无
 * 上下文处理（fail-closed），绝不借用别的会话的事实。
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
 * 不受影响。引用（quoted_only）已接上；转发、历史等仍留在词表外，等有真实事件形状再补。
 */
import type { EventEnvelope, EventTag } from 'cortico/core/types.ts';
import type { WorldHost } from 'cortico/core/types.ts';
import { TRIGGER_VOCABULARY, planTurn, triggerTokensOf } from 'humanlike-playbook-schema';
import type { ModuleManifest, TurnFacts, TurnPlan } from 'humanlike-playbook-schema';
import { WORLD_ID } from './identity.ts';
import type { IncomingImageBlob } from './registry.ts';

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
 * 其余词（forwarded_only、history_only、scene_shared、
 * module_disabled、no_authorization、pack_disabled、quiet_hours）要等真实归一化。
 */
export const TURN_TRIGGER_TOKENS: ReadonlySet<string> = new Set([
  'always',
  'direct_request',
  'time_related',
  'quoted_only',
  'speaker_known',
  'speaker_unknown',
  'scene_private',
  'scene_group',
  'scene_work',
]);

/**
 * 没有当轮上下文（静态前缀、list、exec）时能评估的触发词：只有发言人两态。
 * 引用、场景、静默等事实在没有来信时无从判断；引用它们的模块在这些入口不挂载。
 * 它是 TURN_TRIGGER_TOKENS 的子集，有当轮上下文时直接用后者，不做并集。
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

/**
 * 引用原话可能出现的信封字段；平台各自命名，只认这几种明确位置。
 * 形状来自已知平台的常见字段，属 Speculative：没有真实信封样例前不扩大猜测范围。
 */
const QUOTE_KEYS = ['quote', 'quoted', 'reply'] as const;
const QUOTE_TEXT_FIELDS = ['text', 'messageText', 'content'] as const;

/**
 * 被引用的原话：只从信封上明确标出的引用字段取，不从正文里猜。
 * 字符串直接用；对象取常见的正文键。取不到就是空串。
 */
export function quotedTextOf(meta: Record<string, unknown> | undefined): string {
  if (meta === undefined) return '';
  for (const key of QUOTE_KEYS) {
    const value = meta[key];
    if (typeof value === 'string') {
      const text = value.trim();
      if (text !== '') return text;
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    for (const field of QUOTE_TEXT_FIELDS) {
      const text = record[field];
      if (typeof text === 'string' && text.trim() !== '') return text.trim();
    }
  }
  return '';
}

/** 本人正文的判定结果：剥离引用后剩下的正文，以及引用是否可可靠剥离。 */
export interface OwnBody {
  /** 去掉引用后的本人正文；无法可靠判断时为空串。 */
  readonly text: string;
  /** 信封里出现过引用原话。 */
  readonly quoted: boolean;
  /** 引用存在但不能可靠地从正文里剥离（被截断、在正文里找不到）。 */
  readonly ambiguous: boolean;
}

/** 引用被截断的标记；带它就无法知道略掉了什么。 */
const ELLIPSIS = /(?:…|⋯|\.\.\.)/;

/** 平台包裹引用的常见括号对；匹配时先剥掉。 */
const WRAPPER_PAIRS: readonly (readonly [string, string])[] = [
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['"', '"'],
  ['【', '】'],
  ['[', ']'],
  ['（', '）'],
  ['(', ')'],
];

/** 只剩空白与标点（例如引用剥掉后留下的括号）时视为没有本人正文。 */
const FILLER_ONLY = /^[\s\p{P}]*$/u;

function stripWrappers(value: string): string {
  let text = value.trim();
  for (;;) {
    const pair = WRAPPER_PAIRS.find(
      ([open, close]) => text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close),
    );
    if (pair === undefined) return text;
    text = text.slice(pair[0].length, text.length - pair[1].length).trim();
  }
}

/** 去掉 needle 的全部出现；返回剩余正文与去掉的次数。 */
function removeAll(text: string, needle: string): { readonly text: string; readonly removed: number } {
  if (needle === '') return { text, removed: 0 };
  let out = text;
  let removed = 0;
  for (;;) {
    const at = out.indexOf(needle);
    if (at < 0) break;
    out = `${out.slice(0, at)}${out.slice(at + needle.length)}`;
    removed += 1;
  }
  return { text: out, removed };
}

/**
 * 本人正文：信封正文去掉被引用的原话（全部出现，不只第一处）。
 * 引用带省略号、剥掉括号后为空、或在正文里找不到时，不把剩下的整段当本人正文。
 */
export function ownBodyOf(event: Pick<EventEnvelope, 'text' | 'meta'>): OwnBody {
  const text = messageText(event);
  const rawQuote = quotedTextOf(event.meta);
  if (rawQuote === '') return { text: text.trim(), quoted: false, ambiguous: false };

  const quote = stripWrappers(rawQuote);
  if (quote === '' || ELLIPSIS.test(rawQuote) || ELLIPSIS.test(quote)) {
    // 引用被截断：不知道略掉了什么，不能把正文当本人原话。
    return { text: '', quoted: true, ambiguous: true };
  }
  const stripped = removeAll(text, quote);
  if (stripped.removed === 0) {
    // 平台可能改写、截断或只给摘要：引用在正文里找不到时不猜。
    return { text: '', quoted: true, ambiguous: true };
  }
  const rest = stripped.text.trim();
  return { text: FILLER_ONLY.test(rest) ? '' : rest, quoted: true, ambiguous: false };
}

/** 问号：最可靠的问句标记。 */
const QUESTION_MARK = /[?？]/;

/**
 * 工作/技术请求的标记：与旧 src/scenes.ts 的 isWorkRequest 同一套判据
 * （只移植，不 import 根 src）。命中的一轮按 scene_work 处理，模块可据此裁剪。
 *
 * 每个英文标记都带词边界：`diff` 不能命中 different，`commit` 不能命中 commitment，
 * `CI` 不能命中 sci-fi（sci 里的 ci 后面正好是连字符，正是旧写法误命中的地方）。
 */
const WORK_MARKERS = /(?:PR\s*#?\d+|\btypecheck\b|\bnpm\s+run\b|单元测试|\bCI\b|堆栈|\bdiff\b|\bcommit\b)/i;
const WORK_TOPICS = /(?:源码|报错|issue|重构|架构)/i;

export function isWorkRequest(text: string): boolean {
  return WORK_MARKERS.test(text) || (text.length >= 10 && WORK_TOPICS.test(text));
}

/**
 * 时间/时段/日期的封闭标记集：只在本人正文里出现这些词时记 time_related。
 * 故意不收裸的「早」「晚」「点」「号」：早安、来晚了、差点、三号仓库 都不是在问时间。
 * 数字加量词（3点、12号）单独认；中文数字只认「三点」「一点半」这类钟点，
 * 「一点小事」不算。
 */
const TIME_RELATED_WORDS =
  /(?:现在|今天|明天|昨天|前天|后天|今晚|明早|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|深夜|凌晨|清晨|周末|这周|本周|下周|上周|星期|礼拜|什么时候|多久|多长时间|时间|日期|时差|倒计时|\d{1,2}\s*[点号]|[零二两三四五六七八九十]{1,3}\s*点|一点(?:半|钟|整)|半点|半小时|小时|分钟|秒钟)/;

/** 本人正文是否与时间有关；turnTriggersOf 用它记 time_related。 */
export function isTimeRelated(text: string): boolean {
  return TIME_RELATED_WORDS.test(text);
}

/**
 * 明确的疑问/请求用词。故意不收裸的「呢」「吗」「什么」「啥」「谁」「多少」：
 * 「今天天气不错呢」「没什么」这类闲聊不该被当成请求。只保留一问就成立的说法。
 */
const REQUEST_WORDS =
  /(怎么|怎样|为什么|为何|哪个|哪里|哪儿|如何|请问|查一下|查查|解释|说说|讲讲|告诉我|帮我|是不是|有没有|能不能|可不可以|几点|(?<!没)(是什么意思|啥意思))/;

/**
 * 这条本人正文是否像在直接问事或找本人说话。
 * 不再按私聊放行：私聊和群聊用同一套标记，@ 仍然算显式找本人。
 */
function asksDirectly(text: string, meta: Record<string, unknown> | undefined): boolean {
  if (QUESTION_MARK.test(text) || REQUEST_WORDS.test(text)) return true;
  const fields = meta ?? {};
  return fields['atMe'] === true || fields['mentioned'] === true;
}

/**
 * 像提问/请求的来信：与 direct_request 同一套判定。
 * 词典用它排除「早先的提问」，不另写一套问句规则。
 */
export function isRequestEvent(event: EventEnvelope): boolean {
  const body = ownBodyOf(event);
  return body.text !== '' && asksDirectly(body.text, event.meta);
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
 * bot 自己发出的事件：内部来源，或信封上的本人/出站标记。词典和历史都不读它。
 *
 * 平台形状也收在这里，调用方不再各认一遍：
 * - 原生 QQ 世界把已发出的回复记成 `qq.self`（source `qq`）；
 * - QQ Better 记成 `qq.sent` + `direction: outbound`（由出站标记覆盖）。
 */
export function isSelfAuthored(event: EventEnvelope): boolean {
  if (event.origin === 'internal') return true;
  if (INTERNAL_SOURCES.has(event.source)) return true;
  const meta = event.meta ?? {};
  const type = typeof event.type === 'string' ? event.type : '';
  return (
    meta['direction'] === 'outbound' ||
    meta['self'] === true ||
    meta['isSelf'] === true ||
    meta['bot'] === true ||
    meta['fromSelf'] === true ||
    type === 'qq.self'
  );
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
  // 自己发出的（bot/内部来源）与出站回显都不是来信；标记只此一份。
  if (isSelfAuthored(event)) return false;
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
 * direct_request 任一封本人正文像在问事即成立；quoted_only 只在整批有引用且没有
 * 本人正文时成立（只引用别人的提问，不算本人的请求）；发言人有一封认不出就是 unknown；
 * 场景按出现过的前缀逐个记录；本人正文像技术/工作请求时记 scene_work。
 */
export function turnTriggersOf(incoming: readonly EventEnvelope[]): ReadonlySet<string> {
  const triggers = new Set<string>();
  if (incoming.length === 0) return triggers;
  let speakerKnown = true;
  let quoted = false;
  let hasOwnBody = false;
  for (const event of incoming) {
    const body = ownBodyOf(event);
    if (body.text !== '') {
      hasOwnBody = true;
      if (asksDirectly(body.text, event.meta)) triggers.add('direct_request');
      if (isTimeRelated(body.text)) triggers.add('time_related');
      if (isWorkRequest(body.text)) triggers.add('scene_work');
    }
    if (body.quoted) quoted = true;
    if (speakerOf(event.meta) === '') speakerKnown = false;
    const route = typeof event.senderKey === 'string' ? event.senderKey : '';
    if (route.startsWith('private:')) triggers.add('scene_private');
    else if (route.startsWith('group:')) triggers.add('scene_group');
  }
  if (quoted && !hasOwnBody) triggers.add('quoted_only');
  triggers.add(speakerKnown ? 'speaker_known' : 'speaker_unknown');
  return triggers;
}

/** meta 里可能带会话身份的字段；按优先级取第一个非空会话地址。 */
const SESSION_META_KEYS = ['sessionKey', 'sessionId', 'session', 'conv'] as const;

/**
 * 会话地址归一：字符串原样；对象取 `kind:id`（QQ 的 conv 是
 * `{kind: 'private'|'group', id, address?}`，与根 src/qq-messages.ts 同一形状）。
 * `address` 与拼出的键不一致时不猜，当作没有地址。
 */
export function sessionAddressOf(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? undefined : text;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const kind = typeof record['kind'] === 'string' ? record['kind'].trim().toLowerCase() : '';
  const rawId = record['id'];
  const id =
    typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && rawId.trim() !== ''
        ? rawId.trim()
        : '';
  if (kind === '' || id === '') return undefined;
  const key = `${kind}:${id}`;
  const address = record['address'];
  if (typeof address === 'string' && address !== '' && address !== key) return undefined;
  return key;
}

/**
 * 事件所属会话的键。宿主不在 EventEnvelope 上带 session id，所以先取 meta 的显式会话
 * 字段（字符串或 QQ 的 conv 对象），再退到 senderKey（会话/频道键）；都没有就是空串。
 *
 * 注意：出站事件的 senderKey 是 bot 自己的账号，不代表谈话；需要谈话归属的调用方
 * （如口风档案）应先看 conv/target，见 humanizer 的 conversationOfEvent。
 */
export function sessionKeyOf(event: EventEnvelope): string {
  const meta = event.meta ?? {};
  for (const key of SESSION_META_KEYS) {
    const address = sessionAddressOf(meta[key]);
    if (address !== undefined) return address;
  }
  return typeof event.senderKey === 'string' ? event.senderKey.trim() : '';
}

/** 一个会话在最近一批来信上的事实；工具入口按会话取，不跨会话共用。 */
export interface TurnContext {
  readonly sessionKey: string;
  /** 本会话最近一批来信的起始游标：历史读取的上界（不含）。 */
  readonly fromCursor: number;
  /** 本会话最近一批来信的末条游标。 */
  readonly lastCursor: number;
  readonly triggers: ReadonlySet<string>;
  /** 本会话当轮能评估的触发词。 */
  readonly evaluable: ReadonlySet<string>;
  /** 本会话观察到过的发送者键；词典按它限定读取范围。 */
  readonly senderKeys: ReadonlySet<string>;
  /**
   * 最近一批来信里的发言人 id（信封 sender 字段归一化）。
   * 只认这一批：上一批的人不再算「当前发言人」。交情等模块按它限定身份，
   * 不接受模型自报的名字。
   */
  readonly speakerIds: ReadonlySet<string>;
  /**
   * 本批来信里最晚的信封时刻（EventEnvelope.ts）；时间戳都解析不了时为 undefined。
   * 闲置判定用它，不用进程时钟去猜「多久没来了」。
   */
  readonly lastIncomingAt?: Date;
  /**
   * 最后一封来信的发送者键：混合批次里判「当前是群聊还是私聊」只看它，
   * 不用整批累积的 senderKeys（那会把上一封的群带进下一封私聊）。
   */
  readonly latestSenderKey: string;
  /** 最后一封来信是否明确点到本人（信封 atMe / mentioned）。判定在 group 的附注里。 */
  readonly latestAtMe: boolean;
  readonly latestMentioned: boolean;
  /** 最后一封来信是否有直接请求标记（与 direct_request 同一套 asksDirectly 判定）。 */
  readonly latestDirectRequest: boolean;
  /**
   * 本批来信携带的图片附件引用（只有句柄与描述，不含字节）。
   * 自动选图只看这里：历史附件不属于这一轮，读取它会把上一张图并进新记录。
   */
  readonly imageBlobs: readonly IncomingImageBlob[];
}

/**
 * 按会话分组，把一批来信合并成各自的 TurnContext。
 * senderKeys 与该会话上一份上下文合并：同一会话里的历史发送者仍属本会话。
 */
export function turnContextsOf(
  incoming: readonly EventEnvelope[],
  previous?: ReadonlyMap<string, TurnContext>,
): Map<string, TurnContext> {
  const groups = new Map<string, EventEnvelope[]>();
  for (const event of incoming) {
    const key = sessionKeyOf(event);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [event]);
    else group.push(event);
  }

  const contexts = new Map<string, TurnContext>();
  for (const [sessionKey, group] of groups) {
    const senderKeys = new Set<string>(previous?.get(sessionKey)?.senderKeys ?? []);
    /** 这一批的最后一封：场合与「点到你」只按它判，不被前面的来信带偏。 */
    const latest = group[group.length - 1]!;
    // 发言人只取本批：上一批的人不是当前发言人。
    const speakerIds = new Set<string>();
    const imageBlobs: IncomingImageBlob[] = [];
    let lastIncomingMs: number | undefined;
    for (const event of group) {
      const senderKey = typeof event.senderKey === 'string' ? event.senderKey.trim() : '';
      if (senderKey !== '') senderKeys.add(senderKey);
      const speaker = speakerOf(event.meta);
      if (speaker !== '') speakerIds.add(speaker);
      for (const blob of event.blobs ?? []) {
        if (!blob.mime.toLowerCase().startsWith('image/')) continue;
        imageBlobs.push({
          handle: blob.handle,
          mime: blob.mime,
          ...(blob.name === undefined ? {} : { name: blob.name }),
          fallbackText: blob.fallbackText,
          senderKey,
          ...(speaker === '' ? {} : { senderId: speaker }),
        });
      }
      const ms = Date.parse(event.ts);
      if (Number.isFinite(ms)) lastIncomingMs = lastIncomingMs === undefined ? ms : Math.max(lastIncomingMs, ms);
    }
    contexts.set(sessionKey, {
      sessionKey,
      fromCursor: Math.min(...group.map((event) => event.cursor)),
      lastCursor: Math.max(...group.map((event) => event.cursor)),
      triggers: turnTriggersOf(group),
      evaluable: TURN_TRIGGER_TOKENS,
      senderKeys,
      speakerIds,
      imageBlobs,
      ...(lastIncomingMs === undefined ? {} : { lastIncomingAt: new Date(lastIncomingMs) }),
      // 混合批次按最后一封判当前场合与「点到你」：前面几封的键不再代表这一封。
      latestSenderKey: latest.senderKey?.trim() ?? '',
      latestAtMe: latest.meta?.['atMe'] === true,
      latestMentioned: latest.meta?.['mentioned'] === true,
      latestDirectRequest: asksDirectly(ownBodyOf(latest).text, latest.meta),
    });
  }
  return contexts;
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
 * 模块引用、但本次无法评估的触发词。
 * 词表外的触发词不算：它们交给共享 planTurn 报 unknown_trigger，诊断更准确。
 */
export function missingTriggerTokens(
  module: ModuleManifest,
  evaluable: ReadonlySet<string>,
): string[] {
  const tokens = [...new Set([...triggerTokensOf(module.when), ...module.unless])];
  return tokens.filter(
    (token) => token !== 'always' && TRIGGER_VOCABULARY.includes(token) && !evaluable.has(token),
  );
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
    const tokens = [...triggerTokensOf(module.when), ...module.unless];
    if (tokens.some((token) => !TRIGGER_VOCABULARY.includes(token))) {
      usable.push(module);
      continue;
    }
    const missing = missingTriggerTokens(module, evaluable);
    if (missing.length > 0) {
      unevaluable.push({ id: module.id, tokens: missing });
      continue;
    }
    usable.push(module);
  }
  return { plan: planTurn(usable, facts), unevaluable };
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
