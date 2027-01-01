/**
 * 受审代码审计（#124/#75 §1.3）：
 * - 不给 SDK 日志接口：context 没有 log / logger / console；
 * - 壳统一生成审计：每次 pack.run 调用落一条（结果码、耗时、包与工具标识、回执引用）；
 * - 结果码与失败两分同构：succeeded / refused（执行前被拒）/ unknown（启动后失败）；
 * - 不记参数、输出或凭据；审计写不进去不改变工具结果，面板如实报错；
 * - 存储：签名、篡改 fail-closed、容量上限、最近在前。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PACK_IMPLEMENTATION } from 'humanlike-playbook-schema';
import { RecordIntegrity } from '../src/integrity.ts';
import { PackAuditStore, PACK_AUDIT_LIMIT } from '../src/pack-audit.ts';
import { reviewedContext } from '../src/reviewed/entry.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { readPackDirectory } from '../src/index.ts';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { SESSION_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { callExec, isFailed, textOf } from './helpers/world.ts';
import { writePack } from './helpers/pack.ts';

const PACK = 'audit-test';
const VERSION = '0.1.0';
const MODULE = 'calc';
const CODE_FILE = 'modules/calc/run.mjs';

const CODE = [
  'export async function run(context) {',
  '  if (context.tool === undefined) return { started: true };',
  '  if (context.tool === "ok") return "OK_OUTPUT";',
  '  if (context.tool === "boom") throw new Error("EXPLODE_FAILURE");',
  '  if (context.tool === "keys") return JSON.stringify(Object.keys(context));',
  '  return "unknown-tool";',
  '}',
].join('\n');

function tempStore(): { store: PackAuditStore; path: string; integrity: RecordIntegrity } {
  const dir = mkdtempSync(join(tmpdir(), 'pack-audit-'));
  const path = join(dir, 'pack-audit.json');
  const integrity = new RecordIntegrity({ source: 'local-file', key: Buffer.alloc(32, 7) });
  return { store: new PackAuditStore({ path, integrity }), path, integrity };
}

const sampleInput = (n: number) => ({
  packId: PACK,
  packVersion: VERSION,
  toolId: 'ok',
  moduleId: MODULE,
  outcome: 'succeeded' as const,
  durationMs: n,
  sessionId: 's1',
  operationId: `op-${n}`,
});

test('PackAuditStore：读写往返、最近在前、缺文件是空表', () => {
  const { store } = tempStore();
  assert.deepEqual(store.load(), { ok: true, entries: [] });
  assert.deepEqual(store.recent(), []);

  store.append(sampleInput(1));
  store.append(sampleInput(2));
  const loaded = store.load();
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.deepEqual(loaded.entries.map((entry) => entry.operationId), ['op-1', 'op-2']);
  assert.equal(typeof loaded.entries[0]?.at, 'string');
  // recent 新的在前，limit 截断
  assert.deepEqual(store.recent(1).map((entry) => entry.operationId), ['op-2']);
  assert.deepEqual(store.recent(5).map((entry) => entry.operationId), ['op-2', 'op-1']);
});

test('PackAuditStore：签名可验证，改一条就整份拒绝（fail-closed）', () => {
  const { store, path } = tempStore();
  store.append(sampleInput(1));
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    entries: Array<Record<string, unknown>>;
  };
  // 正常签名文件能读
  assert.equal(store.load().ok, true);
  // 篡改结果码：签名不符，读与写都拒绝
  parsed.entries[0]!['outcome'] = 'refused';
  writeFileSync(path, JSON.stringify(parsed));
  const tampered = store.load();
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.match(tampered.reason, /签名不符|被改过/);
  assert.throws(() => store.append(sampleInput(2)), /签名不符|被改过/);
  assert.throws(() => store.recent(), /签名不符|被改过/);
});

test('PackAuditStore：超过容量保留最近 PACK_AUDIT_LIMIT 条', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-audit-limit-'));
  const plain = new PackAuditStore({ path: join(dir, 'pack-audit.json') });
  const total = PACK_AUDIT_LIMIT + 2;
  for (let i = 1; i <= total; i += 1) plain.append(sampleInput(i));
  const loaded = plain.load();
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.equal(loaded.entries.length, PACK_AUDIT_LIMIT);
  assert.equal(loaded.entries[0]?.operationId, 'op-3', '最旧的被淘汰');
  assert.equal(loaded.entries[loaded.entries.length - 1]?.operationId, `op-${total}`);
});

interface AuditHarnessOptions {
  readonly hostRemainingMs?: () => number | undefined;
}

async function auditHarness(t: TestContext, options: AuditHarnessOptions = {}): Promise<PackHarness> {
  const cfg: HumanlikeRemakeSection = { enabled: true, activePack: PACK, packsRoot: '' };
  const h = await packHarness(t, {
    dataDirPrefix: 'audit-',
    botDirPrefix: 'audit-bot-',
    cfg,
    writeSettings: () => {},
    start: false,
    ...(options.hostRemainingMs === undefined ? {} : { hostRemainingMs: options.hostRemainingMs }),
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    version: VERSION,
    code: { [CODE_FILE]: CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        tools: [
          { id: 'ok', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'boom', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'keys', implementation: PACK_IMPLEMENTATION, permissions: [] },
        ],
      },
    ],
  });
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '跑一下');
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: 'worker' }]);
  return h;
}

let opSeq = 0;
interface RanStep {
  readonly operationId: string;
  readonly outcome: Awaited<ReturnType<typeof callExec>>;
}

function execStep(h: PackHarness, toolId: string): Promise<RanStep> {
  opSeq += 1;
  const operationId = `audit-${opSeq}`;
  return callExec(
    h.world,
    { operationId, packVersion: VERSION, moduleId: MODULE, toolId, args: { note: 'SECRET_ARG' } },
    SESSION_A,
  ).then((outcome) => ({ operationId, outcome }));
}

/** 完成 C 级运行确认：第一次调用触发待确认，确认后再调用一次。 */
async function grantAndRun(h: PackHarness, toolId: string): Promise<RanStep> {
  const first = await execStep(h, toolId);
  const pending = (await invokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    status: string;
  }>;
  const request = pending.find((item) => item.tool.toolId === toolId && item.status === 'pending');
  assert.ok(request !== undefined, `应有 ${toolId} 的待确认请求：${JSON.stringify(pending)}`);
  void first;
  await invokePanel(h, 'confirm', [request.id]);
  return execStep(h, toolId);
}

interface AuditRow {
  at: string;
  packId: string;
  packVersion: string;
  toolId: string;
  moduleId?: string;
  outcome: string;
  durationMs: number;
  sessionId: string;
  operationId: string;
}

function readAudit(h: PackHarness): AuditRow[] {
  const raw = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'pack-audit.json'), 'utf8'),
  ) as { entries: AuditRow[] };
  return raw.entries;
}

function receiptStatus(h: PackHarness, operationId: string): string | undefined {
  const parsed = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), 'utf8'),
  ) as { receipts: Array<{ operationId: string; status: string }> };
  return parsed.receipts.find((item) => item.operationId === operationId)?.status;
}

test('成功调用：审计记下结果码、耗时、包与工具标识、回执引用，不记参数与输出', async (t) => {
  const h = await auditHarness(t);
  const ran = await grantAndRun(h, 'ok');
  assert.equal(isFailed(ran.outcome), false, textOf(ran.outcome));

  const rows = readAudit(h).filter((row) => row.operationId === ran.operationId);
  assert.equal(rows.length, 1, `该次调用应恰好一条审计：${JSON.stringify(readAudit(h))}`);
  const entry = rows[0]!;
  assert.equal(entry.packId, PACK);
  assert.equal(entry.packVersion, VERSION);
  assert.equal(entry.moduleId, MODULE);
  assert.equal(entry.toolId, 'ok');
  assert.equal(entry.outcome, 'succeeded');
  assert.equal(entry.sessionId, SESSION_A);
  assert.ok(Number.isSafeInteger(entry.durationMs) && entry.durationMs >= 0, `耗时：${entry.durationMs}`);
  assert.ok(Number.isFinite(Date.parse(entry.at)), `时间：${entry.at}`);
  // 回执引用真的能对上回执账本
  assert.equal(receiptStatus(h, ran.operationId), 'succeeded');
  // 只记元数据：不记参数、输出或凭据
  assert.deepEqual(Object.keys(entry).sort(), [
    'at', 'durationMs', 'moduleId', 'operationId', 'outcome', 'packId', 'packVersion', 'sessionId', 'toolId',
  ]);
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes('SECRET_ARG'), false);
  assert.equal(serialized.includes('OK_OUTPUT'), false);
});

test('执行前被拒（宿主无剩余）：审计结果码 refused，回执为确定失败', async (t) => {
  const h = await auditHarness(t, { hostRemainingMs: () => 0 });
  const ran = await grantAndRun(h, 'ok');
  assert.equal(isFailed(ran.outcome), true, textOf(ran.outcome));
  assert.match(textOf(ran.outcome), /宿主剩余时间不足/, textOf(ran.outcome));
  assert.equal(receiptStatus(h, ran.operationId), 'failed');

  const rows = readAudit(h).filter((row) => row.operationId === ran.operationId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, 'refused');
  assert.equal(rows[0]!.toolId, 'ok');
});

test('启动后抛错：审计结果码 unknown，回执为结果未知', async (t) => {
  const h = await auditHarness(t);
  const ran = await grantAndRun(h, 'boom');
  assert.equal(isFailed(ran.outcome), false, textOf(ran.outcome));
  assert.equal(receiptStatus(h, ran.operationId), 'unknown');

  const rows = readAudit(h).filter((row) => row.operationId === ran.operationId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, 'unknown');
  assert.equal(rows[0]!.toolId, 'boom');
});

test('SDK 没有日志接口：context 不带 log / logger / console', async (t) => {
  // 共享上下文只有面板、工具与参数
  assert.deepEqual(Object.keys(reviewedContext({}, { tool: 'ok', args: {} })).sort(), ['args', 'panel', 'tool']);
  const h = await auditHarness(t);
  const ran = await grantAndRun(h, 'keys');
  assert.equal(isFailed(ran.outcome), false, textOf(ran.outcome));
  const text = textOf(ran.outcome);
  const keys = JSON.parse(text.slice(text.indexOf('['))) as string[];
  for (const banned of ['log', 'logger', 'console', 'print', 'warn', 'error']) {
    assert.equal(keys.includes(banned), false, `context 不应有 ${banned}：${JSON.stringify(keys)}`);
  }
});

test('审计写不进去不改变工具结果；面板如实报错', async (t) => {
  const h = await auditHarness(t);
  const path = join(h.dataDir, 'humanlike-remake', 'pack-audit.json');
  writeFileSync(path, '{"version":1,"entries":"oops"}');

  const ran = await grantAndRun(h, 'ok');
  assert.equal(isFailed(ran.outcome), false, textOf(ran.outcome));
  assert.match(textOf(ran.outcome), /OK_OUTPUT/);
  assert.equal(receiptStatus(h, ran.operationId), 'succeeded');

  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined);
  await assert.rejects(
    invoke.call(h.world.webUi(), 'receipts', 'packAudit', [10]),
    /受审代码审计/,
  );
});

test('面板 RPC：receipts.packAudit 新的在前，limit 参数受校验', async (t) => {
  const h = await auditHarness(t);
  const ran = await grantAndRun(h, 'ok');
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined);
  const rows = (await invoke.call(h.world.webUi(), 'receipts', 'packAudit', [10])) as AuditRow[];
  assert.ok(Array.isArray(rows));
  assert.ok(rows.some((row) => row.operationId === ran.operationId && row.outcome === 'succeeded'));
  // 新的在前
  const stamps = rows.map((row) => Date.parse(row.at));
  for (let i = 1; i < stamps.length; i += 1) assert.ok(stamps[i - 1]! >= stamps[i]!);
  await assert.rejects(
    invoke.call(h.world.webUi(), 'receipts', 'packAudit', [0]),
    /1–100 的整数/,
  );
  await assert.rejects(
    invoke.call(h.world.webUi(), 'receipts', 'packAudit', [1, 2]),
    /一个可选参数/,
  );
});
