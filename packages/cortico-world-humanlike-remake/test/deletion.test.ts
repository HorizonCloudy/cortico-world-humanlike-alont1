/**
 * 删除级联（#48）：正文从记忆里删掉之后，回执与主动联系历史里的副本也要脱敏，
 * 同时 id、状态、结局与时间保留；墓碑随删除写入。
 */
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DeletionCascade, REDACTED_MARKER, matches } from '../src/deletion.ts';
import { ReceiptStore } from '../src/receipts.ts';
import { ProactiveScheduler } from '../src/proactive/scheduler.ts';
import { ProactiveLedger } from '../src/proactive/ledger.ts';
import { TombstoneLedger, deriveTombstoneKey } from '../src/tombstones.ts';
import type { Clock } from '../src/clock.ts';
import { tempDir } from './helpers/pack.ts';

const NOW = Date.parse('2026-12-20T00:00:00Z');
const SECRET = '暗号是紫罗兰';
const SCOPE = { pack: 'humanlike-memory', location: { kind: 'private' as const, id: 'u-a' }, subject: 'u-a' };

const clock: Clock = { wallNow: () => new Date(NOW), monotonicMs: () => 0 };

const pack = { id: 'humanlike-memory', version: '0.1.0' };

test('删除级联：回执与主动联系正文脱敏，id/状态保留；不相干的记录不动', (t) => {
  const dir = tempDir('humanlike-cascade-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const receipts = new ReceiptStore(join(dir, 'receipts.json'), { now: () => new Date(NOW) });
  const writeReceipt = (operationId: string, text: string): void => {
    const base = {
      sessionId: 'sess-a',
      operationId,
      dedupeKey: `d-${operationId}`,
      tool: { pack, toolId: 'memory_remember', moduleId: 'memory' },
    };
    receipts.transition(base, { status: 'running', summary: '执行中', text: '' });
    receipts.transition(base, { status: 'succeeded', summary: text, text });
  };
  writeReceipt('op-secret', `记好了 [m1]：${SECRET}`);
  writeReceipt('op-other', '记好了 [m2]：晚饭吃面');

  const ledgerPath = join(dir, 'proactive.json');
  writeFileSync(
    ledgerPath,
    JSON.stringify({
      version: 1,
      queue: [
        {
          id: 'intent-1',
          eventKey: 'evt-1',
          content: `想问问 ${SECRET} 的事`,
          reason: `因为 ${SECRET}`,
          pack,
          moduleId: 'memory',
          toolId: 'memory_remember',
          enqueuedAt: '2026-12-20T00:00:00Z',
          authorization: { level: 'B', sessionId: 'sess-a', enablementId: 'en-1' },
        },
        {
          id: 'intent-2',
          eventKey: 'evt-2',
          content: '提醒吃饭',
          reason: '到点了',
          pack,
          moduleId: 'memory',
          toolId: 'memory_remember',
          enqueuedAt: '2026-12-20T00:00:00Z',
          authorization: { level: 'B', sessionId: 'sess-a', enablementId: 'en-1' },
        },
      ],
      sentKeys: ['evt-0'],
      history: [
        {
          id: 'rec-1',
          eventKey: 'evt-0',
          content: `之前提过：${SECRET}`,
          reason: `因为 ${SECRET}`,
          note: SECRET,
          pack,
          moduleId: 'memory',
          toolId: 'memory_remember',
          outcome: 'sent',
          at: '2026-12-19T00:00:00Z',
        },
      ],
      declines: 0,
      sentToday: 1,
    }),
  );

  const proactive = new ProactiveScheduler({
    ledgerPath,
    timezone: 'UTC',
    clock,
    config: () => ({}),
    canWrite: () => undefined,
  });
  const tombstones = new TombstoneLedger({
    path: join(dir, 'suppression.json'),
    key: deriveTombstoneKey(Buffer.alloc(32, 9), 'host-secret'),
  });
  const cascade = new DeletionCascade({ tombstones, receipts, proactive });
  const request = {
    records: [{ id: 'm1', text: SECRET, scope: SCOPE }],
    scope: SCOPE,
    person: 'u-a',
  };

  const preview = cascade.preview(request);
  assert.equal(preview.tombstones, 1);
  assert.equal(preview.receipts, 1);
  assert.equal(preview.proactiveQueue, 1);
  assert.equal(preview.proactiveHistory, 1);
  assert.equal(preview.refusal, undefined);

  const report = cascade.commit(request);
  assert.deepEqual(report.refusals, []);
  assert.equal(report.tombstones, 1);
  assert.equal(report.receipts, 1);
  assert.equal(report.proactiveQueue, 1);
  assert.equal(report.proactiveHistory, 1);

  // 回执：正文与摘要换成占位符；operationId、状态保留。
  const secret = receipts.get('sess-a', 'op-secret')!;
  assert.equal(secret.text, REDACTED_MARKER);
  assert.equal(secret.summary, REDACTED_MARKER);
  assert.equal(secret.status, 'succeeded');
  assert.equal(secret.operationId, 'op-secret');
  // 不相干的回执原样。
  assert.match(receipts.get('sess-a', 'op-other')!.text, /晚饭吃面/);

  // 主动联系：命中的待发意图作废（不能再被发出去），历史正文脱敏、结局保留。
  const ledger = new ProactiveLedger(ledgerPath);
  const loaded = ledger.load();
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.deepEqual(
      loaded.state.queue.map((intent) => intent.id),
      ['intent-2'],
    );
    assert.equal(loaded.state.history[0]!.content, REDACTED_MARKER);
    assert.equal(loaded.state.history[0]!.reason, REDACTED_MARKER);
    assert.equal(loaded.state.history[0]!.note, REDACTED_MARKER);
    assert.equal(loaded.state.history[0]!.id, 'rec-1');
    assert.equal(loaded.state.history[0]!.outcome, 'sent');
  }
  // 墓碑记下了：同一 id/正文不能再被导回来。
  assert.equal(tombstones.isSuppressed({ id: 'm1', scope: SCOPE }).suppressed, true);
});

test('没有密钥：级联如实拒绝墓碑，但其它脱敏照做', (t) => {
  const dir = tempDir('humanlike-cascade-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipts = new ReceiptStore(join(dir, 'receipts.json'), { now: () => new Date(NOW) });
  const base = {
    sessionId: 'sess-a',
    operationId: 'op-1',
    dedupeKey: 'd1',
    tool: { pack, toolId: 'memory_remember', moduleId: 'memory' },
  };
  receipts.transition(base, { status: 'succeeded', summary: SECRET, text: SECRET });
  const proactive = new ProactiveScheduler({
    ledgerPath: join(dir, 'proactive.json'),
    timezone: 'UTC',
    clock,
    config: () => ({}),
    canWrite: () => undefined,
  });
  const tombstones = new TombstoneLedger({
    path: join(dir, 'suppression.json'),
    key: deriveTombstoneKey(undefined, 'host-secret'),
  });
  const report = new DeletionCascade({ tombstones, receipts, proactive }).commit({
    records: [{ id: 'm1', text: SECRET, scope: SCOPE }],
    scope: SCOPE,
  });
  assert.equal(report.tombstones, 0);
  assert.ok(report.refusals.some((reason) => reason.includes('没有主密钥')));
  assert.equal(receipts.get('sess-a', 'op-1')!.text, REDACTED_MARKER);
});


test('命中判定逐段压空白再用换行拼：针不跨段误命中，折行副本仍命中（审查 H26）', () => {
  // 同一段话换了折行：仍要命中。
  assert.equal(matches(new Set(['暗号是 紫罗兰']), '暗号是\n紫罗兰'), true);
  // 两段各自的尾巴与开头拼起来才像针：不能算命中。
  assert.equal(matches(new Set(['紫罗兰 暗号']), '开头是紫罗兰', '暗号在结尾'), false);
  // 针完整地落在某一段里：命中。
  assert.equal(matches(new Set(['紫罗兰暗号']), '别的话', '紫罗兰暗号在这里'), true);
  assert.equal(matches(new Set<string>(), '紫罗兰'), false);
});
