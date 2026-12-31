import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import client from '../webui/client.js';
import { RECEIPTS_PANEL, ReceiptStore, invokeReceipts, type ReceiptBase } from '../src/index.ts';
import { ExportAuditStore } from '../src/export-audit.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { OperationJournal } from '../src/operation-journal.ts';
import { ReceiptReviewPanel } from '../src/receipt-panel.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { ManualClock } from './helpers/clock.ts';
import { DEFAULT_PACK_ID, SESSION_A, askPrivate, authorizeAndExec, exec, harness } from './helpers/default-pack.ts';
import { writeWritableGate } from './helpers/pack-harness.ts';
import { tempDir } from './helpers/pack.ts';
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
  const pendingRow = async () => {
    const rows = await call('pending') as Array<{
      operationId: string; status: string; active: boolean; version: string;
    }>;
    const row = rows.find((item) => item.operationId === original);
    assert.ok(row, '待核对列表应包含原记录');
    return row;
  };
  const preview = async (decision: string) =>
    call('previewReview', SESSION_A, original, decision, (await pendingRow()).version) as Promise<{
      token: string;
      impact: string;
      target: { sessionId: string; operationId: string; status: string; tool: { toolId: string } };
    }>;
  const path = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  const audit = join(h.dataDir, 'humanlike-remake', 'export-audit.json');
  const open = () => new ReceiptStore(path, {
    integrity: new RecordIntegrity(resolveIntegrityKey({ dataDir: h.dataDir })),
  });
  return { ...h, original, clock, path, audit, runs, retry, call, preview, pendingRow, open };
}

test('回执核对：确认已执行只留核对结果，清掉内存未决，原号和换号保持范围隔离', async (t) => {
  const h = await setup(t);
  const rows = await h.call('pending') as { operationId: string; active: boolean; version: string }[];
  assert.equal(rows[0].operationId, h.original);
  assert.equal(rows[0].active, false);
  assert.match(rows[0].version, /^[0-9a-f]{64}$/, '待核对列表给出不可复用的行版本');
  assert.doesNotMatch(JSON.stringify(rows), /dedupeKey|replayScope|早先的部分结果/);
  const plan = await h.preview('executed');
  assert.match(plan.impact, /保留.*保护/);
  assert.equal(plan.target.operationId, h.original);
  assert.equal(plan.target.tool.toolId, 'affinity_update');
  assert.equal(plan.target.status, 'unknown');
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
  const { version } = await h.pendingRow();
  await assert.rejects(() => h.call('previewReview', ' ' + SESSION_A, h.original, 'executed', version), /未决/);
  await assert.rejects(() => h.call('previewReview', SESSION_A, h.original, 'executed'), /参数/);
  await assert.rejects(() => h.call('previewReview', SESSION_A, h.original, 'executed', ''), /行版本/);
  await assert.rejects(() => h.call('previewReview', SESSION_A, h.original, 'executed', '0'.repeat(64)), /变化|刷新/);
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

/* ── 外部审查 #134 回归：行版本、核对记录反查、存量超额的可操作性 ── */

const reviewTool = (toolId: string) => ({ pack: { id: 'p', version: '1.0.0' }, toolId, moduleId: 'm' });
const panelBase = (operationId: string, toolId: string, access: 'read' | 'write' = 'write'): ReceiptBase => ({
  sessionId: SESSION_A, operationId, dedupeKey: `key-${operationId}-${toolId}`, tool: reviewTool(toolId), access,
});

function panelFixture(t: TestContext, options: { limit?: number } = {}) {
  const dir = tempDir('humanlike-receipt-panel-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipts.json');
  const audit = join(dir, 'export-audit.json');
  const clock = new ManualClock();
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: dir }));
  const store = new ReceiptStore(path, {
    integrity, now: () => clock.wallNow(),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });
  const journal = new OperationJournal({ receipts: store, clock, write: (_, __, save) => save() });
  const auditStore = new ExportAuditStore({ path: audit, integrity, now: () => clock.wallNow() });
  const panel = new ReceiptReviewPanel({ store, journal, clock, audit: auditStore, write: (_, save) => save() });
  const call = async (method: string, ...args: unknown[]) => invokeReceipts(store, method, args, panel);
  return { store, journal, panel, path, audit, call };
}

test('回执核对：旧页面行版本失效拒绝预览，同号新工具仍为未决且不能换号重试', async (t) => {
  const h = panelFixture(t);
  const old = panelBase('op-shared', 'change');
  h.store.transition(old, { status: 'running', summary: '执行中', text: '' });
  h.store.transition(old, { status: 'unknown', summary: '旧工具结果未知', text: '旧正文', error: '超时' });
  const pageA = await h.call('pending') as Array<{ operationId: string; version: string; tool: { toolId: string } }>;
  assert.equal(pageA.length, 1);
  assert.equal(pageA[0]!.tool.toolId, 'change');
  // 乙把旧操作确认为未执行，再写 500 条普通终态把旧行挤出窗口。
  const plan = await h.call('previewReview', SESSION_A, 'op-shared', 'not-executed', pageA[0]!.version) as { token: string };
  await h.call('confirmReview', plan.token);
  for (let i = 0; i < 500; i += 1) {
    h.store.transition(panelBase(`fill-${i}`, 'query', 'read'), { status: 'succeeded', summary: '一行', text: '正文' });
  }
  assert.equal(h.store.get(SESSION_A, 'op-shared'), undefined, '旧行已被轮换');
  // 同会话新工具复用操作号并进入未决。
  const fresh = panelBase('op-shared', 'NEW_TOOL');
  h.store.transition(fresh, { status: 'running', summary: '执行中', text: '' });
  h.store.transition(fresh, { status: 'unknown', summary: '新工具结果未知', text: '新正文', error: '超时' });
  const pageB = await h.call('pending') as Array<{ operationId: string; version: string; tool: { toolId: string } }>;
  assert.equal(pageB[0]!.tool.toolId, 'NEW_TOOL');
  assert.notEqual(pageB[0]!.version, pageA[0]!.version, '同号新行的版本与旧行不同');
  // 甲在旧页点预览：行版本失配必须拒绝，不能绑定到新工具。
  for (const decision of ['executed', 'not-executed']) {
    await assert.rejects(
      () => h.call('previewReview', SESSION_A, 'op-shared', decision, pageA[0]!.version),
      /已变化|刷新/,
    );
  }
  // 新工具仍为未决，没被旧页错认成 change；换号重投仍被去重拦截。
  assert.equal(h.store.get(SESSION_A, 'op-shared')?.tool.toolId, 'NEW_TOOL');
  assert.equal(h.store.get(SESSION_A, 'op-shared')?.status, 'unknown');
  assert.match(h.journal.duplicate({ ...fresh, operationId: 'retry-new' })?.text ?? '', /未知|人工核对/);
  assert.match(h.journal.replay({ ...fresh, dedupeKey: 'other-key' })?.text ?? '', /另一次调用|去重键不同/);
  assert.deepEqual(
    (await h.call('pending') as Array<{ operationId: string; tool: { toolId: string } }>)
      .map((row) => [row.operationId, row.tool.toolId]),
    [['op-shared', 'NEW_TOOL']],
  );
  // 用新页的行版本仍可正常预览，且服务端绑定的是 NEW_TOOL。
  const check = await h.call('previewReview', SESSION_A, 'op-shared', 'executed', pageB[0]!.version) as {
    token: string; target: { tool: { toolId: string }; operationId: string };
  };
  assert.equal(check.target.tool.toolId, 'NEW_TOOL');
  assert.equal(check.target.operationId, 'op-shared');
  await h.call('cancelPreview', check.token);
});

test('回执核对：核对编号可反查现存回执，已轮换项明确标注，导出保持六个字段', async (t) => {
  const h = panelFixture(t);
  const pendingOf = async (operationId: string) => {
    const rows = await h.call('pending') as Array<{ operationId: string; version: string }>;
    return rows.find((row) => row.operationId === operationId)!.version;
  };
  // A：写入（已执行）→ 精简后仍保留 reviewId，能按核对编号反查。
  const a = panelBase('op-a', 'change', 'write');
  h.store.transition(a, { status: 'running', summary: '执行中', text: '' });
  h.store.transition(a, { status: 'unknown', summary: '未知', text: '', error: '超时' });
  // B：只读查询（未执行）→ 确定失败行会被挤出窗口。
  const b = panelBase('op-b', 'query', 'read');
  h.store.transition(b, { status: 'running', summary: '执行中', text: '' });
  h.store.transition(b, { status: 'unknown', summary: '未知', text: '', error: '超时' });
  const planA = await h.call('previewReview', SESSION_A, 'op-a', 'executed', await pendingOf('op-a')) as { token: string };
  const reviewA = await h.call('confirmReview', planA.token) as { id: string };
  const planB = await h.call('previewReview', SESSION_A, 'op-b', 'not-executed', await pendingOf('op-b')) as { token: string };
  const reviewB = await h.call('confirmReview', planB.token) as { id: string };
  for (let i = 0; i < 500; i += 1) {
    h.store.transition(panelBase(`fill-${i}`, 'query', 'read'), { status: 'succeeded', summary: '一行', text: '正文' });
  }
  assert.equal(h.store.get(SESSION_A, 'op-b'), undefined, 'B 的回执已轮换');
  const links = await h.call('reviewLinks') as Array<{ id: string; receipt: Record<string, unknown> | null }>;
  const linkA = links.find((item) => item.id === reviewA.id);
  const linkB = links.find((item) => item.id === reviewB.id);
  assert.ok(linkA?.receipt, 'A 的现存精简回执仍可按核对编号找到');
  assert.equal(linkA.receipt.operationId, 'op-a');
  assert.equal(linkA.receipt.reviewId, reviewA.id);
  assert.equal(linkB?.receipt, null, 'B 的回执已轮换');
  assert.doesNotMatch(JSON.stringify(links), /dedupeKey|replayScope|key-op-|旧正文/);
  assert.deepEqual(
    (await h.call('reviews') as Array<{ id: string }>).map((item) => item.id).sort(),
    [reviewA.id, reviewB.id].sort(),
  );
  const exportPlan = await h.call('previewExport', 'p') as { token: string; count: number };
  assert.equal(exportPlan.count, 2);
  const exported = await h.call('confirmExport', exportPlan.token) as { records: Array<Record<string, unknown>> };
  assert.equal(exported.records.length, 2);
  for (const record of exported.records) {
    assert.deepEqual(Object.keys(record).sort(), ['at', 'decision', 'id', 'operator', 'previous', 'tool']);
  }
});

test('回执面板：确认框只展示服务端预览绑定的目标，旧页版本失配时刷新列表', async (t) => {
  const t0 = '2026-12-18T00:00:00.000Z';
  const oldRow = {
    sessionId: SESSION_A, operationId: 'op-shared', tool: reviewTool('change'),
    createdAt: t0, updatedAt: t0, status: 'unknown', active: false, version: 'v-old',
  };
  const newRow = { ...oldRow, tool: reviewTool('NEW_TOOL'), version: 'v-new' };
  const capacity = {
    scale: 1, full: 0, compact: 0,
    writes: { used: 1, limit: 10000, remaining: 9999 },
    pending: { used: 1, limit: 256, remaining: 255 },
    compactBytes: { used: 0, limit: 16, remaining: 16 },
    fullBytes: { used: 1, limit: 48, remaining: 47 },
  };
  let pendingRows = [oldRow];
  let stale = false;
  const previewCalls: unknown[][] = [];
  const mounted = await mount(t, async (method, ...args) => {
    if (method === 'state') return { error: null, capacity };
    if (method === 'recent') return [];
    if (method === 'pending') return pendingRows;
    if (method === 'previewReview') {
      previewCalls.push(args);
      if (stale) throw new Error('这条待核对记录已变化，请刷新待核对列表后重新核对');
      return {
        token: 'token-1', decision: args[2], impact: '核对影响说明',
        target: { sessionId: args[0], operationId: args[1], tool: newRow.tool, status: 'unknown', createdAt: t0, updatedAt: t0 },
      };
    }
    if (method === 'cancelPreview') return true;
    return [];
  });
  await mounted.click('待核对');
  await mounted.click('预览已执行');
  assert.deepEqual(previewCalls.at(-1), [SESSION_A, 'op-shared', 'executed', 'v-old']);
  const overlay = mounted.doc.getElementById('overlay')!.textContent!;
  assert.match(overlay, /NEW_TOOL/, '确认框展示服务端本次绑定的目标');
  assert.doesNotMatch(overlay, /· change ·/, '确认框不采信浏览器缓存的旧工具');
  await mounted.click('取消');
  // 旧页再点：服务端因版本失配拒绝，客户端刷新列表并如实说明。
  stale = true;
  pendingRows = [newRow];
  await mounted.click('预览已执行');
  assert.deepEqual(previewCalls.at(-1), [SESSION_A, 'op-shared', 'executed', 'v-old']);
  assert.match(mounted.root.textContent!, /待核对列表已刷新/);
  assert.match(mounted.root.textContent!, /NEW_TOOL/);
});

test('回执面板：256 满额可核对，257 存量超额说明恢复容量并停用结单入口', async (t) => {
  const t0 = '2026-12-18T00:00:00.000Z';
  const row = {
    sessionId: SESSION_A, operationId: 'op-shared', tool: reviewTool('change'),
    createdAt: t0, updatedAt: t0, status: 'unknown', active: false, version: 'v1',
  };
  const capacityOf = (pendingUsed: number, over?: string) => ({
    scale: 1, full: 0, compact: 0, ...(over === undefined ? {} : { over }),
    writes: { used: 1, limit: 10000, remaining: 9999 },
    pending: { used: pendingUsed, limit: 256, remaining: Math.max(0, 256 - pendingUsed) },
    compactBytes: { used: 0, limit: 16, remaining: 16 },
    fullBytes: { used: 1, limit: 48, remaining: 47 },
  });
  let confirmed = false;
  const full = await mount(t, async (method, ...args) => {
    if (method === 'state') return { error: null, capacity: capacityOf(256) };
    if (method === 'recent') return [];
    if (method === 'pending') return confirmed ? [] : [row];
    if (method === 'previewReview') return { token: 't-full', decision: args[2], impact: '影响', target: row };
    if (method === 'confirmReview') { confirmed = true; return { id: 'r1' }; }
    return [];
  });
  await full.click('待核对');
  assert.match(full.root.textContent!, /暂停新执行/);
  assert.match(full.root.textContent!, /有未决记录时请先核对/);
  await full.click('预览已执行');
  assert.match(full.doc.getElementById('overlay')!.textContent!, /核对为已执行/);
  await full.click('确认已执行');
  assert.match(full.root.textContent!, /没有待核对/);

  const over = await mount(t, async (method) => {
    if (method === 'state') {
      return {
        error: null,
        capacity: capacityOf(257, '已有未决记录超过未决名额（257 / 256）。请恢复原「回执容量倍数」或在宿主配置中调高后重启。'),
      };
    }
    if (method === 'recent') return [];
    if (method === 'pending') return [row];
    return [];
  });
  await over.click('待核对');
  assert.match(over.root.textContent!, /存量已超额/);
  assert.match(over.root.textContent!, /恢复原/);
  assert.match(over.root.textContent!, /暂不能结单/);
  assert.equal(
    Array.from(over.doc.querySelectorAll('button')).some((node) => node.textContent === '预览已执行'),
    false,
    '存量超额时先恢复容量，结单入口停用',
  );
});

test('回执面板：核对记录区显示可关联回执与已轮换提示，导出字段保持不变', async (t) => {
  const t0 = '2026-12-18T00:00:00.000Z';
  const tool = reviewTool('change');
  const reviewA = { id: 'r-a', at: t0, tool, previous: 'unknown', decision: 'executed', operator: 'panel' };
  const reviewB = { id: 'r-b', at: t0, tool, previous: 'unknown', decision: 'not-executed', operator: 'panel' };
  const linked = {
    sessionId: SESSION_A, operationId: 'op-a', tool, status: 'succeeded',
    createdAt: t0, updatedAt: t0, summary: '已执行过', reviewId: 'r-a',
  };
  const mounted = await mount(t, async (method) => {
    if (method === 'state') return { error: null, capacity: null };
    if (method === 'recent') return [];
    if (method === 'reviews') return [reviewA, reviewB];
    if (method === 'reviewLinks') return [{ id: 'r-a', receipt: linked }, { id: 'r-b', receipt: null }];
    return [];
  });
  await mounted.click('核对记录');
  const text = mounted.root.textContent!;
  assert.match(text, /对应回执仍可关联：m\/change · 会话 sess-a · 操作号 op-a/);
  assert.match(text, /对应回执已轮换或已淘汰/);
  assert.match(text, /导出字段不变/);
});
