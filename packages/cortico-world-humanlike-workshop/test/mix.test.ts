/** 混搭从 editor RPC 走到实际草稿和分发文件。只使用临时目录，不启动真实宿主。 */
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { bundleFiles, packContentHash, parseBundle } from 'humanlike-playbook-schema'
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

test('两份来源已有同名冲突组也要确认主动联系取舍，不能自动采纳', async t => {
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
  const call = rpc(h.world, 'desk')
  const mix = (method: string, payload: object) =>
    call('call', ['editor', method, [payload]]) as Promise<Record<string, any>>
  const preview = await mix('mixPreview', op)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [])
  assert.ok(preview.manual.some((line: string) => line.includes('hello') && line.includes('主动联系')))
  const request = { ...op, previewId: preview.previewId }
  assert.equal((await mix('mixApply', request)).ok, false)
  assert.equal((await mix('mixApply', { ...request, reviewed: true })).ok, true)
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
