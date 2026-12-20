/**
 * 工坊的模块事件回放（#57）：只调共享纯函数与内存状态，不执行包内代码。
 *
 * - 声明、负载、信封、作用域判定与链上限都来自共享包（events.ts / scope.ts / rules.ts），
 *   与壳同一份实现；
 * - 处理器动作只在内存状态表上回放：权限按「本次调用权限 ∩ 处理器模块权限」核对，
 *   包级状态不写，越界动作记跳过；
 * - 结果显示链、每步命中、截断原因与每步作用域；不冒充真实存档、授权或写权。
 */
import {
  EVENT_HARD_LIMITS,
  applyRuleAction,
  deriveStateScope,
  evaluateRules,
  eventPayloadValues,
  formatScope,
  permissionCovered,
  resolveEmitPayload,
  resolveStateValue,
  ruleActionPermission,
  runEventChain,
  type EventChainResult,
  type EventEmission,
  type EventLimits,
  type EventModule,
  type ModuleManifest,
  type RuleAction,
  type RuleDeclaration,
  type ScopeDescriptor,
  type ScopeScene,
} from 'humanlike-playbook-schema'

/** 一条种子事件：从哪个模块发出、事件名与负载。 */
export interface SimulatedEventSeed {
  readonly moduleId: string
  readonly event: string
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface SimulateEventOptions {
  readonly modules: readonly ModuleManifest[]
  readonly request: ScopeDescriptor
  readonly seed: readonly SimulatedEventSeed[]
  readonly speakers?: readonly string[]
  readonly work?: boolean
  readonly scene?: ScopeScene
  /** 当轮触发词：处理器规则的 when 用它求值。 */
  readonly facts?: readonly string[]
  /** 模块 id → 状态名 → 初始值；缺省按声明默认值。 */
  readonly state?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** 本次工具调用声明的权限；缺省取种子模块声明的工具权限并集。 */
  readonly callPermissions?: readonly string[]
  /** 链上限：只能比硬常量更低，更高会被夹到硬常量。 */
  readonly limits?: Partial<EventLimits>
}

/** 一步处理器在内存里的回放：命中、执行与跳过。 */
export interface SimulatedEventStep {
  readonly event: string
  readonly moduleId: string
  readonly depth: number
  readonly scope: string
  readonly hits: readonly string[]
  readonly actions: readonly {
    readonly ruleId: string
    readonly actionIndex: number
    readonly action: RuleAction
    readonly permission: string
    readonly before?: unknown
    readonly after?: unknown
  }[]
  readonly skips: readonly {
    readonly ruleId: string
    readonly actionIndex: number
    readonly permission: string
    readonly reason: string
  }[]
  readonly emissions: readonly string[]
}

/** 一次事件回放的完整结果。 */
export interface SimulatedEventChain {
  readonly chainId: string
  readonly seeds: readonly string[]
  readonly steps: readonly SimulatedEventStep[]
  readonly emitted: number
  readonly handled: number
  readonly dropped: number
  readonly truncated?: { readonly reason: string; readonly message: string }
  readonly receipts: EventChainResult['receipts']
  readonly values: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly text: string
}

/** 模块声明的工具权限并集：与壳的「处理器模块自己声明的权限」同一口径。 */
function declaredPermissions(module: ModuleManifest): string[] {
  const permissions: string[] = []
  for (const tool of module.tools) {
    for (const permission of tool.permissions) {
      if (!permissions.includes(permission)) permissions.push(permission)
    }
  }
  return permissions
}

/** 处理器要跑的规则：引用规则 id，或把内联动作包成一条无条件规则。 */
function rulesOfHandler(module: ModuleManifest, rules: readonly string[], actions: readonly RuleAction[], event: string): RuleDeclaration[] {
  if (rules.length === 0) return [{ id: `event:${event}`, unless: [], actions }]
  const byId = new Map((module.rules ?? []).map((rule) => [rule.id, rule] as const))
  return rules.flatMap((id) => {
    const rule = byId.get(id)
    return rule === undefined ? [] : [rule]
  })
}

/**
 * 回放一条事件链。
 * 结果确定：同一输入永远得到同一份链、步骤与状态。
 */
export function simulateEventChain(options: SimulateEventOptions): SimulatedEventChain {
  const byId = new Map(options.modules.map((module) => [module.id, module] as const))
  const request = options.request
  const facts = new Set(options.facts ?? ['always'])
  const state: Record<string, Record<string, unknown>> = Object.fromEntries(
    Object.entries(options.state ?? {}).map(([moduleId, values]) => [moduleId, { ...values }]),
  )
  const steps: SimulatedEventStep[] = []
  const seedModuleId = options.seed[0]?.moduleId ?? ''
  const callPermissions =
    options.callPermissions ?? (byId.get(seedModuleId) === undefined ? [] : declaredPermissions(byId.get(seedModuleId)!))
  const limits: { -readonly [K in keyof EventLimits]?: number } = {}
  for (const [key, value] of Object.entries(options.limits ?? {})) {
    if (typeof value !== 'number') continue
    const limitKey = key as keyof EventLimits
    limits[limitKey] = Math.min(value, EVENT_HARD_LIMITS[limitKey])
  }

  // 种子负载先按各自模块的声明解析（与壳里 #53 执行器做的是同一件事）。
  const seed: EventEmission[] = []
  const seedProblems: string[] = []
  for (const item of options.seed) {
    const module = byId.get(item.moduleId)
    const declaration = module?.events?.emit.find((entry) => entry.name === item.event)
    if (module === undefined || declaration === undefined) {
      seedProblems.push(`种子 ${item.event}：模块 ${item.moduleId} 没有声明它`)
      continue
    }
    const values = state[module.id] ?? {}
    const resolved = resolveEmitPayload({
      declaration,
      spec: item.payload ?? {},
      readState: (name) => readDeclaredState(module, values, name, request),
    })
    if (!resolved.ok) {
      seedProblems.push(`种子 ${item.event}：${resolved.reason}`)
      continue
    }
    seed.push({ event: item.event, payload: resolved.payload })
  }

  const chain = runEventChain({
    modules: options.modules.map(
      (module): EventModule => ({
        id: module.id,
        emits: module.events?.emit ?? [],
        handlers: module.events?.on ?? [],
        ...(module.eventLimits === undefined ? {} : { eventLimits: module.eventLimits }),
      }),
    ),
    scopeOf: () => ({
      request,
      speakers: new Set(options.speakers ?? []),
      work: options.work ?? false,
      scene: options.scene ?? 'default',
    }),
    seed,
    seedModuleId,
    chainId: 'workshop-chain',
    now: 0,
    limits: { ...hardLimitsOf(options.modules), ...limits },
    execute: (step) => {
      const module = byId.get(step.handlerModuleId)
      if (module === undefined) return { kind: 'skipped', reason: `模块不存在：${step.handlerModuleId}` }
      const values = state[module.id] ?? {}
      const declarations = new Map((module.state ?? []).map((item) => [item.name, item] as const))
      const rules = rulesOfHandler(module, step.handler.rules, step.handler.actions, step.envelope.event)
      if (rules.length === 0) return { kind: 'skipped', reason: '处理器引用的规则不存在' }
      const initial: Record<string, unknown> = {}
      for (const [name, declaration] of declarations) {
        initial[name] = resolveStateValue(declaration, values[name]).value
      }
      const evaluation = evaluateRules({
        rules,
        declarations: [...declarations.values()],
        facts,
        values: initial,
        event: eventPayloadValues(step.envelope.payload),
        limits: {
          maxSteps: rules.length,
          maxActions: hardLimitsOf(options.modules).maxActionsPerHandler,
          maxRounds: 1,
        },
      })
      const effective = declaredPermissions(module).filter((permission) =>
        permissionCovered(callPermissions, permission),
      )
      const actions: SimulatedEventStep['actions'][number][] = []
      const skips: SimulatedEventStep['skips'][number][] = []
      for (const change of evaluation.changes) {
        const declaration = declarations.get(change.action.state)
        const permission = ruleActionPermission(change.action, module.id)
        if (declaration === undefined) continue
        if (declaration.scope.every((word) => word === 'pack')) {
          skips.push({ ruleId: change.ruleId, actionIndex: change.actionIndex, permission, reason: '包级范围只读：自动规则不写包级数据' })
          continue
        }
        if (!permissionCovered(effective, permission)) {
          skips.push({
            ruleId: change.ruleId,
            actionIndex: change.actionIndex,
            permission,
            reason: `未授权：本次调用与模块声明都不覆盖 ${permission}`,
          })
          continue
        }
        const current = resolveStateValue(declaration, values[change.action.state]).value
        const applied = applyRuleAction(change.action, declaration, current)
        if (!applied.ok) {
          skips.push({ ruleId: change.ruleId, actionIndex: change.actionIndex, permission, reason: applied.reason })
          continue
        }
        values[change.action.state] = applied.value
        actions.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          permission,
          before: current,
          after: applied.value,
        })
      }
      const emissions: EventEmission[] = []
      const emittedNames: string[] = []
      for (const emission of evaluation.emissions) {
        const permission = ruleActionPermission(emission.action, module.id)
        if (!permissionCovered(effective, permission)) {
          skips.push({
            ruleId: emission.ruleId,
            actionIndex: emission.actionIndex,
            permission,
            reason: `未授权：本次调用与模块声明都不覆盖 ${permission}`,
          })
          continue
        }
        const declaration = module.events?.emit.find((entry) => entry.name === emission.action.event)
        if (declaration === undefined) {
          skips.push({ ruleId: emission.ruleId, actionIndex: emission.actionIndex, permission, reason: '事件未在本模块声明' })
          continue
        }
        const resolved = resolveEmitPayload({
          declaration,
          spec: emission.action.payload,
          readState: (name) => readDeclaredState(module, values, name, request),
        })
        if (!resolved.ok) {
          skips.push({ ruleId: emission.ruleId, actionIndex: emission.actionIndex, permission, reason: resolved.reason })
          continue
        }
        emissions.push({ event: emission.action.event, payload: resolved.payload, ruleId: emission.ruleId, actionIndex: emission.actionIndex })
        emittedNames.push(emission.action.event)
      }
      state[module.id] = values
      const stepRecord: SimulatedEventStep = {
        event: step.envelope.event,
        moduleId: module.id,
        depth: step.depth,
        scope: formatScope(step.envelope.scope),
        hits: evaluation.hits.map((hit) => hit.ruleId),
        actions,
        skips,
        emissions: emittedNames,
      }
      steps.push(stepRecord)
      const summary = [
        `命中 ${stepRecord.hits.join('、') || '无'}`,
        `执行 ${actions.length}，跳过 ${skips.length}`,
        ...(emittedNames.length === 0 ? [] : [`发出 ${emittedNames.join('、')}`]),
      ].join('；')
      return {
        kind: 'executed',
        text: summary,
        emissions,
        acted: actions.length > 0,
      }
    },
  })

  const result: Omit<SimulatedEventChain, 'text'> = {
    chainId: chain.chainId,
    seeds: [...seedProblems, ...options.seed.map((item) => item.event)],
    steps,
    emitted: chain.emitted,
    handled: chain.handled,
    dropped: chain.dropped,
    ...(chain.truncated === undefined ? {} : { truncated: chain.truncated }),
    receipts: chain.receipts,
    values: Object.fromEntries(
      Object.entries(state).map(([moduleId, values]) => [moduleId, { ...values }]),
    ),
  }
  return { ...result, text: renderEventChainSimulation(result) }
}

/** 硬常量与各模块 eventLimits 的最小值：包只能降低，不能抬高。 */
function hardLimitsOf(modules: readonly ModuleManifest[]): EventLimits {
  const base: Record<keyof EventLimits, number> = { ...EVENT_HARD_LIMITS }
  for (const module of modules) {
    if (module.eventLimits === undefined) continue
    for (const key of Object.keys(base) as Array<keyof EventLimits>) {
      base[key] = Math.min(base[key], module.eventLimits[key])
    }
  }
  return base
}
/** 读一份已声明状态：作用域缺轴或不可用时返回 undefined（与壳同一判据）。 */
function readDeclaredState(
  module: ModuleManifest,
  values: Readonly<Record<string, unknown>>,
  name: string,
  request: ScopeDescriptor,
): { readonly value: unknown; readonly scope: ScopeDescriptor } | undefined {
  const declaration = (module.state ?? []).find((item) => item.name === name)
  if (declaration === undefined) return undefined
  const derived = deriveStateScope(declaration, request)
  if (derived.missing.length > 0) return undefined
  return { value: resolveStateValue(declaration, values[name]).value, scope: derived.scope }
}

/** 给人看的回放报告：链摘要、每步（含作用域）、截断原因与最终状态。 */
export function renderEventChainSimulation(result: Omit<SimulatedEventChain, 'text'>): string {
  const lines = [
    `事件链回放 ${result.chainId}：种子 ${result.seeds.length === 0 ? '（无）' : result.seeds.join('、')}；发出 ${result.emitted}，处理 ${result.handled}，丢弃 ${result.dropped}`,
  ]
  for (const step of result.steps) {
    lines.push(
      `- 处理 ${step.event} → ${step.moduleId}（深度 ${step.depth}，范围 ${step.scope}）：命中 ${step.hits.join('、') || '无'}`,
    )
    for (const action of step.actions) {
      lines.push(
        `    执行 ${action.ruleId}#${action.actionIndex}：${action.action.type}（${action.permission}）` +
          (action.before === undefined && action.after === undefined
            ? ''
            : ` ${JSON.stringify(action.before)} → ${JSON.stringify(action.after)}`),
      )
    }
    for (const skip of step.skips) {
      lines.push(`    跳过 ${skip.ruleId}#${skip.actionIndex}：${skip.reason}`)
    }
    for (const event of step.emissions) lines.push(`    发出 ${event}`)
  }
  if (result.truncated !== undefined) {
    lines.push(`- 截断（${result.truncated.reason}）：${result.truncated.message}`)
  }
  const values = Object.entries(result.values).flatMap(([moduleId, table]) =>
    Object.entries(table).map(([name, value]) => `${moduleId}.${name}=${JSON.stringify(value)}`),
  )
  lines.push(`最终状态：${values.length === 0 ? '（空）' : values.join('、')}`)
  return lines.join('\n')
}
