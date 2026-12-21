/**
 * Playbook 组合（#61）：primary + extensions + overrides 的共享形状、静态校验与冲突裁决。
 *
 * 壳与工坊共用这一份：壳从自己的设置档读组合并据此挂载，工坊在草稿/打包前用同一份
 * 校验器给出同样的结论（不各写一套规则）。
 *
 * 职责边界：
 * - 本文件只处理「组合文档」与「各包声明的事实」（PackClaims），不读盘、不加载包、
 *   不认识授权台账或数据目录；路径与持久化是壳自己的事。
 * - 冲突裁决是纯函数：同一输入永远得到同一输出，报告逐条可读（谁赢、谁不挂载、为什么）。
 * - overrides 只记「包 id + 包版本 + 要保留的键」；包升级后版本对不上，旧覆盖判为陈旧
 *   （失效并提示重新确认），绝不悄悄沿用到新内容上。
 */

import { PACK_ID_PATTERN, SEMVER_PATTERN } from './constants.ts'
import { EVENT_HARD_LIMITS } from './events.ts'

/* ── 上限 ───────────────────────────────────────────────────────── */

/**
 * 壳的硬上限：组合、每个包、每次执行都从这里取，包只能降低自己的声明。
 * 这些是「壳拥有」的上限；单个包声明更小的值时取更小者（见 clampModuleLimits）。
 */
export const COMPOSITION_LIMITS = {
  /** 组合里最多几个槽位（primary + extensions，含停用的扩展）。 */
  maxPacks: 8,
  /** 单个包最多几个模块。 */
  maxModulesPerPack: 64,
  /** 单个包的提示词总字节（模块正文 + always + style + 面板键引用）。 */
  maxPromptBytesPerPack: 512 * 1024,
  /** 一次工具调用最多几步声明式动作/规则。 */
  maxExecSteps: 32,
  /** 一次工具调用最长毫秒数。 */
  maxExecMs: 30_000,
  /** 单个包在一次调用里最多占多少堆内存增量（近似值，见 README）。 */
  maxMemoryMb: 128,
  /** 单个包在数据目录里最多多少字节（state + collections）。 */
  maxStorageBytes: 64 * 1024 * 1024,
  /** 事件传播深度上限：沿用事件总线自己的硬上限（壳拥有），组合不额外放宽。 */
  maxEventDepth: EVENT_HARD_LIMITS.maxDepth,
  /** 一次调用最多几次联网。 */
  maxNetworkCalls: 8,
} as const

/** 单个包声明的上限与壳上限取小：包只能降低，不能抬高。 */
export function clampModuleLimits<T extends Partial<Record<keyof typeof COMPOSITION_LIMITS, number>>>(
  declared: T,
): T {
  const out: Record<string, number> = { ...declared }
  for (const [key, value] of Object.entries(declared)) {
    const ceiling = COMPOSITION_LIMITS[key as keyof typeof COMPOSITION_LIMITS]
    if (ceiling !== undefined && typeof value === 'number' && Number.isFinite(value)) {
      out[key] = Math.min(value, ceiling)
    }
  }
  return out as T
}

/* ── 组合文档 ───────────────────────────────────────────────────── */

export const COMPOSITION_FORMAT_VERSION = 1

/** 一个扩展槽位：包 id + 该包自己的开关（开关是壳自有设置，不进宿主配置页的字符串数组）。 */
export interface CompositionExtension {
  readonly id: string
  readonly enabled: boolean
}

/**
 * 一条显式覆盖：某个冲突键保留哪个包。
 * packVersion 是确认时的包版本：包升级后旧覆盖判为陈旧，必须重新确认。
 */
export interface CompositionOverride {
  readonly kind: CompositionConflictKind
  readonly key: string
  readonly packId: string
  readonly packVersion: string
  readonly action: 'keep'
}

/**
 * 组合文档（壳自有设置档里的形状）。
 * primary 为空串表示不挂载主包；extensions 里的停用项保留在文档里，重新启用不需要重写。
 */
export interface CompositionDocument {
  readonly formatVersion: typeof COMPOSITION_FORMAT_VERSION
  readonly primary: string
  readonly extensions: readonly CompositionExtension[]
  readonly overrides: readonly CompositionOverride[]
}

export const EMPTY_COMPOSITION: CompositionDocument = {
  formatVersion: COMPOSITION_FORMAT_VERSION,
  primary: '',
  extensions: [],
  overrides: [],
}

/**
 * 旧配置（worlds.<id>.activePack）迁成单包组合：
 * primary = activePack，没有扩展、没有覆盖。空串语义不变（不挂载任何包）。
 */
export function legacyComposition(activePack: string): CompositionDocument {
  return { ...EMPTY_COMPOSITION, primary: activePack.trim() }
}

/** 文档里声明的全部包 id（primary 非空时在前，扩展按声明顺序；含停用项）。 */
export function compositionPackIds(document: CompositionDocument): string[] {
  const ids: string[] = []
  if (document.primary !== '') ids.push(document.primary)
  for (const extension of document.extensions) ids.push(extension.id)
  return ids
}

/** 本次真正要挂载的包 id（primary + 启用的扩展）。 */
export function enabledCompositionPackIds(document: CompositionDocument): string[] {
  const ids: string[] = []
  if (document.primary !== '') ids.push(document.primary)
  for (const extension of document.extensions) if (extension.enabled) ids.push(extension.id)
  return ids
}

/* ── 冲突规则表（文档与回执的唯一来源） ─────────────────────────── */

export type CompositionConflictKind =
  | 'pack-id'
  | 'module-id'
  | 'tool-id'
  | 'event-name'
  | 'panel-id'
  | 'state-name'
  | 'prompt-key'

export const COMPOSITION_CONFLICT_KINDS: readonly CompositionConflictKind[] = [
  'pack-id',
  'module-id',
  'tool-id',
  'event-name',
  'panel-id',
  'state-name',
  'prompt-key',
]

export interface CompositionConflictPolicy {
  /** reject：整槽拒绝；first-wins：先到先得；namespace：按包命名空间隔离；override：可被 overrides 改变。 */
  readonly strategy: 'reject' | 'first-wins' | 'namespace' | 'override'
  /** overrides 能不能改变这条的胜者。 */
  readonly overridable: boolean
  readonly summary: string
}

/**
 * 七类冲突的确定规则。顺序即文档顺序，壳的面板与工坊的提示都从这里渲染。
 */
export const COMPOSITION_CONFLICT_POLICIES: Readonly<
  Record<CompositionConflictKind, CompositionConflictPolicy>
> = {
  'pack-id': {
    strategy: 'reject',
    overridable: false,
    summary:
      '同一包 id 在组合里只能出现一次：后出现的槽位整个拒绝，先挂载的包不受影响。包 id 是授权键与数据目录的第一段，不能有两个。',
  },
  'module-id': {
    strategy: 'first-wins',
    overridable: true,
    summary:
      '模块 id 跨包唯一：按 primary → extensions 顺序先到先得，后来的同名模块不挂载；overrides 可显式指定胜者。模块 id 决定状态目录与面板键，不合并。',
  },
  'tool-id': {
    strategy: 'namespace',
    overridable: false,
    summary:
      '工具 id 按「包 id + 模块 id + 工具 id」寻址：不同包可以同名，授权键含包 id 与包版本，互不覆盖。exec 的参数带包 id。',
  },
  'event-name': {
    strategy: 'namespace',
    overridable: false,
    summary:
      '事件名按包隔离：事件总线一次只在一个包的挂载集合里派发，同名事件不跨包合并，也不跨包传播。',
  },
  'panel-id': {
    strategy: 'first-wins',
    overridable: true,
    summary:
      '面板 id 全局唯一：先到先得，后来的模块若声明同一面板则不挂载；overrides 可显式指定胜者。面板是壳的单一入口，不能有两个所有者。',
  },
  'state-name': {
    strategy: 'namespace',
    overridable: false,
    summary:
      '状态名按「包 id/模块 id」命名空间隔离（state/<包 id>/<模块 id>/），跨包同名不是冲突；同一模块内重名由包校验器拒绝。',
  },
  'prompt-key': {
    strategy: 'namespace',
    overridable: false,
    summary:
      '提示词键按包分段：各包的静态前缀按槽位顺序拼接，面板键按包分层，不互相覆盖；壳自己的 envPrompt 键只有一个。',
  },
}

/* ── 组合文档的静态校验 ─────────────────────────────────────────── */

export type CompositionIssueCode =
  | 'C_SHAPE'
  | 'C_FORMAT'
  | 'C_PACK_ID'
  | 'C_DUP_PACK'
  | 'C_LIMIT'
  | 'C_OVERRIDE_KIND'
  | 'C_OVERRIDE_KEY'
  | 'C_OVERRIDE_PACK'
  | 'C_OVERRIDE_VERSION'
  | 'C_OVERRIDE_DUP'
  | 'C_OVERRIDE_UNKNOWN_PACK'

export interface CompositionIssue {
  readonly code: CompositionIssueCode
  readonly message: string
  readonly field?: string
}

export type CompositionCheck =
  | { readonly ok: true; readonly composition: CompositionDocument }
  | { readonly ok: false; readonly issues: readonly CompositionIssue[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPackId = (value: unknown): value is string =>
  typeof value === 'string' && PACK_ID_PATTERN.test(value)

const isVersion = (value: unknown): value is string =>
  typeof value === 'string' && SEMVER_PATTERN.test(value)

export interface CompositionParseOptions {
  /** 当前已知的包 id；给了就核对 overrides 只引用已声明的包。 */
  readonly knownPackIds?: readonly string[]
}

/**
 * 校验并归一化一份组合文档（来自壳的设置档或工坊草稿）。
 *
 * 全部问题一次收齐（不在第一个错误就停）：面板与工坊能一次显示所有要修的项。
 * 通过时返回冻结的规范副本：调用方改返回值不会污染读到的原文。
 */
export function parseComposition(
  value: unknown,
  options: CompositionParseOptions = {},
): CompositionCheck {
  const issues: CompositionIssue[] = []
  const add = (code: CompositionIssueCode, message: string, field?: string): void => {
    issues.push({ code, message, ...(field === undefined ? {} : { field }) })
  }

  if (!isRecord(value)) {
    return {
      ok: false,
      issues: [{ code: 'C_SHAPE', message: '组合档必须是对象' }],
    }
  }
  if (value['formatVersion'] !== COMPOSITION_FORMAT_VERSION) {
    add(
      'C_FORMAT',
      `组合档格式版本不受支持：${String(value['formatVersion'])}（当前只认 ${COMPOSITION_FORMAT_VERSION}）`,
      'formatVersion',
    )
  }

  const primaryRaw = value['primary']
  let primary = ''
  if (primaryRaw !== undefined) {
    if (typeof primaryRaw !== 'string') add('C_SHAPE', 'primary 必须是字符串', 'primary')
    else if (primaryRaw.trim() !== '' && !isPackId(primaryRaw.trim())) {
      add('C_PACK_ID', `primary 不是合法包 id：${primaryRaw}`, 'primary')
    } else primary = primaryRaw.trim()
  }

  const extensions: CompositionExtension[] = []
  const extensionsRaw = value['extensions']
  if (extensionsRaw !== undefined) {
    if (!Array.isArray(extensionsRaw)) add('C_SHAPE', 'extensions 必须是数组', 'extensions')
    else {
      extensionsRaw.forEach((item, index) => {
        const field = `extensions[${index}]`
        if (!isRecord(item)) {
          add('C_SHAPE', `${field} 必须是对象`, field)
          return
        }
        const id = item['id']
        if (!isPackId(id)) {
          add('C_PACK_ID', `${field}.id 不是合法包 id：${String(id)}`, `${field}.id`)
          return
        }
        const enabled = item['enabled']
        if (enabled !== undefined && typeof enabled !== 'boolean') {
          add('C_SHAPE', `${field}.enabled 必须是布尔值`, `${field}.enabled`)
          return
        }
        extensions.push({ id, enabled: enabled !== false })
      })
    }
  }

  // 同一包 id 只出现一次：含停用的扩展（重新启用时不能变成双槽位）。
  const seen = new Map<string, string>()
  const noteSlot = (id: string, where: string): void => {
    const owner = seen.get(id)
    if (owner !== undefined) {
      add('C_DUP_PACK', `包 id ${id} 出现了两次（${owner}、${where}）：同一包只能占一个槽位`, where)
    } else seen.set(id, where)
  }
  if (primary !== '') noteSlot(primary, 'primary')
  extensions.forEach((extension, index) => noteSlot(extension.id, `extensions[${index}]`))

  if (seen.size > COMPOSITION_LIMITS.maxPacks) {
    add(
      'C_LIMIT',
      `组合最多 ${COMPOSITION_LIMITS.maxPacks} 个包（含停用的扩展），现在是 ${seen.size} 个`,
      'extensions',
    )
  }

  const overrides: CompositionOverride[] = []
  const overridesRaw = value['overrides']
  if (overridesRaw !== undefined) {
    if (!Array.isArray(overridesRaw)) add('C_SHAPE', 'overrides 必须是数组', 'overrides')
    else {
      const keys = new Set<string>()
      overridesRaw.forEach((item, index) => {
        const field = `overrides[${index}]`
        if (!isRecord(item)) {
          add('C_SHAPE', `${field} 必须是对象`, field)
          return
        }
        const kind = item['kind']
        if (
          typeof kind !== 'string' ||
          !COMPOSITION_CONFLICT_KINDS.includes(kind as CompositionConflictKind)
        ) {
          add('C_OVERRIDE_KIND', `${field}.kind 不是已知的冲突类别：${String(kind)}`, `${field}.kind`)
          return
        }
        if (!COMPOSITION_CONFLICT_POLICIES[kind as CompositionConflictKind].overridable) {
          add(
            'C_OVERRIDE_KIND',
            `${field}.kind=${kind} 的规则是确定的（${COMPOSITION_CONFLICT_POLICIES[kind as CompositionConflictKind].strategy}），不能被 overrides 改变`,
            `${field}.kind`,
          )
          return
        }
        const key = item['key']
        if (typeof key !== 'string' || key.trim() === '') {
          add('C_OVERRIDE_KEY', `${field}.key 必须是非空字符串`, `${field}.key`)
          return
        }
        const packId = item['packId']
        if (!isPackId(packId)) {
          add('C_OVERRIDE_PACK', `${field}.packId 不是合法包 id：${String(packId)}`, `${field}.packId`)
          return
        }
        const packVersion = item['packVersion']
        if (!isVersion(packVersion)) {
          add(
            'C_OVERRIDE_VERSION',
            `${field}.packVersion 必须是 semver（覆盖绑定到确认时的包版本）：${String(packVersion)}`,
            `${field}.packVersion`,
          )
          return
        }
        if (item['action'] !== 'keep') {
          add('C_SHAPE', `${field}.action 只能是 keep`, `${field}.action`)
          return
        }
        const unique = `${kind}\u0000${key.trim()}`
        if (keys.has(unique)) {
          add('C_OVERRIDE_DUP', `${field} 与前面的覆盖重复：${kind} ${key.trim()}`, field)
          return
        }
        keys.add(unique)
        const known = options.knownPackIds
        if (known !== undefined && !known.includes(packId)) {
          add(
            'C_OVERRIDE_UNKNOWN_PACK',
            `${field}.packId=${packId} 不在组合声明的包里：覆盖只能指向已声明的包`,
            `${field}.packId`,
          )
          return
        }
        overrides.push({ kind: kind as CompositionConflictKind, key: key.trim(), packId, packVersion, action: 'keep' })
      })
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    composition: Object.freeze({
      formatVersion: COMPOSITION_FORMAT_VERSION,
      primary,
      extensions: Object.freeze(extensions.map((item) => Object.freeze({ ...item }))),
      overrides: Object.freeze(overrides.map((item) => Object.freeze({ ...item }))),
    }),
  }
}

/** 组合文档能否安全落盘/挂载：只是 parseComposition 的布尔视图。 */
export function isCompositionDocument(value: unknown): value is CompositionDocument {
  return parseComposition(value).ok
}

/* ── 跨包冲突裁决 ───────────────────────────────────────────────── */

/** 一个模块声明的事实：冲突裁决只认这些键，不读包内文件。 */
export interface ModuleClaims {
  readonly id: string
  readonly toolIds?: readonly string[]
  readonly eventNames?: readonly string[]
  readonly panelIds?: readonly string[]
  readonly stateNames?: readonly string[]
  readonly promptKeys?: readonly string[]
}

/** 一个已通过静态校验的包声明的事实。 */
export interface PackClaims {
  readonly id: string
  readonly version: string
  readonly modules: readonly ModuleClaims[]
}

export interface CompositionPackVerdict {
  readonly id: string
  readonly version: string
  readonly mounted: boolean
  /** 不挂载时的原因；挂载时为 undefined。 */
  readonly reason?: string
}

export interface CompositionModuleVerdict {
  readonly packId: string
  readonly moduleId: string
  readonly keep: boolean
  /** 不保留时的原因（含冲突键与胜者）。 */
  readonly reason?: string
}

export interface CompositionConflict {
  readonly kind: CompositionConflictKind
  readonly key: string
  readonly strategy: CompositionConflictPolicy['strategy']
  /** 胜者包 id；命名空间类为 'namespace'。 */
  readonly winner: string
  /** 落败或不参与合并的包 id（去重、按出现顺序）。 */
  readonly losers: readonly string[]
  readonly note: string
}

export interface CompositionOverrideVerdict {
  readonly override: CompositionOverride
  /** applied：确实改变了胜者；unused：没有冲突或不适用；stale：包/版本对不上，已失效。 */
  readonly status: 'applied' | 'unused' | 'stale'
  readonly note: string
}

export interface CompositionResolution {
  readonly packs: readonly CompositionPackVerdict[]
  readonly modules: readonly CompositionModuleVerdict[]
  readonly conflicts: readonly CompositionConflict[]
  readonly overrides: readonly CompositionOverrideVerdict[]
}

const slotReason = (id: string, owner: string): string =>
  `包 id ${id} 已在 ${owner} 槽位挂载：同一包只能出现一次，本槽位拒绝`

interface ModuleEntry {
  readonly packId: string
  readonly packVersion: string
  readonly module: ModuleClaims
  readonly order: number
  keep: boolean
  reason?: string
}

/**
 * 跨包冲突裁决：输入按挂载顺序（primary 在前，extensions 按声明顺序），输出确定。
 *
 * 1. 包 id 重复：后来的槽位整个不挂载，先到的不受影响；
 * 2. 模块 id：先到先得，overrides 可按「包 id + 版本」指定胜者；
 * 3. 面板 id：先到先得（按模块顺序），overrides 可指定胜者；
 * 4. 工具 id / 事件名 / 状态名 / 提示词键：按包命名空间隔离，只记报告不丢模块。
 *
 * 被丢弃的模块连同它声明的全部键一起退出裁决：不会出现「模块没挂载但面板还归它」。
 */
export function resolveComposition(
  packs: readonly PackClaims[],
  overrides: readonly CompositionOverride[] = [],
): CompositionResolution {
  const packVerdicts: CompositionPackVerdict[] = []
  const mounted: PackClaims[] = []
  const ownerByPackId = new Map<string, number>()
  packs.forEach((pack, index) => {
    const owner = ownerByPackId.get(pack.id)
    if (owner !== undefined) {
      packVerdicts.push({ id: pack.id, version: pack.version, mounted: false, reason: slotReason(pack.id, `#${owner}`) })
      return
    }
    ownerByPackId.set(pack.id, index)
    mounted.push(pack)
    packVerdicts.push({ id: pack.id, version: pack.version, mounted: true })
  })

  const entries: ModuleEntry[] = []
  mounted.forEach((pack) => {
    pack.modules.forEach((module) => {
      entries.push({
        packId: pack.id,
        packVersion: pack.version,
        module,
        order: entries.length,
        keep: true,
      })
    })
  })

  const conflicts: CompositionConflict[] = []
  const overrideVerdicts: CompositionOverrideVerdict[] = []
  const versionOf = new Map(mounted.map((pack) => [pack.id, pack.version] as const))

  /** 同一条覆盖只记一次判定：冲突循环会对同一条覆盖问很多次。 */
  const noteVerdict = (verdict: CompositionOverrideVerdict): void => {
    if (overrideVerdicts.some((item) => item.override === verdict.override)) return
    overrideVerdicts.push(verdict)
  }

  /** 找一条覆盖；包不在或版本不符就是陈旧，不参与裁决。 */
  const overrideFor = (kind: CompositionConflictKind, key: string): CompositionOverride | undefined => {
    const found = overrides.find((item) => item.kind === kind && item.key === key)
    if (found === undefined) return undefined
    const version = versionOf.get(found.packId)
    if (version === undefined) {
      noteVerdict({
        override: found,
        status: 'stale',
        note: `覆盖指向的包 ${found.packId} 不在本次挂载集合：已失效`,
      })
      return undefined
    }
    if (version !== found.packVersion) {
      noteVerdict({
        override: found,
        status: 'stale',
        note: `包 ${found.packId} 已从 ${found.packVersion} 变成 ${version}：旧覆盖失效，请重新预览并确认`,
      })
      return undefined
    }
    return found
  }

  const markApplied = (override: CompositionOverride, note: string): void => {
    noteVerdict({ override, status: 'applied', note })
  }

  /* 1. 模块 id：先到先得，可被覆盖。 */
  const moduleOwners = new Map<string, ModuleEntry>()
  for (const entry of entries) {
    const id = entry.module.id
    const owner = moduleOwners.get(id)
    if (owner === undefined) {
      moduleOwners.set(id, entry)
      continue
    }
    const override = overrideFor('module-id', id)
    const overrideWins =
      override !== undefined && override.packId === entry.packId && owner.packId !== entry.packId
    const winner = overrideWins ? entry : owner
    const loser = overrideWins ? owner : entry
    loser.keep = false
    loser.reason =
      `模块 id ${id} 与包 ${winner.packId} 的同名模块冲突：` +
      `${COMPOSITION_CONFLICT_POLICIES['module-id'].summary}` +
      `胜者 ${winner.packId}`
    moduleOwners.set(id, winner)
    conflicts.push({
      kind: 'module-id',
      key: id,
      strategy: COMPOSITION_CONFLICT_POLICIES['module-id'].strategy,
      winner: winner.packId,
      losers: [loser.packId],
      note: loser.reason,
    })
    if (overrideWins) markApplied(override, `模块 ${id} 的胜者按覆盖改为 ${winner.packId}`)
  }

  /* 2. 面板 id：先到先得，可被覆盖；丢弃的模块级联退出。 */
  const panelGroups = new Map<string, ModuleEntry[]>()
  for (const entry of entries) {
    for (const panelId of entry.module.panelIds ?? []) {
      const group = panelGroups.get(panelId)
      if (group === undefined) panelGroups.set(panelId, [entry])
      else if (!group.includes(entry)) group.push(entry)
    }
  }
  // 固定顺序：面板 id 排序，保证同一输入同一结论；丢弃后重算，直到没有新的丢弃。
  for (const panelId of [...panelGroups.keys()].sort()) {
    for (;;) {
      const group = (panelGroups.get(panelId) ?? []).filter((entry) => entry.keep)
      if (group.length < 2) break
      const override = overrideFor('panel-id', panelId)
      const overrideWinner =
        override === undefined ? undefined : group.find((entry) => entry.packId === override.packId)
      const winner = overrideWinner ?? group[0]
      if (winner === undefined) break
      const loser = group.find((entry) => entry !== winner)
      if (loser === undefined) break
      loser.keep = false
      loser.reason =
        `面板 id ${panelId} 已被包 ${winner.packId} 的模块 ${winner.module.id} 占用：` +
        `本模块不挂载（${COMPOSITION_CONFLICT_POLICIES['panel-id'].summary}）`
      conflicts.push({
        kind: 'panel-id',
        key: panelId,
        strategy: COMPOSITION_CONFLICT_POLICIES['panel-id'].strategy,
        winner: winner.packId,
        losers: [loser.packId],
        note: loser.reason,
      })
      if (overrideWinner !== undefined) {
        markApplied(override as CompositionOverride, `面板 ${panelId} 的胜者按覆盖改为 ${winner.packId}`)
      }
    }
  }

  /* 3. 命名空间类：只报告重复，不丢模块。 */
  const namespaceKeys: ReadonlyArray<{
    kind: CompositionConflictKind
    valuesOf: (module: ModuleClaims) => readonly string[]
  }> = [
    { kind: 'tool-id', valuesOf: (module) => module.toolIds ?? [] },
    { kind: 'event-name', valuesOf: (module) => module.eventNames ?? [] },
    { kind: 'state-name', valuesOf: (module) => module.stateNames ?? [] },
    { kind: 'prompt-key', valuesOf: (module) => module.promptKeys ?? [] },
  ];
  for (const { kind, valuesOf } of namespaceKeys) {
    const owners = new Map<string, string[]>();
    for (const entry of entries) {
      if (!entry.keep) continue;
      for (const value of valuesOf(entry.module)) {
        const list = owners.get(value);
        if (list === undefined) owners.set(value, [entry.packId]);
        else if (!list.includes(entry.packId)) list.push(entry.packId);
      }
    }
    for (const key of [...owners.keys()].sort()) {
      const packIds = owners.get(key) ?? [];
      if (packIds.length < 2) continue;
      conflicts.push({
        kind,
        key,
        strategy: COMPOSITION_CONFLICT_POLICIES[kind].strategy,
        winner: 'namespace',
        losers: packIds.slice(1),
        note: `${packIds.join('、')} 都声明了 ${kind} ${key}：${COMPOSITION_CONFLICT_POLICIES[kind].summary}`,
      });
    }
  }

  /* 4. 未生效的覆盖：没有冲突或不适用，如实说明（不假装生效）。 */
  for (const override of overrides) {
    if (overrideVerdicts.some((item) => item.override === override)) continue
    const version = versionOf.get(override.packId)
    if (version === undefined) {
      overrideVerdicts.push({ override, status: 'stale', note: `覆盖指向的包 ${override.packId} 不在本次挂载集合：已失效` })
      continue
    }
    if (version !== override.packVersion) {
      overrideVerdicts.push({
        override,
        status: 'stale',
        note: `包 ${override.packId} 已从 ${override.packVersion} 变成 ${version}：旧覆盖失效，请重新预览并确认`,
      })
      continue
    }
    const conflicted = conflicts.some((item) => item.kind === override.kind && item.key === override.key)
    overrideVerdicts.push({
      override,
      status: 'unused',
      note: conflicted
        ? `覆盖 ${override.kind} ${override.key} 没有改变结果（指定的包不是候选胜者）`
        : `没有 ${override.kind} ${override.key} 的冲突：覆盖未使用`,
    })
  }

  const packIdOrder = new Map(packVerdicts.map((item, index) => [item.id, index] as const))
  overrideVerdicts.sort(
    (a, b) =>
      (packIdOrder.get(a.override.packId) ?? Number.MAX_SAFE_INTEGER) -
        (packIdOrder.get(b.override.packId) ?? Number.MAX_SAFE_INTEGER) ||
      a.override.kind.localeCompare(b.override.kind) ||
      a.override.key.localeCompare(b.override.key),
  )

  return {
    packs: packVerdicts,
    modules: entries.map((entry) => ({
      packId: entry.packId,
      moduleId: entry.module.id,
      keep: entry.keep,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    })),
    conflicts,
    overrides: overrideVerdicts,
  }
}

/** 组合裁决的几行人话回执：挂载/未挂载、被丢的模块、冲突与覆盖状态。 */
export function compositionLines(resolution: CompositionResolution): string[] {
  const lines: string[] = []
  const on = resolution.packs.filter((pack) => pack.mounted)
  const off = resolution.packs.filter((pack) => !pack.mounted)
  lines.push(on.length === 0 ? '组合：没有挂载任何包' : `组合：挂载 ${on.map((pack) => `${pack.id}@${pack.version}`).join('、')}`)
  for (const pack of off) lines.push(`  未挂载：${pack.id}（${pack.reason ?? '原因未知'}）`)
  for (const module of resolution.modules) {
    if (!module.keep) lines.push(`  模块不挂载：${module.packId}/${module.moduleId}（${module.reason ?? '冲突'}）`)
  }
  for (const conflict of resolution.conflicts) {
    lines.push(
      `  冲突 ${conflict.kind} ${conflict.key}：策略 ${conflict.strategy}，胜者 ${conflict.winner}` +
        `${conflict.losers.length === 0 ? '' : `，其余 ${conflict.losers.join('、')}`}`,
    )
  }
  for (const item of resolution.overrides) {
    lines.push(`  覆盖 ${item.override.kind} ${item.override.key} → ${item.override.packId}@${item.override.packVersion}：${item.status}（${item.note}）`)
  }
  return lines
}
