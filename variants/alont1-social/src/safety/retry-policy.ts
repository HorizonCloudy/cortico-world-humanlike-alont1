/**
 * 重试分类：区分「重试有意义」和「重试只会烧钱/烧时间」的错误。
 *
 * 思路参考 dsh-purge 的 lib/continue-retry.js（MIT，上游 YuJunZhiXue），
 * 独立 TypeScript 实现。凭据、配额、上下文超限这类错误重试多少次都不会好，
 * 应该直接落「未送达 / 放弃」，而不是按固定次数重试。
 */

export type RetryDecision = 'retry' | 'stop'

const PERMANENT_CODES = new Set([
  'AUTH',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'INVALID',
  'INVALID_REQUEST',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'BILLING',
  'MODEL_NOT_FOUND',
  'CONTEXT_OVERFLOW',
  'CONTEXT_LENGTH',
  'CONTEXT_WINDOW_EXCEEDED',
  'NO_ADAPTER',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
])

const PERMANENT_PATTERNS: readonly RegExp[] = [
  /\bunauthorized\b/i,
  /\bforbidden\b/i,
  /invalid api key/i,
  /\bquota\b/i,
  /\bbilling\b/i,
  /context (?:length|window|overflow)/i,
  /model not found/i,
  /no adapter/i,
]

/** 错误带可识别的永久码或文案时返回 stop，其余（含未知错误）按 retry 处理。 */
export function classifyRetry(error: unknown): RetryDecision {
  if (!error) return 'retry'
  const rawCode = (error as { code?: unknown }).code
  const code = typeof rawCode === 'string' ? rawCode.toUpperCase() : ''
  if (code && PERMANENT_CODES.has(code)) return 'stop'
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  if (PERMANENT_PATTERNS.some((pattern) => pattern.test(message))) return 'stop'
  return 'retry'
}
