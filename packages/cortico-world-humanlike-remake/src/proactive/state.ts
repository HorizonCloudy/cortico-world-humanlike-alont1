/**
 * 主动联系台账的形状、保留上限与严格解析。
 *
 * 全部状态落在一个 JSON 台账里（<dataDir>/humanlike-remake/proactive.json）：
 * 待发队列、已提醒事件键、发送历史、最后一次发送/婉拒时刻、连续婉拒次数与当日额度。
 *
 * 读失败一律 fail-closed：任何一条坏记录（含解析不出的时间/日期）都拒绝整份台账，
 * 不把坏台账当成空台账，也不跳过坏记录继续用剩下的。
 */
import type { AuthLevel } from '../authorization/levels.ts';
import { isAuthLevel } from '../authorization/levels.ts';
import type { PackIdentity } from '../identity.ts';
import { isRecord, nonEmptyString, strictOptionalString } from '../util.ts';
import type {
  ProactiveAuthorization,
  ProactiveIntent,
  ProactiveOrigin,
  ProactiveParseResult,
} from './types.ts';

/** 台账保留上限：队列与历史截断；已提醒键不设上限（见下）。 */
export const PROACTIVE_QUEUE_LIMIT = 50;
export const PROACTIVE_HISTORY_LIMIT = 100;

/**
 * sentKeys 不淘汰最旧键。
 * 淘汰 = 同一事件可以再提醒，违反「同一事件只提醒一次、包无法绕过」；
 * 每个键最长 128 字符，增长只随真实出现过的事件数，换来去重永远可靠。
 */

/* ── 发送记录 ───────────────────────────────────────────────────── */

/** 一次发送尝试的结局；unknown 表示可能已投递，永不重试。 */
export type ProactiveRecordOutcome = 'sent' | 'unknown' | 'dropped' | 'cancelled' | 'declined';

const RECORD_OUTCOMES: readonly ProactiveRecordOutcome[] = [
  'sent',
  'unknown',
  'dropped',
  'cancelled',
  'declined',
];

export const isProactiveRecordOutcome = (value: unknown): value is ProactiveRecordOutcome =>
  typeof value === 'string' && (RECORD_OUTCOMES as readonly string[]).includes(value);

/** 发送历史的一条：去重、面板展示与「结果未知不重发」都靠它。 */
export interface ProactiveRecord extends ProactiveOrigin {
  readonly id: string;
  readonly eventKey: string;
  readonly content: string;
  readonly reason: string;
  readonly outcome: ProactiveRecordOutcome;
  /** 发生时刻（ISO）。 */
  readonly at: string;
  /** 推送成功时的事件游标。 */
  readonly cursor?: number;
  readonly note?: string;
}

/** 持久化的全部调度状态。 */
export interface ProactiveState {
  readonly version: 1;
  readonly queue: readonly ProactiveIntent[];
  /** 已经提醒或婉拒过的事件键：同一事件永不重复。 */
  readonly sentKeys: readonly string[];
  readonly history: readonly ProactiveRecord[];
  /** 最后一次成功发送的时刻。 */
  readonly lastSentAt?: string;
  /** 最后一次婉拒的时刻；退避间隔从它起算。 */
  readonly lastDeclineAt?: string;
  /** 连续婉拒次数；接受后清零。 */
  readonly declines: number;
  /** 额度所属的本地日期（YYYY-MM-DD）。 */
  readonly day?: string;
  readonly sentToday: number;
}

export const emptyProactiveState = (): ProactiveState => ({
  version: 1,
  queue: [],
  sentKeys: [],
  history: [],
  declines: 0,
  sentToday: 0,
});

/* ── 解析 ───────────────────────────────────────────────────────── */

const isoTimestamp = (value: unknown): string | undefined =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;

/** YYYY-MM-DD 且是真实存在的日期（2026-02-30 不算）。 */
const localDayKey = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return parsed.toISOString().slice(0, 10) === value ? value : undefined;
};

/** 缺省 → undefined；给了但不是可解析时间 → null。 */
const optionalTimestamp = (value: unknown): string | undefined | null =>
  value === undefined ? undefined : (isoTimestamp(value) ?? null);

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

function parsePack(value: unknown): PackIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const id = nonEmptyString(value['id']);
  const version = nonEmptyString(value['version']);
  return id === undefined || version === undefined ? undefined : { id, version };
}

function parseAuthorization(value: unknown): ProactiveAuthorization | undefined {
  if (!isRecord(value)) return undefined;
  const level: AuthLevel | undefined = isAuthLevel(value['level']) ? value['level'] : undefined;
  const sessionId = nonEmptyString(value['sessionId']);
  const enablementId = nonEmptyString(value['enablementId']);
  if (level === undefined || sessionId === undefined || enablementId === undefined) return undefined;
  return { level, sessionId, enablementId };
}

function parseIntent(value: unknown): ProactiveIntent | undefined {
  if (!isRecord(value)) return undefined;
  const id = nonEmptyString(value['id']);
  const eventKey = nonEmptyString(value['eventKey']);
  const content = nonEmptyString(value['content']);
  const reason = nonEmptyString(value['reason']);
  const pack = parsePack(value['pack']);
  const moduleId = nonEmptyString(value['moduleId']);
  const toolId = nonEmptyString(value['toolId']);
  const enqueuedAt = isoTimestamp(value['enqueuedAt']);
  const authorization = parseAuthorization(value['authorization']);
  if (
    id === undefined ||
    eventKey === undefined ||
    content === undefined ||
    reason === undefined ||
    pack === undefined ||
    moduleId === undefined ||
    toolId === undefined ||
    enqueuedAt === undefined ||
    authorization === undefined
  ) {
    return undefined;
  }
  const notBefore = optionalTimestamp(value['notBefore']);
  const expiresAt = optionalTimestamp(value['expiresAt']);
  const sessionId = strictOptionalString(value['sessionId']);
  const conversationKey = strictOptionalString(value['conversationKey']);
  if (notBefore === null || expiresAt === null || sessionId === null || conversationKey === null) {
    return undefined;
  }
  if (notBefore !== undefined && expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(notBefore)) {
    return undefined;
  }
  return {
    id,
    eventKey,
    content,
    reason,
    pack,
    moduleId,
    toolId,
    enqueuedAt,
    authorization,
    ...(notBefore === undefined ? {} : { notBefore }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(conversationKey === undefined ? {} : { conversationKey }),
  };
}

function parseRecord(value: unknown): ProactiveRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = nonEmptyString(value['id']);
  const eventKey = nonEmptyString(value['eventKey']);
  const content = nonEmptyString(value['content']);
  const reason = nonEmptyString(value['reason']);
  const pack = parsePack(value['pack']);
  const moduleId = nonEmptyString(value['moduleId']);
  const toolId = nonEmptyString(value['toolId']);
  const outcome = value['outcome'];
  const at = isoTimestamp(value['at']);
  if (
    id === undefined ||
    eventKey === undefined ||
    content === undefined ||
    reason === undefined ||
    pack === undefined ||
    moduleId === undefined ||
    toolId === undefined ||
    !isProactiveRecordOutcome(outcome) ||
    at === undefined
  ) {
    return undefined;
  }
  const sessionId = strictOptionalString(value['sessionId']);
  const note = strictOptionalString(value['note']);
  const rawCursor = value['cursor'];
  const cursor = rawCursor === undefined ? undefined : nonNegativeInt(rawCursor);
  if (sessionId === null || note === null || (rawCursor !== undefined && cursor === undefined)) {
    return undefined;
  }
  return {
    id,
    eventKey,
    content,
    reason,
    pack,
    moduleId,
    toolId,
    outcome,
    at,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(note === undefined ? {} : { note }),
  };
}

/**
 * 严格解析台账：任何一条坏记录都拒绝整份文件（fail-closed），
 * 不跳过坏记录继续用剩下的，那会让去重与额度判断建立在残缺事实上。
 */
export function parseProactiveState(value: unknown): ProactiveParseResult<ProactiveState> {
  if (!isRecord(value)) return { ok: false, reason: '主动联系台账顶层必须是对象' };
  if (value['version'] !== 1) {
    return { ok: false, reason: `主动联系台账版本不受支持：${JSON.stringify(value['version'])}（只认 1）` };
  }
  const rawQueue = value['queue'];
  const rawKeys = value['sentKeys'];
  const rawHistory = value['history'];
  if (!Array.isArray(rawQueue) || !Array.isArray(rawKeys) || !Array.isArray(rawHistory)) {
    return { ok: false, reason: '主动联系台账缺少 queue/sentKeys/history 数组' };
  }

  const queue: ProactiveIntent[] = [];
  for (const item of rawQueue) {
    const intent = parseIntent(item);
    if (intent === undefined) return { ok: false, reason: '主动联系台账里有损坏的待发意图' };
    queue.push(intent);
  }
  const sentKeys: string[] = [];
  for (const item of rawKeys) {
    const key = nonEmptyString(item);
    if (key === undefined) return { ok: false, reason: '主动联系台账里有损坏的事件键' };
    sentKeys.push(key);
  }
  const history: ProactiveRecord[] = [];
  for (const item of rawHistory) {
    const record = parseRecord(item);
    if (record === undefined) return { ok: false, reason: '主动联系台账里有损坏的发送记录' };
    history.push(record);
  }

  const declines = nonNegativeInt(value['declines']);
  const sentToday = nonNegativeInt(value['sentToday']);
  if (declines === undefined || sentToday === undefined) {
    return { ok: false, reason: '主动联系台账的 declines/sentToday 必须是非负整数' };
  }
  const lastSentAt = optionalTimestamp(value['lastSentAt']);
  const lastDeclineAt = optionalTimestamp(value['lastDeclineAt']);
  const day = strictOptionalString(value['day']);
  if (lastSentAt === null || lastDeclineAt === null || day === null) {
    return { ok: false, reason: '主动联系台账的时间/日期字段不是合法时间' };
  }
  if (day !== undefined && localDayKey(day) === undefined) {
    return { ok: false, reason: `主动联系台账的 day 不是合法日期：${day}` };
  }

  return {
    ok: true,
    value: {
      version: 1,
      queue,
      sentKeys,
      history,
      declines,
      sentToday,
      ...(lastSentAt === undefined ? {} : { lastSentAt }),
      ...(lastDeclineAt === undefined ? {} : { lastDeclineAt }),
      ...(day === undefined ? {} : { day }),
    },
  };
}
