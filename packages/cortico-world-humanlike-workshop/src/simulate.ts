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
  evaluateTimeRules,
  machineStateName,
  permissionCovered,
  planTurn,
  resolveStateValue,
  ruleActionPermission,
  weekdayOfDayKey,
  type ModuleManifest,
  type RuleAction,
  type RuleStateAction,
  type TimeIntent,
  type TimeLocalParts,
  type TimeOccurrences,
  type TimeStateObservation,
} from 'humanlike-playbook-schema'
/** 模拟对话的一轮：与壳的当轮事实同一形状；at 是这一轮的时间（注入时钟）。 */
export interface SimulatedTurnInput {
  readonly triggers?: readonly string[]
  /** 被停用的模块 id。 */
  readonly disabled?: readonly string[]
  /** 当前未授权的模块 id。 */
  readonly unauthorized?: readonly string[]
  /** 这一轮的时刻（ISO 8601）；给了才回放时间规则。 */
  readonly at?: string
}

/** 模拟输入：模块表、对话、初始状态与每个模块工具声明的权限。 */
export interface SimulateOptions {
  readonly modules: readonly ModuleManifest[]
  readonly turns: readonly SimulatedTurnInput[]
  /** 模块 id → 状态名 → 初始值；缺省按声明默认值。 */
  readonly state?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** 模块 id → 该模块工具声明的权限并集；省略视为无权限。 */
  readonly permissions?: Readonly<Record<string, readonly string[]>>
  /** 回放时间规则用的时区（IANA）；缺省 UTC。 */
  readonly timezone?: string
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

/** 时间规则（#59）到期的一条意图：工坊只展示，不发送。 */
export interface SimulatedTimeIntent extends TimeIntent {
  readonly moduleId: string
}

/** 时间规则被挡下的一条：原因码与说明。 */
export interface SimulatedTimeBlock {
  readonly moduleId: string
  readonly ruleId: string
  readonly code: string
  readonly reason: string
}

/**
 * 一轮的时间回放：注入时钟的那一刻，各模块的到期规则、意图与 occurrence。
 * 与壳调用同一个共享解释器（evaluateTimeRules），同一输入同一结果。
 */
export interface SimulatedTimeTick {
  readonly at: string
  readonly timezone: string
  readonly intents: readonly SimulatedTimeIntent[]
  readonly blocked: readonly SimulatedTimeBlock[]
  /** 模块 id → occurrence：展示去重键与起算时刻。 */
  readonly occurrences: Readonly<Record<string, TimeOccurrences>>
}

/**
 * 本地部件：与壳同形（时区由调用方给），工坊不依赖壳的实现。
 * 时区不合法或部件缺失时 undefined，解释器据此 fail-closed。
 */
export function localPartsOf(ms: number, timeZone: string): TimeLocalParts | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const pick = (type: string): number | undefined => {
      const part = parts.find((item) => item.type === type);
      if (part === undefined) return undefined;
      const value = Number(part.value);
      return Number.isInteger(value) ? value : undefined;
    };
    const year = pick('year');
    const month = pick('month');
    const day = pick('day');
    const hour = pick('hour');
    const minute = pick('minute');
    if (
      year === undefined ||
      month === undefined ||
      day === undefined ||
      hour === undefined ||
      minute === undefined
    ) {
      return undefined;
    }
    const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const weekday = weekdayOfDayKey(dayKey);
    if (weekday === undefined) return undefined;
    // 个别引擎在 h23 下仍给出 24 点表示午夜。
    return { dayKey, minutes: (hour === 24 ? 0 : hour) * 60 + minute, weekday };
  } catch {
    return undefined;
  }
}

/** 一个模块在这一 tick 的时间回放：意图、被挡原因与更新后的 occurrence。 */
function replayTimeRules(input: {
  readonly module: ModuleManifest;
  readonly atMs: number;
  readonly timezone: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly occurrences: TimeOccurrences;
  readonly lastSeenAt?: number;
}):
  | {
      readonly intents: SimulatedTimeIntent[];
      readonly blocked: SimulatedTimeBlock[];
      readonly occurrences: TimeOccurrences;
      readonly rolledBack: boolean;
    }
  | undefined {
  const rules = input.module.timeRules ?? [];
  if (rules.length === 0) return undefined;
  const observations: TimeStateObservation[] = [];
  for (const rule of rules) {
    if (rule.schedule.kind !== 'after-state') continue;
    observations.push({
      ruleId: rule.id,
      scopeKey: '',
      // 工坊只有一个内存值，没有 #52 的多作用域：按声明名的当前值判。
      inTarget: input.values[rule.schedule.state] === rule.schedule.value,
      scope: 'workshop',
    });
  }
  const result = evaluateTimeRules({
    rules,
    facts: { nowMs: input.atMs, local: localPartsOf(input.atMs, input.timezone) },
    occurrences: input.occurrences,
    ...(input.module.timeLimits === undefined ? {} : { limits: input.module.timeLimits }),
    observations,
    ...(input.lastSeenAt === undefined ? {} : { lastSeenAt: input.lastSeenAt }),
  });
  return {
    intents: result.intents.map((intent) => ({ ...intent, moduleId: input.module.id })),
    blocked: result.blocked.map((block) => ({
      moduleId: input.module.id,
      ruleId: block.ruleId,
      code: block.code,
      reason: block.reason,
    })),
    occurrences: result.occurrences,
    rolledBack: result.rolledBack,
  };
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
  /** 时间规则回放（这一轮给了 at 时才有）。 */
  readonly time?: SimulatedTimeTick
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
  const timezone = options.timezone ?? 'UTC'
  let state: Record<string, Record<string, unknown>> = Object.fromEntries(
    Object.entries(options.state ?? {}).map(([moduleId, values]) => [moduleId, { ...values }]),
  )
  // 时间规则的 occurrence 跨轮保留：这一轮触发后，下一轮看到的是同一份去重键与起算时刻。
  let timeOccurrences: Record<string, TimeOccurrences> = {}
  // 每个模块上次看到的时刻：时钟回拨要判得出来，与壳的 tick 同一规则。
  const timeLastSeenAt: Record<string, number> = {}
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
    const timeIntents: SimulatedTimeIntent[] = []
    const timeBlocked: SimulatedTimeBlock[] = []
    const atMs = turn.at === undefined ? undefined : Date.parse(turn.at)
    const tickAt = atMs !== undefined && Number.isFinite(atMs) ? atMs : undefined

    // 时间回放先于本轮的规则，而且用**无上下文计划**：壳的时间 tick 独立于当轮触发词
    // （always / speaker_unknown）。跟着当轮计划走会两头都错：at-only 轮漏掉壳会触发的模块，
    // 带 direct_request 的轮又会触发壳根本不挂载的模块。
    if (tickAt !== undefined) {
      const timePlan = planTurn(options.modules, {
        triggers: new Set(['speaker_unknown']),
        disabledModules: new Set(turn.disabled ?? []),
        unauthorizedModules: new Set(turn.unauthorized ?? []),
      })
      for (const entry of timePlan.mounted) {
        const module = byId.get(entry.id)
        if (module === undefined) continue
        // 与壳的读路径同一规则：显式值优先，其余按声明默认值解析。
        const valuesAtTick: Record<string, unknown> = {}
        for (const declaration of module.state ?? []) {
          valuesAtTick[declaration.name] = resolveStateValue(
            declaration,
            state[module.id]?.[declaration.name],
          ).value
        }
        const replay = replayTimeRules({
          module,
          atMs: tickAt,
          timezone,
          values: valuesAtTick,
          occurrences: timeOccurrences[module.id] ?? {},
          ...(timeLastSeenAt[module.id] === undefined
            ? {}
            : { lastSeenAt: timeLastSeenAt[module.id] }),
        })
        if (replay !== undefined) {
          timeOccurrences = { ...timeOccurrences, [module.id]: replay.occurrences }
          // 回拨这一 tick 不推进锚点：等时钟追平，与壳一致。
          if (!replay.rolledBack) timeLastSeenAt[module.id] = tickAt
          timeIntents.push(...replay.intents)
          timeBlocked.push(...replay.blocked)
        }
      }
    }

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
      ...(tickAt === undefined
        ? {}
        : {
            time: {
              at: new Date(tickAt).toISOString(),
              timezone,
              intents: timeIntents,
              blocked: timeBlocked,
              occurrences: timeOccurrences,
            },
          }),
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
    if (turn.time !== undefined) {
      lines.push(`- 时间 ${turn.time.at}（${turn.time.timezone}）`)
      for (const intent of turn.time.intents) {
        lines.push(
          `  - 意图 ${intent.moduleId}/${intent.ruleId}（${intent.eventKey}）：${intent.content}；${intent.reason}`,
        )
      }
      for (const block of turn.time.blocked) {
        lines.push(`  - 被挡 ${block.moduleId}/${block.ruleId}（${block.code}）：${block.reason}`)
      }
      for (const [moduleId, occurrences] of Object.entries(turn.time.occurrences)) {
        for (const [key, record] of Object.entries(occurrences)) {
          lines.push(
            `  - occurrence ${moduleId}/${key}：lastKey=${record.lastKey ?? '（无）'} ` +
              `armedAt=${record.armedAt === undefined ? '（无）' : new Date(record.armedAt).toISOString()} ` +
              `lastFiredAt=${record.lastFiredAt === undefined ? '（无）' : new Date(record.lastFiredAt).toISOString()}`,
          )
        }
      }
    }
    if (
      turn.hits.length === 0 &&
      turn.skips.length === 0 &&
      turn.machineTransitions.length === 0 &&
      turn.limits.length === 0 &&
      (turn.time === undefined || (turn.time.intents.length === 0 && turn.time.blocked.length === 0))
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
