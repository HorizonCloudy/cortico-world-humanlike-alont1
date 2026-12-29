import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HUMANLIKE_REMAKE, HumanlikeRemakeWorld, RECEIPTS_PANEL } from '../src/index.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { askPrivate, authorizeAndExec, exec, harness, invokePanel, SESSION_A, type DefaultHarness } from './helpers/default-pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { PACKAGE_DIR, isFailed, textOf } from './helpers/world.ts';

async function open(t: TestContext, h: DefaultHarness, warnings?: string[]): Promise<DefaultHarness> {
  const { cfg, botDir, dataDir } = h;
  const world = new HumanlikeRemakeWorld({
    cfg, botDir, dataDir, packageDir: PACKAGE_DIR, timezone: 'UTC', receiptWindow: 2,
  });
  t.after(() => world.stop());
  const fake = makeFakeHost();
  const host = warnings === undefined ? fake : {
    ...fake, log: { ...fake.log, warn: (message: string) => { warnings.push(message); } },
  };
  await world.start(host);
  return { ...h, host, world };
}

test('回执范围：两条正文写满后换场景重查，重启再投原号和新号都只加一次交情', async (t) => {
  const writes = t.mock.method(IMPLEMENTATIONS.get('builtin.affinity_update')!, 'run');
  const queries = t.mock.method(IMPLEMENTATIONS.get('builtin.life_now')!, 'run');
  const h = await open(t, await harness(t, { start: false }));
  const args = { person: 'u-a', delta: 1, note: '只写一次' };
  const original = 'op-affinity-do';
  await askPrivate(h, '在吗');
  assert.match((await authorizeAndExec(h, 'affinity', 'affinity_update', args)).after, /记下了/);
  assert.equal(isFailed(await exec(h, 'life', 'life_now', {}, { operationId: 'private' })), false);
  await askPrivate(h, '请检查单元测试');
  assert.equal(isFailed(await exec(h, 'life', 'life_now', {}, { operationId: 'work' })), false);
  assert.equal(queries.mock.callCount(), 2);
  await h.world.stop();

  const again = await open(t, h);
  const retry = (operationId: string, extra = {}) =>
    exec(again, 'affinity', 'affinity_update', { ...args, ...extra }, { operationId });
  await askPrivate(again, '回来啦');
  assert.match(textOf(await retry(original)), /B 级确认/, '重启后先重新授权，不从精简记录绕过授权');
  const pending = await invokePanel(again, 'pending') as { id: string }[];
  await invokePanel(again, 'confirm', [pending[0].id]);
  for (const id of [original, 'retry']) {
    const result = await retry(id);
    assert.equal(isFailed(result), false, textOf(result));
    assert.match(textOf(result), /已执行过，原文已清理，本次未重复执行/);
    assert.doesNotMatch(textOf(result), /记下了|只写一次/);
  }
  assert.match(textOf(await retry(original, { delta: 2 })), /去重键不同/);
  await askPrivate(again, '请检查单元测试');
  for (const id of [original, 'outside']) {
    const outside = await retry(id);
    assert.equal(isFailed(outside), true);
    assert.match(textOf(outside), /作用域/);
    assert.doesNotMatch(textOf(outside), /上一次|op-affinity-do|记下了|只写一次|原文已清理/);
  }
  assert.equal(writes.mock.callCount(), 1);
  const invoke = again.world.webUi().invoke!;
  const found = await invoke(RECEIPTS_PANEL, 'get', [original, SESSION_A]);
  assert.match(JSON.stringify(found), /已执行过，原文已清理/);
  assert.doesNotMatch(JSON.stringify(found), /Scope|dedupeKey|记下了|只写一次/);
  assert.deepEqual(await invoke(RECEIPTS_PANEL, 'get', ['retry']), []);
  const file = JSON.parse(readFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), 'utf8'));
  assert.equal(file.version, 3);
  assert.equal(file.receipts.filter((row: { compact?: boolean }) => !row.compact).length, 2);
  const compact = file.receipts.find((row: { operationId: string }) => row.operationId === original);
  assert.equal(compact.compact, true);
  assert.doesNotMatch(JSON.stringify(compact), /"text"|"summary"|"error"|legacyDedupeKey|记下了|只写一次/);
});

test('回执容量：宿主默认一倍，配置只接受一至四的整数，重启生效', async (t) => {
  const h = await harness(t, { start: false });
  assert.equal(HUMANLIKE_REMAKE.defaults().receiptCapacityScale, 1);
  for (const [value, scale] of [[1, 1], [2, 2], [4, 4], [0, 1], [5, 1], [1.5, 1]]) {
    h.cfg.receiptCapacityScale = value;
    const current = await open(t, h);
    h.cfg.receiptCapacityScale = 3;
    const state = await current.world.webUi().invoke!(RECEIPTS_PANEL, 'state', []) as {
      capacity: { scale: number } & Record<string, { limit: number }>;
    };
    assert.equal(state.capacity.scale, scale);
    assert.equal(state.capacity.writes.limit, 10_000 * scale);
    assert.equal(state.capacity.pending.limit, 256 * scale);
    assert.equal(state.capacity.compactBytes.limit, 16 * 1024 ** 2 * scale);
    assert.equal(state.capacity.fullBytes.limit, 48 * 1024 ** 2 * scale);
    await current.world.stop();
  }
});

test('回执迁移：旧档超额时启动提醒扩容，扩容后完整迁移，已升级的账本降档不误报', async (t) => {
  const h = await harness(t, { start: false });
  const file = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  const receipts = Array.from({ length: 257 }, (_, i) => ({
    sessionId: 's', operationId: `op-${i}`, dedupeKey: `secret-${i}`, status: 'unknown',
    tool: { pack: { id: 'p', version: '1.0.0' }, toolId: 't' },
    text: '私密正文', createdAt: '2024-01-01',
  }));
  const raw = JSON.stringify({ version: 2, receipts });
  writeFileSync(file, raw);
  const warnings: string[] = [];
  const first = await open(t, h, warnings);
  assert.equal(readFileSync(file, 'utf8'), raw);
  const alerts = warnings.filter(message => message.includes('暂停迁移'));
  assert.equal(alerts.length, 1, JSON.stringify(warnings));
  assert.match(alerts[0], /回执账本.*保留.*257.*256.*回执容量倍数.*重启/);
  assert.doesNotMatch(alerts[0], /私密正文|secret-/);
  await first.world.stop();

  warnings.length = 0;
  h.cfg.receiptCapacityScale = 2;
  const expanded = await open(t, h, warnings);
  const migrated = readFileSync(file, 'utf8');
  const data = JSON.parse(migrated);
  assert.equal(data.version, 3);
  assert.equal(data.receipts.length, receipts.length);
  await expanded.world.stop();
  h.cfg.receiptCapacityScale = 1;
  const reduced = await open(t, h, warnings);
  const state = await reduced.world.webUi().invoke!(RECEIPTS_PANEL, 'state', []) as {
    capacity: { over?: string };
  };
  assert.match(state.capacity.over ?? '', /257.*256/);
  assert.equal(readFileSync(file, 'utf8'), migrated);
  assert.doesNotMatch(warnings.join('\n'), /暂停迁移/);
  await reduced.world.stop();
});
