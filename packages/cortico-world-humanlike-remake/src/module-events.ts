/**
 * 模块事件总线（#57）在壳侧的接线：把共享解释器的计划落到本包各模块的状态与授权上。
 *
 * 位置：
 * - 总线是 World 实例的字段（`new ModuleEventBus()`），不是模块级单例：
 *   同一进程里多个部署各有各的总线，不串数据。
 * - 每次派发只活在一次工具调用里：队列在内存里，不落盘，重启即丢。
 *
 * 授权：
 * - 处理器动作沿用 #53 的执行器（executeRules）与 stepPermissionVerdict；
 * - 有效权限 = 本次工具调用声明的权限 ∩ 处理器模块自己声明的权限（交集，不是并集）：
 *   只有两边都覆盖的动作权限才可能通过；级别取本次已授权级别，不提升；
 * - 处理器不得登记新的待确认请求：这里不调用授权服务的任何授予/确认/登记路径；
 * - 包级状态仍只读（#52/#53 的写路径判定不变）。
 *
 * 作用域：
 * - 事件继承当轮会话的请求范围；投递前对接收方范围再跑 decideScope 与 scopeWithin；
 * - 跨包、跨会话、跨人一律不投；负载里携带的已存数据另按来源范围再判一次。
 *
 * 失败语义：
 * - 坏 schema / 越域 / 未授权 / 超限 / 循环 / 处理器异常各有确定回执；
 * - 有副作用但没跑完（中止、写失败）由调用方按结果未知收尾，不重试；
 * - 事件失败不改变工具调用的成功语义，除非确有未完成副作用。
 */
import {
  EVENT_REASONS,
  effectiveEventLimits,
  eventPayloadValues,
  permissionCovered,
  runEventChain,
  scopeHash,
  type EventChainResult,
  type EventEmission,
  type EventHandlerDeclaration,
  type EventHandlerOutcome,
  type EventHandlerStep,
  type EventLimits,
  type EventModule,
  type RuleDeclaration,
  type ScopeDescriptor,
  type ScopeScene,
} from 'humanlike-playbook-schema'
import type { AuthLevel } from './authorization/levels.ts'
import { executeRules } from './declarative-actions.ts'
import type { CollectionActionPort } from './declarative-collections.ts'
import { executeMachine } from './declarative-machine.ts'
import type { DataPlanePort } from './data-plane.ts'
import type { StateWriteObserver } from './declarative-state.ts'
import type { RecordIntegrity } from './integrity.ts'
import type { LoadedPack } from './loader.ts'
import { ModuleStateStore, type ImplementationState, type ModuleStateRoot } from './state.ts'
import type { ModuleManifest } from 'humanlike-playbook-schema'

/** 一次派发的结果：链回执 + 供工具回执使用的摘要。 */
export interface ModuleEventDispatch {
  readonly text: string
  /** 至少一个处理器动作执行过（可能有副作用）。 */
  readonly acted: boolean
  /** 有副作用但没跑完：调用方按结果未知收尾。 */
  readonly incomplete: boolean
  readonly chain: EventChainResult
}

/** 派发所需的环境：全部由 World 注入，总线自己不读环境、不写盘。 */
export interface ModuleEventEnv {
  readonly pack: LoadedPack
  /** 当轮请求范围：事件继承它。 */
  readonly request: ScopeDescriptor
  readonly speakers: ReadonlySet<string>
  readonly work: boolean
  readonly scene: ScopeScene
  /** 本次工具调用已获得的授权级别。 */
  readonly level: AuthLevel
  /** 本次工具调用声明的权限（binding.permissions / 声明式工具的 permissions）。 */
  readonly permissions: readonly string[]
  readonly stateRoot: string | ModuleStateRoot
  readonly dataPlane: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly now: number
  readonly retentionDays?: number
  /** 状态写入观察：after-state 的 armedAt 靠它记下/清掉。 */
  readonly stateObserver?: StateWriteObserver
  readonly signal?: AbortSignal
  readonly facts: ReadonlySet<string>
  readonly evaluable: ReadonlySet<string>
  /** 本轮挂载的模块：未挂载的模块的处理器不执行。 */
  readonly mounted: ReadonlySet<string>
  /** 模块停用的原因；返回字符串即不执行。 */
  readonly moduleDisabled: (moduleId: string) => string | undefined
  /** 写权或全局写闸的原因；返回字符串即拒绝写。 */
  readonly writerBlocked: () => string | undefined
  /** 集合动作端口（#60）：按处理器模块与它的命名空间构造；没有声明集合时返回 undefined。 */
  readonly collectionsFor?: (
    moduleId: string,
    state: ImplementationState,
  ) => CollectionActionPort | undefined
  /**
   * 接收方范围：生产恒为当轮范围（缺省）。
   * 只有诊断与测试会注入别的范围，用来验证跨包 / 跨会话 / 跨人不投递。
   */
  readonly receiverScope?: (moduleId: string) => ScopeDescriptor
}

/** 一个模块声明的全部工具权限（实现绑定与声明式工具并集）。 */
function moduleToolPermissions(module: ModuleManifest): string[] {
  const permissions: string[] = []
  for (const tool of module.tools) {
    for (const permission of tool.permissions) {
      if (!permissions.includes(permission)) permissions.push(permission)
    }
  }
  return permissions
}

/** 处理器要执行的规则：引用规则 id，或把内联动作包成一条无条件规则。 */
function handlerRules(
  module: ModuleManifest,
  handler: EventHandlerDeclaration,
): { ok: true; rules: RuleDeclaration[] } | { ok: false; reason: string } {
  if (handler.rules.length === 0) {
    return {
      ok: true,
      rules: [{ id: `event:${handler.event}`, unless: [], actions: handler.actions }],
    }
  }
  const byId = new Map((module.rules ?? []).map((rule) => [rule.id, rule] as const))
  const rules: RuleDeclaration[] = []
  for (const id of handler.rules) {
    const rule = byId.get(id)
    if (rule === undefined) return { ok: false, reason: `处理器引用的规则不存在：${id}` }
    rules.push(rule)
  }
  return { ok: true, rules }
}

/** 空链的结果：没有种子时调用方拿到的是一份确定的空回执。 */
function emptyDispatch(chainId: string): ModuleEventDispatch {
  const chain: EventChainResult = {
    chainId,
    receipts: [],
    emitted: 0,
    handled: 0,
    dropped: 0,
    acted: false,
    incomplete: false,
    text: `事件链 ${chainId}：没有待发事件`,
  }
  return { text: chain.text, acted: false, incomplete: false, chain }
}

/**
 * World 实例级的事件总线。
 * 只有一个布尔的重入标记；不存任何跨派发的队列或缓存（当轮内存总线）。
 */
export class ModuleEventBus {
  private dispatching = false

  /**
   * 派发一批已由 #53 执行器核对、解析过的事件。
   * 同步执行整条链；重入调用被确定拒绝，不排队。
   */
  dispatch(
    seedModuleId: string,
    seed: readonly EventEmission[],
    env: ModuleEventEnv,
  ): ModuleEventDispatch {
    const chainId = `evt-${scopeHash(env.request)}-${env.now.toString(36)}`
    if (seed.length === 0) return emptyDispatch(chainId)
    if (this.dispatching) {
      const chain: EventChainResult = {
        chainId,
        receipts: [
          {
            kind: 'drop',
            event: seed[0]?.event ?? '*',
            source: { packId: env.pack.playbook.id, moduleId: seedModuleId },
            depth: 0,
            reason: EVENT_REASONS.REENTRANT,
            message: '事件总线不可重入：同一次派发里的嵌套调用被拒绝',
          },
        ],
        emitted: 0,
        handled: 0,
        dropped: 1,
        acted: false,
        incomplete: false,
        text: '',
      }
      return {
        text: `事件链 ${chainId}：不可重入，嵌套派发被拒绝`,
        acted: false,
        incomplete: false,
        chain,
      }
    }
    this.dispatching = true
    try {
      const modules: EventModule[] = env.pack.modules.map((module) => ({
        id: module.id,
        emits: module.events?.emit ?? [],
        handlers: module.events?.on ?? [],
        ...(module.eventLimits === undefined ? {} : { eventLimits: module.eventLimits }),
      }))
      const limits = effectiveEventLimits(modules)
      const chain = runEventChain({
        modules,
        scopeOf: (moduleId) => ({
          request: env.receiverScope?.(moduleId) ?? env.request,
          speakers: env.speakers,
          work: env.work,
          scene: env.scene,
        }),
        seed,
        seedModuleId,
        chainId,
        now: env.now,
        ...(env.signal === undefined ? {} : { signal: env.signal }),
        execute: (step) => this.runHandler(step, env, limits),
      })
      return { text: chain.text, acted: chain.acted, incomplete: chain.incomplete, chain }
    } finally {
      this.dispatching = false
    }
  }

  /** 执行一个处理器：作用域、授权、上限、中止与写路径都在 executeRules 里。 */
  private runHandler(
    step: EventHandlerStep,
    env: ModuleEventEnv,
    limits: EventLimits,
  ): EventHandlerOutcome {
    const module = env.pack.modules.find((item) => item.id === step.handlerModuleId)
    if (module === undefined) {
      return {
        kind: 'skipped',
        reason: `模块不存在：${step.handlerModuleId}`,
        code: EVENT_REASONS.UNKNOWN,
      }
    }
    if (!env.mounted.has(module.id)) {
      return { kind: 'skipped', reason: `模块本轮未挂载：${module.id}`, code: EVENT_REASONS.SKIPPED }
    }
    const disabled = env.moduleDisabled(module.id)
    if (disabled !== undefined) {
      return { kind: 'skipped', reason: disabled, code: EVENT_REASONS.SKIPPED }
    }
    if (env.signal?.aborted === true) {
      return { kind: 'aborted', reason: '调用已中止：事件处理器不执行' }
    }
    /** 信号可能在处理器执行期间才中止：现读一次，不用入口处的判定结果。 */
    const abortedNow = (): boolean => env.signal?.aborted === true
    const resolved = handlerRules(module, step.handler)
    if (!resolved.ok) {
      return { kind: 'skipped', reason: resolved.reason, code: EVENT_REASONS.UNKNOWN }
    }

    // 交集：只有本次工具调用与处理器模块都覆盖的权限才进入核对。
    const effectivePermissions = moduleToolPermissions(module).filter((permission) =>
      permissionCovered(env.permissions, permission),
    )
    const state = new ModuleStateStore(env.stateRoot, env.pack.playbook.id, module.id, () => {
      if (env.signal?.aborted === true) return '调用已中止，不再写模块状态'
      const reason = env.moduleDisabled(module.id)
      if (reason !== undefined) return reason
      return env.writerBlocked()
    })

    try {
      const collections = env.collectionsFor?.(module.id, state)
      const result = executeRules({
        packId: env.pack.playbook.id,
        moduleId: module.id,
        declarations: module.state ?? [],
        rules: resolved.rules,
        // 处理器是一次反应，不传播：每个处理器只跑一轮，动作数受链上限约束。
        limits: {
          maxSteps: Math.max(1, resolved.rules.length),
          maxActions: limits.maxActionsPerHandler,
          maxRounds: 1,
        },
        ...(module.events === undefined ? {} : { events: module.events }),
        eventLimits: limits,
        state,
        request: env.request,
        dataPlane: env.dataPlane,
        ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
        now: env.now,
        ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
        ...(env.stateObserver === undefined ? {} : { stateObserver: env.stateObserver }),
        permissions: effectivePermissions,
        authorizedLevel: env.level,
        facts: env.facts,
        evaluable: env.evaluable,
        ...(collections === undefined ? {} : { collections }),
        // 负载只以纯值进入表达；来源标记留在信封里，不进模板。
        event: eventPayloadValues(step.envelope.payload),
        ...(env.signal === undefined ? {} : { signal: env.signal }),
        blocked: () => {
          if (env.signal?.aborted === true) return '调用已中止，不再写模块状态'
          const reason = env.moduleDisabled(module.id)
          if (reason !== undefined) return reason
          return env.writerBlocked()
        },
        heading: `事件 ${step.envelope.event} 的处理器（模块 ${module.id}）`,
      })
      // 状态机（#58）：处理器动作跑完后推进本模块的机器；动作仍走 #53 同一路径。
      const blocked = (): string | undefined => {
        if (env.signal?.aborted === true) return '调用已中止，不再写模块状态'
        const reason = env.moduleDisabled(module.id)
        if (reason !== undefined) return reason
        return env.writerBlocked()
      }
      const machineResult =
        module.machine === undefined || (result.kind !== 'clean' && result.kind !== 'skipped')
          ? undefined
          : executeMachine({
              packId: env.pack.playbook.id,
              moduleId: module.id,
              machine: module.machine,
              declarations: module.state ?? [],
              ...(module.machineLimits === undefined ? {} : { limits: module.machineLimits }),
              ...(module.events === undefined ? {} : { events: module.events }),
              eventLimits: limits,
              state,
              request: env.request,
              dataPlane: env.dataPlane,
              ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
              now: env.now,
              ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
              ...(env.stateObserver === undefined ? {} : { stateObserver: env.stateObserver }),
              permissions: effectivePermissions,
              authorizedLevel: env.level,
              facts: env.facts,
              evaluable: env.evaluable,
              ...(collections === undefined ? {} : { collections }),
              ...(env.signal === undefined ? {} : { signal: env.signal }),
              blocked,
              heading: `事件 ${step.envelope.event} 的状态机（模块 ${module.id}）`,
            })
      const executed =
        result.steps.some((item) => item.status === 'executed') ||
        (machineResult?.steps.some((item) => item.status === 'executed') ?? false)
      const text = [result.text, machineResult?.text ?? ''].filter((part) => part !== '').join('\n\n')
      const emissions = [...result.emissions, ...(machineResult?.emissions ?? [])]
      const stopReason = result.stopReason ?? machineResult?.stopReason
      if (result.kind === 'stopped' || machineResult?.kind === 'stopped') {
        // 只有真的中止才停整条链：循环与上限只截断本处理器，别的接收方照常收。
        if (abortedNow()) return { kind: 'aborted', reason: text }
        if (stopReason === 'propagation_limit') {
          return { kind: 'executed', text, emissions, acted: executed }
        }
        return {
          kind: 'failed',
          reason: text,
          acted: executed,
          code:
            stopReason === 'cycle'
              ? EVENT_REASONS.LOOP
              : stopReason === 'invalid_action'
                ? EVENT_REASONS.HANDLER
                : EVENT_REASONS.LIMIT,
        }
      }
      if (result.kind === 'failed' || machineResult?.kind === 'failed') {
        return {
          kind: 'failed',
          reason: text,
          acted: executed,
          code: EVENT_REASONS.HANDLER,
        }
      }
      if ((result.kind === 'skipped' || machineResult?.kind === 'skipped') && !executed) {
        // 处理器只跑一轮：传播上限是设计使然，不是问题。
        if (stopReason === 'propagation_limit') {
          return { kind: 'executed', text, emissions, acted: false }
        }
        const code =
          stopReason === 'cycle'
            ? EVENT_REASONS.LOOP
            : stopReason === undefined
              ? EVENT_REASONS.UNAUTHORIZED
              : EVENT_REASONS.LIMIT
        return { kind: 'skipped', reason: text, code }
      }
      return {
        kind: 'executed',
        text,
        emissions,
        acted: executed,
      }
    } catch (error) {
      return {
        kind: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        acted: false,
        code: EVENT_REASONS.HANDLER,
      }
    }
  }
}
