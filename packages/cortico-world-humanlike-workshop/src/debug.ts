/**
 * 行为调试器在工坊侧的回放（#56）：同一份共享解释器 + 注入时钟的内存回放。
 *
 * 边界：
 * - 只调共享包的纯函数（validatePack、explainPlan、explainWhen、explainScope、
 *   explainRules、explainTime 与 renderDebug 等），加一份内存状态表；
 * - 不 import / eval 包内代码，不读写文件与网络，不读真实部署数据；
 * - 时钟由调用方注入（at），本地时间按注入的 IANA 时区算；
 * - 与壳同输入同输出：渲染走同一份 renderDebug，差别只在脱敏口径（草稿是作者自己的数据）。
 */
import {
  DEBUG_LIMITS,
  DEBUG_REDACTION_OPEN,
  deriveStateScope,
  explainPlan,
  explainRules,
  explainScope,
  explainTime,
  explainWhen,
  moduleViewsOf,
  panelDefaults,
  planSections,
  resolveStartup,
  startupAuthorHints,
  redactId,
  renderDebug,
  resolveStateValue,
  rulesSections,
  scopeSections,
  timeSections,
  validatePack,
  whenSections,
  type DebugDocument,
  type DebugSection,
  type PackFile,
  type ScopeDecisionFacts,
  type ScopeDescriptor,
  type TurnFacts,
} from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { failureText } from './issues.ts'
import { localPartsOf } from './simulate.ts'

/** 回放输入：包文件 + 一轮事实 + 注入时钟。 */
export interface WorkshopDebugInput {
  readonly files: readonly PackFile[]
  /** 只看这个模块的细节（触发树、作用域、规则、时间）；省略时解释全部模块的触发树。 */
  readonly moduleId?: string
  readonly triggers?: readonly string[]
  readonly disabled?: readonly string[]
  readonly unauthorized?: readonly string[]
  /** 模块 id → 状态名 → 当前值；省略按声明默认值。 */
  readonly state?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** 注入时钟（epoch 毫秒）；省略取当前时刻。 */
  readonly at?: number
  /** IANA 时区；省略 UTC。 */
  readonly timezone?: string
  readonly maxChars?: number
  /** 中止信号：每段之前查一次；中止后不再继续解释。 */
  readonly signal?: { readonly aborted: boolean }
}

export type WorkshopDebugResult =
  | { readonly ok: true; readonly document: DebugDocument }
  | { readonly ok: false; readonly text: string }

/**
 * 在内存里回放一轮调试：校验包 → 共享规划器 → 逐项解释。
 * 结果确定（同一输入同一输出）；不执行任何动作、不写任何东西。
 */
export function debugWorkshopPack(input: WorkshopDebugInput): WorkshopDebugResult {
  const validation = validatePack({ files: input.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!validation.ok) return { ok: false, text: failureText(validation.issues) }

  const modules = validation.modules
  // #118：含 startup / group / usesIfActive 的包，挂载计划段与启停段共用同一批 resolveStartup 决策，不各判一套。
  const hasStartupDecls = modules.some(
    (module) =>
      module.startup !== undefined ||
      module.group !== undefined ||
      (module.usesIfActive?.length ?? 0) > 0,
  )
  let startupDecisions: ReturnType<typeof resolveStartup> | undefined
  const disabledForPlan = new Set(input.disabled ?? [])
  if (hasStartupDecls) {
    const filesMap = new Map(input.files.map((file) => [file.path, file.text] as const))
    const defaults = Object.fromEntries(panelDefaults(filesMap, validation.playbook.panel))
    const explicitDisabled = new Set(input.disabled ?? [])
    startupDecisions = resolveStartup({
      modules,
      defaults,
      intent: Object.fromEntries(modules.map((module) => [module.id, explicitDisabled.has(module.id) ? 'off' : 'default'])),
    })
    for (const decision of startupDecisions) {
      if (!decision.effective) disabledForPlan.add(decision.moduleId)
    }
  }
  const facts: TurnFacts = {
    triggers: new Set(input.triggers ?? []),
    disabledModules: disabledForPlan,
    unauthorizedModules: new Set(input.unauthorized ?? []),
  }
  const atMs = input.at ?? Date.now()
  const timezone = input.timezone ?? 'UTC'
  const sections: DebugSection[] = [
    {
      title: '时钟',
      lines: [
        `- 注入时刻：${new Date(atMs).toISOString()}；时区 ${timezone}（时间规则按它算本地部件）`,
      ],
    },
    ...planSections(explainPlan(modules, facts, input.signal === undefined ? {} : { signal: input.signal }), DEBUG_REDACTION_OPEN),
  ]

  // #118：声明了 startup / group / usesIfActive 的包，额外给作者一份启停意愿视图与弱关联提示（只读解释，不写状态）。
  if (startupDecisions !== undefined) {
    const views = moduleViewsOf(startupDecisions)
    const activeIds = new Set(startupDecisions.filter((decision) => decision.effective).map((decision) => decision.moduleId))
    sections.push({
      title: '启停与弱关联（模块开关意愿）',
      lines: [
        ...views.map(
          (view) =>
            `- ${view.moduleId}：requested=${view.requested}，effective=${String(view.effective)}，dependents=[${view.dependents.join(', ')}]；${view.reasons.join('；')}`,
        ),
        ...startupAuthorHints(modules, activeIds).map((line) => `- 提示：${line}`),
      ],
    })
  }

  const selected = input.moduleId === undefined ? undefined : modules.find((module) => module.id === input.moduleId)
  if (input.moduleId !== undefined && selected === undefined) {
    sections.push({
      title: '模块',
      lines: [`- 模块 ${redactId(input.moduleId, DEBUG_REDACTION_OPEN)} 不在包里`],
    })
  }

  const whenModules = selected === undefined ? modules : [selected]
  sections.push(
    ...whenSections(
      whenModules.map((module) => ({
        moduleId: module.id,
        when: explainWhen(
          module.when,
          facts.triggers,
          input.signal === undefined ? {} : { signal: input.signal },
        ),
        unless: module.unless.map((token, index) => ({
          path: `unless[${index}]`,
          token,
          value: explainWhen(token, facts.triggers).value,
        })),
      })),
      DEBUG_REDACTION_OPEN,
    ),
  )

  if (selected !== undefined) {
    const packId = validation.playbook.id
    const request: ScopeDescriptor = { pack: packId }
    const scopeFacts: ScopeDecisionFacts = {
      action: 'read',
      now: atMs,
      speakers: new Set<string>(),
      workScene: facts.triggers.has('scene_work'),
      scene: 'default',
      // 工坊没有谈话面：只解释管理面的显式范围。
      plane: 'management',
    }
    for (const declaration of selected.state ?? []) {
      if (input.signal?.aborted === true) break
      const derived = deriveStateScope(declaration, request)
      sections.push(
        ...scopeSections(
          explainScope(
            { data: derived.scope, request, facts: scopeFacts },
            input.signal === undefined ? {} : { signal: input.signal },
          ),
          DEBUG_REDACTION_OPEN,
        ).map((section) => ({ ...section, title: `作用域 ${selected.id}.${declaration.name}` })),
      )
    }

    const values: Record<string, unknown> = {}
    for (const declaration of selected.state ?? []) {
      const derived = deriveStateScope(declaration, request)
      // 与壳同一判据：作用域缺轴时不取值（解释器按声明默认值兜底）。
      if (derived.missing.length > 0) continue
      values[declaration.name] = resolveStateValue(
        declaration,
        input.state?.[selected.id]?.[declaration.name],
      ).value
    }
    if ((selected.rules ?? []).length > 0) {
      sections.push(
        ...rulesSections(
          explainRules({
            rules: selected.rules ?? [],
            declarations: selected.state ?? [],
            facts: facts.triggers,
            values,
            ...(selected.ruleLimits === undefined ? {} : { limits: selected.ruleLimits }),
          },
          input.signal === undefined ? {} : { signal: input.signal },
        ),
          DEBUG_REDACTION_OPEN,
        ),
      )
    }
    if ((selected.timeRules ?? []).length > 0) {
      sections.push(
        ...timeSections(
          explainTime({
            rules: selected.timeRules ?? [],
            facts: { nowMs: atMs, local: localPartsOf(atMs, timezone) },
            // 工坊没有持久 occurrence：按第一次看到规则回放。
            occurrences: {},
            ...(selected.timeLimits === undefined ? {} : { limits: selected.timeLimits }),
          },
          input.signal === undefined ? {} : { signal: input.signal },
        ),
          DEBUG_REDACTION_OPEN,
        ),
      )
    }
  }

  return {
    ok: true,
    document: renderDebug(sections, input.maxChars ?? DEBUG_LIMITS.maxChars),
  }
}
