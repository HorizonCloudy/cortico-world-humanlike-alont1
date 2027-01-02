import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { planTurn, requiresUnmetHint } from '../src/index.ts'
import type { InjectionChannel, ModuleManifest, TurnFacts } from '../src/index.ts'

const mod = (id: string, overrides: Partial<ModuleManifest> = {}): ModuleManifest => ({
  id,
  when: ['direct_request'],
  unless: [],
  inject: ['turn_event'],
  prompt: `modules/${id}/prompt.md`,
  tools: [],
  ...overrides,
})

const facts = (triggers: string[], extra: Partial<TurnFacts> = {}): TurnFacts => ({
  triggers: new Set(triggers),
  ...extra,
})

test('when 命中挂载，未命中跳过', () => {
  const plan = planTurn([mod('a')], facts(['direct_request']))
  assert.deepEqual(plan.mounted.map((item) => item.id), ['a'])
  assert.deepEqual(plan.skipped, [])

  const missed = planTurn([mod('a')], facts(['quoted_only']))
  assert.deepEqual(missed.mounted, [])
  assert.deepEqual(missed.skipped, [{ id: 'a', reason: 'when_unmatched' }])
})

test('when 多项是 AND，unless 是任一命中即排除', () => {
  const and = mod('a', { when: ['direct_request', 'scene_group'] })
  assert.deepEqual(planTurn([and], facts(['direct_request'])).mounted, [])
  assert.deepEqual(planTurn([and], facts(['direct_request', 'scene_group'])).mounted.map((m) => m.id), ['a'])

  const excluded = mod('b', { unless: ['quoted_only', 'history_only'] })
  assert.deepEqual(planTurn([excluded], facts(['direct_request', 'history_only'])).skipped, [
    { id: 'b', reason: 'except_matched' },
  ])
})

test('always 恒真：when 里恒满足，unless 里恒排除', () => {
  assert.deepEqual(planTurn([mod('a', { when: ['always'] })], facts([])).mounted.map((m) => m.id), ['a'])
  assert.deepEqual(planTurn([mod('b', { unless: ['always'] })], facts(['direct_request'])).skipped, [
    { id: 'b', reason: 'except_matched' },
  ])
})

test('停用与未授权先于冲突处理', () => {
  const modules = [mod('a', { conflictGroup: 'g', priority: 1 }), mod('b', { conflictGroup: 'g', priority: 1 })]
  const plan = planTurn(modules, facts(['direct_request'], {
    disabledModules: new Set(['a']),
    unauthorizedModules: new Set(['b']),
  }))
  assert.deepEqual(plan.mounted, [])
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.skipped, [
    { id: 'a', reason: 'disabled' },
    { id: 'b', reason: 'unauthorized' },
  ])
})

test('同组同优先级冲突：整组不挂载并记录每项优先级', () => {
  const plan = planTurn(
    [mod('a', { conflictGroup: 'g', priority: 5 }), mod('b', { conflictGroup: 'g', priority: 5 })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted, [])
  assert.equal(plan.conflicts.length, 1)
  assert.equal(plan.conflicts[0]?.kind, 'tied_priority')
  assert.equal(plan.conflicts[0]?.priority, 5)
  assert.deepEqual(plan.conflicts[0]?.modules, [
    { id: 'a', priority: 5 },
    { id: 'b', priority: 5 },
  ])
  assert.deepEqual(plan.skipped, [
    { id: 'a', reason: 'conflict_lost' },
    { id: 'b', reason: 'conflict_lost' },
  ])
})

test('同组优先级缺失时整组停止挂载并记 null', () => {
  const plan = planTurn(
    [mod('a', { conflictGroup: 'g' }), mod('b', { conflictGroup: 'g', priority: 9 })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted, [])
  assert.equal(plan.conflicts[0]?.kind, 'missing_priority')
  assert.equal(plan.conflicts[0]?.priority, null)
  assert.deepEqual(plan.conflicts[0]?.modules, [
    { id: 'a', priority: null },
    { id: 'b', priority: 9 },
  ])
})

test('同组不同优先级：高者挂载，低者让位', () => {
  const plan = planTurn(
    [mod('a', { conflictGroup: 'g', priority: 1 }), mod('b', { conflictGroup: 'g', priority: 9 })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted.map((item) => item.id), ['b'])
  assert.deepEqual(plan.skipped, [{ id: 'a', reason: 'conflict_lost' }])
  assert.deepEqual(plan.conflicts, [])
})

test('不同冲突组各自挂载', () => {
  const plan = planTurn(
    [mod('a', { conflictGroup: 'g1', priority: 1 }), mod('b', { conflictGroup: 'g2', priority: 1 })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted.map((item) => item.id).sort(), ['a', 'b'])
})

test('无工具的相同提示词按优先级保留高者并合并通道', () => {
  const plan = planTurn(
    [
      mod('low', { conflictGroup: 'g1', priority: 1, prompt: 'shared.md', inject: ['static_prefix'] }),
      mod('high', { conflictGroup: 'g2', priority: 9, prompt: 'shared.md', inject: ['turn_event'] }),
    ],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted.map((item) => item.id), ['high'])
  assert.deepEqual(plan.mounted[0]?.channels, ['turn_event', 'static_prefix'])
  assert.deepEqual(plan.skipped, [{ id: 'low', reason: 'duplicate_prompt' }])
})

test('绑定了工具的相同提示词不去重', () => {
  const plan = planTurn(
    [
      mod('a', { prompt: 'shared.md', tools: [{ id: 'ta', implementation: 'builtin.x', permissions: [], callers: ['model'] }] }),
      mod('b', { prompt: 'shared.md', tools: [{ id: 'tb', implementation: 'builtin.x', permissions: [], callers: ['model'] }] }),
    ],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted.map((item) => item.id).sort(), ['a', 'b'])
  assert.deepEqual(plan.skipped, [])
})

test('只有仅流程工具的模块按纯提示词模块处理：相同提示词仍按优先级去重', () => {
  const plan = planTurn(
    [
      mod('low', { conflictGroup: 'g1', priority: 1, prompt: 'shared.md', tools: [{ id: 'ta', implementation: 'builtin.x', permissions: [], callers: ['flow'] }] }),
      mod('high', { conflictGroup: 'g2', priority: 9, prompt: 'shared.md', tools: [{ id: 'tb', implementation: 'builtin.x', permissions: [], callers: ['flow'] }] }),
    ],
    facts(['direct_request']),
  )
  // 两个模块在模型视角下都没有可见工具：按纯提示词模块去重，只留优先级高的一份。
  assert.deepEqual(plan.mounted.map((item) => item.id), ['high'])
  assert.deepEqual(plan.skipped, [{ id: 'low', reason: 'duplicate_prompt' }])
})

test('提示词去重摘掉被依赖模块后，依赖它的模块也摘除（requires_unmet）', () => {
  const plan = planTurn(
    [
      mod('other', { prompt: 'shared.md', priority: 9 }),
      mod('base', { prompt: 'shared.md', priority: 1, tools: [{ id: 'tb', implementation: 'builtin.x', permissions: [], callers: ['flow'] }] }),
      mod('dependent', { requires: ['base'], tools: [{ id: 'td', implementation: 'builtin.x', permissions: [], callers: ['model'] }] }),
    ],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted.map((item) => item.id), ['other'])
  assert.deepEqual(plan.skipped, [
    { id: 'base', reason: 'duplicate_prompt' },
    { id: 'dependent', reason: 'requires_unmet', missing: ['base'] },
  ])
})

test('未知触发词（when 与 unless）让模块失败并记录', () => {
  assert.deepEqual(planTurn([mod('a', { when: ['invented'] })], facts(['invented'])).skipped, [
    { id: 'a', reason: 'unknown_trigger' },
  ])
  assert.deepEqual(planTurn([mod('b', { unless: ['invented'] })], facts(['direct_request'])).skipped, [
    { id: 'b', reason: 'unknown_trigger' },
  ])
})

test('未知注入通道让模块失败并记录', () => {
  const bogus = mod('a', { inject: ['bogus' as InjectionChannel] })
  assert.deepEqual(planTurn([bogus], facts(['direct_request'])).skipped, [
    { id: 'a', reason: 'unknown_channel' },
  ])
})

test('注入通道原样返回，多模块结果确定', () => {
  const modules = [
    mod('z', { conflictGroup: 'g', priority: 1 }),
    mod('a', { prompt: 'p.md', inject: ['static_prefix'] }),
    mod('m', { conflictGroup: 'g', priority: 1 }),
    mod('b', { when: ['always'] }),
  ]
  const first = planTurn(modules, facts(['direct_request']))
  const second = planTurn(modules, facts(['direct_request']))
  assert.deepEqual(first, second)
  assert.deepEqual(first.mounted.find((item) => item.id === 'a')?.channels, ['static_prefix'])
  assert.equal(first.conflicts.length, 1)
})

test('挂载按优先级降序、同优先级按 id 码点排序', () => {
  const plan = planTurn(
    [mod('z', { priority: 1 }), mod('a', { priority: 5 }), mod('m', { priority: 1 })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted.map((item) => item.id), ['a', 'm', 'z'])
})

test('skipped 按模块声明顺序返回', () => {
  const plan = planTurn(
    [mod('z', { conflictGroup: 'g', priority: 1 }), mod('a', { conflictGroup: 'g', priority: 1 }), mod('x', { when: ['quoted_only'] })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.skipped, [
    { id: 'z', reason: 'conflict_lost' },
    { id: 'a', reason: 'conflict_lost' },
    { id: 'x', reason: 'when_unmatched' },
  ])
})

test('when 布尔树：all / any / none 可嵌套，空数组按数学语义', () => {
  const node = mod('n', {
    when: {
      all: [{ any: ['direct_request', 'scene_group'] }, { none: ['quoted_only'] }],
      any: [],
      none: [],
    },
  })
  // any: [] 恒假 → 整棵不命中。
  assert.deepEqual(planTurn([node], facts(['direct_request'])).skipped, [
    { id: 'n', reason: 'when_unmatched' },
  ])

  const alt = mod('n', {
    when: { all: [{ any: ['direct_request', 'scene_group'] }, { none: ['quoted_only'] }] },
  })
  assert.deepEqual(planTurn([alt], facts(['scene_group'])).mounted.map((m) => m.id), ['n'])
  assert.deepEqual(planTurn([alt], facts(['scene_group', 'quoted_only'])).mounted, [])

  // all: [] 与 none: [] 都是恒真；any: [] 恒假。
  assert.deepEqual(planTurn([mod('t', { when: { all: [], none: [] } })], facts([])).mounted.map((m) => m.id), ['t'])
  assert.deepEqual(planTurn([mod('f', { when: { any: [] } })], facts(['direct_request'])).mounted, [])
})

test('when 布尔树：未知原子词让模块按 unknown_trigger 跳过', () => {
  const module = mod('u', { when: { any: ['direct_request', 'invented'] } })
  assert.deepEqual(planTurn([module], facts(['direct_request'])).skipped, [
    { id: 'u', reason: 'unknown_trigger' },
  ])
})

test('requires：依赖挂载才挂载；依赖缺失或冲突落选时跳过并记缺的 id', () => {
  const ok = planTurn([mod('base'), mod('top', { requires: ['base'] })], facts(['direct_request']))
  assert.deepEqual(ok.mounted.map((m) => m.id), ['base', 'top'])

  const missing = planTurn([mod('top', { requires: ['base'] })], facts(['direct_request']))
  assert.deepEqual(missing.mounted, [])
  assert.deepEqual(missing.skipped, [{ id: 'top', reason: 'requires_unmet', missing: ['base'] }])

  const conflicted = planTurn(
    [
      mod('base', { conflictGroup: 'g', priority: 1 }),
      mod('rival', { conflictGroup: 'g', priority: 2 }),
      mod('top', { requires: ['base'] }),
    ],
    facts(['direct_request']),
  )
  assert.deepEqual(conflicted.mounted.map((m) => m.id), ['rival'])
  assert.deepEqual(conflicted.skipped.find((item) => item.id === 'top'), {
    id: 'top',
    reason: 'requires_unmet',
    missing: ['base'],
  })
})

test('requires：传递依赖逐个摘除', () => {
  const plan = planTurn(
    [mod('a', { requires: ['b'] }), mod('b', { requires: ['c'] }), mod('c', { when: ['quoted_only'] })],
    facts(['direct_request']),
  )
  assert.deepEqual(plan.mounted, [])
  assert.deepEqual(plan.skipped, [
    { id: 'a', reason: 'requires_unmet', missing: ['b'] },
    { id: 'b', reason: 'requires_unmet', missing: ['c'] },
    { id: 'c', reason: 'when_unmatched' },
  ])
})

test('requires_unmet 的提示：同一句「暂时无法加载」加可执行的解决办法', () => {
  const plan = planTurn([mod('top', { requires: ['base'] })], facts(['direct_request']))
  const skipped = plan.skipped.find((item) => item.id === 'top')
  assert.deepEqual(skipped, { id: 'top', reason: 'requires_unmet', missing: ['base'] })
  const hint = requiresUnmetHint('top', skipped?.missing ?? [])
  assert.match(hint, /模块 top 暂时无法加载/)
  assert.match(hint, /缺少依赖 base/)
  assert.match(hint, /解决办法/)
  assert.match(hint, /启用并授权 base/)
  assert.match(hint, /停用它/)
})

test('规划层是纯模块：只 import 相对路径，不碰 node 与 yaml', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/plan.ts', import.meta.url)), 'utf8')
  const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1] ?? '')
  assert.ok(imports.length > 0)
  assert.ok(imports.every((spec) => spec.startsWith('./')))
  assert.equal(imports.includes('yaml'), false)
  assert.equal(/node:/.test(source), false)
})
