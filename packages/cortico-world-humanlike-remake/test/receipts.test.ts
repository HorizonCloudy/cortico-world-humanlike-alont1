/**
 * 回执账本单测：状态迁移、最近列表、按 operationId/去重键查询、旧版本兼容、
 * 损坏 fail-closed、写盘失败不留幽灵记录、读错误不缓存、上限与重启读回。
 * 不依赖宿主；World 层的去重/超时行为在 world.test.ts。
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  RECEIPTS_PANEL,
  ReceiptStore,
  invokeReceipts,
  receiptKey,
  replayText,
  type Receipt,
  type ReceiptBase,
} from '../src/receipts.ts';
import { tempDir } from './helpers/pack.ts';

const tool = (overrides: Partial<ReceiptBase['tool']> = {}): ReceiptBase['tool'] => ({
  pack: { id: 'p', version: '0.1.0' },
  toolId: 't',
  moduleId: 'm',
  ...overrides,
});

const base = (overrides: Partial<ReceiptBase> = {}): ReceiptBase => ({
  sessionId: 's1',
  operationId: 'op-1',
  dedupeKey: 'key-1',
  tool: tool(),
  ...overrides,
});

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    ...base(),
    status: 'succeeded',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
    summary: '成功',
    text: '结果',
    ...overrides,
  };
}

function tempStore(
  t: TestContext,
  prefix = 'humanlike-receipts-',
  options: { limit?: number; now?: () => Date } = {},
): { store: ReceiptStore; path: string } {
  const dir = tempDir(prefix);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'humanlike-remake', 'receipts.json');
  mkdirSync(join(dir, 'humanlike-remake'), { recursive: true });
  return { store: new ReceiptStore(path, options), path };
}

test('回执：同一键状态迁移只留一条；createdAt 保留首次时间，updatedAt 每次更新', (t) => {
  let tick = 0;
  const { store } = tempStore(t, 'humanlike-receipts-', {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
  });
  assert.equal(store.error(), undefined);

  store.transition(base(), { status: 'running', summary: '执行中', text: '' });
  const running = store.get('s1', 'op-1');
  assert.equal(running?.status, 'running');
  assert.equal(running?.createdAt, running?.updatedAt, '首次记录两个时间相同');

  store.transition(base(), { status: 'succeeded', summary: '完成', text: '完成结果' });
  assert.equal(store.all().length, 1, '同一键只留一条');
  const hit = store.get('s1', 'op-1');
  assert.equal(hit?.status, 'succeeded');
  assert.equal(hit?.text, '完成结果');
  assert.equal(hit?.createdAt, running?.createdAt, 'createdAt 保留首次时间');
  assert.notEqual(hit?.updatedAt, running?.updatedAt, 'updatedAt 是本次迁移时间');

  assert.throws(
    () => store.transition(base({ dedupeKey: 'other' }), { status: 'failed', summary: 'x', text: 'x' }),
    /去重键不同/,
    '同一 operationId 换内容不许静默覆盖',
  );
});

test('回执：recent 新的在前，按 operationId 可跨会话查、也可限定会话，按去重键可查', (t) => {
  const { store } = tempStore(t);
  store.put(receipt({ sessionId: 's1', operationId: 'op-a', dedupeKey: 'k-a' }));
  store.put(receipt({ sessionId: 's1', operationId: 'op-b', dedupeKey: 'k-b' }));
  store.put(receipt({ sessionId: 's2', operationId: 'op-a', dedupeKey: 'k-a' }));

  assert.deepEqual(
    store.recent(2).map((item) => `${item.sessionId}/${item.operationId}`),
    ['s2/op-a', 's1/op-b'],
  );
  assert.equal(store.findByOperationId('op-a').length, 2, '不同会话复用同一 operationId 各占一条');
  assert.deepEqual(
    store.findByOperationId('op-a', 's2').map((item) => item.sessionId),
    ['s2'],
  );
  assert.deepEqual(
    store.findByDedupeKey('k-a').map((item) => item.sessionId),
    ['s2', 's1'],
    '同一内容跨会话/操作都能查到，新的在前',
  );
  assert.equal(receiptKey('s1', 'op-a'), receiptKey('s1', 'op-a'));
  assert.notEqual(receiptKey('s1', 'op-a'), receiptKey('s2', 'op-a'));
});

test('回执：version 1 的旧记录没有状态字段，按成功读入', (t) => {
  const { store, path } = tempStore(t);
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      receipts: [
        {
          sessionId: 's1',
          operationId: 'op-old',
          dedupeKey: 'k',
          createdAt: '2026-01-01T00:00:00.000Z',
          packId: 'p',
          packVersion: '0.1.0',
          moduleId: 'm',
          toolId: 't',
          text: '旧结果',
        },
      ],
    }),
    'utf8',
  );
  assert.equal(store.error(), undefined);
  const hit = store.get('s1', 'op-old');
  assert.equal(hit?.status, 'succeeded');
  assert.equal(hit?.text, '旧结果');
  assert.equal(hit?.updatedAt, hit?.createdAt);
  assert.deepEqual(hit?.tool, tool());
});

test('回执损坏 fail-closed：不当作空账本，写入与查询都拒绝', (t) => {
  const valid = {
    sessionId: 's',
    operationId: 'o',
    dedupeKey: 'k',
    text: 't',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'succeeded',
    tool: { pack: { id: 'p', version: '0.1.0' }, toolId: 't' },
  };
  const cases: Array<{ name: string; text: string }> = [
    { name: '不是 JSON', text: '{ not json' },
    { name: '顶层不是对象', text: 'null' },
    // v3 已可读，用 v4 验证未知版本仍被拒绝。
    { name: '版本不支持', text: JSON.stringify({ version: 4, receipts: [] }) },
    {
      name: 'v2 缺状态',
      text: JSON.stringify({ version: 2, receipts: [{ ...valid, status: undefined }] }),
    },
    {
      name: '状态不在枚举里',
      text: JSON.stringify({ version: 2, receipts: [{ ...valid, status: 'done' }] }),
    },
    {
      name: '工具身份缺失',
      text: JSON.stringify({ version: 2, receipts: [{ ...valid, tool: undefined }] }),
    },
    {
      name: '工具身份形状不对',
      text: JSON.stringify({
        version: 2,
        receipts: [{ ...valid, tool: { pack: { id: 'p', version: 1 }, toolId: 't' } }],
      }),
    },
    {
      name: '字段类型不对',
      text: JSON.stringify({ version: 2, receipts: [{ ...valid, summary: 1 }] }),
    },
  ];

  for (const item of cases) {
    const { store, path } = tempStore(t);
    writeFileSync(path, item.text, 'utf8');
    assert.notEqual(store.error(), undefined, item.name);
    assert.equal(store.get('s', 'o'), undefined, item.name);
    assert.throws(() => store.put(receipt()), /回执|损坏/, item.name);
    assert.throws(() => invokeReceipts(store, 'recent', []), /回执/, item.name);
    const state = invokeReceipts(store, 'state', []) as Record<string, unknown>;
    assert.notEqual(state.error, null, item.name);
  }
});

test('回执：读错误不永久缓存，文件修好后同实例恢复', (t) => {
  const { store, path } = tempStore(t);
  writeFileSync(path, '{ not json', 'utf8');
  assert.notEqual(store.error(), undefined, '坏文件先报错');
  assert.throws(() => store.put(receipt()), /回执/);

  writeFileSync(path, JSON.stringify({ version: 2, receipts: [] }), 'utf8');
  assert.equal(store.error(), undefined, '读失败不缓存：下一次重新读');
  store.put(receipt());
  assert.equal(store.get('s1', 'op-1')?.status, 'succeeded');
});

test('回执：写盘失败不改内存，不留幽灵「执行中」', (t) => {
  const { store, path } = tempStore(t);
  assert.equal(store.error(), undefined);
  rmSync(path, { force: true });
  // 账本路径被目录占住：rename 临时文件必失败（Windows EPERM，其它平台 EISDIR/ENOTEMPTY）。
  mkdirSync(path, { recursive: true });

  assert.throws(() => store.transition(base(), { status: 'running', summary: '执行中', text: '' }));
  assert.equal(store.all().length, 0, '写盘失败不落内存');
  assert.equal(store.get('s1', 'op-1'), undefined, '不会留下幽灵 running');

  rmSync(path, { recursive: true, force: true });
  store.transition(base(), { status: 'running', summary: '执行中', text: '' });
  assert.equal(store.get('s1', 'op-1')?.status, 'running', '路径恢复后可写');
});

test('回执上限只淘汰终态：running/unknown 永远保留', (t) => {
  const { store } = tempStore(t, 'humanlike-receipts-', { limit: 2 });
  store.put(receipt({ operationId: 'run-1', dedupeKey: 'k-run', status: 'running' }));
  store.put(receipt({ operationId: 'unk-1', dedupeKey: 'k-unk', status: 'unknown' }));
  // 这里验证可淘汰的只读成功记录。写入或读写类别不明的成功记录需要保留去重保护。
  for (const id of ['ok-1', 'ok-2', 'ok-3']) {
    store.put(receipt({ operationId: id, dedupeKey: `k-${id}`, status: 'succeeded', access: 'read' }));
  }
  const ids = store.all().map((item) => item.operationId);
  assert.ok(ids.includes('run-1'), 'running 不被淘汰');
  assert.ok(ids.includes('unk-1'), 'unknown 不被淘汰');
  assert.deepEqual(
    ids.filter((id) => id.startsWith('ok-')),
    ['ok-2', 'ok-3'],
    '终态只留最新的 limit 条',
  );
});

test('回执：新实例从同一文件读回（重启后语义一致）', (t) => {
  const { store, path } = tempStore(t);
  store.transition(base(), { status: 'unknown', summary: '结果未知', error: '超时' });

  const reopened = new ReceiptStore(path);
  assert.equal(reopened.get('s1', 'op-1')?.status, 'unknown');
  assert.equal(reopened.get('s1', 'op-1')?.error, '超时');
});

test('回执面板方法：参数校验与状态查询', (t) => {
  const { store } = tempStore(t);
  store.put(receipt({ sessionId: 's1', operationId: 'op-1', summary: '摘要一' }));
  store.put(receipt({ sessionId: 's2', operationId: 'op-1', summary: '摘要二' }));

  const recent = invokeReceipts(store, 'recent', [1]) as Array<Record<string, unknown>>;
  assert.equal(recent.length, 1);
  assert.equal(recent[0]?.sessionId, 's2', 'recent 新的在前');
  assert.equal((recent[0]?.tool as Record<string, unknown>)['toolId'], 't');
  assert.equal(recent[0]?.text, undefined, '列表不含完整正文');

  const all = invokeReceipts(store, 'get', ['op-1']) as Array<Record<string, unknown>>;
  assert.equal(all.length, 2);
  const one = invokeReceipts(store, 'get', ['op-1', 's1']) as Array<Record<string, unknown>>;
  assert.equal(one.length, 1);
  assert.equal(one[0]?.summary, '摘要一');
  assert.equal(one[0]?.text, '结果');

  const state = invokeReceipts(store, 'state', []) as Record<string, unknown>;
  assert.equal(state.count, 2);
  assert.equal(state.error, null);

  assert.throws(() => invokeReceipts(store, 'recent', [0]), /limit/);
  assert.throws(() => invokeReceipts(store, 'recent', [1, 2]), /recent/);
  assert.throws(() => invokeReceipts(store, 'get', []), /operationId/);
  assert.throws(() => invokeReceipts(store, 'get', ['op-1', '']), /sessionId/);
  assert.throws(() => invokeReceipts(store, 'nope', []), /未知方法/);
  assert.equal(RECEIPTS_PANEL, 'receipts');
});

test('回执面板显示未知状态与错误：列表带状态，get 带正文与错误', (t) => {
  const { store } = tempStore(t);
  store.put(
    receipt({
      operationId: 'op-unknown',
      status: 'unknown',
      summary: '超时',
      text: '部分结果',
      error: '超时',
    }),
  );

  const view = invokeReceipts(store, 'recent', []) as Array<Record<string, unknown>>;
  assert.equal(view[0]?.status, 'unknown');
  assert.equal(view[0]?.summary, '超时');

  const detail = invokeReceipts(store, 'get', ['op-unknown']) as Array<Record<string, unknown>>;
  assert.equal(detail[0]?.text, '部分结果');
  assert.equal(detail[0]?.error, '超时');
});

test('状态策略表是重放文案的唯一来源：确定失败可重试，其余先人工核对', () => {
  const failed = replayText(receipt({ status: 'failed', summary: '参数不合法' }));
  assert.match(failed, /确定失败/);
  assert.match(failed, /换一个新的 operationId 重试/);

  for (const status of ['running', 'unknown'] as const) {
    const text = replayText(receipt({ status, summary: '原因' }));
    assert.match(text, /不会重发副作用/);
    assert.match(text, /人工核对/);
  }
});

test('回执范围：重开仍能核对范围，但列表和详情都不展示标签', (t) => {
  const { store, path } = tempStore(t);
  const replayScope = 'a'.repeat(64);
  store.transition(base({ replayScope }), { status: 'running', summary: '执行中' });
  store.transition(base({ replayScope }), { status: 'succeeded', summary: '成功', text: '已保存' });
  const reopened = new ReceiptStore(path);
  assert.equal(reopened.get('s1', 'op-1')?.replayScope, replayScope);
  for (const view of [invokeReceipts(reopened, 'recent', []), invokeReceipts(reopened, 'get', ['op-1'])]) {
    assert.doesNotMatch(JSON.stringify(view), /replayScope|dedupeKey|legacyDedupeKey/);
  }
});

test('回执核对：详情按原会话和操作号精确匹配，不展示去掉空白后另一条记录的正文', (t) => {
  const { store } = tempStore(t);
  store.put(receipt({ sessionId: 's', operationId: 'x', text: '另一条结果' }));
  store.put(receipt({ sessionId: ' s ', operationId: ' x ', status: 'unknown', text: '待核对的结果' }));
  const hits = invokeReceipts(store, 'get', [' x ', ' s ']) as { text: string }[];
  assert.deepEqual(hits.map((row) => row.text), ['待核对的结果']);
  assert.deepEqual(invokeReceipts(store, 'get', ['x', ' s ']), []);
});
