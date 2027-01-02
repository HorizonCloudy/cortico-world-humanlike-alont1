/**
 * 触发匹配与注入规划：纯函数，无 IO、无宿主类型依赖。
 * 壳与工坊共用这一层：同一份模块声明 + 同一份事件事实 → 同一个挂载计划。
 *
 * 语义：
 * - when 是触发表达：旧包是「全部满足」（AND）的触发词数组；新包可用
 *   `{ all, any, none }` 布尔树（可嵌套，空数组按数学语义）。unless 仍是「任何一条
 *   命中就排除」（NOR）的数组。
 * - 'always' 恒真：在 when 里恒满足，在 unless 里恒排除。
 * - 先排除停用、未授权、未知触发词、未知注入通道，再处理冲突组，最后按 requires 摘除
 *   依赖未挂载的模块。
 * - requires 的摘除发生在冲突组判定之后，且**不补位**：被摘的模块不会让同冲突组的
 *   落选者重新挂上，该组本轮保持空缺（落选者仍是 conflict_lost）。这样结果只取决于
 *   一份确定的判定顺序，不会因为反复重排而振荡；需要那个能力时，用户应启用依赖或停用
 *   依赖它的模块（list 与面板按 requires_unmet 给出同样的提示）。
 * - 冲突组就是互斥声明：优先级缺失或最高优先级并列 → 整组停止挂载并记录。
 * - 挂载后，无模型可见工具的只读模块若提示词相同，合并通道只保留优先级最高的那一份。
 *   只有仅流程工具的模块在模型视角下按纯提示词模块处理。
 */
import { INJECTION_CHANNELS, isTriggerToken } from './constants.ts'
import type { InjectionChannel } from './constants.ts'
import { toolCallableBy } from './tools.ts'
import type { ModuleManifest, WhenNode, WhenOperand } from './types.ts'

/** 一轮里由壳归一化出来的事实集合，如 direct_request、quoted_only、scene_group。 */
export interface TurnFacts {
  readonly triggers: ReadonlySet<string>
  /** 面板或配置里被停用的模块 id。 */
  readonly disabledModules?: ReadonlySet<string>
  /** 当前没有授权的模块 id。 */
  readonly unauthorizedModules?: ReadonlySet<string>
}

export type SkipReason =
  | 'disabled'
  | 'unauthorized'
  | 'when_unmatched'
  | 'except_matched'
  | 'unknown_trigger'
  | 'unknown_channel'
  | 'conflict_lost'
  | 'requires_unmet'
  | 'duplicate_prompt'

export interface SkippedModule {
  readonly id: string
  readonly reason: SkipReason
  /** requires_unmet 时缺的依赖模块 id（去重、按声明顺序）。 */
  readonly missing?: readonly string[]
}

export interface MountedModule {
  readonly id: string
  readonly channels: readonly InjectionChannel[]
  readonly priority: number | null
}

export interface ConflictingModule {
  readonly id: string
  readonly priority: number | null
}

export interface PlanConflict {
  readonly conflictGroup: string
  readonly kind: 'missing_priority' | 'tied_priority'
  readonly modules: readonly ConflictingModule[]
  /** 并列的优先级；有模块没写优先级时为 null。 */
  readonly priority: number | null
  readonly message: string
}

export interface TurnPlan {
  readonly mounted: readonly MountedModule[]
  readonly skipped: readonly SkippedModule[]
  readonly conflicts: readonly PlanConflict[]
}

interface Candidate {
  readonly module: ModuleManifest
  readonly priority: number | null
}

interface DraftMount {
  readonly id: string
  channels: InjectionChannel[]
  readonly priority: number | null
}

const holds = (token: string, facts: ReadonlySet<string>): boolean =>
  token === 'always' || facts.has(token)

/** 操作数 → 子表达式列表：数组是多项，别的都是一个表达式。 */
const operandsOf = (operand: WhenOperand): readonly WhenOperand[] =>
  Array.isArray(operand) ? operand : [operand]

/** 遍历时看到的节点种类：原子词、数组（AND）、布尔树节点。 */
export type WhenNodeKind = 'token' | 'array' | 'node'

/**
 * 遍历访问器：只观测，不改结果。
 * path 是根为 `when` 的结构路径（`when.all[0]`、`when.any[1].none`），
 * 诊断用它把逐原子结果对回声明里的位置。
 */
export interface WhenVisit {
  readonly enter?: (path: string, kind: WhenNodeKind) => void
  readonly atom?: (path: string, token: string, value: boolean) => void
  readonly leave?: (path: string, kind: WhenNodeKind, value: boolean) => void
}

/**
 * 触发表达的唯一遍历（见 types.ts 的 WhenExpr 说明）。
 * 空数组按数学语义：all 真、any 假、none 真；节点里并存的子句全部满足才算命中。
 *
 * 不求值短路：每个子表达式都算一遍（纯判定，没有副作用），诊断才看得到全部分支；
 * 布尔结果与短路求值完全相同。`evaluateWhen` 与行为调试器共用这一份语义。
 */
export function walkWhen(
  expr: WhenOperand,
  facts: ReadonlySet<string>,
  visit?: WhenVisit,
  path = 'when',
): boolean {
  if (typeof expr === 'string') {
    const value = holds(expr, facts)
    visit?.enter?.(path, 'token')
    visit?.atom?.(path, expr, value)
    visit?.leave?.(path, 'token', value)
    return value
  }
  if (Array.isArray(expr)) {
    visit?.enter?.(path, 'array')
    const items = expr as readonly WhenOperand[]
    const values = items.map((item, index) => walkWhen(item, facts, visit, `${path}[${index}]`))
    const value = values.every((item) => item)
    visit?.leave?.(path, 'array', value)
    return value
  }
  const node = expr as WhenNode
  visit?.enter?.(path, 'node')
  let value = true
  if (node.all !== undefined) {
    const results = operandsOf(node.all).map((item, index) =>
      walkWhen(item, facts, visit, `${path}.all[${index}]`),
    )
    if (!results.every((item) => item)) value = false
  }
  if (node.any !== undefined) {
    const results = operandsOf(node.any).map((item, index) =>
      walkWhen(item, facts, visit, `${path}.any[${index}]`),
    )
    if (!results.some((item) => item)) value = false
  }
  if (node.none !== undefined) {
    const results = operandsOf(node.none).map((item, index) =>
      walkWhen(item, facts, visit, `${path}.none[${index}]`),
    )
    if (results.some((item) => item)) value = false
  }
  visit?.leave?.(path, 'node', value)
  return value
}

/** 触发表达的求值：遍历只有 walkWhen 一处。 */
export function evaluateWhen(expr: WhenOperand, facts: ReadonlySet<string>): boolean {
  return walkWhen(expr, facts)
}

/** 触发表达里的全部原子词（去重，按出现顺序）。诊断、可评估性与校验共用。 */
export function triggerTokensOf(expr: WhenOperand): string[] {
  const tokens: string[] = []
  const visit = (item: WhenOperand): void => {
    if (typeof item === 'string') {
      if (!tokens.includes(item)) tokens.push(item)
      return
    }
    if (Array.isArray(item)) {
      for (const child of item as readonly WhenOperand[]) visit(child)
      return
    }
    const node = item as WhenNode
    for (const clause of [node.all, node.any, node.none]) {
      if (clause !== undefined) visit(clause)
    }
  }
  visit(expr)
  return tokens
}

/** 触发表达里不在封闭词表里的原子词（去重）。 */
export function unknownTriggerTokens(expr: WhenOperand): string[] {
  return triggerTokensOf(expr).filter((token) => !isTriggerToken(token))
}

const matchesWhen = (module: ModuleManifest, facts: ReadonlySet<string>): boolean =>
  evaluateWhen(module.when, facts)

const matchesUnless = (module: ModuleManifest, facts: ReadonlySet<string>): boolean =>
  module.unless.some((token) => holds(token, facts))

const hasUnknownTrigger = (module: ModuleManifest): boolean =>
  unknownTriggerTokens(module.when).length > 0 ||
  module.unless.some((token) => !isTriggerToken(token))

const hasUnknownChannel = (module: ModuleManifest): boolean =>
  module.inject.some((channel) => !(INJECTION_CHANNELS as readonly string[]).includes(channel))

const priorityOf = (module: ModuleManifest): number | null =>
  typeof module.priority === 'number' && Number.isFinite(module.priority) ? module.priority : null

/** 码点比较，不用 localeCompare：工坊在浏览器、壳在 Node，排序必须一致。 */
const compareId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const draftOf = (candidate: Candidate): DraftMount => ({
  id: candidate.module.id,
  channels: [...candidate.module.inject],
  priority: candidate.priority,
})

/** 同一冲突组里选出能挂载的模块；冲突时整组放弃并记录。 */
function resolveGroup(
  group: string,
  candidates: readonly Candidate[],
  mounted: Map<string, DraftMount>,
  skipped: SkippedModule[],
  conflicts: PlanConflict[],
): void {
  const first = candidates[0]
  if (candidates.length === 1 && first !== undefined) {
    mounted.set(first.module.id, draftOf(first))
    return
  }

  const priorities = candidates.map((candidate) => candidate.priority)
  const missing = priorities.some((priority) => priority === null)
  const numeric = priorities.filter((priority): priority is number => priority !== null)
  const top = numeric.length > 0 ? Math.max(...numeric) : null
  const tied = !missing && numeric.filter((priority) => priority === top).length > 1

  if (!missing && !tied && top !== null) {
    for (const candidate of candidates) {
      if (candidate.priority === top) {
        mounted.set(candidate.module.id, draftOf(candidate))
      } else {
        skipped.push({ id: candidate.module.id, reason: 'conflict_lost' })
      }
    }
    return
  }

  const modules = candidates.map((candidate) => ({ id: candidate.module.id, priority: candidate.priority }))
  const names = modules.map((module) => module.id).join('、')
  conflicts.push({
    conflictGroup: group,
    kind: missing ? 'missing_priority' : 'tied_priority',
    modules,
    priority: missing ? null : top,
    message: missing
      ? `冲突组 ${group} 有模块没写优先级，整组停止挂载：${names}`
      : `冲突组 ${group} 的模块在优先级 ${String(top)} 上并列，整组停止挂载：${names}`,
  })
  for (const candidate of candidates) {
    skipped.push({ id: candidate.module.id, reason: 'conflict_lost' })
  }
}

/**
 * 依赖摘除：drafts 里缺了任一 requires 的模块整份摘掉并记 requires_unmet；
 * 迭代到稳定，传递依赖也摘除。
 */
function pruneUnmetRequires(
  drafts: DraftMount[],
  byId: ReadonlyMap<string, ModuleManifest>,
  skipped: SkippedModule[],
): void {
  for (let changed = true; changed; ) {
    changed = false
    const present = new Set(drafts.map((draft) => draft.id))
    for (let index = drafts.length - 1; index >= 0; index -= 1) {
      const draft = drafts[index]
      if (draft === undefined) continue
      const module = byId.get(draft.id)
      const missing = (module?.requires ?? []).filter((dependency) => !present.has(dependency))
      if (missing.length === 0) continue
      drafts.splice(index, 1)
      skipped.push({ id: draft.id, reason: 'requires_unmet', missing })
      changed = true
    }
  }
}

/**
 * 规划一轮的挂载集合。
 * 结果确定：mounted 按优先级降序、同优先级按 id 码点；skipped 按模块声明顺序；conflicts 按冲突组名。
 */
export function planTurn(modules: readonly ModuleManifest[], facts: TurnFacts): TurnPlan {
  const skipped: SkippedModule[] = []
  const position = new Map(modules.map((module, index) => [module.id, index] as const))
  const byId = new Map(modules.map((module) => [module.id, module] as const))
  const grouped = new Map<string, Candidate[]>()
  const ungrouped: Candidate[] = []

  for (const module of modules) {
    if (facts.disabledModules?.has(module.id)) {
      skipped.push({ id: module.id, reason: 'disabled' })
      continue
    }
    if (facts.unauthorizedModules?.has(module.id)) {
      skipped.push({ id: module.id, reason: 'unauthorized' })
      continue
    }
    if (hasUnknownTrigger(module)) {
      skipped.push({ id: module.id, reason: 'unknown_trigger' })
      continue
    }
    if (hasUnknownChannel(module)) {
      skipped.push({ id: module.id, reason: 'unknown_channel' })
      continue
    }
    if (!matchesWhen(module, facts.triggers)) {
      skipped.push({ id: module.id, reason: 'when_unmatched' })
      continue
    }
    if (matchesUnless(module, facts.triggers)) {
      skipped.push({ id: module.id, reason: 'except_matched' })
      continue
    }
    const candidate: Candidate = { module, priority: priorityOf(module) }
    if (module.conflictGroup === undefined) {
      ungrouped.push(candidate)
    } else {
      const group = grouped.get(module.conflictGroup) ?? []
      group.push(candidate)
      grouped.set(module.conflictGroup, group)
    }
  }

  const mountedById = new Map<string, DraftMount>()
  for (const candidate of ungrouped) {
    mountedById.set(candidate.module.id, draftOf(candidate))
  }
  const conflicts: PlanConflict[] = []
  for (const group of [...grouped.keys()].sort(compareId)) {
    resolveGroup(group, grouped.get(group) ?? [], mountedById, skipped, conflicts)
  }

  // requires：依赖必须真的挂载。冲突组里落选的依赖、被停用/未授权/触发不满足的依赖
  // 都会让依赖它的模块一起摘除；迭代到稳定，传递依赖也一样。
  // 放在冲突组之后：先知道谁真的挂上了，再摘依赖者。
  const mountedDrafts = [...mountedById.values()]
  pruneUnmetRequires(mountedDrafts, byId, skipped)

  // 先去重前排序：同一提示词只留优先级最高的那份，通道合并进保留者。
  const ordered = mountedDrafts.sort((a, b) => {
    const priorityA = a.priority ?? Number.NEGATIVE_INFINITY
    const priorityB = b.priority ?? Number.NEGATIVE_INFINITY
    return priorityB - priorityA || compareId(a.id, b.id)
  })
  const keptByPrompt = new Map<string, DraftMount>()
  const kept: DraftMount[] = []
  for (const draft of ordered) {
    const module = byId.get(draft.id)
    if (module === undefined) continue
    if (module.tools.some((tool) => toolCallableBy(tool, 'model'))) {
      kept.push(draft)
      continue
    }
    const existing = keptByPrompt.get(module.prompt)
    if (existing === undefined) {
      keptByPrompt.set(module.prompt, draft)
      kept.push(draft)
      continue
    }
    for (const channel of draft.channels) {
      if (!existing.channels.includes(channel)) existing.channels.push(channel)
    }
    skipped.push({ id: draft.id, reason: 'duplicate_prompt' })
  }

  // 去重后再核一次 requires：提示词去重可能摘掉被依赖的纯提示词模块
  // （含只有仅流程工具的模块），依赖它的模块不能继续挂着。
  pruneUnmetRequires(kept, byId, skipped)

  skipped.sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0))

  return {
    mounted: kept.map((draft) => ({
      id: draft.id,
      channels: [...draft.channels],
      priority: draft.priority,
    })),
    skipped,
    conflicts,
  }
}
