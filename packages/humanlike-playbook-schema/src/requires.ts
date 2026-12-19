/**
 * 模块依赖（requires，ADR 0006）：图的判定只有这一份。
 *
 * - 缺失：依赖的模块 id 不在本包里；
 * - 成环：沿依赖边走回自己（自依赖也算环），整条环上的模块都报。
 *
 * 挂载期由 planTurn 摘除依赖未挂载的模块；这里只做静态图判定。
 */

/** 依赖图的一条问题。 */
export interface RequiresIssue {
  readonly kind: 'missing' | 'cycle'
  /** 报问题的模块（cycle 时是环上的每个模块各一条）。 */
  readonly moduleId: string
  /** missing 时缺的 id；cycle 时是环路径（首尾相同）。 */
  readonly detail: readonly string[]
}

/** 有依赖声明的模块的最小形状。 */
export interface RequiresNode {
  readonly id: string
  readonly requires?: readonly string[]
}

/**
 * 检查依赖图：先查缺失，再查环。
 * 去重与顺序稳定（按模块声明顺序、依赖声明顺序），同一条环只报一次。
 */
export function requiresIssues(modules: readonly RequiresNode[]): RequiresIssue[] {
  const known = new Set(modules.map((module) => module.id))
  const issues: RequiresIssue[] = []

  for (const module of modules) {
    for (const dependency of module.requires ?? []) {
      if (!known.has(dependency)) {
        issues.push({ kind: 'missing', moduleId: module.id, detail: [dependency] })
      }
    }
  }

  const byId = new Map(modules.map((module) => [module.id, module] as const))
  const reported = new Set<string>()
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []

  const visit = (id: string): void => {
    const module = byId.get(id)
    if (module === undefined) return
    const seen = state.get(id)
    if (seen === 'done') return
    if (seen === 'visiting') {
      const at = stack.lastIndexOf(id)
      const cycle = [...stack.slice(at), id]
      // 同一环可能从不同入口再遇到：按环上 id 的有序集合去重。
      const signature = [...new Set(cycle)].sort().join('\u0000')
      if (!reported.has(signature)) {
        reported.add(signature)
        for (const member of new Set(cycle)) {
          issues.push({ kind: 'cycle', moduleId: member, detail: cycle })
        }
      }
      return
    }
    state.set(id, 'visiting')
    stack.push(id)
    for (const dependency of module.requires ?? []) visit(dependency)
    stack.pop()
    state.set(id, 'done')
  }

  for (const module of modules) visit(module.id)
  return issues
}
