/**
 * 启停与依赖语义（#118，#76 / #78 裁决）：纯函数，无 IO、无宿主依赖，壳与工坊共用。
 *
 * 分两层，不混在一起：
 * - 开关意愿（本文件 resolveStartup）：声明 + 预设 + 用户意愿 → 每项启 / 停与原因。
 *   必启、用户明确开启、跟随默认且默认开启作为起点，沿 requires 拉起共享依赖；
 *   显式关闭与预设排除的项不被悄悄拉起；usesIfActive 不拉起也不摘除。
 * - 本轮挂载（plan.ts planTurn）：在开关意愿之上再查本轮触发、授权、互斥与
 *   requires 落选摘除（不补位、不改意愿）。
 */
import { ERROR_CODES } from './constants.ts'
import type { ErrorCode } from './constants.ts'
import type { PanelFieldSpec } from './reads.ts'
import { resolvePanelValue } from './reads.ts'
import type { ModuleManifest } from './types.ts'

export const MODULE_INTENTS = ['on', 'off', 'default'] as const
/** 用户意愿三态：开 / 关 / 跟随默认。 */
export type ModuleIntent = (typeof MODULE_INTENTS)[number]

export type ModuleStartup =
  | { readonly mode: 'required' }
  | { readonly mode: 'optional'; readonly defaultEnabled: boolean }

/** 参与启停判定的最小模块形状。 */
export interface StartupModule {
  readonly id: string
  readonly requires?: readonly string[]
  readonly usesIfActive?: readonly string[]
  readonly group?: string
  readonly startup?: ModuleStartup
  readonly enabledBy?: string
  readonly conflictGroup?: string
}

/** 只读面板视图（#78 ModuleView）：不含 instanceId / implementationId。 */
export interface ModuleView {
  readonly moduleId: string
  readonly requested: ModuleIntent
  readonly effective: boolean
  readonly reasons: readonly string[]
  readonly dependents: readonly string[]
}

/** 只读设置视图（#78 SettingsView）：source 只有 user / default。 */
export interface SettingsView {
  readonly fieldRef: string
  readonly fieldSchema: PanelFieldSpec
  readonly defaultValue: unknown
  readonly effectiveValue: unknown
  readonly source: 'user' | 'default'
  readonly editable: boolean
  /** 仅 credential 字段（#124）：是否已配置。值永不回显。 */
  readonly credentialConfigured?: boolean
}

export type StartupReason =
  | 'required'
  | 'user_on'
  | 'default_on'
  | 'pulled'
  | 'user_off'
  | 'default_off'
  | 'preset_excluded'
  | 'dep_blocked'

export interface StartupDecision {
  readonly moduleId: string
  /** 用户（或同组共用）意愿；被自动拉起时仍为 'default'，不冒充用户明确开启。 */
  readonly requested: ModuleIntent
  /** 合成后的启用意愿（不含本轮触发与授权）。 */
  readonly effective: boolean
  readonly reason: StartupReason
  readonly reasons: readonly string[]
  /** 声明 requires 依赖它的模块（直接依赖方，码点升序）。 */
  readonly dependents: readonly string[]
  /** 当前合成后启用、且仍声明 requires 它的模块（码点升序）。 */
  readonly neededBy: readonly string[]
}

export interface StartupPreset {
  /** 预设矩阵选中的模块 id；null 或省略表示不按矩阵裁剪。 */
  readonly selected?: readonly string[] | null
  /** 不占预设名额、按独立开关判定的豁免模块 id。 */
  readonly exempt?: readonly string[]
}

export interface ResolveStartupInput {
  readonly modules: readonly StartupModule[]
  readonly defaults?: Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown>
  readonly intent?:
    | Readonly<Record<string, ModuleIntent | boolean | undefined>>
    | ReadonlyMap<string, ModuleIntent | boolean | undefined>
  readonly preset?: StartupPreset
}

export interface StartupChangePreview {
  readonly blocked: boolean
  readonly blockedPath: readonly string[]
  readonly blockedPaths: readonly (readonly string[])[]
  readonly needsConfirm: boolean
  readonly needsConsent: boolean
  readonly enabled: readonly string[]
  readonly disabled: readonly string[]
  readonly cascadeDisabled: readonly string[]
  readonly kept: readonly {
    readonly moduleId: string
    readonly neededBy: readonly string[]
    readonly text: string
  }[]
  readonly consentNeeded: readonly string[]
  /** 靠开关意愿 consent 打不开的预设排除依赖（须先调整预设或豁免）。 */
  readonly presetBlocked: readonly string[]
  /** 本次请求开启（intent='on'）但在候选计算后仍未启用的模块（例如受 presetBlocked 阻塞）。 */
  readonly unresolvedTargets: readonly string[]
  /** 确认时要显式写入的意愿（moduleId → intent）。只含用户改的项与已同意的项，不含自动拉起。 */
  readonly explicitChanges: Readonly<Record<string, ModuleIntent>>
  readonly reasons: readonly string[]
  readonly text: string
  readonly before: readonly StartupDecision[]
  readonly after: readonly StartupDecision[]
}

export interface PreviewStartupInput extends ResolveStartupInput {
  /** moduleId → 目标意愿（模块或组内任一成员，同组会一起展开）。 */
  readonly changes: Readonly<Record<string, ModuleIntent | boolean>>
  /** 用户对「开启前需先同意改意愿的依赖」给出的明确同意（moduleId → intent）。 */
  readonly consent?: Readonly<Record<string, ModuleIntent | boolean>>
}

export interface StartupGraphOptions {
  readonly defaults?: Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown>
  readonly panelFile?: string
  readonly moduleFiles?: Readonly<Record<string, string>>
  readonly defaultModuleFile?: string
}

export interface StartupGraphIssue {
  readonly code: ErrorCode
  readonly field: string
  readonly file?: string
  readonly moduleIds: readonly string[]
  readonly message: string
  readonly remedy: string
}

export interface SettingsViewsInput {
  readonly packId: string
  readonly specs: Readonly<Record<string, PanelFieldSpec>>
  readonly storedPanel?: Readonly<Record<string, unknown>>
  readonly defaults?: Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown>
  readonly explicitModules?: Readonly<Record<string, boolean | undefined>>
  readonly effectiveModules?: Readonly<Record<string, boolean | undefined>>
  readonly editable?: boolean
  /** credential 面板键 → 是否已配置（#124）：视图只渲染配置状态，不回显值。 */
  readonly credentialConfigured?: Readonly<Record<string, boolean>>
}

/** 码点比较，不用 localeCompare（与 plan.ts 同一约定：Node 与浏览器顺序一致）。 */
const compareId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const lookup = (
  source: Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown> | undefined,
  key: string,
): unknown => {
  if (source === undefined) return undefined
  if (source instanceof Map) return source.get(key)
  const record = source as Readonly<Record<string, unknown>>
  return Object.hasOwn(record, key) ? record[key] : undefined
}

export function normalizeIntent(value: unknown): ModuleIntent {
  if (value === true || value === 'on') return 'on'
  if (value === false || value === 'off') return 'off'
  return 'default'
}

/** 模块在设置档里持久化开关意愿的面板键：enabledBy 优先，否则 <模块 id>.enabled（壳与 schema 共用）。 */
export function switchKeyOf(module: Pick<StartupModule, 'id' | 'enabledBy'>): string {
  return module.enabledBy ?? `${module.id}.enabled`
}

/**
 * 把「同组（group）」与「共用同一面板开关键（enabledBy）」两种关联合并成等价类（并查集）。
 * 一个模块的开关意愿改动必须传播到整个等价类，保证预览与持久化、同组意愿一致。
 */
function buildSwitchClasses(modules: readonly StartupModule[]): Map<string, string[]> {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let root = x
    while (parent.get(root) !== root) root = parent.get(root) as string
    let cur = x
    while (cur !== root) {
      const next = parent.get(cur) as string
      parent.set(cur, root)
      cur = next
    }
    return root
  }
  const union = (a: string, b: string): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    // 码点较小者作根，保证组件代表稳定。
    if (compareId(ra, rb) < 0) parent.set(rb, ra)
    else parent.set(ra, rb)
  }

  const seenIds: string[] = []
  const bySwitchKey = new Map<string, string>()
  const byGroup = new Map<string, string>()
  for (const module of modules) {
    if (parent.has(module.id)) continue
    seenIds.push(module.id)
    parent.set(module.id, module.id)
    const sk = switchKeyOf(module)
    const prevSk = bySwitchKey.get(sk)
    if (prevSk === undefined) bySwitchKey.set(sk, module.id)
    else union(module.id, prevSk)
    if (module.group !== undefined && module.group !== '') {
      const prevG = byGroup.get(module.group)
      if (prevG === undefined) byGroup.set(module.group, module.id)
      else union(module.id, prevG)
    }
  }

  const classes = new Map<string, string[]>()
  for (const id of seenIds) {
    const root = find(id)
    const list = classes.get(root) ?? []
    list.push(id)
    classes.set(root, list)
  }
  // 返回 moduleId → 所属等价类全部 moduleId（升序）。
  const result = new Map<string, string[]>()
  for (const members of classes.values()) {
    members.sort(compareId)
    for (const id of members) result.set(id, members)
  }
  return result
}

function moduleDefaultOn(module: StartupModule, defaults: ResolveStartupInput['defaults']): boolean {
  if (module.startup?.mode === 'required') return true
  if (module.startup?.mode === 'optional') return module.startup.defaultEnabled !== false
  if (module.enabledBy !== undefined) {
    const value = lookup(defaults, module.enabledBy)
    return typeof value === 'boolean' ? value : true
  }
  return true
}

/** 依赖未满足时拒绝的模块 id 集合：沿 requires 与 group 同组成员一起传播到闭包。 */
function computeCannotEnable(
  modules: readonly StartupModule[],
  byId: ReadonlyMap<string, StartupModule>,
  baseReason: ReadonlyMap<string, StartupReason>,
  groupMembers: ReadonlyMap<string, readonly StartupModule[]>,
): Set<string> {
  const cannot = new Set<string>()
  for (const module of modules) {
    const reason = baseReason.get(module.id)
    if (reason === 'user_off' || reason === 'preset_excluded') cannot.add(module.id)
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const module of modules) {
      if (!cannot.has(module.id)) {
        for (const dep of module.requires ?? []) {
          if (byId.has(dep) && cannot.has(dep)) {
            cannot.add(module.id)
            changed = true
            break
          }
        }
      }
      // 同组任一成员无法启用时，整组不能脱离它单独开启。
      if (cannot.has(module.id) && module.group !== undefined) {
        for (const sibling of groupMembers.get(module.group) ?? []) {
          if (!cannot.has(sibling.id)) {
            cannot.add(sibling.id)
            changed = true
          }
        }
      }
    }
  }
  return cannot
}

/**
 * 开关意愿纯函数：声明 + 预设 + 用户意愿 → 每项开 / 关与原因。
 * 输出按 moduleId 码点升序，同输入同输出；不写盘、不改入参。
 */
export function resolveStartup(input: ResolveStartupInput): StartupDecision[] {
  const byId = new Map<string, StartupModule>()
  for (const module of input.modules) {
    if (!byId.has(module.id)) byId.set(module.id, module)
  }
  const unique = [...byId.values()]

  // 同组共用一份意愿：取组内（按 moduleId 码点序）第一个非默认显式意愿；全默认则跟随默认。
  const groupIntent = new Map<string, ModuleIntent>()
  const groupMembers = new Map<string, StartupModule[]>()
  for (const module of unique) {
    if (module.group === undefined) continue
    const list = groupMembers.get(module.group) ?? []
    list.push(module)
    groupMembers.set(module.group, list)
  }
  for (const list of groupMembers.values()) {
    list.sort((a, b) => compareId(a.id, b.id))
  }
  for (const [group, list] of groupMembers) {
    let chosen: ModuleIntent = 'default'
    for (const member of list) {
      const raw = normalizeIntent(lookup(input.intent, member.id))
      if (raw !== 'default') {
        chosen = raw
        break
      }
    }
    groupIntent.set(group, chosen)
  }

  const presetList = input.preset?.selected
  const presetSelected = Array.isArray(presetList) ? new Set(presetList) : null
  const presetExempt = new Set(input.preset?.exempt ?? [])

  const requestedOf = (module: StartupModule): ModuleIntent =>
    module.group !== undefined
      ? (groupIntent.get(module.group) ?? 'default')
      : normalizeIntent(lookup(input.intent, module.id))

  const presetExcluded = (module: StartupModule): boolean =>
    module.startup?.mode !== 'required' &&
    presetSelected !== null &&
    !presetSelected.has(module.id) &&
    !presetExempt.has(module.id)

  const baseOn = new Map<string, boolean>()
  const baseReason = new Map<string, StartupReason>()
  const requestedMap = new Map<string, ModuleIntent>()
  for (const module of unique) {
    const requested = requestedOf(module)
    requestedMap.set(module.id, requested)
    if (module.startup?.mode === 'required') {
      baseOn.set(module.id, true)
      baseReason.set(module.id, 'required')
      continue
    }
    if (presetExcluded(module)) {
      baseOn.set(module.id, false)
      baseReason.set(module.id, 'preset_excluded')
      continue
    }
    if (requested === 'on') {
      baseOn.set(module.id, true)
      baseReason.set(module.id, 'user_on')
      continue
    }
    if (requested === 'off') {
      baseOn.set(module.id, false)
      baseReason.set(module.id, 'user_off')
      continue
    }
    // 预设矩阵选中的非豁免模块：默认由矩阵选中决定（与 selectModules 一致，面板 default 只用于 custom 与豁免模块）。
    const inMatrixOnly =
      presetSelected !== null && presetSelected.has(module.id) && !presetExempt.has(module.id)
    const def = inMatrixOnly ? true : moduleDefaultOn(module, input.defaults)
    baseOn.set(module.id, def)
    baseReason.set(module.id, def ? 'default_on' : 'default_off')
  }

  const cannotEnable = computeCannotEnable(unique, byId, baseReason, groupMembers)
  const active = new Set<string>()
  const queue: string[] = []
  const activateWithGroup = (id: string): void => {
    if (!byId.has(id) || cannotEnable.has(id) || active.has(id)) return
    active.add(id)
    queue.push(id)
    // 组同开同关：一个成员被启用时，整个同组成员一起进 active（它们的 requires 也会在队列里继续传递）。
    const group = byId.get(id)?.group
    if (group !== undefined) {
      for (const sibling of groupMembers.get(group) ?? []) activateWithGroup(sibling.id)
    }
  }
  for (const module of unique) {
    if (!cannotEnable.has(module.id) && baseOn.get(module.id) === true) {
      activateWithGroup(module.id)
    }
  }
  // 沿 requires 拉起依赖（向上闭包）：active 中每项的每个 requires 都在 active 中，自洽且最小。
  while (queue.length > 0) {
    const id = queue.shift() as string
    const module = byId.get(id)
    for (const dep of module?.requires ?? []) {
      activateWithGroup(dep)
    }
  }

  const decisionMap = new Map<string, StartupDecision>()
  const sorted = [...unique].sort((a, b) => compareId(a.id, b.id))
  for (const module of sorted) {
    const effective = active.has(module.id) && !cannotEnable.has(module.id)
    const base = baseReason.get(module.id) ?? 'default_off'
    const dependents = unique
      .filter((other) => (other.requires ?? []).includes(module.id))
      .map((other) => other.id)
      .sort(compareId)
    const neededBy = dependents.filter((id) => active.has(id) && !cannotEnable.has(id))

    let reason: StartupReason
    if (!effective) {
      reason = base === 'user_off' || base === 'preset_excluded'
        ? base
        : cannotEnable.has(module.id)
          ? 'dep_blocked'
          : 'default_off'
    } else if (base === 'required' || base === 'user_on' || base === 'default_on') {
      reason = base
    } else {
      reason = 'pulled'
    }

    let reasons: string[]
    switch (reason) {
      case 'required':
        reasons = ['必启模块，不能单独关闭']
        break
      case 'user_on':
        reasons = ['用户明确开启']
        break
      case 'default_on':
        reasons = ['跟随默认开启']
        break
      case 'pulled':
        reasons = neededBy.length > 0
          ? [`被依赖自动拉起：${neededBy.join('、')}`, `${neededBy.join('、')} 仍在使用它`]
          : ['随同启停组或依赖自动拉起']
        break
      case 'user_off':
        reasons = ['用户明确关闭']
        break
      case 'default_off':
        reasons = ['跟随默认关闭']
        break
      case 'preset_excluded':
        reasons = ['当前预设未选中该模块']
        break
      case 'dep_blocked': {
        const missing = (module.requires ?? []).filter(
          (dep) => byId.has(dep) && !(active.has(dep) && !cannotEnable.has(dep)),
        )
        reasons = [
          `依赖未启用而停用：${missing.length > 0 ? missing.join('、') : '（依赖链中的关闭项）'}`,
          module.startup?.mode === 'required'
            ? '必启模块因依赖未开启而未生效：需先征得同意并开启依赖'
            : '需先开启上述依赖模块；可用预览查看需要确认的项目',
        ]
        break
      }
    }

    decisionMap.set(module.id, {
      moduleId: module.id,
      requested: requestedMap.get(module.id) ?? 'default',
      effective,
      reason,
      reasons,
      dependents,
      neededBy,
    })
  }

  return sorted.map((module) => decisionMap.get(module.id) as StartupDecision)
}

/**
 * 开关变更预览（#76）：用原意愿与候选意愿各算一次。
 * - 必启链受阻（含目标本身是必启模块）→ blocked=true，after 与 before 完全相同；
 * - 可选连带停用或开启需同意改依赖意愿 → needsConfirm=true，列出清单，取消不写盘；
 * - explicitChanges 只列目标改动与已明确同意的项，自动拉起的依赖不写入显式意愿。
 */
export function previewStartupChange(input: PreviewStartupInput): StartupChangePreview {
  const byId = new Map<string, StartupModule>()
  for (const module of input.modules) {
    if (!byId.has(module.id)) byId.set(module.id, module)
  }

  const baseIntent: Record<string, ModuleIntent> = {}
  for (const module of byId.values()) {
    baseIntent[module.id] = normalizeIntent(lookup(input.intent, module.id))
  }

  // 等价类（同组 ∪ 同一持久化开关键）展开：预览、consent 与最终落盘键集合完全同源。
  const classes = buildSwitchClasses([...byId.values()])
  const expandByClass = (raw: Record<string, ModuleIntent>): Record<string, ModuleIntent> => {
    const out: Record<string, ModuleIntent> = {}
    for (const key of Object.keys(raw).sort(compareId)) {
      const value = normalizeIntent(raw[key])
      for (const id of classes.get(key) ?? [key]) {
        if (byId.has(id)) out[id] = value
      }
    }
    return out
  }

  const rawChanges: Record<string, ModuleIntent> = {}
  for (const key of Object.keys(input.changes).sort(compareId)) {
    rawChanges[key] = normalizeIntent(input.changes[key])
  }
  const expanded = expandByClass(rawChanges)
  const targetIds = Object.keys(expanded).sort(compareId)

  const rawConsent: Record<string, ModuleIntent> = {}
  for (const key of Object.keys(input.consent ?? {}).sort(compareId)) {
    rawConsent[key] = normalizeIntent(input.consent?.[key])
  }
  const consentInput = expandByClass(rawConsent)

  const intentWithoutConsent = { ...baseIntent, ...expanded }
  const before = resolveStartup({ ...input, intent: baseIntent })
  const beforeById = new Map(before.map((row) => [row.moduleId, row] as const))
  const withoutConsent = resolveStartup({ ...input, intent: intentWithoutConsent })
  const withoutById = new Map(withoutConsent.map((row) => [row.moduleId, row] as const))

  const afterWithConsent = resolveStartup({
    ...input,
    intent: { ...intentWithoutConsent, ...consentInput },
  })
  const afterById = new Map(afterWithConsent.map((row) => [row.moduleId, row] as const))

  // 开启前仍需处理的事项按「施加已给 consent 后的状态」判定：
  // - user_off 依赖穿过多层关闭链继续找全（进 consentNeeded），并把它也加进队列继续往上游找；
  // - preset_excluded 依赖放进 presetBlocked（不能靠 consent 打开），不穿过去误拉它的内部依赖。
  const consentSet = new Set<string>()
  const presetBlockedSet = new Set<string>()
  for (const id of targetIds) {
    if (expanded[id] !== 'on' || afterById.get(id)?.effective !== false) continue
    const seen = new Set<string>([id])
    const queue = [id]
    while (queue.length > 0) {
      const current = queue.shift() as string
      const currentModule = byId.get(current)
      for (const dep of currentModule?.requires ?? []) {
        if (!byId.has(dep) || seen.has(dep)) continue
        seen.add(dep)
        const depDecision = afterById.get(dep)
        if (depDecision?.reason === 'preset_excluded') {
          presetBlockedSet.add(dep)
          continue
        }
        if (depDecision?.reason === 'user_off') consentSet.add(dep)
        if (depDecision?.effective === false) queue.push(dep)
      }
    }
  }
  const consentNeeded = [...consentSet].sort(compareId)
  const presetBlocked = [...presetBlockedSet].sort(compareId)
  const unresolvedTargets = targetIds
    .filter((id) => expanded[id] === 'on' && afterById.get(id)?.effective !== true)
    .sort(compareId)

  const enabled = [...byId.keys()]
    .filter((id) => beforeById.get(id)?.effective !== true && afterById.get(id)?.effective === true)
    .sort(compareId)
  const disabled = [...byId.keys()]
    .filter((id) => beforeById.get(id)?.effective === true && afterById.get(id)?.effective !== true)
    .sort(compareId)
  const targetSet = new Set(targetIds)
  const cascadeDisabled = disabled.filter((id) => !targetSet.has(id))
  const kept = [...byId.keys()]
    .sort(compareId)
    .filter((id) => {
      const after = afterById.get(id)
      return (
        beforeById.get(id)?.effective === true &&
        after?.effective === true &&
        after.reason === 'pulled' &&
        after.neededBy.length > 0
      )
    })
    .map((id) => {
      const neededBy = afterById.get(id)?.neededBy ?? []
      return { moduleId: id, neededBy: [...neededBy], text: `${neededBy.join('、')} 仍在使用它` }
    })

  // 必启链阻止单关：
  // - 终点是本次显式改意愿后将被关闭、且原本启用的模块（expanded[id] !== 'on'）；
  // - 从每个必启模块出发做 BFS 最短路径（线性 O(V+E)，不枚举组合，不做指数级路径保存）；
  // - 不限制「必启模块本身新变成停用」，原本已被其它依赖挡住的必启模块其链路同样受保护。
  const offTargets = new Set(
    targetIds.filter(
      (id) =>
        expanded[id] !== 'on' &&
        beforeById.get(id)?.effective === true &&
        withoutById.get(id)?.effective === false,
    ),
  )
  const pathMap = new Map<string, string[]>()
  for (const id of targetIds) {
    const module = byId.get(id)
    if (module?.startup?.mode === 'required' && expanded[id] === 'off') {
      pathMap.set(`self:${id}`, [id])
    }
  }
  const requiredModules = [...byId.values()]
    .filter((module) => module.startup?.mode === 'required')
    .map((module) => module.id)
    .sort(compareId)
  for (const root of requiredModules) {
    const visited = new Set<string>([root])
    const parent = new Map<string, string>()
    const queue = [root]
    let foundPath: string[] | undefined
    while (queue.length > 0) {
      const current = queue.shift() as string
      if (offTargets.has(current)) {
        const chain = [current]
        let cursor = current
        while (cursor !== root) {
          cursor = parent.get(cursor) as string
          chain.push(cursor)
        }
        chain.reverse()
        foundPath = chain
        break
      }
      for (const dep of (byId.get(current)?.requires ?? []).slice().sort(compareId)) {
        if (!byId.has(dep) || visited.has(dep)) continue
        visited.add(dep)
        parent.set(dep, current)
        queue.push(dep)
      }
    }
    if (foundPath !== undefined) pathMap.set(root, foundPath)
  }
  const blockedPaths = [...pathMap.values()]
  const blocked = blockedPaths.length > 0
  const blockedPath = blockedPaths[0] ?? []

  const explicitChanges: Record<string, ModuleIntent> = {}
  for (const id of Object.keys(expanded).sort(compareId)) explicitChanges[id] = expanded[id] as ModuleIntent
  for (const id of Object.keys(consentInput).sort(compareId)) explicitChanges[id] = consentInput[id] as ModuleIntent

  const after = blocked ? before : afterWithConsent
  const needsConfirm = !blocked && (consentNeeded.length > 0 || cascadeDisabled.length > 0)
  const needsConsent = !blocked && consentNeeded.length > 0

  const reasons: string[] = []
  for (const id of [...new Set([...enabled, ...disabled, ...kept.map((k) => k.moduleId)])].sort(compareId)) {
    const decision = afterById.get(id)
    if (decision !== undefined) reasons.push(`${id}：${decision.reasons.join('；')}`)
  }

  let text: string
  if (blocked) {
    text = `必启链阻止单关：${blockedPaths.map((p) => p.join(' → ')).join('；')}，任何一项都不变`
  } else {
    const parts: string[] = []
    if (enabled.length > 0) parts.push(`启用：${enabled.join('、')}`)
    if (disabled.length > 0) parts.push(`停用：${disabled.join('、')}`)
    if (cascadeDisabled.length > 0) parts.push(`连带停用（需确认）：${cascadeDisabled.join('、')}`)
    if (needsConsent) parts.push(`开启前需征得同意并改为开启：${consentNeeded.join('、')}`)
    if (presetBlocked.length > 0) {
      parts.push(
        `预设未选中的依赖无法靠开关意愿打开：${presetBlocked.join('、')}${unresolvedTargets.length > 0 ? `（开启后仍不生效：${unresolvedTargets.join('、')}；请先切换预设或调整豁免）` : ''}`,
      )
    }
    if (kept.length > 0) parts.push(`保留：${kept.map((k) => `${k.moduleId}（${k.text}）`).join('、')}`)
    text = parts.length > 0 ? parts.join('；') : '无改动'
  }

  return {
    blocked,
    blockedPath: [...blockedPath],
    blockedPaths: blockedPaths.map((p) => [...p]),
    needsConfirm,
    needsConsent,
    enabled: blocked ? [] : enabled,
    disabled: blocked ? [] : disabled,
    cascadeDisabled: blocked ? [] : cascadeDisabled,
    kept: blocked ? [] : kept,
    consentNeeded: blocked ? [] : consentNeeded,
    presetBlocked: blocked ? [] : presetBlocked,
    unresolvedTargets: blocked ? [] : unresolvedTargets,
    explicitChanges: blocked ? {} : explicitChanges,
    reasons,
    text,
    before,
    after,
  }
}

/**
 * 启停图校验（#118）：requires 与 usesIfActive 引用存在性、合并查环（含组缩点、自环、混合环）、
 * group 模式与默认值一致，以及互斥与强制同挂冲突双方。
 *
 * 纯 requires 且没有新字段时，保持原有 requires 缺失/环判定口径（错误码、字段、文案不变）。
 */
export function startupGraphIssues(
  modules: readonly StartupModule[],
  options: StartupGraphOptions = {},
): StartupGraphIssue[] {
  const issues: StartupGraphIssue[] = []
  const byId = new Map<string, StartupModule>()
  const moduleFile = (id: string): string | undefined =>
    options.moduleFiles?.[id] ?? options.defaultModuleFile
  for (const module of modules) {
    if (!byId.has(module.id)) byId.set(module.id, module)
  }

  // 1. 引用存在性（requires 与 usesIfActive 都必须在包内存在）。
  for (const module of modules) {
    for (const dep of module.requires ?? []) {
      if (!byId.has(dep)) {
        issues.push({
          code: ERROR_CODES.REQUIRES_MISSING,
          field: 'requires',
          ...(moduleFile(module.id) === undefined ? {} : { file: moduleFile(module.id) as string }),
          moduleIds: [module.id, dep],
          message: `模块 ${module.id} 依赖的模块不存在：${dep}`,
          remedy: `把 requires 里的 ${dep} 改成本包已有模块 id，或在本包补上模块 ${dep}；不需要时删除该依赖。`,
        })
      }
    }
    for (const dep of module.usesIfActive ?? []) {
      if (!byId.has(dep)) {
        issues.push({
          code: ERROR_CODES.REQUIRES_MISSING,
          field: 'usesIfActive',
          ...(moduleFile(module.id) === undefined ? {} : { file: moduleFile(module.id) as string }),
          moduleIds: [module.id, dep],
          message: `模块 ${module.id} 弱关联（usesIfActive）的模块不存在：${dep}`,
          remedy: `把 usesIfActive 里的 ${dep} 改成本包已有模块 id，或在本包补上模块 ${dep}。`,
        })
      }
    }
  }

  // 2. 合并查环：
  // - 自环直接报（去掉组内边之前先查自环，避免组内自环被缩点吞掉）；
  // - 组内边先去掉，组缩成单点查组间环（同组多个成员与组外形成回路也能抓到）。
  interface Edge {
    readonly to: string
    readonly kind: 'requires' | 'usesIfActive'
  }
  const nodeKeyOf = (module: StartupModule): string =>
    module.group !== undefined && module.group !== '' ? `group:${module.group}` : `mod:${module.id}`
  const groupMembersOf = new Map<string, string[]>()
  for (const module of modules) {
    if (module.group !== undefined && module.group !== '') {
      const list = groupMembersOf.get(module.group) ?? []
      if (!list.includes(module.id)) list.push(module.id)
      groupMembersOf.set(module.group, list)
    }
  }

  const reportedSelf = new Set<string>()
  for (const module of modules) {
    const inRequires = (module.requires ?? []).includes(module.id)
    const inUses = (module.usesIfActive ?? []).includes(module.id)
    if ((inRequires || inUses) && !reportedSelf.has(module.id)) {
      reportedSelf.add(module.id)
      issues.push({
        code: ERROR_CODES.REQUIRES_CYCLE,
        field: inRequires ? 'requires' : 'usesIfActive',
        ...(moduleFile(module.id) === undefined ? {} : { file: moduleFile(module.id) as string }),
        moduleIds: [module.id],
        message: `模块依赖成环：${module.id} → ${module.id}${inUses && !inRequires ? '（含弱关联 usesIfActive）' : ''}`,
        remedy: `删除模块 ${module.id} 指向自己的依赖或弱关联。`,
      })
    }
  }

  const adjacency = new Map<string, Edge[]>()
  const nodeOrder: string[] = []
  const ensureNode = (key: string): void => {
    if (!adjacency.has(key)) {
      adjacency.set(key, [])
      nodeOrder.push(key)
    }
  }
  for (const module of modules) {
    const from = nodeKeyOf(module)
    ensureNode(from)
    const pushEdges = (deps: readonly string[], kind: 'requires' | 'usesIfActive'): void => {
      for (const dep of deps) {
        const target = byId.get(dep)
        if (target === undefined) continue
        const to = nodeKeyOf(target)
        if (to === from) continue // 自环上面已报，组内边去掉
        ensureNode(to)
        const list = adjacency.get(from) as Edge[]
        if (!list.some((e) => e.to === to)) list.push({ to, kind })
      }
    }
    pushEdges(module.requires ?? [], 'requires')
    pushEdges(module.usesIfActive ?? [], 'usesIfActive')
  }

  const reportedCycles = new Set<string>()
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const visit = (key: string): void => {
    const seen = state.get(key)
    if (seen === 'done') return
    if (seen === 'visiting') {
      const at = stack.lastIndexOf(key)
      const cycleKeys = stack.slice(at)
      const signature = [...new Set(cycleKeys)].sort().join(' ')
      if (reportedCycles.has(signature)) return
      reportedCycles.add(signature)

      const closed = [...cycleKeys, cycleKeys[0] as string]
      const labels = closed.map((k) => {
        if (k.startsWith('group:')) {
          const name = k.slice('group:'.length)
          const members = groupMembersOf.get(name) ?? []
          return `组 ${name}（${members.join('、')}）`
        }
        return k.slice('mod:'.length)
      })
      const moduleIds = modules
        .filter((m) => cycleKeys.includes(nodeKeyOf(m)))
        .map((m) => m.id)
      const usesWeak = cycleKeys.some((a, index) => {
        const b = cycleKeys[(index + 1) % cycleKeys.length] as string
        return (adjacency.get(a) ?? []).some((edge) => edge.to === b && edge.kind === 'usesIfActive')
      })
      issues.push({
        code: ERROR_CODES.REQUIRES_CYCLE,
        field: usesWeak ? 'usesIfActive' : 'requires',
        ...(options.defaultModuleFile === undefined ? {} : { file: options.defaultModuleFile }),
        moduleIds,
        message: `模块依赖成环：${labels.join(' → ')}${usesWeak ? '（环上含弱关联 usesIfActive）' : ''}`,
        remedy: `调整 ${moduleIds.join('、')} 之间的 requires / usesIfActive（以及所在 group），打断上述环路。`,
      })
      return
    }
    state.set(key, 'visiting')
    stack.push(key)
    for (const edge of adjacency.get(key) ?? []) visit(edge.to)
    stack.pop()
    state.set(key, 'done')
  }
  for (const key of nodeOrder) visit(key)

  // 3. group：同组启动模式与默认值一致。
  for (const [group, memberIds] of groupMembersOf) {
    const members = memberIds.map((id) => byId.get(id)).filter((m): m is StartupModule => m !== undefined)
    if (members.length === 0) continue
    const describe = (m: StartupModule): string => {
      const mode = m.startup?.mode ?? 'optional'
      const def = mode === 'required' ? '必启' : `默认${moduleDefaultOn(m, options.defaults) ? '开' : '关'}`
      return `${m.id}（${mode === 'required' ? '必启' : '可选'}，${def}）`
    }
    const firstMode = members[0]?.startup?.mode ?? 'optional'
    const firstDef = moduleDefaultOn(members[0] as StartupModule, options.defaults)
    const inconsistent = members.some((m) => {
      const mode = m.startup?.mode ?? 'optional'
      if (mode !== firstMode) return true
      return mode === 'optional' && moduleDefaultOn(m, options.defaults) !== firstDef
    })
    if (inconsistent) {
      const ids = members.map((m) => m.id)
      issues.push({
        code: ERROR_CODES.GROUP_CONFLICT,
        field: 'group',
        ...(moduleFile(ids[0] as string) === undefined
          ? {}
          : { file: moduleFile(ids[0] as string) as string }),
        moduleIds: ids,
        message: `同启停组 ${group} 的启动模式与默认值必须一致，现在不一致：${members.map(describe).join('、')}`,
        remedy: `把同组（group: ${group}）各模块的 startup.mode 与 defaultEnabled 改成一致，或取消 group 声明。`,
      })
    }
  }

  // 4. 冲突双方：同组内互斥（group 同开同关 vs conflictGroup 每轮只挂一个），
  //    以及 requires 强制同挂链上的互斥。
  const reportedPairs = new Set<string>()
  const pushConflictPair = (a: string, b: string, reason: string, groupField: string): void => {
    const pair = [a, b].sort(compareId)
    const key = pair.join(' ')
    if (reportedPairs.has(key)) return
    reportedPairs.add(key)
    issues.push({
      code: ERROR_CODES.GROUP_CONFLICT,
      field: groupField,
      ...(moduleFile(pair[0] as string) === undefined
        ? {}
        : { file: moduleFile(pair[0] as string) as string }),
      moduleIds: pair,
      message: reason.replace('{A}', pair[0] as string).replace('{B}', pair[1] as string),
      remedy: `调整模块 ${pair.join('、')} 的 group、conflictGroup 或 requires：互斥模块不能同开同挂，强制同挂模块也不能互斥。`,
    })
  }

  const byConflictGroup = new Map<string, StartupModule[]>()
  for (const module of modules) {
    if (module.conflictGroup === undefined) continue
    const list = byConflictGroup.get(module.conflictGroup) ?? []
    list.push(module)
    byConflictGroup.set(module.conflictGroup, list)
  }
  for (const [cg, list] of [...byConflictGroup.entries()].sort((a, b) => compareId(a[0], b[0]))) {
    // 同 group 同 conflictGroup
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i] as StartupModule
      for (let j = i + 1; j < list.length; j += 1) {
        const b = list[j] as StartupModule
        if (a.group !== undefined && a.group === b.group) {
          pushConflictPair(
            a.id,
            b.id,
            `同启停组 ${a.group} 内的模块 {A} 与 {B} 同属冲突组 ${cg}（互斥）：一个要求同开同关，一个要求每轮只挂一个`,
            'group',
          )
        }
      }
    }
    // requires 强制同挂链互斥：沿 requires 可达的模块若在同一 conflictGroup，即冲突双方。
    for (const start of list) {
      const seen = new Set<string>([start.id])
      const queue = [start.id]
      while (queue.length > 0) {
        const cur = queue.shift() as string
        for (const dep of byId.get(cur)?.requires ?? []) {
          if (!byId.has(dep) || seen.has(dep)) continue
          seen.add(dep)
          queue.push(dep)
          const target = byId.get(dep) as StartupModule
          if (target.conflictGroup === cg && dep !== start.id) {
            pushConflictPair(
              start.id,
              dep,
              `模块 {A} 与 {B} 同处冲突组 ${cg}（互斥），但存在 requires 强制同挂链：${start.id} → ${dep}`,
              'requires',
            )
          }
        }
      }
    }
  }

  return issues
}

/** ModuleView 只读视图构造（顺序与输入决策一致，reasons/dependents 复制数组）。 */
export function moduleViewsOf(decisions: readonly StartupDecision[]): ModuleView[] {
  return decisions.map((decision) => ({
    moduleId: decision.moduleId,
    requested: decision.requested,
    effective: decision.effective,
    reasons: [...decision.reasons],
    dependents: [...decision.dependents],
  }))
}

/** SettingsView 只读视图构造：模块开关键看 explicitModules/effectiveModules，普通字段看 storedPanel。 */
export function settingsViewsOf(input: SettingsViewsInput): SettingsView[] {
  const out: SettingsView[] = []
  for (const key of Object.keys(input.specs).sort(compareId)) {
    const spec = input.specs[key] as PanelFieldSpec
    const defaultValue = lookup(input.defaults, key) ?? spec.default
    let source: 'user' | 'default'
    let effectiveValue: unknown
    // 凭据字段（#124）：视图只给「是否已配置」，永不回显值。
    if (spec.type === 'credential') {
      const configured = input.credentialConfigured?.[key] === true
      out.push({
        fieldRef: `${input.packId}/${key}`,
        fieldSchema: { ...spec },
        defaultValue: null,
        effectiveValue: null,
        source: configured ? 'user' : 'default',
        editable: input.editable ?? true,
        credentialConfigured: configured,
      })
      continue
    }
    if (
      (input.explicitModules !== undefined && Object.hasOwn(input.explicitModules, key)) ||
      (input.effectiveModules !== undefined && Object.hasOwn(input.effectiveModules, key))
    ) {
      const explicit = input.explicitModules?.[key]
      source = typeof explicit === 'boolean' ? 'user' : 'default'
      const effective = input.effectiveModules?.[key]
      effectiveValue = typeof effective === 'boolean' ? effective : (explicit ?? defaultValue)
    } else {
      const resolved = resolvePanelValue(key, spec, input.storedPanel ?? {})
      source = resolved.usedDefault ? 'default' : 'user'
      effectiveValue = resolved.value
    }
    out.push({
      fieldRef: `${input.packId}/${key}`,
      fieldSchema: { ...spec },
      defaultValue,
      effectiveValue,
      source,
      editable: input.editable ?? true,
    })
  }
  return out
}

/**
 * 弱关联作者提示（工坊 validate / 调试共用）：usesIfActive 缺失时不摘除、不拉起。
 * 只有声明了 usesIfActive 的模块才产生提示，避免给无关包刷屏。
 */
export function startupAuthorHints(
  modules: readonly StartupModule[],
  activeIds?: ReadonlySet<string>,
): string[] {
  const hints: string[] = []
  for (const module of modules) {
    for (const dep of module.usesIfActive ?? []) {
      if (activeIds !== undefined && !activeIds.has(dep)) {
        hints.push(
          `模块 ${module.id} 弱关联（usesIfActive）${dep}：对方本轮未挂载，${module.id} 照常挂载，不会自动拉起或挽留 ${dep}。`,
        )
      } else {
        hints.push(
          `模块 ${module.id} 弱关联（usesIfActive）${dep}：仅在 ${dep} 本轮已挂载时配合；${dep} 不在时 ${module.id} 照常挂载，不自动拉起、不摘除 ${module.id}。`,
        )
      }
    }
  }
  return hints
}

/** 工具类型锚点：ModuleManifest 与本模块 StartupModule 兼容。 */
export type ModuleManifestStartupCompatible = Pick<
  ModuleManifest,
  'id' | 'requires' | 'group' | 'startup' | 'enabledBy' | 'conflictGroup' | 'usesIfActive'
>
