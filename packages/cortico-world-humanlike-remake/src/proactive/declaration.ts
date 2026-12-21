/**
 * 包声明的意图：只校验、不改写。
 *
 * 实现里先解析、后登记，满足 ImplementationArgError「副作用之前抛出」的契约；
 * 文本（content / reason）原样保留。
 */
import type { ProactiveDeclaration, ProactiveParseResult } from './types.ts';

const EVENT_KEY_LIMIT = 128;
/** 事件键是标识符，不是正文：原话只能进 content，否则删除级联无从脱敏。 */
const EVENT_KEY_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const CONTENT_LIMIT = 2000;
const REASON_LIMIT = 500;

/** 缺省 → undefined；给了但不是可解析的时间 → null（调用方据此拒绝）。 */
const timestamp = (value: unknown): string | undefined | null => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
};

/**
 * 校验包声明的意图：先全部校验，再登记。
 * 文本原样保留，不改写。
 */
export function parseProactiveDeclaration(
  args: Readonly<Record<string, unknown>>,
): ProactiveParseResult<ProactiveDeclaration> {
  const rawKey = args['eventKey'];
  if (typeof rawKey !== 'string' || rawKey.trim() === '') {
    return { ok: false, reason: 'eventKey 必须是非空字符串' };
  }
  const eventKey = rawKey.trim();
  if (eventKey.length > EVENT_KEY_LIMIT || /[\u0000-\u001f]/.test(eventKey)) {
    return { ok: false, reason: `eventKey 必须是 1–${EVENT_KEY_LIMIT} 个字符且不含控制字符` };
  }
  if (!EVENT_KEY_PATTERN.test(eventKey)) {
    return {
      ok: false,
      reason: 'eventKey 只能是标识符（字母、数字与 . _ : / -）：要说的原话请写进 content',
    };
  }

  const rawContent = args['content'];
  if (typeof rawContent !== 'string' || rawContent.trim() === '') {
    return { ok: false, reason: 'content 必须是非空字符串' };
  }
  if (rawContent.length > CONTENT_LIMIT) {
    return { ok: false, reason: `content 最长 ${CONTENT_LIMIT} 个字符` };
  }

  const rawReason = args['reason'];
  if (typeof rawReason !== 'string' || rawReason.trim() === '') {
    return { ok: false, reason: 'reason 必须是非空字符串' };
  }
  if (rawReason.length > REASON_LIMIT) {
    return { ok: false, reason: `reason 最长 ${REASON_LIMIT} 个字符` };
  }

  const notBefore = timestamp(args['notBefore']);
  if (notBefore === null) return { ok: false, reason: 'notBefore 必须是 ISO 8601 时间字符串' };
  const expiresAt = timestamp(args['expiresAt']);
  if (expiresAt === null) return { ok: false, reason: 'expiresAt 必须是 ISO 8601 时间字符串' };
  if (notBefore !== undefined && expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(notBefore)) {
    return { ok: false, reason: 'expiresAt 必须晚于 notBefore' };
  }

  return {
    ok: true,
    value: {
      eventKey,
      content: rawContent,
      reason: rawReason,
      ...(notBefore === undefined ? {} : { notBefore }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    },
  };
}
