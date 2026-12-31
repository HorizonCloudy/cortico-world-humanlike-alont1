/**
 * #118 第 2 版启停与依赖语义：字段准入、合并查环（含组缩点）、启停纯函数、
 * 必启链阻止单关与 ModuleView / SettingsView 契约。
 *
 * 验收锚字面保留 T05 / H04 / W03，方便 #132 总验收按锚定位。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERROR_CODES,
  MODULE_FORM_SECTION,
  moduleViewsOf,
  previewStartupChange,
  resolveStartup,
  settingsViewsOf,
  startupAuthorHints,
  validatePack,
} from '../src/index.ts'
import type {
  ModuleIntent,
  ModuleStartup,
  PackFile,
  PanelFieldSpec,
  StartupModule,
  ValidationResult,
} from '../src/index.ts'

const IMPLEMENTATIONS = new Map()

function moduleYaml(id: string, extra = ''): string {
  return [
    `id: ${id}`,
    'when: [always]',
    'unless: []',
    'inject: [static_prefix]',
    `prompt: modules/${id}/prompt.md`,
    extra.trimEnd(),
    'tools: []',
    '',
  ]
    .filter((line, index) => !(index === 5 && extra.trimEnd() === ''))
    .join('\n')
}

function panelField(key: string, def: boolean): string {
  return [
    `${key}:`,
    '  type: boolean',
    `  default: ${def}`,
    `  label: ${key}`,
    '  description: 开关',
    '  storage: 壳的设置命名空间',
    '  privacy: 不读取聊天以外的数据',
    '  recover: 在面板里重新打开即可',
  ].join('\n')
}

function packOf(
  mods: readonly { readonly id: string; readonly extra?: string }[],
  panel: readonly string[] = [],
): PackFile[] {
  const files: PackFile[] = [
    {
      path: 'playbook.yaml',
      text: [
        'id: startup-demo',
        "version: '0.1.0'",
        'schemaVersion: 2',
        'hostApi: 6',
        `modules: [${mods.map((m) => `modules/${m.id}/module.yaml`).join(', ')}]`,
        ...(panel.length > 0 ? ['panel: panel/fields.yaml'] : []),
        '',
      ].join('\n'),
    },
  ]
  for (const m of mods) {
    files.push(
      { path: `modules/${m.id}/module.yaml`, text: moduleYaml(m.id, m.extra ?? '') },
      { path: `modules/${m.id}/prompt.md`, text: `${m.id} 的提示词。\n` },
    )
  }
  if (panel.length > 0) {
    files.push({ path: 'panel/fields.yaml', text: `${panel.join('\n')}\n` })
  }
  return files
}

const run = (files: readonly PackFile[]): ValidationResult =>
  validatePack({ files }, { implementations: IMPLEMENTATIONS })

const codes = (result: ValidationResult): string[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

function okModules(files: readonly PackFile[]) {
  const result = run(files)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues, null, 2))
  assert.ok(!result.ok === false)
  return result.ok ? result.modules : []
}

const byId = <T extends { readonly moduleId: string }>(rows: readonly T[], id: string): T => {
  const hit = rows.find((row) => row.moduleId === id)
  assert.ok(hit, `缺模块 ${id} 的结果`)
  return hit
}

/* ── 一、字段准入与校验 ───────────────────────────────────────── */

test('#118 字段准入：startup / group / usesIfActive 合法声明通过并归一化带回', () => {
  const modules = okModules(
    packOf(
      [
        { id: 'base', extra: 'startup: { mode: optional, defaultEnabled: false }\nenabledBy: base.enabled' },
        { id: 'core', extra: 'startup: { mode: required }' },
        { id: 'one', extra: 'group: pair\nstartup: { mode: optional, defaultEnabled: true }' },
        { id: 'two', extra: 'group: pair\nstartup: { mode: optional, defaultEnabled: true }' },
        { id: 'comp', extra: 'usesIfActive: [base]\nrequires: [core]' },
      ],
      [panelField('base.enabled', false)],
    ),
  )
  const base = modules.find((m) => m.id === 'base')!
  assert.deepEqual(base.startup, { mode: 'optional', defaultEnabled: false })
  assert.equal(modules.find((m) => m.id === 'core')?.startup?.mode, 'required')
  assert.equal(modules.find((m) => m.id === 'one')?.group, 'pair')
  assert.deepEqual(modules.find((m) => m.id === 'comp')?.usesIfActive, ['base'])

  // 没写新字段的模块不带这三个键（保持旧包形状不变）。
  const plain = okModules(packOf([{ id: 'plain' }]))[0]!
  assert.equal('startup' in plain, false)
  assert.equal('group' in plain, false)
  assert.equal('usesIfActive' in plain, false)
})

test('#118 字段形状反例：坏 startup / group / usesIfActive 都被拒且带位置与修复建议', () => {
  const badStartups = [
    'startup: "yes"',
    'startup: { mode: weird }',
    'startup: { mode: optional, defaultEnabled: "true" }',
    'startup: { mode: required, defaultEnabled: false }',
    'startup: { mode: optional, defaultEnabeld: false }',
    'startup: { mode: optional, x-note: 1 }',
  ]
  for (const line of badStartups) {
    const result = run(packOf([{ id: 'a', extra: line }]))
    assert.equal(result.ok, false, line)
    assert.ok(codes(result).includes(ERROR_CODES.STARTUP_SHAPE), `${line} 应报 STARTUP_SHAPE：${JSON.stringify(result)}`)
    if (!result.ok) {
      const hit = result.issues.find((i) => i.code === ERROR_CODES.STARTUP_SHAPE)!
      assert.ok(hit.file?.includes('modules/a/'), hit.file)
      assert.ok(hit.field?.startsWith('startup'), hit.field)
      assert.ok(hit.remedy && hit.remedy.length > 0, `${line} 应给 remedy`)
    }
  }

  const badGroup = run(packOf([{ id: 'a', extra: 'group: ""' }]))
  assert.ok(codes(badGroup).includes(ERROR_CODES.GROUP_CONFLICT))

  const badUses = run(packOf([{ id: 'a', extra: 'usesIfActive: ["dup", "dup"]' }]))
  assert.ok(codes(badUses).includes(ERROR_CODES.REQUIRES_SHAPE))
  if (!badUses.ok) {
    assert.ok(badUses.issues.some((i) => i.field === 'usesIfActive'))
  }
})

test('#118 usesIfActive 引用完整性：引用本包不存在的模块拒绝安装', () => {
  const result = run(packOf([{ id: 'a', extra: 'usesIfActive: [ghost]' }]))
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes(ERROR_CODES.REQUIRES_MISSING))
  if (!result.ok) {
    assert.ok(result.issues.some((i) => i.field === 'usesIfActive' && i.message.includes('ghost')))
  }
})

test('#118 合并查环：requires 与 usesIfActive 混合环、自环都拒整包并列出环上模块', () => {
  const mixed = run(
    packOf([
      { id: 'a', extra: 'requires: [b]' },
      { id: 'b', extra: 'usesIfActive: [a]' },
    ]),
  )
  assert.equal(mixed.ok, false)
  assert.ok(codes(mixed).includes(ERROR_CODES.REQUIRES_CYCLE))
  if (!mixed.ok) {
    const cycle = mixed.issues.find((i) => i.code === ERROR_CODES.REQUIRES_CYCLE)!
    assert.ok(cycle.message.includes('a') && cycle.message.includes('b'))
    assert.ok((cycle.relatedIds ?? []).includes('a') && (cycle.relatedIds ?? []).includes('b'))
    assert.ok(cycle.remedy && cycle.remedy.length > 0)
  }

  const self = run(packOf([{ id: 'solo', extra: 'usesIfActive: [solo]' }]))
  assert.ok(codes(self).includes(ERROR_CODES.REQUIRES_CYCLE))
  if (!self.ok) {
    assert.ok(self.issues.some((i) => i.code === ERROR_CODES.REQUIRES_CYCLE && i.message.includes('solo')))
  }
})

test('#118 组缩点查环：组外经组内两成员成环要拒包，组内普通顺序依赖不误报', () => {
  // 组 pair 内 p1、p2 同开同关；p1 requires ext，ext requires p2：组 → ext → 组 成环。
  const loopThroughGroup = run(
    packOf([
      { id: 'p1', extra: 'group: pair\nstartup: { mode: optional, defaultEnabled: true }\nrequires: [ext]' },
      { id: 'p2', extra: 'group: pair\nstartup: { mode: optional, defaultEnabled: true }' },
      { id: 'ext', extra: 'requires: [p2]' },
    ]),
  )
  assert.equal(loopThroughGroup.ok, false)
  assert.ok(codes(loopThroughGroup).includes(ERROR_CODES.REQUIRES_CYCLE))
  if (!loopThroughGroup.ok) {
    const issue = loopThroughGroup.issues.find((i) => i.code === ERROR_CODES.REQUIRES_CYCLE)!
    for (const id of ['p1', 'p2', 'ext']) {
      assert.ok((issue.relatedIds ?? []).includes(id) || issue.message.includes(id), `环上应列出 ${id}`)
    }
  }

  // 组内 p1 requires p2（同组顺序链，无组外回边）：去掉组内边后无环，不能误报。
  const insideChain = run(
    packOf([
      { id: 'p1', extra: 'group: pair\nstartup: { mode: optional, defaultEnabled: true }\nrequires: [p2]' },
      { id: 'p2', extra: 'group: pair\nstartup: { mode: optional, defaultEnabled: true }' },
    ]),
  )
  assert.equal(insideChain.ok, true, insideChain.ok ? '' : JSON.stringify(insideChain.issues))
})

test('#118 group 一致性：同组启动模式或默认值不一致报错并列出全部组内模块', () => {
  const modeMix = run(
    packOf([
      { id: 'a', extra: 'group: g\nstartup: { mode: required }' },
      { id: 'b', extra: 'group: g\nstartup: { mode: optional, defaultEnabled: true }' },
    ]),
  )
  assert.ok(codes(modeMix).includes(ERROR_CODES.GROUP_CONFLICT))

  const defaultMix = run(
    packOf([
      { id: 'a', extra: 'group: g\nstartup: { mode: optional, defaultEnabled: true }' },
      { id: 'b', extra: 'group: g\nstartup: { mode: optional, defaultEnabled: false }' },
    ]),
  )
  assert.ok(codes(defaultMix).includes(ERROR_CODES.GROUP_CONFLICT))
  if (!defaultMix.ok) {
    const issue = defaultMix.issues.find((i) => i.code === ERROR_CODES.GROUP_CONFLICT)!
    assert.ok((issue.relatedIds ?? []).includes('a') && (issue.relatedIds ?? []).includes('b'))
    assert.ok(issue.remedy && issue.remedy.length > 0)
  }
})

test('#118 defaultEnabled 与面板 default 冲突：指出两处位置（文件与字段）', () => {
  const conflict = run(
    packOf(
      [{ id: 'a', extra: 'startup: { mode: optional, defaultEnabled: true }\nenabledBy: a.enabled' }],
      [panelField('a.enabled', false)],
    ),
  )
  assert.equal(conflict.ok, false)
  assert.ok(codes(conflict).includes(ERROR_CODES.STARTUP_SHAPE))
  if (!conflict.ok) {
    const issue = conflict.issues.find((i) => i.code === ERROR_CODES.STARTUP_SHAPE)!
    assert.equal(issue.file, 'modules/a/module.yaml')
    assert.equal(issue.field, 'startup.defaultEnabled')
    const allText = `${issue.message} ${issue.remedy ?? ''} ${(issue.relatedIds ?? []).join(' ')}`
    assert.ok(allText.includes('modules/a/module.yaml'), '要指出模块文件位置')
    assert.ok(allText.includes('panel/fields.yaml'), '要指出面板文件位置')
    assert.ok(allText.includes('a.enabled'), '要指出面板键位置')
    assert.ok((issue.relatedIds ?? []).length >= 2)
    assert.equal(issue.severity, 'error')
  }

  // 一致时通过。
  const consistent = run(
    packOf(
      [{ id: 'a', extra: 'startup: { mode: optional, defaultEnabled: false }\nenabledBy: a.enabled' }],
      [panelField('a.enabled', false)],
    ),
  )
  assert.equal(consistent.ok, true, consistent.ok ? '' : JSON.stringify(consistent.issues))
})

test('#118 冲突双方：组内互斥与强制同挂链互斥都指出具体两个模块', () => {
  const groupMutual = run(
    packOf([
      { id: 'a', extra: 'group: g\nconflictGroup: mutex' },
      { id: 'b', extra: 'group: g\nconflictGroup: mutex' },
    ]),
  )
  assert.ok(codes(groupMutual).includes(ERROR_CODES.GROUP_CONFLICT))
  if (!groupMutual.ok) {
    const hit = groupMutual.issues.find((i) => i.code === ERROR_CODES.GROUP_CONFLICT)!
    assert.ok(hit.message.includes('a') && hit.message.includes('b'))
    assert.ok((hit.relatedIds ?? []).includes('a') && (hit.relatedIds ?? []).includes('b'))
  }

  const chainMutual = run(
    packOf([
      { id: 'top', extra: 'conflictGroup: mutex\nrequires: [base]' },
      { id: 'base', extra: 'conflictGroup: mutex' },
    ]),
  )
  assert.ok(codes(chainMutual).includes(ERROR_CODES.GROUP_CONFLICT))
  if (!chainMutual.ok) {
    const hit = chainMutual.issues.find((i) => i.code === ERROR_CODES.GROUP_CONFLICT)!
    assert.ok(hit.message.includes('top') && hit.message.includes('base'))
  }
})

test('#118 表单覆盖新字段，作者提示说明 usesIfActive 弱关联语义', () => {
  const formKeys = new Set(MODULE_FORM_SECTION.groups.flatMap((g) => g.fields.map((f) => f.key)))
  for (const key of ['startup', 'group', 'usesIfActive', 'requires']) {
    assert.ok(formKeys.has(key), `表单缺字段 ${key}`)
  }
  const hints = startupAuthorHints([
    { id: 'c', usesIfActive: ['d'] },
    { id: 'd' },
  ])
  assert.ok(hints.some((line) => line.includes('c') && line.includes('d') && line.includes('照常挂载')))

  // 旧写法（没有 usesIfActive）不产生额外提示。
  assert.deepEqual(startupAuthorHints([{ id: 'a', requires: ['b'] }, { id: 'b' }]), [])
})

/* ── 二、启停纯函数与验收锚 T05 / H04 / W03 ───────────────────── */

const T05_MODULES: readonly StartupModule[] = [
  { id: 'A', startup: { mode: 'optional', defaultEnabled: true }, requires: ['D'] },
  { id: 'B', startup: { mode: 'optional', defaultEnabled: true }, requires: ['D'] },
  { id: 'C', startup: { mode: 'optional', defaultEnabled: true }, usesIfActive: ['D'] },
  { id: 'D', startup: { mode: 'optional', defaultEnabled: false } },
]

test('T05：两个模块共享默认关闭的依赖 D，关 A 留 D 并注明 B 仍在用，再关 B 时 D 停、C 仍可用', () => {
  const initial = resolveStartup({ modules: T05_MODULES, intent: {} })
  assert.equal(byId(initial, 'D').effective, true, 'D 被 A、B 自动拉起')
  assert.equal(byId(initial, 'D').reason, 'pulled')
  assert.equal(byId(initial, 'D').requested, 'default', '自动拉起不等于用户明确开启')
  assert.deepEqual(byId(initial, 'D').neededBy, ['A', 'B'])

  const afterCloseA = resolveStartup({ modules: T05_MODULES, intent: { A: 'off' } })
  assert.equal(byId(afterCloseA, 'A').effective, false)
  assert.equal(byId(afterCloseA, 'D').effective, true, '关 A 后 B 仍在用 D，D 留下')
  assert.ok(byId(afterCloseA, 'D').reasons.join(' ').includes('B'), '注明 B 仍在使用 D')

  const afterCloseB = resolveStartup({ modules: T05_MODULES, intent: { A: 'off', B: 'off' } })
  assert.equal(byId(afterCloseB, 'D').effective, false, '再关 B 后无人需要且非必启非保留，D 随之关闭')
  assert.equal(byId(afterCloseB, 'C').effective, true, 'C 用 usesIfActive 弱关联，D 不在时 C 仍可用')

  const keptD = resolveStartup({ modules: T05_MODULES, intent: { D: 'on', A: 'off', B: 'off' } })
  assert.equal(byId(keptD, 'D').effective, true, '先手动保留 D 再关 B，D 留下')
  assert.equal(byId(keptD, 'D').requested, 'on')

  // 可测的纯函数确定性：同输入同输出、按稳定标识排序。
  const again = resolveStartup({ modules: [...T05_MODULES].reverse(), intent: {} })
  assert.deepEqual(again, resolveStartup({ modules: T05_MODULES, intent: {} }))
  assert.deepEqual(
    again.map((row) => row.moduleId),
    ['A', 'B', 'C', 'D'],
  )
})

test('T05 / #76：预览时连带停用要确认、取消无改动；确认不把自动拉起记成用户保留', () => {
  // 初始 A、B 都开（D 被拉起）；关 A 不影响 D，无连带停用。
  const closeA = previewStartupChange({ modules: T05_MODULES, intent: {}, changes: { A: 'off' } })
  assert.equal(closeA.blocked, false)
  assert.deepEqual(closeA.cascadeDisabled, [])
  assert.deepEqual(closeA.explicitChanges, { A: 'off' }, '自动拉起不写入显式意愿')

  // 从「A 已关」再关 B：D 连带停用，属可选项连带停用，需另行确认。
  const closeB = previewStartupChange({
    modules: T05_MODULES,
    intent: { A: 'off' },
    changes: { B: 'off' },
  })
  assert.equal(closeB.blocked, false)
  assert.equal(closeB.needsConfirm, true)
  assert.ok(closeB.cascadeDisabled.includes('D'))
  assert.ok(closeB.disabled.includes('B') && closeB.disabled.includes('D'))
  // 取消：调用方不写入；before 保持不变（纯函数无 IO 由签名保证，before 不被改动）。
  assert.equal(byId(closeB.before, 'B').effective, true)

  // 手动保留 D 后关 B：D 不停用。
  const keepD = previewStartupChange({
    modules: T05_MODULES,
    intent: { D: 'on' },
    changes: { B: 'off' },
  })
  assert.equal(byId(keepD.after, 'D').effective, true)
  assert.ok(!keepD.disabled.includes('D'))
})

test('H04：必启项 R 经 A 依赖 D 时，单关 D 展示完整路径 R → A → D 且任何一项都不变', () => {
  const modules: readonly StartupModule[] = [
    { id: 'R', startup: { mode: 'required' }, requires: ['A'] },
    { id: 'A', startup: { mode: 'optional', defaultEnabled: true }, requires: ['D'] },
    { id: 'D', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const preview = previewStartupChange({ modules, intent: {}, changes: { D: 'off' } })
  assert.equal(preview.blocked, true)
  assert.deepEqual(preview.blockedPath, ['R', 'A', 'D'])
  assert.ok(preview.text.includes('R → A → D'), preview.text)
  assert.deepEqual(preview.after, preview.before, '受阻时任何一项都不变')
  assert.deepEqual(preview.enabled, [])
  assert.deepEqual(preview.disabled, [])
  assert.deepEqual(preview.explicitChanges, {})

  // 直接单关必启模块 R 本身同样被拒。
  const offR = previewStartupChange({ modules, intent: {}, changes: { R: 'off' } })
  assert.equal(offR.blocked, true)
  assert.deepEqual(offR.after, offR.before)

  // 纯函数本身也保持必启 effective=true（意愿与本轮授权/触发的挂载分开）。
  const direct = resolveStartup({ modules, intent: { R: 'off' } })
  assert.equal(byId(direct, 'R').effective, true)
  assert.equal(byId(direct, 'R').reason, 'required')
})

test('W03：ModuleView / SettingsView 形状与契约逐字段核对', () => {
  const decisions = resolveStartup({ modules: T05_MODULES, intent: { A: 'off' } })
  const views = moduleViewsOf(decisions)
  assert.equal(views.length, 4)
  for (const view of views) {
    assert.deepEqual(Object.keys(view).sort(), ['dependents', 'effective', 'moduleId', 'reasons', 'requested'].sort())
    assert.ok(['on', 'off', 'default'].includes(view.requested))
    assert.equal(typeof view.effective, 'boolean')
    assert.ok(Array.isArray(view.reasons))
    assert.ok(Array.isArray(view.dependents))
  }
  assert.deepEqual(views.find((v) => v.moduleId === 'D')?.dependents, ['A', 'B'])

  const specs: Record<string, PanelFieldSpec> = {
    'a.enabled': { type: 'boolean', default: true },
    scene: { type: 'string', default: 'day' },
  }
  const sviews = settingsViewsOf({
    packId: 'pack-x',
    specs,
    storedPanel: { scene: 'night' },
    defaults: { 'a.enabled': true, scene: 'day' },
    explicitModules: { 'a.enabled': false },
    effectiveModules: { 'a.enabled': true },
    editable: true,
  })
  for (const sv of sviews) {
    assert.deepEqual(
      Object.keys(sv).sort(),
      ['defaultValue', 'editable', 'effectiveValue', 'fieldRef', 'fieldSchema', 'source'].sort(),
    )
    assert.ok(sv.source === 'user' || sv.source === 'default')
  }
  const aEnabled = sviews.find((v) => v.fieldRef === 'pack-x/a.enabled')!
  assert.equal(aEnabled.source, 'user')
  assert.equal(aEnabled.defaultValue, true)
  assert.equal(aEnabled.effectiveValue, true, 'effectiveModules 优先给出壳实际判定的有效值')
  assert.equal(aEnabled.editable, true)

  const sceneView = sviews.find((v) => v.fieldRef === 'pack-x/scene')!
  assert.equal(sceneView.source, 'user')
  assert.equal(sceneView.defaultValue, 'day')
  assert.equal(sceneView.effectiveValue, 'night')
})

test('#118 三态意愿（开 / 关 / 跟随默认）与同启停组共用一份意愿', () => {
  const intentMap: Record<string, ModuleIntent> = { g1: 'on' }
  const modules: readonly StartupModule[] = [
    { id: 'g1', group: 'duo', startup: { mode: 'optional', defaultEnabled: false } },
    { id: 'g2', group: 'duo', startup: { mode: 'optional', defaultEnabled: false } },
    { id: 'solo', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const rows = resolveStartup({ modules, intent: intentMap })
  assert.equal(byId(rows, 'g1').effective, true)
  assert.equal(byId(rows, 'g2').effective, true, '同组成员跟随组意愿一起开启')

  // 把组意愿改成跟随默认（'default'）：回退到组默认 false。
  const backToDefault = resolveStartup({
    modules,
    intent: { ...intentMap, g1: 'default' },
  })
  assert.equal(byId(backToDefault, 'g1').requested, 'default')
  assert.equal(byId(backToDefault, 'g1').effective, false)
  assert.equal(byId(backToDefault, 'g2').effective, false)
})

test('#118 显式关闭与预设排除的依赖不被悄悄拉起；开启前征得变更同意', () => {
  const modules: readonly StartupModule[] = [
    { id: 'A', startup: { mode: 'optional', defaultEnabled: true }, requires: ['D'] },
    { id: 'D', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const closedD = resolveStartup({ modules, intent: { D: 'off' } })
  assert.equal(byId(closedD, 'D').effective, false)
  assert.equal(byId(closedD, 'A').effective, false, '显式关闭的 D 不能被悄悄打开，A 连带不启')

  // 开启 A 遇到明确关闭的 D：预览要求同意；同意后 explicitChanges 带 D，且不写其他自动拉起项。
  const preview = previewStartupChange({ modules, intent: { D: 'off' }, changes: { A: 'on' } })
  assert.equal(preview.blocked, false)
  assert.equal(preview.needsConfirm, true)
  assert.equal(preview.needsConsent, true)
  assert.ok(preview.consentNeeded.includes('D'))
  assert.deepEqual(preview.explicitChanges.D, undefined, '尚未同意时不擅自把 D 写进待写意愿')

  const consented = previewStartupChange({
    modules,
    intent: { D: 'off' },
    changes: { A: 'on' },
    consent: { D: 'on' },
  })
  assert.equal(consented.needsConsent, false)
  assert.equal(consented.explicitChanges.D, 'on')
  assert.equal(byId(consented.after, 'D').effective, true)
  assert.equal(byId(consented.after, 'A').effective, true)

  const presetExcluded = resolveStartup({
    modules: [
      { id: 'M', requires: ['P'] },
      { id: 'P', startup: { mode: 'optional', defaultEnabled: false } },
    ],
    intent: {},
    preset: { selected: ['M'], exempt: [] },
  })
  assert.equal(byId(presetExcluded, 'P').reason, 'preset_excluded')
  assert.equal(byId(presetExcluded, 'P').effective, false)
  assert.equal(byId(presetExcluded, 'M').effective, false, '预设排除项不能被静默拉起')
})

test('#118 未声明 startup 的 enabledBy 模块与旧行为一致（显式值 → 面板默认）', () => {
  const modules: readonly StartupModule[] = [
    { id: 'x', enabledBy: 'x.enabled' },
    { id: 'y', enabledBy: 'y.enabled' },
    { id: 'alwaysOn' },
  ]
  const defaults = { 'x.enabled': true, 'y.enabled': false }
  const rows = resolveStartup({ modules, defaults, intent: {} })
  assert.equal(byId(rows, 'x').effective, true)
  assert.equal(byId(rows, 'y').effective, false)
  assert.equal(byId(rows, 'alwaysOn').effective, true)
  const explicit = resolveStartup({ modules, defaults, intent: { y: true } })
  assert.equal(byId(explicit, 'y').effective, true)
})

test('#118 类型锚点自检（ModuleStartup / ModuleIntent 可用）', () => {
  const s: ModuleStartup = { mode: 'optional', defaultEnabled: true }
  const i: ModuleIntent = 'default'
  assert.equal(s.mode, 'optional')
  assert.equal(i, 'default')
})

/* ── CodeRabbit #142 评审回归（组一致性 / 确认展开 / 路径保护） ───────────── */

test('CR-7 组不能半开：组内任一成员因 requires 无法启用时，整组不能启用且 preview 列出连带成员', () => {
  const modules: readonly StartupModule[] = [
    { id: 'a', group: 'g', startup: { mode: 'optional', defaultEnabled: true }, requires: ['d'] },
    { id: 'b', group: 'g', startup: { mode: 'optional', defaultEnabled: true } },
    { id: 'd', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const rows = resolveStartup({ modules, intent: { d: 'off' } })
  assert.equal(byId(rows, 'a').effective, false)
  assert.equal(byId(rows, 'b').effective, false, '同组 b 不能脱离 a 单独保持启用')

  const preview = previewStartupChange({ modules, intent: {}, changes: { d: 'off' } })
  assert.ok(preview.cascadeDisabled.includes('a') && preview.cascadeDisabled.includes('b'))
})

test('CR-8 依赖拉起组时整组拉起：被 requires 的是组内一个成员，组内其他成员一起生效且 requested 仍为 default', () => {
  const modules: readonly StartupModule[] = [
    { id: 'a', startup: { mode: 'optional', defaultEnabled: true }, requires: ['b'] },
    { id: 'b', group: 'g', startup: { mode: 'optional', defaultEnabled: false } },
    { id: 'c', group: 'g', startup: { mode: 'optional', defaultEnabled: false } },
  ]
  const rows = resolveStartup({ modules, intent: {} })
  assert.equal(byId(rows, 'a').effective, true)
  assert.equal(byId(rows, 'b').effective, true)
  assert.equal(byId(rows, 'c').effective, true, '同组 c 随组一起被拉起')
  assert.equal(byId(rows, 'c').requested, 'default')
})

test('CR-9 consent 也按组展开：只同意组内一个成员，整组意愿统一并在 explicitChanges 中写全', () => {
  const modules: readonly StartupModule[] = [
    { id: 'a', startup: { mode: 'optional', defaultEnabled: true }, requires: ['g2'] },
    { id: 'g1', group: 'g', startup: { mode: 'optional', defaultEnabled: true } },
    { id: 'g2', group: 'g', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  // 组当前整体为 off（intent 给 g1: off）。
  const p = previewStartupChange({
    modules,
    intent: { g1: 'off' },
    changes: { a: 'on' },
    consent: { g2: 'on' },
  })
  assert.equal(p.needsConsent, false)
  assert.equal(p.explicitChanges.g1, 'on')
  assert.equal(p.explicitChanges.g2, 'on')
  assert.equal(byId(p.after, 'g1').effective, true)
  assert.equal(byId(p.after, 'g2').effective, true)
  assert.equal(byId(p.after, 'a').effective, true)
})

test('CR-10 consent 发现穿过多层关闭依赖：a → b → c（b、c 都显式关）一次找全 b 与 c', () => {
  const modules: readonly StartupModule[] = [
    { id: 'a', startup: { mode: 'optional', defaultEnabled: false }, requires: ['b'] },
    { id: 'b', startup: { mode: 'optional', defaultEnabled: true }, requires: ['c'] },
    { id: 'c', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const p = previewStartupChange({ modules, intent: { b: 'off', c: 'off' }, changes: { a: 'on' } })
  assert.deepEqual([...p.consentNeeded].sort(), ['b', 'c'])
  const done = previewStartupChange({
    modules,
    intent: { b: 'off', c: 'off' },
    changes: { a: 'on' },
    consent: { b: 'on', c: 'on' },
  })
  assert.equal(done.needsConsent, false)
  assert.equal(byId(done.after, 'a').effective, true)
  assert.equal(byId(done.after, 'b').effective, true)
  assert.equal(byId(done.after, 'c').effective, true)
})

test('CR-11 预设排除的依赖不能靠开关意愿同意冒充已解决：列出 presetBlocked 且文案如实说明', () => {
  const modules: readonly StartupModule[] = [
    { id: 'a', startup: { mode: 'optional', defaultEnabled: false }, requires: ['b'] },
    { id: 'b', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const input = { modules, intent: { a: 'off' }, changes: { a: 'on' }, preset: { selected: ['a'], exempt: [] } } as const
  const p1 = previewStartupChange(input)
  assert.ok(p1.presetBlocked.includes('b'), `presetBlocked 应含 b：${JSON.stringify(p1)}`)
  assert.ok(p1.text.includes('预设'), p1.text)

  const p2 = previewStartupChange({ ...input, consent: { b: 'on' } })
  assert.equal(byId(p2.after, 'b').effective, false, '预设排除的 b 不会因 consent 打开')
  assert.ok(p2.presetBlocked.includes('b') || p2.unresolvedTargets.includes('a'))
  assert.ok(p2.text.includes('预设'), `同意后仍受预设限制的说明不能丢：${p2.text}`)
})

test('CR-12 必启受阻路径搜索线性可控：稠密多层依赖不会枚举指数级路径', () => {
  // 12 层，每层 4 个节点互相全连下一层：朴素枚举路径数为 4^11 ≈ 4.2×10^6 以上。
  const modules: { id: string; startup?: ModuleStartup; requires?: string[] }[] = []
  modules.push({ id: 'r', startup: { mode: 'required' }, requires: ['m0_0', 'm0_1', 'm0_2', 'm0_3'] })
  for (let layer = 0; layer < 12; layer += 1) {
    for (let i = 0; i < 4; i += 1) {
      const next = layer === 11
        ? ['t']
        : [0, 1, 2, 3].map((k) => `m${layer + 1}_${k}`)
      modules.push({
        id: `m${layer}_${i}`,
        startup: { mode: 'optional', defaultEnabled: true },
        requires: next,
      })
    }
  }
  modules.push({ id: 't', startup: { mode: 'optional', defaultEnabled: true } })

  const started = Date.now()
  const p = previewStartupChange({ modules, intent: {}, changes: { t: 'off' } })
  const elapsed = Date.now() - started
  assert.equal(p.blocked, true)
  assert.equal(p.blockedPath[0], 'r')
  assert.equal(p.blockedPath[p.blockedPath.length - 1], 't')
  assert.ok(p.blockedPaths.length <= 4, `只保留每个必启源的最短路径，不存全部组合：${p.blockedPaths.length}`)
  assert.ok(elapsed < 2000, `路径搜索不应耗时过长（${elapsed}ms）`)
})

test('CR-13 必启模块原本已被其它依赖挡住时，仍保护通往它其它依赖的路径（r requires [a,b]，a 已关，禁关 b）', () => {
  const modules: readonly StartupModule[] = [
    { id: 'r', startup: { mode: 'required' }, requires: ['a', 'b'] },
    { id: 'a', startup: { mode: 'optional', defaultEnabled: true } },
    { id: 'b', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const p = previewStartupChange({ modules, intent: { a: 'off' }, changes: { b: 'off' } })
  assert.equal(p.blocked, true)
  assert.ok(p.text.includes('r → b'), p.text)
  assert.deepEqual(p.after, p.before)
})

test('CR-2 共享同一个 enabledBy 开关键的模块在预览中同步展开，不绕过必启链保护', () => {
  const modules: readonly StartupModule[] = [
    { id: 'r', startup: { mode: 'required' }, requires: ['d'] },
    { id: 'd', enabledBy: 'shared.enabled', startup: { mode: 'optional', defaultEnabled: true } },
    { id: 'x', enabledBy: 'shared.enabled', startup: { mode: 'optional', defaultEnabled: true } },
  ]
  const p = previewStartupChange({ modules, intent: {}, changes: { x: 'off' } })
  assert.equal(p.blocked, true, 'x 与 d 共用 shared.enabled，关 x 实际也关 d，须触发 r → d 保护')
  assert.ok(p.text.includes('r → d'), p.text)
})
