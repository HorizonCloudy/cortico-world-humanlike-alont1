/**
 * humanizer 单测：AI 腔指纹、模型家族、按模型档案的自适应与持久化、World 提示词，
 * 以及 OutputHygiene 的输出回调。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { HUMANIZER_DEFAULTS } from '../src/modules/humanizer/config.ts'
import { ModelProfileBook, modelFamilyOf } from '../src/modules/humanizer/model-profile.ts'
import { analyzeText } from '../src/modules/humanizer/tells.ts'
import { HumanizerWorld } from '../src/modules/humanizer/world.ts'
import { OutputHygiene } from '../src/hygiene.ts'

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `hl-${name}-`))

const SLOP = '这不是简单的优化，而是彻底的赋能——显著提升体验。首先，我们要对齐颗粒度；其次，形成闭环。总而言之，未来可期，希望对你有帮助！'

test('指纹检测：套路文命中多条，干净短句命中很少', () => {
  const slop = analyzeText(SLOP)
  const keys = slop.tells.map((hit) => hit.key)
  assert.ok(keys.includes('dash'), keys.join(','))
  assert.ok(keys.includes('parallel'))
  assert.ok(keys.includes('list'))
  assert.ok(keys.includes('closer'))
  assert.ok(keys.includes('corporate'))
  const clean = analyzeText('行，那就这么办。晚点我把文件发你。')
  assert.ok(clean.tells.length <= 1, JSON.stringify(clean.tells))
  assert.ok(slop.chars > clean.chars)
})

test('模型家族识别：已知家族与通用回退', () => {
  assert.equal(modelFamilyOf('deepseek-v4-flash').id, 'deepseek')
  assert.equal(modelFamilyOf('qwen3-235b').id, 'qwen')
  assert.equal(modelFamilyOf('gpt-5.2').id, 'gpt')
  assert.equal(modelFamilyOf('claude-opus-4-6').id, 'claude')
  assert.equal(modelFamilyOf('new-provider/subq-savant-latest').id, 'generic')
})

test('模型档案：反复观察后权重上升、生成提示、可持久化与重置', () => {
  const dir = tempDir('hum-profile')
  const file = join(dir, 'model-profiles.json')
  let now = 1_000
  const book = new ModelProfileBook(file, { now: () => now })
  for (let i = 0; i < 6; i += 1) {
    now += 1_000
    book.observe('deepseek-v4-flash', analyzeText(SLOP), { maxTells: 3 })
  }
  const profile = book.profileFor('deepseek-v4-flash')
  assert.equal(profile.turns, 6)
  assert.ok((profile.weights.dash ?? 0) > 0.15)
  assert.ok(profile.hint.length > 0)
  assert.ok(book.hintFor('deepseek-v4-flash', 3).length > 0)
  assert.equal(book.hintFor('qwen3', 3), '')
  book.save()

  const reloaded = new ModelProfileBook(file, { now: () => now })
  assert.equal(reloaded.profileFor('deepseek-v4-flash').turns, 6)
  assert.equal(reloaded.reset('deepseek-v4-flash'), 1)
  assert.equal(reloaded.profileFor('deepseek-v4-flash').turns, 0)
})

test('HumanizerWorld：观察输出、提示词变量、草稿检查与工具', async () => {
  const dir = tempDir('hum-world')
  const world = new HumanizerWorld({
    dataDir: dir,
    cfg: { ...HUMANIZER_DEFAULTS, minTurns: 1 },
    modelName: () => 'qwen3-235b',
    activeChannel: () => 'qq-official.group:42',
  })
  await world.start({} as never)
  for (let i = 0; i < 5; i += 1) world.observeOutput(SLOP)
  const vars = world.envPromptVars()
  assert.match(vars['humanizer.model'] ?? '', /破折号|对称|大词|总结|清单/)
  const checked = world.checkText(SLOP)
  assert.ok(checked.tips.length > 0)
  assert.match(checked.summary, /字/)
  const snap = world.studioSnapshot()
  assert.equal(snap.family, 'qwen')
  assert.ok(snap.turns >= 5)
  const tool = world.tools()[0]!
  assert.match(await tool.handler({ action: 'status' }, {} as never) as string, /Qwen/)
  await world.stop()
})

test('OutputHygiene：每轮输出回调拿到完整正文', () => {
  const seen: Array<{ text: string; hits: string[] }> = []
  const hygiene = new OutputHygiene({
    isRpBoostOn: () => true,
    sceneMode: () => 'private',
    isGroupCold: () => false,
    hasCopiedSample: () => false,
    recordOutboundRound: () => undefined,
    onRoundText: (text, hits) => seen.push({ text, hits }),
  })
  const tap = hygiene.createOutputTap()
  tap.onEvent({ type: 'response.output_text.delta', delta: '确实是我的问题，我改。' } as never)
  tap.onRoundEnd?.()
  assert.equal(seen.length, 1)
  assert.match(seen[0]!.text, /确实是我的问题/)
})
