/**
 * memory-2 图片模式（#17）：
 * - 无解码器/无 blob：内容哈希退回上下文哈希 + 表情/贴纸/旁边文字标签，与文本同索引可检索；
 * - 有 blob：按字节 sha256 前缀哈希，同一字节同一哈希，不同字节不同记录；
 * - 图片按人隔离，按人删除后不可检索、导出里也不再出现；
 * - 默认路径零网络、零模型。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  MEMORY_GROUP_SESSION,
  MEMORY_PACK_ID,
  MEMORY_SENDER_A,
  MEMORY_SESSION_A,
  MEMORY_SESSION_B,
  memoryAsk,
  memoryAskPrivate,
  memoryAskPrivateB,
  memoryAuthorizeAndExec,
  memoryExec,
  memoryHarness,
  type MemoryHarness,
} from './helpers/memory-pack.ts';
import { pushIncoming, textOf } from './helpers/world.ts';

const statePath = (h: MemoryHarness): string => join(h.stateRoot, MEMORY_PACK_ID, 'memory', 'index.json');

interface StoredRecord {
  id: string;
  kind?: string;
  text: string;
  hash: string;
  personId?: string;
  media?: { contentHash: string; mime?: string; bytes?: number; tags: string[] };
  vector: number[];
}

const storedRecords = (h: MemoryHarness): StoredRecord[] =>
  (JSON.parse(readFileSync(statePath(h), 'utf8')) as { records: StoredRecord[] }).records;

test('图片 tags 模式：没有字节时用上下文哈希与标签，和文本记录同一索引可检索', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '看我发的表情');
  const { after } = await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', {
    text: '狗头表情',
    image: true,
    tags: ['表情包'],
    nearbyText: '哈哈 😂',
  });
  assert.match(after, /记好了 \[m1\]/);
  assert.match(after, /\[图片\]/);

  const record = storedRecords(h)[0]!;
  assert.equal(record.kind, 'image');
  // 没有 blob：哈希是 8 位 FNV 十六进制，不是 sha256 前缀。
  assert.match(record.media!.contentHash, /^[0-9a-f]{8}$/);
  assert.equal(record.hash, record.media!.contentHash);
  assert.ok(record.media!.tags.includes('表情包'));
  assert.ok(record.media!.tags.includes('😂'), '旁边文字里的表情要进标签');
  assert.equal(record.media!.bytes, undefined);

  // 与文本记录同一套检索：按标签找得到。
  const recall = textOf(await memoryExec(h, 'memory', 'memory_recall', { query: '表情包 狗头' }));
  assert.match(recall, /\[m1\]/);
  assert.match(recall, /\[图\]/);

  // 详情带图片行，注入块也带图标记。
  const detail = textOf(await memoryExec(h, 'memory', 'memory_inspect', { id: 'm1' }));
  assert.match(detail, /图片：表情包/);
  const note = await memoryAskPrivate(h, '刚才那个表情');
  assert.match(note ?? '', /\[图\]/);
  assert.equal(h.fetchCalls(), 0);
});

test('有 blob 时按字节哈希：同一字节合并、不同字节另记，mime 与字节数如实记录', async (t) => {
  const first = new TextEncoder().encode('PNG-BYTES-ONE');
  const second = new TextEncoder().encode('PNG-BYTES-TWO');
  const h = await memoryHarness(t, {
    events: [
      {
        cursor: 1,
        type: 'test.message',
        ts: new Date('2026-12-18T00:00:00Z').toISOString(),
        source: 'test',
        origin: 'external',
        text: '发了一张图',
        senderKey: 'private:u-a',
        blobs: [{ handle: 'log:img-1', mime: 'image/png', fallbackText: '图片一' }],
      },
    ],
    blobs: {
      'log:img-1': { bytes: first, mime: 'image/png' },
      'log:img-2': { bytes: second, mime: 'image/jpeg' },
    },
  });
  await memoryAskPrivate(h, '发了一张图');
  // 显式句柄走 blob 端口；自动路径只认当轮来信的附件（见下面的用例）。
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', {
    text: '第一张',
    image: true,
    handle: 'log:img-1',
  });
  const one = storedRecords(h)[0]!;
  assert.match(one.media!.contentHash, /^sha256-[0-9a-f]{16}$/);
  assert.equal(one.media!.mime, 'image/png');
  assert.equal(one.media!.bytes, first.byteLength);

  // 同一字节再记一次：内容哈希相同，走去重分支。
  const again = textOf(
    await memoryExec(h, 'memory', 'memory_remember', {
      text: '第一张',
      image: true,
      handle: 'log:img-1',
      importance: 0.9,
    }),
  );
  assert.match(again, /这条已经记过 \[m1\]/);
  assert.equal(storedRecords(h).length, 1);

  // 不同字节：另记一条，哈希不同。
  await memoryExec(h, 'memory', 'memory_remember', {
    text: '第二张',
    image: true,
    handle: 'log:img-2',
  });
  const records = storedRecords(h);
  assert.equal(records.length, 2);
  assert.notEqual(records[0]!.media!.contentHash, records[1]!.media!.contentHash);
  assert.equal(records[1]!.media!.mime, 'image/jpeg');
  assert.equal(h.fetchCalls(), 0);
});

test('图片按人隔离：A 的图片不出现在 B 的附注与检索里', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_SESSION_A, MEMORY_SESSION_B] });
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', {
    text: '只属于 A 的贴纸',
    image: true,
    tags: ['狗头'],
  });

  const noteB = await memoryAskPrivateB(h, '狗头贴纸');
  assert.ok(noteB === null || !noteB.includes('只属于 A 的贴纸'), `B 不应看到 A 的图片：\n${noteB ?? ''}`);
  const recallB = textOf(await memoryExec(h, 'memory', 'memory_recall', { query: '狗头' }, { session: MEMORY_SESSION_B }));
  assert.match(recallB, /没有找到相关记忆/);

  const exportB = textOf(
    await memoryExec(h, 'memory', 'memory_inspect', { person: 'u-b', export: true }, { session: MEMORY_SESSION_B }),
  );
  assert.doesNotMatch(exportB, /只属于 A 的贴纸/);
});

test('按人导出带图片与人物向量；按人删除后图片不可检索、导出为空', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '普通往事' }, { operationId: 'op-text' });
  await memoryExec(h, 'memory', 'memory_remember', {
    text: '紫色贴纸',
    image: true,
    tags: ['贴纸'],
  });

  const exported = textOf(await memoryExec(h, 'memory', 'memory_inspect', { person: 'u-a', export: true }));
  assert.match(exported, /"format": "humanlike-memory-bundle"/);
  assert.match(exported, /"version": 1/);
  assert.match(exported, /"kind": "image"/);
  assert.match(exported, /"contentHash"/);
  assert.match(exported, /"personId": "u-a"/);
  // 导出不含向量本体（记录与人物元数据都只给可解释字段）。
  // 工具回执前面会带模块详细正文，JSON 从第一个 { 开始。
  const bundle = JSON.parse(exported.slice(exported.indexOf('{'))) as {
    records: Array<Record<string, unknown>>;
    derived: { people: Array<Record<string, unknown>>; edges: unknown[] };
    review: Array<Record<string, unknown>>;
  };
  for (const record of bundle.records) assert.equal(record['vector'], undefined);
  assert.ok(bundle.derived.people.length >= 1, '导出带人物元数据');
  for (const person of bundle.derived.people) {
    assert.equal(person['overall'], undefined);
    assert.ok(!JSON.stringify(person).includes('"vector"'), '人物元数据不带向量');
  }
  assert.ok(bundle.review.length >= 1, '导出带审核候选');
  assert.ok(bundle.review.every((candidate) => candidate['personId'] === 'u-a'));

  const { after } = await memoryAuthorizeAndExec(h, 'memory', 'memory_forget', { person: 'u-a' }, { operationId: 'op-del' });
  assert.match(after, /含图片、关系边与审核候选/);

  const recall = textOf(await memoryExec(h, 'memory', 'memory_recall', { query: '紫色贴纸' }));
  assert.match(recall, /没有找到相关记忆/);
  const note = await memoryAskPrivate(h, '紫色贴纸还记得吗');
  assert.ok(note === null || !note.includes('紫色贴纸'), `删除后不应注入：\n${note ?? ''}`);
  const afterExport = textOf(
    await memoryExec(h, 'memory', 'memory_inspect', { person: 'u-a', export: true, limit: 5 }),
  );
  assert.doesNotMatch(afterExport, /紫色贴纸/);
  const empty = JSON.parse(afterExport.slice(afterExport.indexOf('{'))) as {
    records: unknown[];
    derived: { people: unknown[]; edges: unknown[] };
    review: unknown[];
  };
  assert.deepEqual(empty.records, []);
  assert.deepEqual(empty.derived.people, []);
  assert.deepEqual(empty.derived.edges, []);
  assert.deepEqual(empty.review, []);
  assert.equal(h.fetchCalls(), 0);
});

test('自动选图只认当轮来信：本轮唯一附件用字节哈希；没有图就退回上下文哈希并如实回执', async (t) => {
  const autoBytes = new TextEncoder().encode('AUTO-IMAGE-BYTES');
  const h = await memoryHarness(t, {
    blobs: { 'log:auto': { bytes: autoBytes, mime: 'image/webp' } },
  });
  await memoryAsk(h, '看这张图', {
    senderKey: MEMORY_SENDER_A,
    sessionKey: MEMORY_SESSION_A,
    sender: 'u-a',
    blobs: [{ handle: 'log:auto', mime: 'image/webp', fallbackText: '一张图' }],
  });
  const { after } = await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { image: true, tags: ['截图'] },
    { operationId: 'op-auto' },
  );
  assert.match(after, /记好了/);
  assert.doesNotMatch(after, /没有拿到图片字节/);
  const auto = storedRecords(h)[0]!;
  assert.match(auto.media!.contentHash, /^sha256-[0-9a-f]{16}$/);
  assert.equal(auto.media!.mime, 'image/webp');
  assert.equal(auto.media!.bytes, autoBytes.byteLength);

  // 下一轮没有图片：绝不借用上一轮的字节。
  await memoryAskPrivate(h, '这轮只有文字');
  const next = textOf(
    await memoryExec(h, 'memory', 'memory_remember', { image: true, text: '没有图的一轮', tags: ['普通'] }),
  );
  assert.match(next, /没有拿到图片字节/);
  const plain = storedRecords(h)[1]!;
  assert.match(plain.media!.contentHash, /^[0-9a-f]{8}$/);
  assert.equal(plain.media!.bytes, undefined);
});

test('群聊同一轮多人各发一张图：不猜是哪张，退回上下文哈希', async (t) => {
  const h = await memoryHarness(t, {
    scopes: [MEMORY_GROUP_SESSION],
    blobs: {
      'log:a': { bytes: new TextEncoder().encode('A'), mime: 'image/png' },
      'log:b': { bytes: new TextEncoder().encode('B'), mime: 'image/jpeg' },
    },
  });
  await pushIncoming(h.host, 'A 发图', {
    senderKey: 'group:g1',
    sessionKey: MEMORY_GROUP_SESSION,
    meta: { sender: { openid: 'u-a' } },
    blobs: [{ handle: 'log:a', mime: 'image/png', fallbackText: 'A 的图' }],
  });
  await pushIncoming(h.host, 'B 发图', {
    senderKey: 'group:g1',
    sessionKey: MEMORY_GROUP_SESSION,
    meta: { sender: { openid: 'u-b' } },
    blobs: [{ handle: 'log:b', mime: 'image/jpeg', fallbackText: 'B 的图' }],
  });
  await h.host.renderNext();
  const { after } = await memoryAuthorizeAndExec(
    h,
    'memory',
    'memory_remember',
    { image: true, text: '群里的图', person: 'u-a' },
    { operationId: 'op-group-image', session: MEMORY_GROUP_SESSION },
  );
  assert.match(after, /没有拿到图片字节/);
  assert.match(storedRecords(h)[0]!.media!.contentHash, /^[0-9a-f]{8}$/);
});
