import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { PackFile } from 'humanlike-playbook-schema'
import { resolveWorkshopPaths } from '../src/config.ts'
import { commitMix, mixDigest, readMixHistory, undoMix, type MixMapping } from '../src/mix-history.ts'
import { filesIn } from './helpers/common.ts'
import { tempDir, writeDraft } from './helpers/draft.ts'

function example(...ids: string[]): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: cabin', "version: '0.1.0'", 'schemaVersion: 2', 'hostApi: 6',
        'modules:', ...ids.map(id => `  - modules/${id}/module.yaml`), '# 原稿注释', '',
      ].join('\r\n'),
    },
    ...ids.flatMap(id => [
      {
        path: `modules/${id}/module.yaml`,
        text: `id: ${id}\nwhen: [always]\nunless: []\ninject: [static_prefix]\nprompt: modules/${id}/prompt.md\ntools: []\n`,
      },
      { path: `modules/${id}/prompt.md`, text: `周六的天气。${id}  \r\n` },
    ]),
  ]
}

function origin(id: string): MixMapping {
  return { sourceId: 'another', sourceVersion: '1.0.0', sourceDigest: 'a'.repeat(64), kind: 'module', from: id, to: id }
}

function work(t: TestContext) {
  const dataDir = tempDir('workshop-mix-')
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const resolved = resolveWorkshopPaths(dataDir, '')
  assert.ok(resolved.ok)
  const { paths } = resolved
  const draft = 'my-pack'
  const dir = writeDraft(paths.draftsRoot, draft, example('rose'))
  const read = () => filesIn(dir)
  const beforeDigest = mixDigest(read())
  const mix = {
    paths, draft, beforeDigest, files: example('rose', 'sun', 'rain'), mapping: [origin('sun'), origin('rain')],
  }
  return { paths, draft, dir, read, mix }
}

test('确认后仅换入成品包，重开工坊可整次撤销，原稿逐字节保留', (t) => {
  const { paths, draft, read, mix } = work(t)
  const original = read()
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: [] })
  const saved = commitMix(mix)
  assert.ok(saved.ok, saved.ok ? '' : saved.reason)
  assert.equal(saved.digest, mixDigest(read()))
  assert.deepEqual(read(), [...mix.files].sort((a, b) => a.path < b.path ? -1 : 1))

  const reopened = resolveWorkshopPaths(paths.dataDir, '')
  assert.ok(reopened.ok)
  assert.deepEqual(readMixHistory(reopened.paths, draft), { ok: true, canUndo: true, mapping: mix.mapping })
  const undo = () => undoMix({ paths: reopened.paths, draft, expectedDigest: saved.digest })
  const restored = undo()
  assert.ok(restored.ok, restored.ok ? '' : restored.reason)
  assert.equal(restored.digest, mix.beforeDigest)
  assert.deepEqual(read(), original)
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: [] })
  assert.equal(undo().ok, false)
})

test('再合并校验失败保留上一轮可撤销记录；连续成功只撤销最后一轮并恢复上一轮映射', (t) => {
  const { paths, draft, read, mix } = work(t)
  const first = commitMix(mix)
  assert.ok(first.ok)
  const middle = read()
  const merge = { ...mix, beforeDigest: first.digest, mapping: [origin('sky')] }
  const invalid = commitMix({ ...merge, files: [{ path: 'playbook.yaml', text: '坏清单' }] })
  assert.equal(invalid.ok, false)
  assert.deepEqual(read(), middle)
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: true, mapping: mix.mapping })

  const second = commitMix({ ...merge, files: example('rose', 'sun', 'rain', 'sky') })
  assert.ok(second.ok)
  assert.deepEqual(readMixHistory(paths, draft), {
    ok: true, canUndo: true, mapping: [...mix.mapping, origin('sky')],
  })
  assert.equal(undoMix({ paths, draft, expectedDigest: first.digest }).ok, false, '旧页面不能撤销新合并')
  assert.ok(undoMix({ paths, draft, expectedDigest: second.digest }).ok)
  assert.deepEqual(read(), middle)
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: mix.mapping })
  assert.equal(undoMix({ paths, draft, expectedDigest: first.digest }).ok, false)
})
test('相同内容不生成空撤销；用户后改一字也不能重用旧预览或旧撤销', (t) => {
  const { paths, draft, dir, read, mix } = work(t)
  assert.equal(mixDigest(read().reverse()), mix.beforeDigest)
  assert.notEqual(mixDigest(read().map(f => ({ ...f, path: 'moved/' + f.path }))), mix.beforeDigest)
  assert.equal(commitMix({ ...mix, files: read().reverse() }).ok, false)
  const first = commitMix(mix)
  assert.ok(first.ok)
  writeFileSync(join(dir, 'modules/rose/prompt.md'), '作者刚改过。')
  const changed = read()
  assert.equal(commitMix({ ...mix, beforeDigest: first.digest }).ok, false)
  assert.equal(undoMix({ paths, draft, expectedDigest: first.digest }).ok, false)
  assert.equal(undoMix({ paths, draft, expectedDigest: mixDigest(changed) }).ok, false)
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: mix.mapping })
  assert.deepEqual(read(), changed)
})
test('混搭记录不能落在草稿根内，越界草稿名也不能提交', (t) => {
  const { paths, draft, read, mix } = work(t)
  const original = read()
  const unsafe = { ...paths, dataDir: paths.draftsRoot, draftsRootIsUserAbsolute: true }
  assert.equal(commitMix({ ...mix, paths: unsafe }).ok, false)
  assert.deepEqual(readdirSync(paths.draftsRoot), [draft])
  for (const name of ['..', '.', join(paths.draftsRoot, draft)]) {
    assert.equal(commitMix({ ...mix, draft: name }).ok, false)
  }
  assert.deepEqual(read(), original)
})

test('工作区链接不可将混搭记录引向其他目录', (t) => {
  const { paths, read, mix } = work(t)
  const outside = tempDir('other-workspace-')
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const original = read()
  symlinkSync(outside, join(paths.dataDir, 'humanlike-workshop/mix-history'), 'junction')
  assert.equal(commitMix(mix).ok, false)
  assert.deepEqual(readdirSync(outside), [])
  assert.deepEqual(read(), original)
})
test('工作区快照损坏时不撤销、不覆写现有草稿，找回原快照后仍可撤销', (t) => {
  const { paths, draft, read, mix } = work(t)
  const before = read()
  const first = commitMix(mix)
  assert.ok(first.ok)
  const current = read()
  const dir = join(paths.dataDir, 'humanlike-workshop/mix-history')
  const file = join(dir, readdirSync(dir)[0])
  const saved = readFileSync(file, 'utf8')
  const undo = () => undoMix({ paths, draft, expectedDigest: first.digest })
  const changed = saved.replace('周六的天气', '另一份草稿')
  assert.notEqual(changed, saved)
  for (const bad of ['{', '{}', changed]) {
    writeFileSync(file, bad)
    assert.equal(readMixHistory(paths, draft).ok, false)
    assert.equal(undo().ok, false)
    assert.deepEqual(read(), current)
  }
  writeFileSync(file, saved)
  assert.ok(undo().ok)
  assert.deepEqual(read(), before)
})
test('纯数据混搭拒绝写入已声明的包代码，保留原稿', (t) => {
  const { mix, read } = work(t)
  const original = read()
  const files = example('rose', 'sun', 'rain')
  files[0] = { ...files[0], text: files[0].text + 'code: [run.mjs]\n' }
  files.push({ path: 'run.mjs', text: 'export function run() { return 1 }\n' })
  const result = commitMix({ ...mix, files })
  assert.equal(result.ok, false)
  assert.deepEqual(read(), original)
})
test('含工作区内部目录链接的原稿不静默改成普通目录', (t) => {
  const { dir, mix } = work(t)
  const alias = join(dir, 'other')
  symlinkSync(join(dir, 'modules/rose'), alias, 'junction')
  const files = [
    ...example('rose'),
    ...example('rose').slice(1).map(file => ({ path: file.path.replace('modules/rose/', 'other/'), text: file.text })),
  ]
  const merged = commitMix({ ...mix, beforeDigest: mixDigest(files) })
  assert.equal(merged.ok, false)
  assert.equal(readFileSync(join(alias, 'prompt.md'), 'utf8'), '周六的天气。rose  \r\n')
})
test('切换草稿根后，同名同内容的草稿不能互用撤销记录', (t) => {
  const { paths, draft, mix } = work(t)
  const first = commitMix(mix)
  assert.ok(first.ok)
  const other = { ...paths, draftsRoot: join(paths.dataDir, 'elsewhere'), draftsRootIsUserAbsolute: true }
  const copy = writeDraft(other.draftsRoot, draft, mix.files)
  const original = filesIn(copy)
  assert.deepEqual(readMixHistory(other, draft), { ok: true, canUndo: false, mapping: [] })
  assert.equal(undoMix({ paths: other, draft, expectedDigest: first.digest }).ok, false)
  assert.deepEqual(filesIn(copy), original)
  assert.ok(undoMix({ paths, draft, expectedDigest: first.digest }).ok)
})
test('原稿含无效 UTF-8 字节时拒绝保存，避免撤销后字节丢失', (t) => {
  const { dir, read, mix } = work(t)
  const prompt = join(dir, 'modules/rose/prompt.md')
  const bytes = Buffer.from([0x61, 0xff, 0x62])
  writeFileSync(prompt, bytes)
  const result = commitMix({ ...mix, beforeDigest: mixDigest(read()) })
  assert.equal(result.ok, false)
  assert.deepEqual(readFileSync(prompt), bytes)
})

test('只改版本保留仍在的模块映射，再混搭与撤销沿用来源，换包不继承旧记录', t => {
  const { paths, draft, dir, mix, read } = work(t)
  const first = commitMix(mix)
  assert.ok(first.ok)
  const update = (old: string, value: string) => {
    const root = join(dir, 'playbook.yaml')
    writeFileSync(root, readFileSync(root, 'utf8').replace(old, value))
  }
  update('0.1.0', '0.1.1')
  const edited = read()
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: mix.mapping })
  const second = commitMix({
    ...mix, beforeDigest: mixDigest(edited), mapping: [origin('sky')],
    files: example('rose', 'sun', 'rain', 'sky').map(f => ({ ...f, text: f.text.replace('0.1.0', '0.1.1') })),
  })
  assert.ok(second.ok)
  assert.deepEqual(readMixHistory(paths, draft),
    { ok: true, canUndo: true, mapping: [...mix.mapping, origin('sky')] })
  assert.ok(undoMix({ paths, draft, expectedDigest: second.digest }).ok)
  assert.deepEqual(read(), edited)
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: mix.mapping })
  writeFileSync(join(dir, 'modules/sun/prompt.md'), '替换了这一份模块的内容。')
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: [origin('rain')] })
  update('id: cabin', 'id: moved')
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: false, mapping: [] })
})
