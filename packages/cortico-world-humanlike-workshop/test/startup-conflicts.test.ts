/**
 * #118 工坊侧验收：
 * - 保存闸在落盘前指出 defaultEnabled 与面板 default 冲突的两处位置、group 不一致等声明冲突；
 * - workshop_validate 与调试给出 usesIfActive 弱关联与启停意愿的作者提示；
 * - 跨包往返：工坊保存草稿 → 壳 loadPack 装载 → 启停纯函数结果一致。
 */
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { packContentHash, resolveStartup } from 'humanlike-playbook-schema'
import type { PackFile } from 'humanlike-playbook-schema'
import { loadPack } from 'cortico-world-humanlike-remake/src/loader.ts'
import { commitDraft } from '../src/editor.ts'
import { debugWorkshopPack } from '../src/debug.ts'
import { resolveWorkshopPaths } from '../src/config.ts'
import { TOOL_VALIDATE } from '../src/index.ts'
import { call, callContext, harness, isFailed, textOf } from './helpers/harness.ts'
import { writeDraft } from './helpers/draft.ts'

function moduleYaml(id: string, extra = ''): string {
  const lines = [
    `id: ${id}`,
    'when: [always]',
    'unless: []',
    'inject: [static_prefix]',
    `prompt: modules/${id}/prompt.md`,
  ]
  if (extra.trim() !== '') lines.push(extra.trimEnd())
  lines.push('tools: []', '')
  return lines.join('\n')
}

function panelField(key: string, def: boolean): string {
  return [
    `${key}:`,
    '  type: boolean',
    `  default: ${def}`,
    `  label: ${key}`,
    '  description: 测试开关',
    '  storage: 壳的设置命名空间',
    '  privacy: 不读取聊天以外的数据',
    '  recover: 在面板里重新打开即可',
  ].join('\n')
}

function filesOf(
  mods: readonly { readonly id: string; readonly extra?: string }[],
  panel: readonly string[] = [],
): PackFile[] {
  const files: PackFile[] = [
    {
      path: 'playbook.yaml',
      text: [
        'id: workshop-startup',
        "version: '0.1.0'",
        'schemaVersion: 2',
        'hostApi: 6',
        `modules: [${mods.map((m) => `modules/${m.id}/module.yaml`).join(', ')}]`,
        ...(panel.length > 0 ? ['panel: panel/fields.yaml'] : []),
        '',
      ].join('\n'),
    },
  ]
  for (const m of mods) {
    files.push(
      { path: `modules/${m.id}/module.yaml`, text: moduleYaml(m.id, m.extra ?? '') },
      { path: `modules/${m.id}/prompt.md`, text: `${m.id} 的提示词。\n` },
    )
  }
  if (panel.length > 0) files.push({ path: 'panel/fields.yaml', text: `${panel.join('\n')}\n` })
  return files
}

interface CommitFailure {
  readonly ok: false
  readonly reason: string
  readonly issues?: Array<{
    code: string
    field?: string
    message: string
    remedy?: string
    relatedIds?: readonly string[]
  }>
}

test('#118 工坊保存闸：defaultEnabled 与面板 default 冲突指出两处位置，原稿不变', async (t) => {
  const h = await harness(t)
  const original = filesOf(
    [{ id: 'a', extra: 'enabledBy: a.enabled\nstartup: { mode: optional, defaultEnabled: true }' }],
    [panelField('a.enabled', true)],
  )
  writeDraft(h.draftsRoot, 'conflict', original)

  const next = filesOf(
    [{ id: 'a', extra: 'enabledBy: a.enabled\nstartup: { mode: optional, defaultEnabled: false }' }],
    [panelField('a.enabled', true)],
  )
  const resolved = resolveWorkshopPaths(h.dataDir, '')
  assert.ok(resolved.ok)
  const result = commitDraft(
    resolved.paths,
    'conflict',
    original,
    next,
    packContentHash(original),
  ) as CommitFailure | { ok: true }

  assert.equal(result.ok, false, '冲突包不能被保存')
  if (!result.ok) {
    const hit = result.issues?.find((i) => i.code === 'E_STARTUP_SHAPE')
    assert.ok(hit, `issues 里应有 E_STARTUP_SHAPE：${JSON.stringify(result.issues)}`)
    const text = `${hit.field ?? ''} ${hit.message} ${hit.remedy ?? ''} ${(hit.relatedIds ?? []).join(' ')}`
    assert.ok(text.includes('modules/a/module.yaml'), text)
    assert.ok(text.includes('panel/fields.yaml'), text)
    assert.ok(text.includes('a.enabled'), text)
    assert.ok((hit.relatedIds ?? []).length >= 2)
  }
  assert.equal(
    readFileSync(join(h.draftsRoot, 'conflict', 'modules/a/module.yaml'), 'utf8'),
    original.find((f) => f.path === 'modules/a/module.yaml')?.text,
    '保存闸在落盘前拦截，原稿不变',
  )
})

test('#118 工坊保存闸：group 模式/默认值不一致拒存并列出组内模块；editor RPC 表单保存也拦截', async (t) => {
  const h = await harness(t)
  const good = filesOf([
    { id: 'a', extra: 'group: duo\nstartup: { mode: optional, defaultEnabled: true }' },
    { id: 'b', extra: 'group: duo\nstartup: { mode: optional, defaultEnabled: true }' },
  ])
  writeDraft(h.draftsRoot, 'group-save', good)
  const resolved = resolveWorkshopPaths(h.dataDir, '')
  assert.ok(resolved.ok)

  // 直接保存通道（commitDraft）：bad 草稿 group 成员一个 required 一个 optional。
  const bad = filesOf([
    { id: 'a', extra: 'group: duo\nstartup: { mode: required }' },
    { id: 'b', extra: 'group: duo\nstartup: { mode: optional, defaultEnabled: true }' },
  ])
  const saved = commitDraft(resolved.paths, 'group-save', good, bad, packContentHash(good)) as
    | CommitFailure
    | { ok: true }
  assert.equal(saved.ok, false)
  if (!saved.ok) {
    assert.ok(
      saved.issues?.some(
        (i) =>
          i.code === 'E_GROUP_CONFLICT' &&
          (i.relatedIds ?? []).includes('a') &&
          (i.relatedIds ?? []).includes('b'),
      ),
    )
  }

  // 真实表单保存 RPC（editor.save）：把模式默认不同的 b 拉进 a 所在的组 duo，保存前必须被拒且磁盘不变。
  const h2 = await harness(t)
  const baseForForm = filesOf([
    { id: 'a', extra: 'group: duo\nstartup: { mode: optional, defaultEnabled: true }' },
    { id: 'b', extra: 'startup: { mode: optional, defaultEnabled: false }' },
  ])
  writeDraft(h2.draftsRoot, 'form-group', baseForForm)
  const beforeB = readFileSync(join(h2.draftsRoot, 'form-group', 'modules/b/module.yaml'), 'utf8')
  const invoke = h2.world.webUi().invoke
  assert.ok(invoke)
  const formSave = (await invoke('editor', 'save', [
    {
      name: 'form-group',
      edits: [{ file: 'modules/b/module.yaml', key: 'group', value: 'duo' }],
      expectedHash: packContentHash(baseForForm),
    },
  ])) as { ok: boolean; reason?: string; issues?: Array<{ code: string }> }
  assert.equal(formSave.ok, false, '表单保存含冲突的 group 必须被拒')
  assert.ok(formSave.issues?.some((i) => i.code === 'E_GROUP_CONFLICT'), JSON.stringify(formSave))
  assert.equal(readFileSync(join(h2.draftsRoot, 'form-group', 'modules/b/module.yaml'), 'utf8'), beforeB)

  assert.equal(
    readFileSync(join(h.draftsRoot, 'group-save', 'modules/a/module.yaml'), 'utf8'),
    good.find((f) => f.path === 'modules/a/module.yaml')?.text,
  )
})

test('W03 跨包往返：工坊保存合法声明 → 壳 loadPack 装载 → 启停意愿与声明一致', async (t) => {
  const h = await harness(t)
  const original = filesOf([{ id: 'placeholder' }])
  writeDraft(h.draftsRoot, 'roundtrip', original)

  const next = filesOf(
    [
      { id: 'a', extra: 'enabledBy: a.enabled\nstartup: { mode: optional, defaultEnabled: true }\nrequires: [d]' },
      { id: 'b', extra: 'enabledBy: b.enabled\nstartup: { mode: optional, defaultEnabled: true }\nrequires: [d]' },
      { id: 'c', extra: 'enabledBy: c.enabled\nusesIfActive: [d]' },
      { id: 'd', extra: 'enabledBy: d.enabled\nstartup: { mode: optional, defaultEnabled: false }' },
    ],
    [panelField('a.enabled', true), panelField('b.enabled', true), panelField('c.enabled', true), panelField('d.enabled', false)],
  )
  const resolved = resolveWorkshopPaths(h.dataDir, '')
  assert.ok(resolved.ok)
  const saved = commitDraft(resolved.paths, 'roundtrip', original, next, packContentHash(original))
  assert.equal(saved.ok, true, saved.ok ? '' : JSON.stringify(saved))

  // 把工坊草稿按安装包目录放进壳的用户包根，再由壳自己的 loadPack 装载。
  const draftDir = join(h.draftsRoot, 'roundtrip')
  const shellDataDir = join(h.dataDir, 'shell-instance')
  const installDir = join(shellDataDir, 'humanlike-remake', 'packs', 'workshop-startup')
  mkdirSync(installDir, { recursive: true })
  cpSync(draftDir, installDir, { recursive: true })

  const loaded = loadPack({
    dataDir: shellDataDir,
    packsRoot: '',
    activePack: 'workshop-startup',
  })
  assert.equal(loaded.ok, true, loaded.ok ? '' : JSON.stringify(loaded))
  if (!loaded.ok) return
  assert.equal(loaded.pack.modules.length, 4)

  const decisions = resolveStartup({ modules: loaded.pack.modules, intent: { a: 'off' } })
  const d = decisions.find((row) => row.moduleId === 'd')!
  const c = decisions.find((row) => row.moduleId === 'c')!
  assert.equal(d.effective, true, '壳 loadPack 后依然算出关 A 留 D（B 仍用）')
  assert.equal(c.effective, true)
  const afterB = resolveStartup({ modules: loaded.pack.modules, intent: { a: 'off', b: 'off' } })
  assert.equal(afterB.find((row) => row.moduleId === 'd')?.effective, false, '再关 B 后 D 停')
})

test('W03 工坊 validate 与 debug 给出 usesIfActive 弱关联提示与 ModuleView 意愿说明', async (t) => {
  const h = await harness(t)
  const withWeak = filesOf([
    { id: 'comp', extra: 'usesIfActive: [base]' },
    { id: 'base', extra: 'startup: { mode: optional, defaultEnabled: false }' },
  ])

  const outcome = await call(h.world, TOOL_VALIDATE, { files: withWeak }, callContext())
  assert.equal(isFailed(outcome), false, textOf(outcome))
  const text = textOf(outcome)
  assert.match(text, /通过：包/)
  assert.ok(
    text.includes('usesIfActive') && text.includes('comp') && text.includes('base') && text.includes('照常挂载'),
    text,
  )

  const plainOutcome = await call(h.world, TOOL_VALIDATE, { files: filesOf([{ id: 'solo' }]) }, callContext())
  assert.equal(textOf(plainOutcome).includes('启停提示'), false, '无弱关联的包不刷提示')

  const debugged = debugWorkshopPack({ files: withWeak, triggers: [] })
  assert.equal(debugged.ok, true)
  if (debugged.ok) {
    assert.ok(debugged.document.text.includes('启停与弱关联'), debugged.document.text)
    assert.ok(
      debugged.document.text.includes('comp') && debugged.document.text.includes('requested='),
      debugged.document.text,
    )
    assert.ok(debugged.document.text.includes('usesIfActive'))
  }

  // workshop_debug 工具同样可见（走工具对外接口，不只内部函数）。
  const toolOutcome = await call(h.world, 'workshop_debug', { files: withWeak, triggers: [] }, callContext())
  assert.equal(isFailed(toolOutcome), false, textOf(toolOutcome))
  assert.ok(textOf(toolOutcome).includes('启停与弱关联'), textOf(toolOutcome).slice(0, 500))
})

test('CR-6 工坊 debug：启停纯函数判为 defaultEnabled=false 的模块，在挂载计划段同样显示未挂载而不是自相矛盾', () => {
  const files = filesOf([
    { id: 'm', extra: 'startup: { mode: optional, defaultEnabled: false }' },
  ])
  const result = debugWorkshopPack({ files, triggers: ['always'] })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.ok(result.document.text.includes('挂载 0 个'), result.document.text.slice(0, 600))
  assert.ok(result.document.text.includes('- m：跳过（'), result.document.text.slice(0, 600))
  assert.ok(result.document.text.includes('effective=false'), result.document.text.slice(0, 800))
})
