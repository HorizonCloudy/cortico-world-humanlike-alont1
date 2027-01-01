/**
 * 模块运行模式与常驻实例（#124 / #75 §3）：
 * - run: once | resident；不声明时按是否使用常驻能力（入口引用 timers 端口）自动判定；
 * - 常驻实例建立一次并保留，工具调用复用（模块内存跨调用保留）；停用 / 换包 / 崩溃 / 超时销毁，重启重建；
 * - 常驻计时器由壳持久化、可跨重启；到点调用 run(context) 且 context.timer = { id }；
 * - 一次性模块没有 timers 端口。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PACK_IMPLEMENTATION } from 'humanlike-playbook-schema';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { readPackDirectory } from '../src/index.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { SESSION_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { ManualClock } from './helpers/clock.ts';
import { callExec, isFailed, textOf } from './helpers/world.ts';
import { writePack } from './helpers/pack.ts';

const PACK = 'resident-pack';
const VERSION = '0.1.0';
const MODULE = 'agent';
const CODE_FILE = 'modules/agent/run.mjs';

const RESIDENT_CODE = [
  'let counter = 0;',
  'let ticks = 0;',
  'export async function run(context) {',
  '  if (context.timer !== undefined) {',
  '    ticks += 1;',
  '    counter += 10;',
  '    return JSON.stringify({ phase: "timer", id: context.timer.id, counter, ticks, keys: Object.keys(context) });',
  '  }',
  '  if (context.tool === undefined) {',
  '    counter += 1;',
  '    return JSON.stringify({ phase: "establish", counter, keys: Object.keys(context), hasTimers: "timers" in context });',
  '  }',
  '  try {',
  '    if (context.tool === "info") return JSON.stringify({ counter, ticks, keys: Object.keys(context), hasTimers: "timers" in context });',
  '    if (context.tool === "bump") { counter += 1; return JSON.stringify({ counter }); }',
  '    if (context.tool === "set_timer") return JSON.stringify(await context.timers.set(context.args.id, context.args.everyMs));',
  '    if (context.tool === "cancel_timer") return JSON.stringify({ cancelled: await context.timers.cancel(context.args.id) });',
  '    if (context.tool === "list_timers") return JSON.stringify(await context.timers.list());',
  '    if (context.tool === "spin") { while (true) {} }',
  '    if (context.tool === "die") { process.exit(7); }',
  '    return "unknown-tool";',
  '  } catch (error) {',
  '    return "ERR:" + (error && error.message ? error.message : String(error));',
  '  }',
  '}',
].join('\n');

/** 未声明 run 的自动判定：启用检查里调用 timers.set 注册一个常驻计时器。 */
const AUTO_CODE = [
  'let counter = 0;',
  'let ticks = 0;',
  'export async function run(context) {',
  '  if (context.timer !== undefined) {',
  '    ticks += 1;',
  '    counter += 10;',
  '    return JSON.stringify({ phase: "timer", id: context.timer.id, counter, ticks });',
  '  }',
  '  if (context.tool === undefined) {',
  '    counter += 1;',
  '    const registered = await context.timers.set("heartbeat", 60000);',
  '    return JSON.stringify({ phase: "establish", counter, registered, keys: Object.keys(context) });',
  '  }',
  '  if (context.tool === "info") return JSON.stringify({ counter, ticks, keys: Object.keys(context), hasTimers: "timers" in context });',
  '  if (context.tool === "bump") { counter += 1; return JSON.stringify({ counter }); }',
  '  return "unknown-tool";',
  '}',
].join('\n');

/** 完全不提 timers 的普通模块（不得出现 "timers" 字样，才能命中原样一次性判定）。 */
const PLAIN_CODE = [
  'let counter = 0;',
  'export async function run(context) {',
  '  if (context.tool === undefined) { counter += 1; return JSON.stringify({ phase: "establish", counter, keys: Object.keys(context) }); }',
  '  if (context.tool === "info") return JSON.stringify({ counter, keys: Object.keys(context) });',
  '  if (context.tool === "bump") { counter += 1; return JSON.stringify({ counter }); }',
  '  return "unknown-tool";',
  '}',
].join('\n');

const TOOL_IDS = ['info', 'bump', 'set_timer', 'cancel_timer', 'list_timers', 'spin', 'die'] as const;

function packSpec(options: { readonly code: string; readonly run?: 'once' | 'resident' }) {
  return {
    id: PACK,
    version: VERSION,
    code: { [CODE_FILE]: options.code },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        ...(options.run === undefined ? {} : { run: options.run }),
        tools: TOOL_IDS.map((id) => ({ id, implementation: PACK_IMPLEMENTATION, permissions: [] })),
      },
    ],
  };
}

interface ResHarness extends PackHarness {
  readonly clock: ManualClock;
  readonly dataRoot: string;
  readonly hash: string;
}

interface ResOptions {
  readonly code?: string;
  readonly run?: 'once' | 'resident';
  readonly level?: 'worker' | 'subprocess';
  readonly packCodeTimeoutMs?: number;
  readonly clock?: ManualClock;
}

async function resHarness(t: TestContext, options: ResOptions = {}): Promise<ResHarness> {
  const clock = options.clock ?? new ManualClock(new Date('2027-01-01T00:00:00Z'));
  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: PACK,
    packsRoot: '',
    ...(options.packCodeTimeoutMs === undefined ? {} : { packCodeTimeoutMs: options.packCodeTimeoutMs }),
  };
  const h = await packHarness(t, {
    dataDirPrefix: 'res-',
    botDirPrefix: 'res-bot-',
    cfg,
    writeSettings: () => {},
    start: false,
    clock,
  });
  writePack(
    join(h.dataDir, 'humanlike-remake', 'packs'),
    packSpec({ code: options.code ?? RESIDENT_CODE, ...(options.run === undefined ? {} : { run: options.run }) }),
  );
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '你好');
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: options.level ?? 'worker' }]);
  return { ...h, clock, dataRoot: join(h.dataDir, 'humanlike-remake'), hash };
}

let opSeq = 0;
function callTool(h: PackHarness, toolId: string, args: Record<string, unknown> = {}) {
  opSeq += 1;
  return callExec(
    h.world,
    {
      operationId: `res-${opSeq}`,
      packVersion: VERSION,
      moduleId: MODULE,
      toolId,
      args: { ...args, nonce: opSeq },
    },
    SESSION_A,
  );
}

async function confirmPending(h: PackHarness, toolId: string): Promise<void> {
  const pending = (await invokePanel(h, 'pending')) as Array<{
    id: string;
    tool: { toolId: string };
    status: string;
  }>;
  const request = pending.find((item) => item.tool.toolId === toolId && item.status === 'pending');
  assert.ok(request !== undefined, `应有 ${toolId} 的待确认请求：${JSON.stringify(pending)}`);
  await invokePanel(h, 'confirm', [request.id]);
}

async function runTool(h: PackHarness, toolId: string, args: Record<string, unknown> = {}): Promise<string> {
  const first = await callTool(h, toolId, args);
  if (!isFailed(first)) return textOf(first);
  await confirmPending(h, toolId);
  return textOf(await callTool(h, toolId, args));
}

function parseJson(text: string): Record<string, unknown> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  assert.ok(start >= 0 && end >= start, `回执里应有 JSON：${text}`);
  return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
}

function parseJsonArray(text: string): unknown[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  assert.ok(start >= 0 && end >= start, `回执里应有 JSON 数组：${text}`);
  return JSON.parse(text.slice(start, end + 1)) as unknown[];
}

interface LedgerFile {
  version: number;
  packs: Record<string, { hash: string; modules: Record<string, { mode: string; timers: Array<{ id: string; everyMs: number; nextAt: number }> }> }>;
}

function readLedger(h: ResHarness): LedgerFile | undefined {
  const file = join(h.dataRoot, 'resident-timers.json');
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as LedgerFile;
}

async function isoRuns(h: PackHarness): Promise<Array<{ moduleId: string; ran: boolean; runMode?: string; output?: unknown }>> {
  const iso = (await invokePanel(h, 'isolation')) as {
    codeRuns: Array<{ moduleId: string; ran: boolean; runMode?: string; output?: unknown }>;
  };
  return iso.codeRuns;
}

test('run: once：每次调用新建执行环境，没有 timers 端口', async (t) => {
  const h = await resHarness(t, { run: 'once', code: RESIDENT_CODE });
  const runs = await isoRuns(h);
  const establish = runs.find((item) => item.moduleId === MODULE);
  assert.equal(establish?.runMode, 'once');
  assert.equal(establish?.ran, true);
  const establishOut = parseJson(String(establish?.output));
  assert.equal(establishOut['hasTimers'], false, 'once 模块启用检查没有 timers 端口');
  assert.deepEqual(establishOut['keys'], ['panel']);

  // 模块级内存不跨调用保留：每次都是全新实例，counter 都从 0 开始。
  const first = parseJson(await runTool(h, 'info'));
  assert.equal(first['counter'], 0);
  assert.equal(first['hasTimers'], false);
  assert.deepEqual(first['keys'], ['panel', 'tool', 'args', 'data']);
  const bump = parseJson(await runTool(h, 'bump'));
  assert.equal(bump['counter'], 1);
  const again = parseJson(await runTool(h, 'bump'));
  assert.equal(again['counter'], 1, 'once 每次调用新建实例，内存不累计');
  // once 模块调用 timers 端口被拒（端口不存在）。
  const timerAttempt = await runTool(h, 'set_timer', { id: 't1', everyMs: 60_000 });
  assert.match(timerAttempt, /ERR:/);
  assert.equal(readLedger(h), undefined, 'once 模块不写常驻台账');
});

test('run: resident：建立一次并保留，工具调用复用同一实例（模块内存跨调用保留）', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE });
  const runs = await isoRuns(h);
  const establish = runs.find((item) => item.moduleId === MODULE);
  assert.equal(establish?.runMode, 'resident');
  assert.equal(establish?.ran, true);
  const out = parseJson(String(establish?.output));
  assert.equal(out['hasTimers'], true);
  assert.deepEqual(out['keys'], ['panel', 'timers']);
  assert.equal(out['counter'], 1);

  const info1 = parseJson(await runTool(h, 'info'));
  assert.equal(info1['counter'], 1, '工具调用复用启用检查建立的同一实例');
  assert.equal(info1['hasTimers'], true);
  assert.ok((info1['keys'] as string[]).includes('timers'));
  const bump = parseJson(await runTool(h, 'bump'));
  assert.equal(bump['counter'], 2);
  const info2 = parseJson(await runTool(h, 'info'));
  assert.equal(info2['counter'], 2, '模块级 counter 跨调用保留');

  const ledger = readLedger(h);
  assert.equal(ledger?.version, 1);
  assert.equal(ledger?.packs[PACK]?.hash, h.hash);
  assert.equal(ledger?.packs[PACK]?.modules[MODULE]?.mode, 'resident');
  assert.deepEqual(ledger?.packs[PACK]?.modules[MODULE]?.timers, []);
});

test('未声明 run：启用检查用了常驻能力 → 自动常驻；不用 → 按一次性（旧上下文契约不变）', async (t) => {
  // 用了 timers.set：自动判常驻，并在启用检查里登记计时器。
  const auto = await resHarness(t, { code: AUTO_CODE });
  const autoRuns = await isoRuns(auto);
  const run = autoRuns.find((item) => item.moduleId === MODULE);
  assert.equal(run?.runMode, 'resident');
  const out = parseJson(String(run?.output));
  assert.deepEqual(out['keys'], ['panel', 'timers']);
  const registered = out['registered'] as { id: string; everyMs: number; nextAt: number };
  assert.equal(registered.id, 'heartbeat');
  assert.equal(registered.everyMs, 60_000);
  const ledger = readLedger(auto);
  assert.equal(ledger?.packs[PACK]?.modules[MODULE]?.mode, 'resident');
  assert.equal(ledger?.packs[PACK]?.modules[MODULE]?.timers[0]?.id, 'heartbeat');
  // 自动常驻后工具调用复用实例：建立时 counter=1，bump 后 2，info 仍 2。
  const info = parseJson(await runTool(auto, 'info'));
  assert.equal(info['counter'], 1);
  assert.equal(parseJson(await runTool(auto, 'bump'))['counter'], 2);
  assert.equal(parseJson(await runTool(auto, 'info'))['counter'], 2);
  assert.ok((info['keys'] as string[]).includes('timers'));

  // 不用常驻能力：启用检查仍只有 panel，工具调用上下文没有 timers，每次新建。
  const plain = await resHarness(t, { code: PLAIN_CODE });
  const plainRuns = await isoRuns(plain);
  const plainRun = plainRuns.find((item) => item.moduleId === MODULE);
  assert.equal(plainRun?.runMode, 'once');
  assert.deepEqual(parseJson(String(plainRun?.output))['keys'], ['panel']);
  const plainInfo = parseJson(await runTool(plain, 'info'));
  assert.deepEqual(plainInfo['keys'], ['panel', 'tool', 'args', 'data']);
  assert.equal(readLedger(plain), undefined);
});

test('常驻计时器：set 持久化、list / cancel、参数与数量上限', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE });
  const t0 = h.clock.wallNow().getTime();

  const set = parseJson(await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 }));
  assert.equal(set['id'], 'plan');
  assert.equal(set['everyMs'], 60_000);
  assert.equal(set['nextAt'], t0 + 60_000);

  const listed = parseJsonArray(await runTool(h, 'list_timers'));
  assert.deepEqual(listed, [{ id: 'plan', everyMs: 60_000, nextAt: t0 + 60_000 }]);
  const ledger = readLedger(h);
  assert.deepEqual(ledger?.packs[PACK]?.modules[MODULE]?.timers, [
    { id: 'plan', everyMs: 60_000, nextAt: t0 + 60_000 },
  ]);

  // 参数复核：非法 id、过短周期。
  assert.match(await runTool(h, 'set_timer', { id: 'bad id', everyMs: 60_000 }), /ERR:.*timers 的 id/);
  assert.match(await runTool(h, 'set_timer', { id: 'fast', everyMs: 500 }), /ERR:.*everyMs/);

  // 数量上限：每模块最多 8 个；第 9 个被拒。
  for (let i = 2; i <= 8; i += 1) {
    await runTool(h, 'set_timer', { id: `t${i}`, everyMs: 60_000 });
  }
  const ninth = await runTool(h, 'set_timer', { id: 't9', everyMs: 60_000 });
  assert.match(ninth, /常驻计时器数量超过上限（每模块最多 8 个）/);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers.length, 8);

  // cancel：存在返回 true，再次取消返回 false。
  assert.equal(parseJson(await runTool(h, 'cancel_timer', { id: 'plan' }))['cancelled'], true);
  assert.equal(parseJson(await runTool(h, 'cancel_timer', { id: 'plan' }))['cancelled'], false);
  const after = parseJsonArray(await runTool(h, 'list_timers')) as Array<{ id: string }>;
  assert.equal(after.some((item) => item.id === 'plan'), false);
});

test('常驻计时器跨重启：到点触发 run({panel, timer})，错过的周期只补一次，重启重建实例但计时器仍在', async (t) => {
  const clock = new ManualClock(new Date('2027-01-01T00:00:00Z'));
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE, clock });
  // 建立时 counter=1；登记 60 秒计划。
  await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 });
  assert.equal(parseJson(await runTool(h, 'info'))['counter'], 1);

  // 到点：refresh/tick 触发 run(context.timer={id})，同一常驻实例的 counter +10。
  clock.advance(60_000);
  await h.world.tickResidents();
  const afterTick = parseJson(await runTool(h, 'info'));
  assert.equal(afterTick['ticks'], 1, '计时器触发一次');
  assert.equal(afterTick['counter'], 11, '定时触发与工具调用共用同一常驻实例的内存');
  const ledger = readLedger(h);
  assert.equal(
    ledger?.packs[PACK]?.modules[MODULE]?.timers[0]?.nextAt,
    clock.wallNow().getTime() + 60_000,
    '触发后推进到下一个周期',
  );

  // 错过多个周期（时钟跳过 3 个间隔）：只补触发一次，之后对齐到未来。
  clock.advance(180_000);
  await h.world.tickResidents();
  const afterMissed = parseJson(await runTool(h, 'info'));
  assert.equal(afterMissed['ticks'], 2, '错过的周期只补一次');
  assert.equal(afterMissed['counter'], 21);
  const advanced = readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers[0];
  assert.ok(advanced !== undefined && advanced.nextAt > clock.wallNow().getTime(), 'nextAt 对齐到未来');

  // 重启（stop → start）：常驻实例销毁重建（模块内存清零），计时器台账保留。
  await h.world.stop();
  await h.world.start(h.host);
  const afterRestart = parseJson(await runTool(h, 'info'));
  assert.equal(afterRestart['counter'], 1, '重启后重新建立常驻实例（启用检查建立，counter=1）');
  assert.equal(afterRestart['ticks'], 0);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers[0]?.id, 'plan', '计时器跨重启保留');

  // 重启后到点仍能触发。
  const nextAt = readLedger(h)!.packs[PACK]!.modules[MODULE]!.timers[0]!.nextAt;
  clock.setWall(new Date(nextAt));
  await h.world.tickResidents();
  const afterRestartTick = parseJson(await runTool(h, 'info'));
  assert.equal(afterRestartTick['ticks'], 1);
  assert.equal(afterRestartTick['counter'], 11);
});

test('常驻实例超时 → 销毁实例与计时器；之后工具调用按确定失败，重启重新建立', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE, packCodeTimeoutMs: 150 });
  await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 });
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers.length, 1);

  const timedOut = await runTool(h, 'spin');
  assert.match(timedOut, /结果未知/, timedOut);
  assert.match(timedOut, /超时（150ms）/, timedOut);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE], undefined, '超时销毁实例时一并清掉该模块的计时器');

  const after = await runTool(h, 'info');
  assert.match(after, /常驻实例未建立或已销毁/, after);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE], undefined);

  // 重启重新建立：info 可用（新实例 counter=1）。
  await h.world.stop();
  await h.world.start(h.host);
  const restarted = parseJson(await runTool(h, 'info'));
  assert.equal(restarted['counter'], 1);
});

test('停用即销毁常驻实例与计时器', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE });
  await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 });
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers.length, 1);

  // 授权面板关掉模块开关：刷新 / 下一次常驻求值时发现模块已停用，销毁实例并清掉计时器。
  await invokePanel(h, 'setModule', [{ key: `${MODULE}.enabled`, enabled: false }]);
  await h.world.tickResidents();
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE], undefined, '停用模块的常驻记录与计时器被清掉');
});

test('subprocess 档：常驻实例复用、计时器可用，进程退出即销毁实例', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE, level: 'subprocess' });
  const establish = (await isoRuns(h)).find((item) => item.moduleId === MODULE);
  assert.equal(establish?.runMode, 'resident');
  assert.equal(establish?.ran, true, establish && !establish.ran ? JSON.stringify(establish) : '');

  const bump1 = parseJson(await runTool(h, 'bump'));
  assert.equal(bump1['counter'], 2);
  const bump2 = parseJson(await runTool(h, 'bump'));
  assert.equal(bump2['counter'], 3, 'subprocess 常驻实例跨调用复用');
  const set = parseJson(await runTool(h, 'set_timer', { id: 'beat', everyMs: 30_000 }));
  assert.equal(set['id'], 'beat');

  // 进程自行退出（崩溃）→ 实例销毁、计时器清除；之后工具调用确定失败。
  const died = await runTool(h, 'die');
  assert.match(died, /结果未知/, died);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE], undefined, '崩溃销毁实例并清掉计时器');
  const after = await runTool(h, 'info');
  assert.match(after, /常驻实例未建立或已销毁/, after);

  // 重启后重新建立。
  await h.world.stop();
  await h.world.start(h.host);
  const restarted = parseJson(await runTool(h, 'info'));
  assert.equal(restarted['counter'], 1);
});
