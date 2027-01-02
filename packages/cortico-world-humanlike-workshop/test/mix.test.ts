/** 混搭从 editor RPC 走到实际草稿和分发文件。只使用临时目录，不启动真实宿主。 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { bundleFiles, packContentHash, parseBundle } from 'humanlike-playbook-schema'
import type { PackFile } from 'humanlike-playbook-schema'
import { parse } from 'yaml'
import { templateFiles } from '../src/index.ts'
import { filesIn, modulesOf, rpc } from './helpers/common.ts'
import { writeDraft } from './helpers/draft.ts'
import { harness } from './helpers/harness.ts'
import { flush, makePanelContext } from './helpers/panel-ctx.ts'
import client from '../webui/client.js'

async function setup(t: TestContext) {
  const h = await harness(t)
  const target = writeDraft(h.draftsRoot, 'desk', templateFiles('family'))
  const a = writeDraft(h.draftsRoot, 'terms', [
    ...templateFiles('minimal').map(file => file.path === 'playbook.yaml'
      ? { ...file, text: file.text + 'always: always.md\nlicense: MIT\n' }
      : file),
    { path: 'always.md', text: '不要带入全局提示。' },
  ])
  const b = writeDraft(h.draftsRoot, 'memories', templateFiles('family').map(file =>
    file.path === 'playbook.yaml' ? { ...file, text: file.text.replace('family-module', 'other-family') } : file))
  const call = rpc(h.world, 'editor')
  const mix = (method: string, args: object) => call(method, [args]) as Promise<Record<string, any>>
  const before = filesIn(target)
  const from = async (name: string) => {
    const result = await mix('mixSource', { name })
    assert.equal(result.ok, true, result.reason)
    return result
  }
  const one = await from('terms')
  const two = await from('memories')
  const request = {
    name: 'desk', expectedHash: packContentHash(before),
    sources: [
      { name: 'terms', hash: one.hash, kind: 'pack', selections: [{ from: 'lookup', to: 'gloss' }],
        panelNames: { 'lookup.enabled': 'gloss.enabled' } },
      { name: 'memories', hash: two.hash, kind: 'module', selections: [{ from: 'memory', to: 'notes' }] },
    ],
  }
  return { h, target, a, b, before, mix, one, two, request }
}

test('混搭可以预览后取消、再确认，移走两个来源仍可导出无签名单包，整次撤销还原原文', async t => {
  const { target, a, b, before, mix, one, request } = await setup(t)
  assert.equal(one.license, 'MIT')
  assert.deepEqual(one.modules[0].permissions, ['dictionary.read_current_session'])
  const show = () => mix('mixPreview', request)
  const preview = await show()
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [])
  assert.ok(preview.previewId)
  assert.match(preview.changes.join('\n'), /gloss.enabled/)
  assert.match(preview.manual.join('\n'), /memory/)
  assert.deepEqual(filesIn(target), before)
  assert.equal((await mix('mixHistory', { name: 'desk' })).canUndo, false)
  const again = await show()
  const operation = { ...request, previewId: again.previewId }
  assert.equal((await mix('mixApply', operation)).ok, false, '须先核对人工清单')
  assert.deepEqual(filesIn(target), before)
  const applied = await mix('mixApply', { ...operation, reviewed: true })
  assert.equal(applied.ok, true, applied.reason)
  const files = filesIn(target)
  assert.equal(applied.digest, packContentHash(files))
  const modules = modulesOf(files)
  assert.deepEqual(modules.map(m => m.id), ['memory', 'gloss', 'notes'])
  assert.equal(modules[1].enabledBy, 'gloss.enabled')
  assert.ok(!files.some(file => file.path === 'always.md'))
  const history = await mix('mixHistory', { name: 'desk' })
  assert.equal(history.canUndo, true)
  assert.deepEqual(history.mapping.map((r: any) => [r.kind, r.from, r.to]),
    [['pack', 'lookup', 'gloss'], ['module', 'memory', 'notes']])
  assert.equal(history.mapping[0].sourceId, one.id)
  assert.equal(history.mapping[0].sourceVersion, one.version)
  assert.equal(history.mapping[0].sourceDigest, one.sourceDigest)
  for (const path of [a, b]) rmSync(path, { recursive: true })
  const current = { name: 'desk', expectedHash: applied.digest }
  const exported = await mix('mixExport', current)
  assert.equal(exported.ok, true, exported.reason)
  const text = readFileSync(exported.file, 'utf8')
  const result = parseBundle(text)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.bundle.manifest.signature, undefined)
  assert.ok(!text.includes(one.sourceDigest))
  assert.doesNotMatch(text, /sourceDigest|derived:|不要带入全局提示/)
  assert.equal((await mix('mixExport', current)).ok, false, '不覆盖同名分发文件')
  assert.equal(readFileSync(exported.file, 'utf8'), text)
  assert.deepEqual(modulesOf(bundleFiles(result.bundle)).map(m => m.id), ['memory', 'gloss', 'notes'])
  assert.equal((await mix('mixUndo', current)).ok, true)
  assert.deepEqual(filesIn(target), before)
  assert.equal((await mix('mixUndo', current)).ok, false)
})

test('来源、目标或选择在预览后改变时都不能把旧预览写入', async t => {
  const { target, a, before, mix, request } = await setup(t)
  const preview = await mix('mixPreview', request)
  assert.ok(preview.previewId)
  const confirm = { ...request, previewId: preview.previewId, reviewed: true }
  const apply = (args: object) => mix('mixApply', args)
  assert.equal((await apply({ ...confirm, sources: [request.sources[1]] })).ok, false)
  const prompt = join(a, 'modules/lookup/prompt.md')
  appendFileSync(prompt, '改过的来源')
  assert.equal((await apply(confirm)).ok, false)
  assert.deepEqual(filesIn(target), before)
  const fresh = await mix('mixSource', { name: 'terms' })
  request.sources[0].hash = fresh.hash
  const next = await mix('mixPreview', request)
  assert.ok(next.previewId)
  appendFileSync(join(target, 'playbook.yaml'), '# 另一处保存的内容\n')
  const latest = filesIn(target)
  assert.equal((await apply({ ...confirm, previewId: next.previewId })).ok, false)
  assert.deepEqual(filesIn(target), latest)
  assert.equal((await mix('mixExport', request)).ok, false)
})

async function openEditor(ctx: ReturnType<typeof makePanelContext>) {
  client.panels.editor.mount(ctx)
  await flush()
  const button = (label: string) => ctx.root.find(el => el.tag === 'button' && (el.textContent || el.label) === label)
  const click = async (label: string) => {
    const action = button(label)
    assert.ok(action, label)
    assert.ok(!action.disabled, label)
    await action.onClick?.()
    await flush()
  }
  const input = (label: string) => {
    const el = ctx.root.find(node => node.getAttribute('aria-label') === label)
    assert.ok(el, label)
    return el
  }
  return { button, click, input }
}

test('混搭面板先显示冲突，取消不写入，确认后重开仍能一次撤销', async t => {
  const { h, before, target } = await setup(t)
  const panel = () => makePanelContext({ invoke: rpc(h.world, 'editor') })
  const ctx = panel()
  const { button, click, input } = await openEditor(ctx)
  await click('混搭')
  assert.equal(button('保存'), undefined)
  assert.equal(button('导出当前纯数据包')?.disabled, false)
  const source = input('选择来源草稿')
  source.value = 'memories'
  await click('添加整包')
  assert.equal(button('导出当前纯数据包')?.disabled, true)
  assert.ok(ctx.guards[0]?.())
  assert.match(ctx.root.text, /模块依赖（必需）/)
  assert.match(ctx.root.text, /弱关联（可选）/)
  await click('预览混搭')
  assert.match(ctx.root.text, /重名/)
  assert.equal(button('确认合并'), undefined)
  input('memories 的 memory 目标编号').onInput?.('notes')
  await click('预览混搭')
  assert.match(ctx.root.text, /notes/)
  assert.equal(button('确认合并')?.disabled, true)
  await click('取消预览')
  assert.equal(button('确认合并'), undefined)
  assert.deepEqual(filesIn(target), before)
  await click('预览混搭')
  const review = ctx.checkboxes.filter(c => c.el.text.includes('已核对人工清单')).at(-1)
  assert.ok(review)
  review.input.onChange?.('')
  await click('确认合并')
  assert.deepEqual(modulesOf(filesIn(target)).map(m => m.id), ['memory', 'notes'])
  assert.equal(ctx.guards[0]?.(), null)
  const reopened = await openEditor(panel())
  await reopened.click('混搭')
  await reopened.click('撤销整次混搭')
  await reopened.click('保留当前草稿')
  assert.equal(modulesOf(filesIn(target)).length, 2)
  await reopened.click('撤销整次混搭')
  await reopened.click('确认撤销')
  assert.deepEqual(filesIn(target), before)
  assert.equal(reopened.button('撤销整次混搭'), undefined)
})

test('解决模块和面板的重名后即使工具仍有冲突，也不能继续报旧名重复', async t => {
  const h = await harness(t)
  const files = templateFiles('minimal')
  writeDraft(h.draftsRoot, 'desk', files)
  writeDraft(h.draftsRoot, 'source', files)
  const call = rpc(h.world, 'editor')
  const hash = packContentHash(files)
  const request = {
    name: 'desk', expectedHash: hash, sources: [
      { name: 'source', hash, kind: 'module', selections: [{ from: 'lookup', to: 'gloss' }],
        panelNames: { 'lookup.enabled': 'gloss.enabled' } },
    ],
  }
  const preview = await call('mixPreview', [request]) as Record<string, any>
  assert.equal(preview.ok, true, preview.reason)
  assert.equal(preview.previewId, undefined)
  assert.match(preview.blockers.join(' '), /工具/)
  assert.doesNotMatch(preview.blockers.join(' '), /共用模块|共用面板/)
})

test('同一来源、越界选择、错误映射都不能写入。另存选择会清掉旧的预览和勾选', async t => {
  const { h, before, target, mix, request } = await setup(t)
  const source = request.sources[0]
  for (const sources of [
    [], [source, source], [{ ...source, name: '../terms' }], [{ ...source, name: 'desk' }],
    [{ ...source, kind: 'flow' }], [{ ...source, selections: [{ from: 'lookup', to: '../new' }] }],
    [{ ...source, panelNames: { 'lookup.enabled': '__proto__.foo' } }],
  ]) {
    const result = await mix('mixPreview', { ...request, sources })
    assert.ok(!result.ok && result.reason)
  }
  const ctx = makePanelContext({ invoke: rpc(h.world, 'editor') })
  const { click, input, button } = await openEditor(ctx)
  await click('混搭')
  input('选择来源草稿').value = 'memories'
  await click('添加整包')
  input('memories 的 memory 目标编号').onInput?.('one')
  await click('预览混搭')
  const review = ctx.checkboxes.find(c => c.el.text.includes('已核对人工清单'))
  assert.ok(review)
  review.input.onChange?.('')
  const apply = button('确认合并')
  assert.ok(apply && !apply.disabled)
  input('memories 的 memory 目标编号').onInput?.('two')
  assert.equal(button('确认合并'), undefined)
  await apply.onClick?.()
  await click('预览混搭')
  assert.equal(button('确认合并')?.disabled, true)
  await click('清空选择')
  assert.equal(button('导出当前纯数据包')?.disabled, false)
  assert.equal(ctx.guards[0]?.(), null)
  assert.deepEqual(filesIn(target), before)
})

test('能显式设置清单允许的长冲突组名', async t => {
  const { mix, request } = await setup(t)
  const name = 'group_' + 'a'.repeat(64)
  const preview = await mix('mixPreview', {
    ...request, sources: [{ ...request.sources[0],
      selections: [{ from: 'lookup', to: 'gloss', conflictGroup: name }] }],
  })
  assert.equal(preview.ok, true, preview.reason)
  assert.ok(preview.previewId)
  assert.ok(preview.changes.some((line: string) => line.includes(name)))
})

async function contactDrafts(t: TestContext) {
  const h = await harness(t)
  const add = (module: string, priority: number) => {
    const files = templateFiles('family').map(file => {
      if (!file.path.endsWith('module.yaml')) return file
      return { ...file, text: file.text.replace('priority: 10', 'priority: ' + priority)
        .replace('tools: []', [
          'conflictGroup: hello', 'tools:', '  - id: welcome_' + module,
          '    implementation: builtin.proactive_intent', '    permissions: [proactive.contact]',
        ].join('\n')) }
    })
    writeDraft(h.draftsRoot, module, files)
    return packContentHash(files)
  }
  const op = {
    name: 'desk', expectedHash: add('desk', 2),
    sources: [{ name: 'later', hash: add('later', 1), kind: 'pack', selections: [{ from: 'memory', to: 'later' }] }],
  }
  return { h, op }
}

test('混搭面板分开核对原文和主动联系，取消及改名后都要重新选择', async t => {
  const { h } = await contactDrafts(t)
  const ctx = makePanelContext({ invoke: rpc(h.world, 'editor') })
  const { button, click, input } = await openEditor(ctx)
  await click('混搭')
  input('选择来源草稿').value = 'later'
  await click('添加整包')
  input('later 的 memory 目标编号').onInput?.('later')
  const verify = (name = 'later') => {
    const text = ctx.checkboxes.filter(c => c.el.text.includes('已核对人工清单')).at(-1)
    const choice = ctx.checkboxes.filter(c => c.el.text.includes('按冲突组互斥')).at(-1)
    assert.ok(text && choice)
    assert.ok(choice.el.text.includes(`保留 memory、${name}，`))
    assert.equal(button('确认合并')?.disabled, true)
    text.input.onChange?.('')
    assert.equal(button('确认合并')?.disabled, true)
    choice.input.onChange?.('')
    assert.equal(button('确认合并')?.disabled, false)
    text.input.onChange?.('')
    assert.equal(button('确认合并')?.disabled, true)
    text.input.onChange?.('')
    return choice
  }
  await click('预览混搭')
  verify()
  await click('取消预览')
  assert.equal(button('确认合并'), undefined)
  await click('预览混搭')
  const old = verify()
  input('later 的 memory 目标编号').onInput?.('later2')
  assert.equal(button('确认合并'), undefined)
  await click('预览混搭')
  old.input.onChange?.('')
  const choice = verify('later2')
  choice.input.onChange?.('')
  assert.equal(button('确认合并')?.disabled, true)
  choice.input.onChange?.('')
  await click('确认合并')
  assert.deepEqual(modulesOf(filesIn(join(h.draftsRoot, 'desk'))).map(m => m.id), ['memory', 'later2'])
})

test('混搭记录损坏后须确认备份，过期确认不移动文件；重开可继续混搭和撤销', async t => {
  const { h, mix, target, before, request } = await setup(t)
  const preview = await mix('mixPreview', request)
  const apply = () => mix('mixApply', { ...request, previewId: preview.previewId, reviewed: true })
  const saved = await apply()
  assert.ok(saved.ok)
  assert.equal((await mix('mixUndo', { name: 'desk', expectedHash: saved.digest })).ok, true)
  const dir = join(h.dataDir, 'humanlike-workshop', 'mix-history')
  const file = join(dir, readdirSync(dir)[0])
  const valid = readFileSync(file)
  const destination = { name: 'desk', expectedHash: request.expectedHash }
  const history = () => mix('mixHistory', destination)
  const damage = Buffer.from([0x7b, 0xff, 0x22])
  writeFileSync(file, damage)
  const bad = await history()
  assert.equal(bad.ok, false)
  assert.ok(bad.archiveId)
  assert.equal((await apply()).ok, false)
  assert.equal((await mix('mixUndo', destination)).ok, false)
  const archive = (archiveId: unknown) => mix('mixArchiveHistory', { ...destination, archiveId })
  assert.equal((await archive(undefined)).ok, false)
  assert.equal((await archive('wrong')).ok, false)
  assert.deepEqual(readFileSync(file), damage)
  writeFileSync(file, '{}')
  assert.equal((await archive(bad.archiveId)).ok, false)
  assert.equal(readFileSync(file, 'utf8'), '{}')
  const next = await history()
  writeFileSync(file, valid)
  assert.equal((await archive(next.archiveId)).ok, false)
  assert.deepEqual(readFileSync(file), valid)
  writeFileSync(file, damage)
  const { archiveId } = await history()
  const call = rpc(h.world, 'desk')
  const result = await call('call', ['editor', 'mixArchiveHistory', [{ ...destination, archiveId }]]) as Record<string, any>
  assert.ok(result.ok, result.reason)
  assert.deepEqual(readdirSync(dir), [result.backup])
  assert.deepEqual(readFileSync(join(dir, result.backup)), damage)
  assert.deepEqual(filesIn(target), before)
  assert.equal((await archive(archiveId)).ok, false)
  assert.deepEqual(await history(), { ok: true, canUndo: false, mapping: [] })
  const again = await apply()
  assert.ok(again.ok, again.reason)
  assert.equal((await history()).canUndo, true)
  assert.equal((await mix('mixUndo', { name: 'desk', expectedHash: again.digest })).ok, true)
  assert.deepEqual(filesIn(target), before)
  assert.deepEqual(readFileSync(join(dir, result.backup)), damage)
})

test('面板备份损坏的混搭记录时可以取消，确认后保留草稿，重开能合并和撤销', async t => {
  const { h, target, before, mix, request } = await setup(t)
  const preview = await mix('mixPreview', request)
  const saved = await mix('mixApply', { ...request, previewId: preview.previewId, reviewed: true })
  assert.equal((await mix('mixUndo', { name: 'desk', expectedHash: saved.digest })).ok, true)
  const dir = join(h.dataDir, 'humanlike-workshop', 'mix-history')
  const file = join(dir, readdirSync(dir)[0])
  writeFileSync(file, '{')
  const panel = () => makePanelContext({ invoke: rpc(h.world, 'editor') })
  const ctx = panel()
  const { button, click } = await openEditor(ctx)
  await click('混搭')
  assert.match(ctx.root.text, /混搭记录损坏/)
  assert.equal(button('撤销整次混搭'), undefined)
  await click('备份损坏记录')
  assert.match(ctx.root.text, /草稿内容不变/)
  await click('取消备份')
  assert.equal(readFileSync(file, 'utf8'), '{')
  await click('备份损坏记录')
  await click('确认备份并重新记录')
  assert.equal(button('备份损坏记录'), undefined)
  assert.equal(readdirSync(dir).length, 1)
  const backup = readdirSync(dir)[0]
  assert.ok(backup.endsWith('.bak'))
  assert.equal(readFileSync(join(dir, backup), 'utf8'), '{')
  assert.match(ctx.root.text, /已备份/)
  assert.deepEqual(filesIn(target), before)
  const reopened = panel()
  const view = await openEditor(reopened)
  await view.click('混搭')
  view.input('选择来源草稿').value = 'memories'
  await view.click('添加整包')
  view.input('memories 的 memory 目标编号').onInput?.('notes')
  await view.click('预览混搭')
  reopened.checkboxes.find(c => c.el.text.includes('已核对人工清单'))!.input.onChange?.('')
  await view.click('确认合并')
  await view.click('撤销整次混搭')
  await view.click('确认撤销')
  assert.deepEqual(filesIn(target), before)
  assert.equal(readFileSync(join(dir, backup), 'utf8'), '{')
})

test('核对人工清单不能代替主动联系的取舍，只有本次预览中的整组模块才有效', async t => {
  const { h, op } = await contactDrafts(t)
  const call = rpc(h.world, 'desk')
  const mix = (method: string, payload: object) =>
    call('call', ['editor', method, [payload]]) as Promise<Record<string, any>>
  const preview = await mix('mixPreview', op)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [])
  const request = { ...op, previewId: preview.previewId }
  const dir = join(h.draftsRoot, 'desk')
  const original = filesIn(dir)
  for (const keepExclusive of [undefined, true, [], [['memory']], [['memory', 'other']], [['memory', 'later'], ['later']]]) {
    const result = await mix('mixApply', { ...request, reviewed: true, keepExclusive })
    assert.equal(result.ok, false, '勾选人工清单不等于明确选择保留哪组模块')
    assert.match(result.reason, /主动联系/)
    assert.deepEqual(filesIn(dir), original)
  }
  assert.ok(preview.findings.some((item: any) => item.needsReview && item.evidence.includes('hello')))
  assert.ok(!preview.manual.some((line: string) => line.includes('主动联系')))
  const keepExclusive = [['memory', 'later']]
  assert.equal((await mix('mixApply', { ...request, keepExclusive })).ok, false, '还须核对改名涉及的原文')
  const saved = await mix('mixApply', { ...request, reviewed: true, keepExclusive })
  assert.equal(saved.ok, true, saved.reason)
  assert.deepEqual(modulesOf(filesIn(dir)).map(m => m.id), ['memory', 'later'])
})

const CREDENTIAL_FIELD = [
  'lookup.apiKey:',
  '  type: credential',
  '  label: 词典服务密钥',
  '  description: 调用词典服务用的密钥',
  '  storage: 宿主密钥存储',
  '  privacy: 不回显、不进提示词与回执',
  '  recover: 在面板里重新填写即可',
].join('\n')

/** 来源：最小包，纯数据模块 lookup 声明了凭据绑定；block 为真时写成块序列。 */
function credentialSource(block = false) {
  const declaration = block ? 'credentials:\n  - lookup.apiKey' : 'credentials: [lookup.apiKey]'
  return templateFiles('minimal').map(file => {
    if (file.path === 'modules/lookup/module.yaml') {
      return { ...file, text: file.text.replace('enabledBy: lookup.enabled', `enabledBy: lookup.enabled\n${declaration}`) }
    }
    return file.path === 'panel/fields.yaml'
      ? { ...file, text: file.text.replace('lookup.enabled:', `${CREDENTIAL_FIELD}\nlookup.enabled:`) }
      : file
  })
}

test('模块声明的凭据绑定不带入：预览列出并移除，目标已有同名凭据字段也不绑定', async t => {
  const h = await harness(t)
  writeDraft(h.draftsRoot, 'cred', credentialSource())
  const call = rpc(h.world, 'editor')
  const mix = (method: string, payload: object) => call(method, [payload]) as Promise<Record<string, any>>
  const source = await mix('mixSource', { name: 'cred' })
  assert.equal(source.ok, true, source.reason)
  assert.deepEqual(source.modules[0].credentials, ['lookup.apiKey'], '选源页列出凭据绑定')
  const desk = (name: string, withCredential: boolean) => {
    const files = templateFiles('family').map(file => withCredential && file.path === 'playbook.yaml'
      ? { ...file, text: file.text.replace('modules: [modules/memory/module.yaml]', 'modules: [modules/memory/module.yaml]\npanel: panel/fields.yaml') }
      : file)
    return writeDraft(h.draftsRoot, name, withCredential ? [...files, { path: 'panel/fields.yaml', text: `${CREDENTIAL_FIELD}\n` }] : files)
  }
  const pick = (name: string, dir: string) => ({
    name, expectedHash: packContentHash(filesIn(dir)),
    sources: [{ name: 'cred', hash: source.hash, kind: 'module', selections: [{ from: 'lookup', to: 'gloss' }],
      panelNames: { 'lookup.enabled': 'gloss.enabled' } }],
  })

  // 目标没有该键：不再被 E_PANEL_KEY 挡住；绑定在预览里列出并移除。
  let dir = desk('desk', false)
  let op = pick('desk', dir)
  let preview = await mix('mixPreview', op)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [], JSON.stringify(preview.blockers))
  assert.ok(preview.notes.some((line: string) => line.includes('凭据绑定') && line.includes('lookup.apiKey')), JSON.stringify(preview.notes))
  const applied = await mix('mixApply', { ...op, previewId: preview.previewId, reviewed: true })
  assert.equal(applied.ok, true, applied.reason)
  const files = filesIn(dir)
  assert.equal(modulesOf(files).find(m => m.id === 'gloss')?.credentials, undefined)
  assert.ok(!files.some(file => file.text.includes('lookup.apiKey')), '产物里没有凭据字段')
  assert.equal((await mix('mixUndo', { name: 'desk', expectedHash: applied.digest })).ok, true, '整次撤销仍可用')

  // 目标已有同名、未被绑定的凭据字段：不静默绑定，目标自己的字段原样保留。
  dir = desk('clash', true)
  op = pick('clash', dir)
  preview = await mix('mixPreview', op)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [], JSON.stringify(preview.blockers))
  const merged = await mix('mixApply', { ...op, previewId: preview.previewId, reviewed: true })
  assert.equal(merged.ok, true, merged.reason)
  const after = filesIn(dir)
  assert.equal(modulesOf(after).find(m => m.id === 'gloss')?.credentials, undefined)
  const panel = after.find(file => file.path === 'panel/fields.yaml')?.text ?? ''
  assert.ok(panel.includes('lookup.apiKey') && panel.includes('type: credential'), '目标自己的凭据字段保留')
})

test('凭据绑定写成块序列时同样整对移除，不留残行', async t => {
  const h = await harness(t)
  writeDraft(h.draftsRoot, 'cred', credentialSource(true))
  const call = rpc(h.world, 'editor')
  const mix = (method: string, payload: object) => call(method, [payload]) as Promise<Record<string, any>>
  const target = writeDraft(h.draftsRoot, 'desk', templateFiles('family'))
  const source = await mix('mixSource', { name: 'cred' })
  assert.deepEqual(source.modules[0].credentials, ['lookup.apiKey'])
  const op = {
    name: 'desk', expectedHash: packContentHash(filesIn(target)),
    sources: [{ name: 'cred', hash: source.hash, kind: 'module', selections: [{ from: 'lookup', to: 'gloss' }],
      panelNames: { 'lookup.enabled': 'gloss.enabled' } }],
  }
  const preview = await mix('mixPreview', op)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [], JSON.stringify(preview.blockers))
  assert.ok(preview.notes.some((line: string) => line.includes('凭据绑定') && line.includes('lookup.apiKey')))
  assert.equal((await mix('mixApply', { ...op, previewId: preview.previewId, reviewed: true })).ok, true)
  const yaml = filesIn(target).find(file => file.path === 'modules/gloss/module.yaml')?.text ?? ''
  assert.doesNotMatch(yaml, /credentials|lookup\.apiKey/, yaml)
  assert.equal(modulesOf(filesIn(target)).find(m => m.id === 'gloss')?.enabledBy, 'gloss.enabled', '其余字段照常改写')
})

/* ── #126：代码 / 界面模块随混搭带入，含代码目标与无签名导出的闸 ── */

/** 来源：单模块 grow 声明 code / uiScript / ui 与 pack.run 工具，能过正式校验。 */
function codeSourceFiles(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: "id: code-src\nversion: '0.1.0'\nschemaVersion: 2\nhostApi: 6\nmodules: [modules/grow/module.yaml]\ncode: [grow.mjs, view.js]\nui: [grow.html]\n",
    },
    {
      path: 'modules/grow/module.yaml',
      text: 'id: grow\nwhen: [always]\nunless: []\ninject: [static_prefix]\nprompt: modules/grow/prompt.md\ncode: grow.mjs\nuiScript: view.js\nui: grow.html\ntools:\n  - id: grow_run\n    implementation: pack.run\n    permissions: []\n',
    },
    { path: 'modules/grow/prompt.md', text: '原文。\n' },
    { path: 'grow.mjs', text: "export function run() { return 'grown' }\n" },
    { path: 'view.js', text: 'export const view = 1\n' },
    { path: 'grow.html', text: '<p>grow</p>\n' },
  ]
}

async function codeMixSetup(t: TestContext, target: string, files: readonly PackFile[]) {
  const h = await harness(t)
  writeDraft(h.draftsRoot, 'src', codeSourceFiles())
  const dir = writeDraft(h.draftsRoot, target, files)
  const call = rpc(h.world, 'editor')
  const mix = (method: string, payload: object) => call(method, [payload]) as Promise<Record<string, any>>
  const source = await mix('mixSource', { name: 'src' })
  assert.equal(source.ok, true, source.reason)
  const op = (expectedHash: string) => ({
    name: target, expectedHash,
    sources: [{ name: 'src', hash: source.hash, kind: 'module', selections: [{ from: 'grow', to: 'bloom' }] }],
  })
  return { h, dir, mix, op, source }
}

test('混搭把带入文件追加进根清单：目标没有该键时整键写入，已有时插在原有项之后', async t => {
  const { h, mix, source } = await codeMixSetup(t, 'desk', templateFiles('family'))
  assert.equal(source.modules[0].hasCode, true, '选源页标出含代码的模块')
  const request = (target: string, dir: string) => ({
    name: target, expectedHash: packContentHash(filesIn(dir)),
    sources: [{ name: 'src', hash: source.hash, kind: 'module', selections: [{ from: 'grow', to: 'bloom' }] }],
  })
  // 目标没有 code / ui 键：根清单整键 set，产物根 code 恰两项、ui 一项。
  const dir = join(h.draftsRoot, 'desk')
  const first = request('desk', dir)
  const preview = await mix('mixPreview', first)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [], JSON.stringify(preview.blockers))
  const applied = await mix('mixApply', { ...first, previewId: preview.previewId, reviewed: true })
  assert.equal(applied.ok, true, applied.reason)
  const root = parse(filesIn(dir).find(file => file.path === 'playbook.yaml')!.text) as Record<string, any>
  assert.deepEqual(root.code, ['modules/bloom/code.mjs', 'modules/bloom/ui-script.js'])
  assert.deepEqual(root.ui, ['modules/bloom/ui.html'])
  assert.equal(filesIn(dir).find(file => file.path === 'modules/bloom/code.mjs')?.text,
    "export function run() { return 'grown' }\n")

  // 目标已有 code: [extra.mjs]：逐条 insert，原有项在前。
  const withCode = templateFiles('family').map(file => file.path === 'playbook.yaml'
    ? { ...file, text: `${file.text}code: [extra.mjs]\n` } : file)
  const dir2 = writeDraft(h.draftsRoot, 'desk2', [...withCode, { path: 'extra.mjs', text: 'export const extra = 1\n' }])
  const second = request('desk2', dir2)
  const next = await mix('mixPreview', second)
  assert.equal(next.ok, true, next.reason)
  assert.deepEqual(next.blockers, [], JSON.stringify(next.blockers))
  const applied2 = await mix('mixApply', { ...second, previewId: next.previewId, reviewed: true })
  assert.equal(applied2.ok, true, applied2.reason)
  const root2 = parse(filesIn(dir2).find(file => file.path === 'playbook.yaml')!.text) as Record<string, any>
  assert.deepEqual(root2.code, ['extra.mjs', 'modules/bloom/code.mjs', 'modules/bloom/ui-script.js'])
})

test('目标草稿原本含代码也能预览、确认、撤销，快照逐字节还原，且可再合并一次', async t => {
  const coded = templateFiles('family').map(file => file.path === 'playbook.yaml'
    ? { ...file, text: `${file.text}code: [extra.mjs]\n` } : file)
  const { dir, mix, op } = await codeMixSetup(t, 'desk', [...coded, { path: 'extra.mjs', text: 'export const extra = 1\n' }])
  const before = filesIn(dir)
  const request = op(packContentHash(before))
  const preview = await mix('mixPreview', request)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [], JSON.stringify(preview.blockers))
  const applied = await mix('mixApply', { ...request, previewId: preview.previewId, reviewed: true })
  assert.equal(applied.ok, true, applied.reason)
  const merged = filesIn(dir)
  assert.equal(merged.find(file => file.path === 'extra.mjs')?.text, 'export const extra = 1\n', '目标自己的代码文件保留')
  assert.ok(merged.some(file => file.path === 'modules/bloom/code.mjs'))
  const undone = await mix('mixUndo', { name: 'desk', expectedHash: applied.digest })
  assert.equal(undone.ok, true, undone.reason)
  assert.deepEqual(filesIn(dir), before, '撤销后逐字节还原（快照含代码文件）')
  const again = await mix('mixPreview', { ...request, expectedHash: packContentHash(before) })
  assert.equal(again.ok, true, again.reason)
  assert.deepEqual(again.blockers, [], JSON.stringify(again.blockers))
  const reapplied = await mix('mixApply', { ...request, expectedHash: packContentHash(before), previewId: again.previewId, reviewed: true })
  assert.equal(reapplied.ok, true, reapplied.reason)
})

test('含代码或只有界面文件的草稿都拒绝无签名导出，导出目录不新增文件', async t => {
  const h = await harness(t)
  const call = rpc(h.world, 'editor')
  const mix = (method: string, payload: object) => call(method, [payload]) as Promise<Record<string, any>>
  const coded = templateFiles('family').map(file => file.path === 'playbook.yaml'
    ? { ...file, text: `${file.text}code: [extra.mjs]\n` } : file)
  const codeDir = writeDraft(h.draftsRoot, 'coded', [...coded, { path: 'extra.mjs', text: 'export const extra = 1\n' }])
  const uiOnly = templateFiles('family').map(file => file.path === 'playbook.yaml'
    ? { ...file, text: `${file.text}ui: [card.html]\n` } : file)
  const uiDir = writeDraft(h.draftsRoot, 'uionly', [...uiOnly, { path: 'card.html', text: '<p>card</p>\n' }])
  const exports = join(h.dataDir, 'humanlike-workshop', 'exports')
  const listExports = () => (existsSync(exports) ? readdirSync(exports) : [])
  assert.deepEqual(listExports(), [])
  for (const [name, dir] of [['coded', codeDir], ['uionly', uiDir]] as const) {
    const refused = await mix('mixExport', { name, expectedHash: packContentHash(filesIn(dir)) })
    assert.equal(refused.ok, false, name)
    assert.match(refused.reason, /签名并打包/)
    assert.match(refused.reason, /开发者模式/)
  }
  assert.deepEqual(listExports(), [], '拒绝时不写导出目录')
})
