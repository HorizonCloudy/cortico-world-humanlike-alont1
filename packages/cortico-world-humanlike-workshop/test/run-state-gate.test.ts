import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { stringify } from 'yaml'
import { packContentHash } from 'humanlike-playbook-schema'
import type { PackFile } from 'humanlike-playbook-schema'
import { loadPack } from 'cortico-world-humanlike-remake/src/loader.ts'
import { commitDraft } from '../src/editor.ts'
import { resolveWorkshopPaths } from '../src/config.ts'
import { harness } from './helpers/harness.ts'
import { writeDraft } from './helpers/draft.ts'
import { filesIn, rpc } from './helpers/common.ts'
import { flush, makePanelContext } from './helpers/panel-ctx.ts'
import client from '../webui/client.js'

function packFiles(runStateExtra: Record<string, unknown>, permissions: readonly string[]): PackFile[] {
  const root = {
    id: 'rs-workshop',
    version: '0.1.0',
    schemaVersion: 2,
    hostApi: 6,
    modules: ['modules/garden/module.yaml'],
    code: ['modules/garden/run.mjs'],
    panel: 'panel/fields.yaml',
  }
  const mod = {
    id: 'garden',
    when: ['always'],
    unless: [],
    inject: ['tool_receipt'],
    prompt: 'modules/garden/prompt.md',
    code: 'modules/garden/run.mjs',
    state: [{ name: 'bond', type: 'number', default: 0, min: 0, max: 100, scope: ['private', 'session', 'person'] }],
    tools: [
      {
        id: 'inc',
        implementation: 'pack.run',
        permissions: [...permissions],
        ...runStateExtra,
      },
    ],
  }
  return [
    { path: 'playbook.yaml', text: stringify(root) },
    { path: 'modules/garden/module.yaml', text: stringify(mod) },
    { path: 'modules/garden/prompt.md', text: 'garden 提示词' },
    { path: 'modules/garden/run.mjs', text: 'export function run(c) { return { op: "keep", text: String(c.state?.value ?? 0) } }' },
    {
      path: 'panel/fields.yaml',
      text: stringify({
        'garden.enabled': {
          type: 'boolean',
          label: '开关',
          description: '开关',
          default: true,
          storage: 'settings.json',
          privacy: '本地面板',
          recover: '重新打开',
        },
      }),
    },
  ]
}

test('写错 runState.access 时，预览和保存均不允许把整个绑定当成未知字段删除', async t => {
  const h = await harness(t)
  const name = 'bad-access'
  const files = packFiles({ runState: { name: 'bond', access: 'write' } }, ['session.read.garden'])
  const dir = writeDraft(h.draftsRoot, name, files)
  const call = rpc(h.world, 'editor')
  const before = filesIn(dir)
  const { hash } = await call('read', [{ name }]) as { hash: string }
  const removeUnknown = [JSON.stringify(['modules/garden/module.yaml', 'tools', 0, 'runState'])]
  for (const method of ['preview', 'save']) {
    const result = await call(method, [{ name, expectedHash: hash, removeUnknown }]) as { code?: string }
    assert.equal(result.code, 'E_EDITOR_ARG', method)
    assert.deepEqual(filesIn(dir), before)
  }
})

test('工坊逐个列出 runState 多余键，可撤销、预览、保存并保留原绑定', async t => {
  const h = await harness(t)
  const binding = { name: 'bond', access: 'read' }
  const files = packFiles({ runState: { ...binding, 'bad.key': true, acces: 'read' } }, ['session.read.garden'])
  const name = 'repair-sdk'
  const dir = writeDraft(h.draftsRoot, name, files)
  const before = filesIn(dir)
  const call = rpc(h.world, 'editor')
  const ctx = makePanelContext({ invoke: call })
  const click = async (label: string) => {
    const button = ctx.root.find(el => el.tag === 'button' && (el.textContent || el.label) === label)
    assert.ok(button, label)
    button.onClick?.()
    await flush()
  }
  client.panels.editor.mount(ctx)
  await flush()
  assert.match(ctx.root.text, /runState › bad\.key/)
  assert.match(ctx.root.text, /runState › acces/)
  await click('标记删除')
  await click('撤销删除')
  assert.equal(ctx.guards[0](), null)
  await click('标记删除')
  await click('标记删除')
  await click('预览（不落盘）')
  assert.match(ctx.root.text, /校验通过/)
  assert.deepEqual(filesIn(dir), before)
  await click('保存')
  await click('刷新草稿')
  assert.doesNotMatch(ctx.root.text, /标记删除|撤销删除/)
  const expected = packFiles({ runState: binding }, ['session.read.garden'])
  assert.deepEqual(filesIn(dir), expected.sort((a, b) => a.path.localeCompare(b.path)))
})

function writeFilesToDir(dir: string, files: readonly PackFile[]): void {
  for (const file of files) {
    const target = join(dir, file.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file.text, 'utf8')
  }
}

test('#123 工坊保存闸：runState 权限缺失或未声明状态拒存且不写盘；合法包保存后壳 loadPack 可装载', async (t) => {
  const h = await harness(t)
  const paths = resolveWorkshopPaths(h.dataDir, '')
  assert.ok(paths.ok)

  const good = packFiles({ runState: { name: 'bond', access: 'update' } }, ['session.read.garden', 'state.write.garden'])
  writeDraft(h.draftsRoot, 'rs-good', good)
  const savedGood = commitDraft(paths.paths, 'rs-good', good, good, packContentHash(good))
  assert.equal(savedGood.ok, true, savedGood.ok ? '' : JSON.stringify(savedGood))

  // 壳直接装载工坊落盘后的包目录。
  const draftDir = join(h.draftsRoot, 'rs-good')
  const shellDataDir = join(h.dataDir, 'shell-install')
  const installDir = join(shellDataDir, 'humanlike-remake', 'packs', 'rs-workshop')
  mkdirSync(installDir, { recursive: true })
  cpSync(draftDir, installDir, { recursive: true })
  const loaded = loadPack({ dataDir: shellDataDir, packsRoot: '', activePack: 'rs-workshop' })
  assert.equal(loaded.ok, true, loaded.ok ? '' : JSON.stringify(loaded))

  // 对同一个已存在的合法草稿 rs-target 提交非法新版本：必须拒绝，且目标草稿每个文件字节原样不变。
  writeDraft(h.draftsRoot, 'rs-target', good)
  const targetDir = join(h.draftsRoot, 'rs-target')
  const beforeSnapshot = new Map(good.map((f) => [f.path, readFileSync(join(targetDir, f.path), 'utf8')] as const))
  const beforeHash = packContentHash(good)

  // 坏 1：update 缺 state.write 权限。
  const noWritePerm = packFiles({ runState: { name: 'bond', access: 'update' } }, ['session.read.garden'])
  const badPermSave = commitDraft(paths.paths, 'rs-target', good, noWritePerm, beforeHash)
  assert.equal(badPermSave.ok, false)
  if (!badPermSave.ok) {
    assert.ok(badPermSave.issues?.some((i) => i.code === 'E_PERMISSION_MISSING'))
  }

  // 坏 2：绑定未声明的状态名（换名）→ 拒绝。
  const wrongName = packFiles({ runState: { name: 'other_bond', access: 'read' } }, ['session.read.garden'])
  const badNameSave = commitDraft(paths.paths, 'rs-target', good, wrongName, beforeHash)
  assert.equal(badNameSave.ok, false)
  if (!badNameSave.ok) {
    assert.ok(badNameSave.issues?.some((i) => i.code === 'E_STATE_NAME' && (i.field ?? '').includes('runState')))
  }

  for (const [relPath, origText] of beforeSnapshot) {
    assert.equal(readFileSync(join(targetDir, relPath), 'utf8'), origText, `被拒绝的保存不得改动草稿文件 ${relPath}`)
  }
})
