/**
 * 数据作用域的表驱动测试：五词组合、正规格式往返、判定顺序、派生交集与导出清单。
 *
 * 每条用例只断言外部行为（合法/拒绝/规则名/范围），不碰内部实现。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SCOPE_EXPORT_FORMAT,
  buildScopeExportManifest,
  decideScope,
  effectiveSubject,
  formatScope,
  intersectScopes,
  isValidScope,
  parseScope,
  parseScopeExportManifest,
  parseScopeText,
  scopeProblems,
  scopeWithin,
} from '../src/index.ts'
import type { ScopeDecisionFacts, ScopeDescriptor } from '../src/index.ts'

const PACK = 'humanlike-memory'

const SCOPE = (text: string): ScopeDescriptor => {
  const parsed = parseScopeText(text)
  assert.equal(parsed.ok, true, `${text} 应能解析`)
  return parsed.ok ? parsed.scope : { pack: PACK }
}

/* ── 组合规则 ─────────────────────────────────────────────────── */

test('五词组合：合法形状与非法形状', () => {
  const cases: ReadonlyArray<readonly [string, ScopeDescriptor, boolean, RegExp?]> = [
    ['pack 单独', { pack: PACK }, true],
    ['群位置', { pack: PACK, location: { kind: 'group', id: 'g1' } }, true],
    ['群 + 人', { pack: PACK, location: { kind: 'group', id: 'g1' }, subject: 'p1' }, true],
    [
      '私聊 + 同一人',
      { pack: PACK, location: { kind: 'private', id: 'p1' }, subject: 'p1' },
      true,
    ],
    [
      '私聊 + 另一人',
      { pack: PACK, location: { kind: 'private', id: 'p1' }, subject: 'p2' },
      false,
      /同一个人/,
    ],
    ['会话叶子', { pack: PACK, session: 's1' }, true],
    ['会话 + 人', { pack: PACK, session: 's1', subject: 'p1' }, true],
    ['person 单独（谈话面）', { pack: PACK, subject: 'p1' }, false, /管理面/],
    ['pack 为空', { pack: '' }, false, /pack/],
    ['位置 id 带斜杠', { pack: PACK, location: { kind: 'group', id: 'a/b' } }, false, /location/],
    ['会话 id 带空白', { pack: PACK, session: 'a b' }, false, /session/],
  ]
  for (const [name, scope, want, reason] of cases) {
    const problems = scopeProblems(scope, { plane: 'conversation' })
    assert.equal(problems.length === 0, want, `${name}: ${problems.join('；')}`)
    if (reason !== undefined) assert.match(problems.join('；'), reason)
  }
  assert.equal(isValidScope({ pack: PACK, subject: 'p1' }, { plane: 'management' }), true)
})

test('正规格式：格式化与解析往返，未知/重复段一律拒绝', () => {
  const cases: ReadonlyArray<readonly [ScopeDescriptor, string]> = [
    [{ pack: PACK }, 'pack:humanlike-memory'],
    [
      { pack: PACK, location: { kind: 'group', id: 'g1' } },
      'pack:humanlike-memory/group:g1',
    ],
    [
      { pack: PACK, location: { kind: 'private', id: 'p1' }, session: 's1', subject: 'p1' },
      'pack:humanlike-memory/private:p1/session:s1/subject:p1',
    ],
  ]
  for (const [scope, text] of cases) {
    assert.equal(formatScope(scope), text)
    const parsed = parseScopeText(text)
    assert.equal(parsed.ok, true)
    if (parsed.ok) assert.deepEqual(parsed.scope, scope)
  }
  const bad: ReadonlyArray<readonly [string, RegExp]> = [
    ['', /空/],
    ['pack:', /id 不合法/],
    ['group:g1', /缺少 pack/],
    ['pack:a/pack:b', /重复/],
    ['pack:a/group:g/private:p', /重复/],
    ['pack:a/weird:x', /未知/],
    ['pack:a/session:s/session:t', /重复/],
    ['pack:a/private:p/subject:q', /同一个人/],
    ['pack:a/nope', /前缀/],
  ]
  for (const [text, reason] of bad) {
    const parsed = parseScopeText(text)
    assert.equal(parsed.ok, false, `${text} 应被拒绝`)
    if (!parsed.ok) assert.match(parsed.reason, reason)
  }
  // 对象形状：未知字段拒绝，不是静默忽略。
  const object = parseScope({ pack: PACK, location: { kind: 'group', id: 'g1' }, extra: 1 })
  assert.equal(object.ok, false)
  if (!object.ok) assert.match(object.reason, /extra/)
})

/* ── 判定 ─────────────────────────────────────────────────────── */

const facts = (over: Partial<ScopeDecisionFacts> = {}): ScopeDecisionFacts => ({
  action: 'read',
  now: 1_000_000,
  speakers: new Set(['p1']),
  ...over,
})

const ruleOf = (data: ScopeDescriptor, request: ScopeDescriptor, f: ScopeDecisionFacts): string => {
  const decision = decideScope(data, request, f)
  return decision.allowed ? 'allow' : decision.rule
}

test('判定：同一位置/会话/主体放行，跨位置/跨人/跨包拒绝', () => {
  const group = SCOPE('pack:humanlike-memory/group:g1/session:s1')
  const cases: ReadonlyArray<readonly [string, ScopeDescriptor, ScopeDescriptor, ScopeDecisionFacts, string]> = [
    [
      '同群同会话群级数据',
      SCOPE('pack:humanlike-memory/group:g1'),
      group,
      facts(),
      'allow',
    ],
    [
      '同群不同会话的叶子数据',
      SCOPE('pack:humanlike-memory/group:g1/session:s2'),
      group,
      facts(),
      'location',
    ],
    [
      '群 G 的数据拿到群 H',
      SCOPE('pack:humanlike-memory/group:g2'),
      group,
      facts(),
      'location',
    ],
    [
      '私聊数据拿到群里',
      SCOPE('pack:humanlike-memory/private:p1'),
      group,
      facts(),
      'location',
    ],
    [
      '同一个人的另一个私聊会话（位置级数据）',
      SCOPE('pack:humanlike-memory/private:p1'),
      SCOPE('pack:humanlike-memory/private:p1/session:s9'),
      facts(),
      'allow',
    ],
    [
      '同一个人的另一个私聊会话（叶子数据）',
      SCOPE('pack:humanlike-memory/private:p1/session:s2'),
      SCOPE('pack:humanlike-memory/private:p1/session:s9'),
      facts(),
      'location',
    ],
    [
      'P 的数据给 Q',
      SCOPE('pack:humanlike-memory/group:g1/subject:p1'),
      SCOPE('pack:humanlike-memory/group:g1/subject:p2'),
      facts({ speakers: new Set(['p2']) }),
      'subject',
    ],
    [
      '数据主体不是当前发言人',
      SCOPE('pack:humanlike-memory/group:g1/subject:p2'),
      group,
      facts(),
      'subject',
    ],
    [
      '别的包',
      SCOPE('pack:humanlike-social/group:g1'),
      group,
      facts(),
      'pack',
    ],
    [
      '请求只有会话、数据带位置',
      SCOPE('pack:humanlike-memory/group:g1'),
      SCOPE('pack:humanlike-memory/session:s1'),
      facts(),
      'location',
    ],
    [
      '请求什么都没有（谈话面）',
      SCOPE('pack:humanlike-memory'),
      SCOPE('pack:humanlike-memory'),
      facts(),
      'location',
    ],
    [
      '管理面包级',
      SCOPE('pack:humanlike-memory/group:g1'),
      SCOPE('pack:humanlike-memory'),
      facts({ plane: 'management' }),
      'allow',
    ],
  ]
  for (const [name, data, request, f, want] of cases) {
    assert.equal(ruleOf(data, request, f), want, name)
  }
})

test('判定：工作场景只允许群级、无 subject', () => {
  const work = facts({ workScene: true })
  const cases: ReadonlyArray<readonly [string, ScopeDescriptor, ScopeDescriptor, string]> = [
    ['群级', SCOPE('pack:p/group:g1'), SCOPE('pack:p/group:g1/session:s1'), 'allow'],
    ['群级带主体', SCOPE('pack:p/group:g1/subject:p1'), SCOPE('pack:p/group:g1'), 'work'],
    ['私聊位置', SCOPE('pack:p/private:p1'), SCOPE('pack:p/private:p1'), 'work'],
    // 请求里带当前发言人只是谈话事实，不因此拒绝群级数据。
    ['请求带主体但数据是群级', SCOPE('pack:p/group:g1'), SCOPE('pack:p/group:g1/subject:p1'), 'allow'],
    // 私聊请求在数据之前就被挡住：不留「先看位置再看数据」的空子。
    ['请求是私聊位置', SCOPE('pack:p/group:g1'), SCOPE('pack:p/private:p1'), 'location'],
  ]
  for (const [name, data, request, want] of cases) {
    assert.equal(ruleOf(data, request, work), want, name)
  }
})

test('判定：保留期与墓碑先于其它规则，写不受保留期限制', () => {
  const data = SCOPE('pack:p/group:g1')
  const request = SCOPE('pack:p/group:g1')
  const old = facts({ dataAt: 0, retentionDays: 1, now: 10 * 86_400_000 })
  assert.equal(ruleOf(data, request, old), 'retention')
  // 包不同也先报保留期：顺序是契约。
  assert.equal(ruleOf(data, SCOPE('pack:q/group:g1'), old), 'retention')
  assert.equal(ruleOf(data, request, { ...old, action: 'write' }), 'allow')
  assert.equal(ruleOf(data, request, facts({ tombstoned: true })), 'tombstone')
  assert.equal(ruleOf(data, request, facts({ tombstoned: true, action: 'write' })), 'tombstone')
})

test('判定：场景只收窄读与导出', () => {
  const group = SCOPE('pack:p/group:g1')
  const priv = SCOPE('pack:p/private:p1')
  assert.equal(ruleOf(group, group, facts({ scene: 'quiet' })), 'scene')
  assert.equal(ruleOf(group, group, facts({ scene: 'private' })), 'scene')
  assert.equal(ruleOf(priv, priv, facts({ scene: 'group' })), 'scene')
  assert.equal(ruleOf(priv, priv, facts({ scene: 'private' })), 'allow')
  assert.equal(ruleOf(priv, priv, facts({ scene: 'private', workScene: true })), 'work')
  // 写/删不被场景拦。
  assert.equal(ruleOf(group, group, facts({ scene: 'quiet', action: 'delete' })), 'allow')
})

test('判定：无发言人时按主体 fail-closed，不猜', () => {
  const data = SCOPE('pack:p/private:p1')
  assert.equal(ruleOf(data, data, facts({ speakers: new Set() })), 'subject')
  // private 位置隐含主体：字段没写也算 p1。
  assert.equal(effectiveSubject(data), 'p1')
  assert.equal(ruleOf(data, data, facts()), 'allow')
})

/* ── 派生交集 ─────────────────────────────────────────────────── */

test('派生范围：交集只收窄，冲突不挑一个', () => {
  const a = { source: 'memory', scope: SCOPE('pack:p/group:g1') }
  const b = { source: 'review', scope: SCOPE('pack:p/group:g1/subject:p1') }
  const merged = intersectScopes([a, b])
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(formatScope(merged.scope), 'pack:p/group:g1/subject:p1')
    assert.deepEqual(merged.sources.map((item) => item.source), ['memory', 'review'])
  }
  for (const [name, inputs] of [
    ['包不同', [a, { source: 'x', scope: SCOPE('pack:q/group:g1') }]],
    ['位置不同', [a, { source: 'x', scope: SCOPE('pack:p/group:g2') }]],
    ['会话不同', [{ source: 'x', scope: SCOPE('pack:p/session:s1') }, { source: 'y', scope: SCOPE('pack:p/session:s2') }]],
    ['主体不同', [{ source: 'x', scope: SCOPE('pack:p/subject:p1') }, { source: 'y', scope: SCOPE('pack:p/subject:p2') }]],
  ] as const) {
    const result = intersectScopes(inputs as never)
    assert.equal(result.ok, false, `${name} 应冲突`)
  }
  assert.equal(intersectScopes([]).ok, false)
})

test('scopeWithin：收窄算覆盖，放宽不算', () => {
  const outer = SCOPE('pack:p/group:g1/subject:p1')
  const cases: ReadonlyArray<readonly [ScopeDescriptor, boolean]> = [
    [SCOPE('pack:p/group:g1/subject:p1/session:s1'), true],
    [SCOPE('pack:p/group:g1/subject:p1'), true],
    [SCOPE('pack:p/group:g1'), false],
    [SCOPE('pack:p/group:g2/subject:p1'), false],
    [SCOPE('pack:p/subject:p1'), false],
    [SCOPE('pack:q/group:g1/subject:p1'), false],
  ]
  for (const [inner, want] of cases) {
    assert.equal(scopeWithin(inner, outer), want, formatScope(inner))
  }
})

/* ── 导出清单 ─────────────────────────────────────────────────── */

test('导出清单：默认当前范围，段不得变宽，操作者包必须一致', () => {
  const scope = SCOPE('pack:p/group:g1/subject:p1')
  const good = buildScopeExportManifest({
    now: Date.parse('2026-12-20T00:00:00Z'),
    operator: 'p1',
    operatorPack: 'p',
    scope,
    sections: [
      { name: 'records', scope: SCOPE('pack:p/group:g1/subject:p1'), count: 3 },
      { name: 'review', scope: SCOPE('pack:p/group:g1/subject:p1/session:s1'), count: 1 },
    ],
  })
  assert.equal(good.ok, true)
  if (good.ok) {
    assert.equal(good.manifest.format, SCOPE_EXPORT_FORMAT)
    const round = parseScopeExportManifest(good.manifest)
    assert.equal(round.ok, true)
  }
  const cases: ReadonlyArray<readonly [string, Parameters<typeof buildScopeExportManifest>[0]]> = [
    [
      '段比上限宽（少了主体）',
      { now: 0, operator: 'p1', operatorPack: 'p', scope, sections: [{ name: 'x', scope: SCOPE('pack:p/group:g1'), count: 1 }] },
    ],
    [
      '段是别的位置',
      { now: 0, operator: 'p1', operatorPack: 'p', scope, sections: [{ name: 'x', scope: SCOPE('pack:p/group:g2/subject:p1'), count: 1 }] },
    ],
    [
      '操作者包不同',
      { now: 0, operator: 'p1', operatorPack: 'q', scope, sections: [] },
    ],
    [
      '段名重复',
      {
        now: 0,
        operator: 'p1',
        operatorPack: 'p',
        scope,
        sections: [
          { name: 'x', scope, count: 1 },
          { name: 'x', scope, count: 2 },
        ],
      },
    ],
    [
      '条数是负数',
      { now: 0, operator: 'p1', operatorPack: 'p', scope, sections: [{ name: 'x', scope, count: -1 }] },
    ],
  ]
  for (const [name, input] of cases) {
    assert.equal(buildScopeExportManifest(input).ok, false, name)
  }
  // 解析也核同一条：手工改宽的清单读不回来。
  assert.equal(
    parseScopeExportManifest({
      format: SCOPE_EXPORT_FORMAT,
      version: 1,
      exportedAt: '2026-12-20T00:00:00.000Z',
      operator: 'p1',
      operatorPack: 'p',
      scope,
      sections: [{ name: 'x', scope: SCOPE('pack:p/group:g1'), count: 1 }],
    }).ok,
    false,
  )
})
