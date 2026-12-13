import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { WorldHost } from 'cortico/core/types.ts'
import { VOICE_DEFAULTS, VOICE_CONFIG_GROUP } from '../src/modules/voice/config.ts'
import { freshLearnState, ingestMessages, stripVoiceCandidates } from '../src/modules/voice/learn.ts'
import { VoiceWorld } from '../src/modules/voice/world.ts'
import { exportWorldBackup, importWorldBackup } from '../src/backup.ts'
import { dispatchStudioRpc, type StudioContext } from '../src/studio.ts'

const now = Date.parse('2026-12-12T11:00:00+08:00')
const timezone = 'Asia/Shanghai'
const day = '2026-12-12'

function setup(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'voice-private-'))
  const file = join(dataDir, 'voice.json')
  const store = new JsonlEventStore({ dataDir, timezone, run:'r-20261212-110000-0001' })
  const host = { store } as unknown as WorldHost
  const open = (bufferCap: number, enabled = true) => new VoiceWorld({
    dataDir, timezone, now: () => now,
    cfg: { ...VOICE_DEFAULTS, learn: { ...VOICE_DEFAULTS.learn, enabled, bufferCap, minMessages: 5 } },
  })
  function add(n: number) {
    store.append({
      source: 'qqbot', type: 'qq.message', origin: 'external', senderKey: 'private:12345',
      text: '渠道包装', ts: new Date(now).toISOString(),
      meta: { user: 12345, conv: { kind: 'private', id: '12345' }, messageText: '趁晴天去晒被子' + n },
    })
  }
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  return { host, file, open, add, read: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('候选上限允许 0，保持默认关闭与 100 条上限，并明确披露存储范围', () => {
  const props = VOICE_CONFIG_GROUP.schema.properties as Record<string, { minimum: number; description: string }>
  const field = props['worlds.voice.learn.bufferCap']
  assert.equal(field.minimum, 0)
  assert.equal(VOICE_DEFAULTS.learn.enabled, false)
  assert.equal(VOICE_DEFAULTS.learn.bufferCap, 100)
  for (const term of ['voice.json', '备份', '工具', '面板']) assert.ok(field.description.includes(term))
})

test('零候选仍累计统计，跨重启保持，工具和面板没有待审原文', async t => {
  const { host, open, read, add } = setup(t)
  const voice = open(0)
  await voice.start(host)
  for (let n = 0; n < 5; n++) add(n)
  await voice.flushLearnSync()
  const raw = read()
  assert.equal(raw.learn.scenes.default.days[day].count, 5)
  assert.equal(raw.learn.nextId, 1)
  assert.deepEqual(raw.learn.scenes.default.candidates, [])
  assert.doesNotMatch(JSON.stringify(raw), /晒被子|渠道包装/)
  assert.match(voice.envPromptVars()['voice.summary'], /加权 5 条/)
  assert.deepEqual(voice.studioSnapshot().candidates, [])
  assert.equal(voice.studioSnapshot().scenes[0].candidateCount, 0)
  const result = await voice.tools()[0].handler({action:'candidates',scene:'default'}, {} as never)
  assert.match(String(result), /仅统计/)
  await voice.stop()
  const reopened = open(0)
  await reopened.start(host)
  add(6)
  await reopened.flushLearnSync()
  assert.equal(read().learn.scenes.default.days[day].count, 6)
  assert.doesNotMatch(JSON.stringify(read()), /晒被子/)
  await reopened.stop()
})

test('正数小上限精确生效，切为 0 后挂载和备份重载清除旧原话，人工与审核内容保留', async t => {
  const { host, file, open, read, add } = setup(t)
  const normal = open(1)
  await normal.start(host)
  add(1)
  add(2)
  await normal.flushLearnSync()
  assert.deepEqual(normal.studioSnapshot().candidates.map(c => c.text), ['趁晴天去晒被子2'])
  await normal.stop()
  const legacy = read()
  legacy.scenes.default = { samples: ['人工输入'], updatedAt: now }
  legacy.learn.scenes.default.examples.push({text:'已审核',origins:[]})
  legacy.learn.scenes.group = structuredClone(legacy.learn.scenes.default)
  const restore = () => writeFileSync(file, JSON.stringify(legacy))
  restore()
  const voice = open(0, false)
  assert.deepEqual(voice.studioSnapshot().candidates, [])
  assert.match(JSON.stringify(read()), /晒被子/)
  await voice.start(host)
  const check = () => {
    const raw = read()
    assert.doesNotMatch(JSON.stringify(raw), /晒被子/)
    assert.equal(raw.learn.scenes.default.days[day].count, 2)
    assert.equal(raw.learn.scenes.default.examples[0].text,'已审核')
    assert.equal(raw.scenes.default.samples[0], '人工输入')
    assert.equal(raw.learn.nextId, 3)
    assert.deepEqual(voice.studioSnapshot().candidates, [])
    assert.match(voice.acceptCandidates(['c2'], true), /仅统计/)
  }
  check()
  restore()
  voice.reload()
  check()
  await voice.stop()
})

test('从待审切到仅统计，已有内存候选也全部丢弃，重复清理无副作用', () => {
  const state = freshLearnState()
  const msg = { cursor:1, ts:now, scene:'group', text:'绿萝又长了新叶', speakerHash:'test', source:'qqbot', inbound:true }
  const cfg = { timezone, now, sources:[], speakerCap:50, bufferCap:100 }
  ingestMessages(state,[msg],cfg)
  assert.equal(state.scenes.group.candidates.length,1)
  ingestMessages(state,[],{...cfg,bufferCap:0})
  assert.equal(state.scenes.group.candidates.length,0)
  assert.equal(stripVoiceCandidates({learn:state}),false)
  assert.equal(state.scenes.group.days[day].count,1)
})

function savedVoice() {
  const learn = freshLearnState()
  ingestMessages(learn, [{
    cursor: 1, ts: now, scene: 'group', text: '绿萝又长了新叶', speakerHash: 'demo', source: 'qqbot', inbound: true,
  }], { timezone, now, sources: [], speakerCap: 50, bufferCap: 100 })
  learn.scenes.group.examples.push({ text: '审核保留', origins: [] })
  return { version: 2, scenes: { group: { samples: ['人工样本'], updatedAt: now } }, learn }
}

test('仅统计时停用模块的旧候选也不会随养成台导出、导入或隔离恢复，调用方原备份不变', async t => {
  const { file, read } = setup(t)
  const moduleDataDir = dirname(file)
  const old = savedVoice()
  const original = JSON.stringify(old)
  writeFileSync(file, original)
  const ctx = { cfg: { voice: { learn: { bufferCap: 0 } } }, moduleDataDir, modules: [] } as unknown as StudioContext
  const invoke = (method: string, arg?: object) => dispatchStudioRpc(ctx, method, [arg])
  const check = (value: ReturnType<typeof savedVoice>) => {
    assert.deepEqual(value.learn.scenes.group.candidates, [])
    assert.equal(value.learn.scenes.group.days[day].count, 1)
    assert.equal(value.learn.scenes.group.examples[0].text, '审核保留')
    assert.equal(value.scenes.group.samples[0], '人工样本')
  }
  assert.match(JSON.stringify(exportWorldBackup(moduleDataDir)), /绿萝/)
  check((await invoke('exportBackup') as { files: { voice: ReturnType<typeof savedVoice> } }).files.voice)
  assert.equal(readFileSync(file, 'utf8'), original)
  await invoke('importBackup', { backup: { files: { voice: old } } })
  check(read())
  assert.equal(JSON.stringify(old), original)
  const name = 'voice.json.corrupt-123'
  writeFileSync(join(moduleDataDir, name), original)
  await invoke('recoverCorrupt', { name })
  check(read())
})

test('坏文件预览、坏备份和后续模块失败回滚均保留口风原文件字节，候选仍不可见', async t => {
  const { file, open } = setup(t)
  const moduleDataDir = dirname(file)
  for (const original of ['{oops', JSON.stringify(savedVoice(), null, 3)]) {
    writeFileSync(file, original)
    const voice = open(0)
    const ctx = { moduleDataDir, omitVoiceCandidates: true, entries: [
      { key: 'voice', file: 'voice.json', target: voice },
      { key: 'mind', file: 'mind.json', target: { reload: (opts?: { readOnly?: boolean }) => {
        if (!opts?.readOnly) throw Error('模拟写入失败')
      } } },
    ] }
    assert.equal(readFileSync(file, 'utf8'), original)
    const backup = (voice: unknown) => ({ backup: { files: { voice, mind: { items: [] } } } })
    await assert.rejects(importWorldBackup(ctx, backup({ scenes: {}, learn: { scenes: { group: { candidates: '坏数据' } } } })), /voice/)
    assert.equal(readFileSync(file, 'utf8'), original)
    await assert.rejects(importWorldBackup(ctx, backup(savedVoice())), /模拟写入失败/)
    assert.equal(readFileSync(file, 'utf8'), original)
    assert.deepEqual(voice.studioSnapshot().candidates, [])
    const studio = { moduleDataDir, cfg: { voice: { learn: { bufferCap: 0 } } }, modules: [{ id: 'voice', world: voice }] } as unknown as StudioContext
    assert.match(JSON.stringify(await dispatchStudioRpc(studio, 'voiceAction', [{ action: 'acceptCandidate', id: 'c1' }])), /仅统计/)
  }
})
