import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import client from '../webui/client.js';
import { RECEIPTS_PANEL, ReceiptStore } from '../src/index.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { ManualClock } from './helpers/clock.ts';
import { DEFAULT_PACK_ID, SESSION_A, askPrivate, authorizeAndExec, exec, harness } from './helpers/default-pack.ts';
import { writeWritableGate } from './helpers/pack-harness.ts';
import { isFailed, textOf } from './helpers/world.ts';

async function setup(t: TestContext) {
  const clock = new ManualClock();
  const h = await harness(t, { clock });
  const tool = IMPLEMENTATIONS.get('builtin.affinity_update')!;
  const runs = t.mock.method(tool, 'run');
  runs.mock.mockImplementationOnce(async () => { throw new Error('早先的部分结果甲乙丙'); });
  const args = { person: 'u-a', delta: 1, note: '包内参数' };
  await askPrivate(h, '在吗');
  assert.match((await authorizeAndExec(h, 'affinity', 'affinity_update', args)).after, /未知/);
  const retry = (operationId: string) => exec(h, 'affinity', 'affinity_update', args, { operationId });
  const invoke = h.world.webUi().invoke!;
  const call = (method: string, ...values: unknown[]) => invoke('desk-records', 'call', [RECEIPTS_PANEL, method, values]);
  const original = 'op-affinity-do';
  const preview = (decision: string) =>
    call('previewReview', SESSION_A, original, decision) as Promise<{ token: string; impact: string }>;
  const path = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  const audit = join(h.dataDir, 'humanlike-remake', 'export-audit.json');
  const open = () => new ReceiptStore(path, {
    integrity: new RecordIntegrity(resolveIntegrityKey({ dataDir: h.dataDir })),
  });
  return { ...h, original, clock, path, audit, runs, retry, call, preview, open };
}

test('回执核对：确认已执行只留核对结果，清掉内存未决，原号和换号保持范围隔离', async (t) => {
  const h = await setup(t);
  const rows = await h.call('pending') as { operationId: string; active: boolean }[];
  assert.equal(rows[0].operationId, h.original);
  assert.equal(rows[0].active, false);
  assert.doesNotMatch(JSON.stringify(rows), /dedupeKey|replayScope|早先的部分结果/);
  const plan = await h.preview('executed');
  assert.match(plan.impact, /保留.*保护/);
  assert.match(textOf(await h.retry(h.original)), /未知/);
  const other = await h.preview('not-executed');
  const reviewed = await h.call('confirmReview', plan.token) as { id: string };
  await assert.rejects(() => h.call('confirmReview', plan.token), /失效/);
  await assert.rejects(() => h.call('confirmReview', other.token), /变化|失效/);
  for (const id of [h.original, 'new']) {
    const hit = await h.retry(id);
    assert.equal(isFailed(hit), false, textOf(hit));
    assert.match(textOf(hit), /人工核对已执行/);
    assert.doesNotMatch(textOf(hit), /早先的部分结果/);
  }
  await askPrivate(h, '请检查单元测试');
  assert.match(textOf(await h.retry('work')), /作用域/);
  assert.equal(h.runs.mock.callCount(), 1);
  assert.deepEqual(await h.call('pending'), []);
  const row = h.open().get(SESSION_A, h.original);
  assert.equal(row?.reviewId, reviewed.id);
  assert.equal(row?.status, 'succeeded');
  assert.equal(row?.error, undefined);
  assert.equal(h.open().capacity().writes.used, 1);
  assert.doesNotMatch(readFileSync(h.path, 'utf8'), /早先的部分结果/);
  assert.deepEqual(await h.call('reviews'), [reviewed]);
});

test('回执核对：确定未执行才可换新号按原授权重试，结单本身不发起调用', async (t) => {
  const h = await setup(t);
  const plan = await h.preview('not-executed');
  assert.match(plan.impact, /不会迟到生效/);
  await h.call('confirmReview', plan.token);
  assert.equal(h.open().capacity().writes.used, 0);
  assert.match(textOf(await h.retry(h.original)), /确定失败/);
  assert.equal(h.runs.mock.callCount(), 1);
  assert.match(textOf(await h.retry('fresh')), /记下了/);
  assert.equal(h.runs.mock.callCount(), 2);
});

test('回执核对：拒绝错会话、错动作、取消、过期、写权转移和落盘失败，未决与审计不动', async (t) => {
  const h = await setup(t);
  const before = readFileSync(h.path, 'utf8');
  await assert.rejects(() => h.call('previewReview', ' ' + SESSION_A, h.original, 'executed'), /未决/);
  await assert.rejects(() => h.preview('unknown'), /结论/);
  await assert.rejects(() => h.call('confirmReview', 'x', 'executed'), /参数/);
  const cancelled = await h.preview('not-executed');
  await h.call('cancelPreview', cancelled.token);
  await assert.rejects(() => h.call('confirmReview', cancelled.token), /失效/);
  const expired = await h.preview('not-executed');
  h.clock.advanceMonotonic(301_000);
  await assert.rejects(() => h.call('confirmReview', expired.token), /失效/);
  const lost = await h.preview('executed');
  writeFileSync(join(h.botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: true } } }));
  await assert.rejects(() => h.call('confirmReview', lost.token), /写权/);
  writeWritableGate(h.botDir);
  await assert.rejects(() => h.call('confirmReview', lost.token), /失效/);
  const blocked = await h.preview('executed');
  renameSync(h.path, h.path + '.saved');
  mkdirSync(h.path);
  await assert.rejects(() => h.call('confirmReview', blocked.token));
  rmSync(h.path, { recursive: true });
  renameSync(h.path + '.saved', h.path);
  assert.equal(readFileSync(h.path, 'utf8'), before);
  assert.equal(h.open().capacity().pending.used, 1);
  assert.equal(h.open().capacity().writes.used, 1);
  assert.deepEqual(await h.call('reviews'), []);
  assert.match(textOf(await h.retry(h.original)), /未知/);
});

test('回执核对：只导出已二次确认的包级元数据，导出审计失败时不给结果', async (t) => {
  const h = await setup(t);
  const item = await h.call('confirmReview', (await h.preview('executed')).token);
  const preview = () => h.call('previewExport', DEFAULT_PACK_ID) as Promise<{ token: string; count: number }>;
  await assert.rejects(() => h.call('previewExport', 'other'), /没有/);
  const plan = await preview();
  assert.equal(plan.count, 1);
  assert.equal(existsSync(h.audit), false);
  await assert.rejects(() => h.call('confirmExport', DEFAULT_PACK_ID), /失效/);
  const data = await h.call('confirmExport', plan.token) as { records: unknown[] };
  assert.deepEqual(data.records, [item]);
  assert.doesNotMatch(JSON.stringify(data), /session|operationId|replayScope|dedupeKey|早先的部分结果|包内参数|summary|text|error|mac/);
  const entry = JSON.parse(readFileSync(h.audit, 'utf8')).entries[0];
  assert.deepEqual(entry.scope, { pack: DEFAULT_PACK_ID });
  assert.equal(entry.operator, 'panel');
  assert.equal(entry.confirmedPack, true);
  assert.deepEqual(entry.sections, [{ name: 'receipt-reviews', count: 1 }]);
  await assert.rejects(() => h.call('confirmExport', plan.token), /失效/);
  const retry = await preview();
  writeFileSync(h.audit, '{');
  await assert.rejects(() => h.call('confirmExport', retry.token), /导出审计/);
  const body = JSON.parse(readFileSync(h.path, 'utf8'));
  body.reviews[0].decision = 'not-executed';
  writeFileSync(h.path, JSON.stringify(body));
  assert.match(h.open().error() ?? '', /完整性/);
});

async function mount(t: TestContext, call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const dom = new JSDOM('<body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  const controller = new dom.window.AbortController();
  t.after(() => { controller.abort(); dom.window.close(); });
  const root = doc.getElementById('root')!;
  const memo = { get: (_key: string, fallback: unknown) => fallback as never, set: () => {} };
  const ui = createWebUi({ memo, overlayHost: doc.getElementById('overlay')!, signal: controller.signal, doc });
  // 宿主在打开对话框时用全局 AbortController。JSDOM 只接受当前文档的信号。
  const hostConfirm = ui.confirm;
  const confirm: typeof hostConfirm = (options) => {
    const saved = globalThis.AbortController;
    try {
      globalThis.AbortController = dom.window.AbortController;
      return hostConfirm(options);
    } finally {
      globalThis.AbortController = saved;
    }
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  client.panels.receipts!.mount({
    root, ui: { ...ui, confirm }, memo, signal: controller.signal,
    invoke: (method: string, args: unknown[] = []) => call(method, ...args),
  } as never);
  await flush();
  async function click(text: string) {
    const node = Array.from(doc.querySelectorAll('button')).find((row) => row.textContent === text);
    assert.ok(node, text + ' 未出现。' + doc.body.textContent);
    node.click();
    await flush();
  }
  return { doc, root, click };
}

test('回执面板：查看待核对、取消、换结论、保存和重新打开，导出取消不记审计', async (t) => {
  const h = await setup(t);
  const { doc, root, click } = await mount(t, h.call);
  assert.match(root.textContent!, /写入名额/);
  assert.match(root.textContent!, /回执容量倍数/);
  await click('待核对');
  assert.match(root.textContent!, /op-affinity-do/);
  await click('预览未执行');
  assert.match(doc.getElementById('overlay')!.textContent!, /不会迟到生效/);
  await click('取消');
  assert.equal(h.open().capacity().pending.used, 1);
  await click('预览已执行');
  assert.match(doc.getElementById('overlay')!.textContent!, /op-affinity-do/);
  await click('确认已执行');
  assert.equal(h.open().capacity().pending.used, 0);
  assert.match(root.textContent!, /没有待核对/);
  const opened = await mount(t, h.call);
  assert.match(opened.root.textContent!, /人工核对已执行/);
  await opened.click('核对记录');
  assert.match(opened.root.textContent!, /面板/);
  await opened.click('导出 ' + DEFAULT_PACK_ID);
  assert.match(opened.doc.getElementById('overlay')!.textContent!, /1 条/);
  await opened.click('取消');
  assert.equal(existsSync(h.audit), false);
});

test('回执面板：读档失败如实显示，写满后说明可查、不可写与扩容入口', async (t) => {
  const failed = await mount(t, async () => { throw new Error('旧账本不可读'); });
  assert.match(failed.root.textContent!, /旧账本不可读/);
  const h = await setup(t);
  const full = await mount(t, async (method, ...args) => {
    const result = await h.call(method, ...args);
    if (method !== 'state') return result;
    const state = result as { capacity: { writes: unknown } };
    return { capacity: { ...state.capacity, writes: { used: 10000, limit: 10000, remaining: 0 } } };
  });
  assert.match(full.root.textContent!, /暂停新写入/);
  assert.match(full.root.textContent!, /只读查询/);
  assert.match(full.root.textContent!, /宿主配置/);
});
