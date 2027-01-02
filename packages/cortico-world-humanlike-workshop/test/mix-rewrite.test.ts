/** 多来源混搭的引用改名。用同一个正式校验器读取来源并检查重写后的独立包。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parse, stringify } from 'yaml'
import { validatePack, type PackFile } from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { rewriteMixSource, type MixRewriteResult } from '../src/mix-rewrite.ts'
import { importSpecifiersOf as shellImportSpecifiersOf } from '../../cortico-world-humanlike-remake/src/reviewed/entry.ts'

function check(files: readonly PackFile[]) {
  const result = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!result.ok) assert.fail(JSON.stringify(result.issues))
  return { files, playbook: result.playbook, modules: result.modules }
}

const root = (modules: readonly string[], fields: object = {}) => ({
  path: 'playbook.yaml',
  text: stringify({ id: 'garden', version: '1.0.0', schemaVersion: 2, hostApi: 6, modules, ...fields }),
})

function source(modules: Record<string, string>, files: PackFile[] = [], fields: object = {}, prompt?: string) {
  const entries = Object.entries(modules)
  return check([
    root(entries.map(([name]) => `pieces/${name}.yaml`), fields),
    ...entries.flatMap(([name, body]) => [
      { path: `pieces/${name}.yaml`, text: `id: '${name}'
when: [always]
inject: [static_prefix]
prompt: pieces/${name}.md
${body}` },
      { path: `pieces/${name}.md`, text: prompt ?? `原文提到 ${name}。` },
    ]),
    ...files,
  ])
}

function standalone(result: MixRewriteResult) {
  assert.deepEqual(result.blockers, [])
  const hasPanel = Object.keys(result.panel).length > 0
  return check([
    root(result.modulePaths, hasPanel ? { panel: 'panel.yaml' } : {}),
    ...result.files,
    ...(hasPanel ? [{ path: 'panel.yaml', text: stringify(result.panel) }] : []),
  ])
}

test('混搭按选择顺序改写模块依赖与路径，缺席的弱关联不带入成品', () => {
  const pack = source({
    mist: "tools: []\nx-note: 'mist 仍叫 mist' # 原注释",
    rain: 'requires: [mist]\nusesIfActive: [snow, mist]\ntools: []',
    snow: 'tools: []',
  })
  const old = structuredClone(pack)
  const result = rewriteMixSource({
    ...pack,
    selections: [{ from: 'rain', to: 'rain', conflictGroup: 'sky' }, { from: 'mist', to: 'fog' }],
    availableIds: ['fog', 'rain'], panelNames: {},
  })
  const { modules } = standalone(result)
  assert.deepEqual(modules.map(m => m.id), ['rain', 'fog'])
  assert.deepEqual(modules[0].requires, ['fog'])
  assert.deepEqual(modules[0].usesIfActive, ['fog'])
  assert.equal(modules[0].conflictGroup, 'sky')
  assert.deepEqual(result.modulePaths, ['modules/rain/module.yaml', 'modules/fog/module.yaml'])
  assert.equal(modules[1].prompt, 'modules/fog/prompt.md')
  assert.ok(result.files.find(f => f.path === result.modulePaths[1])!.text.includes("x-note: 'mist 仍叫 mist' # 原注释"))
  assert.equal(result.files.find(f => f.path === modules[1].prompt)?.text, '原文提到 mist。')
  assert.ok(result.changes.some(s => s.includes('requires') && s.includes('fog')))
  assert.ok(result.manual.some(s => s.includes('pieces/mist.md') && s.includes('mist')))
  assert.ok(result.notes.some(s => s.includes('snow')))
  assert.deepEqual(pack, old)
})

const field = {
  label: '音量', type: 'boolean', default: true, description: 'mist.active', storage: '本地',
  privacy: '本人可见', recover: '重置为默认',
}

function panelExample() {
  const fields = {
    'mist.active': { ...field, dependsOn: ['show'] },
    'mist.value': { ...field, dependsOn: ['mist.active'] },
    show: field,
    unrelated: field,
  }
  const pack = source({
    mist: `tools: []
enabledBy: mist.active
reads: [mist.value]
uiView:
  root:
    type: tabs
    tabs:
      - label: 第一页
        children:
          - type: text
            binding: { source: panel, name: mist.value }
`,
  }, [{ path: 'fields.yaml', text: stringify(fields) }], { panel: 'fields.yaml' }, '  {{ panel.mist.value }}\n')
  return {
    ...pack, selections: [{ from: 'mist', to: 'fog' }], availableIds: ['fog'],
    panelNames: { 'mist.active': 'fog.on', 'mist.value': 'fog.speak', show: 'visible' },
  }
}

test('面板改名贯通开关、读取、占位、视图和依赖，保留字段正文，不带无关面板项', () => {
  const result = rewriteMixSource(panelExample())
  const { modules: [m] } = standalone(result)
  assert.equal(m.enabledBy, 'fog.on')
  assert.deepEqual(m.reads, ['fog.speak'])
  assert.equal(m.uiView?.root.tabs?.[0].children[0].binding?.name, 'fog.speak')
  assert.equal(result.files.find(f => f.path === m.prompt)?.text, '  {{panel.fog.speak}}\n')
  assert.deepEqual(result.panel, {
    'fog.on': { ...field, dependsOn: ['visible'] },
    'fog.speak': { ...field, dependsOn: ['fog.on'] },
    visible: field,
  })
  assert.ok(result.changes.some(s => s.includes('dependsOn') && s.includes('visible')))
  assert.ok(result.changes.some(s => s.includes('mist.md') && s.includes('fog.speak')))
  assert.deepEqual(result.manual, [], '结构化占位中的模块标识不是自然语言提及')
})

test('带点的模块名按完整事件声明改，工具、规则、迁移和处理器引用同步，局部名与文本不动', () => {
  const pack = source({
    'note.day': `events:
  emit: [{ name: note.day.done }]
  on:
    - event: note.ready
      actions: [{ type: emit, event: note.day.done }]
tools:
  - id: send_note
    description: 发出 note.day.done
    permissions: [event.emit.note.day, prompt.inject.note]
    actions: [{ type: emit, event: note.day.done }]
    result: note.day.done
rules:
  - id: retry
    actions: [{ type: emit, event: note.day.done }]
machine:
  id: note
  states: [cold, warm]
  initial: cold
  transitions:
    - id: warmup
      from: cold
      to: warm
      actions: [{ type: emit, event: note.day.done }]
x-note: { type: emit, event: note.day.done }
`,
    note: `events:
  emit: [{ name: note.ready }]
  on:
    - event: note.day.done
      actions: [{ type: expression, text: note.day.done }]
tools: []
`,
  })
  const result = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['log', 'log.today'],
    selections: [{ from: 'note.day', to: 'log.today' }, { from: 'note', to: 'log' }],
  })
  const { modules: [today, log] } = standalone(result)
  assert.equal(today.events?.emit[0].name, 'log.today.done')
  assert.equal(today.events?.on[0].event, 'log.ready')
  assert.equal(log.events?.on[0].event, 'log.today.done')
  const doc = parse(result.files.find(f => f.path === result.modulePaths[0])!.text)
  assert.deepEqual(doc.tools[0].permissions, ['event.emit.log.today', 'prompt.inject.log'])
  assert.equal(doc.tools[0].description, '发出 note.day.done')
  assert.equal(doc.tools[0].result, 'note.day.done')
  assert.equal(doc.machine.id, 'note')
  for (const item of [doc.tools[0], doc.events.on[0], doc.rules[0], doc.machine.transitions[0]]) {
    assert.equal(item.actions[0].event, 'log.today.done')
  }
  assert.equal(doc['x-note'].event, 'note.day.done')
})

test('混搭不自动携带全局提示、定时任务或授权，正文中的工具名只提醒人工核对', () => {
  const pack = source({
    dawn: `tools:
  - id: greet
    implementation: builtin.proactive_intent
    permissions: [proactive.contact]
timeRules: [{ id: early, every: daily, at: '09:00', text: 早安 }]
timeLimits: {}
`,
  }, [{ path: 'always.md', text: '全局提示' }], { always: 'always.md' }, '请人工核对 greet。')
  const result = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['morning'], selections: [{ from: 'dawn', to: 'morning' }],
  })
  const { modules: [m] } = standalone(result)
  assert.equal(m.timeRules, undefined)
  assert.equal(m.timeLimits, undefined)
  assert.deepEqual(m.tools[0].permissions, ['proactive.contact'])
  assert.deepEqual(result.files.map(f => f.path), ['modules/morning/module.yaml', 'modules/morning/prompt.md'])
  assert.equal(result.files[1].text, '请人工核对 greet。')
  assert.ok(result.manual.some(s => s.includes('greet') && s.includes('pieces/dawn.md')))
  assert.ok(result.notes.some(s => s.includes('early')))
})

test('带代码 / 界面 / UI 脚本与 pack.run 的模块随混搭带入，文件按角色定名且原文不变', () => {
  const pack = source({
    codeflower: `code: run.mjs
ui: panel.html
uiScript: view.js
tools:
  - id: grow
    implementation: pack.run
    permissions: []
`,
    field: 'tools: []',
  }, [
    { path: 'run.mjs', text: "export function run() { return 'codeflower' }" },
    { path: 'view.js', text: "const name = 'codeflower'" },
    { path: 'panel.html', text: '<div>codeflower</div>' },
    { path: 'check.py', text: 'print("codeflower")' },
  ], { code: ['run.mjs', 'view.js'], ui: ['panel.html'], scripts: ['check.py'] })
  const code = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['lotus'], selections: [{ from: 'codeflower', to: 'lotus' }],
  })
  assert.deepEqual(code.blockers, [])
  // 根清单（playbook.code / ui）由 assemble 追加，这层只断言 declaredFiles。
  assert.deepEqual(code.declaredFiles, [
    { path: 'modules/lotus/code.mjs', kind: 'code' },
    { path: 'modules/lotus/ui-script.js', kind: 'code' },
    { path: 'modules/lotus/ui.html', kind: 'ui' },
  ])
  const textOf = (path: string) => code.files.find(file => file.path === path)?.text
  assert.equal(textOf('modules/lotus/code.mjs'), "export function run() { return 'codeflower' }", '代码原文不变')
  assert.equal(textOf('modules/lotus/ui-script.js'), "const name = 'codeflower'")
  assert.equal(textOf('modules/lotus/ui.html'), '<div>codeflower</div>')
  assert.ok(!code.files.some(file => file.path.includes('check.py')), '未挂模块的脚本不带入')
  assert.ok(!code.declaredFiles.some(file => file.path.endsWith('.py')), 'scripts 类别不进 declaredFiles')
  const manifest = parse(code.files.find(file => file.path === 'modules/lotus/module.yaml')!.text)
  assert.equal(manifest.code, 'modules/lotus/code.mjs')
  assert.equal(manifest.uiScript, 'modules/lotus/ui-script.js')
  assert.equal(manifest.ui, 'modules/lotus/ui.html')
  assert.equal(manifest.tools[0].implementation, 'pack.run', 'pack.run 工具随模块保留')
  assert.ok(code.changes.some(s => s.includes('带入代码文件 run.mjs') && s.includes('modules/lotus/code.mjs')))
  assert.ok(code.changes.some(s => s.includes('带入界面文件 panel.html') && s.includes('modules/lotus/ui.html')))
  for (const file of ['run.mjs', 'view.js', 'panel.html', 'check.py', 'pieces/codeflower.md']) {
    assert.ok(code.manual.some(s => s.includes(file) && s.includes('codeflower')), file)
  }
  const clean = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['field'], selections: [{ from: 'field', to: 'field' }],
  })
  assert.equal(standalone(clean).modules.length, 1)
  assert.equal(clean.files.length, 2)
})

/** 单文件代码模块走一遍混搭：只看词法闸的决定（拦下 = blockers 非空）。 */
function scannedModule(code: string): MixRewriteResult {
  return rewriteMixSource({
    ...source({
      codeflower: 'code: run.mjs\ntools:\n  - id: grow\n    implementation: pack.run\n    permissions: []',
    }, [{ path: 'run.mjs', text: code }], { code: ['run.mjs'] }),
    panelNames: {}, availableIds: ['lotus'], selections: [{ from: 'codeflower', to: 'lotus' }],
  })
}

test('带入的代码先按壳的口径扫描说明符：包内相对引用与包外说明符都拦下', () => {
  const make = scannedModule
  const relative = make("import { x } from './util.mjs'\nexport const run = () => x")
  assert.ok(relative.blockers.some(s => s.includes('util.mjs') && s.includes('包内其它文件')), relative.blockers.join(' '))
  assert.deepEqual(relative.files, [])
  const bare = make("import 'lodash'\nexport const run = () => 1")
  assert.ok(bare.blockers.some(s => s.includes('lodash') && s.includes('运行壳不允许')), bare.blockers.join(' '))
  const builtin = make("import { randomBytes } from 'node:crypto'\nexport const run = () => randomBytes(4)")
  assert.deepEqual(builtin.blockers, [])
  assert.deepEqual(builtin.declaredFiles, [{ path: 'modules/lotus/code.mjs', kind: 'code' }])
  // 注释与普通字符串里的 import 字样不算说明符，不误报。
  const comments = make([
    "// import { x } from './ghost.mjs'",
    '/* require("./also-ghost.mjs") */',
    "export const note = \"from './in-string.mjs'\"",
    'export const run = () => 1',
  ].join('\n'))
  assert.deepEqual(comments.blockers, [])
  assert.deepEqual(comments.declaredFiles, [{ path: 'modules/lotus/code.mjs', kind: 'code' }])
})

test('已知边界（与壳同口径）：动态拼路径的写法不在词法闸内，带进成品也要到运行时才暴露', () => {
  // 工坊的扫描只认静态字面量说明符，壳 reviewed/entry.ts 同样收不到下面四种写法；
  // 这不是混搭独有：壳对任何代码包都按同一口径漏掉它们。记在这里，任一侧改口径时同步更新。
  const dynamicForms = [
    "export const lazy = () => import(`./util.mjs`)",
    "export const lazy = () => import('./' + 'util.mjs')",
    "export const url = new URL('./util.mjs', import.meta.url)",
    "export const resolved = import.meta.resolve('./util.mjs')",
  ]
  for (const code of dynamicForms) {
    const result = scannedModule(code)
    assert.deepEqual(result.blockers, [], code)
    assert.deepEqual(result.declaredFiles, [{ path: 'modules/lotus/code.mjs', kind: 'code' }], code)
  }
})

test('扫描口径与运行壳对齐：同一批写法，壳的 importSpecifiersOf 收到什么，工坊就按同一份说明符决定拦不拦', () => {
  // 工坊这份 tokensOf / importSpecifiersOf 是壳 reviewed/entry.ts 的本地副本，两边不共享代码；
  // 任一侧改口径，这条先红。壳只放行 node:，其余说明符工坊一律拦。
  const corpus = [
    "import { x } from './util.mjs'",
    "import x from '../shared/util.mjs'",
    "import x from '/abs/util.mjs'",
    "import fs from 'node:fs'",
    "import { randomBytes } from 'node:crypto'",
    "import 'lodash'",
    "import x from 'https://example.com/x.mjs'",
    "export * as ns from 'node:util'",
    "const load = () => import('./lazy.mjs')",
    "const fs = require('node:fs')",
    "const cjs = require('./cjs.cjs')",
    "// import { x } from './ghost.mjs'",
    '/* require("./also-ghost.mjs") */',
    "export const note = \"from './in-string.mjs'\"",
    'export const tpl = `import(\'./tpl.mjs\')`',
    "export const lazy = () => import(`./util.mjs`)",
    "export const lazy = () => import('./' + 'util.mjs')",
    "export const url = new URL('./util.mjs', import.meta.url)",
    "export const resolved = import.meta.resolve('./util.mjs')",
    "const re = /import '.\\/x.mjs'/",
    'export const run = () => 1',
  ]
  for (const code of corpus) {
    const shell = shellImportSpecifiersOf(code)
    const expectBlocked = shell.some(spec => !spec.startsWith('node:'))
    const result = scannedModule(code)
    assert.equal(result.blockers.length > 0, expectBlocked, `${JSON.stringify(code)} 壳收到 ${JSON.stringify(shell)}`)
    for (const spec of shell) {
      if (spec.startsWith('node:')) continue
      assert.ok(result.blockers.some(s => s.includes(spec)), `${JSON.stringify(code)} 应拦 ${spec}`)
    }
  }
})

test('code 与 uiScript 同名的多文件按角色定名，不再撞车', () => {
  const result = rewriteMixSource({
    ...source({
      codeflower: 'code: a/index.js\nuiScript: b/index.js\ntools:\n  - id: grow\n    implementation: pack.run\n    permissions: []',
    }, [
      { path: 'a/index.js', text: 'export const run = () => 1' },
      { path: 'b/index.js', text: 'export const view = 2' },
    ], { code: ['a/index.js', 'b/index.js'] }),
    panelNames: {}, availableIds: ['lotus'], selections: [{ from: 'codeflower', to: 'lotus' }],
  })
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.declaredFiles, [
    { path: 'modules/lotus/code.js', kind: 'code' },
    { path: 'modules/lotus/ui-script.js', kind: 'code' },
  ])
  assert.equal(result.files.find(file => file.path === 'modules/lotus/code.js')?.text, 'export const run = () => 1')
  assert.equal(result.files.find(file => file.path === 'modules/lotus/ui-script.js')?.text, 'export const view = 2')
})

test('带入文件缺失要拦下；改名不改代码原文，字面旧权限与联网 / 模型声明列入提示', () => {
  const base = () => source({
    codeflower: `code: run.mjs
uiScript: view.js
network: [{host: api.example.com, purpose: 查询}]
model: true
tools:
  - id: grow
    implementation: pack.run
    permissions: [credential.read.codeflower]
`,
  }, [
    { path: 'run.mjs', text: "import { randomBytes } from 'node:crypto'\nexport const run = () => randomBytes(4)" },
    { path: 'view.js', text: 'export const view = 1' },
  ], { code: ['run.mjs', 'view.js'] })
  const pack = base()
  const missing = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['lotus'], selections: [{ from: 'codeflower', to: 'lotus' }],
    files: pack.files.filter(file => file.path !== 'view.js'),
  })
  assert.ok(missing.blockers.some(s => s.includes('codeflower') && s.includes('uiScript')), missing.blockers.join(' '))
  assert.deepEqual(missing.files, [])
  assert.deepEqual(missing.declaredFiles, [])
  const renamed = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['lotus'], selections: [{ from: 'codeflower', to: 'lotus' }],
  })
  assert.deepEqual(renamed.blockers, [])
  assert.deepEqual(renamed.declaredFiles.map(file => file.path), ['modules/lotus/code.mjs', 'modules/lotus/ui-script.js'])
  assert.equal(
    renamed.files.find(file => file.path === 'modules/lotus/code.mjs')?.text,
    "import { randomBytes } from 'node:crypto'\nexport const run = () => randomBytes(4)",
    '改名只改结构化字段，代码文件原文逐字节不变',
  )
  assert.ok(renamed.manual.some(s => s.includes('grow') && s.includes('credential.read.codeflower')), renamed.manual.join(' '))
  assert.ok(!renamed.changes.some(s => s.includes('credential.read.lotus')), '字面权限不做改写')
  assert.ok(renamed.notes.some(s => s.includes('api.example.com') && s.includes('仍须授权')), renamed.notes.join(' '))
  assert.ok(renamed.notes.some(s => s.includes('模型声明') && s.includes('仍须授权')))
})

test('强依赖可由目标已有模块满足，缺依赖或缺文件必须阻止', () => {
  const input = {
    ...source({ mist: 'tools: []', rain: 'requires: [mist]\ntools: []' }),
    selections: [{ from: 'rain', to: 'rain' }], availableIds: ['rain', 'mist'], panelNames: {},
  }
  const ok = rewriteMixSource(input)
  assert.deepEqual(ok.blockers, [])
  assert.deepEqual(parse(ok.files[0].text).requires, ['mist'])
  const missing = rewriteMixSource({ ...input, availableIds: ['rain'] })
  assert.ok(missing.blockers.some(b => b.includes('mist')))
  for (const path of ['pieces/rain.yaml', 'pieces/rain.md']) {
    const result = rewriteMixSource({ ...input, files: input.files.filter(file => file.path !== path) })
    assert.equal(result.files.length, 0)
    assert.ok(result.blockers.length)
  }
})

test('拒绝越界路径、保留文件名、重复选择和面板覆盖', () => {
  const input = panelExample()
  for (const to of ['../escape', 'con', 'bad.']) {
    const result = rewriteMixSource({ ...input, selections: [{ from: 'mist', to }] })
    assert.ok(result.blockers.length)
    assert.deepEqual(result.files, [])
  }
  assert.ok(rewriteMixSource({ ...input, selections: [...input.selections, ...input.selections] }).blockers.length)
  for (const value of ['fog.on', 'bad.__proto__.key', '__proto__']) {
    const panelNames = { ...input.panelNames, 'mist.value': value }
    const result = rewriteMixSource({ ...input, panelNames })
    assert.ok(result.blockers.some(b => b.includes(value)))
    assert.equal(Object.getPrototypeOf(result.panel), Object.prototype)
  }
  assert.ok(rewriteMixSource({ ...input, files: input.files.filter(f => f.path !== 'fields.yaml') }).blockers.length)
})

test('同一权限名分别用于内置实现与局部动作时，只改后者', () => {
  const pack = source({
    affinity: `state: [{ name: energy, type: number, default: 50, min: 0, max: 100 }]
tools:
  - id: add_energy
    description: 加精力
    permissions: [state.write.affinity]
    actions: [{ type: increase, state: energy, by: 1 }]
    result: 精力 {{state.energy}}
  - id: add_affinity
    implementation: builtin.affinity_update
    permissions: [state.write.affinity]
`,
  })
  const { modules: [m] } = standalone(rewriteMixSource({
    ...pack, selections: [{ from: 'affinity', to: 'energy' }], availableIds: ['energy'], panelNames: {},
  }))
  assert.deepEqual(m.tools[0].permissions, ['state.write.energy'])
  assert.deepEqual(m.tools[1].permissions, ['state.write.affinity'])
})

test('源码提示也覆盖接收的事件名、局部状态键与面板依赖，不把源码带入成品', () => {
  const input = source({
    mist: `tools: []
enabledBy: active
state: [{ name: energy, type: number, default: 50, min: 0, max: 100 }]
events:
  on:
    - event: rain.done
      actions: [{ type: increase, state: energy, by: 1 }]
`,
    rain: 'events: { emit: [{ name: rain.done }] }\ntools: []',
  }, [
    { path: 'fields.yaml', text: stringify({ active: { ...field, dependsOn: ['visible'] }, visible: field }) },
    { path: 'check.py', text: 'print("rain.done", "visible", "energy")' },
  ], { panel: 'fields.yaml', scripts: ['check.py'] })
  const result = rewriteMixSource({
    ...input, panelNames: {}, selections: [{ from: 'mist', to: 'fog' }], availableIds: ['fog', 'rain'],
  })
  const evidence = result.manual.find(s => s.includes('check.py'))
  for (const key of ['rain.done', 'visible', 'energy']) assert.ok(evidence?.includes(key), key)
  assert.deepEqual(result.files.map(f => f.path), ['modules/fog/module.yaml', 'modules/fog/prompt.md'])
})

test('没有显式动作的迁移也需要目标模块的写权限，不能替实现删掉固定权限', () => {
  const input = source({
    phase: `machine:
  id: cycle
  states: [first, last]
  initial: first
  transitions: [{id: go, from: first, to: last}]
tools:
  - id: see_time
    implementation: builtin.clock_now
    permissions: [session.read.clock, state.write.phase]`,
    life: `state: [{ name: mood, type: boolean, default: false }]
rules:
  - id: happy
    actions: [{ type: set, state: mood, value: true }]
tools:
  - id: change
    implementation: builtin.life_update
    permissions: [state.write.life]`,
  })
  const result = rewriteMixSource({
    ...input, panelNames: {}, availableIds: ['next', 'daily'],
    selections: [{ from: 'phase', to: 'next' }, { from: 'life', to: 'daily' }],
  })
  const { modules: [next, daily] } = standalone(result)
  assert.deepEqual(next.tools[0].permissions, ['session.read.clock', 'state.write.next'])
  assert.deepEqual(daily.tools[0].permissions, ['state.write.life', 'state.write.daily'])
  assert.ok(result.changes.some(text => text.includes('state.write.daily')))
})

test('保留来源中共享的提示词路径，同文不同文件仍独立', () => {
  const paths = ['one', 'two', 'three'].map(id => id + '.yaml')
  const files = [root(paths), ...paths.map((path, i) => ({
    path, text: stringify({ id: path.split('.')[0], when: ['always'], inject: ['turn_event'],
      prompt: i < 2 ? 'shared.md' : 'last.md', tools: [] }),
  })), ...['shared.md', 'last.md'].map(path => ({ path, text: '同文' }))]
  const ids = ['one', 'two', 'three']
  const result = rewriteMixSource({
    ...check(files), panelNames: {}, availableIds: ids, selections: ids.map(from => ({ from, to: from })),
  })
  const { modules: [one, two, three] } = standalone(result)
  assert.equal(one.prompt, two.prompt)
  assert.notEqual(two.prompt, three.prompt)
  assert.equal(result.files.filter(file => file.text === '同文').length, 2)
})

test('面板读取键改名时列出需人工核对的预审实现，避免静默回退到默认值', () => {
  const pack = source({
    papers: `reads: [corpus.retentionDays]
tools:
  - id: recall
    implementation: builtin.corpus_recall
    permissions: [session.read.corpus]`,
  }, [{ path: 'fields.yaml', text: 'corpus.retentionDays: { type: number, min: 7, max: 3650, default: 30, label: 保留天数, description: 到期清理, storage: 设置, privacy: 本地, recover: 修改 }' }], { panel: 'fields.yaml' })
  const result = rewriteMixSource({
    ...pack, selections: [{ from: 'papers', to: 'papers' }], availableIds: ['papers'],
    panelNames: { 'corpus.retentionDays': 'papers.retentionDays' },
  })
  assert.deepEqual(standalone(result).modules[0].reads, ['papers.retentionDays'])
  assert.ok(result.manual.some(item => item.includes('builtin.corpus_recall') && item.includes('corpus.retentionDays')))
})

test('改名只拆分兼作本模块规则授权的固定权限，别的模块使用同一实现时不追加权限', () => {
  const binding = (id: string) => `tools:
  - id: ${id}
    implementation: builtin.life_update
    permissions: [state.write.life]`
  const pack = source({
    life: `state: [{ name: mood, type: boolean, default: false }]
rules:
  - id: happy
    actions: [{ type: set, state: mood, value: true }]
${binding('change')}`,
    calendar: binding('advance'),
  })
  const rewritten = rewriteMixSource({
    ...pack, selections: [{ from: 'life', to: 'daily' }, { from: 'calendar', to: 'calendar' }],
    panelNames: {}, availableIds: ['daily', 'calendar'],
  })
  const { modules: [daily, calendar] } = standalone(rewritten)
  assert.deepEqual(daily.tools[0].permissions, ['state.write.life', 'state.write.daily'])
  assert.deepEqual(calendar.tools[0].permissions, ['state.write.life'])
})

test('正文提到改名前的面板键时列入核对，只有结构化引用时不误报', () => {
  const panel = { path: 'fields.yaml', text: 'tone: { type: boolean, default: true, label: 风格, description: 语感, storage: 设置, privacy: 本地, recover: 修改 }' }
  const rewrite = (prompt: string) => rewriteMixSource({
    ...source({ voice: 'reads: [tone]\ntools: []' }, [panel], { panel: 'fields.yaml' }, prompt),
    selections: [{ from: 'voice', to: 'voice' }], panelNames: { tone: 'style' }, availableIds: ['voice'],
  })
  const literal = rewrite('先改 tone。当前值 {{panel.tone}}。')
  const text = standalone(literal).files.find(file => file.path.endsWith('prompt.md'))?.text
  assert.equal(text, '先改 tone。当前值 {{panel.style}}。')
  assert.ok(literal.manual.some(item => item.includes('tone')))
  assert.deepEqual(rewrite('当前值 {{panel.tone}}。').manual, [])
})

test('改名不得让同一来源里原本独立的开关联动，原先共用一个开关的模块仍能同启停', () => {
  const make = (key: string, to: string, replace: string) => rewriteMixSource({
    ...source({ old: 'tools: []', peer: 'enabledBy: ' + key + '\ntools: []' },
      [{ path: 'fields.yaml', text: key + ': { type: boolean, default: true, label: 可见, description: 开关, storage: 设置, privacy: 本地, recover: 修改 }' }],
      { panel: 'fields.yaml' }),
    selections: [{ from: 'old', to }, { from: 'peer', to: 'peer' }],
    panelNames: { [key]: replace }, availableIds: [to, 'peer'],
  })
  assert.match(make('light.enabled', 'light', 'light.enabled').blockers.join(' '), /light.enabled.*联动/)
  assert.match(make('peer.enabled', 'old', 'old.enabled').blockers.join(' '), /old.enabled.*联动/)
  assert.deepEqual(make('old.enabled', 'old', 'old.enabled').blockers, [])
  assert.deepEqual(make('old.enabled', 'light', 'light.enabled').blockers, [])
  assert.match(make('old.enabled', 'light', 'old.enabled').manual.join(' '), /old.enabled.*联动/)
})

test('剔除依赖后由其他模块沿用旧名，要列出原引用让作者核对', () => {
  const pack = source({ base: 'tools: []', sub: 'requires: [base]\ntools: []', extra: 'tools: []',
    help: 'usesIfActive: [base]\ntools: []' })
  const selected = rewriteMixSource({
    ...pack, panelNames: {}, availableIds: ['sub', 'base', 'help'],
    selections: [{ from: 'sub', to: 'sub' }, { from: 'extra', to: 'base' }, { from: 'help', to: 'help' }],
  })
  assert.deepEqual(selected.blockers, [])
  assert.ok(selected.manual.some(line => line.includes('sub') && line.includes('requires') && line.includes('base')))
  assert.ok(selected.manual.some(line => line.includes('help') && line.includes('usesIfActive') && line.includes('base')))
})

test('点分前缀覆盖规则权限时才随模块改写，不能替缺少权限的模块申请', () => {
  const pack = source({
    'affinity.day': `state: [{ name: flag, type: boolean, default: false }]
rules: [{ id: flagit, actions: [{ type: set, state: flag, value: true }] }]
tools:
  - id: mark
    implementation: builtin.affinity_update
    permissions: [state.write.affinity]
  - id: clock
    implementation: builtin.clock_now
    permissions: [session.read.clock]`,
  })
  const rename = (to: string) => standalone(rewriteMixSource({
    ...pack, panelNames: {}, availableIds: [to], selections: [{ from: 'affinity.day', to }],
  })).modules[0].tools
  const tools = rename('journal')
  assert.deepEqual(tools[0].permissions, ['state.write.affinity', 'state.write.journal'])
  assert.deepEqual(tools[1].permissions, ['session.read.clock'])
  assert.deepEqual(rename('affinity.week')[0].permissions, ['state.write.affinity'])
})

test('改名不能让固定实现的权限意外覆盖本地规则，点分前缀与全名都要检查', () => {
  const pack = source({
    journal: `state: [{ name: flag, type: boolean, default: false }]
rules: [{ id: flagit, actions: [{ type: set, state: flag, value: true }] }]
tools:
  - id: mark
    implementation: builtin.affinity_update
    permissions: [state.write.affinity]`,
  })
  const rename = (to: string) => rewriteMixSource({
    ...pack, panelNames: {}, availableIds: [to], selections: [{ from: 'journal', to }],
  })
  for (const target of ['affinity', 'affinity.day']) {
    const blocked = rename(target)
    assert.ok(blocked.blockers.some(reason => reason.includes('mark') && reason.includes('state.write.' + target)))
  }
  for (const target of ['journal', 'affinitybook']) {
    assert.deepEqual(standalone(rename(target)).modules[0].tools[0].permissions, ['state.write.affinity'])
  }
})
