/** 混搭选择与引用位置。改写和冲突分析必须看到同一组动作。 */
import type { ModuleManifest, RuleAction, SourceEdit } from 'humanlike-playbook-schema'

export interface MixSelection {
  readonly from: string
  readonly to: string
  readonly conflictGroup?: string
}

export function mappedPanelKey(renames: Readonly<Record<string, string>>, key: string): string {
  return Object.hasOwn(renames, key) ? renames[key] : key
}

/** 只遍历 schema 中定义的动作列表，避开 payload 与 x- 备注。 */
export function visitActions(
  module: ModuleManifest,
  visit: (action: RuleAction, path: SourceEdit['path'], origin: string) => void,
): void {
  const group = (actions: readonly RuleAction[], path: SourceEdit['path'], origin: string) =>
    actions.forEach((action, i) => visit(action, [...path, 'actions', i], origin))
  module.rules?.forEach((rule, i) => group(rule.actions, ['rules', i], `规则 ${rule.id} `))
  const machine = module.machine
  machine?.transitions.forEach((t, i) =>
    group(t.actions, ['machine', 'transitions', i], `状态机 ${machine.id} 的迁移 ${t.id} `))
  module.events?.on.forEach((h, i) => group(h.actions, ['events', 'on', i], `事件处理器 ${h.event} `))
  module.tools.forEach((tool, i) => {
    if ('actions' in tool) group(tool.actions, ['tools', i], `工具 ${tool.id} `)
  })
}
