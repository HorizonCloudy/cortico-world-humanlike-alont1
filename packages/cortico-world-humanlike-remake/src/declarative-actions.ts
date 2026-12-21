/**
 * 声明式规则在壳侧的执行（#53）：把共享解释器的计划落到 #52 的状态存档上。
 *
 * 执行位置与授权：
 * - 规则属于模块，在本模块的工具被 humanlike_exec 调用时执行（工具成功返回之后）；
 *   授权粒度仍是 per tool：入口已经对这次调用做过一次授权，整条动作序列共用它。
 * - 每个动作只做「覆盖 + 级别」两道核对，不新造权限表：
 *   动作需要的权限名由共享包 ruleActionPermission 给出（state.write.<模块> /
 *   prompt.inject.<模块>），覆盖看工具声明的 binding.permissions，级别看 levelOfPermission。
 * - 动作需要的级别高于本次授权级别时整步跳过；不提升授权、不登记新的待确认请求。
 *
 * 写路径沿用 #52（DeclarativeStateStore）：
 * - 先判定再写，值文件之后写索引；坏档整份拒绝，不当空；
 * - 删除路径的墓碑逻辑不变（这里只写不删）；
 * - sources 标动作来源（rule:<id> / action:<type>），导出时能说清依据。
 *
 * 包级范围：自动规则不写包级数据。声明是纯 pack 时整步跳过并说明；面板才是
 * confirmPack 的入口。本文件没有 confirmPack 参数，也就不存在「包自己确认自己」。
 *
 * 资源上限：共享包给硬常量，模块只能降低；每步之前检查中止信号、写权与模块停用。
 *
 * 失败语义：
 * - 策略跳过（未授权 / 级别不足 / 包级 / 缺轴 / 不可见 / 超预算）记入回执，不抛错；
 * - 写失败或中止是「未完成」：调用方把整体收尾成结果未知，绝不重试副作用；
 * - 部分成功如实列出已执行与未执行，不谎报整条成功。
 */
import {
  EVENT_HARD_LIMITS,
  EXPRESSION_TOTAL_MAX,
  applyRuleAction,
  evaluateRules,
  manualRuleEvaluation,
  permissionCovered,
  resolveEmitPayload,
  ruleActionPermission,
  ruleTriggerTokens,
  type EventEmission,
  type EventLimits,
  type ModuleEvents,
  type RuleAction,
  type RuleChange,
  type RuleDeclaration,
  type RuleEvaluation,
  type RuleLimits,
  type RuleStop,
} from 'humanlike-playbook-schema'
import type { ScopeDescriptor, StateDeclaration } from 'humanlike-playbook-schema'
import { LEVEL_POLICY, levelOfPermission, type AuthLevel } from './authorization/levels.ts'
import type { CollectionActionPort } from './declarative-collections.ts'
import { DeclarativeStateStore, type StateWriteObserver } from './declarative-state.ts'
import type { DataPlanePort } from './data-plane.ts'
import type { RecordIntegrity } from './integrity.ts'
import type { ImplementationState } from './state.ts'

/** 一步动作的去向与原因。 */
export interface RuleStepReceipt {
  readonly ruleId: string
  readonly actionIndex: number
  readonly action: RuleAction
  readonly status: 'executed' | 'skipped' | 'failed'
  readonly reason?: string
  readonly before?: unknown
  readonly after?: unknown
  readonly note?: string
}

/** 一次规则执行的结论。 */
export interface RuleExecutionResult {
  /**
   * clean：全部计划步骤都已执行（或没有命中）；
   * skipped：计划跑完，但有步骤被策略跳过或解释器触及上限；
   * stopped：调用被中止，没有跑完；
   * failed：读档、写档或动作执行失败。
   */
  readonly kind: 'clean' | 'skipped' | 'stopped' | 'failed'
  readonly hits: readonly string[]
  readonly steps: readonly RuleStepReceipt[]
  readonly expressions: readonly string[]
  /**
   * 动作里发出、已解析并通过权限核对的事件（#57）。
   * 信封与投递不在这里：由壳的事件总线盖章、派发。
   */
  readonly emissions: readonly EventEmission[]
  /** 执行后的状态快照：已执行的动作生效，跳过的保持原值；结果模板与诊断用它。 */
  readonly values: Readonly<Record<string, unknown>>
  /** 解释器停下时的原因（步数/动作/传播/循环/非法动作）；正常跑完没有。 */
  readonly stopReason?: RuleStop['reason']
  /** 给人看的回执正文；没有命中时为空串。 */
  readonly text: string
}

/** 执行所需的环境：全部由 World 注入，规则与动作本身不碰宿主。 */
export interface RuleExecutionEnv {
  readonly packId: string
  readonly moduleId: string
  readonly declarations: readonly StateDeclaration[]
  readonly rules: readonly RuleDeclaration[]
  readonly limits?: RuleLimits
  /** 本模块的事件声明（#57）：emit 动作只能发这里声明过的事件。 */
  readonly events?: ModuleEvents
  /** 本模块降低后的事件上限（负载/字符串上限在解析负载时生效）。 */
  readonly eventLimits?: EventLimits
  /** 事件处理器执行时的负载（#57）：expression 可用 `{{event.<字段>}}` 读取。 */
  readonly event?: Readonly<Record<string, unknown>>
  readonly state: ImplementationState
  readonly request: ScopeDescriptor
  readonly dataPlane?: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly now: number
  readonly retentionDays?: number
  /** 本次工具调用声明的权限（binding.permissions）。 */
  readonly permissions: readonly string[]
  /** 本次工具调用已经获得的授权级别。 */
  readonly authorizedLevel: AuthLevel
  readonly facts: ReadonlySet<string>
  /** 本轮能评估的触发词集合：规则引用其它词时不执行并说明。 */
  readonly evaluable: ReadonlySet<string>
  /** 本次工具调用的参数：集合动作里的 `{ input }` / `{{input.x}}` 从这里取值。 */
  readonly args?: Readonly<Record<string, unknown>>
  /** 集合动作的执行端口（#60）；缺失时集合动作一律跳过并说明。 */
  readonly collections?: CollectionActionPort
  readonly signal?: AbortSignal
  /** 写权或模块停用的原因；返回字符串即拒绝写。 */
  readonly blocked: () => string | undefined
  /** 状态写入/删除后的通知（时间规则的 after-state 起算用）。 */
  readonly stateObserver?: StateWriteObserver
  /** 回执首行的人读名；缺省「规则（模块 <id>）」。声明式工具用它标明动作属于哪个工具。 */
  readonly heading?: string
  /**
   * 手动触发（#55 包界面按钮）：不做条件求值与传播，只执行第一条规则的动作序列一次。
   * 每个动作仍逐项核对权限、级别、写权与作用域。
   */
  readonly manual?: boolean
}

const levelRank = (level: AuthLevel): number => LEVEL_POLICY[level].rank

const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** 一步的权限核对：覆盖（工具声明的权限）+ 级别（本次授权）。 */
export function stepPermissionVerdict(
  permission: string,
  permissions: readonly string[],
  authorizedLevel: AuthLevel,
): { readonly ok: true; readonly level: AuthLevel } | { readonly ok: false; readonly reason: string } {
  if (!permissionCovered(permissions, permission)) {
    return {
      ok: false,
      reason: `未授权：工具没有声明 ${permission}（声明的是 ${permissions.length === 0 ? '无' : permissions.join('、')}）`,
    }
  }
  const level = levelOfPermission(permission)
  if (levelRank(level) > levelRank(authorizedLevel)) {
    return {
      ok: false,
      reason: `授权级别不足：${permission} 需要 ${level} 级，本次只有 ${authorizedLevel} 级`,
    }
  }
  return { ok: true, level }
}

const valueText = (value: unknown): string =>
  typeof value === 'string' ? JSON.stringify(value) : String(value)

function describeChange(change: Omit<RuleChange, 'order'>): string {
  const note = change.note === undefined ? '' : `（${change.note}）`
  return `${change.action.type} ${change.action.state}：${valueText(change.before)} → ${valueText(change.after)}${note}`
}

/**
 * 执行一个模块的规则。
 * 纯解释器给出计划，本函数只做授权、上限、中止与持久化；不调用模型、不发消息。
 */
export function executeRules(env: RuleExecutionEnv): RuleExecutionResult {
  const hits: string[] = []
  const steps: RuleStepReceipt[] = []
  const expressions: string[] = []
  const emissions: EventEmission[] = []
  const lines: string[] = []

  if (env.rules.length === 0) {
    return { kind: 'clean', hits, steps, expressions, emissions, values: {}, text: '' }
  }
  if (aborted(env.signal)) {
    return {
      kind: 'stopped',
      hits,
      steps,
      expressions,
      emissions,
      values: {},
      text: '- 停止：调用已中止，规则未执行',
    }
  }

  const declarations = new Map(env.declarations.map((item) => [item.name, item] as const))
  const store = new DeclarativeStateStore({
    packId: env.packId,
    moduleId: env.moduleId,
    declarations: env.declarations,
    state: env.state,
    request: env.request,
    ...(env.dataPlane === undefined ? {} : { dataPlane: env.dataPlane }),
    ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
    now: env.now,
    ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
    ...(env.stateObserver === undefined ? {} : { observer: env.stateObserver }),
    sources: ['declarative-rule'],
  })

  // 读快照：坏档整份拒绝（不静默当空）；不可见或缺轴的状态记录下来，相关步骤跳过。
  const values: Record<string, unknown> = {}
  const unavailable = new Map<string, string>()
  try {
    for (const declaration of env.declarations) {
      const derived = store.derive(declaration)
      if (derived.missing.length > 0) {
        unavailable.set(
          declaration.name,
          `作用域缺少声明的轴（${derived.missing.join('、')}），不写这条状态`,
        )
        continue
      }
      const current = store.read(declaration)
      if (!current.visible) {
        unavailable.set(
          declaration.name,
          current.reason ?? '这条状态在当前作用域不可见，不写',
        )
        continue
      }
      values[declaration.name] = current.value
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      kind: 'failed',
      hits,
      steps,
      expressions,
      emissions,
      values: {},
      text: `规则未执行：状态存档不可用（${reason}）。坏档整份拒绝，不当作空值。`,
    }
  }

  // 实际执行后的快照：模板只能看到真正落盘的值，不拿解释器的模拟值冒充。
  const appliedValues: Record<string, unknown> = { ...values }

  // 逐步可执行性交给解释器：不可执行的一步不进模拟快照。
  // 否则后续规则会按「本来要写但没写成」的值命中，做出真实的副作用。
  // 四类动作同一份判据：触发词本轮能不能评估 + 权限覆盖与级别 + 状态的作用域可见性。
  const ruleById = new Map(env.rules.map((rule) => [rule.id, rule] as const))
  const admissible = (ruleId: string, action: RuleAction): string | undefined => {
    const rule = ruleById.get(ruleId)
    if (rule !== undefined) {
      const missing = ruleTokens(rule).filter(
        (token) => token !== 'always' && !env.evaluable.has(token),
      )
      if (missing.length > 0) return `触发词本轮无法评估：${missing.join('、')}`
    }
    if (action.type !== 'expression' && action.type !== 'emit' && action.type !== 'collection') {
      const declaration = declarations.get(action.state)
      // 未声明的状态交给解释器按非法动作处理，这里不抢它的判定。
      if (declaration !== undefined) {
        const hidden = unavailable.get(declaration.name)
        if (hidden !== undefined) return hidden
        if (store.derive(declaration).packLevel) {
          return '包级范围只读：自动规则不写包级数据；需要时在面板显式确认'
        }
      }
    }
    const verdict = stepPermissionVerdict(
      ruleActionPermission(action, env.moduleId),
      env.permissions,
      env.authorizedLevel,
    )
    return verdict.ok ? undefined : verdict.reason
  }

  const manualRule = env.rules[0]
  const evaluation: RuleEvaluation =
    env.manual === true && manualRule !== undefined
      ? manualRuleEvaluation({
          rule: manualRule,
          declarations: env.declarations,
          values,
          admissible,
          ...(env.limits === undefined ? {} : { limits: env.limits }),
        })
      : evaluateRules({
          rules: env.rules,
          declarations: env.declarations,
          facts: env.facts,
          values,
          admissible,
          ...(env.limits === undefined ? {} : { limits: env.limits }),
          ...(env.event === undefined ? {} : { event: env.event }),
        })
  for (const hit of evaluation.hits) hits.push(hit.ruleId)

  let stoppedReason: string | undefined
  let limitReason: string | undefined
  let failedReason: string | undefined
  let expressionChars = 0

  // 四类动作按解释器给的全局序号统一执行：跨类型也保持声明顺序，一步失败即停。
  const ordered = [
    ...evaluation.changes.map((item) => ({ kind: 'change' as const, item })),
    ...evaluation.collectionOps.map((item) => ({ kind: 'collection' as const, item })),
    ...evaluation.emissions.map((item) => ({ kind: 'emission' as const, item })),
    ...evaluation.expressions.map((item) => ({ kind: 'expression' as const, item })),
  ].sort((left, right) => left.item.order - right.item.order)

  for (const entry of ordered) {
    // 每步之前查中止信号：中止后不再产生任何写。
    if (aborted(env.signal)) {
      stoppedReason = '调用已中止：后续动作不再执行'
      break
    }
    if (entry.kind === 'change') {
      const change = entry.item
      const declaration = declarations.get(change.action.state)
      const rule = env.rules.find((item) => item.id === change.ruleId)
      if (declaration === undefined || rule === undefined) {
        steps.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          status: 'failed',
          reason: `动作指向未声明的状态：${change.action.state}`,
        })
        failedReason = '动作指向未声明的状态'
        break
      }
      // 解释器已按同一份判据判过：触发词、作用域可见性、包级只读、权限与级别。
      if (change.skipReason !== undefined) {
        steps.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          status: 'skipped',
          reason: change.skipReason,
        })
        continue
      }
      const blocked = env.blocked()
      if (blocked !== undefined) {
        steps.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          status: 'failed',
          reason: blocked,
        })
        failedReason = blocked
        break
      }
      // 以存档里的当前值为准（前面的步骤可能被跳过）：不拿解释器的模拟值硬写。
      let current: unknown
      try {
        current = store.read(declaration).value
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        steps.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          status: 'failed',
          reason,
        })
        failedReason = reason
        break
      }
      const applied = applyRuleAction(change.action, declaration, current)
      if (!applied.ok) {
        steps.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          status: 'failed',
          reason: applied.reason,
        })
        failedReason = applied.reason
        break
      }
      try {
        store.write(declaration, applied.value, undefined, [
          `rule:${change.ruleId}`,
          `action:${change.action.type}`,
        ])
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        steps.push({
          ruleId: change.ruleId,
          actionIndex: change.actionIndex,
          action: change.action,
          status: 'failed',
          reason,
        })
        failedReason = reason
        break
      }
      appliedValues[declaration.name] = applied.value
      steps.push({
        ruleId: change.ruleId,
        actionIndex: change.actionIndex,
        action: change.action,
        status: 'executed',
        before: current,
        after: applied.value,
        ...(applied.note === undefined ? {} : { note: applied.note }),
      })
    } else if (entry.kind === 'collection') {
      const op = entry.item
      // 集合动作（#60）：权限覆盖 + 级别与状态动作同一判据；执行交给壳的集合端口
      // （存储、作用域、上限、分页、墓碑都在那里）。这里只汇总回执与失败语义。
      if (op.skipReason !== undefined) {
        steps.push({
          ruleId: op.ruleId,
          actionIndex: op.actionIndex,
          action: op.action,
          status: 'skipped',
          reason: op.skipReason,
        })
        lines.push(`- 未执行 ${op.ruleId}#${op.actionIndex}（集合）：${op.skipReason}`)
        continue
      }
      const blocked = env.blocked()
      if (blocked !== undefined) {
        steps.push({
          ruleId: op.ruleId,
          actionIndex: op.actionIndex,
          action: op.action,
          status: 'failed',
          reason: blocked,
        })
        failedReason = blocked
        break
      }
      if (env.collections === undefined) {
        steps.push({
          ruleId: op.ruleId,
          actionIndex: op.actionIndex,
          action: op.action,
          status: 'skipped',
          reason: '这个执行环境没有集合端口：集合动作不执行',
        })
        lines.push(`- 未执行 ${op.ruleId}#${op.actionIndex}（集合）：没有集合端口`)
        continue
      }
      const outcome = env.collections.run(op.action, {
        ...(env.args === undefined ? {} : { args: env.args }),
        states: appliedValues,
        stateDeclarations: declarations,
      })
      if (!outcome.ok) {
        steps.push({
          ruleId: op.ruleId,
          actionIndex: op.actionIndex,
          action: op.action,
          status: 'failed',
          reason: outcome.reason,
        })
        failedReason = outcome.reason
        lines.push(`- 失败 ${op.ruleId}#${op.actionIndex}（集合）：${outcome.reason}`)
        break
      }
      steps.push({
        ruleId: op.ruleId,
        actionIndex: op.actionIndex,
        action: op.action,
        status: 'executed',
      })
      lines.push(`- ${outcome.text}`)
    } else if (entry.kind === 'emission') {
      const emission = entry.item
      // 事件动作（#57）：权限覆盖 + 级别与状态动作同一判据；负载只从本模块已存状态解析。
      // 信封与投递由壳的总线负责，这里只产出「已核对、已解析」的待发事件。
      if (emission.skipReason !== undefined) {
        steps.push({
          ruleId: emission.ruleId,
          actionIndex: emission.actionIndex,
          action: emission.action,
          status: 'skipped',
          reason: emission.skipReason,
        })
        continue
      }
      const blocked = env.blocked()
      if (blocked !== undefined) {
        steps.push({
          ruleId: emission.ruleId,
          actionIndex: emission.actionIndex,
          action: emission.action,
          status: 'failed',
          reason: blocked,
        })
        failedReason = blocked
        break
      }
      const declaration = env.events?.emit.find((item) => item.name === emission.action.event)
      if (declaration === undefined) {
        steps.push({
          ruleId: emission.ruleId,
          actionIndex: emission.actionIndex,
          action: emission.action,
          status: 'skipped',
          reason: `事件未在本模块声明（或没有事件上下文）：${emission.action.event}`,
        })
        continue
      }
      let resolved: ReturnType<typeof resolveEmitPayload>
      try {
        resolved = resolveEmitPayload({
          declaration,
          spec: emission.action.payload,
          limits: env.eventLimits ?? EVENT_HARD_LIMITS,
          readState: (name) => {
            const stateDeclaration = declarations.get(name)
            if (stateDeclaration === undefined) return undefined
            const derived = store.derive(stateDeclaration)
            if (derived.missing.length > 0) return undefined
            const current = store.read(stateDeclaration)
            if (!current.visible) return undefined
            return { value: current.value, scope: derived.scope }
          },
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        steps.push({
          ruleId: emission.ruleId,
          actionIndex: emission.actionIndex,
          action: emission.action,
          status: 'failed',
          reason,
        })
        failedReason = reason
        break
      }
      if (!resolved.ok) {
        steps.push({
          ruleId: emission.ruleId,
          actionIndex: emission.actionIndex,
          action: emission.action,
          status: 'skipped',
          reason: resolved.reason,
        })
        continue
      }
      emissions.push({
        event: emission.action.event,
        payload: resolved.payload,
        ruleId: emission.ruleId,
        actionIndex: emission.actionIndex,
      })
      steps.push({
        ruleId: emission.ruleId,
        actionIndex: emission.actionIndex,
        action: emission.action,
        status: 'executed',
      })
    } else {
      const item = entry.item
      // 表达只产文本：不写状态、不发消息、不调模型；但仍要过权限、级别与触发词判定。
      if (item.skipReason !== undefined) {
        steps.push({
          ruleId: item.ruleId,
          actionIndex: item.actionIndex,
          action: { type: 'expression', text: item.text },
          status: 'skipped',
          reason: item.skipReason,
        })
        continue
      }
      if (expressionChars + item.text.length > EXPRESSION_TOTAL_MAX) {
        lines.push(`- 表达（${item.ruleId}）已省略：合计超过 ${EXPRESSION_TOTAL_MAX} 字符上限`)
        continue
      }
      expressionChars += item.text.length
      expressions.push(item.text)
    }
  }

  if (evaluation.stopped !== undefined) {
    const text = `${evaluation.stopped.message}（规则 ${evaluation.stopped.ruleId ?? '—'}）`
    // 解释器判为非法动作是确定错误；其余（步数/动作数/轮数/循环）是计划被截断。
    if (evaluation.stopped.reason === 'invalid_action') failedReason = text
    else limitReason = text
  }

  if (hits.length > 0) {
    lines.unshift(
      `${env.heading ?? `规则（模块 ${env.moduleId}）`}：命中 ${[...new Set(hits)].join('、')}`,
    )
  }
  for (const step of steps) {
    // 集合动作的回执在执行时就逐条写好了（成功、失败、跳过、没有端口），这里不重复。
    if (step.action.type === 'collection') continue
    if (step.status === 'executed') {
      if (step.action.type === 'emit') {
        lines.push(`- 已发出 ${step.action.event}（${step.ruleId}#${step.actionIndex}）`)
        continue
      }
      lines.push(`- 已执行 ${step.ruleId}#${step.actionIndex}：${describeChange({
        ruleId: step.ruleId,
        actionIndex: step.actionIndex,
        action: step.action as RuleChange['action'],
        before: step.before,
        after: step.after,
        ...(step.note === undefined ? {} : { note: step.note }),
      })}`)
    } else {
      lines.push(
        `- ${step.status === 'skipped' ? '未执行' : '失败'} ${step.ruleId}#${step.actionIndex}：${step.reason ?? '原因未知'}`,
      )
    }
  }
  for (const expression of expressions) lines.push(`- 表达：${expression}`)
  if (stoppedReason !== undefined) lines.push(`- 停止：${stoppedReason}`)
  if (limitReason !== undefined) lines.push(`- 已达上限：${limitReason}`)
  if (failedReason !== undefined) lines.push(`- 失败原因：${failedReason}`)

  const kind: RuleExecutionResult['kind'] =
    failedReason !== undefined
      ? 'failed'
      : // 中止是半途而废：结果未知。触及上限只是计划被截断：回执里如实说明，不当作失败。
        stoppedReason !== undefined
        ? 'stopped'
        : limitReason !== undefined || steps.some((step) => step.status === 'skipped')
          ? 'skipped'
          : 'clean'
  return {
    kind,
    hits,
    steps,
    expressions,
    emissions,
    values: appliedValues,
    ...(evaluation.stopped === undefined ? {} : { stopReason: evaluation.stopped.reason }),
    text: lines.join('\n'),
  }
}

/** 规则条件里的触发词（when + unless），诊断与可评估性判定共用。 */
function ruleTokens(rule: RuleDeclaration): string[] {
  const tokens = [
    ...(rule.when === undefined ? [] : ruleTriggerTokens(rule.when)),
    ...rule.unless.flatMap((operand) => ruleTriggerTokens(operand)),
  ]
  return [...new Set(tokens)]
}
