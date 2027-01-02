/** 从一个已校验来源生成模块文件。保持原文，只通过共享源码编辑器改写结构化引用。 */
import { isAbsolute } from 'node:path'
import {
  applySourceEdits, classifyFile, isRecord, normalizePath, PACK_ID_PATTERN,
  panelEntries, parseSourceDocument, permissionCovered, renderPanelTemplate, ruleActionPermission,
  runStateWritePermission, switchKeyOf,
  type ModuleManifest, type PackFile, type Playbook, type SourceEdit, type UiNode,
} from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { findFile } from './pack-files.ts'
import { mappedPanelKey, visitActions, type MixSelection } from './mix-references.ts'

export interface MixRewriteInput {
  readonly playbook: Playbook
  readonly modules: readonly ModuleManifest[]
  readonly files: readonly PackFile[]
  readonly selections: readonly MixSelection[]
  readonly panelNames: Readonly<Record<string, string>>
  readonly availableIds: readonly string[]
}

export interface MixRewriteResult {
  readonly files: PackFile[]
  /** 随模块带入的代码 / 界面文件：产物路径与类别（code 与 uiScript 都是 code 类）。 */
  readonly declaredFiles: Array<{ path: string; kind: 'code' | 'ui' }>
  readonly modulePaths: string[]
  readonly panel: Record<string, unknown>
  readonly changes: string[]
  readonly manual: string[]
  readonly blockers: string[]
  readonly notes: string[]
}

/* ── 静态说明符的词法扫描（口径同运行壳 reviewed/entry.ts 的本地实现，不依赖壳） ── */

/** 词法记号：只区分标识符、字符串与标点；字符串的值不含引号。 */
interface SourceToken {
  readonly kind: 'ident' | 'string' | 'punct'
  readonly value: string
}

/** 正则字面量前的上一个记号：这些情况下 `/` 是正则开头，不是除号。 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'else', 'do', 'yield', 'await',
])

const REGEX_PRECEDING_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '=>'])

/**
 * 源码词法扫描：先剥注释与字符串，再做 import 匹配。
 * - 行注释、块注释跳过；
 * - '…' 与 "…" 只留内容；模板字面量的文本跳过，`${…}` 里的代码照常扫描；
 * - 正则字面量按前一个记号判定（启发式），整段跳过，避免里面的引号/花括号打乱状态。
 * 这是守卫，不是解析器：认不出的写法宁可少收说明符，也不把注释/字符串里的字样当成 import。
 */
function tokensOf(source: string): SourceToken[] {
  const tokens: SourceToken[] = []
  const modes: Array<'code' | 'template'> = ['code']
  let braceDepth = 0
  let i = 0
  const n = source.length
  const lastSignificant = (): SourceToken | undefined => tokens[tokens.length - 1]
  const regexAllowed = (): boolean => {
    const previous = lastSignificant()
    if (previous === undefined) return true
    if (previous.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(previous.value)
    return previous.kind === 'punct' && REGEX_PRECEDING_PUNCT.has(previous.value)
  }
  while (i < n) {
    const mode = modes[modes.length - 1]
    const ch = source[i] as string
    if (mode === 'template') {
      if (ch === '\\') i += 2
      else if (ch === '`') {
        modes.pop()
        i += 1
      } else if (ch === '$' && source[i + 1] === '{') {
        modes.push('code')
        braceDepth = 0
        i += 2
      } else i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i)
      i = end < 0 ? n : end + 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let value = ''
      i += 1
      while (i < n) {
        const current = source[i] as string
        if (current === '\\') {
          value += source[i + 1] ?? ''
          i += 2
          continue
        }
        if (current === quote) {
          i += 1
          break
        }
        value += current
        i += 1
      }
      tokens.push({ kind: 'string', value })
      continue
    }
    if (ch === '`') {
      modes.push('template')
      i += 1
      continue
    }
    if (ch === '/' && regexAllowed()) {
      // 正则字面量：跳过字符类里的 /，再跳过 flags。
      i += 1
      let inClass = false
      while (i < n) {
        const current = source[i] as string
        if (current === '\\') {
          i += 2
          continue
        }
        if (current === '[') inClass = true
        else if (current === ']') inClass = false
        else if (current === '/' && !inClass) {
          i += 1
          break
        } else if (current === '\n') break
        i += 1
      }
      while (i < n && /[a-z]/i.test(source[i] as string)) i += 1
      tokens.push({ kind: 'punct', value: 'regex' })
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      tokens.push({ kind: 'punct', value: ch })
      i += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth === 0 && modes.length > 1) {
        modes.pop()
        i += 1
        continue
      }
      braceDepth = Math.max(0, braceDepth - 1)
      tokens.push({ kind: 'punct', value: ch })
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let word = ''
      while (i < n && /[A-Za-z0-9_$]/.test(source[i] as string)) {
        word += source[i]
        i += 1
      }
      tokens.push({ kind: 'ident', value: word })
      continue
    }
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    tokens.push({ kind: 'punct', value: ch })
    i += 1
  }
  return tokens
}

/**
 * 静态模块说明符：from '…'、import('…')、require('…')、副作用 import '…'。
 * 先做词法扫描（剥注释与字符串内容），所以 import 与说明符之间夹着注释也收得到，
 * 而注释或普通字符串里的 from '…' 不会被误当成 import。
 */
function importSpecifiersOf(source: string): string[] {
  const tokens = tokensOf(source)
  const specs: string[] = []
  const add = (spec: string): void => {
    if (!specs.includes(spec)) specs.push(spec)
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as SourceToken
    if (token.kind !== 'ident') continue
    const next = tokens[index + 1]
    if (token.value === 'from') {
      if (next?.kind === 'string') add(next.value)
      continue
    }
    if (token.value !== 'import' && token.value !== 'require') continue
    if (next?.kind === 'string' && token.value === 'import') {
      add(next.value) // 副作用 import '…'
      continue
    }
    if (
      next?.kind === 'punct' &&
      next.value === '(' &&
      tokens[index + 2]?.kind === 'string' &&
      tokens[index + 3]?.kind === 'punct' &&
      tokens[index + 3]?.value === ')'
    ) {
      add((tokens[index + 2] as SourceToken).value)
    }
  }
  return specs
}

/** 模块声明的代码 / 界面文件按角色定名：同模块三个文件不可能撞车。 */
const DECLARED_FILE_FIELDS = [
  { field: 'code', kind: 'code', role: 'code' },
  { field: 'uiScript', kind: 'code', role: 'ui-script' },
  { field: 'ui', kind: 'ui', role: 'ui' },
] as const

interface CarriedFile {
  readonly field: 'code' | 'uiScript' | 'ui'
  readonly file: PackFile
  readonly path: string
  readonly kind: 'code' | 'ui'
}

/**
 * 模块声明的代码 / 界面文件：定位、核对类别，代码再按壳加载时的口径词法扫描静态说明符。
 * 多文件模块（入口 import 其它包内文件）在产物里解析不到，带出去就是装得上、跑不了；
 * 裸包名与 URL 协议运行壳一律拒绝。命中任一条就拦下整个模块。
 * 只认静态字面量说明符：模板字面量动态导入、拼接路径、`new URL(…, import.meta.url)`、
 * `import.meta.resolve` 与壳同口径都不在闸内（已知边界，壳对任何代码包同样漏）。
 */
function collectDeclaredFiles(
  input: MixRewriteInput, from: string, to: string, module: ModuleManifest, result: MixRewriteResult,
): readonly CarriedFile[] | undefined {
  const carried: CarriedFile[] = []
  for (const { field, kind, role } of DECLARED_FILE_FIELDS) {
    const declared = module[field]
    if (declared === undefined) continue
    const file = findFile(input.files, declared)
    if (!file) {
      result.blockers.push(`模块 ${from} 声明的 ${field} 文件不存在`)
      return undefined
    }
    if (classifyFile(file.path, file.text) !== kind) {
      result.blockers.push(`模块 ${from} 声明的 ${field} 不是${kind === 'code' ? '代码' : '界面'}文件：${declared}`)
      return undefined
    }
    // 只扫 code；uiScript 内联进 srcdoc，不查。
    if (field === 'code') {
      for (const spec of importSpecifiersOf(file.text)) {
        if (spec.startsWith('node:')) continue
        if (spec.startsWith('./') || spec.startsWith('../') || isAbsolute(spec)) {
          result.blockers.push(
            `模块 ${from} 的代码 ${declared} 引用了包内其它文件 ${spec}：混搭只带入模块声明的文件，` +
              '这个引用在产物里解析不到。请先把该模块改成单文件，或到开发者模式手工合并。',
          )
          return undefined
        }
        // 其余是 URL 协议或裸包名，运行壳对两者都拒绝，这里合用一条说明。
        result.blockers.push(
          `模块 ${from} 的代码 ${declared} 引用了运行壳不允许的说明符 ${spec}（只允许包内相对路径与 node: 内建）。`,
        )
        return undefined
      }
    }
    const extension = declared.slice(declared.lastIndexOf('.'))
    carried.push({ field, file, path: `modules/${to}/${role}${extension}`, kind })
  }
  return carried
}

type Rename = (name: string) => string
type Change = (key: SourceEdit['path'], before: string | undefined, after: string, insert?: boolean) => void

/** 只随模块携带它实际用到的字段，连同这些字段自己的依赖。 */
function collectPanel(input: MixRewriteInput, wanted: Set<string>, rename: Rename, result: MixRewriteResult): void {
  if (wanted.size === 0) return
  const source = input.playbook.panel && findFile(input.files, input.playbook.panel)
  if (!source || classifyFile(source.path) !== 'data') {
    result.blockers.push('找不到可用的来源面板数据文件')
    return
  }
  const document = parseSourceDocument(source.path, source.text)
  if (!document.ok) {
    result.blockers.push(`${source.path}：${document.problem.reason}`)
    return
  }
  let data: unknown
  try {
    data = document.doc.toJS()
  } catch {
    result.blockers.push(`${source.path} 无法展开面板字段，请核对 YAML 别名`)
    return
  }
  const entries = new Map(panelEntries(data)?.map(entry => [entry.key, entry.field]))
  // Set 的迭代会访问新加入的项，同一键只处理一次，互相依赖也不会死循环。
  for (const key of wanted) {
    const field = entries.get(key)
    if (!isRecord(field)) {
      result.blockers.push(`${source.path} 找不到面板键 ${key}`)
      continue
    }
    const target = rename(key)
    if (!target || target.split('.').includes('__proto__') || Object.hasOwn(result.panel, target)) {
      result.blockers.push(`目标面板键不安全或重名：${target}`)
      continue
    }
    if (key !== target) result.changes.push(`${source.path} · ${key} → ${target}`)
    const output = { ...field }
    if (Array.isArray(field.dependsOn)) {
      output.dependsOn = field.dependsOn.map((dep: string) => {
        wanted.add(dep)
        const next = rename(dep)
        if (next !== dep) result.changes.push(`${source.path} · ${key}.dependsOn：${dep} → ${next}`)
        return next
      })
    }
    result.panel[target] = output
  }
}

/** 先按声明建立精确映射。模块 id 自身可以带点，不能从事件名的第一段猜归属。 */
function moduleReferences(
  modules: readonly ModuleManifest[], rename: Rename, blockers: string[], manual: string[],
) {
  const events = new Map<string, string>()
  const permissions = new Map<string, string>()
  // 只在同一模块同时需要动作权限与固定实现权限时拆分两者。
  const actionOwner = new Map<string, string>()
  for (const module of modules) {
    const to = rename(module.id)
    if (module.id === to) continue
    for (const { name } of module.events?.emit ?? []) {
      events.set(name, to + name.slice(module.id.length))
    }
    // 工具也可以是跨模块处理器的授权载体。只替换动作实际引用的精确权限，不增补缺少的权限。
    visitActions(module, (action, path) => {
      const permission = ruleActionPermission(action, module.id)
      permissions.set(permission, ruleActionPermission(action, to))
      if (path[0] !== 'tools') actionOwner.set(permission, module.id)
    })
    // 迁移自身会写入机器状态，即使没有附加动作。
    if (module.machine?.transitions.length) {
      const permission = runStateWritePermission(module.id)
      permissions.set(permission, runStateWritePermission(to))
      actionOwner.set(permission, module.id)
    }
  }
  const eventName = (name: string) => events.get(name) ?? name
  return (module: ModuleManifest, set: Change) => {
    module.events?.emit.forEach(({ name }, i) => set(['events', 'emit', i, 'name'], name, eventName(name)))
    module.events?.on.forEach(({ event }, i) => set(['events', 'on', i, 'event'], event, eventName(event)))
    visitActions(module, (action, path) => {
      if (action.type === 'emit') set([...path, 'event'], action.event, eventName(action.event))
    })
    module.tools.forEach((tool, i) => {
      // 字面嵌旧模块 id 的权限（如 credential.read.<旧 id>）不在结构化改写范围，列出人工核对。
      if (module.id !== rename(module.id)) {
        for (const permission of tool.permissions) {
          if (permission.includes(module.id) && !permissions.has(permission)) {
            manual.push(`工具 ${tool.id} 的权限 ${permission} 含旧模块名，混搭不改写`)
          }
        }
      }
      // 内置实现要求的固定权限可能正好与动作同名，例如 state.write.affinity。
      const fixed = 'implementation' in tool ? WORKSHOP_IMPLEMENTATIONS.get(tool.implementation)?.permissions : undefined
      const projected = tool.permissions.map((permission, j) => {
        const target = permissions.get(permission)
        if (!target || fixed?.includes(permission)) return permission
        set(['tools', i, 'permissions', j], permission, target)
        return target
      })
      // 固定实现权限或点分前缀可能也覆盖本模块动作。只保留原来有的能力，不为无权限的工具补授权。
      const own = 'actions' in tool ? tool.actions.map(a => ruleActionPermission(a, module.id)) : []
      for (const [permission, target] of permissions) {
        if (actionOwner.get(permission) !== module.id && !own.includes(permission)) continue
        const hadAccess = permissionCovered(tool.permissions, permission)
        const hasAccess = permissionCovered(projected, target)
        if (!hadAccess && hasAccess) {
          blockers.push(`模块 ${module.id} 改名后，工具 ${tool.id} 的权限会额外覆盖 ${target}。请换一个目标编号。`)
        }
        if (hadAccess && !hasAccess) {
          set(['tools', i, 'permissions', projected.length], undefined, target, true)
          projected.push(target)
        }
      }
    })
  }
}

function editBindings(node: UiNode, path: SourceEdit['path'], rename: Rename, set: Change): void {
  if (node.binding?.source === 'panel') {
    const key = node.binding.name
    set([...path, 'binding', 'name'], key, rename(key))
  }
  const visit = (n: UiNode, i: number) => editBindings(n, [...path, 'children', i], rename, set)
  node.children?.forEach(visit)
  for (const key of ['tabs', 'sections'] as const) {
    node[key]?.forEach((item, i) => item.children.forEach((child, j) =>
      editBindings(child, [...path, key, i, 'children', j], rename, set)))
  }
}

/** 仅查字面出现的位置。没有语义推断，不写入或执行这些文件。 */
function listManual(
  input: MixRewriteInput, selected: readonly ModuleManifest[], panel: ReadonlySet<string>, result: MixRewriteResult,
): void {
  const renamedPanel = [...panel].filter(key => mappedPanelKey(input.panelNames, key) !== key)
  const names = [...new Set([...input.modules.flatMap(m => [m.id, ...m.tools.map(t => t.id)]), ...renamedPanel])]
  const references = new Set(panel)
  for (const module of selected) {
    references.add(module.id)
    module.tools.forEach(t => references.add(t.id))
    module.events?.emit.forEach(e => references.add(e.name))
    module.events?.on.forEach(h => references.add(h.event))
    module.state?.forEach(s => references.add(s.name))
    module.reads?.forEach(key => references.add(key))
    if (module.enabledBy) references.add(module.enabledBy)
    const prompt = findFile(input.files, module.prompt)
    if (prompt && classifyFile(prompt.path) === 'data') {
      const prose = renderPanelTemplate(prompt.text, Object.fromEntries((module.reads ?? []).map(key => [key, ''])))
      const mentioned = names.filter(name => prose.includes(name))
      if (mentioned.length) result.manual.push(`${prompt.path} 正文提到 ${mentioned.join('、')}，请人工核对`)
    }
  }
  const terms = [...references]
  for (const file of input.files) {
    if (classifyFile(file.path) === 'data') continue
    const found = terms.filter(name => file.text.includes(name))
    if (found.length) result.manual.push(`${file.path} 含有 ${found.join('、')}，请人工核对源码`)
  }
}

function editPrompt(prompt: PackFile, module: ModuleManifest, rename: Rename, result: MixRewriteResult): string {
  const reads = module.reads ?? []
  const replacements: Record<string, string> = {}
  for (const key of reads) {
    const target = rename(key)
    if (key === target) continue
    if (renderPanelTemplate(prompt.text, { [key]: '' }) !== prompt.text) {
      replacements[key] = `{{panel.${target}}}`
      result.changes.push(`${prompt.path} · {{panel.${key}}} → ${replacements[key]}`)
    }
  }
  return renderPanelTemplate(prompt.text, replacements, { valueMax: Number.MAX_SAFE_INTEGER })
}

export function rewriteMixSource(input: MixRewriteInput): MixRewriteResult {
  const result: MixRewriteResult = {
    files: [], declaredFiles: [], modulePaths: [], panel: {}, changes: [], manual: [], blockers: [], notes: [],
  }
  const names = new Map(input.selections.map(s => [s.from, s.to]))
  const available = new Set(input.availableIds)
  const wanted = new Set<string>()
  const panelName = (key: string) => mappedPanelKey(input.panelNames, key)
  const priorSwitches = new Map<string, string>()
  const newSwitches = new Map<string, { before: string; id: string }>()
  const destinations = new Set<string>()
  if (names.size !== input.selections.length) {
    result.blockers.push('同一来源的同一模块不能重复选择')
    return result
  }
  const rename = (id: string) => names.get(id) ?? id
  const selected = input.modules.filter(m => names.has(m.id))
  const editReferences = moduleReferences(selected, rename, result.blockers, result.manual)
  // 壳按路径去重提示词。保留共享关系，不能按文本相等合并两份独立提示。
  const prompts = new Map<string, PackFile>()
  for (const { from, to, conflictGroup } of input.selections) {
    const index = input.modules.findIndex(m => m.id === from)
    if (index === -1) {
      result.blockers.push(`来源没有模块 ${from}`)
      continue
    }
    const module = input.modules[index]
    const before = switchKeyOf(module)
    const after = switchKeyOf({ id: to, enabledBy: module.enabledBy && panelName(module.enabledBy) })
    const other = newSwitches.get(after)
    if (other && other.before !== before) {
      result.blockers.push(`${from} 和 ${other.id} 改名后共用开关 ${after}，会意外联动。请修改目标编号或面板键。`)
    }
    if (priorSwitches.has(before) && priorSwitches.get(before) !== after) {
      result.manual.push(`原开关 ${before} 拆成 ${priorSwitches.get(before)} 和 ${after}，请核对是否仍需联动。`)
    }
    newSwitches.set(after, { before, id: from })
    priorSwitches.set(before, after)
    const modulePath = input.playbook.modules[index]
    const source = modulePath && findFile(input.files, modulePath)
    const prompt = findFile(input.files, module.prompt)
    if (!source || !prompt) {
      result.blockers.push(`找不到模块 ${from} 的清单或提示词`)
      continue
    }
    if (classifyFile(source.path) !== 'data' || classifyFile(prompt.path) !== 'data') {
      result.blockers.push(`模块 ${from} 的清单或提示词不是数据文件，请先在来源里改正后再混搭`)
      continue
    }
    const path = `modules/${to}/module.yaml`
    const existingPrompt = prompts.get(prompt.path)
    const promptPath = existingPrompt?.path ?? `modules/${to}/prompt.md`
    if (!PACK_ID_PATTERN.test(to) || !normalizePath(path).ok || destinations.has(to)) {
      result.blockers.push(`目标模块标识不合法或重名：${to}`)
      continue
    }
    destinations.add(to)
    // 代码 / 界面文件随模块带入：先定位、核对类别并扫描说明符，命中问题的模块整体拦下。
    const carried = collectDeclaredFiles(input, from, to, module, result)
    if (carried === undefined) continue

    const edits: SourceEdit[] = []
    const set: Change = (key, before, after, insert) => {
      if (after === before) return
      edits.push({ op: insert ? 'insert' : 'set', file: source.path, path: key, value: after })
      result.changes.push(`${source.path} · ${key.join('.')}：${before ?? '未设置'} → ${after}`)
    }
    if (source.path !== path) result.changes.push(`${source.path} → ${path}`)
    set(['id'], from, to)
    set(['prompt'], module.prompt, promptPath)
    for (const item of carried) {
      set([item.field], item.file.path, item.path)
      result.changes.push(
        `带入${item.kind === 'code' ? '代码' : '界面'}文件 ${item.file.path} → ${item.path}`,
      )
    }
    if (conflictGroup !== undefined) set(['conflictGroup'], module.conflictGroup, conflictGroup)
    const dependency = (field: 'requires' | 'usesIfActive', id: string) => {
      if (!names.has(id) && available.has(id)) {
        result.manual.push(`${from} 的 ${field} 仍指向 ${id}，原模块未选入，请核对目标里的同名模块能否替代。`)
      }
      return rename(id)
    }
    module.requires?.forEach((id, i) => {
      const target = dependency('requires', id)
      if (!available.has(target)) result.blockers.push(`${from} 缺少模块依赖 ${target}`)
      set(['requires', i], id, target)
    })
    // 先算出完整弱关联，删除某项后其余项的原下标不再适用于写回自检。
    const weak = module.usesIfActive ?? []
    const kept = weak.map(id => dependency('usesIfActive', id)).filter(target => {
      if (available.has(target)) return true
      result.notes.push(`${from} 的弱关联 ${target} 未选入，已去掉该关联`)
      return false
    })
    if (weak.length !== kept.length || weak.some((id, i) => id !== kept[i])) {
      edits.push({ op: 'set', file: source.path, path: ['usesIfActive'], value: kept })
      result.changes.push(`${source.path} · usesIfActive：${weak.join('、')} → ${kept.join('、') || '无'}`)
    }
    if (module.timeRules?.length) {
      edits.push({ op: 'remove', file: source.path, path: ['timeRules'] })
      result.notes.push(`${from} 的定时任务不会带入：${module.timeRules.map(rule => rule.id).join('、')}`)
    }
    if (module.timeLimits !== undefined) edits.push({ op: 'remove', file: source.path, path: ['timeLimits'] })
    // 凭据绑定不带入（#125）：混搭不带入凭据绑定，运行期没有读取方；在预览里说明，需要时到目标包重新声明。
    if (module.credentials?.length) {
      edits.push({ op: 'remove', file: source.path, path: ['credentials'] })
      result.notes.push(
        `${from} 的凭据绑定不会带入：${module.credentials.join('、')}（混搭不带入凭据绑定；需要时到目标包重新声明）`,
      )
    }
    // 声明随模块保留，但授权在运行壳按目标包重新核对：联网与模型默认阻断。
    if (module.network?.length) {
      result.notes.push(`带入联网声明：${module.network.map(host => host.host).join('、')}；到运行壳仍须授权（默认阻断）`)
    }
    if (module.model) result.notes.push('带入模型声明；到运行壳仍须授权')
    editReferences(module, set)
    if (module.enabledBy !== undefined) {
      wanted.add(module.enabledBy)
      set(['enabledBy'], module.enabledBy, panelName(module.enabledBy))
    }
    module.reads?.forEach((key, i) => {
      wanted.add(key)
      const target = panelName(key)
      set(['reads', i], key, target)
      if (key !== target) {
        for (const tool of module.tools) {
          if ('implementation' in tool) {
            result.manual.push(`${from} 的 ${tool.implementation} 可能固定读取 ${key}，请核对改成 ${target} 后能否继续读取。`)
          }
        }
      }
    })
    if (module.uiView) editBindings(module.uiView.root, ['uiView', 'root'], panelName, set)
    const rewrittenPrompt = editPrompt(prompt, module, panelName, result)
    const rewritten = applySourceEdits([source], edits)
    if (!rewritten.ok) {
      for (const problem of rewritten.problems) result.blockers.push(`${source.path}：${problem.reason}`)
      continue
    }
    result.modulePaths.push(path)
    result.files.push({ path, text: rewritten.files[0].text })
    // 清单改写成功后才带入文件：模块在前面任何一步被拦下时，结果里不留半套文件。
    for (const item of carried) {
      result.files.push({ path: item.path, text: item.file.text })
      result.declaredFiles.push({ path: item.path, kind: item.kind })
    }
    if (!existingPrompt) {
      const copy = { path: promptPath, text: rewrittenPrompt }
      prompts.set(prompt.path, copy)
      result.files.push(copy)
    } else if (existingPrompt.text !== rewrittenPrompt) {
      result.blockers.push(`共用的提示词 ${prompt.path} 改写后内容不一致，请核对各模块读取的面板键。`)
    }
  }
  collectPanel(input, wanted, panelName, result)
  listManual(input, selected, wanted, result)
  return result
}
