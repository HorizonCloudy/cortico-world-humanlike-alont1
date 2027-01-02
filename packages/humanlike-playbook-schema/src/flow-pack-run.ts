/**
 * pack.run 在自动流程里的事前明示与隔离闸（#122、ADR 0009、ADR 0010）。
 *
 * 自动流程默认不能运行包自带代码，只开一个例外通道：
 * - 作者仍须显式写 `callers` 含 `flow`；
 * - 用户在授权面板对某个包「坚持运行」做**事前明示**，按「包 id + 内容哈希」保存；
 *   包内容一变旧确认即失效，可随时撤销；
 * - 自动流程只允许「子进程 + Node 权限模型」隔离档：worker 档在自动流程里禁用，
 *   阻断档（含没选过或内容变更后的默认）任何路径都不加载包内代码；
 * - 事前明示不破受审代码的审核 / 签名 / 清单 / 哈希复核，也不替代模型经
 *   humanlike_exec 调用的逐次确认。
 *
 * 判定放在共享包，壳、工坊与流程执行器共用同一份；存储与面板由壳负责。
 * 文案是壳的固定文案，包作者不能改写或隐藏。
 */
import type { IsolationLookup } from './isolation.ts'
import { toolCallableBy } from './tools.ts'
import type { ToolCaller } from './types.ts'

/* ── 壳的固定文案（作者不能改写或隐藏） ────────────────────────── */

export const FLOW_PACK_RUN_CONSENT_COPY = {
  /** 固定标签。 */
  label: '高风险 · 自动运行包代码',
  /** 壳的固定警示。 */
  warning:
    '此包可在没有聊天提示时运行代码。子进程权限模型本身不阻止联网。请确认你信任作者，并核对这次允许读取和写入的数据。',
  /** 壳的固定说明（免责与撤销）。 */
  disclaimer:
    '签名和隔离不能保证代码没有风险。此选择只适用于当前包和当前内容，不能代替其他授权。你可以随时撤销。已经完成的操作不会自动撤回。',
  /** 肯定按钮。 */
  allowLabel: '我已了解风险，允许此版本在自动流程中运行',
  /** 不授权时的状态（保持阻断）。 */
  keepBlockedLabel: '保持阻断',
  /** 撤销按钮。 */
  revokeLabel: '撤销自动运行许可',
} as const

/* ── 事前明示档案（按包 id 保存内容哈希与时间） ────────────────── */

/** 一条事前明示记录：绑定包内容哈希与确认时间。 */
export interface FlowPackRunConsentRecord {
  readonly hash: string
  readonly grantedAt: string
}

/** 包 id → 该包的事前明示记录。存储由壳负责，本文件只给纯逻辑。 */
export type FlowPackRunConsentBook = Readonly<Record<string, FlowPackRunConsentRecord>>

/** 查一个包当前的事前明示：只有哈希一致才算数，内容变了旧确认失效。 */
export interface FlowPackRunConsentLookup {
  /** 当前内容哈希与记录一致：事前明示有效。 */
  readonly granted: boolean
  /** 有旧记录但内容哈希已变：旧明示作废，需要重新确认。 */
  readonly stale: boolean
  /** 记录里的确认时间（只在有记录时给出）。 */
  readonly grantedAt?: string
}

export function flowPackRunConsentFor(
  book: FlowPackRunConsentBook,
  packId: string,
  hash: string,
): FlowPackRunConsentLookup {
  // 包 id 可以叫 constructor：只看自有键，否则空表会查到原型上的函数。
  const record = Object.hasOwn(book, packId) ? book[packId] : undefined
  if (record === undefined) return { granted: false, stale: false }
  if (record.hash === hash) return { granted: true, stale: false, grantedAt: record.grantedAt }
  return { granted: false, stale: true, grantedAt: record.grantedAt }
}

/** 记下一次事前明示（返回新表，不改入参）。 */
export function recordFlowPackRunConsent(
  book: FlowPackRunConsentBook,
  packId: string,
  hash: string,
  grantedAt: string,
): FlowPackRunConsentBook {
  return { ...book, [packId]: { hash, grantedAt } }
}

/** 撤销一个包的事前明示（返回新表，不改入参）。 */
export function revokeFlowPackRunConsent(
  book: FlowPackRunConsentBook,
  packId: string,
): FlowPackRunConsentBook {
  const out: Record<string, FlowPackRunConsentRecord> = { ...book }
  delete out[packId]
  return out
}

/**
 * 从落盘 JSON 读出事前明示表：只收形状正确的条目，坏条目丢弃。
 * 安全相关的确认读不懂就当作没有（fail-closed），不当成已确认。
 */
export function parseFlowPackRunConsentBook(value: unknown): FlowPackRunConsentBook {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, FlowPackRunConsentRecord> = {}
  for (const [packId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    if (typeof record['hash'] !== 'string' || record['hash'] === '') continue
    if (typeof record['grantedAt'] !== 'string' || record['grantedAt'] === '') continue
    out[packId] = { hash: record['hash'], grantedAt: record['grantedAt'] }
  }
  return out
}

/* ── 自动流程运行包代码的判定（共享唯一一份） ──────────────────── */

export type FlowPackRunDenyCode =
  | 'caller_not_allowed'
  | 'isolation_worker'
  | 'isolation_blocked'
  | 'consent_missing'
  | 'consent_stale'
  | 'reviewed_failed'

export type FlowPackRunDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly code: FlowPackRunDenyCode
      /** 给流程步骤回执说明的完整句子：跳过或拒绝时不挂起等待确认。 */
      readonly reason: string
    }

export interface FlowPackRunCheck {
  /** 工具声明的调用方；缺省只对模型开放，流程不能调用。 */
  readonly callers: readonly ToolCaller[] | undefined
  /** 当前隔离选择（按包 id + 内容哈希查出的结果）。 */
  readonly isolation: IsolationLookup
  /** 当前内容哈希下的事前明示。 */
  readonly consent: FlowPackRunConsentLookup
  /**
   * 加载前对受审代码的审核 / 签名 / 清单 / 哈希复核结论：
   * undefined 表示通过；字符串为失败原因。
   */
  readonly reviewedProblem?: string
}

/**
 * 自动流程能否运行这次 pack.run。
 * 检查顺序：调用方 → 隔离档（先禁 worker，再拒阻断/未确认）→ 事前明示 → 受审代码复核。
 * 任何一项不满足都返回要跳过并写进回执的原因；不提供降级、换档或运行期确认。
 */
export function decideFlowPackRun(input: FlowPackRunCheck): FlowPackRunDecision {
  if (!toolCallableBy({ callers: input.callers }, 'flow')) {
    return {
      allowed: false,
      code: 'caller_not_allowed',
      reason: '工具的 callers 未包含 flow：自动流程不能调用它。',
    }
  }
  const { isolation } = input
  if (isolation.level === 'worker') {
    return {
      allowed: false,
      code: 'isolation_worker',
      reason:
        '自动流程禁用 worker 档：跳过运行包代码。要允许自动流程运行，请把隔离级别改为「子进程 + Node 权限模型」。',
    }
  }
  if (isolation.level === 'block' || isolation.needsPrompt) {
    const why = isolation.changed
      ? '包内容已变，旧的隔离选择作废，按阻断处理'
      : isolation.needsPrompt
        ? '尚未确认隔离级别，默认阻断'
        : '用户选择了阻断代码'
    return {
      allowed: false,
      code: 'isolation_blocked',
      reason: `自动流程里${why}：不运行包代码。`,
    }
  }
  if (!input.consent.granted) {
    return input.consent.stale
      ? {
          allowed: false,
          code: 'consent_stale',
          reason: '包内容已变，之前的事前明示已失效：跳过运行包代码。',
        }
      : {
          allowed: false,
          code: 'consent_missing',
          reason:
            '用户没有对这个包做「自动运行包代码」的事前明示：跳过运行包代码。可在授权面板查看并按需明示。',
        }
  }
  if (input.reviewedProblem !== undefined) {
    return {
      allowed: false,
      code: 'reviewed_failed',
      reason: `受审代码复核未通过：${input.reviewedProblem}`,
    }
  }
  return { allowed: true }
}
