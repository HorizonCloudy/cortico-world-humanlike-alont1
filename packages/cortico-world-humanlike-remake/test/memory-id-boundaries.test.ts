import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { MemoryBundle } from '../src/implementations/memory/bundle.ts';
import {
  MEMORY_PACK_ID,
  memoryAskPrivate,
  memoryAuthorizeAndExec,
  memoryExec,
  memoryHarness,
  memoryPanel,
  type MemoryHarness,
} from './helpers/memory-pack.ts';
import { textOf } from './helpers/world.ts';

async function remember(h: MemoryHarness, text: string) {
  const { after } = await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  assert.match(after, /记好了/, text + ' ' + after);
}

async function withRecords(t: TestContext, texts: string[]) {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  for (const text of texts) await remember(h, text);
  return h;
}

const backup = (h: MemoryHarness) => memoryPanel(h, 'export', [{ confirmPack: true }]) as Promise<MemoryBundle>;

async function checkRecords(h: MemoryHarness, texts: string[]) {
  const { records, review } = await backup(h);
  assert.deepEqual(records.map((r) => r.text).sort(), [...texts].sort());
  assert.equal(new Set(records.map((r) => r.id)).size, texts.length);
  for (const { id, text } of records) {
    assert.ok(Number.isSafeInteger(Number(id.slice(1))), id);
    const result = textOf(await memoryExec(h, 'memory', 'memory_inspect', { id }));
    assert.ok(result.includes(text), result);
  }
  return { records, review };
}

for (const gap of [1, 2]) {
  test(`导入比安全整数上限小 ${gap} 的编号后，连续新记仍能逐条读回`, async (t) => {
    const h = await withRecords(t, ['周五去看展。']);
    const bundle = await backup(h);
    const id = 'm' + (Number.MAX_SAFE_INTEGER - gap);
    bundle.records[0]!.id = id;
    bundle.review[0]!.evidenceIds = [id];
    await memoryPanel(h, 'import', [bundle, 'replace']);
    await remember(h, '周六去写生。');
    await remember(h, '周日去游泳。');
    const { records, review } = await checkRecords(h, ['周五去看展。', '周六去写生。', '周日去游泳。']);
    assert.deepEqual(review[0]!.evidenceIds, [records.find((r) => r.text === '周五去看展。')!.id]);
  });
}

test('旧档计数器到达上限后，仍能避开在用和同一范围已删的编号', async (t) => {
  const h = await withRecords(t, ['屋外下雨。', '伞在车里。', '门口有雨衣。']);
  await memoryPanel(h, 'remove', ['m2']);
  const path = join(h.stateRoot, MEMORY_PACK_ID, 'memory', 'index.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...state, nextId: Number.MAX_SAFE_INTEGER }));
  await remember(h, '雨停了。');
  await remember(h, '天晴了。');
  const { records } = await checkRecords(h, ['屋外下雨。', '门口有雨衣。', '雨停了。', '天晴了。']);
  assert.equal(records.find((r) => r.id === 'm1')?.text, '屋外下雨。');
  assert.equal(records.find((r) => r.id === 'm3')?.text, '门口有雨衣。');
  assert.ok(!records.some((r) => r.id === 'm2'));
});

test('合并一份含高位编号和两个重号的副本时，原记录和审核证据各自可读', async (t) => {
  const h = await withRecords(t, ['窗台有花。', '书桌靠墙。']);
  const other = await withRecords(t, ['这个梗真好笑。', '小猫睡着了。', '茶壶在架上。']);
  const bundle = await backup(other);
  const last = bundle.records.pop()!;
  last.id = 'm' + (Number.MAX_SAFE_INTEGER - 2);
  bundle.records.unshift(last);
  const report = await memoryPanel(h, 'import', [bundle, 'merge']) as { imported: number };
  assert.equal(report.imported, 3);
  const { records, review } = await checkRecords(h, [
    '窗台有花。', '书桌靠墙。', '这个梗真好笑。', '小猫睡着了。', '茶壶在架上。',
  ]);
  assert.equal(records.find((r) => r.id === 'm1')?.text, '窗台有花。');
  assert.equal(records.find((r) => r.id === 'm2')?.text, '书桌靠墙。');
  const idiom = review.find((r) => r.kind === 'idiom');
  assert.deepEqual(idiom?.evidenceIds, [records.find((r) => r.text === '这个梗真好笑。')!.id]);
});
