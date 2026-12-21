import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMPOSITION_CONFLICT_KINDS,
  COMPOSITION_CONFLICT_POLICIES,
  COMPOSITION_LIMITS,
  compositionLines,
  compositionPackIds,
  enabledCompositionPackIds,
  legacyComposition,
  parseComposition,
  resolveComposition,
  type CompositionDocument,
  type CompositionOverride,
  type PackClaims,
} from '../src/index.ts'

const valid: CompositionDocument = {
  formatVersion: 1,
  primary: 'pack-a',
  extensions: [
    { id: 'pack-b', enabled: true },
    { id: 'pack-c', enabled: false },
  ],
  overrides: [],
}

test('合法组合原样通过，并返回冻结副本', () => {
  const checked = parseComposition(valid)
  assert.equal(checked.ok, true)
  if (!checked.ok) return
  assert.deepEqual(checked.composition, valid)
  assert.equal(Object.isFrozen(checked.composition), true)
  assert.deepEqual(compositionPackIds(checked.composition), ['pack-a', 'pack-b', 'pack-c'])
  assert.deepEqual(enabledCompositionPackIds(checked.composition), ['pack-a', 'pack-b'])
})

test('旧 activePack 迁成单包组合：空串语义不变', () => {
  assert.deepEqual(legacyComposition('humanlike-default'), {
    formatVersion: 1,
    primary: 'humanlike-default',
    extensions: [],
    overrides: [],
  })
  assert.equal(legacyComposition('  ').primary, '')
  assert.deepEqual(enabledCompositionPackIds(legacyComposition('')), [])
})

test('同 id 双槽位（含停用扩展）一次报出，不静默去重', () => {
  const checked = parseComposition({
    formatVersion: 1,
    primary: 'pack-a',
    extensions: [
      { id: 'pack-a', enabled: false },
      { id: 'pack-b', enabled: true },
      { id: 'pack-b', enabled: true },
    ],
  })
  assert.equal(checked.ok, false)
  if (checked.ok) return
  assert.equal(checked.issues.filter((item) => item.code === 'C_DUP_PACK').length, 2)
})

test('非法 id、格式版本与超上限都拒绝', () => {
  const badId = parseComposition({ formatVersion: 1, primary: '../escape' })
  assert.equal(badId.ok, false)
  if (!badId.ok) assert.ok(badId.issues.some((item) => item.code === 'C_PACK_ID'))

  const badFormat = parseComposition({ formatVersion: 2, primary: '' })
  assert.equal(badFormat.ok, false)
  if (!badFormat.ok) assert.ok(badFormat.issues.some((item) => item.code === 'C_FORMAT'))

  const tooMany = parseComposition({
    formatVersion: 1,
    primary: 'p0',
    extensions: Array.from({ length: COMPOSITION_LIMITS.maxPacks }, (_, index) => ({
      id: `p${index + 1}`,
      enabled: true,
    })),
  })
  assert.equal(tooMany.ok, false)
  if (!tooMany.ok) assert.ok(tooMany.issues.some((item) => item.code === 'C_LIMIT'))
})

test('覆盖只接受可覆盖的类别，且必须绑定已声明的包与 semver 版本', () => {
  const notOverridable = parseComposition({
    formatVersion: 1,
    primary: 'pack-a',
    overrides: [{ kind: 'pack-id', key: 'pack-a', packId: 'pack-a', packVersion: '1.0.0', action: 'keep' }],
  })
  assert.equal(notOverridable.ok, false)
  if (!notOverridable.ok) assert.ok(notOverridable.issues.some((item) => item.code === 'C_OVERRIDE_KIND'))

  const badVersion = parseComposition({
    formatVersion: 1,
    primary: 'pack-a',
    overrides: [{ kind: 'module-id', key: 'm', packId: 'pack-a', packVersion: '1.0', action: 'keep' }],
  })
  assert.equal(badVersion.ok, false)
  if (!badVersion.ok) assert.ok(badVersion.issues.some((item) => item.code === 'C_OVERRIDE_VERSION'))

  const unknownPack = parseComposition(
    {
      formatVersion: 1,
      primary: 'pack-a',
      overrides: [{ kind: 'module-id', key: 'm', packId: 'pack-z', packVersion: '1.0.0', action: 'keep' }],
    },
    { knownPackIds: ['pack-a'] },
  )
  assert.equal(unknownPack.ok, false)
  if (!unknownPack.ok) assert.ok(unknownPack.issues.some((item) => item.code === 'C_OVERRIDE_UNKNOWN_PACK'))

  const duplicate = parseComposition({
    formatVersion: 1,
    primary: 'pack-a',
    overrides: [
      { kind: 'module-id', key: 'm', packId: 'pack-a', packVersion: '1.0.0', action: 'keep' },
      { kind: 'module-id', key: 'm', packId: 'pack-a', packVersion: '1.0.0', action: 'keep' },
    ],
  })
  assert.equal(duplicate.ok, false)
  if (!duplicate.ok) assert.ok(duplicate.issues.some((item) => item.code === 'C_OVERRIDE_DUP'))
})

test('冲突规则表覆盖全部七类，且都有说明', () => {
  assert.deepEqual([...COMPOSITION_CONFLICT_KINDS].sort(), Object.keys(COMPOSITION_CONFLICT_POLICIES).sort())
  for (const kind of COMPOSITION_CONFLICT_KINDS) {
    assert.notEqual(COMPOSITION_CONFLICT_POLICIES[kind].summary.trim(), '')
  }
})

const claims = (id: string, version: string, modules: PackClaims['modules']): PackClaims => ({
  id,
  version,
  modules,
})

test('包 id 重复：后来的槽位整个拒绝，先到的不受影响', () => {
  const resolution = resolveComposition([
    claims('pack-a', '1.0.0', [{ id: 'm1' }]),
    claims('pack-a', '2.0.0', [{ id: 'm2' }]),
    claims('pack-b', '1.0.0', [{ id: 'm3' }]),
  ])
  assert.deepEqual(
    resolution.packs.map((pack) => [pack.id, pack.version, pack.mounted]),
    [
      ['pack-a', '1.0.0', true],
      ['pack-a', '2.0.0', false],
      ['pack-b', '1.0.0', true],
    ],
  )
  assert.equal(resolution.conflicts.filter((item) => item.kind === 'pack-id').length, 0)
  assert.match(resolution.packs[1]?.reason ?? '', /只能出现一次/)
})

test('模块 id：先到先得，后到模块不挂载并给出说明', () => {
  const resolution = resolveComposition([
    claims('pack-a', '1.0.0', [{ id: 'shared', panelIds: ['panel-x'] }]),
    claims('pack-b', '1.0.0', [{ id: 'shared', panelIds: ['panel-y'] }]),
  ])
  assert.deepEqual(
    resolution.modules.map((item) => [item.packId, item.moduleId, item.keep]),
    [
      ['pack-a', 'shared', true],
      ['pack-b', 'shared', false],
    ],
  )
  const conflict = resolution.conflicts.find((item) => item.kind === 'module-id')
  assert.equal(conflict?.winner, 'pack-a')
  assert.deepEqual(conflict?.losers, ['pack-b'])
  // 被丢的模块不再参与面板裁决：panel-y 归 pack-b 的其它模块（这里没有），也不报冲突。
  assert.equal(resolution.conflicts.some((item) => item.kind === 'panel-id'), false)
})

test('模块 id：overrides 可以显式换胜者；版本变了就陈旧失效', () => {
  const packs = [
    claims('pack-a', '1.0.0', [{ id: 'shared' }]),
    claims('pack-b', '2.0.0', [{ id: 'shared' }]),
  ]
  const override: CompositionOverride = {
    kind: 'module-id',
    key: 'shared',
    packId: 'pack-b',
    packVersion: '2.0.0',
    action: 'keep',
  }
  const applied = resolveComposition(packs, [override])
  assert.equal(applied.modules.find((item) => item.packId === 'pack-b')?.keep, true)
  assert.equal(applied.modules.find((item) => item.packId === 'pack-a')?.keep, false)
  assert.equal(applied.overrides[0]?.status, 'applied')

  const stale = resolveComposition(
    [claims('pack-a', '1.0.0', [{ id: 'shared' }]), claims('pack-b', '3.0.0', [{ id: 'shared' }])],
    [override],
  )
  assert.equal(stale.overrides[0]?.status, 'stale')
  assert.match(stale.overrides[0]?.note ?? '', /重新预览并确认/)
  // 陈旧覆盖不生效：回到先到先得。
  assert.equal(stale.modules.find((item) => item.packId === 'pack-a')?.keep, true)
})

test('面板 id：先到先得，后到的模块不挂载', () => {
  const resolution = resolveComposition([
    claims('pack-a', '1.0.0', [{ id: 'a-mod', panelIds: ['memory'] }]),
    claims('pack-b', '1.0.0', [{ id: 'b-mod', panelIds: ['memory'] }]),
  ])
  assert.equal(resolution.modules.find((item) => item.packId === 'pack-b')?.keep, false)
  const conflict = resolution.conflicts.find((item) => item.kind === 'panel-id')
  assert.equal(conflict?.winner, 'pack-a')
  assert.match(resolution.modules.find((item) => item.packId === 'pack-b')?.reason ?? '', /面板 id memory/)
})

test('命名空间类只报告不丢模块：工具、事件、状态、提示词键', () => {
  const resolution = resolveComposition([
    claims('pack-a', '1.0.0', [
      {
        id: 'm1',
        toolIds: ['lookup'],
        eventNames: ['mood.changed'],
        stateNames: ['energy'],
        promptKeys: ['style'],
      },
    ]),
    claims('pack-b', '1.0.0', [
      {
        id: 'm2',
        toolIds: ['lookup'],
        eventNames: ['mood.changed'],
        stateNames: ['energy'],
        promptKeys: ['style'],
      },
    ]),
  ])
  assert.ok(resolution.modules.every((item) => item.keep))
  for (const kind of ['tool-id', 'event-name', 'state-name', 'prompt-key'] as const) {
    const conflict = resolution.conflicts.find((item) => item.kind === kind)
    assert.equal(conflict?.strategy, 'namespace', kind)
    assert.equal(conflict?.winner, 'namespace', kind)
  }
})

test('回执逐条说明挂载、冲突与覆盖状态', () => {
  const resolution = resolveComposition(
    [
      claims('pack-a', '1.0.0', [{ id: 'shared' }]),
      claims('pack-b', '2.0.0', [{ id: 'shared' }]),
      claims('pack-b', '2.0.0', [{ id: 'other' }]),
    ],
    [
      { kind: 'module-id', key: 'shared', packId: 'pack-b', packVersion: '1.0.0', action: 'keep' },
      { kind: 'module-id', key: 'none', packId: 'pack-a', packVersion: '1.0.0', action: 'keep' },
    ],
  )
  const text = compositionLines(resolution).join('\n')
  assert.match(text, /组合：挂载 pack-a@1\.0\.0、pack-b@2\.0\.0/)
  assert.match(text, /未挂载：pack-b/)
  assert.match(text, /冲突 module-id shared/)
  assert.match(text, /覆盖 module-id shared.*stale/)
  assert.match(text, /覆盖 module-id none.*unused/)
})

test('三个包撞同一个模块：同一条陈旧覆盖只记一次判定', () => {
  const override: CompositionOverride = {
    kind: 'module-id',
    key: 'shared',
    packId: 'pack-a',
    packVersion: '9.0.0',
    action: 'keep',
  }
  const resolution = resolveComposition(
    [
      claims('pack-a', '1.0.0', [{ id: 'shared' }]),
      claims('pack-b', '1.0.0', [{ id: 'shared' }]),
      claims('pack-c', '1.0.0', [{ id: 'shared' }]),
    ],
    [override],
  )
  assert.equal(resolution.overrides.length, 1, JSON.stringify(resolution.overrides))
  assert.equal(resolution.overrides[0]?.status, 'stale')
})
