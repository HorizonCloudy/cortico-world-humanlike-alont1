/** 多个模块融成一个。只有触发条件和提示词可取自其他来源，其余沿用基础模块。 */
import { isDeepStrictEqual } from 'node:util'
import {
  applySourceEdits, classifyFile, isRecord, MAX_FILE_BYTES, packContentHash, validatePack,
  type ModuleManifest, type SourceEdit,
} from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { analyzeMix } from './mix-analysis.ts'
import { planMix } from './mix-plan.ts'
import { mixReader, readChoices, requireDataDraft, type MixDraft } from './mix-source.ts'
import { findFile } from './pack-files.ts'
import type { WorkshopPaths } from './config.ts'
import type { Choices } from './fusion-model.ts'

export function readFusion(paths: WorkshopPaths, input: Record<string, unknown>) {
  const read = mixReader(paths)
  const target = read(input.name)
  requireDataDraft(target, input.expectedHash)
  const sources = readChoices(input.sources, read)
  const items = sources.flatMap(source => source.selections.map(selection => {
    const { draft } = source
    const i = draft.modules.findIndex(m => m.id === selection.from)
    const module = draft.modules[i]
    const file = draft.playbook.modules[i]
    const prompt = findFile(draft.files, module.prompt)
    if (!prompt || classifyFile(prompt.path, prompt.text) !== 'data' || module.code || module.ui || module.uiScript) {
      throw new Error('融合只接受纯数据模块，请去掉含代码或界面的选项。')
    }
    return { source, selection, module, file, prompt: prompt.text }
  }))
  if (items.length < 2) throw new Error('请至少选择两个模块进行融合。')
  const request = { name: target.name, expectedHash: target.hash,
    sources: sources.map(({ draft, kind, selections, panelNames }) =>
      ({ name: draft.name, hash: draft.hash, kind, selections, panelNames })) }
  return { target, sources, items, request }
}

type Inputs = ReturnType<typeof readFusion>

function facts(m: ModuleManifest) {
  return {
    when: m.when, unless: m.unless, inject: m.inject,
    requires: m.requires ?? [], usesIfActive: m.usesIfActive ?? [],
    permissions: [...new Set(m.tools.flatMap(t => t.permissions))],
  }
}

export function evidence({ target, sources, items }: Inputs) {
  const group = (draft: MixDraft, modules: readonly ModuleManifest[]) => ({
    key: draft.name, id: draft.id, version: draft.version, modules, files: draft.files, panelIds: draft.panelKeys,
  })
  const findings = analyzeMix([group(target, target.modules), ...sources.map(s =>
    group(s.draft, items.filter(item => item.source === s).map(item => item.module)))])
  const first = items[0]
  const original = findFile(first.source.draft.files, first.file)!.text
  const reference = facts(first.module)
  return {
    findings,
    modules: items.map(({ source, module, file, prompt }) => {
      const fields = facts(module)
      const keys = Object.keys(fields) as (keyof typeof fields)[]
      const changed = keys.filter(key => !isDeepStrictEqual(fields[key], reference[key]))
      return {
        label: `${source.draft.name} / ${module.id}`, file, promptFile: module.prompt, ...fields, prompt,
        changed, sameManifest: findFile(source.draft.files, file)!.text === original, samePrompt: prompt === first.prompt,
      }
    }),
  }
}

export function impact({ target, items }: Inputs, base: number) {
  const { selection, module } = items[base]
  const { requires, usesIfActive, permissions } = facts(module)
  const existing = new Set(target.modules.flatMap(m => facts(m).permissions))
  return { target: selection.to, requires, usesIfActive, added: permissions.filter(p => !existing.has(p)) }
}

export interface Proposal {
  trigger: number
  prompt: string | null
}

export function proposal(raw: unknown, count: number): Proposal {
  if (!isRecord(raw) || Object.keys(raw).length !== 2 ||
      typeof raw.trigger !== 'number' || !Number.isInteger(raw.trigger) || raw.trigger < 0 || raw.trigger >= count ||
      !(raw.prompt === null || (typeof raw.prompt === 'string' && raw.prompt.trim() && Buffer.byteLength(raw.prompt) <= MAX_FILE_BYTES))) {
    throw new Error('模型只能给出所选范围内的触发来源和提示词正文。')
  }
  return { trigger: raw.trigger, prompt: raw.prompt }
}

/** 生成与采纳都从原文件重建。面板和模型都没有提供路径或任意编辑指令的入口。 */
export function candidate({ target, items }: Inputs, choices: Choices, proposal: Proposal) {
  const base = items[choices.base]
  const { draft } = base.source
  const { when, unless } = items[proposal.trigger].module
  const text = proposal.prompt ?? items[choices.prompt].prompt
  const edits: SourceEdit[] = []
  for (const key of ['when', 'unless'] as const) {
    const value = items[proposal.trigger].module[key]
    if (!isDeepStrictEqual(value, base.module[key])) edits.push({ file: base.file, path: [key], op: 'set', value })
  }
  const edited = applySourceEdits(draft.files, edits)
  if (!edited.ok) throw new Error(edited.problems[0].reason)
  const prompt = findFile(edited.files, base.module.prompt)
  if (!prompt) throw new Error('找不到基础模块的提示词。')
  const source = {
    ...draft, files: edited.files.map(f => f === prompt ? { ...f, text } : f),
    modules: draft.modules.map(m => m === base.module ? { ...m, when, unless } : m),
  }
  const { files, preview } = planMix(target, [{
    ...base.source, draft: source, kind: 'module', selections: [base.selection],
  }])
  if (!preview.previewId) throw new Error(preview.blockers.join('；'))
  const checked = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!checked.ok) throw new Error(checked.issues.map(i => i.message).join('；'))
  const result = checked.modules.find(m => m.id === base.selection.to)!
  const body = findFile(files, result.prompt)!.text
  const locked = items[choices.trigger].module
  if (choices.lockTrigger && (!isDeepStrictEqual(locked.when, result.when) || !isDeepStrictEqual(locked.unless, result.unless))) {
    throw new Error('候选改变了锁定的触发条件。')
  }
  if (choices.lockPrompt && body !== items[choices.prompt].prompt) throw new Error('候选改变了锁定的提示词。')
  if (choices.noNewPermissions && preview.added.length) throw new Error('已锁定不新增权限，候选新增了 ' + preview.added.join('、'))
  const mapping = [...new Set([choices.base, proposal.trigger, choices.prompt])].map(i => {
    const { source: { draft: from }, module } = items[i]
    return { sourceId: from.id, sourceVersion: from.version, sourceDigest: from.digest,
      kind: 'module' as const, from: module.id, to: result.id }
  })
  const before = new Map(target.files.map(f => [f.path, f.text]))
  const differences = files.filter(f => before.get(f.path) !== f.text)
    .map(f => (before.has(f.path) ? '修改 ' : '新增 ') + f.path)
  if (!isDeepStrictEqual(base.module.when, result.when) || !isDeepStrictEqual(base.module.unless, result.unless)) {
    differences.push(`触发条件由 ${JSON.stringify(base.module.when)} 改为 ${JSON.stringify(result.when)}，排除条件由 ${JSON.stringify(base.module.unless)} 改为 ${JSON.stringify(result.unless)}`)
  }
  return { files, preview: { ...preview, mapping, differences, ...facts(result), prompt: body,
    originalPrompt: body === base.prompt ? undefined : base.prompt,
    previewId: packContentHash(files) } }
}
