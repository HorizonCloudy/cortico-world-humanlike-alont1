/**
 * 壳侧作用域归一化与记忆可见性（#48）：
 * - senderKey 前缀只是产生方约定：解析失败回退成仅 session、无 subject；
 * - 旧口径映射：未知口径不猜；
 * - 记忆按五词模型判定：跨会话、群聊、工作场景、同人两会话、同会话两人、包隔离、保留期。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { decideScope } from 'humanlike-playbook-schema';
import {
  conversationScopeFacts,
  legacyScopeOf,
  scopeKeyOf,
  uniqueLocationOf,
} from '../src/scope.ts';
import {
  canTouch,
  inMemoryScope,
  memoryScopeOf,
  personCentroid,
  recordScopeOf,
  type MemoryScope,
} from '../src/implementations/memory/scope.ts';
import { newMemoryRecord, type MemoryRecord } from '../src/implementations/memory/store.ts';
import { ScopedState } from '../src/scoped-state.ts';
import type { ImplementationState } from '../src/state.ts';

const NOW = Date.parse('2026-12-20T00:00:00Z');

test('当轮归一化：唯一位置才认，多个/未知/空 id 一律不猜', () => {
  const base = { pack: 'p', sessionId: 'sess-1', speakerIds: new Set(['u-a']) };
  const cases: Array<[string, Set<string>, string]> = [
    ['一个群键', new Set(['group:g1']), 'pack:p/group:g1/session:sess-1/subject:u-a'],
    ['一个私聊键', new Set(['private:u-a']), 'pack:p/private:u-a/session:sess-1/subject:u-a'],
    ['两个群键', new Set(['group:g1', 'group:g2']), 'pack:p/session:sess-1/subject:u-a'],
    ['群 + 私聊', new Set(['group:g1', 'private:u-a']), 'pack:p/session:sess-1/subject:u-a'],
    ['未知前缀', new Set(['channel:x']), 'pack:p/session:sess-1/subject:u-a'],
    ['空 id', new Set(['group:']), 'pack:p/session:sess-1/subject:u-a'],
  ];
  for (const [name, senderKeys, want] of cases) {
    const facts = conversationScopeFacts({ ...base, senderKeys });
    assert.equal(scopeKeyOf(facts.scope), want, name);
  }
  // 私聊通道与发言人冲突：两个都不取，只留 session。
  const conflict = conversationScopeFacts({
    ...base,
    senderKeys: new Set(['private:u-b']),
  });
  assert.equal(scopeKeyOf(conflict.scope), 'pack:p/session:sess-1');
  assert.ok(conflict.notes.length > 0);
  // 多个发言人不猜主体。
  const many = conversationScopeFacts({
    pack: 'p',
    sessionId: 'sess-1',
    senderKeys: new Set(['group:g1']),
    speakerIds: new Set(['u-a', 'u-b']),
  });
  assert.equal(many.scope.subject, undefined);
  // 工作场景只是收窄事实，不改范围本身。
  const work = conversationScopeFacts({
    ...base,
    senderKeys: new Set(['group:g1']),
    triggers: new Set(['scene_work']),
  });
  assert.equal(work.work, true);
  // 没有会话上下文时不凭空造 session。
  const noSession = conversationScopeFacts({
    pack: 'p',
    senderKeys: new Set(['group:g1']),
    speakerIds: new Set(['u-a']),
  });
  assert.equal(noSession.scope.session, undefined);
  assert.deepEqual(uniqueLocationOf(new Set(['group:g1'])), { kind: 'group', id: 'g1' });
});

test('旧口径映射：已知键映射位置，未知键只留 session，不猜', () => {
  const cases: Array<[string, Parameters<typeof legacyScopeOf>[0], string]> = [
    ['群级字段', { pack: 'p', sessionKey: 'group:g1' }, 'pack:p/group:g1'],
    [
      '群里的某人',
      { pack: 'p', sessionKey: 'group:g1', personId: 'u-a' },
      'pack:p/group:g1/subject:u-a',
    ],
    [
      '私聊同一人',
      { pack: 'p', sessionKey: 'private:u-a', personId: 'u-a' },
      'pack:p/private:u-a/subject:u-a',
    ],
    [
      '私聊身份冲突：保留主体、丢掉位置',
      { pack: 'p', sessionKey: 'private:u-a', personId: 'u-b' },
      'pack:p/subject:u-b',
    ],
    [
      '未知口径：只留 session',
      { pack: 'p', sessionKey: 'mystery-key', personId: 'u-a', groupId: undefined },
      'pack:p/session:mystery-key',
    ],
    [
      '空谈话键：用显式会话兜底',
      { pack: 'p', sessionKey: '', fallbackSession: 'sess-1' },
      'pack:p/session:sess-1',
    ],
  ];
  for (const [name, input, want] of cases) {
    assert.equal(scopeKeyOf(legacyScopeOf(input)), want, name);
  }
});

const record = (
  id: string,
  text: string,
  over: Partial<MemoryRecord> = {},
): MemoryRecord => ({
  ...newMemoryRecord({
    id,
    text,
    at: NOW,
    sessionKey: 'private:u-a',
    ...over,
  }),
  ...over,
});

const privateA = (over: Partial<MemoryRecord> = {}): MemoryRecord =>
  record('m1', 'A 的私聊往事', {
    sessionKey: 'private:u-a',
    personId: 'u-a',
    scope: { location: { kind: 'private', id: 'u-a' }, subject: 'u-a' },
    ...over,
  });

const groupLevel = (over: Partial<MemoryRecord> = {}): MemoryRecord =>
  record('m2', '群级往事', {
    sessionKey: 'group:g1',
    groupId: 'group:g1',
    scope: { location: { kind: 'group', id: 'g1' } },
    ...over,
  });

const groupPerson = (person: string, over: Partial<MemoryRecord> = {}): MemoryRecord =>
  record(`m-${person}`, `${person} 在群里的往事`, {
    sessionKey: 'group:g1',
    groupId: 'group:g1',
    personId: person,
    scope: { location: { kind: 'group', id: 'g1' }, subject: person },
    ...over,
  });

const privateScope = (sessionId: string, person = 'u-a'): MemoryScope =>
  memoryScopeOf(`private:${person}`, new Set([`private:${person}`]), new Set([person]), false, {
    pack: 'p',
    now: NOW,
    sessionId,
  });

const groupScope = (sessionId: string, speakers: string[] = ['u-a']): MemoryScope =>
  memoryScopeOf('group:g1', new Set(['group:g1']), new Set(speakers), false, {
    pack: 'p',
    now: NOW,
    sessionId,
  });

test('可见性：同一人换会话仍可见，同一会话换人不可见', () => {
  const recordA = privateA();
  assert.equal(inMemoryScope(recordA, privateScope('sess-a1'), NOW), true);
  // 同一人、另一个私聊会话：私聊记忆属于人，跨会话可见。
  assert.equal(inMemoryScope(recordA, privateScope('sess-a2'), NOW), true);
  // 另一个人：不可见（同会话换人）。
  assert.equal(inMemoryScope(recordA, privateScope('sess-a1', 'u-b'), NOW), false);
  // 群聊里看不到私聊记录。
  assert.equal(inMemoryScope(recordA, groupScope('sess-g'), NOW), false);
});

test('可见性：群级对全群可见，某人的群记录只在该群且本人发言时可见', () => {
  assert.equal(inMemoryScope(groupLevel(), groupScope('sess-g1'), NOW), true);
  assert.equal(inMemoryScope(groupLevel(), groupScope('sess-g2'), NOW), true);
  // 别的群：请求位置不同。
  const otherGroup = memoryScopeOf('group:g2', new Set(['group:g2']), new Set(['u-a']), false, {
    pack: 'p',
    now: NOW,
    sessionId: 'sess-g2',
  });
  assert.equal(inMemoryScope(groupLevel(), otherGroup, NOW), false);
  const personA = groupPerson('u-a');
  assert.equal(inMemoryScope(personA, groupScope('sess-g1', ['u-a']), NOW), true);
  // 同一会话换人：B 看不到 A 的群记录。
  assert.equal(inMemoryScope(personA, groupScope('sess-g1', ['u-b']), NOW), false);
});

test('可见期与删除判定：保留期外不可见，也不可删', () => {
  const old = privateA({ at: NOW - 200 * 86_400_000, lastRepeatAt: NOW - 200 * 86_400_000 });
  const scope = privateScope('sess-a1');
  assert.equal(inMemoryScope(old, scope, NOW), false);
  assert.equal(canTouch(old, scope, NOW), false);
});

test('工作场景：只给群级，无主体；私聊与按人记录一律不可见', () => {
  const workGroup = memoryScopeOf('group:g1', new Set(['group:g1']), new Set(['u-a']), true, {
    pack: 'p',
    now: NOW,
    sessionId: 'sess-g',
  });
  assert.equal(inMemoryScope(groupLevel(), workGroup, NOW), true);
  assert.equal(inMemoryScope(groupPerson('u-a'), workGroup, NOW), false);
  const workPrivate = memoryScopeOf('private:u-a', new Set(['private:u-a']), new Set(['u-a']), true, {
    pack: 'p',
    now: NOW,
    sessionId: 'sess-a',
  });
  assert.equal(inMemoryScope(privateA(), workPrivate, NOW), false);
});

test('包隔离：同一个范围标签换一个包就不再匹配', () => {
  // 记录本身的轴不带 pack（pack 是运行期补的根容器）；判定必须先比 pack。
  const dataInOtherPack = recordScopeOf(privateA(), 'other-pack');
  const decision = decideScope(dataInOtherPack, privateScope('sess-a1').request, {
    action: 'read',
    now: NOW,
    speakers: new Set(['u-a']),
  });
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.rule, 'pack');
  // 同包同范围放行。
  assert.equal(
    decideScope(recordScopeOf(privateA(), 'p'), privateScope('sess-a1').request, {
      action: 'read',
      now: NOW,
      speakers: new Set(['u-a']),
    }).allowed,
    true,
  );
});

test('会话局部数据：只在自己的会话里可见', () => {
  const local = record('m3', '只在 sess-x 里', { scope: { session: 'sess-x' } });
  const inX = memoryScopeOf('sess-x', new Set(), new Set(['u-a']), false, {
    pack: 'p',
    now: NOW,
    sessionId: 'sess-x',
  });
  const inY = memoryScopeOf('sess-y', new Set(), new Set(['u-a']), false, {
    pack: 'p',
    now: NOW,
    sessionId: 'sess-y',
  });
  assert.equal(inMemoryScope(local, inX, NOW), true);
  assert.equal(inMemoryScope(local, inY, NOW), false);
});

test('抑制表：被删除的正文即使还在档案里也不可见', () => {
  const scope: MemoryScope = {
    ...privateScope('sess-a1'),
    dataPlane: {
      packId: 'p',
      operator: 'u-a',
      decide: (_request, data, action, extra) => {
        const suppressed = extra?.tombstone?.id === 'm1';
        if (suppressed) return { allowed: false, rule: 'tombstone', reason: '已删除' };
        return { allowed: true };
      },
      suppression: {
        isSuppressed: (target) => target.id === 'm1',
        restoreGate: () => ({ ok: true }),
      },
    },
  };
  assert.equal(inMemoryScope(privateA(), scope, NOW), false);
});

test('记录范围：新记录用显式轴，旧记录按旧字段映射', () => {
  assert.equal(
    scopeKeyOf(recordScopeOf(privateA(), 'p')),
    'pack:p/private:u-a/subject:u-a',
  );
  const legacy = record('m9', '旧记录', { sessionKey: 'group:g1', groupId: 'group:g1' });
  assert.equal(scopeKeyOf(recordScopeOf(legacy, 'p')), 'pack:p/group:g1');
  const unknown = record('m10', '旧记录', { sessionKey: 'mystery', personId: 'u-a' });
  assert.equal(scopeKeyOf(recordScopeOf(unknown, 'p')), 'pack:p/session:mystery');
});

test('派生数据不变宽：关系质心只用当前范围里的按人记录', () => {  const a1 = privateA();
  const a2 = privateA({ id: 'm2', at: NOW - 1000 });
  const b = record('m3', 'B 的私聊往事', {
    sessionKey: 'private:u-b',
    personId: 'u-b',
    scope: { location: { kind: 'private', id: 'u-b' }, subject: 'u-b' },
  });
  const data = {
    version: 2 as const,
    modelId: 'x',
    dim: a1.vector.length,
    nextId: 4,
    records: [a1, a2, b],
    tombstones: [],
    people: {},
    edges: {},
    snapshots: [],
    review: [],
    nextReviewId: 1,
  };
  const centroid = personCentroid(data, privateScope('sess-a1'), NOW);
  assert.ok(centroid !== undefined);
  // B 的记录不参与：质心等于 A 的两条记录的归一化平均。
  const expected = a1.vector.map((value, index) => value + a2.vector[index]!);
  const norm = Math.sqrt(expected.reduce((sum, value) => sum + value * value, 0));
  for (let i = 0; i < centroid.length; i += 1) {
    assert.ok(Math.abs(centroid[i]! - expected[i]! / norm) < 1e-9);
  }
});

test('ScopedState：声明的状态按范围读写，未声明的原样透传', () => {
  const data = new Map<string, unknown>();
  const state: ImplementationState = {
    read: (name) => data.get(name),
    write: (name, value) => {
      data.set(name, value);
    },
    remove: (name) => {
      data.delete(name);
    },
  };
  const request = privateScope('sess-a1').request;
  const decide = (
    dataScope: Parameters<typeof decideScope>[0],
    action: 'read' | 'write' | 'delete' | 'export',
  ) => decideScope(dataScope, request, { action, now: NOW, speakers: new Set(['u-a']) });
  const scoped = new ScopedState({
    state,
    request,
    decide,
    declared: new Set(['marker']),
  });
  // 未声明：透传，不封装。
  scoped.write('raw', { any: 'shape' });
  assert.deepEqual(data.get('raw'), { any: 'shape' });
  assert.deepEqual(scoped.read('raw'), { any: 'shape' });

  // 声明：写入带范围与来源标签。
  scoped.writeScoped('marker', request, 42, ['memory', 'memory', 'summary']);
  const stored = data.get('marker') as { scope: unknown; sources: string[]; value: unknown };
  assert.equal(stored.value, 42);
  assert.deepEqual(stored.sources, ['memory', 'summary']);
  assert.equal(scoped.read('marker'), 42);
  assert.deepEqual(scoped.readEnvelope('marker')?.scope, request);

  // 读别的范围：同一个封装在当前请求下不可见。
  const otherScope = privateScope('sess-b', 'u-b').request;
  const other = new ScopedState({
    state,
    request: otherScope,
    decide: (dataScope, action) =>
      decideScope(dataScope, otherScope, {
        action,
        now: NOW,
        speakers: new Set(['u-b']),
      }),
    declared: new Set(['marker']),
  });
  assert.equal(other.read('marker'), undefined);
  // 写别人的范围被拒（主体不是当前发言人）。
  assert.throws(() => other.writeScoped('marker', request, 1, []), /写状态被拒/);

  // 删除也要过删除判定：别的范围删不掉。
  assert.throws(() => other.remove('marker'), /删状态被拒/);
  assert.equal(scoped.remove('marker'), true);
  assert.equal(data.has('marker'), false);
});
