/**
 * 表单编辑面板 RPC：列 / 读草稿、模型、字段校验、内存预览、保存。
 *
 * 断言只看面板回执与磁盘上的真实文件：
 * - 预览不落盘；保存原子且校验失败不写；
 * - 乐观并发：旧哈希的保存不覆盖；
 * - 草稿读写限 drafts root；工坊未启用时拒绝并提示。
 */
import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { packContentHash } from 'humanlike-playbook-schema'
import type { PackFile } from 'humanlike-playbook-schema'
import { templateFiles } from '../src/index.ts'
import { harness } from './helpers/harness.ts'
import type { Harness } from './helpers/harness.ts'
import { writeDraft } from './helpers/draft.ts'
import { filesIn, rootText, rpc } from './helpers/common.ts'
import { flush, makePanelContext } from './helpers/panel-ctx.ts'
import client from '../webui/client.js'

interface RpcFailure {
  ok: false
  code: string
  reason: string
  currentHash?: string
  issues?: Array<{ code: string; message: string }>
}

async function seeded(t: TestContext): Promise<Harness> {
  const h = await harness(t)
  writeDraft(h.draftsRoot, 'alpha', templateFiles('minimal'))
  writeDraft(h.draftsRoot, 'beta', templateFiles('family'))
  return h
}

/* ── 启用边界 ─────────────────────────────────────────────────── */

test('工坊未启用：草稿读写一律拒绝并提示', async (t) => {
  const h = await harness(t, { enabled: false })
  const call = rpc(h.world, 'editor')
  for (const method of ['drafts', 'read', 'model', 'preview']) {
    const result = (await call(method, method === 'drafts' ? [] : [{ name: 'x' }])) as RpcFailure
    assert.equal(result.ok, false, method)
    assert.equal(result.code, 'E_EDITOR_DISABLED', method)
    assert.match(result.reason, /未启用/, method)
  }
  assert.equal(readdirSync(h.dataDir).length, 0, '未启用时不该建草稿根或写任何东西')
})

/* ── 列 / 读 / 模型 ────────────────────────────────────────────── */

test('列草稿与读草稿：模型分节、哈希、文件清单', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')

  const list = (await call('drafts')) as {
    ok: true
    drafts: Array<{ name: string }>
    skipped: unknown[]
  }
  assert.deepEqual(list.drafts.map((entry) => entry.name), ['alpha', 'beta'])
  assert.deepEqual(list.skipped, [])

  const read = (await call('read', [{ name: 'alpha' }])) as {
    ok: true
    name: string
    hash: string
    files: Array<{ path: string }>
    issues: unknown[]
    model: { sections: Array<{ file: string; groups: Array<{ id: string }> }> }
  }
  assert.equal(read.ok, true)
  assert.equal(read.name, 'alpha')
  assert.match(read.hash, /^[0-9a-f]{64}$/)
  assert.ok(read.files.some((file) => file.path === 'playbook.yaml'))
  assert.deepEqual(read.issues, [])
  assert.equal(read.model.sections[0]?.file, 'playbook.yaml')
  assert.ok(read.model.sections[0]?.groups.some((group) => group.id === 'identity'))
  assert.ok(read.model.sections.some((section) => section.file === 'modules/lookup/module.yaml'))

  // 哈希与磁盘内容一致：同 dir 读回来的文件集合。
  assert.equal(read.hash, packContentHash(filesIn(join(h.draftsRoot, 'alpha'))))

  const model = (await call('model', [{ name: 'alpha' }])) as { ok: true; hash: string; model: unknown }
  assert.equal(model.ok, true)
  assert.equal(model.hash, read.hash)
  assert.deepEqual(model.model, read.model)
})

test('读不存在的草稿：结构化错误码，不抛异常', async (t) => {
  const h = await harness(t)
  const result = (await rpc(h.world, 'editor')('read', [{ name: 'missing' }])) as RpcFailure
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_DRAFT_NOT_FOUND')
})

/* ── 字段校验 ─────────────────────────────────────────────────── */

test('字段校验：字段表错误与共享校验器的新问题都带码返回', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')

  const badEnum = (await call('validateField', [
    { name: 'alpha', file: 'modules/lookup/module.yaml', key: 'when', value: ['bogus'] },
  ])) as RpcFailure
  assert.equal(badEnum.ok, false)
  assert.equal(badEnum.code, 'E_FORM_ENUM')

  const ok = await call('validateField', [
    { name: 'alpha', file: 'modules/lookup/module.yaml', key: 'when', value: ['always'] },
  ])
  assert.deepEqual(ok, { ok: true })

  // 字段表过得了，但共享校验器会报的跨字段问题（panel 引用不存在的文件）。
  const missingRef = (await call('validateField', [
    { name: 'alpha', file: 'playbook.yaml', key: 'panel', value: 'panel/missing.yaml' },
  ])) as RpcFailure
  assert.equal(missingRef.ok, false)
  assert.equal(missingRef.code, 'E_REF_MISSING')

  const unknownField = (await call('validateField', [
    { name: 'alpha', file: 'playbook.yaml', key: 'x-note', value: 'hi' },
  ])) as RpcFailure
  assert.equal(unknownField.code, 'E_EDITOR_UNKNOWN_FIELD')
})

/* ── 预览不落盘 ───────────────────────────────────────────────── */

test('预览：返回改动与校验结果，磁盘一字不动', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')
  const before = filesIn(h.draftsRoot)

  const preview = (await call('preview', [
    { name: 'alpha', edits: [{ file: 'playbook.yaml', key: 'version', value: '0.9.0' }] },
  ])) as { ok: boolean; changed: PackFile[]; issues: unknown[] }
  assert.equal(preview.ok, true)
  assert.equal(preview.issues.length, 0)
  assert.equal(preview.changed.length, 1)
  assert.match(preview.changed[0]?.text ?? '', /0\.9\.0/)

  // 坏改动：预览返回问题，同样不落盘。
  const bad = (await call('preview', [
    { name: 'alpha', edits: [{ file: 'playbook.yaml', key: 'id', value: 'BAD ID' }] },
  ])) as { ok: boolean; problems: Array<{ code: string }> }
  assert.equal(bad.ok, false)
  assert.equal(bad.problems[0]?.code, 'E_FORM_PATTERN')

  assert.deepEqual(filesIn(h.draftsRoot), before)
})

/* ── 保存 ─────────────────────────────────────────────────────── */

test('普通表单可以一次修复多份清单，预览与校验失败不写盘，已知字段和备注不能冒充未知键', async t => {
  const h = await harness(t)
  const name = 'repair'
  const files = templateFiles('minimal').map(file => {
    if (file.path === 'playbook.yaml') return { ...file, text: file.text + 'flowz: []\nx-备注: {flows: [1,2]}  # 保留\n' }
    if (file.path === 'modules/lookup/module.yaml') {
      return { ...file, text: file.text.replace('    input:', '    permisions: []\n    input:') + 'tools[0].permisions: 顶层\n' }
    }
    if (file.path === 'panel/fields.yaml') return { ...file, text: file.text + '  defaut: false\n' }
    return file
  })
  const dir = writeDraft(h.draftsRoot, name, files)
  const original = filesIn(dir)
  const call = rpc(h.world, 'editor')
  const read = await call('read', [{ name }]) as {
    hash: string; issues: { file: string; fieldPath: (string | number)[]; remedy: string }[]
  }
  const args = { name, expectedHash: read.hash, edits: [{ file: 'playbook.yaml', key: 'version', value: '0.2.0' }] }
  assert.equal(read.issues.length, 4)
  const removeUnknown = read.issues.map(issue => JSON.stringify([issue.file, ...issue.fieldPath]))
  assert.equal(new Set(removeUnknown).size, 4, '不能按含点的显示路径合并两处问题')
  for (const key of ['version', 'x-备注']) {
    const bad = await call('save', [{ ...args, removeUnknown: [JSON.stringify(['playbook.yaml', key])] }]) as RpcFailure
    assert.equal(bad.code, 'E_EDITOR_ARG')
  }
  const refused = await call('save', [{ ...args, removeUnknown: removeUnknown.slice(1) }]) as RpcFailure
  assert.equal(refused.ok, false)
  assert.equal(refused.issues?.length, 1)
  const preview = await call('preview', [{ ...args, removeUnknown }]) as { ok: boolean; changed: PackFile[] }
  assert.ok(preview.ok, JSON.stringify(preview))
  assert.equal(preview.changed.length, 3)
  assert.deepEqual(filesIn(dir), original)
  const saved = await call('save', [{ ...args, removeUnknown }]) as { ok: boolean }
  assert.ok(saved.ok)
  assert.match(rootText(h, name), /x-备注: \{flows: \[1,2\]\}  # 保留/)
  assert.match(rootText(h, name), /0\.2\.0/)
  assert.deepEqual((await call('read', [{ name }]) as { issues: unknown[] }).issues, [])
  assert.equal((await call('save', [{ ...args, removeUnknown }]) as RpcFailure).code, 'E_EDITOR_CONFLICT')
})

test('未知字段超过单批上限也能一次修完：99 / 100 / 101 项都删干净', async t => {
  const h = await harness(t)
  const call = rpc(h.world, 'editor')
  for (const count of [99, 100, 101]) {
    const name = `many-${count}`
    const typos = Array.from({ length: count }, (_, index) => `typo${index}: 1`).join('\n')
    writeDraft(h.draftsRoot, name, templateFiles('minimal').map(file =>
      file.path === 'playbook.yaml' ? { ...file, text: `${file.text}${typos}\n` } : file))
    const read = await call('read', [{ name }]) as {
      hash: string; issues: { file: string; fieldPath: (string | number)[] }[]
    }
    assert.equal(read.issues.length, count, String(count))
    const removeUnknown = read.issues.map(issue => JSON.stringify([issue.file, ...issue.fieldPath]))
    const preview = await call('preview', [{ name, removeUnknown }]) as { ok: boolean }
    assert.equal(preview.ok, true, `${count}: ${JSON.stringify(preview)}`)
    const saved = await call('save', [{ name, expectedHash: read.hash, removeUnknown }]) as { ok: boolean; reason?: string }
    assert.ok(saved.ok, `${count}: ${JSON.stringify(saved)}`)
    assert.equal((await call('read', [{ name }]) as { issues: unknown[] }).issues.length, 0, String(count))
    assert.doesNotMatch(rootText(h, name), /typo\d+: 1/, String(count))
  }
})

test('表单删除列表首键、数字键与空键：未编辑的长编号、注释与键序逐字保留', async t => {
  const h = await harness(t)
  const name = 'shapes'
  const files = templateFiles('minimal').map(file => {
    if (file.path === 'playbook.yaml') return { ...file, text: `${file.text}2026: 年份键\na.b: 点号键\n` }
    if (file.path === 'modules/lookup/module.yaml') {
      return {
        ...file,
        text: file.text
          .replace('  - id: lookup_local', '  - permisions: []\n    id: lookup_local')
          .replace('    input: {term: string}', '    input: {term: string, example: 9007199254740993} # 别动这行'),
      }
    }
    return file
  })
  const dir = writeDraft(h.draftsRoot, name, files)
  const before = filesIn(dir)
  const moduleBefore = before.find(file => file.path === 'modules/lookup/module.yaml')?.text ?? ''
  const call = rpc(h.world, 'editor')
  const read = await call('read', [{ name }]) as {
    hash: string; issues: { file: string; fieldPath: (string | number)[] }[]
  }
  assert.equal(read.issues.length, 3, JSON.stringify(read.issues))
  const removeUnknown = read.issues.map(issue => JSON.stringify([issue.file, ...issue.fieldPath]))
  const saved = await call('save', [{ name, expectedHash: read.hash, removeUnknown }]) as { ok: boolean; reason?: string }
  assert.ok(saved.ok, JSON.stringify(saved))
  const after = filesIn(dir)
  assert.equal(after.find(file => file.path === 'modules/lookup/module.yaml')?.text,
    moduleBefore.replace('  - permisions: []\n    id:', '  - id:'), '列表标记留着，只删被标记的那个键')
  assert.match(after.find(file => file.path === 'modules/lookup/module.yaml')?.text ?? '',
    /input: \{term: string, example: 9007199254740993\} # 别动这行/)
  assert.doesNotMatch(rootText(h, name), /2026:|a\.b:/)
  assert.equal((await call('read', [{ name }]) as { issues: unknown[] }).issues.length, 0)
})

async function openEditor(h: Harness, invoke = rpc(h.world, 'editor')) {
  const ctx = makePanelContext({ invoke })
  const click = async (label: string) => {
    const button = ctx.root.find(el => el.tag === 'button' && (el.textContent || el.label) === label)
    assert.ok(button, label)
    button.onClick?.()
    await flush()
  }
  client.panels.editor.mount(ctx)
  await flush()
  return { ctx, click }
}

test('切入混搭后，迟到的表单预览不能在混搭页显示', async t => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const { ctx, click } = await openEditor(h, async (method, args) => {
    if (method === 'preview') await pending
    return call(method, args)
  })
  await click('预览（不落盘）')
  assert.match(ctx.root.text, /预览中/)
  await click('混搭')
  assert.match(ctx.root.text, /合入草稿「alpha」/)
  release()
  await flush()
  assert.doesNotMatch(ctx.root.text, /预览中|预览：/)
  await click('表单视图')
  await click('预览（不落盘）')
  assert.match(ctx.root.text, /预览：校验通过/)
})

test('普通表单保留启动冲突的定位和建议，只能标记删除同名的含点未知键', async t => {
  const h = await harness(t)
  const name = 'startup'
  const file = 'modules/lookup/module.yaml'
  const startup = 'startup: { mode: optional, defaultEnabled: false } # 保留\n'
  const typo = 'startup.defaultEnabled: 顶层未知键\n'
  const files = templateFiles('minimal').map(item =>
    item.path === file ? { ...item, text: item.text + startup + typo } : item)
  const dir = writeDraft(h.draftsRoot, name, files)
  const original = filesIn(dir)
  const call = rpc(h.world, 'editor')
  const removeUnknown = [JSON.stringify([file, 'startup', 'defaultEnabled'])]
  for (const method of ['preview', 'save']) {
    const result = await call(method, [{ name, expectedHash: packContentHash(original), removeUnknown }]) as RpcFailure
    assert.equal(result.code, 'E_EDITOR_ARG', method)
  }

  const { ctx, click } = await openEditor(h)
  assert.match(ctx.root.text, /E_STARTUP_SHAPE.*startup › defaultEnabled.*panel\/fields\.yaml.*lookup\.enabled\.default.*改成同一个布尔值/)
  const buttons = ctx.root.findAll(el => el.tag === 'button' && el.textContent === '标记删除')
  assert.deepEqual(buttons.map(button => button.getAttribute('aria-label')), [`标记删除 · ${file} · startup.defaultEnabled`])
  await click('标记删除')
  await click('预览（不落盘）')
  assert.match(ctx.root.text, /预览：1 处问题.*E_STARTUP_SHAPE/)
  assert.equal(ctx.root.find(el => el.tag === 'pre')?.text, files.find(item => item.path === file)?.text.replace(typo, ''))
  await click('保存')
  assert.match(ctx.root.text, /E_BUNDLE_PACK/)
  assert.deepEqual(filesIn(dir), original)
})

test('普通表单显示修改建议，标记删除可撤销，切换视图后仍能预览、保存与重开', async t => {
  const h = await seeded(t)
  const before = rootText(h, 'alpha') + 'flowz: []\nx-note: keep\n'
  writeFileSync(join(h.draftsRoot, 'alpha', 'playbook.yaml'), before)
  const { ctx, click } = await openEditor(h)
  assert.match(ctx.root.text, /playbook.yaml.*flowz.*核对字段拼写/)
  await click('标记删除')
  assert.match(ctx.guards[0]() ?? '', /未保存/)
  await click('撤销删除')
  assert.equal(ctx.guards[0](), null)
  await click('标记删除')
  await click('节点视图')
  await click('表单视图')
  await click('预览（不落盘）')
  assert.match(ctx.root.text, /校验通过/)
  assert.equal(rootText(h, 'alpha'), before)
  await click('保存')
  await click('刷新草稿')
  assert.equal(rootText(h, 'alpha'), before.replace('flowz: []\n', ''))
  assert.doesNotMatch(ctx.root.text, /flowz|标记删除|撤销删除/)
  assert.equal(ctx.guards[0](), null)
})

test('保存：原子写入，保留注释与未知字段，哈希与磁盘一致', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')

  // 加注释与未知字段，证明保存只改被编辑的节点。
  const original = rootText(h, 'alpha')
  writeFileSync(
    join(h.draftsRoot, 'alpha', 'playbook.yaml'),
    `# 保留我\n${original}x-note: keep\n`,
    'utf8',
  )

  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string }
  assert.equal(read.ok, true)
  const saved = (await call('save', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', key: 'version', value: '0.3.0' }],
      expectedHash: read.hash,
    },
  ])) as { ok: true; hash: string; replaced: boolean }
  assert.equal(saved.ok, true)
  assert.equal(saved.replaced, true)

  const text = rootText(h, 'alpha')
  assert.match(text, /# 保留我/)
  assert.match(text, /x-note: keep/)
  assert.match(text, /0\.3\.0/)
  assert.equal(saved.hash, packContentHash(filesIn(join(h.draftsRoot, 'alpha'))))
  // 没有残留的 staging / backup 目录。
  assert.deepEqual(
    readdirSync(h.draftsRoot).sort(),
    ['alpha', 'beta'],
  )
})

test('保存：共享校验器不通过就整批拒绝，磁盘不动', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string }
  const before = filesIn(h.draftsRoot)

  const missingRef = (await call('save', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', key: 'modules', value: ['modules/missing/module.yaml'] }],
      expectedHash: read.hash,
    },
  ])) as RpcFailure
  assert.equal(missingRef.ok, false)
  assert.equal(missingRef.code, 'E_BUNDLE_PACK')
  assert.ok((missingRef.issues ?? []).some((issue) => issue.code === 'E_REF_MISSING'))

  const badPattern = (await call('save', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', key: 'id', value: 'BAD ID' }],
      expectedHash: read.hash,
    },
  ])) as RpcFailure
  assert.equal(badPattern.ok, false)
  assert.equal(badPattern.code, 'E_FORM_PATTERN')

  assert.deepEqual(filesIn(h.draftsRoot), before)
})

test('并发保存：旧哈希的第二次保存冲突，不覆盖第一次的结果', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string }

  // 同一读时哈希并行提交两次：同步的读-核-换入保证恰好一个成功。
  const [first, second] = await Promise.all([
    call('save', [
      {
        name: 'alpha',
        edits: [{ file: 'playbook.yaml', key: 'version', value: '0.4.0' }],
        expectedHash: read.hash,
      },
    ]),
    call('save', [
      {
        name: 'alpha',
        edits: [{ file: 'playbook.yaml', key: 'author', value: 'someone-else' }],
        expectedHash: read.hash,
      },
    ]),
  ]) as Array<{ ok: boolean; code?: string; currentHash?: string }>
  const results = [first, second]
  assert.equal(results.filter((item) => item.ok).length, 1)
  const conflict = results.find((item) => !item.ok)
  assert.ok(conflict)
  assert.equal(conflict.code, 'E_EDITOR_CONFLICT')
  assert.match(conflict.currentHash ?? '', /^[0-9a-f]{64}$/)

  const text = rootText(h, 'alpha')
  assert.match(text, /0\.4\.0/)
  assert.doesNotMatch(text, /someone-else/)
})

/* ── 边界 ─────────────────────────────────────────────────────── */

test('草稿读写限 drafts root：越界名带 E_DRAFT_PATH', async (t) => {
  const h = await harness(t)
  const call = rpc(h.world, 'editor')
  const read = (await call('read', [{ name: '../outside' }])) as RpcFailure
  assert.equal(read.ok, false)
  assert.equal(read.code, 'E_DRAFT_PATH')
  const save = (await call('save', [
    { name: '../outside', edits: [], expectedHash: 'x' },
  ])) as RpcFailure
  assert.equal(save.ok, false)
  assert.equal(save.code, 'E_DRAFT_PATH')
})

test('面板 RPC 自设上限：改动条数、单值与参数形状', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'editor')
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string }

  const tooMany = (await call('save', [
    {
      name: 'alpha',
      edits: Array.from({ length: 201 }, () => ({
        file: 'playbook.yaml',
        key: 'version',
        value: '0.1.0',
      })),
      expectedHash: read.hash,
    },
  ])) as RpcFailure
  assert.equal(tooMany.code, 'E_EDITOR_LIMIT')

  const tooBig = (await call('save', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', key: 'author', value: 'a'.repeat(70 * 1024) }],
      expectedHash: read.hash,
    },
  ])) as RpcFailure
  assert.equal(tooBig.code, 'E_EDITOR_LIMIT')

  const badShape = (await call('save', [{ name: 'alpha', edits: 'nope', expectedHash: read.hash }])) as RpcFailure
  assert.equal(badShape.code, 'E_EDITOR_ARG')

  const badValue = (await call('preview', [
    { name: 'alpha', edits: [{ file: 'playbook.yaml', key: 'author', value: { nested: true } }] },
  ])) as RpcFailure
  assert.equal(badValue.code, 'E_EDITOR_ARG')
})

test('未知面板方法：显式抛错（不是静默返回）', async (t) => {
  const h = await harness(t)
  await assert.rejects(() => rpc(h.world, 'editor')('nope'), /未知方法：nope/)
})


test('草稿名不接受绝对路径与 UNC：面板读不到草稿根之外的目录（审查 H33）', async (t) => {
  const h = await harness(t)
  const call = rpc(h.world, 'editor')
  const outside = join(h.dataDir, '..', 'outside-draft')
  for (const name of [outside, '\\\\host\\share\\pack', '/etc/passwd']) {
    const read = (await call('read', [{ name }])) as RpcFailure
    assert.equal(read.ok, false, `绝对/UNC 草稿名必须被拒：${name}`)
    assert.equal(read.code, 'E_EDITOR_NAME')
    assert.match(read.reason, /相对路径/)
  }
  // 相对名仍然可用（这里只验闸门没把正常名字一起挡掉）。
  writeDraft(h.draftsRoot, 'ok-name', templateFiles('minimal'))
  const ok = (await call('read', [{ name: 'ok-name' }])) as { ok: true }
  assert.equal(ok.ok, true)
})
