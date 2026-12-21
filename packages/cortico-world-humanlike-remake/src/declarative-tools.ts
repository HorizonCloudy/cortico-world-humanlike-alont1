/**
 * 声明式工具在壳侧的解释（#54）：把一个模块声明的工具跑成 humanlike_exec 的一次调用。
 *
 * 位置与授权：
 * - 工具仍然只经 humanlike_exec 调度：外层工具面永远只有 humanlike_list 与 humanlike_exec，
 *   声明式工具的 id 只是 exec 的内层参数，不进模型工具名空间；
 * - 入口按工具声明的权限做一次授权（declarativeToolLevel 取 permissions 里最宽的级别），
 *   整条动作序列共用这次授权；
 * - 每一步再核对「权限覆盖 + 级别」（与 #53 同一份 stepPermissionVerdict）：
 *   覆盖看工具声明的 permissions，级别看 levelOfPermission；不提升授权、不登记新请求。
 *
 * 执行：
 * - 动作序列包成一条无条件规则，交给 #53 的壳执行器（executeRules）：
 *   同一套 #52 存储、墓碑、审计与来源标签，不开第二条状态写路径；
 * - 每步之前查中止信号，动作总数受工具上限约束；
 * - 结果模板由共享包渲染，只读已声明状态与已声明输入，不读密钥、不跨作用域。
 *
 * 失败语义：
 * - 策略跳过（未授权 / 级别不足 / 包级 / 缺轴 / 不可见）如实汇总，模板不能隐藏；
 * - 有副作用未跑完（中止、写失败、触及上限）按结果未知收尾：抛 IndeterminateExecutionError，
 *   操作日志落 unknown，不返回 failed:true、不换 operationId、同一 operationId 走回执重放；
 * - 一个动作都没执行就失败：确定失败、没有副作用，返回 failed:true 允许换新 operationId。
 */
import {
  argsBytesProblem,
  checkToolArgs,
  renderToolResult,
  toolActionsAsRule,
  truncateText,
  type DeclarativeTool,
  type EventEmission,
  type EventLimits,
  type MachineDeclaration,
  type ModuleEvents,
  type RuleLimits,
  type ScopeDescriptor,
  type StateDeclaration,
  type ToolLimits,
} from 'humanlike-playbook-schema'
import { levelOfPermission, maxLevel, type AuthLevel } from './authorization/levels.ts'
import { executeRules } from './declarative-actions.ts'
import type { CollectionActionPort } from './declarative-collections.ts'
import { executeMachine } from './declarative-machine.ts'
import type { DataPlanePort } from './data-plane.ts'
import type { RecordIntegrity } from './integrity.ts'
import { ImplementationArgError } from './implementations/shared.ts'
import type { ModuleEventDispatch } from './module-events.ts'
import { IndeterminateExecutionError } from './operation-journal.ts'
import type { RegisteredImplementation } from './registry.ts'
import type { ImplementationState } from './state.ts'
import type { StateWriteObserver } from './declarative-state.ts'

/** 构建声明式工具运行时所需的全部环境；由 World 注入。 */
export interface DeclarativeToolEnv {
  readonly packId: string
  readonly moduleId: string
  readonly tool: DeclarativeTool
  readonly declarations: readonly StateDeclaration[]
  readonly limits: ToolLimits
  readonly state: ImplementationState
  readonly request: ScopeDescriptor
  readonly dataPlane?: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly now: number
  readonly retentionDays?: number
  /** 本模块的事件声明与有效上限（#57）：动作里的 emit 用它们解析。 */
  readonly events?: ModuleEvents
  readonly eventLimits?: EventLimits
  /** 本模块的状态机（#58）与降低后的上限：工具动作之后由机器解释器推进。 */
  readonly machine?: MachineDeclaration
  readonly machineLimits?: RuleLimits
  /** 事件派发入口：由 World 注入，信封、作用域与处理器执行都在壳的总线上。 */
  readonly dispatchEvents?: (emissions: readonly EventEmission[]) => ModuleEventDispatch | undefined
  /** 集合动作端口（#60）：动作里的集合操作交给壳的集合存储。 */
  readonly collections?: CollectionActionPort
  /** 本次调用已获得的授权级别（入口按工具权限判定）。 */
  readonly authorizedLevel: AuthLevel
  readonly facts: ReadonlySet<string>
  readonly evaluable: ReadonlySet<string>
  readonly signal?: AbortSignal
  /** 写权或模块停用的原因；返回字符串即拒绝写。 */
  readonly blocked: () => string | undefined
  /** 状态写入/删除后的通知（时间规则的 after-state 起算用）。 */
  readonly stateObserver?: StateWriteObserver
}

/** 工具的权限声明 → 入口授权级别（空声明是最严的 C）。 */
export function declarativeToolLevel(tool: DeclarativeTool): AuthLevel {
  return maxLevel(tool.permissions.map((permission) => levelOfPermission(permission)))
}

/**
 * 把一个声明式工具变成 RegisteredImplementation。
 * 参数检查、动作执行、模板渲染、部分成功与结果未知都在 run 里；
 * 回执生命周期（去重、重放、unknown）仍由 OperationJournal 负责。
 */
export function declarativeToolImplementation(env: DeclarativeToolEnv): RegisteredImplementation {
  const { tool, limits } = env
  return {
    id: `declarative:${env.moduleId}/${tool.id}`,
    description: tool.description,
    permissions: tool.permissions,
    run: async (args, ctx) => {
      const argsProblem = checkToolArgs(tool.input, args)
      if (argsProblem !== undefined) throw new ImplementationArgError(argsProblem)
      const bytesProblem = argsBytesProblem(args, limits.maxArgsBytes)
      if (bytesProblem !== undefined) throw new ImplementationArgError(bytesProblem)

      const declarations = new Map(env.declarations.map((item) => [item.name, item] as const))
      // 一条无条件规则承载整条动作序列：解释器、每步权限核对与写路径都复用 #53。
      const rule = toolActionsAsRule(tool)
      const result = executeRules({
        packId: env.packId,
        moduleId: env.moduleId,
        declarations: env.declarations,
        rules: [rule],
        // 一条序列只跑一轮：工具不是自动规则，不做传播。
        limits: { maxSteps: 1, maxActions: limits.maxActions, maxRounds: 1 },
        ...(env.events === undefined ? {} : { events: env.events }),
        ...(env.eventLimits === undefined ? {} : { eventLimits: env.eventLimits }),
        state: env.state,
        request: env.request,
        ...(env.dataPlane === undefined ? {} : { dataPlane: env.dataPlane }),
        ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
        now: env.now,
        ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
        permissions: tool.permissions,
        authorizedLevel: env.authorizedLevel,
        facts: env.facts,
        evaluable: env.evaluable,
        args,
        ...(env.collections === undefined ? {} : { collections: env.collections }),
        ...(env.signal === undefined ? {} : { signal: env.signal }),
        ...(env.stateObserver === undefined ? {} : { stateObserver: env.stateObserver }),
        blocked: env.blocked,
        heading: `工具 ${tool.id} 的动作（模块 ${env.moduleId}）`,
      })

      // 状态机（#58）：工具动作跑完（或本来就没有问题）后推进机器；
      // 迁移动作仍走 #53 同一路径，机器状态由解释器写。
      const machineResult =
        env.machine === undefined || (result.kind !== 'clean' && result.kind !== 'skipped')
          ? undefined
          : executeMachine({
              packId: env.packId,
              moduleId: env.moduleId,
              machine: env.machine,
              declarations: env.declarations,
              ...(env.machineLimits === undefined ? {} : { limits: env.machineLimits }),
              ...(env.events === undefined ? {} : { events: env.events }),
              ...(env.eventLimits === undefined ? {} : { eventLimits: env.eventLimits }),
              state: env.state,
              request: env.request,
              ...(env.dataPlane === undefined ? {} : { dataPlane: env.dataPlane }),
              ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
              now: env.now,
              ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
              permissions: tool.permissions,
              authorizedLevel: env.authorizedLevel,
              facts: env.facts,
              evaluable: env.evaluable,
              ...(env.collections === undefined ? {} : { collections: env.collections }),
              ...(env.signal === undefined ? {} : { signal: env.signal }),
              ...(env.stateObserver === undefined ? {} : { stateObserver: env.stateObserver }),
              blocked: env.blocked,
            })

      // 动作里发出的事件在同一轮里派发；回执并入汇总，不被模板吞掉。
      const emissions: EventEmission[] = [
        ...result.emissions,
        ...(machineResult?.emissions ?? []),
      ]
      const finalValues = { ...result.values, ...(machineResult?.values ?? {}) }
      const template =
        tool.result === undefined
          ? ''
          : renderToolResult(tool.result, declarations, finalValues, args)
      const executed =
        result.steps.filter((step) => step.status === 'executed').length +
        (machineResult?.steps.filter((step) => step.status === 'executed').length ?? 0)
      const incomplete =
        result.kind === 'failed' ||
        result.kind === 'stopped' ||
        machineResult?.kind === 'failed' ||
        machineResult?.kind === 'stopped'
      // 序列没跑完就不再派发事件：失败之后不能再产生新的副作用。
      const dispatched =
        incomplete || emissions.length === 0 ? undefined : env.dispatchEvents?.(emissions)
      const summary = [result.text, machineResult?.text ?? '', dispatched?.text ?? '']
        .filter((part) => part !== '')
        .join('\n\n')
      const text = composeReceipt(template, summary, limits)
      if (incomplete) {
        // 一个动作都没执行：确定失败、没有副作用，允许换新 operationId。
        if (executed === 0) return { text, failed: true }
        // 已有副作用却没跑完：按结果未知收尾，不伪装成可重试的确定失败。
        throw new IndeterminateExecutionError(text)
      }
      // 事件处理器已有动作执行、链却没跑完：同样按结果未知收尾，不重试。
      if (dispatched?.incomplete === true && dispatched.acted) {
        throw new IndeterminateExecutionError(
          `${text}\n（事件处理器已有动作执行但链未完成，按结果未知收尾，不重试。）`,
        )
      }
      return { text }
    },
  }
}

/**
 * 回执正文：模板在前、逐步汇总在后，汇总永远不被模板吞掉。
 * 模板先按模板上限截断；整段再按回执上限截断时优先保住汇总。
 */
export function composeReceipt(template: string, summary: string, limits: ToolLimits): string {
  const summaryText = truncateText(summary, limits.maxReceiptChars)
  const room = Math.max(
    0,
    limits.maxReceiptChars - [...summaryText].length - (summaryText === '' ? 0 : 2),
  )
  const templateText = truncateText(template, Math.min(limits.maxTemplateChars, room))
  const parts = [templateText, summaryText].filter((part) => part !== '')
  return truncateText(parts.join('\n\n'), limits.maxReceiptChars)
}
