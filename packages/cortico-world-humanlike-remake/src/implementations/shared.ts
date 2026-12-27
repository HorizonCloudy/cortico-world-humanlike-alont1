/**
 * 实现层共用的小工具：错误形状、参数清洗、场景预设、时间、文本与隐私核对。
 *
 * 默认包的模块与各家族包（memory / social / emotion / corpus）都从这里取，
 * 同一规则不各写一份。
 *
 * `ImplementationArgError` 定义在这里而不是 registry：
 * 实现在 registry 之前加载，从 registry 反向引入会形成运行时环。
 * registry 原样再导出它，外部（operation-journal、测试）的导入路径不变。
 */
import { BUILTIN_IMPLEMENTATIONS } from 'humanlike-playbook-schema';
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { ImplementationContext, ImplementationResult } from '../registry.ts';
import type { ProactiveDeclaration } from '../proactive/types.ts';
import { isIncomingEvent } from '../turn.ts';
import { isRecord } from '../util.ts';

/**
 * 权限面只认共享实现表：壳与工坊同表同结果，壳内不另写一份。
 * 表里没有的 id 在加载期就抛错，不静默降级成空权限（空权限等于最严 C，但那是猜出来的）。
 */
export function permissionsOf(id: string): readonly string[] {
  const info = BUILTIN_IMPLEMENTATIONS.get(id);
  if (info === undefined) throw new Error(`共享实现表缺少 ${id}`);
  return info.permissions ?? [];
}

/**
 * 参数不合法：实现自己判定，壳把它转成「确定失败」回执（可换新 operationId 重试）。
 * 硬契约：必须在任何副作用之前抛出（只做校验，不写外部状态）。
 */
export class ImplementationArgError extends Error {
  override readonly name = 'ImplementationArgError';
}

/**
 * 家族包共用的场景预设名：emotion 与 social 从这一份取，不各写一份。
 * 预设只裁剪「注入什么」，不改状态与工具。
 */
export const SCENE_NAMES = ['default', 'group', 'private', 'quiet'] as const;
export type SceneName = (typeof SCENE_NAMES)[number];

/** 场景预设归一：未知值落回 default，不抛错。 */
export function sceneOf(value: unknown): SceneName {
  return SCENE_NAMES.find((name) => name === value) ?? 'default';
}

/** 谈话的种类：由发送者键决定，不是谈话键本身。 */
export type ChannelKind = 'private' | 'group' | 'unknown';

/** 场景判定的完整结果：允不允许注入、以及是不是「场景本身就不对」。 */
export interface SceneMatch {
  readonly allows: boolean;
  /**
   * 场景与谈话种类不符（含 quiet）：调用方据此把模块的静态正文也收掉。
   * 工作场景的私聊只算「不注入私人内容」，不算不符，静态正文保留。
   */
  readonly mismatch: boolean;
}

/**
 * 这个场景预设在本次谈话里的判定。
 * - default：私聊与群聊都注入；工作场景的私聊不注入私人内容；
 * - group：只在群聊；
 * - private：只在私聊，且不是工作场景；
 * - quiet：完全不注入（工具照常可用）。
 */
export function sceneMatchOf(scene: SceneName, channel: ChannelKind, work: boolean): SceneMatch {
  const mismatch =
    scene === 'quiet' ||
    (scene === 'group' && channel !== 'group') ||
    (scene === 'private' && channel !== 'private');
  const allows =
    scene === 'quiet'
      ? false
      : scene === 'group'
        ? channel === 'group'
        : scene === 'private'
          ? channel === 'private' && !work
          : channel === 'group' || (channel === 'private' && !work);
  return { allows, mismatch };
}

/** 只要布尔结果的调用方用这一份；判定仍只有 sceneMatchOf 一处。 */
export function sceneAllows(scene: SceneName, channel: ChannelKind, work: boolean): boolean {
  return sceneMatchOf(scene, channel, work).allows;
}

/** 按人的内容是否在当前作用域可见：本人私聊、非工作场景、且是这一批唯一发言人。 */
export function personVisibleIn(
  scope: { readonly work: boolean; readonly channel: ChannelKind; readonly person?: string },
  personId: string,
): boolean {
  if (scope.work || scope.channel !== 'private') return false;
  return scope.person !== undefined && scope.person === personId;
}

/** 保留天数夹取：非数字用 fallback；数字夹到 [7,3650] 的整数。 */
export function clampRetentionDays(value: unknown, fallback: number): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(7, Math.min(3650, Math.floor(raw)));
}

/** 注入预算的原始夹取：非数字用 fallback；数字夹到 [min,max] 的整数。上下限由各包给。 */
export function clampBudgetValue(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

/**
 * 按行截断的硬预算：标题也算在预算里；预算连标题都放不下时只截标题，
 * 不整行超限。附注渲染共用这一段，不各写一遍。
 */
export function truncateByLines(header: string, lines: readonly string[], budget: number): string {
  if (header.length > budget) return header.slice(0, budget);
  const kept: string[] = [header];
  let used = header.length;
  for (const line of lines) {
    if (used + 1 + line.length > budget) break;
    kept.push(line);
    used += 1 + line.length;
  }
  return kept.join('\n');
}

/** 字符串参数：去首尾空白；非字符串返回空串。 */
export function argText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 压成一行并截断：状态里存的都是给人看的短句。 */
export function clampText(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max);
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 香农熵（bit）：分布越散越高；空分布是 0。social 与 corpus 的邻字熵共用这一份。 */
export function entropy(counts: Iterable<number>): number {
  const values = [...counts].filter((count) => count > 0);
  const total = values.reduce((sum, count) => sum + count, 0);
  if (total <= 0) return 0;
  let result = 0;
  for (const count of values) {
    const p = count / total;
    result -= p * Math.log2(p);
  }
  return result;
}

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** 状态文件的版本头：读旧档时只认同一大版本，其余当空档。 */
export function versionedRecord(value: unknown, version: number): Record<string, unknown> | undefined {
  const record = recordOf(value);
  return record !== undefined && record['version'] === version ? record : undefined;
}

/** 读本模块的状态档（带版本头）；没有档、版本不符或形状不对时返回 undefined。 */
export function loadState(
  ctx: ImplementationContext,
  name: string,
  version: number,
): Record<string, unknown> | undefined {
  return versionedRecord(ctx.state?.read(name), version);
}

/**
 * 写本模块的状态档。入口没有状态存储时抛错，而不是静默丢掉：
 * 调用方只会看到失败/结果未知，不会听到「记下了」。
 */
export function saveState(ctx: ImplementationContext, name: string, value: unknown): void {
  if (ctx.state === undefined) throw new Error(NO_MODULE_STATE_MESSAGE);
  ctx.state.write(name, value);
}

/** 字段清洗：只取期望类型的值，其余当缺失（旧的脏档不会被原样带回）。 */
export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 数组字段：不是数组就当空数组，元素原样交给调用方逐项清洗。 */
export function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

/**
 * 当前会话里可确定的发言人 id。
 *
 * 参数只接受本轮实际发言人的稳定 id（由事件信封的 sender 字段归一化而来）：
 * - 引用文本、昵称或群里别人的名字都不是身份，同名者靠 id 区分，不合并；
 * - 空集表示当前会话无法确定发言人，一律拒绝，不猜。
 * field 只是错误文案里的参数名（person / speaker）。
 */
export function currentPersonOf(
  speakerIds: ReadonlySet<string>,
  raw: unknown,
  field = 'person',
): string {
  const person = argText(raw);
  if (person === '') return '';
  if (!speakerIds.has(person)) {
    const known = [...speakerIds].sort().join('、');
    throw new ImplementationArgError(
      `${field} 只能是当前会话里实际发言的人（${known === '' ? '当前无法确定发言人' : known}）：不用引用文本、昵称或别处的人`,
    );
  }
  return person;
}

/**
 * 当前会话的群键（group:<id>）：发送者键里第一个群键，没有就是 undefined。
 * 多个群键时取码点最小者，结果确定；私聊没有群。所有模块共用这一份提取。
 */
export function groupKeyOf(senderKeys: ReadonlySet<string>): string | undefined {
  return [...senderKeys].filter((key) => key.startsWith('group:')).sort()[0];
}

/** 唯一的私聊键：只有一个 private: 发送者时才是它；多个私聊键时不猜。 */
export function privateKeyOf(senderKeys: ReadonlySet<string>): string | undefined {
  const keys = [...senderKeys].filter((key) => key.startsWith('private:')).sort();
  return keys.length === 1 ? keys[0] : undefined;
}

/**
 * 一组发送者键的谈话种类：有群键就是群聊，否则有唯一私聊键就是私聊，其余不猜。
 * 与下面的单键版本共用同一份前缀规则。
 */
export function channelOf(senderKeys: ReadonlySet<string>): ChannelKind {
  if (groupKeyOf(senderKeys) !== undefined) return 'group';
  if (privateKeyOf(senderKeys) !== undefined) return 'private';
  return 'unknown';
}

/**
 * 单个发送者键的谈话种类：group: / private: 前缀。
 * 混合批次里按「最后一封来信」判定，不拿整批累积的 senderKeys 猜当前场合。
 */
export function channelOfSenderKey(senderKey: string): ChannelKind {
  if (senderKey.startsWith('group:')) return 'group';
  if (senderKey.startsWith('private:')) return 'private';
  return 'unknown';
}

/**
 * 谈话键：群聊取群键，私聊取唯一的私聊键；都没有（或私聊键不唯一）时退回宿主会话键。
 * 不唯一时退回是保守的：不把某个人的私聊记忆挂到别人的会话上。
 * memory 与 social 共用这一份，不各写一套。
 */
export function conversationKeyOf(senderKeys: ReadonlySet<string>, fallback: string): string {
  const group = groupKeyOf(senderKeys);
  if (group !== undefined) return group;
  return privateKeyOf(senderKeys) ?? fallback;
}

/**
 * 由当轮事实得到的最小作用域：谈话键、谈话种类、唯一发言人、当前群与工作场景。
 * emotion 与 social 在这份之上各自加自己的字段，不各写一遍推导。
 */
export interface SpeakerScope {
  readonly conversationKey: string;
  readonly channel: ChannelKind;
  /** 唯一可确定的当前发言人；一批里有多个就不猜。 */
  readonly person?: string;
  readonly group?: string;
  readonly work: boolean;
}

export function speakerScopeOf(
  senderKeys: ReadonlySet<string>,
  speakers: ReadonlySet<string>,
  triggers: ReadonlySet<string>,
  sessionId: string,
): SpeakerScope {
  const group = groupKeyOf(senderKeys);
  const person = speakers.size === 1 ? [...speakers][0] : undefined;
  return {
    conversationKey: conversationKeyOf(senderKeys, sessionId),
    channel: channelOf(senderKeys),
    ...(person === undefined ? {} : { person }),
    ...(group === undefined ? {} : { group }),
    work: triggers.has('scene_work'),
  };
}

/**
 * 当前会话所在的群键（group:<id>）。
 *
 * group 只接受当前会话的发送者键；私聊没有群，任何群参数都拒绝（那是跨会话读取）。
 * 返回值是规范的完整键，状态按它归档，同一个群在不同会话里能对上。
 */
export function currentGroupOf(senderKeys: ReadonlySet<string>, raw: unknown): string {
  const group = argText(raw);
  if (group === '') return '';
  const current = groupKeyOf(senderKeys);
  const canonical = group.startsWith('group:') ? group : `group:${group}`;
  if (current !== canonical) {
    throw new ImplementationArgError(
      `group 只能是当前会话所在的群（${current ?? '当前是私聊，没有群'}）`,
    );
  }
  return canonical;
}

/** 一天的毫秒数：保留期、周快照与半衰期共用这一份，不各写一个魔法数。 */
export { DAY_MS } from '../util.ts';

/** 入口没有模块状态存储时的统一文案：失败要说得出口，各家族包不各写一句。 */
export const NO_MODULE_STATE_MESSAGE = '当前入口没有模块状态存储';

/** 调用时刻：宿主给出时用它的。
 *
 * 只有直接调用实现（单测、诊断脚本）才缺 ctx.now 而退回系统时钟；生产路径一定传，
 * 所以退回只影响测试/诊断里的默认值估算，不参与任何生产判定。 */
export function nowOf(now: Date | undefined): Date {
  return now ?? new Date();
}

/** 宿主时区；缺省用 UTC，保证单测不依赖本机时区。 */
export function timezoneOf(timezone: string | undefined): string {
  return timezone === undefined || timezone.trim() === '' ? 'UTC' : timezone;
}

/** 宿主时区下的一份时间事实；日期、钟点、星期只解析一次。 */
export interface LocalParts {
  /** YYYY-MM-DD。 */
  readonly date: string;
  /** 中文日期：12月18日。 */
  readonly monthDay: string;
  /** HH:MM（24 小时制）。 */
  readonly clock: string;
  readonly weekday: string;
  /** 0–23。 */
  readonly hour: number;
  /** 0–59。 */
  readonly minute: number;
}

/** 指定时区的日期、时刻与星期；全部来自 Intl，不依赖进程本地时区。 */
export function localParts(now: Date, timezone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  const month = get('month');
  const day = get('day');
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return {
    date: `${get('year')}-${month}-${day}`,
    monthDay: `${Number(month)}月${Number(day)}日`,
    clock: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    weekday: new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, weekday: 'short' }).format(now),
    hour,
    minute,
  };
}

/** 指定时区的本地日期（YYYY-MM-DD）。 */
export function localDate(now: Date, timezone: string): string {
  return localParts(now, timezone).date;
}

/** 指定时区的本地小时（0–23，小数按分钟折算）。 */
export function localHour(now: Date, timezone: string): number {
  const parts = localParts(now, timezone);
  return parts.hour + parts.minute / 60;
}

/** 按会话读事件库的结果：要么是窗口内的事件，要么是拒绝读取的原因。 */
export type SessionScan =
  | { readonly ok: true; readonly events: readonly EventEnvelope[] }
  | { readonly ok: false; readonly reason: string };

/**
 * 当前会话在当轮边界之前的最近事件窗口；所有「按会话读事件库」的实现共用。
 *
 * 边界必须是安全整数且 ≥ 1，发送者范围必须非空：任一条件不满足就拒绝读取，
 * 不退化成整库可读。limit 从区间末尾取，窗口内先过滤再截断，调用方自己再按
 * 来信/请求/发送者过滤，不各写一套边界校验。
 */
export function scanSessionEvents(ctx: ImplementationContext, limit: number): SessionScan {
  const before = ctx.beforeCursor;
  if (before === undefined || !Number.isSafeInteger(before) || before < 1) {
    return { ok: false, reason: '无法确定当前会话的历史边界（没有当轮上下文），拒绝读取事件库。' };
  }
  if (ctx.senderKeys.size === 0) {
    return { ok: false, reason: '无法确定当前会话的发送者范围，拒绝读取事件库。' };
  }
  const events = ctx.store.range({
    toCursor: before - 1,
    origin: 'external',
    ...(ctx.senderKeys.size === 1 ? { senderKey: [...ctx.senderKeys][0] } : {}),
    limit,
  });
  return { ok: true, events: events.filter((event) => event.cursor < before) };
}

/**
 * 登记主动联系意图：通用工具与 feeling 的闲置唤醒共用这一份收口。
 * 入口不支持是参数错误（确定失败，无副作用）；登记被拒（重复、队列满、台账不可写）
 * 是确定失败，不伪装成成功回执；真正发送仍由调度器决定。
 */
export function registerProactive(
  ctx: ImplementationContext,
  declaration: ProactiveDeclaration,
): ImplementationResult {
  const enqueue = ctx.enqueueProactive;
  if (enqueue === undefined) throw new ImplementationArgError('当前入口不支持主动联系意图');
  const result = enqueue(declaration);
  return result.ok ? { text: result.text } : { text: result.text, failed: true };
}

/** 两个本地日期（YYYY-MM-DD）之间差几天；用于重要日子的临近日。 */
export function daysBetween(from: string, to: string): number {
  const parse = (value: string): number => {
    const [year, month, day] = value.split('-').map(Number);
    return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
  };
  return Math.round((parse(to) - parse(from)) / 86_400_000);
}

/** 查询词达到这个长度才与聊天原话比对：太短的词（「吗」「好」）本来就会出现在任何句子里。 */
const LEAK_MIN = 8;
/** 原话前多少个字就足以认出：比对前缀而不是整条，长消息也能命中。 */
const LEAK_PREFIX = 24;
/** 百分号解码最多解几层：`%2520` 这类多层编码也要还原。 */
const LEAK_DECODE_LAYERS = 3;

/**
 * 百分号解码一层：只解合法的 %XX 序列，坏序列原样保留。
 * URL 里的私人原话通常是 encodeURIComponent 的结果，比较前必须还原。
 */
function decodePercentOnce(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (chunk) => {
    try {
      return decodeURIComponent(chunk);
    } catch {
      return chunk;
    }
  });
}

/** 原文与逐层解码后的形态都参与比对（去重、保持顺序）。 */
function leakCandidates(text: string): string[] {
  const out = [text];
  let current = text;
  for (let layer = 0; layer < LEAK_DECODE_LAYERS; layer += 1) {
    const next = decodePercentOnce(current);
    if (next === current || out.includes(next)) break;
    out.push(next);
    current = next;
  }
  return out;
}

/**
 * 要发出去的文字里有没有当前会话的私人原话。只读当前会话、只做比对，不发出去。
 * 无法核对（没有历史边界或发送者范围）时 fail-closed：不把没核对过的文字发出去，
 * 而不是跳过核对。learn_query 与 corpus 的网址导入共用这一份口径。
 *
 * 比对前先做百分号解码（最多三层），所以 URL 编码不绕过这一关。
 * 这是尽力而为的边界：只比对当前会话窗口内的最近 200 条来信、逐字包含，
 * 抓不到改写、缩写、别的会话或更早的原话；真正的保护是
 * 「只把要查的那个词/地址本身放进去」。
 */
export function privateLeakOf(ctx: ImplementationContext, text: string): string | undefined {
  const scan = scanSessionEvents(ctx, 200);
  if (!scan.ok) {
    return `无法核对是否含当前会话的私人原话（${scan.reason}）不把它发出去。只查本地数据，或换成要查的那个词本身。`;
  }
  // 候选与来信压成同一口径：换行、重复空格、URL 编码的换行都不能绕过这道闸。
  const candidates = leakCandidates(text).map((candidate) => candidate.replace(/\s+/g, ' ').trim());
  for (const event of scan.events) {
    if (!isIncomingEvent(event)) continue;
    if (!ctx.senderKeys.has(event.senderKey ?? '')) continue;
    const message = event.text.replace(/\s+/g, ' ').trim();
    for (const candidate of candidates) {
      if (
        message.length >= LEAK_MIN &&
        candidate.includes(message.slice(0, Math.min(message.length, LEAK_PREFIX)))
      ) {
        return '这里面像是带着当前会话的私人原话，不把它发出去。只查本地数据，或换成要查的那个词本身。';
      }
      if (candidate.length >= LEAK_MIN && message.includes(candidate)) {
        return '它与当前会话里的一条原话重合，不把它发出去。只查本地数据，或换成要查的那个词本身。';
      }
    }
  }
  return undefined;
}
