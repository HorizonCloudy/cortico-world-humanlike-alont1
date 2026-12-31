/**
 * 外部审查 #134 的 World 级回归：
 * 134-01 降档后删除记忆仍要清掉回执正文（256 刚好满额 / 257 存量超额，原号与新号都不能回放旧正文）；
 * 134-02 重新挂载后旧实例晚到的收尾按操作合并，不覆盖新账本（成功、失败、未知三种情况）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HumanlikeRemakeWorld, RECEIPTS_PANEL, type Receipt, type ReceiptBase } from '../src/index.ts';
import { REDACTED_MARKER } from '../src/deletion.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { OperationJournal } from '../src/operation-journal.ts';
import { ReceiptStore } from '../src/receipts.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { ManualClock } from './helpers/clock.ts';
import { askPrivate, authorizeAndExec, exec, harness, invokePanel, type DefaultHarness } from './helpers/default-pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import {
  MEMORY_PACK_ID, MEMORY_PACK_VERSION, MEMORY_SESSION_A, memoryAskPrivate, memoryAuthorizeAndExec,
  memoryExec, memoryHarness, memoryPanel, type MemoryHarness,
} from './helpers/memory-pack.ts';
import { PACKAGE_DIR, isFailed, textOf } from './helpers/world.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function openWorld<T extends DefaultHarness | MemoryHarness>(
  t: TestContext,
  h: T,
  cfg: T['cfg'],
  clock?: ManualClock,
): Promise<T> {
  const world = new HumanlikeRemakeWorld({
    cfg, botDir: h.botDir, dataDir: h.dataDir, packageDir: PACKAGE_DIR, timezone: 'UTC',
    ...(clock === undefined ? {} : { clock }),
  });
  t.after(async () => { await world.stop(); });
  const host = makeFakeHost();
  await world.start(host);
  return { ...h, world, host };
}

const demoTool = {
  pack: { id: MEMORY_PACK_ID, version: MEMORY_PACK_VERSION }, toolId: 'memory_remember', moduleId: 'memory',
};

function seedPending(dataDir: string, count: number, clock: ManualClock): void {
  const path = join(dataDir, 'humanlike-remake', 'receipts.json');
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir }));
  const store = new ReceiptStore(path, { integrity, scale: 2, now: () => clock.wallNow() });
  for (let i = 0; i < count; i += 1) {
    store.transition(
      { sessionId: MEMORY_SESSION_A, operationId: `seed-${i}`, dedupeKey: `seed-key-${i}`, tool: demoTool, access: 'write' },
      { status: 'running', summary: `保留的未决记录 ${i}`, text: '' },
    );
  }
  assert.equal(store.capacity().pending.used, count);
}

const baseOf = (row: Receipt): ReceiptBase => ({
  sessionId: row.sessionId,
  operationId: row.operationId,
  dedupeKey: row.dedupeKey,
  ...(row.replayScope === undefined ? {} : { replayScope: row.replayScope }),
  ...(row.access === undefined ? {} : { access: row.access }),
  tool: row.tool,
});

for (const pendingCount of [256, 257] as const) {
  test(`降档后删除记忆（未决 ${pendingCount} 条）：${pendingCount === 257 ? '存量超额仍清掉回执正文' : '刚好满额清掉回执正文'}，原号与新号都读不到旧正文`, async (t) => {
    const clock = new ManualClock();
    const h = await memoryHarness(t, { start: false, clock });
    const secret = '暗号是风铃草耳环';
    seedPending(h.dataDir, pendingCount, clock);
    // 2 倍容量下写入一条记忆并查过一次；首次进入只有已签名账本，需人工确认基线。
    const first = await openWorld(t, h, { ...h.cfg, receiptCapacityScale: 2 }, clock);
    await first.world.webUi().invoke!('authorization', 'acceptBaseline', []);
    await memoryAskPrivate(first, '在吗');
    assert.match(
      (await memoryAuthorizeAndExec(first, 'memory', 'memory_remember', { text: secret }, { operationId: 'op-remember' })).after,
      /记好了 \[m1\]/,
    );
    const recalled = await memoryExec(first, 'memory', 'memory_recall', { query: secret }, { operationId: 'op-recall' });
    assert.match(textOf(recalled), /风铃草/);
    await first.world.stop();

    // 降至 1 倍重启：257 条时账本已超额，256 条时刚好满额。
    const second = await openWorld(t, h, { ...h.cfg, receiptCapacityScale: 1 }, clock);
    await memoryAskPrivate(second, '回来啦');
    const preview = await memoryPanel(second, 'deletePreview', [{ person: 'u-a' }]) as {
      recordIds: string[]; preview: { receipts: number; refusal?: string };
    };
    assert.deepEqual(preview.recordIds, ['m1']);
    assert.ok(preview.preview.receipts >= 2, `写入与查询回执都应命中：${preview.preview.receipts}`);
    assert.equal(preview.preview.refusal, undefined, '脱敏不扩大占用，预览不应报告无法清除');
    const removed = await memoryPanel(second, 'remove', ['m1']) as { removed: string; cascadeError?: string };
    assert.equal(removed.removed, 'm1');
    assert.equal(removed.cascadeError, undefined, '删除成功时必须已经清掉回执正文');
    const path = join(h.dataDir, 'humanlike-remake', 'receipts.json');
    assert.doesNotMatch(readFileSync(path, 'utf8'), new RegExp(secret));
    assert.doesNotMatch(readFileSync(path, 'utf8'), /风铃草/);
    await second.world.stop();

    // 恢复 2 倍重启：正文仍是占位符，原号与新号重投都只拿到占位提示，不重新执行。
    const third = await openWorld(t, h, { ...h.cfg, receiptCapacityScale: 2 }, clock);
    await memoryAskPrivate(third, '还在吗');
    const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: h.dataDir }));
    const reopened = new ReceiptStore(path, { integrity, scale: 2, now: () => clock.wallNow() });
    assert.equal(reopened.error(), undefined);
    assert.equal(reopened.capacity().over, undefined, '恢复容量后不再超额');
    assert.equal(reopened.capacity().pending.used, pendingCount, '未决条数未被脱敏改变');
    assert.equal(reopened.capacity().writes.used, pendingCount + 1, '写入保护数不因脱敏增减');
    for (const operationId of ['op-remember-do', 'op-recall']) {
      const row = reopened.get(MEMORY_SESSION_A, operationId);
      assert.ok(row, operationId);
      assert.equal(row.status, 'succeeded');
      assert.equal(row.text, REDACTED_MARKER);
      assert.equal(row.summary, REDACTED_MARKER);
      assert.equal(row.error, undefined);
      assert.equal(row.reviewId, undefined);
    }
    const journal = new OperationJournal({ receipts: reopened, clock, write: (_, __, save) => save() });
    for (const operationId of ['op-remember-do', 'op-recall']) {
      const base = baseOf(reopened.get(MEMORY_SESSION_A, operationId)!);
      for (const reply of [
        journal.replay(base),
        journal.duplicate({ ...base, operationId: `${operationId}-new` }),
      ]) {
        assert.ok(reply, `${operationId} 重投应有回放`);
        assert.equal(reply.failed, undefined);
        assert.doesNotMatch(reply.text, new RegExp(`${secret}|风铃草`));
        assert.match(reply.text, /已删除：正文已脱敏/);
      }
    }
    // 恢复容量后再查询：同内容命中已保留的回执（占位提示）；即使重新执行也不会找回已删记忆。
    const afterRestore = await memoryExec(third, 'memory', 'memory_recall', { query: secret }, { operationId: 'op-after-restore' });
    assert.doesNotMatch(textOf(afterRestore), new RegExp(`${secret}|风铃草`));
    assert.match(textOf(afterRestore), /已删除：正文已脱敏|没有找到相关记忆/);
  });
}

for (const outcome of ['success', 'failed', 'unknown'] as const) {
  test(`重新挂载后旧实例晚到的${outcome === 'success' ? '成功' : outcome === 'failed' ? '失败' : '结果未知'}按操作合并不覆盖新账本`, async (t) => {
    const writes = t.mock.method(IMPLEMENTATIONS.get('builtin.affinity_update')!, 'run');
    // 旧 World 留下一条未决（life_now 抛错）和一条延迟查询（mind_list 等门闩）。
    t.mock.method(IMPLEMENTATIONS.get('builtin.life_now')!, 'run').mock.mockImplementation(async () => {
      throw new Error('旧账未知原因');
    });
    const started = deferred();
    const gate = deferred();
    t.mock.method(IMPLEMENTATIONS.get('builtin.mind_list')!, 'run').mock.mockImplementation(async () => {
      started.resolve();
      await gate.promise;
      if (outcome === 'success') return { text: '迟到的查询结果' };
      if (outcome === 'failed') return { failed: true, text: '迟到失败' };
      throw new Error('迟到炸了');
    });

    const h = await harness(t, { start: false });
    const first = await openWorld(t, h, h.cfg);
    await askPrivate(first, '在吗');
    const unknownOutcome = await exec(first, 'life', 'life_now', {}, { operationId: 'op-old-unknown' });
    assert.equal(isFailed(unknownOutcome), true);
    assert.match(textOf(unknownOutcome), /未知/);
    const delayed = exec(first, 'mind', 'mind_list', {}, { operationId: 'op-delayed' });
    await started.promise;
    await first.world.stop();

    // 同目录启动新 World：先核对旧未决，再写入好感 +1。
    const second = await openWorld(t, h, h.cfg);
    await askPrivate(second, '回来啦');
    const invoke = second.world.webUi().invoke!;
    const pendingRows = await invoke(RECEIPTS_PANEL, 'pending', []) as Array<{
      sessionId: string; operationId: string; status: string; active: boolean; version: string;
    }>;
    const unknownRow = pendingRows.find((row) => row.operationId === 'op-old-unknown');
    assert.ok(unknownRow);
    assert.equal(unknownRow.status, 'unknown');
    assert.equal(unknownRow.active, false);
    const plan = await invoke(RECEIPTS_PANEL, 'previewReview', [
      unknownRow.sessionId, 'op-old-unknown', 'executed', unknownRow.version,
    ]) as { token: string };
    const review = await invoke(RECEIPTS_PANEL, 'confirmReview', [plan.token]) as { id: string };
    const args = { person: 'u-a', delta: 1, note: '只写一次' };
    assert.match((await authorizeAndExec(second, 'affinity', 'affinity_update', args, { operationId: 'op-aff' })).after, /记下了/);
    assert.equal(writes.mock.callCount(), 1);

    // 放行旧查询：旧实例带着旧缓存收尾，只能合并自己的操作。
    gate.resolve();
    const late = await delayed;
    if (outcome === 'success') {
      assert.equal(isFailed(late), false);
      assert.match(textOf(late), /迟到的查询结果/);
    } else if (outcome === 'failed') {
      assert.equal(isFailed(late), true);
      assert.match(textOf(late), /迟到失败/);
    } else {
      assert.equal(isFailed(late), true);
      assert.match(textOf(late), /未知/);
    }
    const receiptsPath = join(h.dataDir, 'humanlike-remake', 'receipts.json');
    const file = JSON.parse(readFileSync(receiptsPath, 'utf8')) as {
      reviews: Array<{ id: string }>;
      receipts: Array<{ operationId: string; status: string; reviewId?: string }>;
    };
    assert.equal(file.reviews.length, 1, '核对审计不能减少');
    assert.equal(file.reviews[0]!.id, review.id);
    assert.equal(file.receipts.find((row) => row.operationId === 'op-old-unknown')?.reviewId, review.id);
    assert.equal(file.receipts.find((row) => row.operationId === 'op-aff-do')?.status, 'succeeded', '成功写入行不能丢');
    const expected = outcome === 'success' ? 'succeeded' : outcome === 'failed' ? 'failed' : 'unknown';
    assert.equal(file.receipts.find((row) => row.operationId === 'op-delayed')?.status, expected);
    await second.world.stop();

    // 再重启并重投同号同参：命中已保留的成功回执，好感仍是 1。
    const third = await openWorld(t, h, h.cfg);
    await askPrivate(third, '还在吗');
    const retry = (operationId: string) => exec(third, 'affinity', 'affinity_update', args, { operationId });
    const firstTry = await retry('op-aff-do');
    if (isFailed(firstTry)) {
      // 重启后 B 级授权需重新确认，但不重新执行副作用。
      const pending = await invokePanel(third, 'pending') as Array<{ id: string; tool: { toolId: string } }>;
      const request = pending.find((item) => item.tool.toolId === 'affinity_update');
      assert.ok(request, textOf(firstTry));
      await invokePanel(third, 'confirm', [request.id]);
    }
    const replayed = await retry('op-aff-do');
    assert.equal(isFailed(replayed), false, textOf(replayed));
    assert.match(textOf(replayed), /记下了/);
    assert.equal(writes.mock.callCount(), 1, '成功回执保留，重复投递不重新执行');
    const lookup = await exec(third, 'affinity', 'affinity_lookup', { person: 'u-a' }, { operationId: 'op-lookup' });
    assert.match(textOf(lookup), /好感 1\/100/);
  });
}
