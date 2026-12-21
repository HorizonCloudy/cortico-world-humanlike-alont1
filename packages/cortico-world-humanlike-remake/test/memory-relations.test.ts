/**
 * memory-2 关系向量（#17）：人物质心与面、关系边（同群/回复/@/共同梗）、
 * 每周快照、drift 提示、按人删除与确定性重建。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hashEmbed, memoryHash } from '../src/implementations/memory/embedding.ts';
import {
  deletePerson,
  emptyMemoryData,
  evictOver,
  type MemoryRecord,
} from '../src/implementations/memory/store.ts';
import { driftHints, isoWeekKey, rebuildDerived } from '../src/implementations/memory/relations.ts';
import {
  MEMORY_GROUP_SESSION,
  MEMORY_PACK_ID,
  memoryAuthorizeAndExec,
  memoryHarness,
} from './helpers/memory-pack.ts';
import { pushIncoming } from './helpers/world.ts';

let seq = 0;
const record = (
  personId: string,
  text: string,
  at: number,
  extra: Partial<MemoryRecord> = {},
): MemoryRecord => {
  seq += 1;
  const { kind = 'text', ...rest } = extra;
  return {
    id: `m${seq}`,
    kind,
    text,
    summary: text,
    importance: 0.5,
    hash: memoryHash(text),
    at,
    sessionKey: `private:${personId}`,
    personId,
    repeatCount: 0,
    lastRepeatAt: at,
    vector: hashEmbed(text),
    ...rest,
  };
};

const json = (data: ReturnType<typeof emptyMemoryData>): string =>
  JSON.stringify({ people: data.people, edges: data.edges, snapshots: data.snapshots });

test('关系边聚合同群、回复、@ 与共同梗；重建两次逐字节相同', () => {
  const at = Date.parse('2026-12-01T10:00:00Z');
  const data = emptyMemoryData();
  data.records = [
    record('u-a', '一起打游戏', at, { groupId: 'group:g1', mentions: ['u-b'] }),
    record('u-b', '好啊 哈哈', at + 1000, { groupId: 'group:g1', replyTo: 'u-a' }),
    record('u-b', '一起打游戏', at + 2000, { groupId: 'group:g1' }),
  ];
  const report = rebuildDerived(data, at + 3000);
  assert.equal(report.people, 2);
  assert.equal(report.edges, 1);
  const edge = data.edges['u-a|u-b']!;
  for (const kind of ['同群', '回复', '@', '共同梗'] as const) assert.ok(edge.kinds.includes(kind), `缺少 ${kind}`);
  assert.equal(edge.weight, 4);
  assert.ok(edge.evidence.length > 0);
  assert.ok(data.snapshots.length >= 1);

  const before = json(data);
  rebuildDerived(data, at + 3000);
  assert.equal(json(data), before, '同一批记录重建必须逐字节一致');
});

test('人物向量按面拆开：图片进 stickers，情绪/技术词/梗各进对应面', () => {
  const at = Date.parse('2026-12-02T10:00:00Z');
  const data = emptyMemoryData();
  data.records = [
    record('u-a', '紫色贴纸', at, { kind: 'image', media: { contentHash: 'abc', tags: ['贴纸'] } }),
    record('u-a', '我今天很难过，想哭', at + 1),
    record('u-a', '这段代码报错，函数编译不过', at + 2),
    record('u-a', '哈哈 😂 这个梗好笑', at + 3),
  ];
  rebuildDerived(data, at + 10);
  const facets = Object.keys(data.people['u-a']!.facets).sort();
  assert.deepEqual(facets, ['emotion', 'humor', 'stickers', 'topics']);
});

test('每周快照与 drift：本周互动明显多于上周时提示「变热」', () => {
  const week1 = Date.parse('2026-12-01T10:00:00Z');
  const week2 = Date.parse('2026-12-10T10:00:00Z');
  const data = emptyMemoryData();
  data.records = [
    record('u-a', 'A 周一', week1, { groupId: 'group:g1' }),
    record('u-b', 'B 周一', week1, { groupId: 'group:g1' }),
    record('u-a', 'A 周三', week2, { groupId: 'group:g1' }),
    record('u-b', 'B 周三', week2, { groupId: 'group:g1' }),
    record('u-a', 'A 周四', week2, { groupId: 'group:g1' }),
    record('u-b', 'B 周四', week2, { groupId: 'group:g1' }),
    record('u-a', 'A 周五', week2, { groupId: 'group:g1' }),
    record('u-b', 'B 周五', week2, { groupId: 'group:g1' }),
  ];
  const now = week2 + 86_400_000;
  rebuildDerived(data, now);
  const edge = data.edges['u-a|u-b']!;
  assert.equal(edge.weekly[isoWeekKey(week1)], 1);
  assert.equal(edge.weekly[isoWeekKey(week2)], 3);
  assert.equal(edge.drift, 2);
  assert.ok(driftHints(data, now, 5).some((hint) => hint.includes('变热')), JSON.stringify(driftHints(data, now, 5)));
});

test('按人删除连带清掉人物向量、关系边、周快照与审核候选', () => {
  const at = Date.parse('2026-12-03T10:00:00Z');
  const data = emptyMemoryData();
  data.records = [
    record('u-a', 'A 的话', at, { groupId: 'group:g1' }),
    record('u-b', 'B 的话', at + 1, { groupId: 'group:g1' }),
  ];
  rebuildDerived(data, at + 10);
  data.review = [
    {
      id: 'r1',
      kind: 'profile',
      key: 'profile:u-a',
      text: '印象：u-a',
      confidence: 0.5,
      status: 'approved',
      at,
      personId: 'u-a',
      evidenceIds: [],
      context: '',
    },
    {
      id: 'r2',
      kind: 'relation',
      key: 'relation:u-a|u-b',
      text: '关系：u-a 与 u-b',
      confidence: 0.5,
      status: 'pending',
      at,
      edgeId: 'u-a|u-b',
      evidenceIds: [],
      context: '',
    },
  ];
  const removed = deletePerson(data, 'u-a', at + 20);
  assert.equal(removed, 1);
  assert.equal(data.people['u-a'], undefined);
  assert.equal(data.edges['u-a|u-b'], undefined);
  assert.deepEqual(data.review, []);
  for (const snapshot of data.snapshots) assert.equal(snapshot.people['u-a'], undefined);
});

test('固定项不参与上限淘汰：宁可超限也不静默丢掉固定记忆', () => {
  const data = emptyMemoryData();
  data.records = [
    record('u-a', '固定的旧事', 0),
    record('u-b', '普通旧事', 0),
    record('u-c', '普通旧事', 0),
  ];
  const pinned = data.records[0]!;
  pinned.pinned = true;
  const evicted = evictOver(data, 2, 1);
  assert.equal(evicted.length, 1);
  assert.ok(!evicted.includes(pinned.id));
  assert.ok(data.records.some((item) => item.id === pinned.id));
});

test('工具入口：mentions / replyTo 只收当前发言人，写进记录并生成 @ 与回复边', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_GROUP_SESSION] });
  // 同一批里两个人先后发言：当轮事实同时认识 u-a 与 u-b。
  await pushIncoming(h.host, '我是 A', {
    senderKey: 'group:g1',
    sessionKey: MEMORY_GROUP_SESSION,
    meta: { sender: { openid: 'u-a' } },
  });
  await pushIncoming(h.host, '我是 B', {
    senderKey: 'group:g1',
    sessionKey: MEMORY_GROUP_SESSION,
    meta: { sender: { openid: 'u-b' } },
  });
  await h.host.renderNext();

  const { after } = await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: 'A 回应 B', person: 'u-a', mentions: ['u-b'], replyTo: 'u-b' },
    { session: MEMORY_GROUP_SESSION },
  );
  assert.match(after, /记好了/);
  const state = JSON.parse(
    readFileSync(join(h.stateRoot, MEMORY_PACK_ID, 'memory', 'index.json'), 'utf8'),
  ) as {
    records: Array<{ mentions?: string[]; replyTo?: string }>;
    edges: Record<string, { kinds: string[] }>;
  };
  assert.deepEqual(state.records[0]!.mentions, ['u-b']);
  assert.equal(state.records[0]!.replyTo, 'u-b');
  const edge = state.edges['u-a|u-b']!;
  assert.ok(edge.kinds.includes('@'));
  assert.ok(edge.kinds.includes('回复'));
});

test('按人删除后重建不复活：他人记录里的 @/回复引用一并摘掉', () => {
  const at = Date.parse('2026-12-04T10:00:00Z');
  const data = emptyMemoryData();
  data.records = [
    record('u-a', 'A 在群里说话', at, { groupId: 'group:g1' }),
    record('u-b', 'B 回复并 @ A', at + 1, { groupId: 'group:g1', replyTo: 'u-a', mentions: ['u-a'] }),
  ];
  rebuildDerived(data, at + 2);
  assert.ok(data.edges['u-a|u-b'], '删除前应有 A-B 关系边');
  assert.ok(data.snapshots.some((snapshot) => snapshot.people['u-a'] !== undefined));

  deletePerson(data, 'u-a', at + 3);
  // 重建只能从剩余记录算：B 的记录里若还留着对 A 的引用，A 会被复活。
  rebuildDerived(data, at + 4);

  assert.equal(data.edges['u-a|u-b'], undefined);
  assert.ok(Object.keys(data.edges).every((id) => !id.split('|').includes('u-a')));
  for (const snapshot of data.snapshots) {
    assert.equal(snapshot.people['u-a'], undefined);
    assert.ok(Object.keys(snapshot.edges).every((id) => !id.split('|').includes('u-a')));
  }
  const survivor = data.records.find((item) => item.personId === 'u-b')!;
  assert.equal(survivor.replyTo, undefined);
  assert.equal(survivor.mentions, undefined);
});

test('跨周后 drift 按当前两周重算：不拿上周的差值配本周的次数（审查 L1）', () => {
  const week1 = Date.parse('2026-12-01T10:00:00Z');
  const week2 = Date.parse('2026-12-10T10:00:00Z');
  const data = emptyMemoryData();
  data.records = [
    record('u-a', 'A 周一', week1, { groupId: 'group:g1' }),
    record('u-b', 'B 周一', week1, { groupId: 'group:g1' }),
    record('u-a', 'A 周三', week2, { groupId: 'group:g1' }),
    record('u-b', 'B 周三', week2, { groupId: 'group:g1' }),
    record('u-a', 'A 周四', week2, { groupId: 'group:g1' }),
    record('u-b', 'B 周四', week2, { groupId: 'group:g1' }),
    record('u-a', 'A 周五', week2, { groupId: 'group:g1' }),
    record('u-b', 'B 周五', week2, { groupId: 'group:g1' }),
  ];
  const now = week2 + 86_400_000;
  rebuildDerived(data, now);
  assert.equal(data.edges['u-a|u-b']!.drift, 2, '重建那一周存的差值');
  // 第三周没有新记录：本周 0、上周 3，方向是变冷，不是照抄旧差值说变热。
  const week3 = now + 7 * 86_400_000;
  const hints = driftHints(data, week3, 5);
  const edgeHint = hints.find((hint) => hint.includes('u-a 与 u-b'));
  assert.ok(edgeHint, JSON.stringify(hints));
  assert.match(edgeHint, /变冷/);
  assert.match(edgeHint, /本周 0 次，上周 3 次/);
  // 质心漂移只在重建那一周报：跨周后不拿旧漂移当本周的。
  data.people['u-a']!.drift = 0.9;
  assert.ok(driftHints(data, now, 5).some((hint) => hint.includes('话题漂移')));
  assert.ok(!driftHints(data, week3, 5).some((hint) => hint.includes('话题漂移')));
});
