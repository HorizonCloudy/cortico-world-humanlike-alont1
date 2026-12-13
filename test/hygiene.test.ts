import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { HUMANLIKE_DEFAULTS, HUMANLIKE_MODULES_DEFAULTS, type HumanlikeConfigSection } from '../src/config.ts'
import { OutputHygiene, detectAiCliche } from '../src/hygiene.ts'
import { HumanlikeWorld } from '../src/world.ts'

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-hygiene-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function worldCfg(): HumanlikeConfigSection {
  return {
    ...HUMANLIKE_DEFAULTS,
    modules: { ...HUMANLIKE_MODULES_DEFAULTS },
  }
}

test('detectAiCliche 检测前摇、无实体免责、网文旁白、清单腔与英文副词', () => {
  assert.ok(detectAiCliche('简单说：这件事很麻烦', { rpOn: true, workMode: false }).includes('说话前摇'))
  assert.ok(detectAiCliche('我没手没伞，给不了你陪伴', { rpOn: true, workMode: false }).includes('无实体'))
  assert.ok(detectAiCliche('……我愣了三秒。', { rpOn: true, workMode: false }).includes('网文心理旁白腔'))
  assert.ok(detectAiCliche('1. 先喝水', { rpOn: true, workMode: false }).includes('序号清单'))
  assert.ok(detectAiCliche('这个 bug overnight 修完', { rpOn: true, workMode: false }).includes('英文普通副词'))
  assert.equal(detectAiCliche('这个 PR overnight 修完', { rpOn: true, workMode: true }), '')
})

test('OutputHygiene 捕获 response.output_item.done (console_send) 与工具回执念说明书腔', () => {
  let mode: 'group' | 'work' | 'private' = 'private'
  const hygiene = new OutputHygiene({
    isRpBoostOn: () => true,
    sceneMode: () => mode,
    isGroupCold: () => false,
    hasCopiedSample: () => false,
    recordOutboundRound: () => undefined,
  })
  const tap = hygiene.createOutputTap()

  // 刚调过非发送类读取工具后，出现回执说明书腔应触发纠偏
  tap.onEvent({
    type: 'response.output_item.done',
    item: { type: 'function_call', status: 'completed', name: 'qqbot_read_file', arguments: '{}' },
  } as never)
  tap.onEvent({
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      status: 'completed',
      name: 'console_send',
      arguments: JSON.stringify({ text: '根据查询结果，文件里写了三件事' }),
    },
  } as never)
  tap.onRoundEnd?.()
  assert.ok(hygiene.styleFatigueHint().includes('念说明书'))

  // 下一轮未调查询工具，普通口语不触发
  tap.onEvent({
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      status: 'completed',
      name: 'console_send',
      arguments: JSON.stringify({ text: '刚看完文件，里面主要讲了下周安排' }),
    },
  } as never)
  tap.onRoundEnd?.()
  assert.equal(hygiene.styleFatigueHint(), '')

  mode = 'work'
  assert.equal(detectAiCliche('1. 第一项', { rpOn: true, workMode: true }), '')
})

test('弱 RP 连续 2 轮反问结尾触发纠偏', async (t) => {
  const dir = scratch(t)
  const w = new HumanlikeWorld({
    cfg: { ...worldCfg(), rpBoost: true },
    dataDir: dir,
    timezone: 'Asia/Shanghai',
  })
  const tap = w.outputTap()!
  tap.onEvent({ type: 'text', text: '你今天吃饭了吗？' } as never)
  tap.onRoundEnd?.()
  tap.onEvent({ type: 'text', text: '晚上几点睡呀？' } as never)
  tap.onRoundEnd?.()
  assert.ok(w.styleFatigueHint().includes('反问句'))
  await w.stop()
})
