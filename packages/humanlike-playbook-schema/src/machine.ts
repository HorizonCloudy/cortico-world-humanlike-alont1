/**
 * 模块状态机（#58）：声明、图校验与纯解释器。
 *
 * 机器描述「这个模块的当前阶段是什么、什么条件下走到下一阶段」：
 * - id：模块内唯一；机器状态名是保留前缀 `machine.` + id，总长不超过 24
 *   （STATE_NAME_PATTERN 的上限），因此 id 最长 16；
 * - initial / states：初始状态与非空、去重的状态集合；
 * - transitions：from / to 必须是 states 里的状态，when 复用 #53 的条件树
 *   （触发词、布尔树、`{ state, op, value }` 状态比较），actions 复用 #53 的动作序列；
 * - scope：与 #52 状态声明同一个五词模型，缺省全部五词（最窄，按人/会话/位置各存一份）。
 *
 * 机器当前状态就是一条普通的 #52 StateDeclaration（enum，panel:false）：
 * - 与作者状态在同一个模块命名空间、同一份存储、同一套 list/export/delete/级联/审计/保留期；
 * - 它计入 STATE_MAX_PER_MODULE（64）这个上限，不另立影子存储；
 * - `machine.` 是保留前缀：作者不能声明同名状态，作者的规则/工具动作也不能读写它
 *   （校验器在 validate.ts 里统一拒绝），只有机器解释器写它。
 *
 * 解释器是纯函数：给定同一份机器、声明、当轮事实与状态快照，得到同一份迁移计划。
 * 它不读环境、不写盘、不依赖宿主；壳负责授权与持久化，工坊只做内存模拟。
 *
 * 驱动入口（壳侧）：模块的工具被调用（实现绑定或声明式工具）与模块事件处理器。
 * 面板、包界面手动按钮都不推进机器：它们不是工具调用，也不是模块自身事件。
 * 只存当前状态，不存迁移历史：迁移回执只进当次工具结果，不单独落盘。
 * 机器状态跟随包的保留期设置（#52 的 retentionDays），没有单独的保留期字段：
 * 过期后机器停在初始状态只读并说明，清理（sweep）之后才重新开始。
 *
 * 资源上限复用 #53：maxRounds / maxSteps / maxActions 的硬常量相同，machineLimits
 * 只能降低；循环判据也相同（(迁移 id, canonical(values)) 重复即循环）。
 */
import { ERROR_CODES } from './constants.ts'
import type { CollectionDeclaration } from './collections.ts'
import { isRecord } from './guards.ts'
import {
  RULE_HARD_LIMITS,
  RULE_ID_PATTERN,
  RULE_MAX_ACTIONS,
  applyRuleAction,
  canonicalRuleValues,
  evaluateRuleCondition,
  readRuleActions,
  readRuleCondition,
  readRuleLimits,
  type RuleAction,
  type RuleEmitContext,
  type RuleLimits,
  type RuleOperand,
  type RuleProblem,
  type RuleStop,
} from './rules.ts'
import {
  DEFAULT_STATE_SCOPE,
  STATE_DESCRIPTION_MAX,
  STATE_LABEL_MAX,
  resolveStateValue,
  readStateScopeWords,
  type StateDeclaration,
  type StateScopeWord,
} from './state.ts'

/* ── 常量与上限 ─────────────────────────────────────────────────── */

/** 机器状态的保留前缀：作者状态不得占用它。 */
export const MACHINE_STATE_PREFIX = 'machine.'

/**
 * 机器 id：小写字母、数字、下划线或连字符，1–16 位。
 * 上限 16 是因为状态名是 `machine.`（8 字符）+ id，而 STATE_NAME_PATTERN 最长 24。
 */
export const MACHINE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,15}$/

/** 机器状态名（states 里的成员）：与状态名同类字符集，最长 32。 */
export const MACHINE_STATE_VALUE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/

/** 一个机器最多多少个状态。 */
export const MACHINE_MAX_STATES = 16

/** 一个机器最多多少条迁移。 */
export const MACHINE_MAX_TRANSITIONS = 32

/* ── 声明 ───────────────────────────────────────────────────────── */

/** 一条迁移（校验器归一化后的形状）。 */
export interface MachineTransition {
  readonly id: string
  readonly from: string
  readonly to: string
  /** 条件：缺省恒真；与 from 同时成立才可选。 */
  readonly when?: RuleOperand
  /** 动作序列：可以为空（只改状态）；非空时与 #53 同一套动作与校验。 */
  readonly actions: readonly RuleAction[]
}

/** 一个模块的状态机声明（校验器归一化后的形状）。 */
export interface MachineDeclaration {
  readonly id: string
  readonly initial: string
  readonly states: readonly string[]
  readonly transitions: readonly MachineTransition[]
  readonly scope: readonly StateScopeWord[]
  readonly label?: string
  readonly description?: string
}

/** 机器状态名：保留前缀 + id。 */
export function machineStateName(id: string): string {
  return `${MACHINE_STATE_PREFIX}${id}`
}

/**
 * 机器当前状态的 #52 声明：enum、默认初始状态、面板不可写。
 * 它和作者状态同一命名空间；调用方把它并进 module.state，导出只遍历 declarations。
 */
export function machineStateDeclaration(machine: MachineDeclaration): StateDeclaration {
  return {
    name: machineStateName(machine.id),
    type: 'enum',
    default: machine.initial,
    values: [...machine.states],
    scope: [...machine.scope],
    panel: false,
    label: machine.label ?? `状态机 ${machine.id}`,
    description:
      machine.description ??
      `状态机 ${machine.id} 的当前状态：由机器解释器按迁移维护，面板只读。`,
  }
}

/* ── 静态校验 ───────────────────────────────────────────────────── */

export type MachineProblem = RuleProblem

const machineKeys = ['id', 'initial', 'states', 'transitions', 'scope', 'label', 'description'] as const
const transitionKeys = ['id', 'from', 'to', 'when', 'actions'] as const

/**
 * 校验一个机器声明并归一化。
 * declarations 是作者已声明的状态：迁移条件可以读机器状态（会自动补进判定表），
 * 动作只能写作者状态（机器状态由解释器写，validate.ts 另有保留名判定）。
 */
export function readMachineDeclaration(
  raw: unknown,
  declarations: ReadonlyMap<string, StateDeclaration>,
  field: string,
  emit?: RuleEmitContext,
  collections?: ReadonlyMap<string, CollectionDeclaration>,
): { machine?: MachineDeclaration; problems: MachineProblem[] } {
  const problems: MachineProblem[] = []
  if (!isRecord(raw)) {
    return {
      problems: [{ code: ERROR_CODES.MACHINE_SHAPE, message: 'machine 必须是对象', field }],
    }
  }
  for (const key of Object.keys(raw).sort()) {
    if (!(machineKeys as readonly string[]).includes(key)) {
      problems.push({
        code: ERROR_CODES.MACHINE_SHAPE,
        message: `状态机不支持字段 ${key}（可用：${machineKeys.join('、')}）`,
        field,
      })
    }
  }

  const id = raw['id']
  let machineId: string | undefined
  if (typeof id !== 'string' || !MACHINE_ID_PATTERN.test(id)) {
    problems.push({
      code: ERROR_CODES.MACHINE_ID,
      message: `id 必须是 1–16 位小写字母、数字、下划线或连字符（状态名 ${MACHINE_STATE_PREFIX}<id> 最长 24）`,
      field,
    })
  } else if (declarations.has(machineStateName(id))) {
    problems.push({
      code: ERROR_CODES.MACHINE_ID,
      message: `机器状态名 ${machineStateName(id)} 已被作者状态占用：${MACHINE_STATE_PREFIX} 是保留前缀`,
      field,
    })
  } else {
    machineId = id
  }

  const rawStates = raw['states']
  const states: string[] = []
  if (!Array.isArray(rawStates) || rawStates.length === 0) {
    problems.push({
      code: ERROR_CODES.MACHINE_STATE,
      message: 'states 必须是非空数组',
      field,
    })
  } else {
    if (rawStates.length > MACHINE_MAX_STATES) {
      problems.push({
        code: ERROR_CODES.MACHINE_STATE,
        message: `一个状态机最多 ${MACHINE_MAX_STATES} 个状态，现在有 ${rawStates.length} 个`,
        field,
      })
    }
    const seen = new Set<string>()
    for (const item of rawStates) {
      if (typeof item !== 'string' || !MACHINE_STATE_VALUE_PATTERN.test(item)) {
        problems.push({
          code: ERROR_CODES.MACHINE_STATE,
          message: `状态名必须是 1–32 位小写字母、数字、点、下划线或连字符，且以字母或数字开头：${JSON.stringify(item)}`,
          field,
        })
        continue
      }
      if (seen.has(item)) {
        problems.push({ code: ERROR_CODES.MACHINE_STATE, message: `状态重复：${item}`, field })
        continue
      }
      seen.add(item)
      states.push(item)
    }
  }
  const stateSet = new Set(states)

  const initial = raw['initial']
  if (typeof initial !== 'string' || !stateSet.has(initial)) {
    problems.push({
      code: ERROR_CODES.MACHINE_STATE,
      message: `initial 必须是 states 里的一个状态：${states.length === 0 ? '（states 无效）' : states.join('、')}`,
      field,
    })
  }

  const scope = readStateScopeWords(raw['scope'])
  if (scope.problem !== undefined) {
    problems.push({ code: ERROR_CODES.MACHINE_SHAPE, message: scope.problem, field })
  }

  const label = raw['label']
  if (label !== undefined) {
    if (typeof label !== 'string' || label.trim() === '') {
      problems.push({ code: ERROR_CODES.MACHINE_SHAPE, message: 'label 必须是非空字符串', field })
    } else if (label.trim().length > STATE_LABEL_MAX) {
      problems.push({
        code: ERROR_CODES.MACHINE_SHAPE,
        message: `label 不能超过 ${STATE_LABEL_MAX} 字符`,
        field,
      })
    }
  }
  const description = raw['description']
  if (description !== undefined) {
    if (typeof description !== 'string' || description.trim() === '') {
      problems.push({ code: ERROR_CODES.MACHINE_SHAPE, message: 'description 必须是非空字符串', field })
    } else if (description.trim().length > STATE_DESCRIPTION_MAX) {
      problems.push({
        code: ERROR_CODES.MACHINE_SHAPE,
        message: `description 不能超过 ${STATE_DESCRIPTION_MAX} 字符`,
        field,
      })
    }
  }

  // 迁移条件与动作的判定表：作者状态 + 这台机器的状态（条件可读它）。
  const withMachine = new Map(declarations)
  if (machineId !== undefined && states.length > 0 && typeof initial === 'string' && stateSet.has(initial)) {
    withMachine.set(machineStateName(machineId), {
      name: machineStateName(machineId),
      type: 'enum',
      default: initial,
      values: states,
      scope: scope.words ?? DEFAULT_STATE_SCOPE,
      panel: false,
    })
  }

  const transitions: MachineTransition[] = []
  const rawTransitions = raw['transitions']
  if (rawTransitions === undefined) {
    problems.push({ code: ERROR_CODES.MACHINE_TRANSITION, message: '必须声明 transitions（可为空数组）', field })
  } else if (!Array.isArray(rawTransitions)) {
    problems.push({ code: ERROR_CODES.MACHINE_TRANSITION, message: 'transitions 必须是数组', field })
  } else {
    if (rawTransitions.length > MACHINE_MAX_TRANSITIONS) {
      problems.push({
        code: ERROR_CODES.MACHINE_TRANSITION,
        message: `一个状态机最多 ${MACHINE_MAX_TRANSITIONS} 条迁移，现在有 ${rawTransitions.length} 条`,
        field,
      })
    }
    const ids = new Set<string>()
    rawTransitions.forEach((item, index) => {
      const tField = `${field}.transitions[${index}]`
      const before = problems.length
      if (!isRecord(item)) {
        problems.push({
          code: ERROR_CODES.MACHINE_TRANSITION,
          message: '迁移必须是对象',
          field: tField,
        })
        return
      }
      for (const key of Object.keys(item).sort()) {
        if (!(transitionKeys as readonly string[]).includes(key)) {
          problems.push({
            code: ERROR_CODES.MACHINE_TRANSITION,
            message: `迁移不支持字段 ${key}（可用：${transitionKeys.join('、')}）`,
            field: tField,
          })
        }
      }
      const transitionId = item['id']
      if (typeof transitionId !== 'string' || !RULE_ID_PATTERN.test(transitionId)) {
        problems.push({
          code: ERROR_CODES.MACHINE_TRANSITION,
          message: 'id 必须是 1–32 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
          field: tField,
        })
      } else if (ids.has(transitionId)) {
        problems.push({
          code: ERROR_CODES.MACHINE_TRANSITION,
          message: `同一状态机里的迁移 id 重复：${transitionId}`,
          field: tField,
        })
      } else {
        ids.add(transitionId)
      }
      for (const key of ['from', 'to'] as const) {
        const value = item[key]
        if (typeof value !== 'string' || !stateSet.has(value)) {
          problems.push({
            code: ERROR_CODES.MACHINE_TRANSITION,
            message: `${key} 必须是 states 里的状态：${typeof value === 'string' ? value : JSON.stringify(value)}`,
            field: tField,
          })
        }
      }
      const when =
        item['when'] === undefined
          ? undefined
          : readRuleCondition(item['when'], `${tField}.when`, withMachine, problems)
      let actions: RuleAction[] = []
      const rawActions = item['actions']
      if (rawActions !== undefined) {
        if (!Array.isArray(rawActions)) {
          problems.push({
            code: ERROR_CODES.MACHINE_TRANSITION,
            message: 'actions 必须是动作数组（只改状态就省略或写空数组）',
            field: `${tField}.actions`,
          })
        } else if (rawActions.length > 0) {
          const result = readRuleActions(
            rawActions,
            withMachine,
            `${tField}.actions`,
            RULE_MAX_ACTIONS,
            '一条迁移',
            emit,
            collections === undefined ? {} : { collections },
          )
          problems.push(...result.problems)
          actions = result.actions
        }
      }
      if (problems.length === before && typeof transitionId === 'string') {
        transitions.push({
          id: transitionId,
          from: item['from'] as string,
          to: item['to'] as string,
          ...(when === undefined ? {} : { when }),
          actions,
        })
      }
    })
  }

  if (
    problems.length > 0 ||
    machineId === undefined ||
    states.length === 0 ||
    typeof initial !== 'string' ||
    !stateSet.has(initial) ||
    scope.words === undefined
  ) {
    return { problems }
  }
  return {
    machine: {
      id: machineId,
      initial,
      states,
      transitions,
      scope: scope.words,
      ...(typeof label === 'string' ? { label: label.trim() } : {}),
      ...(typeof description === 'string' ? { description: description.trim() } : {}),
    },
    problems,
  }
}

/** machineLimits：与 ruleLimits 同一份判定，只是错误码归到状态机。 */
export function readMachineLimits(
  raw: unknown,
  field: string,
): { limits?: RuleLimits; problems: MachineProblem[] } {
  const result = readRuleLimits(raw, field, ERROR_CODES.MACHINE_LIMIT)
  return {
    ...(result.limits === undefined ? {} : { limits: result.limits }),
    problems: result.problems,
  }
}

/* ── 解释器（纯函数） ───────────────────────────────────────────── */

/** 一次求值的输入：机器、声明、当轮事实与状态快照。 */
export interface MachineEvaluationInput {
  readonly machine: MachineDeclaration
  readonly declarations: readonly StateDeclaration[]
  readonly facts: ReadonlySet<string>
  readonly values: Readonly<Record<string, unknown>>
  readonly limits?: RuleLimits
}

/** 计划里的一步迁移。 */
export interface MachineStep {
  readonly transitionId: string
  readonly from: string
  readonly to: string
  readonly round: number
  readonly actions: readonly RuleAction[]
}

/** 一次求值的计划：迁移序列、最终状态与模拟后的值。 */
export interface MachineEvaluation {
  readonly steps: readonly MachineStep[]
  /** 计划执行完后的机器状态。 */
  readonly state: string
  /** 模拟动作之后的快照（含机器状态）。 */
  readonly values: Readonly<Record<string, unknown>>
  readonly stopped?: RuleStop
}

/**
 * 求值一台机器：逐轮挑选迁移并模拟动作，直到没有迁移可执行或到达上限。
 *
 * 确定性：每轮按声明顺序取第一条 from 匹配且 when 成立的迁移；同一输入永远同一计划。
 * 成环允许：同一迁移在同一份状态上重复命中判为循环（与 #53 同一判据）；
 * 更长周期由 maxRounds 截断并记录 propagation_limit。
 */
export function evaluateMachine(input: MachineEvaluationInput): MachineEvaluation {
  const declarations = new Map(input.declarations.map((item) => [item.name, item] as const))
  const limits = input.limits ?? RULE_HARD_LIMITS
  const values: Record<string, unknown> = { ...input.values }
  const stateName = machineStateName(input.machine.id)
  const stored = values[stateName]
  let current =
    typeof stored === 'string' && input.machine.states.includes(stored)
      ? stored
      : input.machine.initial
  values[stateName] = current

  const steps: MachineStep[] = []
  const seen = new Set<string>()
  let stopped: RuleStop | undefined
  let actionCount = 0

  const matching = (): MachineTransition | undefined =>
    input.machine.transitions.find(
      (transition) =>
        transition.from === current &&
        (transition.when === undefined ||
          evaluateRuleCondition(transition.when, input.facts, declarations, values)),
    )

  for (let round = 0; round < limits.maxRounds; round += 1) {
    const transition = matching()
    if (transition === undefined) break
    if (steps.length >= limits.maxSteps) {
      stopped = {
        reason: 'step_limit',
        ruleId: transition.id,
        message: `迁移数超过 ${limits.maxSteps} 步上限，停止`,
      }
      break
    }
    const signature = `${transition.id}|${canonicalRuleValues(values)}`
    if (seen.has(signature)) {
      stopped = {
        reason: 'cycle',
        ruleId: transition.id,
        message: `迁移 ${transition.id} 在同一份状态上重复命中，判为循环并停止`,
      }
      break
    }
    seen.add(signature)
    for (const action of transition.actions) {
      if (actionCount >= limits.maxActions) {
        stopped = {
          reason: 'action_limit',
          ruleId: transition.id,
          message: `动作总数超过 ${limits.maxActions} 个上限，停止`,
        }
        break
      }
      actionCount += 1
      if (action.type === 'expression' || action.type === 'emit' || action.type === 'collection') continue
      const declaration = declarations.get(action.state)
      if (declaration === undefined) {
        stopped = {
          reason: 'invalid_action',
          ruleId: transition.id,
          message: `动作指向未声明的状态：${action.state}`,
        }
        break
      }
      const before = resolveStateValue(declaration, values[action.state]).value
      const applied = applyRuleAction(action, declaration, before)
      if (!applied.ok) {
        stopped = {
          reason: 'invalid_action',
          ruleId: transition.id,
          message: `动作无法执行：${applied.reason}`,
        }
        break
      }
      values[action.state] = applied.value
    }
    if (stopped !== undefined) break
    steps.push({
      transitionId: transition.id,
      from: current,
      to: transition.to,
      round,
      actions: transition.actions,
    })
    current = transition.to
    values[stateName] = current
  }

  if (stopped === undefined && matching() !== undefined) {
    stopped = {
      reason: 'propagation_limit',
      message: `传播达到 ${limits.maxRounds} 轮上限，仍有迁移可执行，停止`,
    }
  }

  return {
    steps,
    state: current,
    values,
    ...(stopped === undefined ? {} : { stopped }),
  }
}
