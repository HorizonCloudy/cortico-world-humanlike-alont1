/**
 * workshop_pack：分发命名、清单哈希、字节数、未绑定能力清单，以及与 export 的区别。
 * 全部用临时目录与合成包，不调模型、不出网、不执行包内代码。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { ModuleManifest, Playbook } from 'humanlike-playbook-schema'
import { PACK_IMPLEMENTATION } from 'humanlike-playbook-schema'
import {
  SHELL_PANEL_KEYS,
  TOOL_EXPORT,
  TOOL_PACK,
  packFileName,
  parseBundle,
  templateFiles,
  unboundCapabilities,
  unboundLabel,
  type UnboundCapability,
} from '../src/index.ts'
import { call, harness, isFailed, textOf } from './helpers/harness.ts'
import { tempDir, writeDraft } from './helpers/draft.ts'
import { exportsDir } from './helpers/bundle.ts'

const ORPHAN_PANEL = [
  'orphan.enabled:',
  '  type: boolean',
  '  default: true',
  '  label: 孤立开关',
  '  description: 没有模块读它',
  '  storage: 测试',
  '  privacy: 无',
  '  recover: 无',
  '',
].join('\n')

/** 在模板包上追加一个没人读取的面板键。 */
function withOrphanPanel(): ReturnType<typeof templateFiles> {
  return templateFiles('minimal').map((file) =>
    file.path === 'panel/fields.yaml' ? { ...file, text: `${file.text}${ORPHAN_PANEL}` } : file,
  )
}

/** 模板包的模块改成词表外触发词：共享校验器会拒绝。 */
function withBadTrigger(): ReturnType<typeof templateFiles> {
  return templateFiles('minimal').map((file) =>
    file.path === 'modules/lookup/module.yaml'
      ? { ...file, text: file.text.replace('when: direct_request', 'when: invented_trigger') }
      : file,
  )
}

const playbook = (): Playbook => ({
  id: 'unit-pack',
  version: '0.1.0',
  schemaVersion: 2,
  hostApi: 6,
  modules: [],
})

const moduleWith = (implementation: string): ModuleManifest => ({
  id: 'memory',
  when: ['always'],
  unless: [],
  inject: ['turn_event'],
  prompt: 'modules/memory/prompt.md',
  tools: [{ id: 'recall', implementation, permissions: [], callers: ['model'] }],
})

test('packFileName：固定命名 <id>-<version>.humanlike.json', () => {
  assert.equal(packFileName('idiom-local', '0.1.0'), 'idiom-local-0.1.0.humanlike.json')
})

test('打包：固定命名、清单哈希、字节数与空清单一致', async (t) => {
  const h = await harness(t)
  const outcome = await call(h.world, TOOL_PACK, { files: templateFiles('minimal') })
  assert.equal(isFailed(outcome), false, textOf(outcome))
  const text = textOf(outcome)
  assert.match(text, /打包完成：包 idiom-local@0\.1\.0/)
  assert.match(text, /清单 sha256：[0-9a-f]{64}/)
  assert.match(text, /字节数：\d+/)
  assert.match(text, /未绑定能力：无/)

  const out = join(exportsDir(h.dataDir), 'idiom-local-0.1.0.humanlike.json')
  assert.equal(existsSync(out), true)
  const raw = readFileSync(out, 'utf8')
  const bundle = JSON.parse(raw) as { manifest: { digest: string }; packMeta?: { author?: string } }
  const digest = /清单 sha256：([0-9a-f]{64})/.exec(text)?.[1]
  assert.equal(bundle.manifest.digest, digest)
  assert.match(text, new RegExp(`字节数：${Buffer.byteLength(raw, 'utf8')}`))
  assert.equal(bundle.packMeta?.author, 'workshop-tester')
  const parsed = parseBundle(raw)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason)
})

test('打包：同一份包两次得到同一摘要与字节数', async (t) => {
  const h = await harness(t)
  const first = textOf(await call(h.world, TOOL_PACK, { files: templateFiles('minimal') }))
  const second = textOf(await call(h.world, TOOL_PACK, { files: templateFiles('minimal'), overwrite: true }))
  const digestOf = (text: string): string => /清单 sha256：([0-9a-f]{64})/.exec(text)?.[1] ?? ''
  const bytesOf = (text: string): string => /字节数：(\d+)/.exec(text)?.[1] ?? ''
  assert.equal(digestOf(first), digestOf(second))
  assert.equal(bytesOf(first), bytesOf(second))
})

test('打包：已存在默认拒绝，overwrite=true 才覆盖', async (t) => {
  const h = await harness(t)
  const first = await call(h.world, TOOL_PACK, { files: templateFiles('minimal') })
  assert.equal(isFailed(first), false, textOf(first))

  const refused = await call(h.world, TOOL_PACK, { files: templateFiles('minimal') })
  assert.ok(isFailed(refused))
  assert.match(textOf(refused), /\[E_BUNDLE_TARGET\]/)
  assert.match(textOf(refused), /overwrite: true/)

  const allowed = await call(h.world, TOOL_PACK, {
    files: templateFiles('minimal'),
    overwrite: true,
  })
  assert.equal(isFailed(allowed), false, textOf(allowed))
})

test('打包：坏包拒绝，不写分发文件', async (t) => {
  const h = await harness(t)
  const outcome = await call(h.world, TOOL_PACK, { files: withBadTrigger() })
  assert.ok(isFailed(outcome))
  assert.match(textOf(outcome), /\[E_BUNDLE_PACK\]/)
  assert.match(textOf(outcome), /E_TRIGGER_UNKNOWN/)
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'idiom-local-0.1.0.humanlike.json')), false)
})

test('打包：未绑定能力列出无人读取的面板键', async (t) => {
  const h = await harness(t)
  const outcome = await call(h.world, TOOL_PACK, { files: withOrphanPanel() })
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.match(textOf(outcome), /未绑定能力（1 项）：/)
  assert.match(textOf(outcome), /\[panel_key\] orphan\.enabled/)
})

test('打包：相对 out 是导出目录下的子目录（不是被忽略）', async (t) => {
  const h = await harness(t)
  const outcome = await call(h.world, TOOL_PACK, {
    files: templateFiles('minimal'),
    out: 'sub/deeper',
  })
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.equal(
    existsSync(join(exportsDir(h.dataDir), 'sub', 'deeper', 'idiom-local-0.1.0.humanlike.json')),
    true,
  )
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'idiom-local-0.1.0.humanlike.json')), false)
})

test('打包：壳自己读取的面板键不算未绑定', async (t) => {
  const h = await harness(t)
  const shellFields = SHELL_PANEL_KEYS.map(
    (key) =>
      `${key}:\n  type: boolean\n  default: true\n  label: ${key}\n  description: 壳直接读取\n  storage: 壳的设置\n  privacy: 无\n  recover: 无\n`,
  ).join('')
  const files = templateFiles('minimal').map((file) =>
    file.path === 'panel/fields.yaml' ? { ...file, text: `${file.text}${shellFields}` } : file,
  )
  const outcome = await call(h.world, TOOL_PACK, { files })
  assert.equal(isFailed(outcome), false, textOf(outcome))
  assert.match(textOf(outcome), /未绑定能力：无/)
})

test('pack 与 export 的分工：pack 固定命名，export 写任意路径', async (t) => {
  const h = await harness(t)
  const arbitrary = join(h.dataDir, 'elsewhere', 'custom-name.json')
  mkdirSync(join(h.dataDir, 'elsewhere'), { recursive: true })
  const exported = await call(h.world, TOOL_EXPORT, { files: templateFiles('minimal'), out: arbitrary })
  assert.equal(isFailed(exported), false, textOf(exported))
  assert.equal(existsSync(arbitrary), true)

  const packed = await call(h.world, TOOL_PACK, { files: templateFiles('minimal') })
  assert.equal(isFailed(packed), false, textOf(packed))
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'idiom-local-0.1.0.humanlike.json')), true)
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'custom-name.json')), false)
})

test('打包：未启用时相对目录拒绝，绝对目录可用', async (t) => {
  const h = await harness(t, { enabled: false })
  const relative = await call(h.world, TOOL_PACK, { files: templateFiles('minimal') })
  assert.ok(isFailed(relative))
  assert.match(textOf(relative), /未启用/)

  const outside = tempDir('humanlike-pack-out-')
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const absolute = await call(h.world, TOOL_PACK, {
    files: templateFiles('minimal'),
    out: outside,
  })
  assert.equal(isFailed(absolute), false, textOf(absolute))
  assert.equal(existsSync(join(outside, 'idiom-local-0.1.0.humanlike.json')), true)
})

test('unboundCapabilities：未知实现与附注提供者都列出来', () => {
  const items: UnboundCapability[] = unboundCapabilities(
    playbook(),
    [moduleWith('builtin.ghost'), moduleWith('builtin.humanizer_calibrate')],
    [],
  )
  assert.deepEqual(
    items.map((item) => `${item.kind}:${unboundLabel(item)}`),
    ['tool_implementation:memory/recall', 'turn_note_provider:memory/recall'],
  )
})

test('unboundCapabilities：包自带实现有 code 入口就不算未绑定，没有 code 仍列出来', () => {
  const withCode: ModuleManifest = { ...moduleWith(PACK_IMPLEMENTATION), code: 'modules/memory/run.mjs' }
  assert.deepEqual(unboundCapabilities(playbook(), [withCode], []), [])
  const items = unboundCapabilities(playbook(), [moduleWith(PACK_IMPLEMENTATION)], [])
  assert.deepEqual(
    items.map((item) => `${item.kind}:${unboundLabel(item)}`),
    ['tool_implementation:memory/recall'],
  )
  assert.match(items[0]?.reason ?? '', /要本模块声明 code 入口/)
})

test('unboundCapabilities：面板键按读取方判定（enabledBy 与 dependsOn）', () => {
  const files = [
    {
      path: 'panel/fields.yaml',
      text: [
        'a.enabled: {type: boolean, default: true, label: A, description: A, storage: s, privacy: p, recover: r}',
        'b.enabled: {type: boolean, default: true, label: B, description: B, storage: s, privacy: p, recover: r, dependsOn: [a.enabled]}',
        'c.enabled: {type: boolean, default: true, label: C, description: C, storage: s, privacy: p, recover: r}',
        '',
      ].join('\n'),
    },
  ]
  const module: ModuleManifest = { ...moduleWith('builtin.local_dictionary'), enabledBy: 'a.enabled' }
  const items = unboundCapabilities({ ...playbook(), panel: 'panel/fields.yaml' }, [module], files)
  // a.enabled 被模块 enabledBy 读、也被 b 的 dependsOn 读；b 与 c 没有读取方。
  assert.deepEqual(
    items.map((item) => `${item.kind}:${unboundLabel(item)}`),
    ['panel_key:b.enabled', 'panel_key:c.enabled'],
  )
})

test('面板键只被 module.reads 读：不算没有读取方', () => {
  const files = [{ path: 'panel/fields.yaml', text: ORPHAN_PANEL.replace(/orphan/g, 'lookup') }]
  const module: ModuleManifest = {
    id: 'lookup',
    when: ['always'],
    unless: [],
    inject: ['turn_event'],
    prompt: 'modules/lookup/prompt.md',
    tools: [],
    reads: ['lookup.enabled'],
  }
  const book: Playbook = { ...playbook(), panel: 'panel/fields.yaml' }
  const items = unboundCapabilities(book, [module], files)
  assert.deepEqual(items.filter((item) => item.kind === 'panel_key'), [], JSON.stringify(items))
})

test('打包：只含界面文件的草稿拒绝无签名导出，并指向签名并打包；不写分发文件', async (t) => {
  const h = await harness(t)
  const uiOnly = templateFiles('family').map((file) => file.path === 'playbook.yaml'
    ? { ...file, text: `${file.text}ui: [card.html]\n` } : file)
  writeDraft(h.draftsRoot, 'ui-only', [...uiOnly, { path: 'card.html', text: '<p>card</p>\n' }])
  const outcome = await call(h.world, TOOL_PACK, { draft: 'ui-only' })
  assert.ok(isFailed(outcome))
  assert.match(textOf(outcome), /\[E_BUNDLE_UNSUPPORTED\]/)
  assert.match(textOf(outcome), /签名并打包/)
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'family-module-0.1.0.humanlike.json')), false)
})
