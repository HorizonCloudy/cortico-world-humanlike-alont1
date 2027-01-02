import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { MAX_BUNDLE_BYTES, type PackFile } from 'humanlike-playbook-schema'
import { resolveWorkshopPaths } from '../src/config.ts'
import { archiveMixHistory, commitMix, mixDigest, readMixHistory, undoMix, type MixMapping } from '../src/mix-history.ts'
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
test('含代码的草稿也能混搭写入并整次撤销，快照逐字节还原；带派生记录的仍被拒', (t) => {
  const { paths, draft, mix, read } = work(t)
  const original = read()
  const files = example('rose', 'sun', 'rain')
  files[0] = { ...files[0], text: files[0].text + 'code: [run.mjs]\n' }
  files.push({ path: 'run.mjs', text: 'export function run() { return 1 }\n' })
  const result = commitMix({ ...mix, files })
  assert.ok(result.ok, result.ok ? '' : result.reason)
  assert.equal(result.digest, mixDigest(read()))
  assert.deepEqual(read(), [...files].sort((a, b) => a.path < b.path ? -1 : 1), 'run.mjs 随合并落盘')
  const undo = undoMix({ paths, draft, expectedDigest: result.digest })
  assert.ok(undo.ok, undo.ok ? '' : undo.reason)
  assert.deepEqual(read(), original, '撤销快照保留代码文件原文，逐字节还原')

  const derived = example('rose', 'sun', 'rain')
  derived[0] = { ...derived[0], text: derived[0].text + 'derived: {parent: {id: elsewhere, version: \'0.1.0\'}}\n' }
  const refused = commitMix({ ...mix, files: derived })
  assert.equal(refused.ok, false)
  assert.match(refused.ok ? '' : refused.reason, /派生记录/)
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

test('允许原样备份过大的记录，记录被换成硬链接或草稿有变时拒绝移动', t => {
  const { paths, draft, dir, mix, read } = work(t)
  assert.ok(commitMix(mix).ok)
  const original = read()
  const history = join(paths.dataDir, 'humanlike-workshop/mix-history')
  const file = join(history, readdirSync(history)[0])
  truncateSync(file, MAX_BUNDLE_BYTES + 1)
  const check = () => {
    const result = readMixHistory(paths, draft)
    assert.ok(!result.ok && result.archiveId)
    assert.match(result.reason, /超过大小上限/)
    return result.archiveId
  }
  const first = check()
  const root = join(dir, 'playbook.yaml')
  const manifest = readFileSync(root, 'utf8')
  writeFileSync(root, manifest + '# 已修改\n')
  assert.equal(archiveMixHistory(paths, draft, first).ok, false)
  writeFileSync(root, manifest)
  const alias = join(paths.dataDir, 'linked-record')
  linkSync(file, alias)
  const linked = readMixHistory(paths, draft)
  assert.ok(!linked.ok && !linked.archiveId)
  assert.equal(archiveMixHistory(paths, draft, first).ok, false)
  assert.equal(statSync(file).nlink, 2)
  rmSync(alias)
  const result = archiveMixHistory(paths, draft, check())
  assert.ok(result.ok)
  assert.equal(statSync(join(history, result.backup)).size, MAX_BUNDLE_BYTES + 1)
  assert.deepEqual(read(), original)
})

for (const stop of ['换入前', '换入后']) {
  test(`第二次混搭在草稿${stop}退出，重开仍可撤销最后一次成功的合并`, t => {
    const { paths, draft, dir, read, mix } = work(t)
    const initial = read()
    const first = commitMix(mix)
    assert.ok(first.ok)
    const middle = read()
    const second = {
      ...mix, beforeDigest: first.digest, files: example('rose', 'sun', 'rain', 'sky'), mapping: [origin('sky')],
    }
    // 真实退出，不能让 save 的 finally 替重启后的读取兜底。
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const { dir, stop, second } = JSON.parse(fs.readFileSync(0, 'utf8'))
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (stop === '换入前' && from === dir) process.exit(73)
        rename(from, to)
        if (stop === '换入后' && to === dir) process.exit(73)
      }
      syncBuiltinESMExports()
      const { commitMix } = await import('./src/mix-history.ts')
      console.error(commitMix(second))
    `], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', input: JSON.stringify({ dir, stop, second }),
    })
    assert.equal(child.status, 73, child.stderr)
    const replaced = stop === '换入后'
    const expectedDigest = mixDigest(replaced ? second.files : middle)
    assert.equal(mixDigest(read()), expectedDigest)
    const mapping = replaced ? [...mix.mapping, ...second.mapping] : mix.mapping
    assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: true, mapping })
    assert.ok(undoMix({ paths, draft, expectedDigest }).ok)
    assert.deepEqual(read(), replaced ? middle : initial)
    assert.deepEqual(readMixHistory(paths, draft), {
      ok: true, canUndo: false, mapping: replaced ? mix.mapping : [],
    })
  })
}

test('待提交记录损坏时只备份坏文件，正式记录保留上次撤销', t => {
  const { paths, draft, mix, read } = work(t)
  const initial = read()
  const saved = commitMix(mix)
  assert.ok(saved.ok)
  const dir = join(paths.dataDir, 'humanlike-workshop/mix-history')
  const file = join(dir, readdirSync(dir)[0])
  const previous = readFileSync(file)
  const pending = file + '.pending'
  const damaged = Buffer.from([0xff, 0x0a])
  writeFileSync(pending, damaged)
  const broken = readMixHistory(paths, draft)
  assert.ok(!broken.ok && broken.archiveId)
  assert.ok(broken.reason.includes('待提交'))
  const moved = archiveMixHistory(paths, draft, broken.archiveId)
  assert.ok(moved.ok)
  assert.deepEqual(readFileSync(join(dir, moved.backup)), damaged)
  assert.deepEqual(readFileSync(file), previous)
  assert.deepEqual(readMixHistory(paths, draft), { ok: true, canUndo: true, mapping: mix.mapping })
  assert.ok(undoMix({ paths, draft, expectedDigest: saved.digest }).ok)
  assert.deepEqual(read(), initial)
})
