/**
 * memory-2 维护面板（#17）：状态、搜索过滤、结果操作、审核、维护、参数校验、
 * 重建一致性与设置镜像。除写权拒绝的单测外，全部走 World 的面板 RPC，不直连实现内部。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import { join } from 'node:path';
import test from 'node:test';
import {
  MEMORY_GROUP_SESSION,
  MEMORY_PACK_ID,
  MEMORY_SESSION_A,
  MEMORY_SESSION_B,
  memoryAsk,
  memoryAskPrivate,
  memoryAskPrivateB,
  memoryAuthorizeAndExec,
  memoryExec,
  memoryHarness,
  memoryInvokePanel,
  memoryPanel,
  type MemoryHarness,
} from './helpers/memory-pack.ts';
import { edgeIdOf, emptyMemoryData, newMemoryRecord } from '../src/implementations/memory/store.ts';
import { bundleSectionsInScope } from '../src/implementations/memory/scope.ts';
import type { DataPlanePort } from '../src/data-plane.ts';
import client from '../webui/client.js';
import { invokeMemoryPanel } from '../src/implementations/memory/panel.ts';
import type { ImplementationState } from '../src/state.ts';
import { ManualClock } from './helpers/clock.ts';
import { textOf } from './helpers/world.ts';

const statePath = (h: MemoryHarness): string => join(h.stateRoot, MEMORY_PACK_ID, 'memory', 'index.json');

interface StoredState {
  records: Array<{ id: string; text: string; pinned?: boolean; kind?: string }>;
  people: Record<string, unknown>;
  edges: Record<string, unknown>;
  snapshots: unknown[];
  review: Array<{ id: string; kind: string; status: string; text: string }>;
  tombstones: Array<{ id: string }>;
  derivedAt?: number;
}

const readState = (h: MemoryHarness): StoredState =>
  JSON.parse(readFileSync(statePath(h), 'utf8')) as StoredState;

const derivedJson = (h: MemoryHarness): string => {
  const state = readState(h);
  return JSON.stringify({ people: state.people, edges: state.edges, snapshots: state.snapshots });
};

test('面板状态/搜索/详情/邻域/人物/关系/设置镜像', async (t) => {
  const h = await memoryHarness(t, {
    scopes: [MEMORY_SESSION_A, MEMORY_SESSION_B, MEMORY_GROUP_SESSION],
  });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '对方喜欢乌龙茶' }, { operationId: 'op-tea' });
  await memoryExec(h, 'memory', 'memory_remember', {
    text: '狗头表情',
    image: true,
    tags: ['表情包'],
  });

  // 群聊里两个人各记一条：产生「同群」关系边。
  await memoryAsk(h, '大家好', { senderKey: 'group:g1', sessionKey: MEMORY_GROUP_SESSION, sender: 'u-a' });
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: '群里聊过的事', person: 'u-a' },
    { operationId: 'op-group-a', session: MEMORY_GROUP_SESSION },
  );
  await memoryAsk(h, '我也在', { senderKey: 'group:g1', sessionKey: MEMORY_GROUP_SESSION, sender: 'u-b' });
  await memoryExec(h, 'memory', 'memory_remember', { text: '我也记得', person: 'u-b' }, { session: MEMORY_GROUP_SESSION });

  const status = (await memoryPanel(h, 'status')) as {
    counts: { records: number; images: number; people: number; edges: number; review: { pending: number } };
    backend: { modelId: string; network: boolean; model: boolean };
    settings: { module: { enabled: boolean }; embedding: string; imageMode: string; reviewRequired: boolean };
  };
  assert.ok(status.counts.records >= 4);
  assert.equal(status.counts.images, 1);
  assert.ok(status.counts.people >= 2);
  assert.ok(status.counts.edges >= 1);
  assert.equal(status.backend.network, false);
  assert.equal(status.backend.model, false);
  assert.equal(status.settings.module.enabled, true);
  assert.equal(status.settings.embedding, 'hash');
  assert.equal(status.settings.imageMode, 'hash+tags');
  assert.equal(status.settings.reviewRequired, true);

  const hits = (await memoryPanel(h, 'search', ['乌龙茶', {}])) as Array<{ id: string; summary: string }>;
  assert.ok(hits.some((hit) => hit.summary.includes('乌龙茶')));
  const images = (await memoryPanel(h, 'search', ['', { kind: 'image' }])) as Array<{ id: string; kind: string }>;
  assert.equal(images.length, 1);
  assert.equal(images[0]!.kind, 'image');

  const detail = (await memoryPanel(h, 'get', [images[0]!.id])) as {
    kind: string;
    media: { tags: string[] };
    vectorDim: number;
    personVector: { personId: string; facets: Array<{ name: string; count: number }> } | null;
  };
  assert.equal(detail.kind, 'image');
  assert.ok(detail.media.tags.includes('表情包'));
  assert.equal(detail.vectorDim, 384);
  // 面板 get 只给人物元数据：没有 overall，也没有任何向量数组。
  assert.ok(!('overall' in (detail.personVector ?? {})), '人物向量整体质心不外发');
  assert.ok(!JSON.stringify(detail.personVector).includes('"vector"'), '人物向量不发给浏览器');

  const neighbors = (await memoryPanel(h, 'neighbors', [images[0]!.id, 3])) as Array<{ id: string; score: number }>;
  assert.ok(neighbors.length >= 1);
  assert.ok(neighbors.every((item) => item.id !== images[0]!.id));

  const people = (await memoryPanel(h, 'people')) as Array<{ personId: string; facets: Array<{ name: string }> }>;
  assert.ok(people.some((person) => person.personId === 'u-a' && person.facets.length > 0));
  const edges = (await memoryPanel(h, 'edges')) as Array<{ a: string; b: string; kinds: string[]; weight: number }>;
  assert.ok(edges.some((edge) => edge.kinds.includes('同群')));
  const filteredEdges = (await memoryPanel(h, 'edges', [{ person: 'u-a', kind: '同群', minWeight: 1 }])) as Array<{
    a: string;
    b: string;
  }>;
  assert.ok(filteredEdges.length >= 1);
  assert.ok(filteredEdges.every((edge) => edge.a === 'u-a' || edge.b === 'u-a'));
  assert.equal(h.fetchCalls(), 0);
});

test('审核队列：批准前不进提示词，批准后进，拒绝不进', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '对方喜欢乌龙茶' }, { operationId: 'op-tea' });

  const pending = (await memoryPanel(h, 'review', ['pending'])) as Array<{ id: string; kind: string; text: string }>;
  const profile = pending.find((item) => item.kind === 'profile');
  assert.ok(profile, '新提取的画像候选应先进队列');

  const before = await memoryAskPrivate(h, '乌龙茶');
  assert.doesNotMatch(before ?? '', /## 已确认的印象/);
  assert.doesNotMatch(before ?? '', /\[印象\]/);

  await memoryPanel(h, 'approve', [profile.id]);
  const after = await memoryAskPrivate(h, '乌龙茶');
  assert.match(after ?? '', /## 已确认的印象/);
  assert.match(after ?? '', /\[印象\] 印象：u-a/);

  // 再造一个梗候选并拒绝：它不能出现在提示词里。
  await memoryExec(h, 'memory', 'memory_remember', { text: '这个梗真好笑', importance: 0.7 });
  const pending2 = (await memoryPanel(h, 'review', ['pending'])) as Array<{ id: string; kind: string }>;
  const idiom = pending2.find((item) => item.kind === 'idiom');
  assert.ok(idiom, '梗候选应进队列');
  await memoryPanel(h, 'reject', [idiom.id]);
  const afterReject = await memoryAskPrivate(h, '梗');
  assert.doesNotMatch(afterReject ?? '', /\[梗\]/);
  // 已处理的候选不能再改口。
  await assert.rejects(memoryPanel(h, 'approve', [idiom.id]), /已经处理过/);
  assert.equal(h.fetchCalls(), 0);
});

test('维护：固定/编辑/合并/删除/重建/压缩/导出/导入/清空', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '第一条' }, { operationId: 'op-1' });
  await memoryExec(h, 'memory', 'memory_remember', { text: '第二条' }, { operationId: 'op-2' });

  await memoryPanel(h, 'pin', ['m1', true]);
  assert.equal(readState(h).records.find((record) => record.id === 'm1')!.pinned, true);

  await memoryPanel(h, 'edit', ['m1', { text: '改过的第一条', importance: 0.9 }]);
  const edited = textOf(await memoryExec(h, 'memory', 'memory_recall', { query: '改过的第一条' }));
  assert.match(edited, /改过的第一条/);

  const merged = (await memoryPanel(h, 'merge', ['m1', 'm2'])) as { into: string; mergedFrom: string };
  assert.equal(merged.into, 'm2');
  assert.equal(merged.mergedFrom, 'm1');
  assert.equal(readState(h).records.length, 1);

  const rebuild = (await memoryPanel(h, 'rebuild')) as { people: number; edges: number; snapshots: number };
  assert.ok(rebuild.people >= 1);
  assert.ok(rebuild.snapshots >= 1);

  const bundle = await memoryPanel(h, 'export', [{ confirmPack: true }]);
  await memoryPanel(h, 'clear', ['records']);
  assert.equal(readState(h).records.length, 0);
  // 删除过的正文不会再借旧备份回来：导入 0 条，抑制表挡下 1 条。
  const imported = (await memoryPanel(h, 'import', [bundle, 'merge'])) as {
    imported: number;
    suppressed: number;
    mode: string;
  };
  assert.equal(imported.imported, 0);
  assert.equal(imported.suppressed, 1);
  assert.equal(imported.mode, 'merge');
  const restored = (await memoryPanel(h, 'search', ['改过'])) as Array<{ id: string }>;
  assert.equal(restored.length, 0);

  // 新写一条，继续走维护动作。
  await memoryExec(h, 'memory', 'memory_remember', { text: '第三条' });
  await memoryPanel(h, 'compact');
  const third = (await memoryPanel(h, 'search', ['第三条'])) as Array<{ id: string }>;
  await memoryPanel(h, 'remove', [third[0]!.id]);
  assert.equal(readState(h).records.length, 0);

  await memoryPanel(h, 'clear', ['all']);
  const state = readState(h);
  assert.equal(state.records.length, 0);
  assert.equal(state.review.length, 0);
  assert.equal(h.fetchCalls(), 0);
});

test('全部清空后连续新记的内容能从工具读回，旧备份仍被挡住', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const remember = (text: string) => memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  await remember('书架在窗边。');
  await remember('杯子放在桌上。');
  const backup = await memoryPanel(h, 'export', [{ confirmPack: true }]);
  await memoryPanel(h, 'clear', ['all']);
  assert.deepEqual(await memoryPanel(h, 'search', ['']), []);
  for (const text of ['花瓶里有两支腊梅。', '明天去书店。']) {
    const { after } = await remember(text);
    assert.match(after, /记好了/);
    const rows = await memoryPanel(h, 'search', [text]) as Array<{ id: string; text: string }>;
    const id = rows.find((row) => row.text === text)!.id;
    const result = textOf(await memoryExec(h, 'memory', 'memory_inspect', { id }));
    assert.ok(result.includes(text), [after, result].join('\n'));
  }
  const report = await memoryPanel(h, 'import', [backup, 'merge']) as { imported: number; suppressed: number };
  assert.equal(report.imported, 0);
  assert.equal(report.suppressed, 2);
  assert.equal(readState(h).records.length, 2);
});

test('恢复旧副本后重新编号的导入记录和新记忆都避开已删编号', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const remember = (text: string) => memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  await remember('周六去写生。');
  const backup = await memoryPanel(h, 'export', [{ confirmPack: true }]);
  await remember('先备好纸笔。');
  await remember('还要带雨伞。');
  await memoryPanel(h, 'remove', ['m2']);
  await memoryPanel(h, 'remove', ['m3']);
  await memoryPanel(h, 'import', [backup, 'replace']);

  const imported = '山腰有个小木屋。';
  const other = await memoryHarness(t);
  await memoryAskPrivate(other, '在吗');
  await memoryAuthorizeAndExec(other, 'memory', 'memory_remember', { text: imported });
  const incoming = await memoryPanel(other, 'export', [{ confirmPack: true }]);
  const report = await memoryPanel(h, 'import', [incoming, 'merge']) as { imported: number };
  assert.equal(report.imported, 1);
  const again = await memoryPanel(h, 'import', [incoming, 'merge']) as { imported: number; skipped: number };
  assert.equal(again.imported, 0);
  assert.equal(again.skipped, 1);
  const added = '屋里没有桌子。';
  await remember(added);
  const saved = readState(h).records;
  assert.equal(saved.length, 3);
  assert.equal(saved.find((row) => row.id === 'm1')!.text, '周六去写生。');
  for (const text of [imported, added]) {
    const id = saved.find((row) => row.text === text)!.id;
    const result = textOf(await memoryExec(h, 'memory', 'memory_inspect', { id }));
    assert.ok(result.includes(text), result);
  }
});

test('甲删除的编号不占用乙的私聊范围，甲仍不能读乙的记录', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_SESSION_A, MEMORY_SESSION_B] });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '甲在看书。' });
  await memoryPanel(h, 'clear', ['all']);
  await memoryAskPrivateB(h, '你好');
  const session = MEMORY_SESSION_B;
  const text = '乙在画画。';
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text }, { session });
  assert.equal(readState(h).records[0]!.id, 'm1');
  const inspect = (session: string) => memoryExec(h, 'memory', 'memory_inspect', { id: 'm1' }, { session });
  assert.ok(textOf(await inspect(session)).includes(text));
  assert.ok(!textOf(await inspect(MEMORY_SESSION_A)).includes(text));
});

test('导入的超长编号不能让后续两条新记忆共用一个编号', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const remember = (text: string) => memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  await remember('图书馆里很安静。');
  const backup = await memoryPanel(h, 'export', [{ confirmPack: true }]) as { records: Array<{ id: string }> };
  const records = [{ ...backup.records[0]!, id: 'm9007199254740992' }];
  await memoryPanel(h, 'import', [{ ...backup, records }, 'replace']);
  await remember('今天走路回家。');
  await remember('明天坐公交车。');
  const ids = readState(h).records.map((item) => item.id);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every((id) => Number.isSafeInteger(Number(id.slice(1)))));
});

test('面板 RPC 参数校验：类型、范围、未知字段与未知方法都拒绝', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '一条记忆' }, { operationId: 'op-1' });

  await assert.rejects(memoryPanel(h, 'search', [123]), /query 必须是字符串/);
  await assert.rejects(memoryPanel(h, 'search', ['x', { nope: 1 }]), /不支持字段 nope/);
  await assert.rejects(memoryPanel(h, 'search', ['x', { k: 0 }]), /filter\.k 必须在 1–100/);
  await assert.rejects(memoryPanel(h, 'pin', []), /pin 接受 id 与可选 pinned/);
  await assert.rejects(memoryPanel(h, 'pin', ['m1', 'yes']), /pinned 必须是布尔值/);
  await assert.rejects(memoryPanel(h, 'edit', ['m1', { nope: 1 }]), /不支持字段 nope/);
  await assert.rejects(memoryPanel(h, 'edit', ['m1', { importance: 2 }]), /importance 必须在 0–1/);
  await assert.rejects(memoryPanel(h, 'neighbors', ['m1', 0]), /k 必须在 1–20/);
  await assert.rejects(memoryPanel(h, 'review', ['bogus']), /status 只能是/);
  await assert.rejects(memoryPanel(h, 'approve', ['r999']), /没有找到审核候选/);
  await assert.rejects(memoryPanel(h, 'import', [{ records: 'no' }]), /不认识的 bundle/);
  await assert.rejects(
    memoryPanel(h, 'import', [{ format: 'humanlike-memory-bundle', version: 1, records: 'no' }]),
    /bundle\.records 必须是数组/,
  );
  await assert.rejects(memoryPanel(h, 'import', [{ version: 9, records: [] }]), /不认识的 bundle/);
  await assert.rejects(memoryPanel(h, 'import', [{ records: [] }, 'bogus']), /mode 只能是/);
  await assert.rejects(memoryPanel(h, 'clear', ['bogus']), /target 只能是/);
  await assert.rejects(memoryPanel(h, 'clear', []), /clear 只接受一个参数（target）/);
  await assert.rejects(memoryPanel(h, 'nope', []), /未知的记忆面板方法/);
  await assert.rejects(memoryPanel(h, 'status', ['extra']), /status 不接受参数/);
});

test('重建索引后检索结果与派生索引一致（先改坏再重建）', async (t) => {
  // 固定时钟：不依赖「授权 8 天后过期」之类的偶然，写入必须每条都成功。
  const clock = new ManualClock(new Date('2026-12-01T00:00:00Z'));
  const h = await memoryHarness(t, { clock });
  await memoryAskPrivate(h, '在吗');
  const texts = ['喜欢乌龙茶', '喜欢咖啡', '周末去爬山', '咖啡和乌龙茶都爱', '周末也想喝茶'];
  for (const [index, text] of texts.entries()) {
    // 第一次写要过 B 级确认；固定时钟下同一启用期内的后续写入直接执行。
    const receipt =
      index === 0
        ? (await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text }, { operationId: `op-${index}` }))
            .after
        : textOf(await memoryExec(h, 'memory', 'memory_remember', { text }, { operationId: `op-${index}` }));
    assert.match(receipt, /记好了/, `第 ${index} 条必须真的写入：${receipt}`);
  }
  assert.equal(readState(h).records.length, texts.length);

  const before = (await memoryPanel(h, 'search', ['喜欢喝什么', { k: 10 }])) as Array<{ id: string }>;
  const beforeIds = before.map((hit) => hit.id);
  assert.ok(beforeIds.length >= 2);
  const beforeDerived = derivedJson(h);

  // 先把派生索引改坏（清掉人物/关系/快照），重建必须逐字节恢复：
  // 否则「重建后一致」只是在比较两份都没变的文件。
  await memoryPanel(h, 'clear', ['relations']);
  assert.notEqual(derivedJson(h), beforeDerived, '清掉关系段后派生索引必须真的变了');

  await memoryPanel(h, 'rebuild');

  const after = (await memoryPanel(h, 'search', ['喜欢喝什么', { k: 10 }])) as Array<{ id: string }>;
  assert.deepEqual(after.map((hit) => hit.id), beforeIds, '同一查询同一排序');
  assert.equal(derivedJson(h), beforeDerived, '重建后的派生索引逐字节一致');
  assert.equal(h.fetchCalls(), 0);
});

test('审核作用域：A 批准的印象只在 A 的私聊注入；B 私聊、群聊与工作场景都不注入', async (t) => {
  const h = await memoryHarness(t, {
    scopes: [MEMORY_SESSION_A, MEMORY_SESSION_B, MEMORY_GROUP_SESSION],
  });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '对方喜欢乌龙茶' }, { operationId: 'op-scope' });
  const pending = (await memoryPanel(h, 'review', ['pending'])) as Array<{ id: string; kind: string }>;
  const profile = pending.find((item) => item.kind === 'profile');
  assert.ok(profile);
  await memoryPanel(h, 'approve', [profile.id]);

  const own = await memoryAskPrivate(h, '乌龙茶');
  assert.match(own ?? '', /\[印象\] 印象：u-a/);

  const other = await memoryAskPrivateB(h, '乌龙茶');
  assert.doesNotMatch(other ?? '', /已确认的印象|\[印象\]/);

  const group = await memoryAsk(h, '大家好', {
    senderKey: 'group:g1',
    sessionKey: MEMORY_GROUP_SESSION,
    sender: 'u-b',
  });
  assert.doesNotMatch(group ?? '', /已确认的印象|\[印象\]/);

  const work = await memoryAskPrivate(h, '这段源码报错，帮我看看堆栈');
  assert.doesNotMatch(work ?? '', /已确认的印象|\[印象\]/);
});

test('导出/导入往返：记录、人物、关系、审核与墓碑一起恢复', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_GROUP_SESSION] });
  await memoryAsk(h, '大家好', { senderKey: 'group:g1', sessionKey: MEMORY_GROUP_SESSION, sender: 'u-a' });
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: 'A 说喜欢茶', person: 'u-a' },
    { operationId: 'op-a', session: MEMORY_GROUP_SESSION },
  );
  await memoryAsk(h, '我也在', { senderKey: 'group:g1', sessionKey: MEMORY_GROUP_SESSION, sender: 'u-b' });
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: 'B 说也喜欢茶', person: 'u-b' },
    { operationId: 'op-b', session: MEMORY_GROUP_SESSION },
  );
  await memoryAsk(h, '还有我', { senderKey: 'group:g1', sessionKey: MEMORY_GROUP_SESSION, sender: 'u-c' });
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { text: 'C 的临时记录', person: 'u-c' },
    { operationId: 'op-c', session: MEMORY_GROUP_SESSION },
  );
  await memoryPanel(h, 'remove', ['m3']); // 留一条墓碑，不拆掉 A-B 关系
  const before = readState(h);
  assert.ok(Object.keys(before.edges).length >= 1, '导出前应有关系边');
  assert.ok(before.review.length >= 1, '导出前应有审核候选');
  assert.ok(before.tombstones.length >= 1, '导出前应有墓碑');

  const bundle = await memoryPanel(h, 'export', [{ confirmPack: true }]);
  // 换一个干净的数据目录导入：同一目录里的删除墓碑会（正确地）挡住旧备份。
  const h2 = await memoryHarness(t, { scopes: [MEMORY_GROUP_SESSION] });
  const report = (await memoryPanel(h2, 'import', [bundle, 'replace'])) as {
    imported: number;
    restored: string[];
    rebuilt: string[];
    legacy: boolean;
  };
  assert.equal(report.imported, 2);
  assert.equal(report.legacy, false);
  assert.deepEqual(report.restored, ['records', 'review', 'tombstones']);
  assert.deepEqual(report.rebuilt, ['people', 'edges', 'snapshots']);

  const after = readState(h2);
  assert.equal(after.records.length, 2);
  assert.ok(Object.keys(after.people).length >= 2, 'people 从记录重建');
  assert.ok(Object.keys(after.edges).length >= 1, 'edges 从记录重建');
  assert.ok(after.review.length >= 1, 'review 原样恢复');
  assert.ok(after.tombstones.length >= 1, 'tombstones 原样恢复');
});

test('搜索过滤：since / until / pinned / minScore 各生效', async (t) => {
  const clock = new ManualClock(new Date('2026-12-10T00:00:00Z'));
  const h = await memoryHarness(t, { clock });
  await memoryAskPrivate(h, '在吗');
  const start = clock.wallNow().getTime();
  const receipts = [
    (await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '早上的茶' }, { operationId: 'op-1' })).after,
  ];
  // 短步长：B 级授权按小时计，不走 8 天。
  clock.advance(3_600_000);
  receipts.push(textOf(await memoryExec(h, 'memory', 'memory_remember', { text: '一小时的咖啡' }, { operationId: 'op-2' })));
  clock.advance(3_600_000);
  receipts.push(textOf(await memoryExec(h, 'memory', 'memory_remember', { text: '两小时的茶点' }, { operationId: 'op-3' })));
  for (const receipt of receipts) assert.match(receipt, /记好了/, receipt);

  const oneHour = start + 3_600_000;
  const all = (await memoryPanel(h, 'search', ['', {}])) as Array<{ id: string }>;
  assert.equal(all.length, 3);
  const since = (await memoryPanel(h, 'search', ['', { since: oneHour }])) as Array<{ id: string }>;
  assert.equal(since.length, 2);
  const until = (await memoryPanel(h, 'search', ['', { until: oneHour }])) as Array<{ id: string }>;
  assert.equal(until.length, 2);

  await memoryPanel(h, 'pin', ['m1', true]);
  const pinned = (await memoryPanel(h, 'search', ['', { pinned: true }])) as Array<{ id: string }>;
  assert.deepEqual(pinned.map((hit) => hit.id), ['m1']);
  await memoryPanel(h, 'pin', ['m1', false]);
  assert.equal(readState(h).records.find((record) => record.id === 'm1')!.pinned, undefined);

  const strict = (await memoryPanel(h, 'search', ['茶', { minScore: 1 }])) as Array<{ id: string }>;
  assert.equal(strict.length, 0, '满阈值不应有结果');
  const loose = (await memoryPanel(h, 'search', ['茶', { minScore: 0 }])) as Array<{ id: string }>;
  assert.ok(loose.length >= 2);
});

test('清空分段：relations 只清派生索引，review 只清队列，records 不动', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '一条记忆' }, { operationId: 'op-1' });

  await memoryPanel(h, 'clear', ['relations']);
  const afterRelations = readState(h);
  assert.equal(afterRelations.records.length, 1);
  assert.deepEqual(afterRelations.people, {});
  assert.deepEqual(afterRelations.edges, {});
  assert.deepEqual(afterRelations.snapshots, []);

  await memoryPanel(h, 'clear', ['review']);
  const afterReview = readState(h);
  assert.deepEqual(afterReview.review, []);
  assert.equal(afterReview.records.length, 1);
});

test('写权不在本世界时：面板写方法拒绝，读方法仍可用', () => {
  const data = emptyMemoryData();
  data.records = [
    {
      id: 'm1',
      kind: 'text',
      text: '一条记忆',
      summary: '一条记忆',
      importance: 0.5,
      hash: 'abc',
      at: 0,
      sessionKey: 'private:u-a',
      repeatCount: 0,
      lastRepeatAt: 0,
      vector: [1, 0],
    },
  ];
  const state: ImplementationState = {
    read: () => data,
    write: () => {
      throw new Error('只读');
    },
  };
  const env = {
    state,
    now: () => 0,
    assertWritable: () => {
      throw new Error('当前世界只读：写权在旧世界');
    },
    settings: () => ({}),
    pack: () => null,
  };
  assert.throws(() => invokeMemoryPanel(env, 'pin', ['m1']), /只读/);
  assert.throws(() => invokeMemoryPanel(env, 'clear', ['all']), /只读/);
  assert.doesNotThrow(() => invokeMemoryPanel(env, 'status', []));
});

test('状态镜像的挂载标志按当前启用状态，不是无上下文的 speaker_unknown 规划', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const status = (await memoryPanel(h, 'status')) as { pack: { mounted: boolean } | null };
  assert.equal(status.pack?.mounted, true);

  const off = await memoryHarness(t, { modules: { 'memory.enabled': false } });
  const statusOff = (await memoryPanel(off, 'status')) as { pack: { mounted: boolean } | null };
  assert.equal(statusOff.pack?.mounted, false);
});

test('家族面板：模块停用时维护动作被拒，只读查询仍可用；重新启用后恢复', async (t) => {
  const h = await memoryHarness(t);
  await memoryInvokePanel(h, 'setModule', [{ key: 'memory.enabled', enabled: false }]);

  // 维护动作（写）拒绝；只读查询照常。
  await assert.rejects(() => memoryPanel(h, 'clear', ['all']), /已停用/);
  const status = (await memoryPanel(h, 'status')) as { pack: { mounted: boolean } | null };
  assert.equal(status.pack?.mounted, false);

  await memoryInvokePanel(h, 'setModule', [{ key: 'memory.enabled', enabled: true }]);
  const cleared = (await memoryPanel(h, 'clear', ['all'])) as { cleared: string };
  assert.equal(cleared.cleared, 'all');
});


/* ── 图片标签脱敏、导入保状态、合并上限、按人导出上界（审查 H4/H5/H6/H7） ── */

test('图片标签也脱敏：邮箱与链接不进档案', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    {
      text: '一张图',
      image: true,
      tags: ['person@example.com', 'http://x.co/secret', '正常标签'],
    },
    { operationId: 'op-img-tags' },
  );
  const raw = readFileSync(statePath(h), 'utf8');
  assert.ok(!raw.includes('example.com'), `标签里的邮箱不该落盘：${raw.slice(0, 400)}`);
  assert.ok(!raw.includes('x.co/secret'), '标签里的链接不该落盘');
  assert.ok(raw.includes('正常标签'), '正常标签仍要留下');
});

test('导入保住固定标记：归并分支与新建分支都不丢 pinned', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '要固定的一条' }, { operationId: 'op-pin-src' });
  await memoryPanel(h, 'pin', ['m1', true]);
  const bundle = await memoryPanel(h, 'export', [{ confirmPack: true }]);

  // 同一份再导一次：走归并分支。
  await memoryPanel(h, 'import', [bundle, 'merge']);
  assert.equal(readState(h).records.find((record) => record.id === 'm1')!.pinned, true);

  // 换一个干净的世界：走新建分支。
  const fresh = await memoryHarness(t);
  await memoryAskPrivate(fresh, '在吗');
  const imported = (await memoryPanel(fresh, 'import', [bundle, 'merge'])) as { imported: number };
  assert.ok(imported.imported >= 1, '干净世界应能导入');
  const record = readState(fresh).records.find((item) => item.text.includes('要固定的一条'));
  assert.ok(record, '导入的记录应在档');
  assert.equal(record.pinned, true);
});

test('合并装不下就先拒：两条都留着，不静默截掉来源正文', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '甲'.repeat(380) }, { operationId: 'op-long-a' });
  await memoryExec(h, 'memory', 'memory_remember', { text: '乙'.repeat(60) }, { operationId: 'op-long-b' });
  await assert.rejects(memoryPanel(h, 'merge', ['m1', 'm2']), /超过上限/);
  const records = readState(h).records;
  assert.equal(records.length, 2);
  assert.ok(records.some((record) => record.text.includes('乙'.repeat(60))), '来源正文必须还在');
});

test('合并把来源的固定标记并进目标', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '固定的来源' }, { operationId: 'op-pin-a' });
  await memoryExec(h, 'memory', 'memory_remember', { text: '普通的目标' }, { operationId: 'op-pin-b' });
  await memoryPanel(h, 'pin', ['m1', true]);
  await memoryPanel(h, 'merge', ['m1', 'm2']);
  const records = readState(h).records;
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'm2');
  assert.equal(records[0].pinned, true);
});

test('按人导出是上界：群级候选与墓碑不跟着某个人的导出漏出去', () => {
  const data = emptyMemoryData();
  const pack = MEMORY_PACK_ID;
  const ab = edgeIdOf('u-a', 'u-b');
  const cd = edgeIdOf('u-c', 'u-d');
  assert.ok(ab);
  assert.ok(cd);
  // 边的可见性跟着证据记录走：两条边各给一条证据。
  data.records = [
    newMemoryRecord({ id: 'm1', text: '甲乙同群', at: 1, sessionKey: 'group:g1' }),
    newMemoryRecord({ id: 'm2', text: '丙丁同群', at: 1, sessionKey: 'group:g2' }),
  ];
  data.review = [
    {
      id: 'r-person',
      kind: 'profile',
      key: 'profile:u-a',
      text: '这个人的印象',
      confidence: 0.5,
      status: 'pending',
      at: 1,
      personId: 'u-a',
      evidenceIds: [],
      context: '',
    },
    {
      id: 'r-group',
      kind: 'idiom',
      key: 'idiom:g2',
      text: '群里的梗',
      confidence: 0.5,
      status: 'pending',
      at: 1,
      groupId: 'group:g2',
      evidenceIds: [],
      context: '',
    },
  ];
  data.tombstones = [
    { id: 'm9', at: 1, personId: 'u-a' },
    { id: 'm8', at: 1, groupId: 'group:g2' },
  ];
  data.edges = {
    [ab]: {
      id: ab,
      a: 'u-a',
      b: 'u-b',
      kinds: ['@'],
      weight: 1,
      evidence: ['m1'],
      firstAt: 1,
      lastAt: 1,
      weekly: {},
      drift: 0,
    },
    [cd]: {
      id: cd,
      a: 'u-c',
      b: 'u-d',
      kinds: ['@'],
      weight: 1,
      evidence: ['m2'],
      firstAt: 1,
      lastAt: 1,
      weekly: {},
      drift: 0,
    },
  };
  // 管理面的 allow 不看位置：这里全放行，只靠 person 上界收口。
  const sections = bundleSectionsInScope(data, pack, () => true, () => true, 'u-a');
  assert.deepEqual(sections.review.map((item) => item.id), ['r-person']);
  assert.deepEqual(sections.tombstones.map((item) => item.id), ['m9']);
  assert.deepEqual(sections.edges.map((item) => item.id), [ab]);
  // 不给人时是包级导出：三段都全给。
  const all = bundleSectionsInScope(data, pack, () => true, () => true);
  assert.equal(all.review.length, 2);
  assert.equal(all.tombstones.length, 2);
  assert.equal(all.edges.length, 2);
});


test('级联拒绝要进结果：删除生效但墓碑没记下时不谎报完成（审查 H27/H39）', () => {
  const data = emptyMemoryData();
  data.records = [
    newMemoryRecord({ id: 'm1', text: '一条记忆', at: 0, sessionKey: 'private:u-a' }),
  ];
  const state: ImplementationState = { read: () => data, write: () => {} };
  const plane = {
    packId: 'humanlike-default',
    operator: 'panel',
    deletion: {
      onDelete: () => ({
        tombstones: 0,
        receipts: 0,
        proactiveQueue: 0,
        proactiveHistory: 0,
        refusals: ['墓碑：抑制表不可写'],
      }),
    },
  } as unknown as DataPlanePort;
  const env = {
    state,
    now: () => 0,
    assertWritable: () => {},
    settings: () => ({}),
    pack: () => null,
    dataPlane: () => plane,
  };
  const out = invokeMemoryPanel(env, 'remove', ['m1']) as { removed: string; cascadeError?: string };
  assert.equal(out.removed, 'm1');
  assert.match(out.cascadeError ?? '', /抑制表不可写/);
});


test('浏览器端编辑先取全文：按确定不会把正文剪成 160 字（审查 H36）', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const full = '甲'.repeat(300);
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: full }, { operationId: 'op-edit-full' });
  assert.equal(readState(h).records[0].text.length, 300);

  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const controller = new dom.window.AbortController();
  t.after(() => controller.abort());
  const store = new Map<string, unknown>();
  const ui = createWebUi({
    memo: {
      get: (key, fallback) => (store.has(key) ? store.get(key) : fallback) as never,
      set: (key, value) => void store.set(key, value),
    },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const ctx = {
    ui,
    root: doc.getElementById('root') as HTMLElement,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: (method: string, args?: unknown[]) => memoryPanel(h, method, args ?? []),
  };
  const tick = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const buttonNamed = (label: string): HTMLButtonElement | undefined =>
    [...ctx.root.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);

  const globals = globalThis as unknown as { prompt?: (message: string, value: string) => string | null };
  const original = globals.prompt;
  const seen: string[] = [];
  globals.prompt = (_message, value) => {
    seen.push(value);
    return value;
  };
  try {
    await client.panels['memory']?.mount(ctx as never);
    await tick();
    buttonNamed('搜索')?.click();
    await tick();
    const edit = buttonNamed('编辑');
    assert.ok(edit, '搜索结果里应有编辑按钮');
    edit.click();
    await tick();
  } finally {
    globals.prompt = original;
  }
  assert.deepEqual(seen, [full], '提示框的默认值必须是全文，不是截断片段');
  assert.equal(readState(h).records[0].text, full, '按确定后正文逐字不变');
});
