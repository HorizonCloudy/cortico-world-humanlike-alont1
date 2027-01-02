/** 将多个已校验来源装配成普通单包。只在内存生成候选，绝不把来源映射塞进 Playbook。 */
import { createHash } from 'node:crypto'
import { stringify } from 'yaml'
import {
  applySourceEdits, normalizePath, packContentHash, undeclaredPackFiles, validatePack,
  type PackFile, type SourceEdit,
} from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { analyzeMix, analyzeMixNames, type MixAnalysisSource } from './mix-analysis.ts'
import type { MixMapping } from './mix-history.ts'
import { mappedPanelKey } from './mix-references.ts'
import { rewriteMixSource, type MixRewriteResult } from './mix-rewrite.ts'
import type { MixDraft, PickedSource } from './mix-source.ts'
import { ROOT_FILE_PATH } from './pack-meta.ts'

/** 有冲突就中止，绝不按添加顺序覆盖。根清单、已有面板只改动新增的引用。 */
function assemble(target: MixDraft, parts: readonly MixRewriteResult[], blockers: string[]): readonly PackFile[] {
  const panelPath = target.playbook.panel ?? 'panel/fields.yaml'
  const panel = new Map<string, unknown>()
  const files: PackFile[] = [...target.files]
  const edits: SourceEdit[] = []
  const taken = new Set(target.panelKeys)
  let index = target.modules.length
  for (const part of parts) {
    for (const [key, field] of Object.entries(part.panel)) {
      if (taken.has(key)) blockers.push(`目标面板键「${key}」重名。请为来源字段改名。`)
      taken.add(key)
      panel.set(key, field)
    }
    for (const path of part.modulePaths) {
      edits.push({ file: ROOT_FILE_PATH, path: ['modules', index++], op: 'insert', value: path })
    }
    files.push(...part.files)
  }
  // 带入的代码 / 界面文件追加到根清单：键不存在一条整键 set，存在只 insert；同一键不混用两种写法。
  for (const kind of ['code', 'ui'] as const) {
    const paths = parts.flatMap(part => part.declaredFiles.filter(file => file.kind === kind).map(file => file.path))
    if (paths.length === 0) continue
    const base = target.playbook[kind]?.length ?? 0
    if (base === 0) {
      edits.push({ file: ROOT_FILE_PATH, path: [kind], op: 'set', value: [...paths] })
    } else {
      paths.forEach((path, k) =>
        edits.push({ file: ROOT_FILE_PATH, path: [kind, base + k], op: 'insert', value: path }))
    }
  }
  if (panel.size > 0 && target.playbook.panel === undefined) {
    files.push({ path: panelPath, text: stringify(Object.fromEntries(panel)) })
    edits.push({ file: ROOT_FILE_PATH, path: ['panel'], op: 'set', value: panelPath })
  } else {
    for (const [key, value] of panel) edits.push({ file: panelPath, path: [key], op: 'set', value })
  }
  const paths = new Set<string>()
  for (const file of files) {
    const normal = normalizePath(file.path)
    if (!normal.ok || paths.has(normal.path.toLowerCase())) blockers.push(`文件路径冲突或不合法：${file.path}`)
    if (normal.ok) paths.add(normal.path.toLowerCase())
  }
  if (blockers.length) return []
  const next = applySourceEdits(files, edits)
  if (!next.ok) {
    blockers.push(...next.problems.map(p => `${p.file ?? ROOT_FILE_PATH} · ${p.reason}`))
    return []
  }
  return next.files
}

function facts(draft: MixDraft): MixAnalysisSource {
  return { key: draft.name, id: draft.id, version: draft.version, modules: draft.modules,
    files: draft.files, panelIds: draft.panelKeys }
}

export function planMix(target: MixDraft, sources: readonly PickedSource[]) {
  const ids = target.modules.map(m => m.id)
  const mapping: MixMapping[] = []
  const blockers: string[] = []
  for (const { draft, kind, selections } of sources) {
    for (const { from, to } of selections) {
      if (ids.includes(to)) blockers.push(`目标模块「${to}」重名。请改名或只选一份。`)
      ids.push(to)
      mapping.push({ sourceId: draft.id, sourceVersion: draft.version, sourceDigest: draft.digest, kind, from, to })
    }
  }
  const parts = sources.map(({ draft, selections, panelNames }) =>
    rewriteMixSource({ ...draft, selections, panelNames, availableIds: ids }))
  const collect = (field: 'changes' | 'manual' | 'notes' | 'blockers') => parts.flatMap((part, i) =>
    [...new Set(part[field])].map(line => `${sources[i].draft.name} · ${line}`))
  const changes = collect('changes')
  const manual = collect('manual')
  const notes = collect('notes')
  blockers.push(...collect('blockers'))
  const files = assemble(target, parts, blockers)
  let comparisons: readonly MixAnalysisSource[] | undefined
  if (!blockers.length) {
    const checked = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
    if (!checked.ok) {
      blockers.push(...checked.issues.map(issue =>
        [issue.file, issue.field, issue.code, issue.message].filter(Boolean).join(' · ')))
    } else {
      const extras = undeclaredPackFiles(files, checked.playbook, checked.modules)
      if (extras.length) blockers.push(`缺少文件引用，不能打包：${extras.join('、')}`)
      // 依据正式解析后的候选做最终判断，已经改名或剔除的配置不再拦截。
      const byId = new Map(checked.modules.map(m => [m.id, m]))
      comparisons = sources.map(({ draft, selections }, i) => ({
        ...facts(draft), modules: selections.map(({ to }) => byId.get(to)!),
        panelIds: Object.keys(parts[i].panel), files: parts[i].files,
      }))
    }
  }
  // 未通过正式校验时只核对当前选择的目标名称，不能拿来源的旧名、未选字段做结论。
  const findings = comparisons
    ? analyzeMix([facts(target), ...comparisons])
    : analyzeMixNames([facts(target), ...sources.map(({ draft, selections, panelNames }, i) => {
      const rename = (key: string) => mappedPanelKey(panelNames, key)
      return {
        ...facts(draft), panelIds: Object.keys(parts[i].panel),
        modules: selections.map(({ from, to }) => {
          const m = draft.modules.find(module => module.id === from)!
          return { ...m, id: to, enabledBy: m.enabledBy && rename(m.enabledBy), reads: m.reads?.map(rename) }
        }),
      }
    })])
  blockers.push(...findings.filter(issue => issue.blocking).map(issue => issue.evidence))
  const permissions = (data: readonly MixAnalysisSource[]) =>
    new Set(data.flatMap(source => source.modules.flatMap(m => m.tools.flatMap(t => t.permissions))))
  const existing = permissions([facts(target)])
  const added = [...permissions(comparisons ?? [])].filter(p => !existing.has(p))
  const problems = [...new Set(blockers)]
  const previewId = problems.length ? undefined : createHash('sha256').update(JSON.stringify([
    target.name, target.hash, sources.map(s => [s.draft.name, s.draft.hash, s.kind, s.selections, s.panelNames]),
    packContentHash(files),
  ])).digest('hex')
  const preview = { ok: true, previewId, changes, manual, notes, mapping, findings, added, blockers: problems }
  return { preview, files }
}
