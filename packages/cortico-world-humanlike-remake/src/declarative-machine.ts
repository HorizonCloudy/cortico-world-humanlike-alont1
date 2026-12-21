/**
 * 状态机在壳侧的执行（#58）：把共享解释器的迁移计划落到 #52 的状态存档上。
 *
 * 职责划分：
 * - 共享包 machine.ts 是纯解释器：选迁移、模拟动作、循环与上限。本文件不重写判定；
 * - 本文件只做持久化与授权：读写 #52 存档、墓碑/保留期判据、每步前重读、权限核对
 *   与逐动作写盘；迁移动作交给 #53 的 executeRules（同一套权限覆盖、级别表、
 *   包级只读、坏档拒绝与来源标记），不另建权限表。
 *
 * 关键约束：
 * - 机器当前状态是一条普通的 #52 状态声明（machine.<id>），没有影子文件；
 * - 机器状态只由本解释器写：作者规则/工具/事件动作在 validate.ts 就被拒绝；
 * - from 不匹配：跳过并给原因，绝不写；
 * - 每步之前重读存档；读判写都在同一个同步段（本文件没有任何 await），
 *   多进程共享同一 dataDir 时只承诺「后写覆盖」（#52 明说无锁）；
 * - 墓碑/保留期/缺轴/包级：机器停在初始状态只读并说明，不静默退回默认；
 * - 坏存档 fail-closed：区分「没存过」与「存坏了」；
 * - 旧格式 {state: ...} 一次性迁移并带回执，之后不再迁移；
 * - 提交点顺序：先执行迁移动作，最后写机器状态。中途失败时动作可能已生效而机器
 *   状态未前进：调用方按结果未知收尾，不重试（这里不承诺原子）。
 */
import {
  RULE_HARD_LIMITS,
  evaluateMachine,
  machineStateName,
  ruleActionPermission,
  type EventEmission,
  type EventLimits,
  type MachineDeclaration,
  type ModuleEvents,
  type RuleDeclaration,
  type RuleLimits,
  type RuleStop,
  type ScopeDescriptor,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import type { AuthLevel } from './authorization/levels.ts'
import { executeRules, stepPermissionVerdict, type RuleStepReceipt } from './declarative-actions.ts'
import type { CollectionActionPort } from './declarative-collections.ts'
import { DeclarativeStateStore, type StateArchiveRead, type StateWriteObserver } from './declarative-state.ts'
import type { DataPlanePort } from './data-plane.ts'
import type { RecordIntegrity } from './integrity.ts'
import type { ImplementationState } from './state.ts'
import { isRecord } from './util.ts'

/** 一步迁移的回执。 */
export interface MachineTransitionReceipt {
  readonly transitionId: string
  readonly from: string
  readonly to: string
  readonly status: 'executed' | 'skipped' | 'failed'
  readonly reason?: string
}

/** 一次机器执行的结果：计划、回执与最终状态。 */
export interface MachineExecutionResult {
  /**
   * clean：计划跑完；skipped：有步骤被策略跳过或机器只读；
   * stopped：中止或触及上限；failed：坏存档、写失败或动作非法。
   */
  readonly kind: 'clean' | 'skipped' | 'stopped' | 'failed'
  readonly machineId: string
  readonly stateName: string
  /** 执行后的机器状态（只读时是初始状态）。 */
  readonly state: string
  /** 初始状态：只读时 state === initial。 */
  readonly initial: string
  /** 只读：墓碑、保留期、缺轴或包级把机器钉在初始状态。 */
  readonly readOnly: boolean
  readonly transitions: readonly MachineTransitionReceipt[]
  readonly steps: readonly RuleStepReceipt[]
  readonly expressions: readonly string[]
  readonly emissions: readonly EventEmission[]
  /** 已执行动作后的值（含机器状态）。 */
  readonly values: Readonly<Record<string, unknown>>
  readonly stopReason?: RuleStop['reason']
  readonly text: string
}

/** 机器执行所需的环境：与 #53 执行器同源，由 World 注入。 */
export interface MachineExecutionEnv {
  readonly packId: string
  readonly moduleId: string
  readonly machine: MachineDeclaration
  /** 本模块全部状态声明，必须含机器当前状态。 */
  readonly declarations: readonly StateDeclaration[]
  readonly limits?: RuleLimits
  readonly state: ImplementationState
  readonly request: ScopeDescriptor
  readonly dataPlane?: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly now: number
  readonly retentionDays?: number
  readonly events?: ModuleEvents
  readonly eventLimits?: EventLimits
  /** 本次工具调用声明的权限（binding.permissions / 声明式工具 permissions）。 */
  readonly permissions: readonly string[]
  readonly authorizedLevel: AuthLevel
  readonly facts: ReadonlySet<string>
  readonly evaluable: ReadonlySet<string>
  /** 集合动作端口（#60）：迁移动作里的集合操作交给壳的集合存储。 */
  readonly collections?: CollectionActionPort
  readonly signal?: AbortSignal
  readonly blocked: () => string | undefined
  /** 状态写入/删除后的通知（时间规则的 after-state 起算用）。 */
  readonly stateObserver?: StateWriteObserver
  readonly heading?: string
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 旧存档格式（v0）：{ state: '<状态>' }。只认这一个形状，其余都算坏档。 */
function legacyStateOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== 'state') return undefined
  return typeof value['state'] === 'string' ? value['state'] : undefined
}

/**
 * 执行一台机器的迁移。同步函数：读-判-写之间没有 await（#58 的并发承诺）。
 */
export function executeMachine(env: MachineExecutionEnv): MachineExecutionResult {
  const machine = env.machine
  const stateName = machineStateName(machine.id)
  const declaration = env.declarations.find((item) => item.name === stateName)
  if (declaration === undefined) {
    throw new Error(`状态机 ${machine.id} 的当前状态声明不在模块状态表里：${stateName}`)
  }
  const transitions: MachineTransitionReceipt[] = []
  const steps: RuleStepReceipt[] = []
  const expressions: string[] = []
  const emissions: EventEmission[] = []
  const applied: Record<string, unknown> = {}
  const lines: string[] = []

  const finish = (
    kind: MachineExecutionResult['kind'],
    state: string,
    extra: {
      readonly readOnly?: boolean
      readonly reason?: string
      readonly stopReason?: RuleStop['reason']
    } = {},
  ): MachineExecutionResult => {
    const readOnly = extra.readOnly === true
    if (extra.reason !== undefined) lines.push(`- ${extra.reason}`)
    if (transitions.length > 0) {
      for (const item of transitions) {
        const verb = item.status === 'executed' ? '迁移' : item.status === 'skipped' ? '跳过' : '失败'
        lines.push(
          `- ${verb} ${item.transitionId}：${item.from} → ${item.to}${
            item.reason === undefined ? '' : `（${item.reason}）`
          }`,
        )
      }
    }
    const header = `${env.heading ?? `状态机 ${machine.id}（模块 ${env.moduleId}）`}：${
      readOnly ? `只读，停在初始状态 ${state}` : state
    }`
    return {
      kind,
      machineId: machine.id,
      stateName,
      state,
      initial: machine.initial,
      readOnly,
      transitions,
      steps,
      expressions,
      emissions,
      values: { ...applied, [stateName]: state },
      ...(extra.stopReason === undefined ? {} : { stopReason: extra.stopReason }),
      text: [header, ...lines].join('\n'),
    }
  }

  // 1 作用域：缺轴/包级都不写（自动迁移不写包级，面板才是 confirmPack 的入口）。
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
    sources: [`machine:${machine.id}`],
  })
  const derived = store.derive(declaration)
  if (derived.missing.length > 0) {
    return finish('skipped', machine.initial, {
      readOnly: true,
      reason: `作用域缺少声明的轴（${derived.missing.join('、')}）：机器停在初始状态，只读，不写`,
    })
  }
  if (derived.packLevel) {
    return finish('skipped', machine.initial, {
      readOnly: true,
      reason: '包级范围只读：自动迁移不写包级数据；需要时在面板显式确认',
    })
  }

  // 2 严格读存档：没存过才是初始状态；存坏了拒绝，不靠默认值蒙混。
  let archive: StateArchiveRead
  try {
    archive = store.readArchive(declaration)
  } catch (error) {
    return finish('failed', machine.initial, {
      reason: `状态机存档不可用：${messageOf(error)}（坏档整份拒绝，不退回初始状态）`,
    })
  }
  let current = machine.initial
  if (archive.kind === 'missing' && archive.reason !== undefined) {
    return finish('skipped', machine.initial, {
      readOnly: true,
      reason: `机器状态已被删除（${archive.reason}）：停在初始状态 ${machine.initial}，只读`,
    })
  }
  if (archive.kind === 'stored') {
    if (!archive.visible) {
      return finish('skipped', machine.initial, {
        readOnly: true,
        reason: `机器状态不可见：${archive.reason ?? '按作用域不可见'}。机器停在初始状态 ${machine.initial}，只读；删除或重新授权后再操作`,
      })
    }
    const raw = archive.value
    if (typeof raw === 'string') {
      if (!machine.states.includes(raw)) {
        return finish('failed', machine.initial, {
          reason: `存档里的状态不在当前状态集合：${raw}（包可能更新过）。不会静默退回 ${machine.initial}；请在状态面板删除后重来`,
        })
      }
      current = raw
    } else {
      const legacy = legacyStateOf(raw)
      if (legacy === undefined) {
        return finish('failed', machine.initial, {
          reason: `存档里的值不是状态字符串：${JSON.stringify(raw)}（坏档整份拒绝，不退回初始状态）`,
        })
      }
      if (!machine.states.includes(legacy)) {
        return finish('failed', machine.initial, {
          reason: `旧存档里的状态不在当前状态集合：${legacy}。不迁移到别的状态，也不退回初始状态`,
        })
      }
      // 一次性迁移：写回规范字符串并带回执；之后读到的就是字符串，不会再迁移。
      try {
        store.write(declaration, legacy, undefined, [`machine:${machine.id}`, 'machine:migrate'])
      } catch (error) {
        return finish('failed', machine.initial, {
          reason: `旧存档迁移失败：${messageOf(error)}`,
        })
      }
      current = legacy
      lines.push(
        `- 迁移：旧存档格式 {state: ${JSON.stringify(legacy)}} 已一次性迁移为 ${stateName}=${legacy}（回执只此一次）`,
      )
    }
  }
  applied[stateName] = current

  // 3 读快照：坏档整份拒绝；不可见/缺轴的状态记下来，相关步骤由 #53 执行器跳过。
  const values: Record<string, unknown> = {}
  try {
    for (const item of env.declarations) {
      const itemDerived = store.derive(item)
      if (itemDerived.missing.length > 0) continue
      const read = store.read(item)
      if (!read.visible) continue
      values[item.name] = read.value
    }
  } catch (error) {
    return finish('failed', current, {
      reason: `状态存档不可用：${messageOf(error)}（坏档整份拒绝）`,
    })
  }
  values[stateName] = current

  // 4 计划：共享解释器唯一一处选迁移与判上限。
  const evaluation = evaluateMachine({
    machine,
    declarations: env.declarations,
    facts: env.facts,
    values,
    ...(env.limits === undefined ? {} : { limits: env.limits }),
  })

  // 5 执行：每步前重读存档、核对 from；动作走 #53 同一路径。
  let finalState = current
  let kind: MachineExecutionResult['kind'] = 'clean'
  let reason: string | undefined
  let stopReason: RuleStop['reason'] | undefined
  for (const step of evaluation.steps) {
    if (env.signal?.aborted === true) {
      kind = 'stopped'
      reason = '调用已中止：后续迁移不再执行'
      break
    }
    const blocked = env.blocked()
    if (blocked !== undefined) {
      kind = 'failed'
      reason = blocked
      transitions.push({
        transitionId: step.transitionId,
        from: step.from,
        to: step.to,
        status: 'failed',
        reason: blocked,
      })
      break
    }
    // 每步前重读：并发的面板删除/别的迁移改了状态，就以存档为准，不按旧计划硬写。
    let live: StateArchiveRead
    try {
      live = store.readArchive(declaration)
    } catch (error) {
      kind = 'failed'
      reason = `状态机存档不可用：${messageOf(error)}`
      break
    }
    const liveState =
      live.kind === 'missing'
        ? machine.initial
        : live.visible && typeof live.value === 'string'
          ? live.value
          : undefined
    if (liveState !== step.from) {
      transitions.push({
        transitionId: step.transitionId,
        from: step.from,
        to: step.to,
        status: 'skipped',
        reason: `存档里的当前状态是 ${liveState ?? '不可用'}，与迁移的 from ${step.from} 不符：跳过，绝不写`,
      })
      kind = kind === 'clean' ? 'skipped' : kind
      break
    }

    // 先核机器状态的写权限：核不过就整条迁移不跑，绝不先删了集合再说没权限。
    // 判定与 #53 动作同一份权限覆盖 + 级别表（不另建权限表）。
    const writePermission = ruleActionPermission(
      { type: 'set', state: stateName, value: step.to },
      env.moduleId,
    )
    const verdict = stepPermissionVerdict(writePermission, env.permissions, env.authorizedLevel)
    if (!verdict.ok) {
      kind = 'skipped'
      reason = verdict.reason
      transitions.push({
        transitionId: step.transitionId,
        from: step.from,
        to: step.to,
        status: 'skipped',
        reason,
      })
      break
    }

    // 一条迁移 = 一条无条件规则：迁移动作走 #53 的同一执行路径；
    // 机器状态由本解释器在动作之后单独写（来源标签 machine:<id>，提交点最后）。
    const rule: RuleDeclaration = {
      id: `machine:${machine.id}:${step.transitionId}`,
      unless: [],
      actions: step.actions,
    }
    const result = executeRules({
      packId: env.packId,
      moduleId: env.moduleId,
      declarations: env.declarations,
      rules: [rule],
      limits: { maxSteps: 1, maxActions: RULE_HARD_LIMITS.maxActions, maxRounds: 1 },
      ...(env.events === undefined ? {} : { events: env.events }),
      ...(env.eventLimits === undefined ? {} : { eventLimits: env.eventLimits }),
      state: env.state,
      request: env.request,
      ...(env.dataPlane === undefined ? {} : { dataPlane: env.dataPlane }),
      ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
      now: env.now,
      ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
      permissions: env.permissions,
      authorizedLevel: env.authorizedLevel,
      facts: env.facts,
      evaluable: env.evaluable,
      ...(env.collections === undefined ? {} : { collections: env.collections }),
      ...(env.stateObserver === undefined ? {} : { stateObserver: env.stateObserver }),
      ...(env.signal === undefined ? {} : { signal: env.signal }),
      blocked: env.blocked,
      manual: true,
      heading: `状态机 ${machine.id} 迁移 ${step.transitionId}（模块 ${env.moduleId}）`,
    })
    steps.push(...result.steps)
    expressions.push(...result.expressions)
    emissions.push(...result.emissions)
    for (const [key, value] of Object.entries(result.values)) applied[key] = value

    if (result.kind === 'failed' || result.kind === 'stopped') {
      kind = result.kind
      reason = result.text
      if (result.stopReason !== undefined) stopReason = result.stopReason
      transitions.push({
        transitionId: step.transitionId,
        from: step.from,
        to: step.to,
        status: 'failed',
        reason: '迁移动作未完成：可能已部分生效，按结果未知收尾',
      })
      break
    }
    if (result.kind === 'skipped') {
      kind = 'skipped'
      reason = '迁移动作有跳过：机器状态不前进（已执行的动作不重试）'
      transitions.push({
        transitionId: step.transitionId,
        from: step.from,
        to: step.to,
        status: 'skipped',
        reason,
      })
      break
    }

    try {
      store.write(declaration, step.to, undefined, [
        `machine:${machine.id}`,
        `transition:${step.transitionId}`,
      ])
    } catch (error) {
      kind = 'failed'
      reason = `机器状态写入失败：${messageOf(error)}`
      transitions.push({
        transitionId: step.transitionId,
        from: step.from,
        to: step.to,
        status: 'failed',
        reason,
      })
      break
    }
    finalState = step.to
    transitions.push({
      transitionId: step.transitionId,
      from: step.from,
      to: step.to,
      status: 'executed',
    })
  }

  if (evaluation.stopped !== undefined && kind === 'clean') {
    kind = 'stopped'
    stopReason = evaluation.stopped.reason
    reason = evaluation.stopped.message
  }
  applied[stateName] = finalState
  return finish(kind, finalState, {
    ...(reason === undefined ? {} : { reason }),
    ...(stopReason === undefined ? {} : { stopReason }),
  })
}
