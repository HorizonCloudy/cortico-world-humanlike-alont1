/**
 * 表单编辑面板 RPC：列 / 读草稿、模型、字段校验、内存预览、保存。
 *
 * 断言只看面板回执与磁盘上的真实文件：
 * - 预览不落盘；保存原子且校验失败不写；
 * - 乐观并发：旧哈希的保存不覆盖；
 * - 草稿读写限 drafts root；工坊未启用时拒绝并提示。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { packContentHash } from 'humanlike-playbook-schema'
import type { PackFile } from 'humanlike-playbook-schema'
import { templateFiles } from '../src/index.ts'
import type { HumanlikeWorkshopWorld } from '../src/index.ts'
import { harness } from './helpers/harness.ts'
import type { Harness } from './helpers/harness.ts'
import { writeDraft } from './helpers/draft.ts'

type Rpc = (method: string, args?: unknown[]) => Promise<unknown>

interface RpcFailure {
  ok: false
  code: string
  reason: string
  currentHash?: string
  issues?: Array<{ code: string; message: string }>
}

const rpc = (world: HumanlikeWorkshopWorld): Rpc => {
  const decl = world.webUi()
  const invoke = decl.invoke
  assert.ok(invoke, 'webUi 必须声明 invoke')
  return (method, args = []) => invoke.call(decl, 'editor', method, args)
}

/** 递归读目录里的全部文件，路径用 / 分隔。 */
function filesIn(dir: string, prefix = ''): PackFile[] {
  const out: PackFile[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...filesIn(full, rel))
    else out.push({ path: rel, text: readFileSync(full, 'utf8') })
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

const rootText = (h: Harness, name: string): string =>
  readFileSync(join(h.draftsRoot, name, 'playbook.yaml'), 'utf8')

async function seeded(t: TestContext): Promise<Harness> {
  const h = await harness(t)
  writeDraft(h.draftsRoot, 'alpha', templateFiles('minimal'))
  writeDraft(h.draftsRoot, 'beta', templateFiles('family'))
  return h
}

/* ── 启用边界 ─────────────────────────────────────────────────── */

test('工坊未启用：草稿读写一律拒绝并提示', async (t) => {
  const h = await harness(t, { enabled: false })
  const call = rpc(h.world)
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
  const call = rpc(h.world)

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
  const result = (await rpc(h.world)('read', [{ name: 'missing' }])) as RpcFailure
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_DRAFT_NOT_FOUND')
})

/* ── 字段校验 ─────────────────────────────────────────────────── */

test('字段校验：字段表错误与共享校验器的新问题都带码返回', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world)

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
  const call = rpc(h.world)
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

test('保存：原子写入，保留注释与未知字段，哈希与磁盘一致', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world)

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
  const call = rpc(h.world)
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
  const call = rpc(h.world)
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
  const call = rpc(h.world)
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
  const call = rpc(h.world)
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
  await assert.rejects(() => rpc(h.world)('nope'), /未知方法：nope/)
})


test('草稿名不接受绝对路径与 UNC：面板读不到草稿根之外的目录（审查 H33）', async (t) => {
  const h = await harness(t)
  const call = rpc(h.world)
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
