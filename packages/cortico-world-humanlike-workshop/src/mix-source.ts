/** 只读工坊草稿。已导入的包与手写草稿共用父包候选的正式校验和来源摘要。 */
import { parse } from 'yaml'
import {
  MAX_BUNDLE_BYTES, MAX_FILE_BYTES, PACK_ID_PATTERN, PACK_IMPLEMENTATION,
  classifyFile, isPackFileKind, isRecord, packContentHash, panelEntries,
  type ModuleManifest,
} from 'humanlike-playbook-schema'
import type { WorkshopPaths } from './config.ts'
import { readDraft } from './draft.ts'
import { checkDraftName, listDrafts } from './editor.ts'
import { findFile } from './pack-files.ts'
import type { MixSelection } from './mix-references.ts'
import { candidateFromFiles, type ParentCandidate } from './parents.ts'
import { realOrUndefined } from './paths.ts'

export interface MixDraft extends ParentCandidate {
  readonly name: string
  readonly hash: string
  readonly modules: readonly ModuleManifest[]
  readonly panelKeys: readonly string[]
}

export interface PickedSource {
  readonly draft: MixDraft
  readonly kind: 'pack' | 'module'
  readonly selections: readonly MixSelection[]
  readonly panelNames: Readonly<Record<string, string>>
}

/** 仅返回 editor 列表里的条目，拒绝任意路径和同一个目录的多次选择。 */
export function mixReader(paths: WorkshopPaths) {
  const listed = listDrafts(paths)
  if (!listed.ok) throw new Error(listed.reason)
  const used = new Set<string>()
  return (raw: unknown): MixDraft => {
    const name = checkDraftName(raw)
    if (typeof name !== 'string') throw new Error(name.reason)
    const entry = listed.drafts.find(item => item.name === name)
    const path = entry && realOrUndefined(entry.path)
    if (!path) throw new Error(`请从工坊的草稿列表中选择有效草稿：${name}`)
    if (used.has(path)) throw new Error(`草稿「${name}」已选过，不能重复选择或合入自身。`)
    used.add(path)
    const read = readDraft(paths.draftsRoot, name)
    if (!read.ok) throw new Error(read.reason)
    const checked = candidateFromFiles(read.files, 'draft', path)
    if (!checked.ok) throw new Error(`草稿「${name}」${checked.rejected.reason}`)
    const { candidate, modules } = checked
    const panel = candidate.playbook.panel && findFile(read.files, candidate.playbook.panel)
    const panelKeys = panel ? (panelEntries(parse(panel.text)) ?? []).map(item => item.key) : []
    return { ...candidate, name, modules, panelKeys, hash: packContentHash(read.files) }
  }
}

export function mixSourceInfo(draft: MixDraft) {
  const { name, hash, id, version, digest, panelKeys, playbook } = draft
  // 根清单里不挂在任何模块上的 code / ui 不随混搭走：选源页的「跳过」要和实际带入口径一致。
  const attached = new Set(
    draft.modules.flatMap(m => [m.code, m.uiScript, m.ui].filter((path): path is string => path !== undefined)),
  )
  const unattached = (paths: readonly string[] | undefined) => (paths ?? []).some(path => !attached.has(path))
  return {
    ok: true, name, hash, id, version, sourceDigest: digest, panelKeys, license: draft.meta.license,
    excluded: [
      ...(playbook.always ? ['全局提示'] : []),
      ...(playbook.style ? ['基础语感'] : []),
      ...(playbook.scripts?.length ? ['脚本'] : []),
      ...(unattached(playbook.code) ? ['未挂模块的代码'] : []),
      ...(unattached(playbook.ui) ? ['未挂模块的界面'] : []),
    ],
    modules: draft.modules.map(m => ({
      id: m.id, requires: m.requires ?? [], usesIfActive: m.usesIfActive ?? [], credentials: m.credentials ?? [],
      permissions: [...new Set(m.tools.flatMap(t => t.permissions))],
      resources: [m.prompt, m.code, m.ui, m.uiScript].filter(Boolean),
      conflictGroup: m.conflictGroup, priority: m.priority,
      timed: Boolean(m.timeRules?.length),
      hasCode: Boolean(m.code || m.ui || m.uiScript ||
        m.tools.some(t => 'implementation' in t && t.implementation === PACK_IMPLEMENTATION)),
    })),
  }
}

export function requireDataDraft(draft: MixDraft, expected: unknown): void {
  if (expected !== draft.hash) throw new Error('目标草稿已变化，请刷新后重新预览。')
  if (draft.playbook.derived) throw new Error('请选择普通单包作为目标。派生草稿请先用展开功能另存为独立包。')
  // 目标可以是含代码 / 脚本 / 界面文件的普通草稿（带出去走签名打包）；binary 与 unknown 仍拒。
  if (draft.files.some(f => !isPackFileKind(classifyFile(f.path, f.text)))) {
    throw new Error('目标草稿含二进制或未知类型的文件，不能在这里合并。')
  }
}

/** 只接受来源、目标标识和字段映射。文件内容、模块声明和映射摘要全部由服务端重读。 */
export function readChoices(raw: unknown, read: (name: unknown) => MixDraft): PickedSource[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) throw new Error('一次请选择 1 到 32 份来源草稿。')
  let remaining = MAX_BUNDLE_BYTES
  return raw.map((choice): PickedSource => {
    if (!isRecord(choice) || (choice.kind !== 'pack' && choice.kind !== 'module')) {
      throw new Error('请选择整包或模块。')
    }
    const draft = read(choice.name)
    if (draft.hash !== choice.hash) throw new Error(`来源「${draft.name}」已变化，请重新选择并预览。`)
    for (const file of draft.files) remaining -= Buffer.byteLength(file.text)
    if (remaining < 0) throw new Error('所选来源的文件总量超过分发文件的大小上限，请减少来源。')
    const items = choice.selections
    if (!Array.isArray(items) || items.length === 0 || items.length > draft.modules.length) {
      throw new Error(`请检查「${draft.name}」选中的模块。`)
    }
    const selections = items.map(item => {
      if (!isRecord(item) || typeof item.from !== 'string' || !draft.modules.some(m => m.id === item.from)
        || typeof item.to !== 'string' || !PACK_ID_PATTERN.test(item.to)) {
        throw new Error(`「${draft.name}」原模块不存在或目标编号不合法，请检查模块名。`)
      }
      const group = item.conflictGroup
      if (group !== undefined && (typeof group !== 'string' || !group.trim() || Buffer.byteLength(group) > MAX_FILE_BYTES)) {
        throw new Error('冲突组名无效。')
      }
      return { from: item.from, to: item.to, ...(group === undefined ? {} : { conflictGroup: group }) }
    })
    if (new Set(selections.map(s => s.from)).size !== items.length) throw new Error('同一来源的模块只能选一次。')
    const renames = choice.panelNames === undefined ? {} : choice.panelNames
    if (!isRecord(renames)) throw new Error('请检查面板键映射。')
    const panelNames = Object.fromEntries(Object.entries(renames).map(([key, value]) => {
      if (!draft.panelKeys.includes(key) || typeof value !== 'string' || !value || value.split('.').includes('__proto__')) {
        throw new Error(`无法改名的面板键：${key}`)
      }
      return [key, value]
    }))
    const kind = selections.length === draft.modules.length ? choice.kind : 'module'
    return { draft, kind, selections, panelNames }
  })
}
