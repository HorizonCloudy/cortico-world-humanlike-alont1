/**
 * 超时与取消（#124）：
 * - 有效时限 = min(宿主剩余, 用户设置, 作者推荐值)；作者只能缩短；
 * - 超时 kill 执行器、丢弃迟到结果、按结果未知收尾（不交付输出）；
 * - 宿主中止：启动前已中止 → 确定失败、不启动；运行中中止 → 终止并按未知收尾；
 * - 不把 AbortSignal / 进程 / 计时器句柄传进 context。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PACK_IMPLEMENTATION } from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/index.ts';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { effectivePackTimeoutMs } from '../src/reviewed/pack-tool.ts';
import { SESSION_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { callExec, isFailed, textOf, type ExecOptions } from './helpers/world.ts';
import { writePack } from './helpers/pack.ts';

const PACK = 'timeout-test';
const VERSION = '0.1.0';
const MODULE = 'calc';
const CODE_FILE = 'modules/calc/run.mjs';

const CODE = [
  'export async function run(context) {',
  '  if (context.tool === undefined) return { started: true };',
  '  if (context.tool === "slow") { while (true) {} }',
  '  if (context.tool === "late") {',
  '    await new Promise((resolve) => setTimeout(resolve, 600));',
  '    return "LATE_OUTPUT";',
  '  }',
  '  if (context.tool === "keys") {',
  '    return JSON.stringify({',
  '      keys: Object.keys(context),',
  '      types: Object.fromEntries(Object.keys(context).map((k) => [k, typeof context[k]])),',
  '      hasSignal: "signal" in context || "abortSignal" in context,',
  '      hasProcess: "process" in context,',
  '    });',
  '  }',
  '  return "unknown-tool";',
  '}',
].join('\n');

interface TimeoutHarnessOptions {
  readonly recommendedTimeoutMs?: number;
  readonly packCodeTimeoutMs?: number;
  readonly hostRemainingMs?: () => number | undefined;
}

async function timeoutHarness(t: TestContext, options: TimeoutHarnessOptions = {}): Promise<PackHarness> {
  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: PACK,
    packsRoot: '',
    ...(options.packCodeTimeoutMs === undefined ? {} : { packCodeTimeoutMs: options.packCodeTimeoutMs }),
  };
  const h = await packHarness(t, {
    dataDirPrefix: 'timeout-',
    botDirPrefix: 'timeout-bot-',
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
        ...(options.recommendedTimeoutMs === undefined
          ? {}
          : { recommendedTimeoutMs: options.recommendedTimeoutMs }),
        tools: [
          { id: 'slow', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'late', implementation: PACK_IMPLEMENTATION, permissions: [] },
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

function execStep(h: PackHarness, toolId: string, options: ExecOptions = {}): Promise<RanStep> {
  opSeq += 1;
  const operationId = `timeout-${opSeq}`;
  return callExec(
    h.world,
    { operationId, packVersion: VERSION, moduleId: MODULE, toolId, args: { nonce: opSeq } },
    SESSION_A,
    options,
  ).then((outcome) => ({ operationId, outcome }));
}

/** 完成 C 级运行确认：第一次调用触发待确认，确认后再调用一次。 */
async function grantAndRun(
  h: PackHarness,
  toolId: string,
  options: ExecOptions = {},
): Promise<RanStep> {
  const first = await execStep(h, toolId);
  const pending = (await invokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    status: string;
  }>;
  const request = pending.find((item) => item.tool.toolId === toolId && item.status === 'pending');
  assert.ok(request !== undefined, `应有 ${toolId} 的待确认请求：${JSON.stringify(pending)}`);
  await invokePanel(h, 'confirm', [request.id]);
  return execStep(h, toolId, options);
}

function receiptStatus(h: PackHarness, operationId: string): string | undefined {
  const path = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  let parsed: { receipts: Array<{ operationId: string; status: string }> };
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as typeof parsed;
  } catch {
    return undefined;
  }
  return parsed.receipts.find((item) => item.operationId === operationId)?.status;
}

test('有效时限取值：min(用户设置, 宿主剩余, 作者推荐值)', () => {
  assert.equal(effectivePackTimeoutMs({ userMs: 10_000 }), 10_000);
  // 用户设置生效
  assert.equal(effectivePackTimeoutMs({ userMs: 400 }), 400);
  // 作者推荐值更小：缩短
  assert.equal(effectivePackTimeoutMs({ userMs: 10_000, recommendedMs: 250 }), 250);
  // 作者推荐值更大：不能放宽用户设置
  assert.equal(effectivePackTimeoutMs({ userMs: 400, recommendedMs: 9_000 }), 400);
  // 宿主剩余更小：最紧的上限
  assert.equal(
    effectivePackTimeoutMs({ userMs: 10_000, recommendedMs: 5_000, hostRemainingMs: () => 180 }),
    180,
  );
  // 宿主剩余不限（undefined / 非有限数）不参与取小
  assert.equal(effectivePackTimeoutMs({ userMs: 1_000, hostRemainingMs: () => undefined }), 1_000);
  assert.equal(effectivePackTimeoutMs({ userMs: 1_000, hostRemainingMs: () => Infinity }), 1_000);
  // 宿主已无剩余（≤0）：0 表示不应启动
  assert.equal(effectivePackTimeoutMs({ userMs: 1_000, hostRemainingMs: () => 0 }), 0);
  assert.equal(effectivePackTimeoutMs({ userMs: 1_000, hostRemainingMs: () => -5 }), 0);
});

test('用户设置生效：超时按用户上限终止，结果未知、不交付输出', async (t) => {
  const h = await timeoutHarness(t, { packCodeTimeoutMs: 200, recommendedTimeoutMs: 9_000 });
  const ran = await grantAndRun(h, 'late');
  const text = textOf(ran.outcome);
  assert.equal(isFailed(ran.outcome), false, text);
  assert.match(text, /结果未知/, text);
  assert.match(text, /超时（200ms）/, text);
  assert.equal(text.includes('LATE_OUTPUT'), false, '超时后不交付（丢弃迟到）输出');
  assert.equal(receiptStatus(h, ran.operationId), 'unknown');
});

test('作者推荐值只可缩短：未调用户设置时按推荐值超时', async (t) => {
  const h = await timeoutHarness(t, { recommendedTimeoutMs: 220 });
  const ran = await grantAndRun(h, 'slow');
  const text = textOf(ran.outcome);
  assert.equal(isFailed(ran.outcome), false, text);
  assert.match(text, /超时（220ms）/, text);
  assert.equal(receiptStatus(h, ran.operationId), 'unknown');
});

test('宿主剩余时间是硬上限：min 取宿主剩余', async (t) => {
  const h = await timeoutHarness(t, {
    packCodeTimeoutMs: 5_000,
    recommendedTimeoutMs: 5_000,
    hostRemainingMs: () => 200,
  });
  const ran = await grantAndRun(h, 'slow');
  const text = textOf(ran.outcome);
  assert.equal(isFailed(ran.outcome), false, text);
  assert.match(text, /超时（200ms）/, text);
  assert.equal(receiptStatus(h, ran.operationId), 'unknown');
});

test('宿主已无剩余时间：启动前确定失败，不运行包代码', async (t) => {
  const h = await timeoutHarness(t, { hostRemainingMs: () => 0 });
  const ran = await grantAndRun(h, 'keys');
  assert.equal(isFailed(ran.outcome), true, textOf(ran.outcome));
  assert.match(textOf(ran.outcome), /宿主剩余时间不足/, textOf(ran.outcome));
  assert.match(textOf(ran.outcome), /未启动/, textOf(ran.outcome));
});

test('宿主中止：启动前已取消 → 确定失败不启动；运行中中止 → 终止并按结果未知收尾', async (t) => {
  const h = await timeoutHarness(t, { packCodeTimeoutMs: 5_000 });

  // 先拿到一次有效 C 级确认令牌。
  const ask = await execStep(h, 'slow');
  assert.equal(isFailed(ask.outcome), true);
  const pending = (await invokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    status: string;
  }>;
  const request = pending.find((item) => item.tool.toolId === 'slow' && item.status === 'pending');
  assert.ok(request !== undefined);
  await invokePanel(h, 'confirm', [request.id]);

  // 启动前已取消：确定失败、不启动、不消费令牌。
  const aborted = new AbortController();
  aborted.abort();
  const preCancelled = await execStep(h, 'slow', { signal: aborted.signal });
  assert.equal(isFailed(preCancelled.outcome), true, textOf(preCancelled.outcome));
  assert.match(textOf(preCancelled.outcome), /调用已中止|调用已取消/, textOf(preCancelled.outcome));
  assert.match(textOf(preCancelled.outcome), /尚未开始执行|未启动/, textOf(preCancelled.outcome));
  assert.match(textOf(preCancelled.outcome), /没有产生副作用/, textOf(preCancelled.outcome));
  // 前置中止不落「执行中」：账本里不该出现 unknown。
  assert.notEqual(receiptStatus(h, preCancelled.operationId), 'unknown');

  // 运行中中止：壳中止等待并按结果未知收尾（回执 unknown），执行器同时被终止。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120);
  t.after(() => clearTimeout(timer));
  const midCancelled = await execStep(h, 'slow', { signal: controller.signal });
  const text = textOf(midCancelled.outcome);
  assert.match(text, /结果未知|在中途被中止/, text);
  assert.equal(receiptStatus(h, midCancelled.operationId), 'unknown');
});

test('context 不携带 AbortSignal / process / 计时器句柄', async (t) => {
  const h = await timeoutHarness(t);
  const ran = await grantAndRun(h, 'keys');
  const text = textOf(ran.outcome);
  const json = text.slice(text.indexOf('{'));
  const payload = JSON.parse(json) as {
    keys: string[];
    types: Record<string, string>;
    hasSignal: boolean;
    hasProcess: boolean;
  };
  assert.deepEqual(payload.keys.sort(), ['args', 'data', 'panel', 'tool']);
  assert.equal(payload.hasSignal, false);
  assert.equal(payload.hasProcess, false);
  for (const [key, type] of Object.entries(payload.types)) {
    assert.ok(type === 'object' || type === 'string', `${key} 不应是 ${type}`);
  }
});
