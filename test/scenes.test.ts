import { JsonlEventStore } from 'cortico/core/event-store.ts'
import type { WorldHost, EventRangeQuery } from 'cortico/core/types.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, readdirSync, rmSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { coerceGroupValues } from 'cortico/core/config-schema.ts'
import { JSDOM } from 'jsdom'
import type { CustomStoreData } from '../src/custom-store.ts'
import { RhythmScheduler } from '../src/rhythm.ts'
import { HumanlikeWorld } from '../src/world.ts'
import {
  HUMANLIKE_CONFIG_GROUPS,
  HUMANLIKE_DEFAULTS,
  resolveEnabledModules,
  resolveRpBoost,
} from '../src/config.ts'
import {
  effects,
  active,
  PRESETS,
  SCENES,
  MODULE_NAMES,
  selectedModules,
  type HumanlikePreset,
  type Footprint,
} from '../src/scenes.ts'
import client from './packaged-client.ts'
import { changes } from '../src/console/scenes.ts'

function create(t: TestContext, preset: HumanlikePreset = 'custom', risky = false) {
  const cfg = structuredClone(HUMANLIKE_DEFAULTS)
  cfg.enabled = true
  cfg.preset = preset
  if (risky) {
    cfg.modules = active(MODULE_NAMES)
    cfg.voice.learn.enabled = true
    cfg.life.reachOut = true
    cfg.feeling.nudgeAfterHours = 1
  }
  const before = structuredClone(cfg)
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-scene-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const w = new HumanlikeWorld({ cfg, dataDir: dir, timezone: 'Asia/Shanghai' })
  const invoke = w.webUi().invoke!
  const read = () => invoke('studio', 'footprint', []) as Promise<Footprint>
  return { cfg, before, dir, w, invoke, read }
}
test('新旧场景均走宿主配置组，保存预设不抹掉独立开关', () => {
  const group = HUMANLIKE_CONFIG_GROUPS.find((g) => g.id === 'world:humanlike')!
  for (const preset of PRESETS) {
    const patch = { 'worlds.humanlike.preset': preset }
    assert.deepEqual(coerceGroupValues(group, patch), { values: patch })
    assert.deepEqual(resolveEnabledModules({ preset }), selectedModules(preset))
  }
  assert.ok('error' in coerceGroupValues(group, { 'worlds.humanlike.preset': 'wat' }))
  assert.deepEqual(
    resolveEnabledModules({ preset: 'companion' }),
    resolveEnabledModules({ preset: 'strong_model' }),
  )
  assert.equal(resolveRpBoost({ preset: 'strong_model' }), false)
  assert.equal(resolveEnabledModules({ preset: 'group' }).learn, true)
  assert.equal(resolveEnabledModules(HUMANLIKE_DEFAULTS).learn, false)
  const from = { preset: 'custom' as const, custom: active(['voice', 'pulse']) }
  assert.deepEqual(changes(from, { preset: 'light_chat', custom: active([]) }), {
    'worlds.humanlike.preset': 'light_chat',
  })
  assert.deepEqual(changes(from, { ...from, custom: active(['pulse']) }), {
    'worlds.humanlike.modules.voice': false,
  })
})
test('显式选预设不会继承自动学话、外网查词、本机观察，安静场景也不会继承旧的唤醒设置', async (t) => {
  for (const preset of SCENES.filter((p) => p !== 'custom')) {
    const { w, cfg, before, read, invoke } = create(t, preset, true)
    const bill = await read()
    assert.equal(bill.preset, preset)
    assert.deepEqual(bill.custom, before.modules)
    assert.deepEqual(cfg, before)
    const risk = effects(preset, bill.prefs, bill.live)
    assert.equal(risk.collect, false)
    assert.equal(risk.web, false)
    assert.equal(risk.local, false)
    assert.deepEqual(risk.wake, preset === 'autonomous' ? ['mind', 'life', 'feeling'] : [])
    assert.ok(!w.tools().some((t) => /learn|real/.test(t.name)))
    const { cfg: effective } = w as unknown as { cfg: typeof cfg }
    assert.equal(effective.voice.learn.enabled, false)
    assert.equal(effective.life.reachOut, preset === 'autonomous')
    assert.equal(effective.feeling.nudgeAfterHours, preset === 'autonomous' ? 1 : 0)
    if (preset === 'roleplay') {
      await assert.rejects(
        invoke('studio', 'voiceAction', [{ action: 'toggleLearn', enabled: true }]),
        /自定义/,
      )
      assert.match((await w.envPromptVars())['humanlike.rpBoost'], /旁白/)
    }
  }
})
test('轻量闲聊没有工具，仍能打开养成台、检查套话和切换自定义规则', async (t) => {
  const { w, read, invoke } = create(t, 'light_chat')
  assert.deepEqual(w.tools(), [])
  assert.deepEqual((await read()).total.tools, { count: 0, bytes: 0, approxTokens: 0 })
  const snapshot = (await invoke('studio', 'overview', [])) as any
  assert.deepEqual(snapshot.enabledModules, [])
  assert.equal(snapshot.sceneConsole, true)
  assert.match((await w.envPromptVars())['humanlike.rpBoost'], /挑一句/)
  const tap = w.outputTap()!
  tap.onEvent?.({ type: 'text', text: '我会稳稳地接住你的情绪。' } as never)
  tap.onRoundEnd?.()
  assert.equal(((await invoke('studio', 'overview', [])) as any).aiClicheHits, 1)
  await invoke('studio', 'saveCustomPrompt', [
    { rpBoostMode: 'replace', customPrompt: '仅供本地演练的橙花茶' },
  ])
  assert.match((await w.envPromptVars())['humanlike.rpBoost'], /橙花茶/)
  assert.doesNotMatch(JSON.stringify(await read()), /橙花茶|接住你的情绪|promptMode/)
})
test('开销分项来自同一份预览与实际工具，空档预览不建档', async (t) => {
  for (const p of PRESETS) {
    const { w, read, dir } = create(t, p, true)
    const info = await read()
    assert.equal(
      info.total.prefix.bytes,
      Object.values(info.rows).reduce((n, r) => n + r.prefix.bytes, 0),
    )
    const tools = w.tools()
    const bytes = tools.reduce(
      (n, { name, description, parameters }) =>
        n + Buffer.byteLength(JSON.stringify({ name, description, parameters })),
      0,
    )
    assert.equal(info.total.tools.bytes, bytes)
    assert.equal(info.total.tools.count, tools.length)
    assert.equal(
      info.total.tools.bytes,
      Object.values(info.rows).reduce((n, r) => n + r.tools.bytes, 0),
    )
    for (const k of MODULE_NAMES)
      if (!info.live[k]) assert.equal(info.rows[k].tools.bytes + info.rows[k].prefix.bytes, 0)
    assert.deepEqual(readdirSync(dir), [])
  }
})
test('看面板不会消耗跨天重置与长时间离线后的第一次恢复', (t) => {
  const { dir } = create(t, 'light_chat')
  let now = Date.parse('2026-01-01T23:30:00+08:00')
  const rhythm = new RhythmScheduler({
    dataDir: dir,
    timezone: 'Asia/Shanghai',
    now: () => now,
    resumeGapMs: 3600000,
    config: { quietFrom: 2, quietTo: 7, dailyPushes: 1, pushGapSec: 30 },
  })
  const push = rhythm.reserve({ expectReply: false })
  assert.ok(push.allowed)
  push.commit()
  rhythm.flush()
  assert.equal(rhythm.status().pushesToday, 1)
  const before = readFileSync(join(dir, 'rhythm.json'), 'utf8')
  now += 65 * 60_000
  const preview = rhythm.status()
  assert.equal(preview.pushesToday, 0)
  assert.equal(preview.lastPushAt, 0)
  assert.equal(preview.reason, 'resume-cooldown')
  rhythm.flush()
  assert.equal(readFileSync(join(dir, 'rhythm.json'), 'utf8'), before)
  assert.equal(rhythm.observe(), true)
  assert.equal(rhythm.observe(), false)
  rhythm.flush()
})
test('跨过延迟写入窗口，预览不建档、不改旧档，正式挂载仍能持久化', async (t) => {
  const preview = async (invoke: ReturnType<typeof create>['invoke']) => {
    for (const view of ['overview', 'previewPrompt', 'footprint']) await invoke('studio', view, [])
  }
  const blank = PRESETS.map((preset) => create(t, preset, true))
  for (const { invoke } of blank) await preview(invoke)

  const { w, cfg, dir } = create(t, 'daily')
  const log = { child: () => log, info() {}, debug() {}, warn() {} }
  try {
    await w.start({ log, pushEvent: assert.fail } as never)
    await w.envPromptVars()
  } finally {
    await w.stop()
  }
  const files = () =>
    readdirSync(join(dir, 'humanlike'))
      .sort()
      .map((name) => {
        const path = join(dir, 'humanlike', name)
        return { name, inode: statSync(path).ino, content: readFileSync(path, 'utf8') }
      })
  const before = files()
  for (const name of ['life.json', 'rhythm.json', 'feeling.json']) {
    assert.ok(
      before.some((f) => f.name === name),
      name,
    )
  }
  const reopened = new HumanlikeWorld({ cfg, dataDir: dir, timezone: 'Asia/Shanghai' })
  await preview(reopened.webUi().invoke!)
  await wait(850)
  for (const { dir } of blank) assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(files(), before)
})

async function mountStudio(
  t: TestContext,
  invoke: ReturnType<typeof create>['invoke'],
  setConfig?: (group: string, values: unknown) => Promise<string>,
) {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>')
  const win = dom.window
  const root = win.document.querySelector('main')!
  win.scrollTo = () => {}
  const ac = new win.AbortController()
  const prior = new Map<string, unknown>()
  for (const key of ['document', 'window', 'HTMLElement', 'Node']) {
    const globals = globalThis as any
    prior.set(key, globals[key])
    globals[key] = (win as any)[key]
  }
  t.after(() => {
    ac.abort()
    win.close()
    for (const [k, v] of prior)
      if (v === undefined) delete (globalThis as any)[k]
      else (globalThis as any)[k] = v
  })
  const el = win.document.createElement('div')
  const body = win.document.createElement('div')
  el.append(body)
  client.panels.studio.mount({
    root,
    signal: ac.signal,
    invoke: (method: string, args: unknown[] = []) => invoke('studio', method, args),
    ui: { sheet: () => ({ el, body }) },
    setConfig,
  } as never)
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const button = (label: string) => {
    const item = [...root.querySelectorAll('button')].find((b) => b.textContent === label)
    assert.ok(item, label)
    return item
  }
  await tick()
  return { root, win, ac, tick, button }
}

test('面板写入最小差异，异常可重试，重复点击或退出不追加保存', async (t) => {
  const { invoke } = create(t)
  const writes: unknown[] = []
  let fail = true
  const { root, win, ac, tick } = await mountStudio(t, invoke, async (group, values) => {
    writes.push([group, values])
    if (fail) throw Error('disk')
    return 'ok'
  })
  const btn = (id: string) => root.querySelector<HTMLButtonElement>('[data-test="' + id + '"]')!
  btn('p-roleplay').click()
  assert.deepEqual(writes, [])
  btn('save').click()
  btn('save').click()
  await tick()
  assert.equal(writes.length, 1)
  assert.match(root.querySelector('.hls-flag')!.textContent, /失败/)
  fail = false
  btn('save').click()
  await tick()
  assert.deepEqual(writes.at(-1), ['world:humanlike', { 'worlds.humanlike.preset': 'roleplay' }])
  assert.match(root.querySelector('.hls-notice')!.textContent, /当前仍是自定义/)
  const undo = [...root.querySelectorAll('button')].find((e) => e.textContent === '撤销本次保存')
  assert.ok(undo)
  undo.click()
  await tick()
  assert.deepEqual(writes.at(-1), ['world:humanlike', { 'worlds.humanlike.preset': 'custom' }])
  btn('toggle-learn').click()
  btn('save').click()
  await tick()
  assert.deepEqual(writes.at(-1), ['world:humanlike', { 'worlds.humanlike.modules.learn': true }])
  assert.doesNotMatch(JSON.stringify(writes), /enabled|api|token|secret|cfg/)
  ac.abort()
  assert.equal(root.childElementCount, 0)
  assert.equal(win.document.querySelectorAll('.hl-combo-list').length, 0)
})

test('四个模板按按钮名填入标题和对应范围，点击模板不会写入', async (t) => {
  const { invoke, dir } = create(t, 'light_chat')
  const { root, button } = await mountStudio(t, invoke)
  button('自定义提示词 & 模块').click()
  const title = root.querySelector<HTMLInputElement>('.hl-grid input')!
  const scope = root.querySelector<HTMLSelectElement>('.hl-grid select')!
  const content = root.querySelector<HTMLTextAreaElement>('textarea[placeholder*="模块"]')!
  // 期望值独立于产品的模板表。增加或删除按钮时，需要一起审查其含义与适用范围。
  const templates = [
    ['水群短脆防刷屏', 'group', '仅群聊提醒', /群里.*挑.*换了话题/],
    ['温柔陪伴口吻', 'private', '仅私聊提醒', /累了.*安静.*不查岗/],
    ['傲娇护短崽', 'all', '全部场景', /嘴硬心软.*小别扭/],
    ['少点鱼八股', 'all', '全部场景', /复述.*排比.*总结/],
  ] as const
  const row = [...root.querySelectorAll('.hl-row')].find((el) => el.textContent.includes('一键填入模板'))!
  const labels = [...row.querySelectorAll('button')].map((b) => b.textContent)
  assert.deepEqual(labels.sort(), templates.map(([name]) => name).sort())
  for (const [name, scene, visibleScope, pattern] of templates) {
    button(name).click()
    assert.equal(title.value, name)
    assert.equal(scope.value, scene, name)
    assert.equal(scope.selectedOptions[0].text, visibleScope, name)
    assert.match(content.value, pattern, name)
    assert.ok(root.querySelector('.hl-toast')!.textContent.includes(name))
  }
  assert.doesNotMatch(content.value, /水坑|袜子/)
  assert.deepEqual(readdirSync(dir), [])
})

test('套用模板保存后重开，标题、原文和生效范围与表单一致', async (t) => {
  const { invoke, cfg, dir } = create(t, 'light_chat')
  const { root, button, tick, ac } = await mountStudio(t, invoke)
  button('自定义提示词 & 模块').click()
  const expected = []
  for (const title of ['少点鱼八股', '水群短脆防刷屏', '温柔陪伴口吻', '傲娇护短崽']) {
    button(title).click()
    const scope = root.querySelector<HTMLSelectElement>('.hl-grid select')!.value
    const content = root.querySelector<HTMLTextAreaElement>('textarea[placeholder*="模块"]')!.value
    expected.push({ title, scope, content })
    button('+ 新增自定义模块').click()
    await tick()
  }
  ac.abort()
  const reopened = new HumanlikeWorld({ cfg, dataDir: dir, timezone: 'Asia/Shanghai' })
  const read = reopened.webUi().invoke!
  const { custom } = (await read('studio', 'overview', [])) as { custom: CustomStoreData }
  assert.deepEqual(custom.modules.map(({ title, scope, content }) => ({ title, scope, content })), expected)
  assert.ok(custom.modules.every((m) => m.enabled))
  const { text } = (await read('studio', 'previewPrompt', [])) as { text: string }
  // 轻量闲聊保留共享前缀，靠标题标明范围。单场景预览才按范围裁剪。
  const shared = (await reopened.envPromptVars())['humanlike.sections']
  for (const { title, content, scope } of expected) {
    const tag = scope === 'group' ? '（仅群聊生效）' : scope === 'private' ? '（仅私聊生效）' : ''
    const section = '## ' + title + tag + '\n' + content
    assert.ok(text.includes(section) && shared.includes(section), title)
  }
  await reopened.stop()
  const preview = new HumanlikeWorld({
    cfg: { ...cfg, preset: 'custom', modules: active([]) }, dataDir: dir, timezone: 'Asia/Shanghai',
  })
  for (const [scope, senderKey] of [['private', 'qq:c2c:9000000001'], ['group', 'qq:group:9000000002']]) {
    await preview.onEvent({ origin: 'external', source: 'qqbot', type: 'qq.message', senderKey, text: '早安' } as never)
    const prompt = (await preview.envPromptVars())['humanlike.sections']
    for (const mod of expected) {
      assert.equal(prompt.includes(mod.content), mod.scope === 'all' || mod.scope === scope, scope + ' ' + mod.title)
    }
  }
  await preview.stop()
})

test('旧模块套模板可取消，保存修改沿用原编号和停用状态', async (t) => {
  const { invoke } = create(t, 'light_chat')
  const read = async () => (await invoke('studio', 'overview', []) as { custom: CustomStoreData }).custom
  await invoke('studio', 'upsertCustomModule', [{
    title: '随口聊两句', content: '自己改过的内容', scope: 'private', enabled: false,
  }])
  const before = await read()
  const { root, button, tick } = await mountStudio(t, invoke)
  button('自定义提示词 & 模块').click()
  button('编辑').click()
  button('少点鱼八股').click()
  button('取消编辑').click()
  assert.deepEqual(await read(), before)
  button('编辑').click()
  button('少点鱼八股').click()
  root.querySelector<HTMLInputElement>('.hl-grid input')!.value = '我的口吻'
  button('保存修改').click()
  await tick()
  const { modules } = await read()
  assert.equal(modules.length, 1)
  assert.equal(modules[0].id, before.modules[0].id)
  assert.equal(modules[0].enabled, false)
  assert.equal(modules[0].title, '我的口吻')
  assert.equal(modules[0].scope, 'all')
  assert.match(modules[0].content, /复述|套话|排比/)
})

test('从实时预览返回后新增模板，立即预览能读到保存的标题和正文', async (t) => {
  const { invoke } = create(t, 'light_chat')
  const { root, button, tick } = await mountStudio(t, invoke)
  const preview = async () => {
    button('实时前缀预览').click()
    await tick()
    return root.querySelector('.hl-pre')!.textContent
  }
  assert.doesNotMatch(await preview(), /## 少点鱼八股/)
  button('自定义提示词 & 模块').click()
  button('少点鱼八股').click()
  const content = root.querySelector<HTMLTextAreaElement>('textarea[placeholder*="模块"]')!.value
  const add = button('+ 新增自定义模块')
  add.click()
  add.click()
  await tick()
  const saved = (await invoke('studio', 'overview', []) as { custom: CustomStoreData }).custom.modules
  assert.equal(saved.length, 1)
  assert.ok((await preview()).includes('## ' + saved[0].title + '\n' + content))
  assert.equal(saved[0].title, '少点鱼八股')
})

test('模块已满时新增失败会保留草稿，仍能套模板更新原条目', async (t) => {
  const { invoke } = create(t, 'light_chat')
  for (let i = 0; i < 12; i++) {
    await invoke('studio', 'upsertCustomModule', [{ title: '原模块' + i, content: '原文' + i }])
  }
  const read = async () => (await invoke('studio', 'overview', []) as { custom: CustomStoreData }).custom.modules
  const before = await read()
  const { root, button, tick } = await mountStudio(t, invoke)
  button('自定义提示词 & 模块').click()
  button('少点鱼八股').click()
  button('+ 新增自定义模块').click()
  await tick()
  assert.match(root.querySelector('.hl-toast.err')!.textContent, /最多支持 12 个/)
  assert.equal(button('+ 新增自定义模块').disabled, false)
  assert.equal(root.querySelector<HTMLInputElement>('.hl-grid input')!.value, '少点鱼八股')
  assert.deepEqual(await read(), before)
  button('编辑').click()
  button('少点鱼八股').click()
  button('保存修改').click()
  await tick()
  const after = await read()
  assert.equal(after[0].id, before[0].id)
  assert.equal(after[0].title, '少点鱼八股')
  assert.deepEqual(after.slice(1), before.slice(1))
})

test('打开场景、预览和量开销都不联网，旧群聊预设仅在查词工具被调用后发送查询词', async (t) => {
  const urls: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url))
    return new Response('{}', { status: 200 })
  })
  for (const preset of PRESETS) {
    const { w, read, invoke } = create(t, preset)
    const info = await read()
    await invoke('studio', 'overview', [])
    await invoke('studio', 'previewPrompt', [])
    const search = w.tools().find((tool) => tool.name === 'humanlike_learn')
    assert.equal(Boolean(search), preset === 'group')
    assert.equal(effects(preset, info.prefs, info.live).web, preset === 'group')
  }
  const { w } = create(t, 'group')
  const tool = w.tools().find((tool) => tool.name === 'humanlike_learn')!
  await tool.handler({ action: 'search', query: '' }, {} as never)
  assert.equal(urls.length, 0)
  await tool.handler({ action: 'search', query: '云朵汽水' }, {} as never)
  assert.deepEqual(urls.map((url) => url.hostname).sort(), [
    'api.bilibili.com',
    'tieba.baidu.com',
    'zh.moegirl.org.cn',
  ])
  for (const url of urls) assert.ok(decodeURIComponent(url.href).includes('云朵汽水'))
})

test('发布面板按行同步群聊，双击不重复，保留输入和其他人的档案，读失败还能重试', async t => {
  const { dir, cfg } = create(t)
  cfg.modules = active(['affinity'])
  const w = new HumanlikeWorld({ cfg, dataDir: dir, timezone: 'Asia/Shanghai' })
  const invoke = w.webUi().invoke!
  const store = new JsonlEventStore({ dataDir: dir, run: 'r-20261213-070000-0001', timezone: 'Asia/Shanghai' })
  let busy = false
  let reads = 0
  const host = { store: {
    latestCursor: () => store.latestCursor(),
    range: (q: EventRangeQuery) => { if (busy) throw Error('稍后重试'); reads++; return store.range(q) },
  } } as unknown as WorldHost
  await w.start(host)
  const add = (user: number) => store.append({
    origin:'external',source:'qqbot',type:'qq.message',senderKey:'group:55555',
    ts:new Date().toISOString(),text:'同名群友',meta:{conv:'group:55555',user,channel:'qq'},
  })
  add(12345); add(12345); add(23456); add(34567)
  for (const account of ['12345', '23456']) {
    await invoke('studio', 'updatePersonProfile', [{ account, callAs: '同名' }])
  }
  const { root, button, tick } = await mountStudio(t, invoke)
  try {
    button('关系 / 日子 / 群氛围').click()
    const sync = (account: string) => {
      const btn = root.querySelector<HTMLButtonElement>(`button[aria-label="同步 ${account} 的聊天句数和好感"]`)
      assert.equal(btn?.textContent, '同步聊天')
      return btn!
    }
    const form = root.querySelector<HTMLInputElement>('input[placeholder^="平时怎么称呼"]')!
    form.value = '未保存的昵称'
    const records = async () => ((await invoke('studio','overview',[])) as any).affinity.people
      .map((v: any) => [v.id, v.msgs, v.score, v.callAs]).sort()
    reads = 0
    const first = sync('12345')
    first.click()
    assert.equal(first.disabled, true)
    first.click()
    await tick()
    assert.equal(reads, 1)
    assert.equal(form.isConnected, true)
    assert.equal(form.value, '未保存的昵称')
    assert.match(sync('12345').closest('.hl-item')!.textContent!, /0\.8分.*2 句/)
    assert.deepEqual(await records(), [['12345', 2, 0.8, '同名'], ['23456', 0, 0, '同名']])
    sync('12345').click()
    await tick()
    assert.equal(reads, 1)
    add(23456)
    busy = true
    sync('23456').click()
    await tick()
    assert.match(root.textContent!, /同步失败/)
    assert.equal(sync('23456').disabled, false)
    busy = false
    sync('23456').click()
    await tick()
    assert.deepEqual(await records(), [['12345', 2, 0.8, '同名'], ['23456', 2, 0.8, '同名']])
    await assert.rejects(invoke('studio','syncPersonMessages',[{account:'group:55555'}]), /个人账号/)
    await assert.rejects(invoke('studio','syncPersonMessages',[{account:'34567'}]), /建档/)
    // 真实阶段观察只给已经建档的人同步，且与按钮共用游标。
    add(23456); add(34567)
    w.onRunPhase({ state:'idle', running:[],enteredAt:new Date().toISOString() })
    await tick(); await tick()
    assert.deepEqual(await records(), [['12345', 2, 0.8, '同名'], ['23456', 3, 1.2, '同名']])
  } finally { await w.stop() }
})

test('未挂载关系模块显示准确入口，不给出无效按钮', async t => {
  const { invoke } = create(t, 'light_chat')
  const { root, button } = await mountStudio(t, invoke)
  button('关系 / 日子 / 群氛围').click()
  assert.match(root.textContent!, /场景与开销.*关系与称呼/)
  assert.doesNotMatch(root.textContent!, /新增此人|同步聊天|新增群氛围|重要日子本/)
})

test('「同类套话反复出现再提醒」实际点击、保存、重启、旧版保存和取消，不改提示词', async t => {
  const { dir, cfg, invoke } = create(t, 'custom')
  const { root, button, tick } = await mountStudio(t, invoke)
  const read = async (call: typeof invoke) => ((await call('studio','overview',[])) as { custom: CustomStoreData }).custom
  const input = () => root.querySelector<HTMLInputElement>('input[aria-label="同类套话反复出现再提醒"]')!
  button('自定义提示词 & 模块').click()
  assert.equal(input().checked, false)
  input().click()
  assert.equal((await read(invoke)).repeatStyle, undefined)
  button('保存提示词设置').click()
  await tick()
  assert.equal(input().checked, true)
  const fresh = new HumanlikeWorld({ cfg, dataDir: dir, timezone: 'Asia/Shanghai' })
  const call = fresh.webUi().invoke!
  assert.equal((await read(call)).repeatStyle, true)
  await call('studio','saveCustomPrompt',[{ customPrompt: '一块桂花糕' }])
  assert.equal((await read(call)).repeatStyle, true)
  const loaded = await mountStudio(t, call)
  loaded.button('自定义提示词 & 模块').click()
  const checkbox = loaded.root.querySelector<HTMLInputElement>('input[aria-label="同类套话反复出现再提醒"]')!
  assert.equal(checkbox.checked,true)
  checkbox.click()
  loaded.button('保存提示词设置').click()
  await loaded.tick()
  assert.equal((await read(call)).repeatStyle,false)
  assert.equal((await read(call)).customPrompt,'一块桂花糕')
  await fresh.stop()
})

test('关系页按账号和称呼能找到排名四十之后的人，不用逐页展开', async t => {
  const { invoke, w } = create(t)
  for (let i=1; i<=48; i++) {
    await invoke('studio','updatePersonProfile',[{account:String(30000+i),callAs:'成员'+i}])
  }
  const { root, button, win }=await mountStudio(t,invoke)
  button('关系 / 日子 / 群氛围').click()
  const search=root.querySelector<HTMLInputElement>('input[placeholder^="搜索账号"]')!
  assert.equal(root.querySelectorAll('button[aria-label^="同步 "]').length,30)
  for (const query of ['30048', '成员48']) {
    search.value=query
    search.dispatchEvent(new win.Event('input',{bubbles:true}))
    const result=root.querySelectorAll('button[aria-label^="同步 "]')
    assert.equal(result.length,1)
    assert.equal(result[0].getAttribute('aria-label'),'同步 30048 的聊天句数和好感')
    assert.match(root.textContent!,/匹配 1 人 \/ 共 48 人/)
  }
  await w.stop()
})
