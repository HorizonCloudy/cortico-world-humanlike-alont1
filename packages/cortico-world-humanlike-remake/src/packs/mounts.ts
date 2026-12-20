/**
 * 组合挂载（#61）：把组合档解析成一组「本次真正生效的包」。
 *
 * 每个槽位独立处理，互不连坐：
 * - 槽位先经 locatePack 解析（loader 里同 id 内置包优先、替换批准按包 id 判定），再静态校验；
 * - 一个包缺失、校验失败、超上限或被判为重复槽位，只让该槽位失败，别的包照常挂载；
 * - 冲突裁决在共享包里（humanlike-playbook-schema/composition.ts），壳只提供各包声明的事实
 *   并执行裁决结果：被判不挂载的模块从生效包里过滤掉，不进入任何入口。
 *
 * 生效包是原包对象的浅拷贝，只替换 modules：所有既有入口（面板、exec、状态目录…）
 * 继续从 pack.modules 读，自然看到过滤后的集合，不需要各自再判一次冲突。
 *
 * 上限归壳：模块数、提示词字节、存储字节在挂载时核；执行步骤、时间、内存增量、联网次数
 * 由 PackBudget 在调用期核。超限只降级该包，不影响别的包。
 */
import { readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import type {
  CompositionDocument,
  CompositionModuleVerdict,
  CompositionResolution,
  ImplementationInfo,
  ModuleClaims,
  ModuleManifest,
  PackClaims,
} from 'humanlike-playbook-schema'
import {
  COMPOSITION_LIMITS,
  compositionLines,
  resolveComposition,
  utf8Length,
} from 'humanlike-playbook-schema'
import type { LoadedPack, PackLoadResult } from '../loader.ts'
import { loadPack } from '../loader.ts'
import { MODULE_REGISTRY } from '../registry.ts'
import { DATA_NAMESPACE } from '../identity.ts'

export type SlotRole = 'primary' | 'extension'

export type SlotStatus = 'mounted' | 'failed' | 'rejected' | 'disabled'

export interface DroppedModule {
  readonly id: string
  readonly reason: string
}

/** 一个槽位的结果；失败时没有 pack，原因留给面板与 list。 */
export interface MountSlot {
  readonly role: SlotRole
  readonly packId: string
  readonly status: SlotStatus
  readonly reason?: string
  /** 生效包（模块已按冲突裁决过滤）。 */
  readonly pack?: LoadedPack
  readonly droppedModules: readonly DroppedModule[]
}

export interface CompositionMountOptions {
  readonly dataDir: string
  readonly packsRoot: string
  readonly builtinPacksRoot?: string
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>
  readonly composition: CompositionDocument
}

/* ── 调用期预算 ─────────────────────────────────────────────────── */

/**
 * 一个包的调用期预算：执行步骤、耗时、联网次数、内存增量。
 *
 * 每次 exec 重置本调用计数；一旦超限就把该包标成 degraded（本次挂载代次内不再执行），
 * 并留下原因。判定是保守的近似：耗时与堆增量受运行时噪声影响，宁可早停一个包，
 * 也不拖垮整个进程。事件深度不在这里：它由事件总线的有效上限收窄。
 */
export class PackBudget {
  private steps = 0
  private networkCalls = 0;
  private execMs = 0;
  private degradedReason: string | undefined

  constructor(readonly packId: string) {}

  get degraded(): string | undefined {
    return this.degradedReason
  }

  /** 一次调用开始：重置本调用计数。 */
  beginCall(): void {
    this.steps = 0
    this.networkCalls = 0
    this.execMs = 0
  }

  /** 记一步；返回超限原因（同时把包标成降级）。 */
  noteStep(count = 1): string | undefined {
    this.steps += count
    if (this.steps > COMPOSITION_LIMITS.maxExecSteps) {
      return this.degrade(`执行步骤超过壳上限 ${COMPOSITION_LIMITS.maxExecSteps}`)
    }
    return undefined
  }

  /** 一次联网；返回超限原因。 */
  noteNetwork(): string | undefined {
    this.networkCalls += 1
    if (this.networkCalls > COMPOSITION_LIMITS.maxNetworkCalls) {
      return this.degrade(`联网次数超过壳上限 ${COMPOSITION_LIMITS.maxNetworkCalls}`)
    }
    return undefined
  }

  /**
   * 一次调用结束：累计耗时与堆增量。
   * 堆增量只是近似（GC 时机不可控），超限时按最保守的方式降级该包。
   */
  endCall(elapsedMs: number, heapDeltaBytes: number): string | undefined {
    this.execMs += Math.max(0, elapsedMs)
    if (elapsedMs > COMPOSITION_LIMITS.maxExecMs) {
      return this.degrade(
        `本次调用耗时 ${Math.round(elapsedMs)}ms，超过壳上限 ${COMPOSITION_LIMITS.maxExecMs}ms`,
      )
    }
    const memoryMb = heapDeltaBytes / (1024 * 1024)
    if (memoryMb > COMPOSITION_LIMITS.maxMemoryMb) {
      return this.degrade(
        `本次调用堆增量约 ${memoryMb.toFixed(1)}MB，超过壳上限 ${COMPOSITION_LIMITS.maxMemoryMb}MB`,
      )
    }
    return undefined
  }

  private degrade(reason: string): string {
    this.degradedReason ??= reason
    return this.degradedReason
  }
}

/* ── 挂载集合 ───────────────────────────────────────────────────── */

export class MountedPacks {
  readonly slots: readonly MountSlot[]
  readonly resolution: CompositionResolution
  /** 挂载顺序里的生效包（primary 在前）。 */
  readonly mounted: readonly LoadedPack[]
  readonly primary: LoadedPack | undefined
  private readonly byPackId: ReadonlyMap<string, LoadedPack>
  private readonly byModuleId: ReadonlyMap<string, LoadedPack>
  private readonly byPanelId: ReadonlyMap<string, LoadedPack>
  private readonly budgets: ReadonlyMap<string, PackBudget>

  constructor(slots: readonly MountSlot[], resolution: CompositionResolution) {
    this.slots = slots
    this.resolution = resolution
    this.mounted = slots.flatMap((slot) => (slot.pack === undefined ? [] : [slot.pack]))
    this.primary = slots.find((slot) => slot.role === 'primary')?.pack
    this.byPackId = new Map(this.mounted.map((pack) => [pack.playbook.id, pack] as const))
    const byModuleId = new Map<string, LoadedPack>()
    const byPanelId = new Map<string, LoadedPack>()
    for (const pack of this.mounted) {
      for (const module of pack.modules) {
        byModuleId.set(module.id, pack)
        for (const panelId of panelIdsOf(module.id)) {
          if (!byPanelId.has(panelId)) byPanelId.set(panelId, pack)
        }
      }
    }
    this.byModuleId = byModuleId
    this.byPanelId = byPanelId
    this.budgets = new Map(this.mounted.map((pack) => [pack.playbook.id, new PackBudget(pack.playbook.id)]))
  }

  /** 挂载的包身份（顺序即挂载顺序）。 */
  identities(): Array<{ id: string; version: string }> {
    return this.mounted.map((pack) => ({ id: pack.playbook.id, version: pack.playbook.version }))
  }

  ids(): string[] {
    return this.mounted.map((pack) => pack.playbook.id)
  }

  byId(packId: string): LoadedPack | undefined {
    return this.byPackId.get(packId)
  }

  /** 模块属于哪个包：冲突裁决后模块 id 在挂载集合内唯一。 */
  byModule(moduleId: string): LoadedPack | undefined {
    return this.byModuleId.get(moduleId)
  }

  byPanel(panelId: string): LoadedPack | undefined {
    return this.byPanelId.get(panelId)
  }

  budgetOf(packId: string): PackBudget | undefined {
    return this.budgets.get(packId)
  }

  /** 失败/拒绝/停用槽位的一句话摘要（list、状态灯与面板共用）。 */
  failureLines(): string[] {
    return this.slots
      .filter((slot) => slot.status !== 'mounted')
      .map((slot) => `${slot.packId}（${slot.status}）：${slot.reason ?? '原因未知'}`)
  }

  /** 组合回执：挂载、未挂载、冲突与覆盖状态。 */
  lines(): string[] {
    const lines = compositionLines(this.resolution)
    for (const slot of this.slots) {
      if (slot.status === 'mounted' || slot.status === 'disabled') continue
      lines.push(`  槽位 ${slot.packId} 未挂载：${slot.reason ?? '原因未知'}`)
    }
    return lines
  }

  /** 主包结果：旧的单包入口（面板、旧导入器）继续读它，不另判一套。 */
  primaryResult(): PackLoadResult {
    const slot = this.slots.find((item) => item.role === 'primary')
    if (slot === undefined) {
      return { ok: false, reason: '组合里没有主包（primary 为空）', issues: [] }
    }
    if (slot.pack !== undefined) return { ok: true, pack: slot.pack }
    return { ok: false, reason: slot.reason ?? '主包未挂载', issues: [] }
  }
}

/** 模块声明的面板键（来自壳的登记表；未登记的测试模块没有面板）。 */
function panelIdsOf(moduleId: string): readonly string[] {
  const registration = MODULE_REGISTRY.get(moduleId)
  if (registration === undefined) return []
  return [
    ...(registration.panelId === undefined ? [] : [registration.panelId]),
    ...(registration.switchKey === undefined ? [] : [registration.switchKey]),
    ...(registration.panelKeys ?? []),
  ]
}

/** 一个包声明的事实：冲突裁决的唯一输入，不读包内文件。 */
export function claimsOf(pack: LoadedPack): PackClaims {
  return {
    id: pack.playbook.id,
    version: pack.playbook.version,
    modules: pack.modules.map((module) => ({
      id: module.id,
      toolIds: module.tools.map((tool) => tool.id),
      eventNames: eventNamesOf(module),
      panelIds: panelIdsOf(module.id),
      stateNames: (module.state ?? []).map((declaration) => declaration.name),
      promptKeys: [
        module.prompt,
        ...(module.reads ?? []),
        ...(module.enabledBy === undefined ? [] : [module.enabledBy]),
      ],
    })),
  }
}

function eventNamesOf(module: ModuleManifest): string[] {
  const events = module.events
  if (events === undefined) return []
  return [...events.emit.map((item) => item.name), ...events.on.map((item) => item.event)]
}

/* ── 上限核对 ───────────────────────────────────────────────────── */

export interface PackLimitViolation {
  readonly key: 'modules' | 'promptBytes' | 'storageBytes'
  readonly actual: number
  readonly limit: number
  readonly text: string
}

/** 数据目录里属于这个包的字节数（state/<包> 与 collections/<包>）；读不了按 0，不误伤挂载。 */
export function packStorageBytes(dataDir: string, packId: string): number {
  let total = 0
  const walk = (dir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      try {
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) total += statSync(full).size
      } catch {
        // 单个条目读不了不影响挂载判定：上限是保护，不是精确计费。
      }
    }
  }
  walk(join(dataDir, DATA_NAMESPACE, 'state', packId))
  walk(join(dataDir, DATA_NAMESPACE, 'collections', packId))
  return total
}

/** 一个包的提示词字节：各模块正文 + always + style（同一个文件只算一次）。 */
export function packPromptBytes(pack: LoadedPack): number {
  const paths = new Set<string>()
  for (const module of pack.modules) paths.add(module.prompt)
  if (pack.playbook.always !== undefined) paths.add(pack.playbook.always)
  if (pack.playbook.style !== undefined) paths.add(pack.playbook.style)
  let total = 0
  for (const path of paths) total += utf8Length(pack.files.get(path) ?? '')
  return total
}

/** 挂载时核的包内上限：模块数与提示词字节；存储字节需要数据目录。 */
export function packLimitViolations(
  pack: LoadedPack,
  options: { readonly dataDir?: string } = {},
): PackLimitViolation[] {
  const violations: PackLimitViolation[] = []
  if (pack.modules.length > COMPOSITION_LIMITS.maxModulesPerPack) {
    violations.push({
      key: 'modules',
      actual: pack.modules.length,
      limit: COMPOSITION_LIMITS.maxModulesPerPack,
      text: `模块数 ${pack.modules.length} 超过壳上限 ${COMPOSITION_LIMITS.maxModulesPerPack}`,
    })
  }
  const promptBytes = packPromptBytes(pack)
  if (promptBytes > COMPOSITION_LIMITS.maxPromptBytesPerPack) {
    violations.push({
      key: 'promptBytes',
      actual: promptBytes,
      limit: COMPOSITION_LIMITS.maxPromptBytesPerPack,
      text: `提示词 ${promptBytes} 字节超过壳上限 ${COMPOSITION_LIMITS.maxPromptBytesPerPack}`,
    })
  }
  if (options.dataDir !== undefined) {
    const storage = packStorageBytes(options.dataDir, pack.playbook.id)
    if (storage > COMPOSITION_LIMITS.maxStorageBytes) {
      violations.push({
        key: 'storageBytes',
        actual: storage,
        limit: COMPOSITION_LIMITS.maxStorageBytes,
        text: `已存数据 ${storage} 字节超过壳上限 ${COMPOSITION_LIMITS.maxStorageBytes}`,
      })
    }
  }
  return violations
}

/* ── 挂载 ───────────────────────────────────────────────────────── */

interface SlotRequest {
  readonly role: SlotRole
  readonly packId: string
  readonly enabled: boolean
}

function slotRequests(composition: CompositionDocument): SlotRequest[] {
  const requests: SlotRequest[] = []
  if (composition.primary !== '') requests.push({ role: 'primary', packId: composition.primary, enabled: true })
  for (const extension of composition.extensions) {
    requests.push({ role: 'extension', packId: extension.id, enabled: extension.enabled })
  }
  return requests
}

/**
 * 按组合档挂载。永不抛错：每个槽位自带结果，组合本身坏了也只是空集合。
 * 调用方（World）在构造与每次 refresh 时重跑它；不写任何文件。
 */
export function loadCompositionMounts(options: CompositionMountOptions): MountedPacks {
  const requests = slotRequests(options.composition)
  const slots: MountSlot[] = []
  const loaded: Array<{ readonly slot: MountSlot; readonly pack: LoadedPack }> = []
  const seen = new Set<string>()

  for (const request of requests) {
    if (!request.enabled) {
      slots.push({
        role: request.role,
        packId: request.packId,
        status: 'disabled',
        reason: '扩展开关关闭（组合档里 enabled=false）',
        droppedModules: [],
      })
      continue
    }
    if (seen.has(request.packId)) {
      slots.push({
        role: request.role,
        packId: request.packId,
        status: 'rejected',
        reason: `同一包 id 在组合里出现两次：${request.packId} 只挂第一个槽位`,
        droppedModules: [],
      })
      continue
    }
    seen.add(request.packId)
    const result = loadPack({
      dataDir: options.dataDir,
      packsRoot: options.packsRoot,
      activePack: request.packId,
      ...(options.builtinPacksRoot === undefined
        ? {}
        : { builtinPacksRoot: options.builtinPacksRoot }),
      ...(options.implementations === undefined ? {} : { implementations: options.implementations }),
    })
    if (!result.ok) {
      slots.push({
        role: request.role,
        packId: request.packId,
        status: 'failed',
        reason: result.reason,
        droppedModules: [],
      })
      continue
    }
    const violations = packLimitViolations(result.pack, { dataDir: options.dataDir })
    if (violations.length > 0) {
      slots.push({
        role: request.role,
        packId: request.packId,
        status: 'failed',
        reason: `超过壳的资源上限：${violations.map((item) => item.text).join('；')}`,
        droppedModules: [],
      })
      continue
    }
    const slot: MountSlot = {
      role: request.role,
      packId: request.packId,
      status: 'mounted',
      pack: result.pack,
      droppedModules: [],
    };
    slots.push(slot)
    loaded.push({ slot, pack: result.pack })
  }

  const resolution = resolveComposition(
    loaded.map((item) => claimsOf(item.pack)),
    options.composition.overrides,
  )
  const verdicts = new Map<string, CompositionModuleVerdict[]>()
  for (const verdict of resolution.modules) {
    const list = verdicts.get(verdict.packId)
    if (list === undefined) verdicts.set(verdict.packId, [verdict])
    else list.push(verdict)
  }

  const finalSlots: MountSlot[] = slots.map((slot) => {
    if (slot.pack === undefined) return slot
    const packVerdicts = verdicts.get(slot.pack.playbook.id) ?? []
    const dropped = packVerdicts.filter((item) => !item.keep)
    const droppedIds = new Set(dropped.map((item) => item.moduleId))
    const modules = slot.pack.modules.filter((module) => !droppedIds.has(module.id))
    return {
      ...slot,
      pack: { ...slot.pack, modules },
      droppedModules: dropped.map((item) => ({ id: item.moduleId, reason: item.reason ?? '冲突' })),
    }
  })

  return new MountedPacks(finalSlots, resolution)
}
