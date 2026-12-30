import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ExportAuditStore } from '../src/export-audit.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { OperationJournal } from '../src/operation-journal.ts';
import { ReceiptReviewPanel, invokeReceipts } from '../src/receipt-panel.ts';
import {
  RECEIPTS_PANEL,
  ReceiptStore,
  receiptVersion,
  type Receipt,
  type ReceiptBase,
} from '../src/receipts.ts';
import { ManualClock } from './helpers/clock.ts';
import { tempDir } from './helpers/pack.ts';

const SESSION = 'session-r2';

const tool = (toolId: string) => ({ pack: { id: 'p-r2', version: '1.0.0' }, toolId, moduleId: 'm' });

const baseOf = (operationId: string, toolId = 'write-tool'): ReceiptBase => ({
  sessionId: SESSION,
  operationId,
  dedupeKey: `dedupe-${operationId}-${toolId}`,
  replayScope: 'ab'.repeat(32),
  tool: tool(toolId),
  access: 'write',
});

interface SignedWorld {
  readonly store: ReceiptStore;
  readonly journal: OperationJournal;
  readonly panel: ReceiptReviewPanel;
  readonly call: (method: string, ...args: unknown[]) => unknown;
  readonly failNotify: { value: boolean };
}

/** 同一数据目录上的真实签名账本：开两个独立 World 视图模拟跨实例核对。 */
function signedWorld(
  dir: string,
  path: string,
  integrity: RecordIntegrity,
  clock: ManualClock,
  options: { readonly notify?: boolean } = {},
): SignedWorld {
  const failNotify = { value: false };
  const store = new ReceiptStore(path, {
    integrity,
    now: () => clock.wallNow(),
    ...(options.notify === true
      ? {
          onWrite: () => {
            if (failNotify.value) throw new Error('基线 noteWrite 落盘失败');
          },
        }
      : {}),
  });
  const journal = new OperationJournal({
    receipts: store,
    clock,
    write: (_what, _phase, save) => save(),
  });
  const audit = new ExportAuditStore({ path: join(dir, 'export-audit.json'), integrity, now: () => clock.wallNow() });
  const panel = new ReceiptReviewPanel({ store, journal, clock, audit, write: (_what, save) => save() });
  const call = (method: string, ...args: unknown[]) =>
    invokeReceipts(store, method, args, panel) as unknown;
  return { store, journal, panel, call, failNotify };
}

function tempFixture(t: TestContext): { dir: string; path: string; integrity: RecordIntegrity; clock: ManualClock } {
  const dir = tempDir('humanlike-receipt-r2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: dir }));
  return { dir, path: join(dir, 'receipts.json'), integrity, clock: new ManualClock() };
}

test('CR-1 另一个 World 核对落盘后，本 World 的旧未决内存标记与已核对回执对齐（未落盘的标记仍保留）', async (t) => {
  const { dir, path, integrity, clock } = tempFixture(t);
  const a = signedWorld(dir, path, integrity, clock);
  const base = baseOf('op-cross-review');

  const realTransition = a.store.transition.bind(a.store);
  let failDisk = false;
  a.store.transition = (b: ReceiptBase, patch) => {
    if (failDisk && patch.status === 'unknown') throw new Error('模拟磁盘写失败');
    return realTransition(b, patch);
  };

  // 第一次：正常落盘 unknown，A 内存也有未决标记。
  failDisk = false;
  const runFailing = async (b: ReceiptBase, msg: string) => {
    const out = await a.journal.execute({
      base: b,
      implementation: { id: 'pack.run', description: '测试', permissions: [], run: async () => { throw new Error(msg); } },
      args: {},
      store: {} as never,
      turn: undefined,
      signal: undefined,
    });
    assert.equal(out.text.includes('结果未知'), true);
  };
  await runFailing(base, '第一次部分写入');
  assert.ok(a.journal.unresolved(base) !== undefined, 'A 内存有未决标记');

  // 落盘失败的另一个操作：内存有标记、磁盘没有该回执终态——标记必须保留。
  const lostDiskBase = baseOf('op-lost-disk');
  failDisk = true;
  const beforeDisk = realTransition(lostDiskBase, { status: 'running', summary: '执行中', text: '' });
  assert.ok(beforeDisk);
  await runFailing(lostDiskBase, '写了但没存进盘');
  failDisk = false;
  assert.ok(a.journal.unresolved(lostDiskBase) !== undefined, '回执没落盘时内存标记不能被误清');

  // World B 打开同一目录，对第一个 operation 做人工核对「已执行」。
  const b = signedWorld(dir, path, integrity, clock);
  const pendingB = b.call('pending') as Array<{ operationId: string; version: string }>;
  const target = pendingB.find((r) => r.operationId === 'op-cross-review');
  assert.ok(target, 'B 能看到这条未决记录');
  const previewB = b.call('previewReview', SESSION, 'op-cross-review', 'executed', target.version) as { token: string };
  b.call('confirmReview', previewB.token);

  // 回到 World A（同一个 World 对象、不重启）：旧内存标记不得再盖过磁盘上已核对的终态回执。
  assert.equal(a.journal.unresolved(base), undefined, '另一个 World 已核对落盘，A 的旧标记应被对齐清除');
  const replayed = a.journal.replay(base);
  assert.ok(replayed !== undefined && !('failed' in replayed && replayed.failed === true), '原号重投应回放核对后的成功结果');
  assert.match(replayed.text, /人工核对已执行/);

  // 而没落盘的那个操作标记仍保留。
  assert.ok(a.journal.unresolved(lostDiskBase) !== undefined, '没有已落盘核对结果的标记继续保留');
});

test('CR-2 预览后发生无关回执写入：未变化的行与核对记录预览仍然有效；真改过的行仍拒绝', async (t) => {
  const { dir, path, integrity, clock } = tempFixture(t);
  const w = signedWorld(dir, path, integrity, clock);

  for (const id of ['op-keep', 'op-other']) {
    const b = baseOf(id);
    w.store.transition(b, { status: 'running', summary: '执行中', text: '' });
    w.store.transition(b, { status: 'unknown', summary: '未知', text: '部分结果', error: '超时' });
  }
  const keepRow = w.store.get(SESSION, 'op-keep')!;
  const previewKeep = w.call(
    'previewReview', SESSION, 'op-keep', 'executed', receiptVersion(keepRow),
  ) as { token: string };

  // 预览后另一实例先写无关回执，再由本实例 w.store 做一次无关写入：
  // w.store 重读磁盘并替换缓存里的行对象，目标行字段完全不变、但对象引用已不同。
  const other = signedWorld(dir, path, integrity, clock);
  const otherBase = baseOf('op-unrelated');
  other.store.transition(otherBase, { status: 'running', summary: '执行中', text: '' });
  other.store.transition(otherBase, { status: 'unknown', summary: '无关未知', text: '', error: '超时' });
  w.store.transition(baseOf('op-local-unrelated'), { status: 'succeeded', summary: '本实例无关写入', text: 'ok' });
  const rereadKeep = w.store.get(SESSION, 'op-keep');
  assert.notEqual(rereadKeep, keepRow, '前提：缓存重读已替换对象引用');
  assert.deepEqual(rereadKeep, keepRow, '前提：目标行值完全未变');
  assert.equal(receiptVersion(rereadKeep!), receiptVersion(keepRow));

  const confirmed = w.call('confirmReview', previewKeep.token) as { id: string };
  assert.ok(confirmed.id, '目标行本身未变化，无关写入不应让预览失效');

  // 反向：预览后目标行本身变了，必须拒绝且不改写它。
  const rowC = w.store.get(SESSION, 'op-other')!;
  const previewC = w.call(
    'previewReview', SESSION, 'op-other', 'executed', receiptVersion(rowC),
  ) as { token: string };
  const third = signedWorld(dir, path, integrity, clock);
  third.store.transition(baseOf('op-other'), {
    status: 'unknown', summary: '后来补写的未知', text: '新正文', error: '后来的错误',
  });
  assert.throws(() => w.call('confirmReview', previewC.token), /变化|刷新|已变化/);
  assert.equal(w.store.get(SESSION, 'op-other')?.text !== rowC.text || w.store.get(SESSION, 'op-other')?.status !== rowC.status, true);

  // 导出预览：预览后无关回执写入（核对审计未变）不应让 export 预览失效。
  const freshReviewTarget = w.store.get(SESSION, 'op-other')!;
  const pv2 = w.call(
    'previewReview', SESSION, 'op-other', 'not-executed', receiptVersion(freshReviewTarget),
  ) as { token: string };
  w.call('confirmReview', pv2.token);

  const oldReviews = w.store.recentReviews();
  const exPreview = w.call('previewExport', 'p-r2') as { token: string };
  other.store.transition(baseOf('op-unrelated-2'), { status: 'succeeded', summary: '无关成功', text: 'ok' });
  w.store.transition(baseOf('op-local-unrelated-2'), { status: 'succeeded', summary: '本实例无关成功 2', text: 'ok' });
  const newReviews = w.store.recentReviews();
  assert.notEqual(newReviews[0], oldReviews[0], '前提：核对记录缓存对象已重解析为新引用');
  assert.deepEqual(newReviews, oldReviews, '前提：核对记录值未变');
  const exported = w.call('confirmExport', exPreview.token) as { records: unknown[] };
  assert.ok(Array.isArray(exported.records) && exported.records.length >= 2, '核对记录未变化时导出预览仍然有效');
});

test('CR-3 旧缓存的未决行被拒绝覆盖新磁盘状态时，先同步缓存再抛错（后续 pending 能刷到新行）', async (t) => {
  const { dir, path, integrity, clock } = tempFixture(t);
  const a = signedWorld(dir, path, integrity, clock);
  const b = baseOf('op-stale-cache');
  a.store.transition(b, { status: 'running', summary: '执行中', text: '' });

  // B 缓存了 running 行。
  const reader = signedWorld(dir, path, integrity, clock);
  const cachedRow: Receipt | undefined = reader.store.get(SESSION, 'op-stale-cache');
  assert.equal(cachedRow?.status, 'running');

  // 另一个实例把磁盘上的这行从 running 写成 unknown。
  a.store.transition(b, { status: 'unknown', summary: '超时收尾', text: '部分', error: '超时' });

  // reader 拿旧 running 行去核对：必须拒绝旧预览，同时把缓存更新成磁盘最新。
  assert.throws(() => reader.store.review(cachedRow!, 'executed'), /变化/);
  assert.equal(reader.store.get(SESSION, 'op-stale-cache')?.status, 'unknown', '拒绝旧预览后缓存必须已同步磁盘最新状态');

  // 随后走面板 pending → preview → confirm 能一次完成，不会反复失败。
  const pending = reader.call('pending') as Array<{ operationId: string; version: string; status: string }>;
  const row = pending.find((item) => item.operationId === 'op-stale-cache');
  assert.equal(row?.status, 'unknown');
  const pv = reader.call('previewReview', SESSION, 'op-stale-cache', 'executed', row!.version) as { token: string };
  reader.call('confirmReview', pv.token);
});

test('CR-4 onWrite 基线通知抛错发生在落盘之后：不把已提交事务报成失败，人工核对与 journal 收尾都完成', async (t) => {
  const { dir, path, integrity, clock } = tempFixture(t);
  const w = signedWorld(dir, path, integrity, clock, { notify: true });

  // 正常执行路径：工具成功返回，onWrite 抛错不应把已落盘的 succeeded 改成 unknown。
  const baseOk = baseOf('op-notify-exec');
  w.failNotify.value = true;
  const okOut = await w.journal.execute({
    base: baseOk,
    implementation: { id: 'builtin.test', description: '测试', permissions: [], run: async () => ({ text: '执行成功正文' }) },
    args: {},
    store: {} as never,
    turn: undefined,
    signal: undefined,
  });
  assert.equal(okOut.text, '执行成功正文', '已提交的成功结果不能因基线通知抛错变成失败/未知');
  assert.equal(w.store.get(SESSION, 'op-notify-exec')?.status, 'succeeded');
  assert.equal(w.journal.unresolved(baseOk), undefined);

  // 人工核对路径：confirmReview 落盘成功后 onWrite 抛错，仍返回核对结果并完成 journal.reviewed 清理。
  w.failNotify.value = false;
  const baseR = baseOf('op-notify-review');
  w.store.transition(baseR, { status: 'running', summary: '执行中', text: '' });
  w.store.transition(baseR, { status: 'unknown', summary: '未知', text: '', error: '超时' });
  const pending = w.call('pending') as Array<{ operationId: string; version: string }>;
  const row = pending.find((item) => item.operationId === 'op-notify-review')!;
  const pv = w.call('previewReview', SESSION, 'op-notify-review', 'executed', row.version) as { token: string };
  w.failNotify.value = true;
  const review = w.call('confirmReview', pv.token) as { id: string; decision: string };
  assert.equal(review.decision, 'executed', '已提交的核对不应向面板报失败');
  assert.equal(w.store.get(SESSION, 'op-notify-review')?.reviewId, review.id);
  assert.equal(w.journal.unresolved(baseR), undefined, '核对落盘后 journal 未决标记必须已清理');
});
