/**
 * 行为调试器（#56）的壳侧入口：humanlike_debug 工具的参数、只读端口与编排。
 *
 * 边界：
 * - 零副作用：本文件不调用 TimeRulesEngine.tick、executeRules、事件 dispatch，
 *   也不调用授权的 grant / confirm / register；它只通过 DebugPorts 读内存与存档。
 * - 解释逻辑全在共享包 humanlike-playbook-schema 的 debug.ts：本文件只负责
 *   「从壳里取只读事实」与「按 maxDebugChars 渲染」。
 * - 输出有硬上限：TOOL_HARD_LIMITS.maxDebugChars，包只能在 toolLimits 里降低；
 *   超过上限时分段截断并显式写 truncated。
 * - 脱敏：默认口径不回显字符串，只给类型、长度与哈希；标识截断并附哈希。
 * - 调试历史是 World 实例字段（由调用方传入 history / record），不是模块级单例；
 *   只在内存里，不落盘。
 */
import {
  TOOL_HARD_LIMITS,
  explainAuthorization,
  explainPlan,
  explainRules,
  explainScope,
  explainTime,
  explainWhen,
  authorizationSections,
  isRecord,
  parseScope,
  planSections,
  redactId,
  redactScope,
  redactText,
  redactValue,
  renderDebug,
  rulesSections,
  scopeProblems,
  scopeSections,
  timeSections,
  whenSections,
  DEBUG_REDACTION,
  type AuthorizationExplanationInput,
  type DebugRedaction,
  type DebugSection,
  type DebugSignal,
  type ModuleManifest,
  type ScopeDecisionFacts,
  type ScopeDescriptor,
  type StateDeclaration,
  type TimeEvaluationInput,
  type TimeOccurrences,
  type TimeStateObservation,
  type TurnFacts,
  type WhenAtomResult,
} from 'humanlike-playbook-schema'
import { timeLocalParts } from './time-rules.ts'
import { sha256 } from './util.ts'

/* ── 工具面 ─────────────────────────────────────────────────────── */

export const TOOL_DEBUG = 'humanlike_debug'

/** describe 里的一行摘要。 */
export const DEBUG_SUMMARY = '只读解释为何触发/未触发，并给解决办法'

/** 内存里保留多少条调试历史；超出丢最旧的。 */
export const DEBUG_HISTORY_MAX = 20

/** 作用域解释可显式指定的场景（与共享包的 ScopeScene 同一组词）。 */
export const DEBUG_SCENES = ['default', 'group', 'private', 'quiet'] as const

/** 解释的类别；kind 省略时按 summary。 */
export const DEBUG_KINDS = [
  'summary',
  'plan',
  'when',
  'scope',
  'rules',
  'time',
  'authorization',
  'history',
] as const
export type DebugKind = (typeof DEBUG_KINDS)[number]

export const DEBUG_TOOL_DESCRIPTION =
  '只读解释一次框架判定：模块为何挂载或跳过（逐原子触发树、依赖缺失、冲突组）、作用域判定的每一步、规则会命中哪些动作、时间规则是否到期、授权检查链。只展示框架的实际判定，不读模型思考、不调模型；不写状态、不 tick、不发事件、不登记授权。输出有字符上限并脱敏（不回显密钥、他人数据与事件正文）。'

/**
 * 参数面：6 个属性键（加上 type / properties / additionalProperties 共 9 个 schema 键），
 * 序列化后远小于 TOOL_HARD_LIMITS.maxSchemaBytes（4096）与 maxSchemaKeys（32）。
 */
export const DEBUG_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      description: `解释哪一类判定：${DEBUG_KINDS.join(' / ')}；省略 = summary。`,
    },
    moduleId: {
      type: 'string',
      description:
        '模块 id。when / scope / rules / time / authorization 用它选定模块；省略时解释全部（受上限）。',
    },
    packId: {
      type: 'string',
      description: '包 id。组合里挂了多个包时用它选定一个；省略时逐个解释。',
    },
    scope: {
      type: 'string',
      description: '作用域文本（pack:…/group:…/session:…/subject:…）；省略时用当前会话范围。',
    },
    scene: {
      type: 'string',
      description: `作用域解释的场景：${DEBUG_SCENES.join(' / ')}；省略用当前场景。`,
    },
    at: {
      type: 'string',
      description: '时间解释的注入时刻（ISO 8601）；省略时用壳的时钟。同一输入同一结果。',
    },
    maxChars: {
      type: 'integer',
      description: '本次回执的字符上限；只能比包降低后的 maxDebugChars 更小。',
    },
  },
  additionalProperties: false,
}

/* ── 只读端口 ───────────────────────────────────────────────────── */

/** 一个已挂载的包：调试只需要身份与模块清单。 */
export interface DebugPack {
  readonly id: string
  readonly version: string
  readonly modules: readonly ModuleManifest[]
  readonly origin?: string
}

/** 一条状态声明在当前请求范围下的只读结果（不枚举其它作用域的条目）。 */
export interface DebugStateRead {
  readonly declaration: StateDeclaration
  /** 按声明推导出的数据范围。 */
  readonly scope: ScopeDescriptor
  readonly packLevel: boolean
  readonly missing: readonly string[]
  readonly visible: boolean
  readonly reason?: string
  readonly value?: unknown
}

export interface DebugStateReadResult {
  readonly states: readonly DebugStateRead[]
  /** 整份存档不可用时的原因（fail-closed：只报原因，不给数据）。 */
  readonly error?: string
}

export interface DebugOccurrenceRead {
  readonly occurrences: TimeOccurrences
  readonly error?: string
}

/** 一个工具的可授权事实（只读）。 */
export interface DebugToolGrant {
  readonly moduleId: string
  readonly toolId: string
  readonly level: string
  /** 决定级别的那个权限名。 */
  readonly permission: string
  readonly permissions: readonly string[]
  readonly standing: boolean
  readonly usable: boolean
  readonly pending?: 'pending' | 'denied'
}

/** 一次调试调用的内存记录；不落盘。 */
export interface DebugHistoryEntry {
  readonly at: string
  readonly kind: string
  readonly moduleId?: string
  readonly chars: number
  readonly outputHash: string
}

/**
 * 壳提供的一切：全部是读操作。实现见 world.ts；测试可以给内存替身。
 * 每个取数入口都必须是只读的：调试器不持有写路径。
 */
export interface DebugPorts {
  readonly now: () => number
  readonly timezone: () => string
  readonly packs: () => readonly DebugPack[]
  readonly failures: () => readonly string[]
  readonly session: () => string
  readonly facts: (pack: DebugPack) => TurnFacts
  readonly evaluable: (pack: DebugPack) => ReadonlySet<string>
  readonly unevaluable: (pack: DebugPack) => readonly { readonly id: string; readonly tokens: readonly string[] }[]
  readonly states: (pack: DebugPack, moduleId: string, request: ScopeDescriptor) => DebugStateReadResult
  readonly scope: (pack: DebugPack) => { readonly request: ScopeDescriptor; readonly facts: ScopeDecisionFacts }
  readonly occurrences: (moduleId: string) => DebugOccurrenceRead
  readonly grants: (pack: DebugPack, moduleId?: string) => readonly DebugToolGrant[]
  readonly levelRanks: Readonly<Record<string, number>>
  readonly enablement: () => boolean
  readonly history: () => readonly DebugHistoryEntry[]
  readonly record: (entry: DebugHistoryEntry) => void
  /** 本部署有效的调试字符上限（已含包降低）。 */
  readonly maxChars: () => number
}

/* ── 参数 ───────────────────────────────────────────────────────── */

export interface DebugArgs {
  readonly kind: DebugKind
  readonly moduleId?: string
  readonly packId?: string
  readonly scope?: ScopeDescriptor
  readonly scene?: (typeof DEBUG_SCENES)[number]
  readonly at?: number
  readonly maxChars?: number
}

const ARG_KEYS = ['kind', 'moduleId', 'packId', 'scope', 'scene', 'at', 'maxChars'] as const

/** 读参数：未知键、类型不对、作用域不合法、时间解析不了都拒绝（fail-closed）。 */
export function parseDebugArgs(
  raw: unknown,
): { readonly ok: true; readonly value: DebugArgs } | { readonly ok: false; readonly reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: '参数必须是对象' }
  const extra = Object.keys(raw).filter((key) => !(ARG_KEYS as readonly string[]).includes(key))
  if (extra.length > 0) return { ok: false, reason: `未知参数：${extra.join('、')}` }

  // 显式 null 不是「没给」：按类型不对拒绝，与其它字段同口径。
  const kindRaw = raw['kind'] === undefined ? 'summary' : raw['kind']
  if (typeof kindRaw !== 'string' || !(DEBUG_KINDS as readonly string[]).includes(kindRaw)) {
    return { ok: false, reason: `kind 必须是 ${DEBUG_KINDS.join('、')} 之一` }
  }
  const packId = raw['packId']
  if (packId !== undefined && (typeof packId !== 'string' || packId.trim() === '')) {
    return { ok: false, reason: 'packId 必须是非空字符串' }
  }
  const moduleId = raw['moduleId']
  if (moduleId !== undefined && (typeof moduleId !== 'string' || moduleId.trim() === '')) {
    return { ok: false, reason: 'moduleId 必须是非空字符串' }
  }
  let scope: ScopeDescriptor | undefined
  if (raw['scope'] !== undefined) {
    const parsed = parseScope(raw['scope'])
    if (!parsed.ok) return { ok: false, reason: `scope 不合法：${parsed.reason}` }
    scope = parsed.scope
  }
  let at: number | undefined
  if (raw['at'] !== undefined) {
    if (typeof raw['at'] !== 'string' || !Number.isFinite(Date.parse(raw['at']))) {
      return { ok: false, reason: 'at 必须是 ISO 8601 时间字符串' }
    }
    at = Date.parse(raw['at'])
  }
  const scene = raw['scene']
  if (scene !== undefined && (typeof scene !== 'string' || !(DEBUG_SCENES as readonly string[]).includes(scene))) {
    return { ok: false, reason: `scene 必须是 ${DEBUG_SCENES.join('、')} 之一` }
  }
  const maxChars = raw['maxChars']
  if (
    maxChars !== undefined &&
    (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 1)
  ) {
    return { ok: false, reason: 'maxChars 必须是正整数' }
  }
  return {
    ok: true,
    value: {
      kind: kindRaw as DebugKind,
      ...(moduleId === undefined ? {} : { moduleId: moduleId.trim() }),
      ...(packId === undefined ? {} : { packId: packId.trim() }),
      ...(scope === undefined ? {} : { scope }),
      ...(scene === undefined ? {} : { scene: scene as (typeof DEBUG_SCENES)[number] }),
      ...(at === undefined ? {} : { at }),
      ...(maxChars === undefined ? {} : { maxChars: maxChars as number }),
    },
  }
}

/** 有效字符上限：硬上限、包降低后的值与调用方要求的最大值三者取小。 */
export function effectiveDebugChars(
  requested: number | undefined,
  ports: Pick<DebugPorts, 'maxChars'>,
): number {
  const hard = Math.min(TOOL_HARD_LIMITS.maxDebugChars, ports.maxChars())
  return requested === undefined ? hard : Math.min(hard, requested)
}

/* ── 渲染辅助 ───────────────────────────────────────────────────── */

const sortedList = (values: Iterable<string>): string => {
  const list = [...values].sort()
  return list.length === 0 ? '（无）' : list.join('、')
}

/** 每步查一次中止信号；经函数调用读，避免类型收窄把「后来才中止」当成不可能。 */
const aborted = (signal: DebugSignal | undefined): boolean => signal?.aborted === true

const failureSections = (ports: DebugPorts, redaction: DebugRedaction): DebugSection[] => {
  const failures = ports.failures()
  if (failures.length === 0) return []
  return [
    {
      title: '未挂载的槽位',
      lines: failures.map((reason) => `- ${redactText(reason, redaction)}`),
    },
  ]
}

const unevaluableSection = (
  pack: DebugPack,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] => {
  const items = ports.unevaluable(pack)
  if (items.length === 0) return []
  return [
    {
      title: '不可评估的触发词',
      lines: items.map(
        (item) => `- ${item.id}：${item.tokens.map((token) => redactText(token, redaction)).join('、')}`,
      ),
    },
  ]
}

/** 作用域的请求行：显式参数优先，否则用当前会话范围。 */
function scopeRequestLine(
  request: ScopeDescriptor,
  facts: ScopeDecisionFacts,
  redaction: DebugRedaction,
): string {
  return (
    `- 请求：${redactScope(request, redaction)}；动作 ${facts.action}；` +
    `场景 ${facts.scene ?? 'default'}；工作场景 ${String(facts.workScene === true)}；` +
    `平面 ${facts.plane ?? 'conversation'}`
  )
}

/** 作用域一节：逐条声明的推导范围、可见性与判定步骤（只读当前请求范围）。 */
function debugScopeSections(
  pack: DebugPack,
  moduleId: string | undefined,
  args: DebugArgs,
  signal: DebugSignal | undefined,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] {
  const current = ports.scope(pack)
  const request = args.scope ?? current.request
  const facts: ScopeDecisionFacts =
    args.scene === undefined ? current.facts : { ...current.facts, scene: args.scene }
  const problems = scopeProblems(request, { plane: facts.plane ?? 'conversation' })
  if (problems.length > 0) {
    return [
      {
        title: '作用域请求',
        lines: [scopeRequestLine(request, facts, redaction), `- 请求不合法：${problems.join('；')}`],
      },
    ]
  }
  const modules =
    moduleId === undefined
      ? pack.modules.filter((module) => (module.state ?? []).length > 0)
      : pack.modules.filter((module) => module.id === moduleId)
  const sections: DebugSection[] = [
    { title: '作用域请求', lines: [scopeRequestLine(request, facts, redaction)] },
  ]
  let shown = 0
  let omitted = 0
  for (const module of modules) {
    const read = ports.states(pack, module.id, request)
    if (read.error !== undefined) {
      sections.push({
        title: `状态存档 ${module.id}`,
        lines: [`- 不可用（fail-closed，只报原因）：${redactText(read.error, redaction)}`],
      })
      continue
    }
    for (const state of read.states) {
      if (shown >= 6 || aborted(signal)) {
        omitted += 1
        continue
      }
      shown += 1
      const explanation = explainScope(
        { data: state.scope, request, facts },
        signal === undefined ? {} : { signal },
      )
      sections.push({
        title: `声明 ${module.id}.${state.declaration.name}`,
        lines: [
          `- 类型 ${state.declaration.type}；推导范围 ${redactScope(state.scope, redaction)}；包级 ${String(state.packLevel)}；缺轴 ${sortedList(state.missing)}`,
          `- 可见 ${String(state.visible)}${state.reason === undefined ? '' : `（${redactText(state.reason, redaction)}）`}；当前值 ${state.visible ? redactValue(state.value, redaction) : '（不回显）'}`,
        ],
      })
      sections.push(
        ...scopeSections(explanation, redaction).map((section) => ({
          ...section,
          title: `判定 ${module.id}.${state.declaration.name}`,
        })),
      )
    }
  }
  if (modules.length === 0) sections.push({ title: '作用域判定', lines: ['- 没有带状态声明的模块可解释'] })
  if (omitted > 0) {
    sections.push({ title: '作用域判定', lines: [`- …（还有 ${omitted} 条声明省略：超过上限或调用已中止）`] })
  }
  return sections
}

/** 规则一节：可见状态值作快照，交给共享解释器；不执行任何动作。 */
function debugRulesSections(
  pack: DebugPack,
  module: ModuleManifest,
  signal: DebugSignal | undefined,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] {
  const current = ports.scope(pack)
  const read = ports.states(pack, module.id, current.request)
  if (read.error !== undefined) {
    return [
      {
        title: '规则求值',
        lines: [`- 状态存档不可用（fail-closed，只报原因）：${redactText(read.error, redaction)}`],
      },
    ]
  }
  const values: Record<string, unknown> = {}
  const unavailable: string[] = []
  for (const state of read.states) {
    if (!state.visible) {
      unavailable.push(`${state.declaration.name}（${state.reason ?? '不可见'}）`)
      continue
    }
    if (state.missing.length > 0) {
      unavailable.push(`${state.declaration.name}（缺作用域轴：${state.missing.join('、')}）`)
      continue
    }
    values[state.declaration.name] = state.value
  }
  const rules = module.rules ?? []
  if (rules.length === 0) {
    return [{ title: '规则求值', lines: ['- 模块没有声明规则'] }]
  }
  const explanation = explainRules(
    {
      rules,
      declarations: module.state ?? [],
      facts: ports.facts(pack).triggers,
      values,
      ...(module.ruleLimits === undefined ? {} : { limits: module.ruleLimits }),
    },
    signal === undefined ? {} : { signal },
  )
  return [
    ...rulesSections(explanation, redaction),
    ...(unavailable.length === 0
      ? []
      : [{ title: '规则求值（不可用的状态）', lines: unavailable.map((item) => `- ${redactText(item, redaction)}`) }]),
  ]
}

/** 时间一节：注入时钟 + 只读 occurrence；绝不 tick、绝不写盘。 */
function debugTimeSections(
  module: ModuleManifest,
  args: DebugArgs,
  signal: DebugSignal | undefined,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] {
  const rules = module.timeRules ?? []
  if (rules.length === 0) return [{ title: '时间规则', lines: ['- 模块没有声明时间规则'] }]
  const read = ports.occurrences(module.id)
  if (read.error !== undefined) {
    return [
      {
        title: '时间规则',
        lines: [`- occurrence 存档不可读（fail-closed，只报原因，不判定）：${redactText(read.error, redaction)}`],
      },
    ]
  }
  const nowMs = args.at ?? ports.now()
  const local = timeLocalParts(new Date(nowMs), ports.timezone())
  const observations: TimeStateObservation[] = []
  for (const rule of rules) {
    if (rule.schedule.kind !== 'after-state') continue
    const prefix = `${rule.id}@`
    for (const [key, record] of Object.entries(read.occurrences)) {
      if (key !== rule.id && !key.startsWith(prefix)) continue
      if (record.armedAt === undefined) continue
      observations.push({
        ruleId: rule.id,
        scopeKey: key === rule.id ? '' : key.slice(prefix.length),
        // armedAt 只在处于目标值时保留（离开时由写观察立即解除）；这里如实标注是推导。
        inTarget: true,
        ...(record.scope === undefined ? {} : { scope: record.scope }),
      })
    }
  }
  const input: TimeEvaluationInput = {
    rules,
    facts: { nowMs, local },
    occurrences: read.occurrences,
    ...(module.timeLimits === undefined ? {} : { limits: module.timeLimits }),
    ...(observations.length === 0 ? {} : { observations }),
  }
  const explanation = explainTime(input, signal === undefined ? {} : { signal })
  return [
    {
      title: '时钟',
      lines: [
        `- 注入时刻：${new Date(nowMs).toISOString()}；时区 ${redactText(ports.timezone(), redaction)}；本地时间 ${local === undefined ? '不可用（fail-closed）' : `${local.dayKey} ${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`}`,
      ],
    },
    ...timeSections(explanation, redaction),
  ]
}

/** 授权一节：每个工具一条只读检查链；不授予、不确认、不登记。 */
function debugAuthorizationSections(
  pack: DebugPack,
  module: ModuleManifest,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] {
  const grants = ports.grants(pack, module.id)
  if (grants.length === 0) {
    return [{ title: '授权判定', lines: ['- 模块没有声明工具：没有可判定的授权'] }]
  }
  const sections: DebugSection[] = []
  for (const grant of grants) {
    const input: AuthorizationExplanationInput = {
      permission: grant.permission,
      declaredPermissions: grant.permissions,
      requiredLevel: grant.level,
      ...(grant.usable ? { grantedLevel: grant.level } : {}),
      levelRanks: ports.levelRanks,
      standingGrant: grant.standing,
      singleUseToken: grant.usable && !grant.standing,
      enablementScoped: grant.level === 'B',
      enablement: ports.enablement(),
      pending: grant.pending ?? 'none',
      ledgerReadable: true,
      pendingReadable: true,
    }
    sections.push(
      ...authorizationSections(explainAuthorization(input), redaction).map((section) => ({
        ...section,
        title: `授权判定 ${module.id}/${grant.toolId}`,
      })),
    )
  }
  return sections
}

/** 汇总一节：包、当轮、状态与时间计数、授权计数与上限。 */
function summarySections(
  pack: DebugPack,
  facts: TurnFacts,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] {
  const sections: DebugSection[] = [
    {
      title: '当轮事实',
      lines: [
        `- 触发：${sortedList(facts.triggers)}`,
        `- 可评估触发词：${ports.evaluable(pack).size} 个`,
      ],
    },
  ]
  const counters: string[] = []
  for (const module of pack.modules) {
    if ((module.state ?? []).length > 0) {
      counters.push(`- ${module.id}：状态声明 ${module.state!.length} 个（取值不外显）`)
    }
    if ((module.timeRules ?? []).length > 0) {
      const read = ports.occurrences(module.id)
      counters.push(
        `- ${module.id}：时间规则 ${module.timeRules!.length} 条；occurrence ${
          read.error === undefined ? `${Object.keys(read.occurrences).length} 条` : `不可读（${redactText(read.error, redaction)}）`
        }`,
      )
    }
  }
  if (counters.length > 0) sections.push({ title: '状态与时间（计数）', lines: counters })
  const grants = ports.grants(pack)
  const byLevel = new Map<string, number>()
  for (const grant of grants) byLevel.set(grant.level, (byLevel.get(grant.level) ?? 0) + 1)
  sections.push({
    title: '授权',
    lines: [
      `- 启用期：${ports.enablement() ? '有效' : '没有'}`,
      `- 工具 ${grants.length} 个；可用 ${grants.filter((grant) => grant.usable).length}；待确认 ${grants.filter((grant) => grant.pending === 'pending').length}；已拒绝 ${grants.filter((grant) => grant.pending === 'denied').length}`,
      `- 按级别：${[...byLevel].sort().map(([level, count]) => `${level} ${count}`).join('、') || '（无）'}`,
    ],
  })
  sections.push({
    title: '上限',
    lines: [
      `- maxDebugChars：本次 ${effectiveDebugChars(undefined, ports)}（硬上限 ${TOOL_HARD_LIMITS.maxDebugChars}，包只能降低）`,
    ],
  })
  return sections
}

/** 历史一节：只在内存里的最近记录，不落盘。 */
function historySection(ports: DebugPorts): DebugSection[] {
  const entries = ports.history()
  return [
    {
      title: '调试历史（只在内存，不落盘）',
      lines:
        entries.length === 0
          ? ['- （暂无记录）']
          : entries
              .slice(-10)
              .map(
                (entry) =>
                  `- ${entry.at} ${entry.kind}${entry.moduleId === undefined ? '' : ` ${entry.moduleId}`}：${entry.chars} 字符，输出哈希 ${entry.outputHash}`,
              ),
    },
  ]
}

/* ── 编排 ───────────────────────────────────────────────────────── */

/** 一个包的调试输出。每个取数入口只读；signal 在每段之前查一次。 */
function packSections(
  pack: DebugPack,
  args: DebugArgs,
  signal: DebugSignal | undefined,
  ports: DebugPorts,
  redaction: DebugRedaction,
): DebugSection[] {
  const facts = ports.facts(pack)
  const sections: DebugSection[] = [
    {
      title: '包',
      lines: [
        `- ${pack.id}@${pack.version}${pack.origin === undefined ? '' : `（来源 ${pack.origin}）`}；模块 ${pack.modules.length} 个`,
        `- 会话 ${redactId(ports.session(), redaction)}；当轮触发：${sortedList(facts.triggers)}`,
      ],
    },
    ...failureSections(ports, redaction),
  ]
  const module = args.moduleId === undefined ? undefined : pack.modules.find((item) => item.id === args.moduleId)
  if (args.moduleId !== undefined && module === undefined) {
    sections.push({
      title: '模块',
      lines: [`- 模块 ${redactId(args.moduleId, redaction)} 不在包 ${pack.id}`],
    })
    return sections
  }

  switch (args.kind) {
    case 'history':
      sections.push(...historySection(ports))
      break
    case 'summary':
      sections.push(...summarySections(pack, facts, ports, redaction))
      sections.push(...planSections(explainPlan(pack.modules, facts, { signal }), redaction))
      sections.push(...unevaluableSection(pack, ports, redaction))
      break
    case 'plan':
      sections.push(...planSections(explainPlan(pack.modules, facts, { signal }), redaction))
      sections.push(...unevaluableSection(pack, ports, redaction))
      break
    case 'when': {
      const modules = module === undefined ? pack.modules : [module]
      const when = modules.map((item) => ({
        moduleId: item.id,
        when: explainWhen(item.when, facts.triggers, { signal }),
        unless: item.unless.map(
          (token, index): WhenAtomResult => ({
            path: `unless[${index}]`,
            token,
            value: explainWhen(token, facts.triggers).value,
          }),
        ),
      }))
      sections.push(...whenSections(when, redaction))
      break
    }
    case 'scope':
      sections.push(...debugScopeSections(pack, module?.id, args, signal, ports, redaction))
      break
    case 'rules':
      if (module === undefined) {
        sections.push({ title: '规则求值', lines: ['- 请用 moduleId 选定一个模块'] })
        break
      }
      sections.push(...debugRulesSections(pack, module, signal, ports, redaction))
      break
    case 'time':
      if (module === undefined) {
        sections.push({ title: '时间规则', lines: ['- 请用 moduleId 选定一个模块'] })
        break
      }
      sections.push(...debugTimeSections(module, args, signal, ports, redaction))
      break
    case 'authorization':
      if (module === undefined) {
        sections.push({ title: '授权判定', lines: ['- 请用 moduleId 选定一个模块'] })
        break
      }
      sections.push(...debugAuthorizationSections(pack, module, ports, redaction))
      break
  }
  return sections
}

/**
 * 调试入口：解析参数 → 逐包取只读事实 → 共享解释器 → 有上限的文本。
 * 返回值永远是文本（工具回执）；失败只说原因，不抛错、不伪造数据。
 */
export function runDebug(
  rawArgs: unknown,
  signal: DebugSignal | undefined,
  ports: DebugPorts,
  options: { readonly redaction?: DebugRedaction } = {},
): string {
  const parsed = parseDebugArgs(rawArgs)
  if (!parsed.ok) return `调试参数不合法：${parsed.reason}`
  const args = parsed.value
  if (aborted(signal)) return '调试已中止：调用方已取消'
  const redaction = options.redaction ?? DEBUG_REDACTION
  const maxChars = effectiveDebugChars(args.maxChars, ports)

  const packs = ports.packs()
  if (packs.length === 0) {
    const failures = ports.failures()
    return [
      '未挂载任何包：没有可解释的判定。',
      ...failures.map((reason) => `- 未挂载：${redactText(reason, redaction)}`),
    ].join('\n')
  }
  const selected = args.packId === undefined ? packs : packs.filter((pack) => pack.id === args.packId)
  if (args.packId !== undefined && selected.length === 0) {
    return `调试失败：包 ${redactId(args.packId, redaction)} 不在挂载集合。`
  }

  const sections: DebugSection[] = []
  for (const pack of selected) {
    if (aborted(signal)) {
      sections.push({ title: '中止', lines: ['- 调用已中止：后续包不再解释'] })
      break
    }
    sections.push(...packSections(pack, args, signal, ports, redaction))
  }
  const document = renderDebug(sections, maxChars)
  if (args.kind !== 'history') {
    ports.record({
      at: new Date(ports.now()).toISOString(),
      kind: args.kind,
      ...(args.moduleId === undefined ? {} : { moduleId: args.moduleId }),
      chars: document.chars,
      outputHash: sha256(document.text).slice(0, 8),
    })
  }
  return document.text
}
