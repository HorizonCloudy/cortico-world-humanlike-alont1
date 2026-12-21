/**
 * 行为调试器（#56）的共享解释层：纯函数、无 IO、不 import 宿主类型、时钟由调用方传入。
 *
 * 它只解释框架的实际判定，不读模型思考、不调模型：
 * - explainWhen：布尔树逐原子结果，与 evaluateWhen 共用 plan.ts 的 walkWhen 遍历；
 * - explainPlan：挂载/跳过原因、依赖缺失与冲突（planTurn 的结果 + 逐格 when）；
 * - explainScope：作用域判定的每步结果，与 decideScope 共用 scope.ts 的 scopeSteps；
 * - explainRules：规则条件逐原子与计划动作，与 evaluateRules 同一个纯解释器；
 * - explainTime：时间规则是否到期：只调用纯的 evaluateTimeRules，绝不 tick、绝不写 occurrence；
 * - explainAuthorization：授权判定的检查链（只读事实由调用方给出，本层不授予、不确认、不登记）。
 *
 * 输出有上限：列表按 maxItems、布尔树按 maxAtoms 截断，渲染统一走 renderDebug，
 * 超限时显式写 truncated。脱敏统一走 redactText / redactValue / redactId / redactScope：
 * 字符串默认只给长度与哈希，标识截断并附哈希。
 */
import { sha256Hex } from './hash.ts'
import type { InjectionChannel } from './constants.ts'
import type { ModuleManifest, WhenOperand } from './types.ts'
import {
  planTurn,
  walkWhen,
  type PlanConflict,
  type SkipReason,
  type TurnFacts,
  type WhenNodeKind,
} from './plan.ts'
import {
  scopeSteps,
  type ScopeDecisionFacts,
  type ScopeDescriptor,
  type ScopeRule,
  type ScopeStep,
} from './scope.ts'
import {
  evaluateRules,
  walkRuleCondition,
  type RuleAction,
  type RuleConditionAtom,
  type RuleDeclaration,
  type RuleLimits,
  type RuleOperand,
  type RuleStop,
} from './rules.ts'
import {
  evaluateTimeRules,
  minutesOfClock,
  timeScheduleText,
  weekdayNumber,
  type TimeBlockCode,
  type TimeEvaluationInput,
  type TimeRule,
} from './time.ts'
import { resolveStateValue, type StateDeclaration } from './state.ts'

/* ── 上限 ───────────────────────────────────────────────────────── */

/**
 * 调试输出的默认上限；壳另有 maxDebugChars（toolLimits）作为字符硬上限，包只能降低。
 */
export const DEBUG_LIMITS = {
  /** 单份调试文档的字符上限。 */
  maxChars: 8192,
  /** 每个列表最多保留多少项。 */
  maxItems: 64,
  /** 布尔树最多记录多少个原子。 */
  maxAtoms: 64,
  /** 单个文本字段最多保留多少字符。 */
  maxText: 120,
} as const

export type DebugLimitKey = keyof typeof DEBUG_LIMITS

export type DebugLimits = { readonly [K in DebugLimitKey]: number }

/** 声明的上限与默认值逐项取小：只能降低，不能放大。 */
export function debugLimitsOf(declared?: Partial<DebugLimits>): DebugLimits {
  const out: Record<DebugLimitKey, number> = { ...DEBUG_LIMITS }
  for (const key of Object.keys(DEBUG_LIMITS) as DebugLimitKey[]) {
    const value = declared?.[key]
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
      out[key] = Math.min(out[key], value)
    }
  }
  return out as DebugLimits
}

/**
 * 中止信号的最小形状：与宿主 / 浏览器的 AbortSignal 结构兼容，
 * 但本包不 import 任何宿主类型。每处理一项之前查一次。
 */
export interface DebugSignal {
  readonly aborted: boolean
}

const isAborted = (signal: DebugSignal | undefined): boolean => signal?.aborted === true

/** 解释函数的公共选项。 */
export interface ExplainOptions {
  readonly limits?: Partial<DebugLimits>
  readonly signal?: DebugSignal
}

/* ── 脱敏 ───────────────────────────────────────────────────────── */

/**
 * 脱敏口径：
 * - showStrings=false 时字符串只给长度与哈希；true 时给截断后的原值（工坊草稿用）。
 * - maxText 是单个文本的字符上限。
 * - idPrefix 是标识保留的前缀字符数，其余用哈希代替。
 */
export interface DebugRedaction {
  readonly showStrings: boolean
  readonly maxText: number
  readonly idPrefix: number
}

/** 壳的默认口径：最严，字符串不回显。 */
export const DEBUG_REDACTION: DebugRedaction = { showStrings: false, maxText: 120, idPrefix: 4 }

/** 工坊口径：草稿是作者自己的数据，显示截断后的原值。 */
export const DEBUG_REDACTION_OPEN: DebugRedaction = { showStrings: true, maxText: 200, idPrefix: 24 }

/** 去掉控制字符并截断；超长时写明多出多少字符。 */
export function redactText(text: string, options: DebugRedaction = DEBUG_REDACTION): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ')
  const chars = [...clean]
  if (chars.length <= options.maxText) return clean
  return `${chars.slice(0, options.maxText).join('')}…(+${chars.length - options.maxText} 字符)`
}

/**
 * 标识：短的直接哈希，长的保留短前缀 + sha256 前 8 位；不出现完整 id。
 * 前缀只在「保留后仍明显短于原值」时才给，避免短 id 被前缀整个暴露。
 */
export function redactId(id: string, options: DebugRedaction = DEBUG_REDACTION): string {
  const clean = id.replace(/[\u0000-\u001f\u007f]/g, '')
  const chars = [...clean]
  const digest = sha256Hex(clean).slice(0, 8)
  if (chars.length <= options.idPrefix + 4) return digest
  return `${chars.slice(0, options.idPrefix).join('')}…${digest}`
}

/**
 * 值：布尔与有限数字原样；字符串按口径回显或只给长度与哈希；
 * 数组与对象只给项数 / 键数，绝不展开（正文不是调试信息）。
 */
export function redactValue(value: unknown, options: DebugRedaction = DEBUG_REDACTION): string {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'non-finite'
  if (typeof value === 'string') {
    const length = [...value].length
    return options.showStrings
      ? `"${redactText(value, options)}"（${length} 字符）`
      : `<string ${length} 字符 sha256:${sha256Hex(value).slice(0, 8)}>`
  }
  if (Array.isArray(value)) return `<array ${value.length} 项>`
  if (typeof value === 'object') return `<object ${Object.keys(value as object).length} 键>`
  return `<${typeof value}>`
}

/** 作用域的显示形式：pack 原样（当前包），位置 / 会话 / 主体逐个脱敏。 */
export function redactScope(
  scope: ScopeDescriptor,
  options: DebugRedaction = DEBUG_REDACTION,
): string {
  const parts = [`pack:${scope.pack}`]
  if (scope.location !== undefined) {
    parts.push(`${scope.location.kind}:${redactId(scope.location.id, options)}`)
  }
  if (scope.session !== undefined) parts.push(`session:${redactId(scope.session, options)}`)
  if (scope.subject !== undefined) parts.push(`subject:${redactId(scope.subject, options)}`)
  return parts.join('/')
}

/* ── 文档与截断 ─────────────────────────────────────────────────── */

/** 一节调试输出：标题 + 行；omitted 是因上限没写出来的行数。 */
export interface DebugSection {
  readonly title: string
  readonly lines: readonly string[]
  readonly omitted?: number
}

export interface DebugDocument {
  readonly text: string
  readonly chars: number
  readonly truncated: boolean
}

/**
 * 把若干节渲染成一份有硬上限的文本。
 *
 * 顺序固定、逐行追加；放不下时停止，并显式写一行 `[truncated: …]`。
 * 标记本身也计入上限：先给标记留位置，再从尾部裁掉多余内容（尽量在行边界裁）。
 */
export function renderDebug(
  sections: readonly DebugSection[],
  maxChars: number = DEBUG_LIMITS.maxChars,
): DebugDocument {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : DEBUG_LIMITS.maxChars
  let text = ''
  let truncated = false
  const append = (line: string): boolean => {
    const next = text === '' ? line : `${text}\n${line}`
    if (next.length > limit) return false
    text = next
    return true
  }
  for (const section of sections) {
    if (!append(`## ${section.title}`)) {
      truncated = true
      break
    }
    for (const line of section.lines) {
      if (!append(line)) {
        truncated = true
        break
      }
    }
    if (truncated) break
    if ((section.omitted ?? 0) > 0) {
      if (!append(`- …（省略 ${section.omitted} 行，超过上限）`)) truncated = true
      if (truncated) break
    }
  }
  if (truncated) {
    const marker = `[truncated: 输出超过 ${limit} 字符上限]`
    const room = limit - marker.length - (text === '' ? 0 : 1)
    if (room < 0) {
      text = marker.slice(0, limit)
    } else {
      const head = text.length <= room ? text : text.slice(0, room)
      const cut = head.lastIndexOf('\n')
      text = `${cut > 0 ? head.slice(0, cut) : head}${head === '' ? '' : '\n'}${marker}`
    }
  }
  return { text, chars: text.length, truncated }
}

/* ── 触发树 ─────────────────────────────────────────────────────── */

export interface WhenAtomResult {
  readonly path: string
  readonly token: string
  readonly value: boolean
}

export interface WhenNodeResult {
  readonly path: string
  readonly kind: WhenNodeKind
  readonly value: boolean
}

export interface WhenExplanation {
  readonly value: boolean
  readonly atoms: readonly WhenAtomResult[]
  readonly nodes: readonly WhenNodeResult[]
  readonly truncated: boolean
}

/**
 * 逐原子解释一份触发表达。
 * 求值本身交给 walkWhen（与 evaluateWhen 同一份遍历），这里只记录访问器看到的结果。
 */
export function explainWhen(
  expr: WhenOperand,
  facts: ReadonlySet<string>,
  options: ExplainOptions = {},
): WhenExplanation {
  const limits = debugLimitsOf(options.limits)
  const atoms: WhenAtomResult[] = []
  const nodes: WhenNodeResult[] = []
  let truncated = false
  const value = walkWhen(expr, facts, {
    atom: (path, token, atomValue) => {
      if (atoms.length < limits.maxAtoms) atoms.push({ path, token, value: atomValue })
      else truncated = true
    },
    leave: (path, kind, nodeValue) => {
      if (nodes.length < limits.maxItems) nodes.push({ path, kind, value: nodeValue })
      else truncated = true
    },
  })
  return { value, atoms, nodes, truncated }
}

/* ── 挂载计划 ───────────────────────────────────────────────────── */

export interface ModulePlanExplanation {
  readonly id: string
  readonly status: 'mounted' | 'skipped'
  readonly reason?: SkipReason
  readonly missing?: readonly string[]
  readonly channels?: readonly InjectionChannel[]
  readonly priority?: number | null
  readonly conflictGroup?: string
  readonly when: WhenExplanation
  /** unless 里每个词的取值（任一为真即排除）。 */
  readonly unless: readonly WhenAtomResult[]
  /** requires 逐项是否已挂载（只看本包的挂载结果）。 */
  readonly requires: readonly { readonly id: string; readonly mounted: boolean }[]
}

export interface PlanExplanation {
  readonly mounted: readonly { readonly id: string; readonly channels: readonly InjectionChannel[]; readonly priority: number | null }[]
  readonly modules: readonly ModulePlanExplanation[]
  readonly conflicts: readonly PlanConflict[]
  readonly truncated: boolean
  readonly aborted: boolean
}

/**
 * 解释一轮挂载计划：先跑 planTurn（唯一判定），再把每个模块的跳过原因、
 * 依赖与逐格 when 对回去。结果确定，不写任何东西。
 */
export function explainPlan(
  modules: readonly ModuleManifest[],
  facts: TurnFacts,
  options: ExplainOptions = {},
): PlanExplanation {
  const limits = debugLimitsOf(options.limits)
  const plan = planTurn(modules, facts)
  const skippedById = new Map(plan.skipped.map((item) => [item.id, item] as const))
  const mountedById = new Map(plan.mounted.map((item) => [item.id, item] as const))
  const explanations: ModulePlanExplanation[] = []
  let aborted = false
  for (const module of modules) {
    if (explanations.length >= limits.maxItems || isAborted(options.signal)) {
      aborted = aborted || isAborted(options.signal)
      break
    }
    const skipped = skippedById.get(module.id)
    const mounted = mountedById.get(module.id)
    explanations.push({
      id: module.id,
      status: mounted === undefined ? 'skipped' : 'mounted',
      ...(skipped === undefined
        ? {}
        : {
            reason: skipped.reason,
            ...(skipped.missing === undefined ? {} : { missing: skipped.missing }),
          }),
      ...(mounted === undefined
        ? {}
        : { channels: mounted.channels, priority: mounted.priority }),
      ...(module.conflictGroup === undefined ? {} : { conflictGroup: module.conflictGroup }),
      when: explainWhen(module.when, facts.triggers, { limits, ...(options.signal === undefined ? {} : { signal: options.signal }) }),
      unless: module.unless.map((token, index) => ({
        path: `unless[${index}]`,
        token,
        value: walkWhen(token, facts.triggers),
      })),
      requires: (module.requires ?? []).map((id) => ({ id, mounted: mountedById.has(id) })),
    })
  }
  return {
    mounted: plan.mounted.map((item) => ({ id: item.id, channels: item.channels, priority: item.priority })),
    modules: explanations,
    conflicts: plan.conflicts.slice(0, limits.maxItems),
    truncated: modules.length > limits.maxItems || plan.conflicts.length > limits.maxItems,
    aborted,
  }
}

/* ── 作用域 ─────────────────────────────────────────────────────── */

export interface DebugScopeInput {
  readonly data: ScopeDescriptor
  readonly request: ScopeDescriptor
  readonly facts: ScopeDecisionFacts
}

export interface ScopeExplanation {
  readonly allowed: boolean
  readonly rule?: ScopeRule
  readonly reason?: string
  readonly steps: readonly ScopeStep[]
  readonly truncated: boolean
  readonly aborted: boolean
}

/** 解释一次作用域判定：步骤来自 scopeSteps（decideScope 的唯一实现），判定只取第一个拒绝。 */
export function explainScope(
  input: DebugScopeInput,
  options: ExplainOptions = {},
): ScopeExplanation {
  const limits = debugLimitsOf(options.limits)
  const steps = scopeSteps(input.data, input.request, input.facts)
  const denied = steps.find((step) => step.status === 'deny')
  return {
    allowed: denied === undefined,
    ...(denied === undefined ? {} : { rule: denied.rule, reason: denied.reason ?? '' }),
    steps: steps.slice(0, limits.maxItems),
    truncated: steps.length > limits.maxItems,
    aborted: isAborted(options.signal),
  }
}

/* ── 规则 ───────────────────────────────────────────────────────── */

export interface RuleConditionExplanation {
  readonly value: boolean
  readonly atoms: readonly RuleConditionAtom[]
  readonly truncated: boolean
}

/** 条件树逐原子解释：遍历与求值都走 walkRuleCondition（evaluateRuleCondition 的唯一实现）。 */
export function explainRuleCondition(
  operand: RuleOperand,
  facts: ReadonlySet<string>,
  declarations: ReadonlyMap<string, StateDeclaration>,
  values: Readonly<Record<string, unknown>>,
  options: ExplainOptions & { readonly path?: string } = {},
): RuleConditionExplanation {
  const limits = debugLimitsOf(options.limits)
  const atoms: RuleConditionAtom[] = []
  let truncated = false
  const value = walkRuleCondition(
    operand,
    facts,
    declarations,
    values,
    {
      atom: (atom) => {
        if (atoms.length < limits.maxAtoms) atoms.push(atom)
        else truncated = true
      },
    },
    options.path ?? 'when',
  )
  return { value, atoms, truncated }
}

/** 计划里的一条动作（只是计划，没有执行）。 */
export interface PlannedAction {
  readonly ruleId: string
  readonly actionIndex: number
  /** 全局执行序号：四类动作按它统一排序，跨类型也保持声明顺序。 */
  readonly order: number
  readonly kind: 'change' | 'expression' | 'emission' | 'collection'
  readonly type: string
  readonly detail: string
  readonly before?: unknown
  readonly after?: unknown
  readonly note?: string
}

export interface RuleDebugExplanation {
  readonly ruleId: string
  /** 初始快照上的条件结果（不随传播更新，如实标注）。 */
  readonly when?: RuleConditionExplanation
  readonly unless: readonly RuleConditionExplanation[]
  readonly matched: boolean
  readonly actions: readonly PlannedAction[]
}

export interface RulesExplanation {
  readonly rules: readonly RuleDebugExplanation[]
  readonly hits: readonly string[]
  readonly stop?: RuleStop
  readonly truncated: boolean
  readonly aborted: boolean
}

export interface DebugRulesInput {
  readonly rules: readonly RuleDeclaration[]
  readonly declarations: readonly StateDeclaration[]
  readonly facts: ReadonlySet<string>
  readonly values: Readonly<Record<string, unknown>>
  readonly limits?: RuleLimits
  readonly event?: Readonly<Record<string, unknown>>
}

const actionText = (action: RuleAction): string => {
  switch (action.type) {
    case 'expression':
      return `expression（${action.text.length} 字符）`
    case 'emit':
      return `emit ${action.event}`
    case 'collection':
      return `collection ${action.collection}.${action.op}`
    default:
      return action.type === 'increase' || action.type === 'decrease'
        ? `${action.type} ${action.state} by ${String(action.by)}`
        : `${action.type} ${action.state}`
  }
}

/**
 * 解释一次规则求值：条件逐原子 + evaluateRules 给出的动作计划。
 * 只做纯计算：不写状态存档、不发事件、不执行集合动作。
 */
export function explainRules(
  input: DebugRulesInput,
  options: ExplainOptions = {},
): RulesExplanation {
  const limits = debugLimitsOf(options.limits)
  const declarations = new Map(input.declarations.map((item) => [item.name, item] as const))
  const evaluation = evaluateRules({
    rules: input.rules,
    declarations: input.declarations,
    facts: input.facts,
    values: input.values,
    ...(input.limits === undefined ? {} : { limits: input.limits }),
    ...(input.event === undefined ? {} : { event: input.event }),
  })
  const hits = new Set(evaluation.hits.map((hit) => hit.ruleId))
  const actions: PlannedAction[] = [
    ...evaluation.changes.map((change) => ({
      ruleId: change.ruleId,
      actionIndex: change.actionIndex,
      order: change.order,
      kind: 'change' as const,
      type: change.action.type,
      detail: `${change.action.type} ${change.action.state}`,
      before: change.before,
      after: change.after,
      ...(change.note === undefined ? {} : { note: change.note }),
    })),
    ...evaluation.expressions.map((item) => ({
      ruleId: item.ruleId,
      actionIndex: item.actionIndex,
      order: item.order,
      kind: 'expression' as const,
      type: 'expression',
      detail: `expression（${item.text.length} 字符）`,
    })),
    ...evaluation.emissions.map((item) => ({
      ruleId: item.ruleId,
      actionIndex: item.actionIndex,
      order: item.order,
      kind: 'emission' as const,
      type: 'emit',
      detail: `emit ${item.action.event}`,
    })),
    ...evaluation.collectionOps.map((item) => ({
      ruleId: item.ruleId,
      actionIndex: item.actionIndex,
      order: item.order,
      kind: 'collection' as const,
      type: 'collection',
      detail: `collection ${item.action.collection}.${item.action.op}`,
    })),
  ].sort((left, right) => left.order - right.order)
  const rules: RuleDebugExplanation[] = []
  let aborted = false
  for (const rule of input.rules) {
    if (rules.length >= limits.maxItems || isAborted(options.signal)) {
      aborted = aborted || isAborted(options.signal)
      break
    }
    rules.push({
      ruleId: rule.id,
      ...(rule.when === undefined
        ? {}
        : {
            when: explainRuleCondition(rule.when, input.facts, declarations, input.values, {
              limits,
              path: 'when',
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            }),
          }),
      unless: rule.unless.map((operand, index) =>
        explainRuleCondition(operand, input.facts, declarations, input.values, {
          limits,
          path: `unless[${index}]`,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
      ),
      matched: hits.has(rule.id),
      actions: actions
        .filter((action) => action.ruleId === rule.id)
        .slice(0, limits.maxItems),
    })
  }
  return {
    rules,
    hits: [...hits],
    ...(evaluation.stopped === undefined ? {} : { stop: evaluation.stopped }),
    truncated: input.rules.length > limits.maxItems || actions.length > limits.maxItems * limits.maxItems,
    aborted,
  }
}

/* ── 时间 ───────────────────────────────────────────────────────── */

export interface TimeOccurrenceView {
  readonly key: string
  readonly kind?: string
  readonly lastFiredAt?: number
  readonly armedAt?: number
  readonly lastKey?: string
  readonly scope?: string
  readonly seenAt: number
}

export interface TimeRuleExplanation {
  readonly ruleId: string
  readonly schedule: string
  readonly status: 'due' | 'blocked' | 'not_due'
  readonly blockCode?: TimeBlockCode
  readonly reason?: string
  readonly intent?: { readonly eventKey: string; readonly dueAt: number; readonly action: string }
  readonly occurrences: readonly TimeOccurrenceView[]
  /** 由当前事实推导的提示（不是判定本身，判定以解释器为准）。 */
  readonly hint: string
}

export interface TimeExplanation {
  readonly nowMs: number
  readonly rolledBack: boolean
  readonly examined: number
  readonly pruned: readonly string[]
  readonly rules: readonly TimeRuleExplanation[]
  readonly truncated: boolean
  readonly aborted: boolean
}

const timeText = (ms: number | undefined, now: number): string => {
  if (ms === undefined) return '（无）'
  const delta = ms - now
  const sign = delta < 0 ? '前' : '后'
  const minutes = Math.round(Math.abs(delta) / 60_000)
  return `${new Date(ms).toISOString()}（${sign} ${minutes} 分钟）`
}

/** 一条规则在当前事实下为什么到期 / 不到期（提示是推导，判定以解释器结果为准）。 */
function timeHint(
  rule: TimeRule,
  input: TimeEvaluationInput,
  occurrence: TimeOccurrenceView | undefined,
): string {
  const now = input.facts.nowMs
  const local = input.facts.local
  if (local === undefined) return '本地时间不可用（时区不合法）：解释器 fail-closed，不判定'
  const schedule = rule.schedule
  switch (schedule.kind) {
    case 'daily': {
      const target = minutesOfClock(schedule.at) ?? 0
      const current = `${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`
      // 去重键要整键比对：昨天那次触发不代表今天已经触发过。
      if (occurrence?.lastKey === `d:${local.dayKey}`) {
        return `今天 ${local.dayKey} 已触发过（去重键 ${occurrence.lastKey}）；下次在明天 ${schedule.at} 之后`
      }
      return local.minutes < target
        ? `本地 ${current} 还没到 ${schedule.at}`
        : `已到 ${schedule.at}，等待下一次求值`
    }
    case 'weekly': {
      const target = minutesOfClock(schedule.at) ?? 0
      const today = schedule.days.some((day) => weekdayNumber(day) === local.weekday)
      if (!today) return `今天不是声明里的星期（本地星期 ${local.weekday}）`
      return occurrence?.lastKey === `w:${local.dayKey}`
        ? `今天已触发过（去重键 ${occurrence.lastKey}）`
        : `今天命中星期，${local.minutes < target ? '还没到时刻' : '已到时刻，等待下一次求值'}`
    }
    case 'interval': {
      const anchor = occurrence?.armedAt
      if (anchor === undefined) return '还没有起算锚点：下一次求值会从这里开始计时'
      const next = anchor + schedule.everyMinutes * 60_000
      return `锚点 ${timeText(anchor, now)}；每 ${schedule.everyMinutes} 分钟，下一次不早于 ${timeText(next, now)}`
    }
    case 'cooldown': {
      const anchor = occurrence?.lastFiredAt ?? occurrence?.armedAt
      if (anchor === undefined) return '还没有触发或起算记录：下一次求值视为可到期'
      const next = anchor + schedule.minutes * 60_000
      return `上次锚点 ${timeText(anchor, now)}；冷却 ${schedule.minutes} 分钟，下一次不早于 ${timeText(next, now)}`
    }
    case 'after-state': {
      if (occurrence?.armedAt === undefined) return '没有处于目标值的作用域记录：after-state 不起算'
      const due = occurrence.armedAt + schedule.minutes * 60_000
      return `进入目标值 ${timeText(occurrence.armedAt, now)}；${schedule.minutes} 分钟后到期 ${timeText(due, now)}`
    }
  }
}

/**
 * 解释时间规则是否到期：调用纯解释器 evaluateTimeRules，绝不调用壳的 tick，
 * 也不写 occurrence（解释器不修改入参，只返回新的记录）。
 */
export function explainTime(
  input: TimeEvaluationInput,
  options: ExplainOptions = {},
): TimeExplanation {
  const limits = debugLimitsOf(options.limits)
  const evaluation = evaluateTimeRules(input)
  const rules: TimeRuleExplanation[] = []
  let aborted = false
  for (const rule of input.rules) {
    if (rules.length >= limits.maxItems || isAborted(options.signal)) {
      aborted = aborted || isAborted(options.signal)
      break
    }
    const intent = evaluation.intents.find((item) => item.ruleId === rule.id)
    const block = evaluation.blocked.find((item) => item.ruleId === rule.id)
    const prefix = `${rule.id}@`
    const occurrences: TimeOccurrenceView[] = Object.entries(input.occurrences)
      .filter(([key]) => key === rule.id || key.startsWith(prefix))
      .slice(0, limits.maxItems)
      .map(([key, record]) => ({
        key,
        ...(record.kind === undefined ? {} : { kind: record.kind }),
        ...(record.lastFiredAt === undefined ? {} : { lastFiredAt: record.lastFiredAt }),
        ...(record.armedAt === undefined ? {} : { armedAt: record.armedAt }),
        ...(record.lastKey === undefined ? {} : { lastKey: record.lastKey }),
        ...(record.scope === undefined ? {} : { scope: record.scope }),
        seenAt: record.seenAt,
      }))
    rules.push({
      ruleId: rule.id,
      schedule: timeScheduleText(rule.schedule),
      status: intent !== undefined ? 'due' : block !== undefined ? 'blocked' : 'not_due',
      ...(block === undefined ? {} : { blockCode: block.code, reason: block.reason }),
      ...(intent === undefined
        ? {}
        : { intent: { eventKey: intent.eventKey, dueAt: intent.dueAt, action: intent.action } }),
      occurrences,
      hint: timeHint(rule, input, occurrences[0]),
    })
  }
  return {
    nowMs: input.facts.nowMs,
    rolledBack: evaluation.rolledBack,
    examined: evaluation.examined,
    pruned: evaluation.pruned,
    rules,
    truncated: input.rules.length > limits.maxItems,
    aborted,
  }
}

/* ── 授权 ───────────────────────────────────────────────────────── */

/**
 * 授权解释的输入：全部是只读事实，由调用方从台账 / 待确认队列读出。
 * levels 只给名次，不把壳的级别策略搬进共享包。
 */
export interface AuthorizationExplanationInput {
  readonly permission: string
  readonly declaredPermissions: readonly string[]
  readonly requiredLevel: string
  readonly grantedLevel?: string
  readonly levelRanks: Readonly<Record<string, number>>
  readonly standingGrant?: boolean
  readonly singleUseToken?: boolean
  /** 这一级按启用期判定（壳的 B 级）。 */
  readonly enablementScoped?: boolean
  readonly enablement?: boolean
  readonly pending?: 'none' | 'pending' | 'denied'
  readonly ledgerReadable?: boolean
  readonly pendingReadable?: boolean
}

export interface AuthorizationCheckResult {
  readonly code: string
  readonly ok: boolean
  readonly detail: string
}

export interface AuthorizationExplanation {
  readonly allowed: boolean
  readonly outcome: 'authorized' | 'pending' | 'denied' | 'rejected'
  readonly checks: readonly AuthorizationCheckResult[]
  readonly reason?: string
  readonly next?: string
}

const covered = (declared: readonly string[], permission: string): boolean =>
  declared.some(
    (item) => permission === item || permission.startsWith(item.endsWith('.') ? item : `${item}.`),
  )

/**
 * 授权判定链（只读）：逐项给出通过与否、原因码与下一步可执行办法。
 * 本函数不授予、不确认、不登记任何请求；它只是把调用方读到的事实排成一条链。
 */
export function explainAuthorization(
  input: AuthorizationExplanationInput,
): AuthorizationExplanation {
  const checks: AuthorizationCheckResult[] = []
  const add = (code: string, ok: boolean, detail: string): void => {
    checks.push({ code, ok, detail })
  }
  add('ledger-readable', input.ledgerReadable !== false, input.ledgerReadable === false ? '授权台账不可读' : '授权台账可读')
  add('pending-readable', input.pendingReadable !== false, input.pendingReadable === false ? '待确认队列不可读' : '待确认队列可读')
  const permissionOk = covered(input.declaredPermissions, input.permission)
  add(
    'permission-covered',
    permissionOk,
    permissionOk
      ? `模块工具声明覆盖 ${input.permission}`
      : `模块工具没有声明 ${input.permission}（声明：${input.declaredPermissions.length === 0 ? '无' : input.declaredPermissions.join('、')}）`,
  )
  const requiredRank = input.levelRanks[input.requiredLevel]
  add(
    'required-level-known',
    requiredRank !== undefined,
    requiredRank === undefined ? `未知的级别名：${input.requiredLevel}` : `${input.permission} 需要 ${input.requiredLevel} 级`,
  )
  if (input.enablementScoped === true) {
    add('enablement', input.enablement === true, input.enablement === true ? '当前启用期有效' : '当前没有启用期')
  }
  const grantedRank = input.grantedLevel === undefined ? undefined : input.levelRanks[input.grantedLevel]
  const levelOk =
    requiredRank !== undefined && grantedRank !== undefined && grantedRank >= requiredRank
  add(
    'level-sufficient',
    levelOk,
    input.grantedLevel === undefined
      ? '没有任何已授予的级别'
      : `已授予 ${input.grantedLevel} 级${requiredRank === undefined ? '' : `，需要 ${input.requiredLevel} 级`}`,
  )
  const tokenOk = input.standingGrant === true || input.singleUseToken === true
  add(
    'grant-present',
    tokenOk,
    input.standingGrant === true
      ? '有免重问的常驻授权'
      : input.singleUseToken === true
        ? '有一次性授权令牌（用后即焚）'
        : '没有有效授权',
  )
  const pending = input.pending ?? 'none'
  add(
    'pending-state',
    pending === 'none',
    pending === 'none' ? '没有待确认请求' : pending === 'pending' ? '有一条待确认请求' : '请求已被拒绝',
  )

  const baseOk =
    checks
      .filter((check) => check.code !== 'grant-present' && check.code !== 'pending-state')
      .every((check) => check.ok) && tokenOk
  if (baseOk) return { allowed: true, outcome: 'authorized', checks }
  if (pending === 'pending') {
    return {
      allowed: false,
      outcome: 'pending',
      checks,
      reason: '等待用户在面板确认',
      next: '请在面板「授权」里确认或拒绝这条请求；模型输出或聊天里的「已同意」不算确认。',
    }
  }
  if (pending === 'denied') {
    return {
      allowed: false,
      outcome: 'denied',
      checks,
      reason: '请求已被用户拒绝',
      next: '不要重复发起；等请求过期或在面板重新处理。',
    }
  }
  const failed = checks.filter((check) => !check.ok).map((check) => check.code)
  return {
    allowed: false,
    outcome: 'rejected',
    checks,
    reason: `未通过：${failed.join('、')}`,
    next: !permissionOk
      ? '让模块声明的工具写全需要的权限，或换一个覆盖该权限的工具。'
      : levelOk
        ? '调用一次该工具，让壳登记待确认请求，再到面板确认。'
        : '在面板授权对应级别（A 级可直接授予，B/C 走待确认）。',
  }
}

/* ── 汇总报告 ───────────────────────────────────────────────────── */

export interface DebugReportInput {
  readonly modules: readonly ModuleManifest[]
  readonly facts: TurnFacts
  /** 只看这一个模块；省略时每个模块都解释（受 maxItems 限制）。 */
  readonly moduleId?: string
  /** 是否附上逐格触发树；缺省 true。只要挂载计划时传 false。 */
  readonly includeWhen?: boolean
  readonly scope?: DebugScopeInput
  readonly rules?: DebugRulesInput
  readonly time?: TimeEvaluationInput
  readonly authorization?: AuthorizationExplanationInput
  readonly limits?: Partial<DebugLimits>
  readonly signal?: DebugSignal
}

export interface ModuleWhenExplanation {
  readonly moduleId: string
  readonly when: WhenExplanation
  readonly unless: readonly WhenAtomResult[]
}

export interface DebugReport {
  readonly plan?: PlanExplanation
  readonly when?: readonly ModuleWhenExplanation[]
  readonly scope?: ScopeExplanation
  readonly rules?: RulesExplanation
  readonly time?: TimeExplanation
  readonly authorization?: AuthorizationExplanation
  readonly truncated: boolean
  readonly aborted: boolean
}

/**
 * 汇总一份调试报告：可选模块的逐格触发树，加上调用方给的作用域 / 规则 / 时间 / 授权解释。
 * 所有子解释器都是纯函数；本函数不读环境、不写任何东西。
 */
export function buildDebugReport(input: DebugReportInput): DebugReport {
  const limits = debugLimitsOf(input.limits)
  const selected =
    input.moduleId === undefined
      ? input.modules
      : input.modules.filter((module) => module.id === input.moduleId)
  const when: ModuleWhenExplanation[] = []
  let aborted = false
  if (input.includeWhen !== false) {
    for (const module of selected) {
      if (when.length >= limits.maxItems || isAborted(input.signal)) {
        aborted = aborted || isAborted(input.signal)
        break
      }
      when.push({
        moduleId: module.id,
        when: explainWhen(module.when, input.facts.triggers, {
          limits,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        }),
        unless: module.unless.map((token, index) => ({
          path: `unless[${index}]`,
          token,
          value: walkWhen(token, input.facts.triggers),
        })),
      })
    }
  }
  const plan = explainPlan(input.modules, input.facts, {
    limits,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  return {
    plan,
    ...(input.includeWhen === false ? {} : { when }),
    ...(input.scope === undefined ? {} : { scope: explainScope(input.scope, { limits, ...(input.signal === undefined ? {} : { signal: input.signal }) }) }),
    ...(input.rules === undefined ? {} : { rules: explainRules(input.rules, { limits, ...(input.signal === undefined ? {} : { signal: input.signal }) }) }),
    ...(input.time === undefined ? {} : { time: explainTime(input.time, { limits, ...(input.signal === undefined ? {} : { signal: input.signal }) }) }),
    ...(input.authorization === undefined ? {} : { authorization: explainAuthorization(input.authorization) }),
    truncated: plan.truncated || selected.length > limits.maxItems,
    aborted: aborted || plan.aborted,
  }
}

/* ── 渲染 ───────────────────────────────────────────────────────── */

const reasonText = (status: string, reason: string | undefined): string =>
  reason === undefined ? status : `${status}：${reason}`

/** 挂载计划一节：状态、跳过原因、依赖与冲突。 */
export function planSections(
  plan: PlanExplanation,
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  const lines: string[] = [
    `挂载 ${plan.mounted.length} 个：${plan.mounted.length === 0 ? '（无）' : plan.mounted.map((item) => `${item.id}（${item.channels.join('、')}）`).join('、')}`,
  ]
  for (const module of plan.modules) {
    if (module.status === 'mounted') {
      lines.push(`- ${module.id}：挂载（优先级 ${String(module.priority)}）`)
      continue
    }
    const missing = module.missing === undefined ? '' : `；缺依赖：${module.missing.join('、')}`
    const conflict = module.conflictGroup === undefined ? '' : `；冲突组：${module.conflictGroup}`
    lines.push(`- ${module.id}：跳过（${module.reason ?? '原因未知'}${missing}${conflict}）`)
  }
  for (const item of plan.modules) {
    const failedRequires = item.requires.filter((entry) => !entry.mounted).map((entry) => entry.id)
    if (failedRequires.length > 0) lines.push(`- 依赖：${item.id} 缺 ${failedRequires.join('、')}`)
  }
  if (plan.conflicts.length === 0) {
    lines.push('冲突：无')
  } else {
    for (const conflict of plan.conflicts) {
      lines.push(`- 冲突组 ${conflict.conflictGroup}（${conflict.kind}）：${redactText(conflict.message, redaction)}`)
    }
  }
  return [{ title: '挂载计划', lines, ...(plan.truncated ? { omitted: 1 } : {}) }]
}

/** 逐格触发树一节：每个原子的路径与结果。 */
export function whenSections(
  when: readonly ModuleWhenExplanation[],
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  if (when.length === 0) return []
  const lines: string[] = []
  for (const item of when) {
    lines.push(`- ${item.moduleId}：when = ${String(item.when.value)}${item.when.truncated ? '（原子已截断）' : ''}`)
    for (const atom of item.when.atoms) {
      lines.push(`  - ${atom.path} ${atom.token} = ${String(atom.value)}`)
    }
    for (const atom of item.unless) {
      lines.push(`  - unless ${atom.token} = ${String(atom.value)}${atom.value ? '（排除）' : ''}`)
    }
  }
  return [{ title: '触发树', lines }]
}

/** 作用域判定一节：结论 + 每一步的状态与原因；原因里嵌的标识按步骤给出的清单脱敏。 */
export function scopeSections(
  scope: ScopeExplanation,
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  const ids = [...new Set(scope.steps.flatMap((step) => step.ids ?? []))].sort(
    (a, b) => b.length - a.length,
  )
  const clean = (text: string): string => {
    let out = text
    for (const id of ids) out = out.split(id).join(redactId(id, redaction))
    return redactText(out, redaction)
  }
  const lines: string[] = [
    `结论：${scope.allowed ? '放行' : `拒绝（${scope.rule ?? '未知'}）`}${scope.reason === undefined ? '' : `：${clean(scope.reason)}`}`,
  ]
  for (const step of scope.steps) {
    const mark = step.status === 'deny' ? '✗' : step.status === 'pass' ? '✓' : step.status === 'stop' ? '■' : '·'
    lines.push(
      `- ${mark} ${step.rule}/${step.check}：${reasonText(step.status, step.reason === undefined ? undefined : clean(step.reason))}`,
    )
  }
  if (scope.truncated) lines.push('- …（步骤已截断）')
  return [{ title: '作用域判定', lines }]
}

/** 规则求值一节：逐条条件原子与计划动作。 */
export function rulesSections(
  rules: RulesExplanation,
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  const lines: string[] = [`命中：${rules.hits.length === 0 ? '（无）' : rules.hits.join('、')}`]
  for (const rule of rules.rules) {
    const when = rule.when === undefined ? 'when =（恒真）' : `when = ${String(rule.when.value)}`
    const unless =
      rule.unless.length === 0 ? '' : `；unless = [${rule.unless.map((item) => String(item.value)).join(', ')}]`
    lines.push(`- ${rule.ruleId}：${when}${unless}；${rule.matched ? '命中' : '未命中'}`)
    if (rule.when !== undefined) {
      for (const atom of rule.when.atoms) {
        lines.push(
          atom.kind === 'token'
            ? `  - ${atom.path} ${atom.token ?? ''} = ${String(atom.value)}`
            : `  - ${atom.path} ${atom.state ?? ''} ${atom.op ?? ''} ${atom.expected === undefined ? '' : JSON.stringify(atom.expected)}；当前 ${redactValue(atom.current, redaction)} = ${String(atom.value)}`,
        )
      }
    }
    for (const action of rule.actions) {
      const before = action.before === undefined ? '' : `${redactValue(action.before, redaction)} → `
      const after = action.after === undefined ? '' : redactValue(action.after, redaction)
      lines.push(
        `  - 计划 ${action.kind} ${action.detail}：${before}${after}${action.note === undefined ? '' : `（${redactText(action.note, redaction)}）`}`,
      )
    }
  }
  if (rules.stop !== undefined) {
    lines.push(`- 解释器停下（${rules.stop.reason}）：${redactText(rules.stop.message, redaction)}`)
  }
  if (rules.truncated) lines.push('- …（规则已截断）')
  return [{ title: '规则求值', lines }]
}

/** 时间规则一节：每条规则的状态、occurrence 与提示。 */
export function timeSections(
  time: TimeExplanation,
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  const lines: string[] = [
    `时刻：${new Date(time.nowMs).toISOString()}；检查 ${time.examined} 条${time.rolledBack ? '；时钟回拨，不触发' : ''}`,
  ]
  for (const rule of time.rules) {
    const status =
      rule.status === 'due'
        ? `到期（意图 ${rule.intent?.eventKey ?? ''}，${rule.intent === undefined ? '' : new Date(rule.intent.dueAt).toISOString()}）`
        : rule.status === 'blocked'
          ? `被挡（${rule.blockCode ?? '未知'}）：${redactText(rule.reason ?? '', redaction)}`
          : '未到期'
    lines.push(`- ${rule.ruleId}（${rule.schedule}）：${status}`)
    for (const occurrence of rule.occurrences) {
      lines.push(
        `  - occurrence ${redactId(occurrence.key, redaction)}：kind=${occurrence.kind ?? '（无）'} lastKey=${occurrence.lastKey ?? '（无）'} ` +
          `armedAt=${occurrence.armedAt === undefined ? '（无）' : new Date(occurrence.armedAt).toISOString()} ` +
          `lastFiredAt=${occurrence.lastFiredAt === undefined ? '（无）' : new Date(occurrence.lastFiredAt).toISOString()}` +
          (occurrence.scope === undefined ? '' : ` scope=${redactId(occurrence.scope, redaction)}`),
      )
    }
    lines.push(`  - 提示：${redactText(rule.hint, redaction)}`)
  }
  if (time.pruned.length > 0) lines.push(`- 淘汰 occurrence：${time.pruned.length} 条`)
  if (time.truncated) lines.push('- …（规则已截断）')
  return [{ title: '时间规则', lines }]
}

/** 授权判定一节：检查链与下一步。 */
export function authorizationSections(
  authorization: AuthorizationExplanation,
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  const lines: string[] = [
    `结论：${authorization.outcome}${authorization.reason === undefined ? '' : `：${redactText(authorization.reason, redaction)}`}`,
  ]
  for (const check of authorization.checks) {
    lines.push(`- ${check.ok ? '✓' : '✗'} ${check.code}：${redactText(check.detail, redaction)}`)
  }
  if (authorization.next !== undefined) lines.push(`- 下一步：${redactText(authorization.next, redaction)}`)
  return [{ title: '授权判定', lines }]
}

/**
 * 把一份报告渲染成节。壳与工坊共用这一份，差别只在脱敏口径与字符上限。
 * 只写判定结果、原因码、布尔、字段名/类型/长度/哈希；不写事件正文与密钥。
 */
export function debugSectionsOf(
  report: DebugReport,
  redaction: DebugRedaction = DEBUG_REDACTION,
): DebugSection[] {
  return [
    ...(report.plan === undefined ? [] : planSections(report.plan, redaction)),
    ...(report.when === undefined ? [] : whenSections(report.when, redaction)),
    ...(report.scope === undefined ? [] : scopeSections(report.scope, redaction)),
    ...(report.rules === undefined ? [] : rulesSections(report.rules, redaction)),
    ...(report.time === undefined ? [] : timeSections(report.time, redaction)),
    ...(report.authorization === undefined
      ? []
      : authorizationSections(report.authorization, redaction)),
  ]
}

/** 渲染一份报告：口径与上限都可传；上限由调用方从 toolLimits 取。 */
export function renderDebugReport(
  report: DebugReport,
  options: { readonly redaction?: DebugRedaction; readonly maxChars?: number } = {},
): DebugDocument {
  return renderDebug(
    debugSectionsOf(report, options.redaction ?? DEBUG_REDACTION),
    options.maxChars ?? DEBUG_LIMITS.maxChars,
  )
}
