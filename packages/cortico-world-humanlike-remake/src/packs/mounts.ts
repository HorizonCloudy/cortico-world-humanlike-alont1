/** 只加载当前包。保留共享模块裁决和资源上限，未选择时不尝试默认包。 */
import { readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import type {
  CompositionResolution,
  ImplementationInfo,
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

type SlotRole = 'primary'

type SlotStatus = 'mounted' | 'failed'

interface DroppedModule {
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

interface ActivePackOptions {
  readonly dataDir: string
  readonly packsRoot: string
  readonly builtinPacksRoot?: string
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>
  readonly activePack: string
}

/* ── 调用期预算 ─────────────────────────────────────────────────── */

/**
 * 一个包的调用期预算：执行步骤、耗时、联网次数、内存增量。
 *
 * 每次 exec 重置本调用计数；一旦超限就把该包标成 degraded（本次挂载代次内不再执行），
 * 并留下原因。判定是保守的近似：耗时与堆增量受运行时噪声影响，宁可早停一个包，
 * 也不拖垮整个进程。事件深度不在这里：它由事件总线的有效上限收窄。
 */
class PackBudget {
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
      if (slot.status === 'mounted') continue
      lines.push(`  槽位 ${slot.packId} 未挂载：${slot.reason ?? '原因未知'}`)
    }
    return lines
  }

  /** 主包结果：旧的单包入口（面板、旧导入器）继续读它，不另判一套。 */
  primaryResult(): PackLoadResult {
    const slot = this.slots.find((item) => item.role === 'primary')
    if (slot === undefined) {
      return { ok: false, reason: '没有启用任何包，请选择一个包', issues: [] }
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
function claimsOf(pack: LoadedPack): PackClaims {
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

interface PackLimitViolation {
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
function packPromptBytes(pack: LoadedPack): number {
  const paths = new Set<string>()
  for (const module of pack.modules) paths.add(module.prompt)
  if (pack.playbook.always !== undefined) paths.add(pack.playbook.always)
  if (pack.playbook.style !== undefined) paths.add(pack.playbook.style)
  let total = 0
  for (const path of paths) total += utf8Length(pack.files.get(path) ?? '')
  return total
}

/** 挂载时核的包内上限：模块数与提示词字节；存储字节需要数据目录。 */
function packLimitViolations(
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

export function loadActivePack(options: ActivePackOptions): MountedPacks {
  const packId = options.activePack.trim()
  if (!packId) return new MountedPacks([], resolveComposition([]))
  const failed = (reason: string) => new MountedPacks(
    [{ role: 'primary', packId, status: 'failed', reason, droppedModules: [] }],
    resolveComposition([]),
  )
  const result = loadPack({ ...options, activePack: packId })
  if (!result.ok) return failed(result.reason)
  const violations = packLimitViolations(result.pack, { dataDir: options.dataDir })
  if (violations.length) return failed(`超过壳的资源上限：${violations.map(item => item.text).join('；')}`)

  const resolution = resolveComposition([claimsOf(result.pack)])
  const dropped = resolution.modules.filter(item => !item.keep)
  const droppedIds = new Set(dropped.map(item => item.moduleId))
  const modules = result.pack.modules.filter(module => !droppedIds.has(module.id))
  return new MountedPacks([{
    role: 'primary', packId, status: 'mounted',
    pack: { ...result.pack, modules },
    droppedModules: dropped.map(item => ({ id: item.moduleId, reason: item.reason ?? '冲突' })),
  }], resolution)
}
