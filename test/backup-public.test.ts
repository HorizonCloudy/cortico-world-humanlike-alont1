import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import {
  exportWorldBackup, importWorldBackup, listCorruptBackups, recoverCorruptBackup, type BackupContext,
} from '../src/backup.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { HumanlikeWorld } from '../src/world.ts'

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'backup-public-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const pulse = { key: 'pulse', file: 'pulse.json' }
const learn = { key: 'learn', file: 'learn.json' }
const old = { version: 1, notes: [{ text: '留一条' }] }
const fresh = { version: 2, notes: [], obsessions: [] }
const payload = (files: Record<string, unknown>) => ({ backup: { version: 1, files } })

test('部分备份要先整体校验，有错误时不刷新、不写入、不留快照', async t => {
  const dir = scratch(t)
  let flushed = 0
  const ctx = { moduleDataDir: dir, entries: [
    { ...pulse, target: { flushPending: () => flushed++ } }, learn,
  ] }
  const path = join(dir, pulse.file)
  writeFileSync(path, JSON.stringify(old))
  for (const broken of [[], { version: 1, notes: 5 }, {notes:[null]}, false, 0, {notes:[],bad:NaN}]) {
    await assert.rejects(importWorldBackup(ctx, payload({ pulse: fresh, learn: broken })))
  }
  await assert.rejects(importWorldBackup(ctx, { backup:{ version: 2, files:{ pulse: fresh } } }))
  assert.equal(flushed,0)
  assert.deepEqual(readdirSync(dir),[pulse.file])
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),old)
})

test('后一个模块加载失败会还原前一个模块、旧文件字节和新增文件', async t => {
  const dir = scratch(t)
  const path = join(dir, pulse.file)
  const saved = JSON.stringify(old, null, 3)
  writeFileSync(path, saved)
  let current = old
  const ctx: BackupContext = {moduleDataDir:dir, entries:[
    {...pulse, target:{ reload:()=>{ current = JSON.parse(readFileSync(path, 'utf8')) } }},
    {...learn, target:{ reload:()=>{ if (existsSync(join(dir, learn.file))) throw Error('模拟失败') } }},
  ]}
  await assert.rejects(importWorldBackup(ctx,payload({pulse:fresh, learn:{notes:[]}})),/模拟失败/)
  assert.equal(readFileSync(path,'utf8'),saved)
  assert.deepEqual(current,old)
  assert.equal(existsSync(join(dir,learn.file)),false)
  assert.equal(readdirSync(dir).filter(s=>s.includes('.bak-')).length,1)
})

test('导出读取失败不会把原文件悄悄隔离或导出空状态', t => {
  const dir = scratch(t)
  writeFileSync(join(dir,pulse.file),'{broken')
  assert.throws(()=>exportWorldBackup(dir),/pulse.json/)
  assert.deepEqual(readdirSync(dir),[pulse.file])
})

test('隔离文件修复后方能恢复，非法文件和错误备份不能覆盖当前状态', t=>{
  const dir = scratch(t)
  const ctx = {moduleDataDir:dir,entries:[pulse]}
  const name = 'pulse.json.corrupt-123'
  const unknown = 'other.json.corrupt-123'
  const path = join(dir,pulse.file)
  writeFileSync(path,JSON.stringify(old))
  writeFileSync(join(dir,unknown),'{}')
  writeFileSync(join(dir,name),'{oops')
  assert.deepEqual(listCorruptBackups(dir),[{name}])
  for (const n of [name, unknown, '../'+name]) assert.throws(()=>recoverCorruptBackup(ctx,{name:n}))
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),old)
  assert.ok(existsSync(join(dir,name)))
  writeFileSync(join(dir,name),JSON.stringify(fresh))
  recoverCorruptBackup(ctx,{name})
  assert.equal(existsSync(join(dir,name)),false)
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),fresh)
  const snapshot = readdirSync(dir).find(n=>n.includes('.before-restore-'))!
  assert.deepEqual(JSON.parse(readFileSync(join(dir,snapshot),'utf8')),old)
})

test('养成台导出立即包含未满 300 毫秒的情绪和联动，旧缓冲不会盖回新状态',async t=>{
  const dir = scratch(t)
  const world = new HumanlikeWorld({
    dataDir:dir,timezone:'Asia/Shanghai',cfg:{
      ...HUMANLIKE_DEFAULTS,modules:{...HUMANLIKE_DEFAULTS.modules,feeling:true},
    },
  })
  try {
    const invoke = (action:string, data:Record<string,unknown>={})=>world.webUi().invoke!('studio',action,[data])
    await invoke('feelingAction',{action:'feel',changes:{joy:0.3}})
    const before = await invoke('exportBackup') as {files:{feeling:{axes:object};feelingLinks:{entries:unknown[]}}}
    assert.ok(Object.keys(before.files.feeling.axes).length)
    assert.ok(before.files.feelingLinks.entries.length)
    await invoke('feelingAction',{action:'clearLinks'})
    await invoke('importBackup',{ backup:before })
    await world.stop()
    const after = exportWorldBackup(join(dir,'humanlike'))
    assert.deepEqual(after.files.feelingLinks,before.files.feelingLinks)
  } finally { await world.stop() }
})

test('情绪未启用也会保存旧备份，缺字段或 null 不抹掉其他模块',async t=>{
  const dir = scratch(t)
  writeFileSync(join(dir,pulse.file),JSON.stringify(old))
  const ctx = {moduleDataDir:dir,entries:[pulse]}
  const feeling = {version:1,axes:{},notes:[]}
  const res = await importWorldBackup(ctx,{backup:{files:{feeling,pulse:null}}})
  assert.deepEqual(res.restored,['feeling.json'])
  const exported=exportWorldBackup(dir)
  assert.deepEqual(exported.files.feeling,feeling)
  assert.deepEqual(exported.files.pulse,old)
})

test('同目录的并发读写不穿插到异步恢复中，情绪引擎失败可回退',async t=>{
  const dir=scratch(t)
  const file=join(dir,pulse.file)
  writeFileSync(file,JSON.stringify(old))
  const ctx:BackupContext={moduleDataDir:dir,entries:[pulse],feeling:{
    async importState(data) {
      if ((data as {axes:Record<string,unknown>}).axes.joy) throw Error('重建失败')
    },
    importLinks(){}
  }}
  const task=importWorldBackup(ctx,payload({pulse:fresh,feeling:{axes:{joy:{v:0.2}}}}))
  assert.throws(()=>exportWorldBackup(dir),/正在恢复/)
  await assert.rejects(importWorldBackup(ctx,payload({pulse:fresh})),/正在恢复/)
  await assert.rejects(task,/重建失败/)
  assert.deepEqual(exportWorldBackup(dir).files.pulse,old)
  assert.equal(existsSync(join(dir,'feeling.json')),false)
})

test('面板能单独恢复已经修复的情绪联动文件',async t=>{
  const dir = scratch(t)
  const world = new HumanlikeWorld({
    dataDir:dir,timezone:'Asia/Shanghai',cfg:{
      ...HUMANLIKE_DEFAULTS,modules:{...HUMANLIKE_DEFAULTS.modules,feeling:true},
    },
  })
  try {
    const invoke = (action:string, data:Record<string,unknown>={})=>world.webUi().invoke!('studio',action,[data])
    await invoke('feelingAction',{action:'feel',changes:{joy:0.2}})
    const name = 'feeling-links.json.corrupt-12345'
    mkdirSync(join(dir,'humanlike'),{recursive:true})
    writeFileSync(join(dir,'humanlike',name),JSON.stringify({version:1,entries:[]}))
    await invoke('recoverCorrupt',{name})
    const after=await invoke('exportBackup') as {files:{feelingLinks:{entries:unknown[]}}}
    assert.deepEqual(after.files.feelingLinks.entries,[])
    assert.equal(existsSync(join(dir,'humanlike',name)),false)
  } finally { await world.stop() }
})
