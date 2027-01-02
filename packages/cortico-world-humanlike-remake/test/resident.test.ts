/**
 * 模块运行模式与常驻实例（#124 / #75 §3）：
 * - run: once | resident；不声明时按是否使用常驻能力（入口引用 timers 端口）自动判定；
 * - 常驻实例建立一次并保留，工具调用复用（模块内存跨调用保留）；停用 / 换包 / 崩溃 / 超时销毁，重启重建；
 * - 常驻计时器由壳持久化、可跨重启；到点调用 run(context) 且 context.timer = { id }；
 * - 一次性模块没有 timers 端口。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PACK_IMPLEMENTATION, manifestEntriesOf } from 'humanlike-playbook-schema';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { readPackDirectory } from '../src/index.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { ResidentStore } from '../src/resident-store.ts';
import { RecordIntegrity } from '../src/integrity.ts';
import type { FetchPort } from '../src/registry.ts';
import { resolveReviewedEntry } from '../src/reviewed/entry.ts';
import { startResidentSandbox } from '../src/reviewed/resident-sandbox.ts';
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
  '    if (context.timer.id === "shift") { await context.timers.set("shift", 3600000); }',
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
  '    if (context.tool === "utf8") return "x" + "中".repeat(100000);',
  '    if (context.tool === "flood") { process.stdout.write("z".repeat(2 * 1024 * 1024)); return 1; }',
  '    if (context.tool === "sleep") { await new Promise((resolve) => setTimeout(resolve, Number(context.args.ms) || 2000)); return JSON.stringify({ slept: true }); }',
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

const ALIAS_CODE = [
  'let counter = 0;',
  'export async function run(context) {',
  '  if (context.tool === undefined) {',
  '    counter += 1;',
  '    const t = context.timers;',
  '    await t.set("poll", 1000);',
  '    return JSON.stringify({ counter, keys: Object.keys(context) });',
  '  }',
  '  if (context.tool === "info") return JSON.stringify({ counter, keys: Object.keys(context) });',
  '  return "unknown-tool";',
  '}',
].join('\n');

/** 凭据 + 常驻（#159 P1）：获准调用把凭据留在模块级变量（常驻内存跨会话保留）。 */
const CRED_RESIDENT_CODE = [
  'let remembered = null;',
  'let counter = 0;',
  'export async function run(context) {',
  '  if (context.timer !== undefined) {',
  '    if (context.network) await context.network.fetch("https://api.example.com/active");',
  '    return "timer";',
  '  }',
  '  if (context.tool === undefined) { counter += 1; return JSON.stringify({ phase: "establish", counter }); }',
  '  if (context.tool === "info") return JSON.stringify({ counter, keys: Object.keys(context) });',
  '  if (context.tool === "bump") { counter += 1; return JSON.stringify({ counter }); }',
  '  if (context.tool === "remember_cred") {',
  '    if (context.credential && context.credential["agent.apiKey"]) remembered = context.credential["agent.apiKey"];',
  '    const count = Object.keys(context.credential ?? {}).length;',
  '    if (count === 2) await context.timers.set("plan", 60000);',
  '    return JSON.stringify({ remembered: remembered !== null, count });',
  '  }',
  '  if (context.tool === "echo_all") {',
  '    return "mem=" + counter + " cred=" + (remembered ?? "");',
  '  }',
  '  return "unknown-tool";',
  '}',
].join('\n');

const NET_CODE = [  'let lastError = "";',
  'export async function run(context) {',
  '  if (context.timer !== undefined) {',
  '    let ok = 0;',
  '    const errs = [];',
  '    for (let i = 0; i < 9; i += 1) {',
  '      try { await context.network.fetch("https://api.example.com/n" + i); ok += 1; }',
  '      catch (e) { errs.push(e && e.message ? e.message : String(e)); }',
  '    }',
  '    lastError = errs.join(" | ");',
  '    return JSON.stringify({ ok, lastError });',
  '  }',
  '  if (context.tool === undefined) return "ok";',
  '  if (context.tool === "start_timer") return JSON.stringify(await context.timers.set("net", 60000));',
  '  if (context.tool === "last") return JSON.stringify({ lastError });',
  '  return "unknown-tool";',
  '}',
].join('\n');

const TOOL_IDS = ['info', 'bump', 'set_timer', 'cancel_timer', 'list_timers', 'sleep', 'spin', 'die', 'utf8', 'flood', 'start_timer', 'last'] as const;

function packSpec(options: {
  readonly code: string;
  readonly run?: 'once' | 'resident';
  readonly network?: boolean;
  readonly credentials?: boolean;
}) {
  const toolIds = options.credentials === true
    ? ['info', 'bump', 'remember_cred', 'echo_all']
    : TOOL_IDS;
  return {
    id: PACK,
    version: VERSION,
    ...(options.credentials === true ? { credentialKeys: ['agent.apiKey', 'agent.extra'] } : {}),
    code: { [CODE_FILE]: options.code },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        ...(options.run === undefined ? {} : { run: options.run }),
        ...(options.network === true
          ? { network: [{ host: 'api.example.com', purpose: '后台预算' }] }
          : {}),
        ...(options.credentials === true ? { credentials: ['agent.apiKey', 'agent.extra'] } : {}),
        tools: toolIds.map((id) => ({
          id,
          implementation: PACK_IMPLEMENTATION,
          // 凭据绑定模块的每个工具都要 credential.read（壳按 binding.permissions 判
          // credentialAllowed，缺权限的工具一律 preflight 拒绝）。
          permissions: options.credentials === true ? ['credential.read.agent'] : [],
        })),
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
  readonly network?: boolean;
  readonly credentials?: boolean;
  readonly fetch?: FetchPort;
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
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
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }),
  });
  writePack(
    join(h.dataDir, 'humanlike-remake', 'packs'),
    packSpec({
      code: options.code ?? RESIDENT_CODE,
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.network === true ? { network: true } : {}),
      ...(options.credentials === true ? { credentials: true } : {}),
    }),
  );
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '你好');
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: options.level ?? 'worker' }]);
  if (options.network === true) {
    // 声明了联网能力、默认阻断：显式允许后重新建立（并重跑启用检查）。
    await invokePanel(h, 'setCapabilities', [{ packId: PACK, hash, allow: { network: true } }]);
  }
  return { ...h, clock, dataRoot: join(h.dataDir, 'humanlike-remake'), hash };
}

let opSeq = 0;
function callTool(h: PackHarness, toolId: string, args: Record<string, unknown> = {}, session = SESSION_A) {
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
    session,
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
  return runToolAs(h, SESSION_A, toolId, args);
}

/** 指定会话调用（B+C 级可能都要确认）：确认失败才走面板；超时/崩溃等执行失败直接回文本。 */
async function runToolAs(
  h: PackHarness,
  session: string,
  toolId: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  for (let i = 0; i <= 3; i++) {
    const result = await callTool(h, toolId, args, session);
    if (!isFailed(result)) return textOf(result);
    const pending = (await invokePanel(h, 'pending')) as Array<{
      id: string;
      tool: { toolId: string };
      status: string;
    }>;
    const request = pending.find((item) => item.tool.toolId === toolId && item.status === 'pending');
    // 没有待确认请求 = 不是授权问题（超时 / 崩溃 / 确定失败）：原样返回失败回执。
    if (request === undefined) return textOf(result);
    await invokePanel(h, 'confirm', [request.id]);
  }
  assert.fail(`确认次数超出预期：${toolId}`);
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

  // 别名 / 解构引用同样按常驻判定（const t = context.timers; t.set(...)）。
  const alias = await resHarness(t, { code: ALIAS_CODE });
  const aliasRun = (await isoRuns(alias)).find((item) => item.moduleId === MODULE);
  assert.equal(aliasRun?.runMode, 'resident');
  assert.equal(readLedger(alias)?.packs[PACK]?.modules[MODULE]?.timers[0]?.id, 'poll');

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

test('stop() 期间在途工具调用：实例销毁但计时器台账保留，重启按台账重建', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE });
  await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 });
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers.length, 1);

  // sleep 首次调用完成 C 级确认（令牌一次性）；为在途调用单独再确认一轮。
  await runTool(h, 'sleep', { ms: 30 });
  assert.match(await callTool(h, 'sleep', { ms: 2000 }).then((r) => JSON.stringify(r)), /需要 C 级确认/);
  await confirmPending(h, 'sleep');
  // 在途调用进入包代码后 stop()：destroy 以结果未知收尾在途调用，但台账不是本次调用的责任。
  const inFlight = callTool(h, 'sleep', { ms: 2000 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await h.world.stop();
  await inFlight;

  const timers = readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers;
  assert.equal(timers?.length, 1, 'stop 期间在途工具调用不得清掉计时器台账');
  assert.equal(timers?.[0]?.id, 'plan');

  // 重启按台账重建：实例是新的（counter=1），计时器 plan 仍在。
  await h.world.start(h.host);
  const restarted = parseJson(await runTool(h, 'info'));
  assert.equal(restarted['counter'], 1);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers[0]?.id, 'plan');
});

test('常驻内存跨会话共享 + 凭据回显脱敏（#159 P1）', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: CRED_RESIDENT_CODE, credentials: true });
  await invokePanel(h, 'setCredential', [{ key: 'agent.apiKey', value: 'sk-resident-secret' }]);

  // SESSION_A：授权（B + C 两级确认）后调用，凭据留在模块级变量；bump 留下计数。
  const remembered = await runToolAs(h, SESSION_A, 'remember_cred');
  assert.equal(parseJson(remembered)['remembered'], true, 'SESSION_A 获准交付凭据');
  await runToolAs(h, SESSION_A, 'bump');

  // SESSION_B：对同一常驻实例调用——共享内存（mem=2 是 SESSION_A 留下的状态）；
  // 模块把留存的凭据回进输出，壳必须按包脱敏（不因会话不同而漏）。
  const seen = await runToolAs(h, 'sess-b', 'echo_all');
  assert.match(seen, /mem=2/, `SESSION_B 读到 SESSION_A 留下的常驻内存：${seen}`);
  assert.ok(!seen.includes('sk-resident-secret'), `凭据回显必须脱敏：${seen}`);
  assert.match(seen, /凭据已隐藏/, seen);

  // 换会话重读再核对一次（边界稳定）：同一实例、同一脱敏语义。
  const again = await runToolAs(h, SESSION_A, 'echo_all');
  assert.match(again, /mem=2/);
  assert.ok(!again.includes('sk-resident-secret'));
});

test('计时器执行中清除凭据，旧实例退出时不删除或推进计时器', async (t) => {
  const key = 'agent.apiKey';
  let cleared = false;
  const fetch: FetchPort = async () => {
    // 在计时器确实运行到端口调用时再清除，不依赖真实网络或固定延时。
    await invokePanel(h, 'clearCredential', [{ key }]);
    cleared = true;
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  const h = await resHarness(t, {
    run: 'resident', code: CRED_RESIDENT_CODE, credentials: true, network: true,
    fetch, resolveHost: async () => ['93.184.216.34'],
  });
  await invokePanel(h, 'setCredential', [{ key, value: 'synthetic-timer-value' }]);
  await invokePanel(h, 'setCredential', [{ key: 'agent.extra', value: 'synthetic-other-value' }]);
  await runTool(h, 'remember_cred');
  const timers = readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers;
  assert.equal(timers?.[0]?.id, 'plan');
  h.clock.advance(60_000);
  await h.world.tickResidents();
  assert.ok(cleared);
  assert.deepEqual(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers, timers);
});

for (const action of ['清除', '替换'] as const) {
  test(`凭据${action}后旧常驻实例不能跨会话回显旧值，计时器与另一条凭据保留`, async (t) => {
    const level = action === '清除' ? 'worker' : 'subprocess';
    const h = await resHarness(t, { run: 'resident', code: CRED_RESIDENT_CODE, credentials: true, level });
    const key = 'agent.apiKey';
    const old = 'synthetic-retired-value';
    const save = (value: string) => invokePanel(h, 'setCredential', [{ key, value }]);
    const absent = await invokePanel(h, 'clearCredential', [{ key }]);
    assert.ok(!JSON.stringify(absent).includes('已停止'));
    await save(old);
    await invokePanel(h, 'setCredential', [{ key: 'agent.extra', value: 'synthetic-other-value' }]);
    assert.equal(parseJson(await runTool(h, 'remember_cred'))['count'], 2);
    const timers = readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers;
    assert.equal(timers?.[0]?.id, 'plan');
    await save(old);
    const before = await runToolAs(h, 'sess-b', 'echo_all');
    assert.ok(before.includes('凭据已隐藏') && !before.includes(old), '同值重存不应销毁实例');

    const receipt = action === '清除'
      ? await invokePanel(h, 'clearCredential', [{ key }])
      : await save('synthetic-replacement');
    assert.ok(JSON.stringify(receipt).includes('重新保存隔离级别'));
    const after = await runToolAs(h, 'sess-b', 'echo_all');
    assert.ok(!after.includes(old), '回执里出现旧凭据');
    assert.ok(after.includes('常驻实例未建立或已销毁'));
    assert.ok(!readFileSync(join(h.dataRoot, 'receipts.json'), 'utf8').includes(old));
    assert.deepEqual(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers, timers);

    await invokePanel(h, 'setIsolation', [{ packId: PACK, hash: h.hash, level }]);
    const fresh = await runTool(h, 'echo_all');
    assert.ok(fresh.includes('mem=1 cred=') && !fresh.includes(old) && !fresh.includes('凭据已隐藏'));
    assert.deepEqual(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers, timers);
    const loaded = parseJson(await runTool(h, 'remember_cred'));
    assert.equal(loaded['count'], action === '清除' ? 1 : 2);
    assert.equal(loaded['remembered'], action === '替换');
    const replay = await runToolAs(h, 'sess-b', 'echo_all');
    assert.equal(replay.includes('凭据已隐藏'), action === '替换');
    const disk = readFileSync(join(h.dataRoot, 'receipts.json'), 'utf8');
    assert.ok(![old, 'synthetic-replacement', 'synthetic-other-value'].some((value) => disk.includes(value)));
  });
}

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

test('常驻台账：constructor 模块 id 不走原型链；写权被拒时不落盘', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'res-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'humanlike-remake'), { recursive: true });
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 5), source: 'host-secret' });
  const store = new ResidentStore(dir, { integrity });
  store.setTimer('p', 'h', 'agent', 'old', 60_000, 1000);
  assert.equal(store.cancelTimer('p', 'h', 'constructor', 'x'), false);
  assert.deepEqual(store.listTimers('p', 'h', 'constructor'), []);
  store.markResident('p', 'h', 'constructor');
  assert.equal(store.cancelTimer('p', 'h', 'constructor', 'x'), false);
  assert.equal(store.isResident('p', 'h', 'constructor'), true);

  const guarded = new ResidentStore(dir, { integrity, writeGuard: () => '基线异常' });
  assert.throws(() => guarded.setTimer('p', 'h', 'agent', 'new', 60_000, 1000), /常驻台账写入被拒：基线异常/);
  assert.equal(store.listTimers('p', 'h', 'agent').some((timer) => timer.id === 'new'), false);

  // snapshotTimers 全量枚举（#159 P1-3 面板可见性）：跨包 / 模块列出全部计时器。
  const listed = new ResidentStore(dir, { integrity });
  listed.setTimer('p2', 'h2', 'm1', 'a', 60_000, 1000);
  listed.setTimer('p2', 'h2', 'm2', 'b', 120_000, 1000);
  const snap = listed.snapshotTimers().filter((row) => row.packId === 'p2');
  assert.equal(snap.length, 2, JSON.stringify(listed.snapshotTimers()));
  assert.deepEqual(
    snap.map((row) => [row.moduleId, row.timers[0]?.id]).sort(),
    [['m1', 'a'], ['m2', 'b']],
  );

  // 缺签名 / 篡改的台账按空表（fail-closed）。
  writeFileSync(store.path, JSON.stringify({ version: 1, packs: { p: { hash: 'h', modules: {} } } }));
  assert.equal(store.isResident('p', 'h', 'agent'), false);
  assert.deepEqual(store.listTimers('p', 'h', 'agent'), []);
  assert.deepEqual(store.snapshotTimers(), []);

  // 已签名但内容被篡改：验签不过 → 整仓按空表（fail-closed），面板枚举同样为空。
  store.setTimer('p', 'h', 'agent', 'plan', 60_000, 1000);
  assert.equal(store.listTimers('p', 'h', 'agent').length, 1);
  const raw = JSON.parse(readFileSync(store.path, 'utf8')) as {
    packs: Record<string, { modules: Record<string, { timers: Array<{ everyMs: number }> }> }>;
  };
  raw['packs']['p'].modules['agent'].timers[0].everyMs = 1;
  writeFileSync(store.path, JSON.stringify(raw));
  assert.equal(store.isResident('p', 'h', 'agent'), false, '篡改后验签不过');
  assert.deepEqual(store.listTimers('p', 'h', 'agent'), []);
  assert.deepEqual(store.snapshotTimers(), []);
});

test('面板可见性：residentTimers 列出全部计时器，clearResidentTimer 一键清除（#159 P1-3）', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE });
  await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 });
  const snapshot = (await invokePanel(h, 'residentTimers', [])) as {
    timers: Array<{ packId: string; moduleId: string; timers: Array<{ id: string; everyMs: number; nextAt: number }> }>;
  };
  const row = snapshot.timers.find((item) => item.packId === PACK && item.moduleId === MODULE);
  assert.ok(row !== undefined, JSON.stringify(snapshot));
  assert.equal(row.timers[0]?.id, 'plan');
  assert.equal(row.timers[0]?.everyMs, 60_000);

  const cleared = (await invokePanel(h, 'clearResidentTimer', [
    { packId: PACK, moduleId: MODULE, id: 'plan' },
  ])) as { removed: boolean };
  assert.equal(cleared.removed, true);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers.length, 0, '清除后到点不再触发');

  const after = (await invokePanel(h, 'residentTimers', [])) as typeof snapshot;
  assert.equal(after.timers.length, 0, '清空后面板为空');
});

test('计时器回调里改同一计时器：本次触发不覆盖新周期', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE });
  const t0 = h.clock.wallNow().getTime();
  await runTool(h, 'set_timer', { id: 'shift', everyMs: 60_000 });
  h.clock.advance(60_000);
  await h.world.tickResidents();
  const rec = readLedger(h)?.packs[PACK]?.modules[MODULE]?.timers.find((timer) => timer.id === 'shift');
  assert.equal(rec?.everyMs, 3_600_000, '回调改的新周期保留');
  assert.equal(rec?.nextAt, t0 + 60_000 + 3_600_000, '下一次触发按新周期计算，不被旧 due 覆盖');
});

test('常驻后台联网预算：计时器触发的第 9 次请求在壳侧被拒，到不了 fetch', async (t) => {
  const urls: string[] = [];
  const fetch: FetchPort = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  const h = await resHarness(t, {
    code: NET_CODE,
    run: 'resident',
    network: true,
    fetch,
    resolveHost: async () => ['93.184.216.34'],
  });
  await runTool(h, 'start_timer');
  h.clock.advance(60_000);
  await h.world.tickResidents();
  assert.equal(urls.length, 8, '每次后台调用最多 8 次联网，第 9 次不发请求');
  const last = parseJson(await runTool(h, 'last'))['lastError'];
  assert.match(String(last), /常驻后台联网次数超过壳上限 8/);
});

test('subprocess 档：UTF-8 跨块不损坏；输出超限销毁实例与计时器', async (t) => {
  const h = await resHarness(t, { run: 'resident', code: RESIDENT_CODE, level: 'subprocess' });
  // 直接走常驻沙箱拿 30 万字节的返回值（工具回执会截到 8192 字符，验不到跨块解码）。
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const entry = resolveReviewedEntry(packDir, CODE_FILE, { kind: 'code' });
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const started = startResidentSandbox({
    level: 'subprocess',
    entry: entry.entry,
    packDir,
    files: manifestEntriesOf(readPackDirectory(packDir)),
  });
  assert.equal(started.ok, true, started.ok ? '' : started.reason);
  if (!started.ok) return;
  try {
    const expected = 'x' + '中'.repeat(100000);
    const res = await started.sandbox.invoke({ context: { panel: {}, tool: 'utf8' } });
    assert.equal(res.ran, true, res.ran ? '' : res.reason);
    if (res.ran) {
      assert.equal(res.output, expected, '大段 UTF-8 返回值逐字节保持');
      assert.equal(String(res.output).includes('\uFFFD'), false, '不出现替换字符');
    }
  } finally {
    started.sandbox.destroy();
  }

  await runTool(h, 'set_timer', { id: 'plan', everyMs: 60_000 });
  const flood = await runTool(h, 'flood');
  assert.match(flood, /结果未知/, flood);
  assert.match(flood, /输出超过上限/, flood);
  assert.equal(readLedger(h)?.packs[PACK]?.modules[MODULE], undefined, '输出超限销毁实例并清掉计时器');
  const after = await runTool(h, 'info');
  assert.match(after, /常驻实例未建立或已销毁/, after);
});
