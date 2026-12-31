/** 混搭预览只列声明里的静态证据。选择保留哪一份由作者决定。 */
import { isDeepStrictEqual } from 'node:util'
import {
  BUILTIN_IMPLEMENTATIONS,
  isToolBinding,
  machineStateName,
  resolveComposition,
  switchKeyOf,
  truncateText,
  type ModuleManifest,
  type PackFile,
  type RuleAction,
} from 'humanlike-playbook-schema'
import { findFile } from './pack-files.ts'

export interface MixAnalysisSource {
  readonly key: string
  readonly id: string
  readonly version: string
  readonly modules: readonly ModuleManifest[]
  readonly panelIds: readonly string[]
  readonly files: readonly PackFile[]
}

export interface MixFinding {
  readonly kind: 'name' | 'implementation' | 'similarity' | 'effect'
  readonly blocking: boolean
  readonly evidence: string
  readonly modules: readonly string[]
}

/** 独立来源可以有相同的原包 id。只对原包报重，再按来源分别核对目标里的名字。 */
export function analyzeMixNames(inputs: readonly MixAnalysisSource[]): MixFinding[] {
  const out: MixFinding[] = []
  const originals = resolveComposition(inputs.map(({ id, version }) => ({ id, version, modules: [] })))
  originals.packs.forEach((pack, index) => {
    if (pack.mounted) return
    const first = inputs.find(s => s.id === pack.id)!
    out.push({
      kind: 'name', blocking: false, modules: [],
      evidence: `${first.key} 与 ${inputs[index].key} 的包 id 同为 ${pack.id}，请核对来源版本和内容。`,
    })
  })

  const modules = resolveComposition(inputs.map(s => ({ id: s.key, version: s.version, modules: s.modules.map(m => ({ id: m.id })) })))
  // 共享裁决会连同落选模块一起去掉它的其余声明。面板键属于包，单独逐键检查，避免漏报。
  const declared = new Set(inputs.flatMap(s => s.panelIds))
  const panels = resolveComposition(inputs.map((s, index) => ({
    id: s.key, version: s.version,
    // 未写 enabledBy 的模块也有默认开关键。与另一来源显式声明的字段同名时会连带开关。
    modules: [...new Set([...s.panelIds, ...s.modules.map(switchKeyOf).filter(key => declared.has(key))])]
      .map((key, n) => ({ id: `${index}.${n}`, panelIds: [key] })),
  })))
  for (const conflict of [...modules.conflicts, ...panels.conflicts]) {
    const { kind, key, winner, losers } = conflict
    const panel = kind === 'panel-id'
    const owners = [winner, ...losers]
    const involved = inputs.filter(s => owners.includes(s.key)).map(s => ({
      source: s.key,
      ids: s.modules.filter(m => panel ? switchKeyOf(m) === key || m.reads?.includes(key) : m.id === key).map(m => m.id),
    }))
    const labels = involved.flatMap(({ source, ids }) => ids.length ? ids.map(id => `${source}/${id}`) : [source])
    out.push({
      kind: 'name', blocking: true, modules: involved.flatMap(s => s.ids),
      evidence: `${labels.join('、')} 共用${panel ? '面板键' : '模块 id'} ${key}，请改名或只选一份。`,
    })
  }
  return out
}

interface Item {
  readonly source: MixAnalysisSource
  readonly module: ModuleManifest
}

const label = (x: Item) => `${x.source.key}/${x.module.id}`

/** 组合按包隔离名字。混成一个包后，工具与事件声明必须唯一，订阅方仍可有多个。 */
function namespaceNames(inputs: readonly MixAnalysisSource[]): MixFinding[] {
  const title = { 'tool-id': '工具 id', 'event-name': '事件名', 'state-name': '状态名', 'prompt-key': '提示词键' }
  const owners = new Map<string, Item[]>()
  const claims = inputs.map((s, i) => ({
    id: s.key, version: s.version,
    // 与模块 id 裁决分开，提前列出改名后仍需处理的键。
    modules: s.modules.map((m, j) => {
      const record = (kind: keyof typeof title, values: readonly string[]) => {
        for (const value of new Set(values)) {
          const key = `${kind}:${value}`
          const group = owners.get(key) ?? []
          group.push({ source: s, module: m })
          owners.set(key, group)
        }
        return values
      }
      return {
        id: `${i}.${j}`,
        toolIds: record('tool-id', m.tools.map(t => t.id)),
        eventNames: record('event-name', m.events ? [...m.events.emit.map(e => e.name), ...m.events.on.map(h => h.event)] : []),
        stateNames: record('state-name', (m.state ?? []).map(state => state.name)),
        promptKeys: record('prompt-key', [m.prompt, ...(m.reads ?? []), ...(m.enabledBy ? [m.enabledBy] : [])]),
      }
    }),
  }))
  const out: MixFinding[] = []
  for (const { kind, key } of resolveComposition(claims).conflicts) {
    if (kind === 'module-id' || kind === 'panel-id' || kind === 'pack-id') continue
    const group = owners.get(`${kind}:${key}`)!
    const blocking = kind === 'tool-id' ||
      (kind === 'event-name' && group.filter(x => x.module.events?.emit.some(e => e.name === key)).length > 1)
    out.push({
      kind: 'name', blocking, modules: group.map(x => x.module.id),
      evidence: `${group.map(label).join('、')} 的${title[kind]}同为 ${key}。` +
        (blocking ? '同一个包内声明必须唯一，请只选一份或先编辑来源。' : '请核对各模块引用。'),
    })
  }
  return out
}

/** 同一预审实现可能绑定在许多工具上。按实现汇总差异，不生成工具数平方条提示。 */
function implementations(items: readonly Item[]): MixFinding[] {
  const groups = new Map<string, { owner: Item; id: string; fields: Record<string, unknown> }[]>()
  for (const owner of items) {
    const m = owner.module
    for (const tool of m.tools) {
      if (!isToolBinding(tool) || !BUILTIN_IMPLEMENTATIONS.has(tool.implementation)) continue
      const group = groups.get(tool.implementation) ?? []
      const fields = {
        input: tool.input, output: tool.output, permissions: [...tool.permissions].sort(),
        reads: [...(m.reads ?? [])].sort(), enabledBy: m.enabledBy,
        startup: m.startup, group: m.group, conflictGroup: m.conflictGroup, priority: m.priority,
        requires: [...(m.requires ?? [])].sort(), usesIfActive: [...(m.usesIfActive ?? [])].sort(),
        inject: [...m.inject].sort(),
        when: Array.isArray(m.when) ? [...m.when].sort() : m.when, unless: [...m.unless].sort(),
      }
      group.push({ owner, id: tool.id, fields })
      groups.set(tool.implementation, group)
    }
  }
  const out: MixFinding[] = []
  for (const [implementation, group] of groups) {
    const first = group[0]
    if (group.every(x => x.owner.source === first.owner.source)) continue
    const diff = Object.keys(first.fields).filter(k => group.some(x => !isDeepStrictEqual(x.fields[k], first.fields[k])))
    const tools = group.map(x => `${label(x.owner)}.${x.id}`).join('、')
    const verdict = diff.length ? `同实现不同参数，差异项为 ${diff.join('、')}` : '参数与范围相同，疑似重复'
    out.push({
      kind: 'implementation', blocking: false,
      modules: [...new Set(group.map(x => x.owner.module.id))],
      evidence: `${tools} 都使用 ${implementation}。${verdict}。`,
    })
  }
  return out
}

function details(x: Item): string {
  const m = x.module
  const tools = m.tools.map(t => {
    const description = isToolBinding(t) ? t.input?.['description'] : t.description
    return typeof description === 'string' ? `${t.id}（${description}）` : t.id
  })
  const prompt = findFile(x.source.files, m.prompt)?.text.trim() ?? ''
  const triggers = JSON.stringify({ when: m.when, unless: m.unless })
  return [
    label(x),
    `工具 ${truncateText(tools.join('、'), 160) || '无'}`,
    `提示词 ${truncateText(prompt.slice(0, 240), 100) || '无'}`,
    `触发 ${truncateText(triggers, 120)}`,
  ].join('，')
}

/** 只做静态对照，不对自然语言打分，也不把两个模块都用 always 当成判重证据。 */
function compare(items: readonly Item[]): MixFinding[] {
  const out: MixFinding[] = []
  const limit = 12
  for (const [i, a] of items.entries()) {
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]
      if (a.source === b.source) continue
      if (out.length === limit) {
        out.push({ kind: 'similarity', blocking: false, modules: [], evidence: `只展示前 ${limit} 组对照。可缩小选择范围查看其余模块。` })
        return out
      }
      out.push({
        kind: 'similarity', blocking: false, modules: [a.module.id, b.module.id],
        evidence: `${details(a)}\n${details(b)}`,
      })
    }
  }
  return out
}

/** 状态与集合按模块隔离。事件名在整个包内唯一，只有发出动作算写入，订阅本身不算。 */
function writes(items: readonly Item[]): MixFinding[] {
  const targets = new Map<string, { owner: Item; detail: string }[]>()
  for (const owner of items) {
    const m = owner.module
    const note = (origin: string, kind: '状态' | '集合' | '事件', name: string) => {
      const key = JSON.stringify([kind === '事件' ? '' : m.id, kind, name])
      const group = targets.get(key) ?? []
      group.push({ owner, detail: `${label(owner)} 的${origin}${kind === '事件' ? '发出' : '写入'}${kind} ${name}` })
      targets.set(key, group)
    }
    const actions = (origin: string, list: readonly RuleAction[]) => {
      for (const action of list) {
        if ('state' in action) note(origin, '状态', action.state)
        if (action.type === 'emit') note(origin, '事件', action.event)
        if (action.type === 'collection' && action.op !== 'list' && action.op !== 'get') {
          note(`${origin}（${action.op}）`, '集合', action.collection)
        }
      }
    }
    for (const r of m.rules ?? []) actions(`规则 ${r.id} `, r.actions)
    for (const h of m.events?.on ?? []) actions(`事件处理器 ${h.event} `, h.actions)
    if (m.machine) {
      const name = m.machine.id
      for (const t of m.machine.transitions) {
        const origin = `状态机 ${name} 的迁移 ${t.id} `
        note(origin, '状态', machineStateName(name))
        actions(origin, t.actions)
      }
    }
    for (const t of m.tools) {
      if (!isToolBinding(t)) actions(`工具 ${t.id} `, t.actions)
      else if (t.runState?.access === 'update') note(`工具 ${t.id} `, '状态', t.runState.name)
    }
  }

  const out: MixFinding[] = []
  for (const group of targets.values()) {
    const blocking = group.some(x => x.owner.source !== group[0].owner.source)
    out.push({
      kind: 'effect', blocking,
      modules: [...new Set(group.map(x => x.owner.module.id))],
      evidence: [...new Set(group.map(x => x.detail))].join('。') +
        (blocking ? '。写入目标重叠，请先改名或只保留一份。' : '。'),
    })
  }
  return out
}

/** 互斥组中同轮候选最高优先级并列会全部停挂。这里不假定所有触发条件一定同时成立。 */
function activation(items: readonly Item[], target: MixAnalysisSource): MixFinding[] {
  const out: MixFinding[] = []
  for (const field of ['group', 'conflictGroup'] as const) {
    const groups = new Map<string, Item[]>()
    for (const item of items) {
      const key = item.module[field]
      if (!key) continue
      const peers = groups.get(key) ?? []
      peers.push(item)
      groups.set(key, peers)
    }
    for (const [key, peers] of groups) {
      if (peers.length < 2 || peers.every(p => p.source === target)) continue
      const priorities = peers.map(p => p.module.priority)
      let evidence = peers.map(label).join('、')
      if (field === 'group') {
        evidence += ` 在同启停组 ${key}，开关会联动。`
      } else {
        evidence += ` 在互斥组 ${key}，同轮最多挂载一个。优先级依次为 ${priorities.map(p => p ?? '未设置').join('、')}。`
        if (priorities.includes(undefined) || new Set(priorities).size < priorities.length) {
          evidence += '若同轮候选缺少优先级或最高优先级并列，整组停止挂载。'
        }
      }
      out.push({ kind: 'name', blocking: false, modules: peers.map(p => p.module.id), evidence })
    }
  }
  return out
}

/** 时间规则按独立的无会话计划登记意图。冲突组只约束同一份挂载计划内的工具。 */
function contacts(items: readonly Item[], target: MixAnalysisSource): MixFinding[] {
  const declarations: MixFinding[] = []
  const senders = items.flatMap(x => {
    const tools = x.module.tools.flatMap(t => {
      const declared = t.permissions.filter(p => p.startsWith('proactive.'))
      if (!declared.length) return []
      const detail = `工具 ${t.id}（${declared.join('、')}）`
      if (isToolBinding(t) && BUILTIN_IMPLEMENTATIONS.get(t.implementation)?.permissions?.some(p => p.startsWith('proactive.'))) {
        return [detail]
      }
      declarations.push({
        kind: 'effect', blocking: false, modules: [x.module.id],
        evidence: `${label(x)} 的${detail} 声明了主动联系权限。工具本身不登记意图，请核对是否仍需保留权限。`,
      })
      return []
    })
    const timers = (x.module.timeRules ?? []).map(rule => `时间规则 ${rule.id}（${rule.action}）`)
    if (!tools.length && !timers.length) return []
    return [{ ...x, timed: timers.length > 0, evidence: `${label(x)} 的${[...tools, ...timers].join('、')}` }]
  })
  if (senders.length === 0) return declarations
  const first = senders[0]
  // 新选入的两项即使来自同一份草稿，也可能在改组后从互斥变成同时生效。
  const mixed = senders.length > 1 && senders.some(x => x.source !== target)
  const group = first.module.conflictGroup
  const grouped = group !== undefined && senders.every(x => x.module.conflictGroup === group)
  const timed = senders.some(x => x.timed)
  let choice = ''
  if (mixed) {
    if (timed) {
      choice = '时间规则与会话工具分开调度，冲突组不能保证不重复。请只保留一份或暂缓合并。'
    } else if (!grouped) {
      choice = '可能重复登记。请只选一份、将相关模块放进同一冲突组或暂缓合并。'
    } else {
      const priorities = senders.map(x => x.module.priority)
      choice = `冲突组 ${group} 让这些工具在同一轮互斥。`
      if (priorities.includes(undefined) || new Set(priorities).size < priorities.length) {
        choice += '注意，若同轮候选缺少优先级或最高优先级并列，整组停止挂载。'
      }
    }
  }
  return [...declarations, {
    kind: 'effect', blocking: mixed && (timed || !grouped), modules: senders.map(x => x.module.id),
    evidence: senders.map(x => x.evidence).join('、') + '可登记主动联系意图。' + choice,
  }]
}

export function analyzeMix(inputs: readonly MixAnalysisSource[]): readonly MixFinding[] {
  if (inputs.length < 2) return []
  const items = inputs.flatMap(source => source.modules.map(module => ({ source, module })))
  return [
    ...analyzeMixNames(inputs), ...namespaceNames(inputs), ...activation(items, inputs[0]),
    ...implementations(items), ...compare(items), ...writes(items), ...contacts(items, inputs[0]),
  ]
}
