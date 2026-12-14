import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { HUMANLIKE_DEFAULTS, type HumanlikeConfigSection } from '../src/config.ts'
import { composePrompt, measurePrompt } from '../src/prompt.ts'
import { CustomStore } from '../src/custom-store.ts'
import { COMPACT_MODULE_SPECS, buildCompactModuleToolDecls, compactModuleTools } from '../src/compact-tools.ts'
import { HumanlikeWorld } from '../src/world.ts'
import { classifyAiCliche } from '../src/hygiene.ts'

const template = readFileSync(new URL('../src/ENV_PROMPT.md', import.meta.url), 'utf8')
function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-render-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function create(t: TestContext, patch: Partial<HumanlikeConfigSection> = {}) {
  const dataDir = scratch(t)
  const world = new HumanlikeWorld({ dataDir, timezone: 'Asia/Shanghai', cfg: { ...HUMANLIKE_DEFAULTS, ...patch } })
  t.after(async () => { await world.stop() })
  return world
}
test('语感参考允许闲聊跑题和认真多问，空状态不额外催记忆', async t => {
  const w = create(t)
  const vars = await w.envPromptVars()
  const boost = vars['humanlike.rpBoost']
  assert.match(boost, /比他还离谱/)
  assert.match(boost, /那几件事说清楚/)
  assert.doesNotMatch(boost, /8[~～]24|只捡|只答|只挑一|回话前记住/)
  assert.doesNotMatch(vars['humanlike.sections'], /已有 0 件|今天记了 0 件|没有特别指定的人|回话前记住/)
  const custom = create(t, { rpBoost: false, customPrompt: '有时喜欢故意说反话' })
  const tap = custom.outputTap()!
  tap.onEvent({ type: 'text', text: '简单说：测试' } as never)
  tap.onRoundEnd?.()
  const v = await custom.envPromptVars()
  assert.match(v['humanlike.rpBoost'], /喜欢故意说反话/)
  assert.doesNotMatch(Object.values(v).join(''), /聊天语感参考|说话前摇|回话前记住/)
})
test('共享前缀标明适用范围，已知群场景不读取私聊模块，正文不二次替换', async t => {
  const custom = new CustomStore(scratch(t))
  const literal = '$& 自定义 {{humanlike.sections}} {{humanlike.rpBoost}}'
  custom.setPrompt({ rpBoostMode: 'replace', customPrompt: literal })
  custom.upsertModule({ title: '甲', content: '群说明', scope: 'group' })
  custom.upsertModule({ title: '乙', content: '私聊说明', scope: 'private' })
  let reads = 0
  const options = {
    cfg: HUMANLIKE_DEFAULTS, custom,
    modules: [{ id: 'mind' as const, label: '心事', world: {
      envPromptVars: () => { reads++; return { 'mind.pending': '明天去散步' } },
    } }],
    context: () => ({ agency: '新兴趣' }),
  }
  const render = async (scene: 'group' | 'private' | 'shared') =>
    measurePrompt(template, await composePrompt({ ...options, scene }))
  const group = await render('group')
  assert.equal(reads, 0)
  assert.ok(group.text.includes(literal))
  assert.match(group.text, /群说明/)
  assert.doesNotMatch(group.text, /私聊说明|去散步|新兴趣/)
  const dm = await render('private')
  assert.equal(reads, 1)
  assert.ok(dm.text.indexOf('私聊说明') < dm.text.indexOf('明天去散步'))
  assert.doesNotMatch(dm.text, /群说明/)
  const common = await render('shared')
  assert.match(common.text, /仅私聊生效/)
  assert.match(common.text, /仅群聊生效/)
  assert.equal(common.segments.reduce((n, s) => n + s.bytes, 0), Buffer.byteLength(common.text))
})
test('每次预览与自检分别只读每个模块一次，分段和渲染字节对齐', async t => {
  const w = create(t)
  const counts = new Map<string, number>()
  for (const {id, world} of w['modules']) {
    const record = () => counts.set(id, 1 + (counts.get(id) ?? 0))
    if ('previewPromptVars' in world && typeof world.previewPromptVars === 'function') {
      const preview = world.previewPromptVars.bind(world)
      world.previewPromptVars = () => { record(); return preview() }
      world.envPromptVars = () => assert.fail('预览和自检不能推进作息')
    } else {
      const read = world.envPromptVars.bind(world)
      world.envPromptVars = () => { record(); return read() }
    }
  }
  const result = await w.webUi().invoke!('studio', 'previewPrompt', []) as {
    text: string; bytes: number; breakdown: Array<{ bytes: number }>
  }
  assert.equal(counts.size, w['modules'].length)
  assert.ok([...counts.values()].every(c => c === 1))
  assert.equal(Buffer.byteLength(result.text), result.bytes)
  assert.equal(result.breakdown.reduce((n, s) => n + s.bytes, 0), result.bytes)
  const doctor = w.tools().find(d => d.name === 'humanlike_doctor')!
  const { prefix } = JSON.parse(String(await doctor.handler({}, {} as never)))
  assert.ok([...counts.values()].every(c => c === 2))
  assert.equal(prefix.segments.reduce((n: number, s: {bytes: number}) => n + s.bytes, 0), prefix.bytes)
})
test('精简工具覆盖所有已登记模块，主动搭话诊断可用，独立入口保持可用', async t => {
  const w = create(t, { modules: { ...HUMANLIKE_DEFAULTS.modules, learn: true, feeling: true } })
  for (const { id, world } of w['modules']) {
    const spec = COMPACT_MODULE_SPECS[id]
    if (!spec) continue
    const tools = world.tools()
    assert.deepEqual(new Set(tools.map(x => x.name)), new Set(Object.values(spec.actions).map(x => x.tool)), id)
    assert.deepEqual(buildCompactModuleToolDecls(tools).map(x => x.name), [spec.name])
  }
  const life = w.tools().find(x => x.name === 'humanlike_life')!
  const { properties } = life.parameters as { properties: Record<string, { enum?: string[] }> }
  assert.ok(properties.action.enum?.includes('utility'))
  assert.ok(properties.busy && properties.unanswered && properties.salience)
  const text = await life.handler({ action: 'utility', unanswered: 2 }, {} as never)
  assert.match(String(text), /先别开口/)
  const raw = w['modules'].find(m => m.id === 'life')!.world.tools()
  assert.equal(compactModuleTools('life', [...raw, { ...raw[0], name: 'new_tool' }])[1].name, 'new_tool')
})
test('普通标点、换行和正常表达不算 AI 腔，连续六轮文字不触发表情包提示', t => {
  const w = create(t)
  const tap = w.outputTap()!
  for (const text of ['我记住了。', '你等等\n我找找', '好嘛（躺平）', '我去对账', '不是这里而是那边', '晚安啦']) {
    assert.equal(classifyAiCliche(text, { rpOn: true, workMode: false }), null)
    tap.onEvent({ type: 'text', text } as never)
    tap.onRoundEnd?.()
    assert.equal(w.styleFatigueHint(), '')
  }
})

test('精简与展开模式下，全部模块的工具参数和默认说明与发布声明一致', t => {
  const { tools } = JSON.parse(readFileSync(new URL('../describe.json', import.meta.url), 'utf8'))
  const modules = { ...HUMANLIKE_DEFAULTS.modules, learn: true, clock: true, real: true, voice: true, feeling: true }
  for (const compactTools of [true, false]) {
    const w = create(t, { compactTools, modules })
    for (const tool of w.tools()) {
      const decl = tools.find((row: { name: string }) => row.name === tool.name)
      assert.ok(decl, tool.name)
      assert.deepEqual(tool.parameters, decl.parameters, tool.name)
      assert.equal(tool.description, decl.description, tool.name)
    }
  }
})

test('普通聊天压低表演感，角色扮演还能即兴，替换时不夹带内置语感', async t => {
  const light = await create(t, { preset: 'light_chat' }).envPromptVars()
  const role = await create(t, { preset: 'roleplay' }).envPromptVars()
  const full = await create(t).envPromptVars()
  for (const vars of [light, full]) assert.match(vars['humanlike.rpBoost'], /打趣可以夸张.*人名.*时间.*数字/)
  assert.match(role['humanlike.rpBoost'], /眼前的动作.*旁白里的心声留给对方.*说停/)
  assert.doesNotMatch(role['humanlike.rpBoost'], /追问真事|说不知道/)
  assert.doesNotMatch(full['humanlike.sections'], /话可以多一点|聊得开心可以多说几句/)
  assert.doesNotMatch(template, /深度求索|deepseek|1017|1214|朋友讲了半天糗事/i)
  const custom = new CustomStore(scratch(t))
  custom.setPrompt({ rpBoostMode: 'replace', customPrompt: '照自己的说法讲。' })
  const snap = await composePrompt({ cfg: HUMANLIKE_DEFAULTS, modules: [], scene: 'shared', custom, context: () => ({}) })
  assert.doesNotMatch(measurePrompt(template, snap).text, /追问真事|人名、时间、数字/)
})
