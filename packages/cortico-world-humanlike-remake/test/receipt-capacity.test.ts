import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { OperationJournal, type OperationContext } from '../src/operation-journal.ts';
import { ReceiptStore, type ReceiptBase, type ReceiptStoreOptions } from '../src/receipts.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { ManualClock } from './helpers/clock.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { tempDir } from './helpers/pack.ts';

function deferredResult() {
  let resolve!: (result: { text: string }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ text: string }>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const write = (id: string): ReceiptBase => ({
  sessionId: 's', operationId: id, dedupeKey: `key-${id}`, replayScope: 'a'.repeat(64),
  tool: { pack: { id: 'p', version: '1.0.0' }, toolId: 'change' }, access: 'write',
});
const read = (id: string): ReceiptBase => ({ ...write(id), access: 'read' });
const success = { status: 'succeeded', summary: '一行', text: '正文' } as const;
const running = { status: 'running', summary: '处理中' } as const;

function fixture(t: TestContext, options: ReceiptStoreOptions = {}) {
  const dir = tempDir('humanlike-receipt-capacity-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipts.json');
  const clock = new ManualClock();
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: dir }));
  const open = (overrides: ReceiptStoreOptions = {}) =>
    new ReceiptStore(path, { integrity, now: () => clock.wallNow(), ...options, ...overrides });
  const receipts = open();
  const journal = new OperationJournal({ receipts, clock, write: (_, __, save) => save() });
  const consumed: string[] = [];
  const called: string[] = [];
  function execute(base: ReceiptBase, run: OperationContext['implementation']['run'] = async () => ({ text: 'ok' })) {
    return journal.execute({
      base, args: {}, store: makeFakeHost().store, turn: undefined, signal: undefined,
      consumeToken: () => { consumed.push(base.operationId); },
      implementation: {
        ...IMPLEMENTATIONS.get('builtin.life_now')!,
        run: (args, ctx) => { called.push(base.operationId); return run(args, ctx); },
      },
    });
  }
  return { path, clock, integrity, open, receipts, journal, execute, consumed, called };
}

test('回执容量：两个写入争最后一个名额，拦下的那笔不消耗令牌，查询照常执行', async (t) => {
  const h = fixture(t, { limit: 1, limits: { writes: 1 } });
  const first = deferredResult();
  const executing = h.execute(write('first'), () => first.promise);
  const blocked = await h.execute(write('second'));
  assert.equal(blocked.failed, true);
  assert.match(blocked.text, /写入名额/);
  assert.match(blocked.text, /未执行/);
  assert.deepEqual(h.consumed, ['first']);
  assert.deepEqual(h.called, ['first']);
  assert.equal(h.receipts.get('s', 'second'), undefined);
  assert.equal((await h.execute(read('read'))).text, 'ok');
  first.resolve({ text: '写入成功' });
  assert.equal((await executing).text, '写入成功');
  assert.equal((await h.execute(read('read-2'))).text, 'ok');
  assert.equal(h.open().get('s', 'first')?.compact, true);
  assert.equal(h.receipts.capacity().writes.used, 1);
  assert.equal(h.receipts.capacity().pending.used, 0);
  assert.match((await h.execute(write('third'))).text, /写入名额/);
});

test('回执容量：确定失败释放写入名额，未决占位到重启后仍挡住读写', async (t) => {
  const h = fixture(t, { limits: { writes: 1, pending: 1 } });
  await h.execute(write('bad'), async () => ({ failed: true, text: '未执行' }));
  assert.equal(h.receipts.capacity().writes.used, 0);
  const result = await h.execute(write('maybe'), async () => { throw new Error('待核对'); });
  assert.match(result.text, /未知/);
  assert.equal(h.open().get('s', 'maybe')?.status, 'unknown');
  for (const next of [read('a'), write('b')]) {
    assert.match((await h.execute(next)).text, /未决名额/);
    assert.throws(() => h.open().transition(next, running), /未决名额/);
  }
  assert.deepEqual(h.consumed, ['bad', 'maybe']);
  assert.deepEqual(h.called, ['bad', 'maybe']);
  assert.equal(h.receipts.capacity().pending.remaining, 0);
});

test('回执容量：按转义后的字节预留两种空间，单笔超限在工具执行前拒绝', async (t) => {
  for (const limits of [{ compactBytes: 4096 }, { fullBytes: 4096 }]) {
    const h = fixture(t, { limits });
    const large = { ...write('large'), sessionId: '\u0001'.repeat(800) };
    const outcome = await h.execute(large);
    assert.match(outcome.text, /未执行/);
    assert.match(outcome.text, limits.compactBytes ? /精简/ : /完整/);
    assert.deepEqual(h.consumed, []);
    assert.deepEqual(h.called, []);
    assert.equal(h.receipts.all().length, 0);
    assert.equal((await h.execute(read('small'))).text, 'ok');
  }
});

test('回执容量：并发收尾时超长的结果、失败和未知都能落账，文件和签名不越界', async (t) => {
  const h = fixture(t, { limits: { compactBytes: 2048, fullBytes: 8192 } });
  const one = deferredResult();
  const two = deferredResult();
  const huge = '不该落盘甲乙丙\u0000"'.repeat(3000);
  const a = h.execute(write('one'), () => one.promise);
  const b = h.execute(write('two'), () => two.promise);
  await h.execute(write('three'), async () => ({ failed: true, text: huge }));
  two.reject(new Error(huge));
  await b;
  one.resolve({ text: huge });
  assert.equal((await a).text, huge, '首次调用仍可拿到原文');
  const reopened = h.open();
  assert.equal(reopened.error(), undefined);
  assert.equal(reopened.get('s', 'one')?.status, 'succeeded');
  assert.equal(reopened.get('s', 'two')?.status, 'unknown');
  assert.equal(reopened.get('s', 'three')?.status, 'failed');
  assert.match(h.journal.duplicate({ ...write('one'), operationId: 'other' })?.text ?? '', /已执行过/);
  assert.doesNotMatch(readFileSync(h.path, 'utf8'), /不该落盘甲乙丙/);
  assert.ok(statSync(h.path).size <= 10240);
  const capacity = reopened.capacity();
  assert.ok(capacity.fullBytes.used <= 8192);
  assert.ok(capacity.compactBytes.used <= 2048);
  assert.ok(capacity.fullBytes.used + capacity.compactBytes.used >= statSync(h.path).size);
});

test('回执容量：精简空间按在途预占，刚好够写满时，换号查询可继续挤出写入正文', async (t) => {
  const h = fixture(t, { limit: 1 });
  h.receipts.transition(write('first'), running);
  const occupied = h.receipts.capacity().compactBytes.used;
  assert.ok(occupied > 0);
  const tight = h.open({ limits: { compactBytes: occupied } });
  assert.throws(() => tight.transition(write('next'), running), /精简/);
  tight.transition(write('first'), success);
  tight.transition(read('a'), running);
  tight.transition(read('a'), success);
  assert.equal(tight.get('s', 'first')?.compact, true);
  assert.throws(() => tight.transition(write('next'), running), /精简/);
  assert.equal(h.open().get('s', 'first')?.compact, true);
});

test('回执容量：写盘失败时不提前挤掉正文或释放未决，恢复后可以收尾', (t) => {
  const h = fixture(t, { limit: 1 });
  h.receipts.transition(write('done'), success);
  h.receipts.transition(read('inflight'), running);
  renameSync(h.path, h.path + '.saved');
  mkdirSync(h.path);
  assert.throws(() => h.receipts.transition(read('inflight'), success));
  assert.equal(h.receipts.get('s', 'done')?.text, success.text);
  assert.equal(h.receipts.get('s', 'inflight')?.status, 'running');
  rmSync(h.path, { recursive: true });
  renameSync(h.path + '.saved', h.path);
  h.receipts.transition(read('inflight'), success);
  assert.equal(h.open().get('s', 'done')?.compact, true);
});

test('回执迁移：旧档补签不预裁剪，v1 缺失的工具身份、标签和原去重键原样兼容', (t) => {
  const h = fixture(t, { limit: 1 });
  const old = ['a', 'b', 'c'].map((id) => ({
    operationId: id, sessionId: 's', dedupeKey: 'old-' + id,
    createdAt: '2024-01-01', text: '以前的交情' + id,
  }));
  writeFileSync(h.path, JSON.stringify({ version: 1, receipts: old }));
  assert.equal(h.receipts.sealLegacy(), true);
  assert.deepEqual(h.open().all().map((row) => row.text), old.map((row) => row.text));
  h.receipts.transition(read('d'), success);
  const reread = h.open();
  assert.equal(reread.error(), undefined);
  assert.equal(reread.capacity().compact, 3);
  const prior = reread.get('s', 'a');
  assert.equal(prior?.replayScope, undefined);
  assert.equal(prior?.tool.toolId, '');
  const base = { ...write('a'), legacyDedupeKey: 'old-a' };
  const retry = { ...base, operationId: 'new' };
  for (const reply of [h.journal.replay(base), h.journal.duplicate(retry)]) {
    assert.equal(reply?.failed, true);
    assert.match(reply!.text, /作用域/);
    assert.doesNotMatch(reply!.text, /以前的交情|已执行过/);
  }
  assert.equal(h.journal.duplicate(retry, { readonly: true }), undefined);
  assert.doesNotMatch(readFileSync(h.path, 'utf8'), /legacyDedupeKey|以前的交情/);
});

test('回执迁移：有签名的 v2 不按工具名猜读写，精简后只读可换号，同范围未决仍优先', (t) => {
  const h = fixture(t, { limit: 1 });
  const { access: _access, ...base } = read('legacy');
  const row = { ...base, ...success, createdAt: '2024-05-01', updatedAt: '2024-05-01' };
  writeFileSync(h.path, JSON.stringify({
    version: 2, integrity: { version: 1, algorithm: 'hmac-sha256' }, receipts: [h.integrity.sign(row)],
  }));
  assert.equal(h.receipts.sealLegacy(), true);
  h.receipts.transition(read('other'), success);
  const retry = { ...base, operationId: 'retry' };
  assert.match(h.journal.duplicate(retry)?.text ?? '', /已执行过/);
  assert.equal(h.journal.duplicate(retry, { readonly: true }), undefined);
  h.receipts.transition({ ...retry, access: 'read' }, running);
  assert.match(h.journal.duplicate({ ...base, operationId: 'third' }, { readonly: true })?.text ?? '', /人工核对/);
  assert.equal(h.open().capacity().writes.used, 1);
});

test('回执迁移：超额原件可查，扩容后补签，降档不能借写入截断，含糊的旧主键拒收', (t) => {
  const h = fixture(t, { limit: 1, limits: { writes: 1 } });
  const old = ['a', 'b'].map((id) => ({
    operationId: id, sessionId: 's', dedupeKey: id, createdAt: '2024-01-01', text: id,
  }));
  const raw = JSON.stringify({ version: 1, receipts: old });
  writeFileSync(h.path, raw);
  assert.equal(h.receipts.sealLegacy(), false);
  assert.equal(h.receipts.get('s', 'a')?.text, 'a');
  assert.match(h.receipts.capacity().over ?? '', /回执容量倍数/);
  assert.throws(() => h.receipts.transition(read('new'), running), /写入名额/);
  assert.equal(readFileSync(h.path, 'utf8'), raw);
  const larger = h.open({ limits: { writes: 2 } });
  assert.equal(larger.sealLegacy(), true);
  const migrated = readFileSync(h.path, 'utf8');
  const smaller = h.open();
  assert.throws(() => smaller.transition(write('new'), running), /写入名额/);
  assert.equal(smaller.all().length, 2);
  assert.equal(readFileSync(h.path, 'utf8'), migrated);
  writeFileSync(h.path, JSON.stringify({ version: 1, receipts: [old[0], { ...old[1], operationId: 'a' }] }));
  assert.match(h.open().error() ?? '', /重复/);
});

test('回执签名：删去、篡改或调换精简行均拒绝执行，脱敏不改精简行', (t) => {
  const h = fixture(t, { limit: 1 });
  for (const id of ['a', 'b', 'c']) h.receipts.transition(write(id), success);
  assert.equal(h.receipts.redact(() => true, '已删除'), 1);
  assert.equal(h.open().get('s', 'a')?.compact, true);
  const raw = readFileSync(h.path, 'utf8');
  for (const mutate of [
    (list: Record<string, unknown>[]) => { list.splice(0, 1); },
    (list: Record<string, unknown>[]) => { list[0].dedupeKey = 'other'; },
    (list: Record<string, unknown>[]) => { list.reverse(); },
  ]) {
    const body = JSON.parse(raw);
    mutate(body.receipts);
    writeFileSync(h.path, JSON.stringify(body));
    assert.match(h.open().error() ?? '', /完整性/);
  }
});

test('回执快照：传入的身份改动不影响已签名结果，查询不能改写保护或容量', (t) => {
  const h = fixture(t);
  const input = { ...write('fixed'), ...success, createdAt: '2025-01-01', updatedAt: '2025-01-01' };
  h.receipts.put(input);
  const bytes = h.receipts.capacity().compactBytes.used;
  // 传入的对象仍归调用者所有。外部变化不能让内存和已签名的记录分叉。
  Object.assign(input, { status: 'failed' });
  Object.assign(input.tool.pack, { id: 'different' });
  const hit = h.receipts.get('s', 'fixed')!;
  assert.equal(hit.status, 'succeeded');
  assert.equal(hit.tool.pack.id, 'p');
  assert.throws(() => Object.assign(hit, { status: 'failed' }));
  assert.throws(() => Object.assign(h.receipts.capacity().writes, { used: 0 }));
  h.receipts.transition(read('next'), success);
  assert.equal(h.receipts.capacity().compactBytes.used, bytes);
  assert.deepEqual(h.open().all(), h.receipts.all());
});

test('回执核对：第 501 条审计只轮换审计，早先的写入保护和核对编号还在', (t) => {
  const h = fixture(t, { limit: 1 });
  const first = write('first');
  h.receipts.transition(first, running);
  const review = h.receipts.review(h.receipts.get('s', 'first')!, 'executed');
  h.receipts.transition(read('inflight'), running);
  h.receipts.transition(read('last'), success);
  // 用一份完整的无密钥测试快照填满审计窗口，不做五百次无关的磁盘提交。
  const data = JSON.parse(readFileSync(h.path, 'utf8'));
  const path = h.path + '.fixture';
  writeFileSync(path, JSON.stringify({
    version: 3,
    receipts: data.receipts,
    reviews: [review, ...Array.from({ length: 499 }, (_, i) => ({ ...review, id: String(i).padStart(36, '0') }))],
  }));
  const ledger = new ReceiptStore(path, { limit: 1 });
  const pending = ledger.get('s', 'inflight')!;
  ledger.review(pending, 'not-executed');
  const again = new ReceiptStore(path);
  assert.equal(again.recentReviews().length, 500);
  assert.equal(again.recentReviews().some((entry) => entry.id === review.id), false);
  assert.equal(again.get('s', 'first')?.reviewId, review.id);
  assert.equal(again.get('s', 'first')?.compact, true);
  assert.equal(again.capacity().writes.used, 1);
});

test('回执容量：只剩一条未决的收尾预算时，两种人工结论都能同时保存审计', (t) => {
  for (const decision of ['executed', 'not-executed'] as const) {
    const h = fixture(t);
    const base = { ...write('last'), sessionId: '换行\n和引号"'.repeat(8) };
    h.receipts.transition(base, running);
    const { compactBytes, fullBytes } = h.receipts.capacity();
    const tight = h.open({ limits: { compactBytes: compactBytes.used, fullBytes: fullBytes.used, writes: 1, pending: 1 } });
    assert.equal(tight.capacity().over, undefined);
    assert.equal(tight.capacity().fullBytes.remaining, 0);
    const item = tight.review(tight.get(base.sessionId, 'last')!, decision);
    const reopened = h.open();
    assert.deepEqual(reopened.recentReviews(), [item]);
    assert.equal(reopened.capacity().pending.used, 0);
    assert.equal(reopened.capacity().writes.used, decision === 'executed' ? 1 : 0);
    assert.ok(statSync(h.path).size <= fullBytes.used);
  }
});

test('回执脱敏：存量超额时仍能清除正文，不新增写入、不丢去重与审计', (t) => {
  const h = fixture(t);
  for (const [id, text] of [['a', 'original-a'], ['b', 'original-b']] as const) {
    const base = write(id);
    h.receipts.transition(base, running);
    h.receipts.transition(base, { status: 'succeeded', summary: `摘要 ${text}`, text });
  }
  const before = readFileSync(h.path, 'utf8');
  const tight = h.open({ limits: { writes: 1 } });
  assert.match(tight.capacity().over ?? '', /已有记录超过写入名额/);
  const preview = tight.previewRedact((row) => row.text.startsWith('original-'), '-');
  assert.equal(preview.matched, 2);
  assert.equal(preview.blocked, undefined, '脱敏缩短正文，不扩大任何受限用量');
  assert.equal(tight.redact((row) => row.text.startsWith('original-'), '-'), 2);
  const reopened = h.open({ limits: { writes: 1 } });
  assert.equal(reopened.capacity().writes.used, 2, '写入保护数没有因脱敏改变');
  assert.match(reopened.capacity().over ?? '', /已有记录超过写入名额/, '脱敏不会掩盖存量超额');
  assert.deepEqual(
    reopened.all().map((row) => [row.operationId, row.status, row.summary, row.text, row.dedupeKey]),
    [['a', 'succeeded', '-', '-', 'key-a'], ['b', 'succeeded', '-', '-', 'key-b']],
  );
  const after = readFileSync(h.path, 'utf8');
  assert.doesNotMatch(after, /original-a|original-b/);
  assert.equal(JSON.parse(after).version, 3);
  assert.ok(after.length <= before.length);
  const journal = new OperationJournal({ receipts: reopened, clock: h.clock, write: (_, __, save) => save() });
  assert.equal(journal.replay(write('a'))?.text, '-');
  assert.equal(journal.duplicate({ ...write('a'), operationId: 'a-new' })?.text, '-');
  const restored = h.open({ limits: { writes: 2 } });
  assert.equal(restored.capacity().over, undefined);
  assert.deepEqual(restored.all().map((row) => row.text), ['-', '-']);
});

test('回执脱敏：未决存量超额（降档）仍可脱敏，原号与换号都读不到旧正文', (t) => {
  const h = fixture(t);
  h.receipts.transition(write('remember'), {
    status: 'succeeded', summary: '写了暗号风铃草', text: '记好了 [m1]：暗号是风铃草',
  });
  for (const id of ['p1', 'p2', 'p3']) h.receipts.transition(read(id), running);
  const tight = h.open({ limits: { pending: 2 } });
  assert.match(tight.capacity().over ?? '', /已有未决记录超过未决名额（3 \/ 2）/);
  assert.equal(tight.previewRedact((row) => row.text.includes('风铃草'), '[已删除]').blocked, undefined);
  assert.equal(tight.redact((row) => row.text.includes('风铃草'), '[已删除]'), 1);
  assert.match(tight.capacity().over ?? '', /已有未决记录超过未决名额（3 \/ 2）/, '同一实例脱敏后仍报存量超额');
  const reopened = h.open({ limits: { pending: 2 } });
  assert.equal(reopened.get('s', 'remember')?.text, '[已删除]');
  assert.equal(reopened.capacity().pending.used, 3, '脱敏不释放未决名额');
  assert.match(reopened.capacity().over ?? '', /已有未决记录超过未决名额（3 \/ 2）/);
  const journal = new OperationJournal({ receipts: reopened, clock: h.clock, write: (_, __, save) => save() });
  for (const reply of [
    journal.replay(write('remember')),
    journal.duplicate({ ...write('remember'), operationId: 'new' }),
  ]) {
    assert.equal(reply?.text, '[已删除]');
    assert.doesNotMatch(reply?.text ?? '', /风铃草|m1/);
  }
  assert.doesNotMatch(readFileSync(h.path, 'utf8'), /风铃草/);
  const restored = h.open({ limits: { pending: 3 } });
  assert.equal(restored.capacity().over, undefined);
  assert.equal(restored.get('s', 'remember')?.text, '[已删除]');
});

test('回执脱敏：存量超额时占位符反而变长会被拒，并指出未清除条数与可重试', (t) => {
  const h = fixture(t);
  for (const id of ['a', 'b']) {
    h.receipts.transition(write(id), { status: 'succeeded', summary: 'x', text: 'x' });
  }
  const used = h.open().capacity();
  const tight = h.open({ limits: { fullBytes: used.fullBytes.used } });
  assert.equal(tight.capacity().over, undefined, '刚好满额时还不是超额状态');
  const marker = '【已删除：这段占位符明显更长】';
  const preview = tight.previewRedact((row) => row.text === 'x', marker);
  assert.equal(preview.matched, 2);
  assert.match(preview.blocked ?? '', /完整记录空间/);
  const before = readFileSync(h.path, 'utf8');
  assert.throws(
    () => tight.redact((row) => row.text === 'x', marker),
    /命中 2 条回执正文尚未清除（.*完整记录空间.*）；恢复容量或排除写入故障后可重试/,
  );
  assert.equal(readFileSync(h.path, 'utf8'), before, '被拒时不改盘');
  assert.equal(h.open().get('s', 'a')?.text, 'x');
});

test('回执脱敏：写盘失败如实报告未清除，恢复后可重试成功', (t) => {
  const h = fixture(t);
  h.receipts.transition(write('a'), { status: 'succeeded', summary: '暗号风铃草', text: '暗号风铃草' });
  renameSync(h.path, h.path + '.saved');
  mkdirSync(h.path);
  assert.throws(
    () => h.receipts.redact((row) => row.text.includes('风铃草'), '[已删除]'),
    /尚未清除.*可重试/,
  );
  rmSync(h.path, { recursive: true });
  renameSync(h.path + '.saved', h.path);
  assert.equal(h.receipts.redact((row) => row.text.includes('风铃草'), '[已删除]'), 1);
  assert.equal(h.open().get('s', 'a')?.text, '[已删除]');
});

test('回执脱敏：超额时不改精简记录，只脱敏仍有正文的命中行', (t) => {
  const h = fixture(t, { limit: 1 });
  h.receipts.transition(write('a'), { status: 'succeeded', summary: '暗号风铃草甲', text: '暗号风铃草甲' });
  h.receipts.transition(write('b'), { status: 'succeeded', summary: '暗号风铃草乙', text: '暗号风铃草乙' });
  const tight = h.open({ limit: 1, limits: { writes: 1 } });
  assert.match(tight.capacity().over ?? '', /已有记录超过写入名额/);
  assert.equal(tight.redact((row) => row.text.includes('风铃草') || row.compact === true, '[已删除]'), 1);
  const reopened = h.open({ limit: 1, limits: { writes: 1 } });
  assert.equal(reopened.get('s', 'a')?.compact, true);
  assert.equal(reopened.get('s', 'b')?.text, '[已删除]');
});

test('回执合并：文件未变时复用已签名行，等长改写仍须校验并合并', (t) => {
  const h = fixture(t);
  h.receipts.transition(write('keep'), success);
  const mac = t.mock.method(h.integrity, 'mac');
  h.receipts.transition(write('pending'), running);
  assert.ok(!mac.mock.calls.some(call => (call.arguments[0] as ReceiptBase).operationId === 'keep'),
    '第二次写入不应逐条重签未动的记录');

  const before = readFileSync(h.path);
  h.open().transition(write('pending'), { ...running, status: 'unknown' });
  const changed = readFileSync(h.path);
  assert.equal(changed.length, before.length);
  assert.notDeepEqual(changed, before);
  h.receipts.transition(read('query'), success);
  assert.equal(h.open().get('s', 'pending')?.status, 'unknown', '保留另一实例写入的等长新状态');

  const raw = readFileSync(h.path, 'utf8');
  const invalid = raw.replace('正文', '改动');
  assert.notEqual(invalid, raw);
  assert.equal(Buffer.byteLength(invalid), Buffer.byteLength(raw));
  writeFileSync(h.path, invalid);
  assert.throws(() => h.receipts.transition(read('blocked'), running), /签名/);
  assert.equal(readFileSync(h.path, 'utf8'), invalid);
  writeFileSync(h.path, raw);
  h.receipts.transition(read('recovered'), running);
  assert.equal(h.open().get('s', 'recovered')?.status, 'running');
});

test('回执合并：读回会归一化的字段不能沿用内存原值', (t) => {
  const h = fixture(t);
  const base = write('first');
  h.receipts.transition({ ...base, tool: { ...base.tool, moduleId: '' } }, success);
  const fromDisk = h.open().get('s', 'first');
  assert.ok(fromDisk);
  assert.equal(fromDisk.tool.moduleId, undefined);
  h.receipts.transition(read('second'), success);
  assert.deepEqual(h.receipts.get('s', 'first'), fromDisk);
});

test('回执合并：写前读到原件，提交前磁盘又变，重试时仍以新账本为准', (t) => {
  const h = fixture(t);
  let replacement: Buffer | undefined;
  const current = h.open({ now: () => {
    if (replacement) {
      writeFileSync(h.path, replacement);
      replacement = undefined;
    }
    return h.clock.wallNow();
  } });
  current.transition(write('old'), running);
  const before = readFileSync(h.path);
  h.open().transition(write('other'), success);
  replacement = readFileSync(h.path);
  writeFileSync(h.path, before);
  current.transition(write('old'), success);
  const after = h.open();
  assert.equal(after.get('s', 'other')?.status, 'succeeded');
  assert.equal(after.get('s', 'old')?.status, 'succeeded');
});

test('回执合并：重挂后的新实例写入与核对审计，不被旧实例缓存的晚到收尾覆盖', (t) => {
  for (const late of [
    { status: 'succeeded', summary: '迟到的成功', text: '迟到的成功' },
    { status: 'failed', summary: '迟到的失败', text: '迟到的失败' },
    { status: 'unknown', summary: '迟到的未知', text: '迟到的未知', error: '迟到' },
  ] as const) {
    const h = fixture(t, { limit: 5 });
    h.receipts.transition(write('old'), running);
    h.receipts.transition(read('late'), running);
    h.receipts.all();
    const fresh = h.open({ limit: 5 });
    const review = fresh.review(fresh.get('s', 'old')!, 'not-executed');
    fresh.transition(write('new'), { status: 'succeeded', summary: '新写入', text: '新写入' });
    h.receipts.transition(read('late'), late);
    const reopened = h.open({ limit: 5 });
    assert.deepEqual(reopened.recentReviews(), [review], `${late.status}：核对审计不能减少`);
    assert.equal(reopened.get('s', 'old')?.reviewId, review.id);
    assert.equal(reopened.get('s', 'old')?.status, 'failed');
    assert.equal(reopened.get('s', 'new')?.status, 'succeeded');
    assert.equal(reopened.get('s', 'late')?.status, late.status);
    assert.deepEqual(h.receipts.all(), reopened.all(), '旧实例缓存同步到合并后的最新账本');
    assert.throws(() => h.receipts.transition(write('old'), late), /已有终态|拒绝覆盖/, '终态不被旧实例覆盖');
    assert.deepEqual(h.open({ limit: 5 }).all(), reopened.all(), '拒绝覆盖时磁盘不变');
  }
});

test('回执合并：旧实例脱敏也按操作合并，不丢掉新实例刚写入的记录', (t) => {
  const h = fixture(t);
  h.receipts.transition(write('secret'), { status: 'succeeded', summary: '暗号风铃草', text: '暗号风铃草' });
  h.receipts.all();
  const fresh = h.open();
  fresh.transition(read('new'), success);
  assert.equal(h.receipts.redact((row) => row.text.includes('风铃草'), '[已删除]'), 1);
  const reopened = h.open();
  assert.equal(reopened.get('s', 'new')?.status, 'succeeded');
  assert.equal(reopened.get('s', 'secret')?.text, '[已删除]');
});

test('回执容量：刚好满额可结单；存量已超额要先恢复原容量并拒绝结单与写入', (t) => {
  const full = fixture(t, { limits: { pending: 2 } });
  full.receipts.transition(read('p1'), running);
  full.receipts.transition(read('p2'), running);
  assert.equal(full.receipts.capacity().over, undefined);
  assert.equal(full.receipts.capacity().pending.remaining, 0);
  const review = full.receipts.review(full.receipts.get('s', 'p1')!, 'not-executed');
  assert.equal(full.receipts.capacity().pending.used, 1);
  assert.equal(full.receipts.get('s', 'p1')?.reviewId, review.id);

  const over = fixture(t);
  for (const id of ['p1', 'p2', 'p3']) over.receipts.transition(read(id), running);
  const tight = over.open({ limits: { pending: 2 } });
  const message = tight.capacity().over ?? '';
  assert.match(message, /已有未决记录超过未决名额（3 \/ 2）/);
  assert.match(message, /回执容量倍数/);
  assert.doesNotMatch(message, /请先核对/, '存量超额时不能建议先核对（结单也会被拒）');
  assert.throws(() => tight.review(tight.get('s', 'p1')!, 'not-executed'), /已有未决记录超过未决名额/);
  assert.throws(() => tight.transition(read('p4'), running), /已有未决记录超过未决名额/);
  const restored = over.open({ limits: { pending: 3 } });
  assert.equal(restored.capacity().over, undefined);
  restored.review(restored.get('s', 'p1')!, 'executed');
  assert.equal(over.open().get('s', 'p1')?.reviewId !== undefined, true);
});
