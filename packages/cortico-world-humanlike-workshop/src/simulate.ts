/**
 * 工坊的规则模拟（#53）：在一段模拟对话上运行共享解释器，显示命中规则与状态变化。
 *
 * 边界：
 * - 只调共享包的纯函数（planTurn、evaluateRules、applyRuleAction、ruleActionPermission），
 *   加一份内存里的状态表；绝不 import / eval 包内代码，也不碰文件与网络；
 * - 权限核对与壳同形：动作需要的权限必须被该模块工具声明的权限覆盖；包级声明一律跳过
 *   （自动规则不写包级数据，面板才可显式确认）；
 * - 状态作用域、墓碑、保留期与持久化只有壳能做：这里显示的是「同一份声明、同一份事实下
 *   壳会得到的计划」，不冒充真实存档。
 *
 * 与壳同结果：同一个回合输入下，解释器给出的命中与动作序列与壳一致；本模块再按同一套
 * 权限/包级判据回放动作，得到与壳执行器一致的最终值（壳另有写盘与坏档判定）。
 */
import {
  applyRuleAction,
  evaluateMachine,
  evaluateRules,
  machineStateName,
  permissionCovered,
  planTurn,
  resolveStateValue,
  ruleActionPermission,
  type ModuleManifest,
  type RuleAction,
  type RuleStateAction,
} from 'humanlike-playbook-schema'

/** 模拟对话的一轮：与壳的当轮事实同一形状。 */
export interface SimulatedTurnInput {
  readonly triggers?: readonly string[]
  /** 被停用的模块 id。 */
  readonly disabled?: readonly string[]
  /** 当前未授权的模块 id。 */
  readonly unauthorized?: readonly string[]
}

/** 模拟输入：模块表、对话、初始状态与每个模块工具声明的权限。 */
export interface SimulateOptions {
  readonly modules: readonly ModuleManifest[]
  readonly turns: readonly SimulatedTurnInput[]
  /** 模块 id → 状态名 → 初始值；缺省按声明默认值。 */
  readonly state?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** 模块 id → 该模块工具声明的权限并集；省略视为无权限。 */
  readonly permissions?: Readonly<Record<string, readonly string[]>>
}

/** 一条实际会执行的动作（权限与包级判据都通过）。 */
export interface SimulatedAction {
  readonly moduleId: string
  readonly ruleId: string
  readonly actionIndex: number
  readonly action: RuleStateAction
  readonly permission: string
  readonly before: unknown
  readonly after: unknown
  readonly note?: string
}

/** 一条被策略挡下的动作。 */
export interface SimulatedSkip {
  readonly moduleId: string
  readonly ruleId: string
  readonly actionIndex: number
  readonly permission: string
  readonly reason: string
}

/** 一段生成出来的表达。 */
export interface SimulatedExpression {
  readonly moduleId: string
  readonly ruleId: string
  readonly text: string
}

/** 解释器因资源上限停下的记录。 */
export interface SimulatedLimit {
  readonly moduleId: string
  readonly reason: string
  readonly message: string
}

/** 状态机的一步：与壳同一份共享解释器选出的迁移，再按权限回放。 */
export interface SimulatedMachineTransition {
  readonly moduleId: string
  readonly machineId: string
  readonly transitionId: string
  readonly from: string
  readonly to: string
  readonly status: 'executed' | 'skipped'
  readonly reason?: string
}

/** 一轮的模拟结果。 */
export interface SimulatedTurn {
  readonly index: number
  readonly facts: readonly string[]
  readonly mounted: readonly string[]
  readonly skippedModules: readonly { readonly id: string; readonly reason: string }[]
  readonly hits: readonly { readonly moduleId: string; readonly ruleId: string }[]
  readonly actions: readonly SimulatedAction[]
  readonly skips: readonly SimulatedSkip[]
  readonly expressions: readonly SimulatedExpression[]
  readonly limits: readonly SimulatedLimit[]
  /** 状态机的迁移回执（与规则同一轮、同一份权限判定）。 */
  readonly machineTransitions: readonly SimulatedMachineTransition[]
  /** 本轮结束后的状态（模块 id → 状态名 → 值）。 */
  readonly values: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

/** 一个模块在本轮的状态回放：只应用权限与包级判据允许的动作。 */
function replayModule(
  module: ModuleManifest,
  facts: ReadonlySet<string>,
  initial: Readonly<Record<string, unknown>>,
  declared: readonly string[],
  turn: SimulatedTurnInput,
): {
  readonly values: Record<string, unknown>
  readonly hits: { moduleId: string; ruleId: string }[]
  readonly actions: SimulatedAction[]
  readonly skips: SimulatedSkip[]
  readonly expressions: SimulatedExpression[]
  readonly machineTransitions: SimulatedMachineTransition[]
  readonly limit?: SimulatedLimit
} {
  const declarations = new Map((module.state ?? []).map((item) => [item.name, item] as const))
  const evaluation = evaluateRules({
    rules: module.rules ?? [],
    declarations: [...declarations.values()],
    facts,
    values: initial,
    ...(module.ruleLimits === undefined ? {} : { limits: module.ruleLimits }),
  })
  // 初始值：调用方给的优先，其余按声明默认值（与壳读路径同一规则）。
  const values: Record<string, unknown> = {}
  for (const [name, declaration] of declarations) {
    values[name] = resolveStateValue(declaration, initial[name]).value
  }
  const actions: SimulatedAction[] = []
  const skips: SimulatedSkip[] = []
  const expressions: SimulatedExpression[] = evaluation.expressions.map((item) => ({
    moduleId: module.id,
    ruleId: item.ruleId,
    text: item.text,
  }))

  const disabled = new Set(turn.disabled ?? [])
  if (disabled.has(module.id)) {
    return {
      values,
      hits: [],
      actions,
      skips,
      expressions: [],
      machineTransitions: [],
      limit: { moduleId: module.id, reason: 'disabled', message: `模块 ${module.id} 已停用：规则不执行` },
    }
  }

  for (const change of evaluation.changes) {
    const declaration = declarations.get(change.action.state)
    if (declaration === undefined) continue
    const permission = ruleActionPermission(change.action, module.id)
    if (declaration.scope.every((word) => word === 'pack')) {
      skips.push({
        moduleId: module.id,
        ruleId: change.ruleId,
        actionIndex: change.actionIndex,
        permission,
        reason: '包级范围只读：自动规则不写包级数据',
      })
      continue
    }
    if (!permissionCovered(declared, permission)) {
      skips.push({
        moduleId: module.id,
        ruleId: change.ruleId,
        actionIndex: change.actionIndex,
        permission,
        reason: `未授权：模块工具没有声明 ${permission}`,
      })
      continue
    }
    // 与壳一样按实际值重算，不用解释器的模拟值硬写。
    const current = resolveStateValue(declaration, values[change.action.state]).value
    const applied = applyRuleAction(change.action, declaration, current)
    if (!applied.ok) {
      skips.push({
        moduleId: module.id,
        ruleId: change.ruleId,
        actionIndex: change.actionIndex,
        permission,
        reason: applied.reason,
      })
      continue
    }
    values[change.action.state] = applied.value
    actions.push({
      moduleId: module.id,
      ruleId: change.ruleId,
      actionIndex: change.actionIndex,
      action: change.action,
      permission,
      before: current,
      after: applied.value,
      ...(applied.note === undefined ? {} : { note: applied.note }),
    })
  }

  // 状态机（#58）：与壳同一份纯解释器选迁移；这里再按同一套权限/包级判据回放动作。
  const machineTransitions: SimulatedMachineTransition[] = []
  let machineLimit: SimulatedLimit | undefined
  const machine = module.machine
  if (machine !== undefined) {
    const machineState = machineStateName(machine.id)
    const machineDeclaration = declarations.get(machineState)
    if (machineDeclaration !== undefined) {
      const planned = evaluateMachine({
        machine,
        declarations: [...declarations.values()],
        facts,
        values,
        ...(module.machineLimits === undefined ? {} : { limits: module.machineLimits }),
      })
      for (const step of planned.steps) {
        const writePermission = ruleActionPermission(
          { type: 'set', state: machineState, value: step.to },
          module.id,
        )
        if (machineDeclaration.scope.every((word) => word === 'pack')) {
          machineTransitions.push({
            moduleId: module.id,
            machineId: machine.id,
            transitionId: step.transitionId,
            from: step.from,
            to: step.to,
            status: 'skipped',
            reason: '包级范围只读：自动迁移不写包级数据',
          })
          break
        }
        if (!permissionCovered(declared, writePermission)) {
          machineTransitions.push({
            moduleId: module.id,
            machineId: machine.id,
            transitionId: step.transitionId,
            from: step.from,
            to: step.to,
            status: 'skipped',
            reason: `未授权：模块工具没有声明 ${writePermission}`,
          })
          break
        }
        let blocked: string | undefined
        for (const action of step.actions) {
          const permission = ruleActionPermission(action, module.id)
          if (!permissionCovered(declared, permission)) {
            blocked = `未授权：模块工具没有声明 ${permission}`
            break
          }
          if (action.type === 'expression') {
            expressions.push({ moduleId: module.id, ruleId: step.transitionId, text: action.text })
            continue
          }
          if (action.type === 'emit') continue
          if (action.type === 'collection') {
            // 工坊只有内存状态表：集合动作需要壳的集合存储，模拟里不执行也不谎报成功。
            blocked = '集合动作需要壳的集合存储：工坊模拟不执行'
            break
          }
          const target = declarations.get(action.state)
          if (target === undefined) {
            blocked = `动作指向未声明的状态：${action.state}`
            break
          }
          if (target.scope.every((word) => word === 'pack')) {
            blocked = '包级范围只读：自动迁移不写包级数据'
            break
          }
          const current = resolveStateValue(target, values[action.state]).value
          const applied = applyRuleAction(action, target, current)
          if (!applied.ok) {
            blocked = applied.reason
            break
          }
          values[action.state] = applied.value
        }
        if (blocked !== undefined) {
          machineTransitions.push({
            moduleId: module.id,
            machineId: machine.id,
            transitionId: step.transitionId,
            from: step.from,
            to: step.to,
            status: 'skipped',
            reason: blocked,
          })
          break
        }
        values[machineState] = step.to
        machineTransitions.push({
          moduleId: module.id,
          machineId: machine.id,
          transitionId: step.transitionId,
          from: step.from,
          to: step.to,
          status: 'executed',
        })
      }
      if (planned.stopped !== undefined) {
        machineLimit = {
          moduleId: module.id,
          reason: planned.stopped.reason,
          message: planned.stopped.message,
        }
      }
    }
  }

  return {
    values,
    hits: evaluation.hits.map((hit) => ({ moduleId: module.id, ruleId: hit.ruleId })),
    actions,
    skips,
    expressions,
    machineTransitions,
    ...((machineLimit ?? evaluation.stopped) === undefined
      ? {}
      : {
          limit:
            machineLimit ??
            ({
              moduleId: module.id,
              reason: evaluation.stopped!.reason,
              message: evaluation.stopped!.message,
            } as SimulatedLimit),
        }),
  }
}

/**
 * 模拟一段对话：每轮先按共享 planTurn 得到挂载集合，再对每个挂载模块运行解释器并回放动作。
 * 返回每轮的命中、动作、跳过、表达、上限记录与最终状态；结果确定。
 */
export function simulateConversation(options: SimulateOptions): SimulatedTurn[] {
  let state: Record<string, Record<string, unknown>> = Object.fromEntries(
    Object.entries(options.state ?? {}).map(([moduleId, values]) => [moduleId, { ...values }]),
  )
  const turns: SimulatedTurn[] = []
  options.turns.forEach((turn, index) => {
    const triggers = [...new Set(turn.triggers ?? [])]
    const facts = new Set(triggers)
    const plan = planTurn(options.modules, {
      triggers: facts,
      disabledModules: new Set(turn.disabled ?? []),
      unauthorizedModules: new Set(turn.unauthorized ?? []),
    })
    const byId = new Map(options.modules.map((module) => [module.id, module] as const))
    const hits: { moduleId: string; ruleId: string }[] = []
    const actions: SimulatedAction[] = []
    const skips: SimulatedSkip[] = []
    const expressions: SimulatedExpression[] = []
    const limits: SimulatedLimit[] = []
    const machineTransitions: SimulatedMachineTransition[] = []
    const mounted: string[] = []

    for (const mountedModule of plan.mounted) {
      const module = byId.get(mountedModule.id)
      if (module === undefined) continue
      mounted.push(module.id)
      if ((module.rules ?? []).length === 0 && module.machine === undefined) continue
      const result = replayModule(
        module,
        facts,
        state[module.id] ?? {},
        options.permissions?.[module.id] ?? [],
        turn,
      )
      state = { ...state, [module.id]: result.values }
      hits.push(...result.hits)
      actions.push(...result.actions)
      skips.push(...result.skips)
      expressions.push(...result.expressions)
      machineTransitions.push(...result.machineTransitions)
      if (result.limit !== undefined) limits.push(result.limit)
    }

    turns.push({
      index,
      facts: triggers,
      mounted,
      skippedModules: plan.skipped.map((item) => ({ id: item.id, reason: item.reason })),
      hits,
      actions,
      skips,
      expressions,
      limits,
      machineTransitions,
      values: Object.fromEntries(
        Object.entries(state).map(([moduleId, values]) => [moduleId, { ...values }]),
      ),
    })
  })
  return turns
}

/** 一轮的状态变化文本：`energy 50 → 55`。 */
function changeText(action: SimulatedAction): string {
  const note = action.note === undefined ? '' : `（${action.note}）`
  return `${action.action.state} ${String(action.before)} → ${String(action.after)}${note}`
}

/** 给人看的模拟报告：每轮的命中、动作、跳过、表达与上限，最后是终态。 */
export function renderSimulation(turns: readonly SimulatedTurn[]): string {
  const lines: string[] = [`模拟对话（${turns.length} 轮）：`]
  for (const turn of turns) {
    lines.push(
      `第 ${turn.index + 1} 轮：触发 ${turn.facts.length === 0 ? '（无）' : turn.facts.join('、')}；挂载 ${
        turn.mounted.length === 0 ? '（无）' : turn.mounted.join('、')
      }`,
    )
    for (const hit of turn.hits) lines.push(`- 命中 ${hit.moduleId}/${hit.ruleId}`)
    for (const action of turn.actions) {
      lines.push(`- 执行 ${action.moduleId}/${action.ruleId}#${action.actionIndex}：${action.action.type} ${changeText(action)}`)
    }
    for (const skip of turn.skips) {
      lines.push(`- 未执行 ${skip.moduleId}/${skip.ruleId}#${skip.actionIndex}：${skip.reason}`)
    }
    for (const item of turn.machineTransitions) {
      lines.push(
        `- 机器 ${item.moduleId}/${item.machineId} ${item.transitionId}：${item.from} → ${item.to}${
          item.status === 'executed' ? '' : `（未执行：${item.reason ?? '原因未知'}）`
        }`,
      )
    }
    for (const expression of turn.expressions) {
      lines.push(`- 表达 ${expression.moduleId}/${expression.ruleId}：${expression.text}`)
    }
    for (const limit of turn.limits) {
      lines.push(`- 上限 ${limit.moduleId}（${limit.reason}）：${limit.message}`)
    }
    if (
      turn.hits.length === 0 &&
      turn.skips.length === 0 &&
      turn.machineTransitions.length === 0 &&
      turn.limits.length === 0
    ) {
      lines.push('- （没有命中规则）')
    }
  }
  const last = turns[turns.length - 1]
  if (last !== undefined) {
    const entries = Object.entries(last.values).flatMap(([moduleId, values]) =>
      Object.entries(values).map(([name, value]) => `${moduleId}.${name}=${JSON.stringify(value)}`),
    )
    lines.push(`最终状态：${entries.length === 0 ? '（空）' : entries.join('、')}`)
  }
  return lines.join('\n')
}
