import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  PACK_IMPLEMENTATION,
  REVIEWED_RUN_STATE_TOOL_KEYS,
  REVIEWED_TOOL_RUNTIME_KEYS,
  SDK_DATA_LIMITS,
} from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/index.ts';
import { HumanlikeRemakeWorld } from '../src/world.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { ManualClock } from './helpers/clock.ts';
import { SESSION_A, SENDER_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writePack } from './helpers/pack.ts';
import { writeWritableGate } from './helpers/pack-harness.ts';
import { ask, callExec, callList, isFailed, PACKAGE_DIR, textOf } from './helpers/world.ts';

const PACK = 'sdk-state-pack';
const VERSION = '0.1.0';
const MODULE = 'garden';
const OTHER_MODULE = 'writer';
const SESSION_C = 'sess-c-same-person';
const CODE_FILE = 'modules/garden/run.mjs';
const OTHER_CODE_FILE = 'modules/writer/run.mjs';

const SCOPE_PERSON_SESSION = ['private', 'session', 'person'];

const CODE = [
  'export async function run(context) {',
  '  // 启用检查：不碰状态与 data，如实报告上下文键。',
  '  if (context.tool === undefined) {',
  '    return { keys: Object.keys(context), hasState: "state" in context, hasData: "data" in context };',
  '  }',
  '  const id = context.tool;',
  '  const args = context.args || {};',
  '  if (id === "inspect_ctx") {',
  '    let mutateThrew = false;',
  '    try { context.state.value = 999; } catch { mutateThrew = true; }',
  '    return { op: "keep", text: JSON.stringify({',
  '      keys: Object.keys(context),',
  '      dataKeys: Object.keys(context.data),',
  '      frozenCtx: Object.isFrozen(context),',
  '      frozenState: context.state ? Object.isFrozen(context.state) : false,',
  '      frozenData: Object.isFrozen(context.data),',
  '      mutateThrew,',
  '      stateKeys: context.state ? Object.keys(context.state) : [],',
  '      hasEnv: "env" in context,',
  '      hasLog: "log" in context,',
  '      hasSecret: "secret" in context,',
  '      hasSignal: "signal" in context,',
  '    }) };',
  '  }',
  '  if (id === "inc_bond") {',
  '    const before = context.state.value;',
  '    if (args.waitMs) await new Promise((r) => setTimeout(r, args.waitMs));',
  '    return { op: "replace", value: before + (args.delta ?? 2) };',
  '  }',
  '  if (id === "peek_bond") { if (args.waitMs) await new Promise((r) => setTimeout(r, args.waitMs)); if (args.empty) return { op: "keep" }; return { op: "keep", text: "bond=" + context.state.value }; }',
  '  if (id === "try_replace") return { op: "replace", value: args.value ?? 88 };',
  '  if (id === "try_replace_with_write_perm") return { op: "replace", value: args.value ?? 99 };',
  '  if (id === "unbound_replace") return args.keys ? Object.keys(context) : { op: "replace", value: 777 };',
  '  if (id === "bad_output") {',
  '    if (args.kind === "omitted") return { op: "replace", value: 88, extra: undefined };',
  '    if (args.kind === "extra") return { op: "replace", value: 88, extra: 1 };',
  '    if (args.kind === "missing") return { op: "replace" };',
  '    if (args.kind === "string") return "{\\"op\\":\\"replace\\",\\"value\\":66}";',
  '    return { op: "replace", value: { nested: 1 } };',
  '  }',
  '  if (id === "data_set_text") { context.data.set("note", args.value); return { text: "saved-text" }; }',
  '  if (id === "data_set_json") { context.data.set("profile", { hobby: "画画", tags: ["a"] }); return "saved-json"; }',
  '  if (id === "data_read_all") {',
  '    const n = context.data.get("note");',
  '    const p = context.data.get("profile");',
  '    const missing = context.data.get("missing-key");',
  '    return JSON.stringify({ n: n === undefined ? null : n, p: p || null, missing: missing === undefined, keys: context.data.list() });',
  '  }',
  '  if (id === "data_delete_note") { const ok = context.data.delete("note"); return "deleted=" + ok; }',
  '  if (id === "data_try_forbidden") {',
  '    const results = { readNote: context.data.get("note") ?? null, listed: context.data.list() };',
  '    try { context.data.set("forbidden", 1); results.setOk = true; } catch (e) { results.setOk = false; results.setErr = String(e.message || e); }',
  '    try { context.data.delete("note"); results.delOk = true; } catch (e) { results.delOk = false; results.delErr = String(e.message || e); }',
  '    return JSON.stringify(results);',
  '  }',
  '  if (id === "data_b_scope") {',
  '    const results = {};',
  '    try { context.data.set("b-wrote", "yes"); results.setOk = true; } catch (e) { results.setOk = false; }',
  '    try { context.data.delete("note"); results.delOk = true; } catch (e) { results.delOk = false; }',
  '    return JSON.stringify(results);',
  '  }',
  '  if (id === "data_overflow_value") {',
  '    try { context.data.set("big", "x".repeat(' + (SDK_DATA_LIMITS.maxValueBytes + 100) + ')); return { text: "NOT_REFUSED" }; }',
  '    catch (e) { return { text: "refused:" + String(e.message || e) }; }',
  '  }',
  '  if (id === "data_overflow_count") {',
  '    let written = 0;',
  '    for (let i = 0; i < ' + (SDK_DATA_LIMITS.maxEntriesPerScope + 5) + '; i++) {',
  '      try { context.data.set("item-" + i, "v" + i); written++; } catch {}',
  '    }',
  '    return { text: "written=" + written + ",list=" + context.data.list().length };',
  '  }',
  '  if (id === "data_writer_b") { context.data.set("shared", "from-b"); return "b-ok"; }',
  '  return "unknown-tool";',
  '}',
  '',
].join('\n');

const OTHER_CODE = [
  'export async function run(context) {',
  '  if (context.tool === "data_read_all_b") {',
  '    return JSON.stringify({ profile: context.data.get("profile") ?? null, keys: context.data.list() });',
  '  }',
  '  if (context.tool === "data_writer_b") { context.data.set("shared", "from-b"); return "b-ok"; }',
  '  if (context.tool === "data_emoji") { for (let i = 0; i < 12; i++) context.data.set("emoji-" + i, "x" + String.fromCodePoint(128512).repeat(3500) + "-" + i); return "done"; }',
  '  if (context.tool === "data_quota_sync") { let ok = 0, caught = 0, firstErr = ""; const unit = "a" + String.fromCharCode(34) + String.fromCharCode(92); for (let i = 0; i < 40; i++) { const val = unit.repeat(3000) + i; try { context.data.set("q-" + i, val); ok++; } catch (e) { caught++; if (!firstErr) firstErr = String(e.message || e); } } return JSON.stringify({ ok, caught, firstErr }); }',
  '  return "b-other";',
  '}',
  '',
].join('\n');

interface HarnessOpts {
  readonly clock?: ManualClock;
  readonly code?: string;
  readonly stateScope?: readonly string[];
  readonly isolation?: 'worker' | 'subprocess';
}

function packSpec(options: HarnessOpts = {}) {
  return {
    id: PACK,
    panelKeys: ['garden.enabled'],
    code: { [CODE_FILE]: options.code ?? CODE, [OTHER_CODE_FILE]: OTHER_CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        state: [
          { name: 'bond', type: 'number', default: 0, min: 0, max: 100, panel: true, scope: [...(options.stateScope ?? SCOPE_PERSON_SESSION)] },
        ],
        tools: [
          { id: 'inc_bond', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden', 'state.write.garden'], runState: { name: 'bond', access: 'update' } },
          { id: 'peek_bond', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden'], runState: { name: 'bond', access: 'read' } },
          { id: 'try_replace', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden'], runState: { name: 'bond', access: 'read' } },
          { id: 'try_replace_with_write_perm', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden', 'state.write.garden'], runState: { name: 'bond', access: 'read' } },
          { id: 'inspect_ctx', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden'], runState: { name: 'bond', access: 'read' } },
          { id: 'unbound_replace', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'bad_output', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden', 'state.write.garden'], runState: { name: 'bond', access: 'update' } },
          { id: 'data_set_text', implementation: PACK_IMPLEMENTATION, permissions: ['state.write.garden'] },
          { id: 'data_set_json', implementation: PACK_IMPLEMENTATION, permissions: ['state.write.garden'] },
          { id: 'data_read_all', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden'] },
          { id: 'data_delete_note', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden', 'data.delete.garden'] },
          { id: 'data_try_forbidden', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden'] },
          { id: 'data_b_scope', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden', 'state.write.garden'] },
          { id: 'data_overflow_value', implementation: PACK_IMPLEMENTATION, permissions: ['state.write.garden'] },
          { id: 'data_overflow_count', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.garden', 'state.write.garden'] },
        ],
      },
      {
        id: OTHER_MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: OTHER_CODE_FILE,
        tools: [
          { id: 'data_read_all_b', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.writer'] },
          { id: 'data_writer_b', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.writer', 'state.write.writer'] },
          { id: 'data_emoji', implementation: PACK_IMPLEMENTATION, permissions: ['state.write.writer'] },
          { id: 'data_quota_sync', implementation: PACK_IMPLEMENTATION, permissions: ['session.read.writer', 'state.write.writer'] },
        ],
      },
    ],
  };
}

async function sdkHarness(t: TestContext, options: HarnessOpts = {}): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'sdk-rs-',
    botDirPrefix: 'sdk-rs-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
    start: false,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), packSpec(options));
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '你好呀');
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: options.isolation ?? 'worker' }]);
  return h;
}

let opSeq = 0;
function execTool(h: PackHarness, moduleId: string, toolId: string, args: Record<string, unknown> = {}, session = SESSION_A) {
  opSeq += 1;
  return callExec(
    h.world,
    { operationId: `rs-${opSeq}`, packVersion: VERSION, moduleId, toolId, args: { ...args, nonce: opSeq } },
    session,
  );
}

/** 走一次正常确认（A/B 常驻一次即可，C 每次都要确认）。 */
async function confirmToolOnce(h: PackHarness, toolId: string): Promise<void> {
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string }; status: string }>;
  const req = pending.find((item) => item.tool.toolId === toolId && item.status === 'pending');
  assert.ok(req !== undefined, `应有 ${toolId} 的待确认请求，实际：${JSON.stringify(pending)}`);
  await invokePanel(h, 'confirm', [req.id]);
}

async function runAuthorized(h: PackHarness, toolId: string, args: Record<string, unknown> = {}, session = SESSION_A): Promise<string> {
  // 数据许可与本次模型执行是两项独立确认。未绑定或本就需要 C 的工具只会问一次。
  for (let i = 0; i <= 2; i++) {
    const result = await execTool(h, MODULE, toolId, args, session);
    if (!isFailed(result) || !textOf(result).includes('未授权') || i === 2) return textOf(result);
    await confirmToolOnce(h, toolId);
  }
  assert.fail('包代码确认次数超出预期');
}

function afterDelay(ms: number, fn: () => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      fn().then(resolve, reject);
    }, ms);
  });
}

async function allowNextRun(h: PackHarness, toolId: string, session = SESSION_A): Promise<void> {
  const ask = await execTool(h, MODULE, toolId, {}, session);
  assert.ok(isFailed(ask), textOf(ask));
  assert.match(textOf(ask), /未授权.*C 级/);
  await confirmToolOnce(h, toolId);
}

function dataSpaceFiles(h: PackHarness): string[] {
  const dir = join(h.dataDir, 'humanlike-remake', 'data-space', PACK);
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

for (const isolation of ['worker', 'subprocess'] as const) {
  test(`[${isolation}] runState 数据授权保留，模型每次运行包代码仍需单独确认`, async (t) => {
    const h = await sdkHarness(t, { isolation });

    // 1. A 级只读 runState 工具（peek_bond）：初值读声明默认 0，首次不落盘。
    const peek0 = await runAuthorized(h, 'peek_bond');
    assert.match(peek0, /bond=0/, peek0);

    // 2. B 级写 runState 工具：第一次登记 B 级待确认，面板确认一次后常驻有效。
    const ask1 = await execTool(h, MODULE, 'inc_bond');
    assert.ok(isFailed(ask1), '未授权第一次应返回未授权');
    const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; level: string; tool: { toolId: string }; status: string }>;
    const bReq = pending.find((p) => p.tool.toolId === 'inc_bond' && p.status === 'pending');
    assert.ok(bReq !== undefined, 'inc_bond 应出现在待确认里');
    assert.equal(bReq.level, 'B', `声明 session.read + state.write 的 runState 工具应判 B 级，实际 ${bReq.level}`);
    await invokePanel(h, 'confirm', [bReq.id]);

    await allowNextRun(h, 'inc_bond');
    const inc1 = await execTool(h, MODULE, 'inc_bond', { delta: 2 });
    assert.ok(!isFailed(inc1) && !textOf(inc1).includes('结果未知'), textOf(inc1));
    assert.match(textOf(inc1), /已更新为 2/, textOf(inc1));

    // B 级数据许可仍在，但下一次模型调用必须先确认新的 C 级请求。
    await allowNextRun(h, 'inc_bond');
    const inc2 = await execTool(h, MODULE, 'inc_bond', { delta: 2 });
    assert.match(textOf(inc2), /已更新为 4/);
    await allowNextRun(h, 'peek_bond');
    // keep 不带 text 也能正常返回且不写状态。
    const k = await runAuthorized(h, 'peek_bond', { empty: true });
    assert.ok(!isFailed(k) && k.length > 0, k);
    assert.match(await runAuthorized(h, 'peek_bond'), /bond=4/);
  });

  test(`[${isolation}] 传输前拒收值为 undefined 的额外键，不能丢键后替换状态`, async (t) => {
    const h = await sdkHarness(t, { isolation });
    assert.match(await runAuthorized(h, 'bad_output', { kind: 'omitted' }), /未知/);
    assert.match(await runAuthorized(h, 'peek_bond'), /bond=0/);
  });

  test(`[${isolation}] 面板同毫秒更改原值，拒绝用迟到的替换覆盖它`, async (t) => {
    const h = await sdkHarness(t, { isolation, clock: new ManualClock(new Date()) });
    const scope = {
      pack: PACK, location: { kind: 'private', id: 'u-a' }, session: SESSION_A, subject: 'u-a',
    };
    const set = (value: number) => h.world.webUi().invoke!('state', 'set', [
      { module: MODULE, name: 'bond', value, scope },
    ]);
    await set(1);
    await runAuthorized(h, 'inc_bond', { delta: 0 });
    // 让面板的两次写入和调用的起点都落在同一个时钟刻度。
    await set(1);
    await allowNextRun(h, 'inc_bond');
    const slow = execTool(h, MODULE, 'inc_bond', { delta: 8, waitMs: 150 });
    await set(43);
    assert.match(textOf(await slow), /旧值版本/);
    assert.match(await runAuthorized(h, 'peek_bond'), /bond=43/);
  });

  test(`[${isolation}] 同一会话换了发言人，旧建议不能写入，也不能转给新发言人`, async (t) => {
    const h = await sdkHarness(t, { isolation, stateScope: ['group', 'session', 'person'] });
    const group = 'group:g1';
    const say = (openid: string) =>
      ask(h.host, '你好', { sessionKey: group, senderKey: group, meta: { sender: { openid } } });
    await say('u-a');
    assert.match(await runAuthorized(h, 'inc_bond', { delta: 1 }, group), /更新为 1/);
    await allowNextRun(h, 'inc_bond', group);
    const slow = execTool(h, MODULE, 'inc_bond', { delta: 8, waitMs: 150 }, group);
    await say('u-b');
    assert.match(textOf(await slow), /范围.*变化/);
    assert.match(await runAuthorized(h, 'peek_bond', {}, group), /bond=0/);
    await say('u-a');
    assert.match(await runAuthorized(h, 'peek_bond', {}, group), /bond=1/);
  });

  test(`[${isolation}] 同范围续聊或别的会话来信不打断提交，切到工作场景则拒绝`, async (t) => {
    const h = await sdkHarness(t, { isolation });
    await runAuthorized(h, 'inc_bond', { delta: 1 });
    await allowNextRun(h, 'inc_bond');
    const ok = execTool(h, MODULE, 'inc_bond', { delta: 2, waitMs: 150 });
    await askPrivate(h, '接着说');
    await ask(h.host, '早', { sessionKey: 'group:else', senderKey: 'group:else', meta: { sender: { openid: 'u-b' } } });
    assert.match(textOf(await ok), /更新为 3/);
    await allowNextRun(h, 'inc_bond');
    const blocked = execTool(h, MODULE, 'inc_bond', { delta: 8, waitMs: 150 });
    await askPrivate(h, '请帮忙写一个单元测试');
    assert.match(textOf(await blocked), /场景.*变化/);
    await askPrivate(h, '晚安');
    assert.match(await runAuthorized(h, 'peek_bond'), /bond=3/);
  });

  test(`[${isolation}] 运行中撤销读权限，不再交付 keep 的旧内容`, async (t) => {
    const h = await sdkHarness(t, { isolation });
    await runAuthorized(h, 'inc_bond', { delta: 2 });
    assert.match(await runAuthorized(h, 'peek_bond'), /bond=2/);
    await allowNextRun(h, 'peek_bond');
    const reading = execTool(h, MODULE, 'peek_bond', { waitMs: 150 });
    const state = await invokePanel(h, 'state') as { grants: Array<{ key: string; tool: { toolId: string }; level: string }> };
    const read = state.grants.find((g) => g.tool.toolId === 'peek_bond' && g.level === 'A');
    assert.ok(read);
    await invokePanel(h, 'revoke', [read.key]);
    const result = textOf(await reading);
    assert.match(result, /撤销/);
    assert.doesNotMatch(result, /bond=2/);
  });

  test(`[${isolation}] runState 上下文深冻结与封闭键：只有声明允许的键，没有 env/log/secret/句柄`, async (t) => {
    const h = await sdkHarness(t, { isolation });
    const raw = await runAuthorized(h, 'inspect_ctx');
    const start = raw.indexOf('{');
    assert.ok(start >= 0, `回执应含 JSON 结果：${raw}`);
    const info = JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1)) as Record<string, unknown>;
    assert.deepEqual(info['keys'], [...REVIEWED_RUN_STATE_TOOL_KEYS]);
    assert.deepEqual(info['dataKeys'], ['get', 'set', 'list', 'delete']);
    assert.equal(info['frozenCtx'], true);
    assert.equal(info['frozenState'], true);
    assert.equal(info['frozenData'], true);
    assert.equal(info['mutateThrew'], true);
    assert.deepEqual(info['stateKeys'], ['value'], 'context.state 只有 value 键，没有删档/批量/换名接口');
    assert.equal(info['hasEnv'], false);
    assert.equal(info['hasLog'], false);
    assert.equal(info['hasSecret'], false);
    assert.equal(info['hasSignal'], false);

    // 未绑定 runState 的普通 pack.run 工具运行时多 data 端口、无 state 键（读不到 context.state）。
    // credential 键（#124）只在模块 credentials 绑定且 B 级授权后出现（见 credential-field.test.ts）；
    // 未绑定的模块运行时没有它。
    const unbound = await runAuthorized(h, 'unbound_replace', { keys: true });
    const baseKeys = REVIEWED_TOOL_RUNTIME_KEYS.filter((key) => key !== 'credential');
    assert.ok(unbound.includes(JSON.stringify(baseKeys)), unbound);
    assert.ok(!unbound.includes('"credential"'), '未绑定凭据的模块运行时没有 credential 键');
  });
}

test('启用检查只给 {panel}：不带 state 与 context.data，也不写状态', async (t) => {
  const h = await sdkHarness(t, { isolation: 'subprocess' });
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: 'subprocess' }]);
  const iso = (await invokePanel(h, 'isolation')) as { codeRuns: Array<{ moduleId: string; ran: boolean; output?: unknown }> };
  const run = iso.codeRuns.find((r) => r.moduleId === MODULE);
  assert.ok(run !== undefined && run.ran === true, `启用检查应运行过 ${MODULE}：${JSON.stringify(iso.codeRuns)}`);
  assert.deepEqual(run.output, { keys: ['panel'], hasState: false, hasData: false });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=0/);
});

test('未绑定 runState 的 pack.run 工具返回 {op:"replace"} 只作文本回执，绝不改状态', async (t) => {
  const h = await sdkHarness(t);
  const out = await runAuthorized(h, 'unbound_replace');
  assert.match(out, /replace/);
  assert.ok(out.includes('777'), out);
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=0/, '未绑定 runState 的工具绝不能改状态');
});

test('read 绑定返回 replace 被拒（不提交）；非法返回值形状全部拒收且不写状态', async (t) => {
  const h = await sdkHarness(t);
  // 先给 bond 一个非 0 基准值 10。
  await runAuthorized(h, 'inc_bond', { delta: 10 });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=10/);

  // 关键：try_replace_with_write_perm 声明了 state.write（B 级授权可通过权限与级别检查），
  // 唯一拦截它 replace 的就是 runState.access === 'read' 这道绑定语义本身。
  assert.match(await runAuthorized(h, 'try_replace_with_write_perm', { value: 77 }), /未知/, '即使持有 B 级写权限，access=read 的 runState 绑定也不能 replace');

  const cases: Array<[string, Record<string, unknown>]> = [
    ['try_replace', { value: 88 }],
    ['bad_output', { kind: 'extra' }],
    ['bad_output', { kind: 'missing' }],
    ['bad_output', { kind: 'string' }],
    ['bad_output', { kind: 'object' }],
  ];
  for (const [toolId, args] of cases) {
    const out = await runAuthorized(h, toolId, args);
    assert.match(out, /未知/, `${toolId} ${JSON.stringify(args)} 属于启动后非法返回，应按结果未知收尾：${out}`);
    assert.match(await runAuthorized(h, 'peek_bond'), /bond=10/, `${toolId} ${JSON.stringify(args)} 失败后 bond 必须仍是 10`);
  }
});

test('旧值版本过期：两个并发 replace 基于同一快照，后提交的慢者被版本复核拒绝，不覆盖新值', async (t) => {
  const h = await sdkHarness(t);
  await runAuthorized(h, 'inc_bond', { delta: 1, waitMs: 0 }); // 先完成 B 授权，初值变 1

  // 并发发起：先启动慢调用，再确认快调用，两次各自消费一次执行许可。
  await allowNextRun(h, 'inc_bond');
  const slow = execTool(h, MODULE, 'inc_bond', { delta: 5, waitMs: 500 });
  await allowNextRun(h, 'inc_bond');
  const fast = execTool(h, MODULE, 'inc_bond', { delta: 7, waitMs: 30 });
  const [fastOut, slowOut] = await Promise.all([fast, slow]);

  const texts = [textOf(fastOut), textOf(slowOut)];
  const succeededCount = texts.filter((txt) => !txt.includes('未知')).length;
  assert.equal(succeededCount, 1, `并发替换应恰好一个成功一个因版本冲突被拒：${JSON.stringify(texts)}`);
  assert.ok(texts.some((txt) => txt.includes('版本') && txt.includes('未知')), `冲突方应说明旧值版本问题：${JSON.stringify(texts)}`);
  // CAS 契约是「胜者的结果不被败者覆盖、绝不双写叠加」，而非固定哪一方先落盘：
  // 高负载调度下慢者可能先提交、快者的提交往返反被延迟到慢者之后，此时慢者胜（6）、快者被判版本冲突。
  // 不变量：最终落盘值必须等于胜者回执报告的新值（6 或 8），绝不能是叠加的 13 或未变的 1。
  const winnerText = texts.find((txt) => !txt.includes('未知'))!;
  const winnerVal = /已更新为\s*(\d+)/.exec(winnerText)?.[1];
  assert.ok(winnerVal !== undefined, `成功回执应报告实际写入值：${winnerText}`);
  const numericWinner = Number(winnerVal);
  assert.ok(numericWinner === 6 || numericWinner === 8, `胜者写入值只能是 1+5=6 或 1+7=8，不能叠加：${winnerText}`);
  assert.match(
    await runAuthorized(h, 'peek_bond'),
    new RegExp(`bond=${numericWinner}(?:\\D|$)`),
    `慢者/后提交者不得覆盖胜者的新值（落盘须与胜者回执一致为 ${numericWinner}，不能是 6 与 8 之外的值）`,
  );
});

test('范围不符 / 缺轴：声明了 private 作用域的状态在群聊缺少对应位置或主体轴时拒绝，不借其它范围', async (t) => {
  const h = await sdkHarness(t, { stateScope: ['private', 'person'] });
  await runAuthorized(h, 'inc_bond', { delta: 4 });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=4/);

  // 群聊位置 kind=group 与声明的 private 不符：deriveStateScope 位置判不匹配或缺轴，读取或写入均被拒。
  const groupSession = 'group-room-1';
  const out = await execTool(h, MODULE, 'inc_bond', { delta: 50 }, groupSession);
  const text = textOf(out);
  assert.ok(
    text.includes('结果未知') || text.includes('范围') || text.includes('未授权') || text.includes('挂载') || text.includes('作用域') || text.includes('不可见'),
    `群聊越权写私聊状态必须被拒：${text}`,
  );
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=4/, '私聊原状态不能被群聊写入污染');
});

test('context.data 四操作：文本/JSON 原样存取、list、delete、包内另一模块互通，每份档案记写入模块', async (t) => {
  const h = await sdkHarness(t);
  assert.match(await runAuthorized(h, 'data_set_text', { value: '今天真不错' }), /saved-text/);
  await runAuthorized(h, 'data_set_json');

  const allRaw = await runAuthorized(h, 'data_read_all');
  const s = allRaw.indexOf('{');
  const all = JSON.parse(allRaw.slice(s, allRaw.lastIndexOf('}') + 1)) as { n: unknown; p: { hobby: string } | null; missing: boolean; keys: string[] };
  assert.equal(all.n, '今天真不错', '文本档案读出仍是原文本');
  assert.equal(all.p?.hobby, '画画', 'JSON 档案原样读回');
  assert.equal(all.missing, true);
  assert.ok(all.keys.includes('note') && all.keys.includes('profile'));

  // 同包另一模块 writer 可读 garden 模块写的档案（包内模块互通，权限名各自核对）。
  const otherRead = await execTool(h, OTHER_MODULE, 'data_read_all_b');
  if (isFailed(otherRead)) {
    await confirmToolOnce(h, 'data_read_all_b');
  }
  const otherRaw = textOf(await execTool(h, OTHER_MODULE, 'data_read_all_b'));
  const os = otherRaw.indexOf('{');
  const otherInfo = JSON.parse(otherRaw.slice(os, otherRaw.lastIndexOf('}') + 1)) as { profile: { hobby: string } | null; keys: string[] };
  assert.equal(otherInfo.profile?.hobby, '画画', '同包另一模块应能读到包内 data 档案');
  assert.ok(otherInfo.keys.includes('note'));

  // 持久化文件里每份档案带写入模块 id。
  const files = dataSpaceFiles(h);
  assert.ok(files.length > 0, 'data 空间已落盘到独立目录');
  const rawDisk = files.map((f) => readFileSync(f, 'utf8')).join('\n');
  assert.ok(rawDisk.includes('"writtenBy": "garden"') || rawDisk.includes('"writtenBy":"garden"'), '档案记录写入模块 garden');

  // 删除：C 级权限 data.delete 每次确认生效。
  const delAsk = await execTool(h, MODULE, 'data_delete_note');
  assert.ok(isFailed(delAsk), 'C 级删除第一次必须登记待确认');
  const pend1 = (await invokePanel(h, 'pending')) as Array<{ id: string; level: string; tool: { toolId: string }; status: string }>;
  const delReq = pend1.find((p) => p.tool.toolId === 'data_delete_note' && p.status === 'pending');
  assert.ok(delReq !== undefined);
  assert.equal(delReq.level, 'C', '含 data.delete 权限的工具应判 C 级');
  await invokePanel(h, 'confirm', [delReq.id]);
  const delRun = await execTool(h, MODULE, 'data_delete_note');
   assert.match(textOf(delRun), /deleted=true/, textOf(delRun));

  // 令牌已焚毁：第二次不确认直接调必须再次被拦在授权确认！
  const delSecond = await execTool(h, MODULE, 'data_delete_note');
  assert.ok(isFailed(delSecond) && textOf(delSecond).includes('未授权'), `C 级删除必须每次确认：${textOf(delSecond)}`);
  const afterDelRaw = await runAuthorized(h, 'data_read_all');
  const afterDel = JSON.parse(afterDelRaw.slice(afterDelRaw.indexOf('{'), afterDelRaw.lastIndexOf('}') + 1)) as { n: unknown; keys: string[] };
  assert.equal(afterDel.n, null, 'C 级删除确认后 note 已删除');
  assert.ok(!afterDel.keys.includes('note'), 'list 里也不再含 note');
});

test('context.data 仍按声明限制读写，包代码的 C 级执行许可不额外授予写入或删除', async (t) => {
  const h = await sdkHarness(t);
  await runAuthorized(h, 'data_set_text', { value: '保留我' });

  // 只声明 session.read 的工具：能读，尝试 set / delete 均失败且不影响已有数据。
  const forbiddenRaw = await runAuthorized(h, 'data_try_forbidden');
  const fs = forbiddenRaw.indexOf('{');
  const verdict = JSON.parse(forbiddenRaw.slice(fs, forbiddenRaw.lastIndexOf('}') + 1)) as { readNote: unknown; listed: string[]; setOk: boolean; delOk: boolean };
  assert.equal(verdict.readNote, '保留我', '只读声明允许 data.get 读到档案');
  assert.ok(verdict.listed.includes('note'), '只读声明允许 data.list');
  assert.equal(verdict.setOk, false, '只读声明不允许 data.set');
  assert.equal(verdict.delOk, false, '只读声明不允许 data.delete');
  assert.ok(!(await runAuthorized(h, 'data_read_all')).includes('forbidden'), '未声明的写入未落盘');
  assert.match(await runAuthorized(h, 'data_read_all'), /保留我/);

  // 声明 session.read 和 state.write 可以 set，没有声明 data.delete 就不能删。
  const bRaw = await runAuthorized(h, 'data_b_scope');
  const bs = bRaw.indexOf('{');
  const bVerdict = JSON.parse(bRaw.slice(bs, bRaw.lastIndexOf('}') + 1)) as { setOk: boolean; delOk: boolean };
  assert.equal(bVerdict.setOk, true, `有写权限可用 data.set：${bRaw}`);
  assert.equal(bVerdict.delOk, false, `未声明 data.delete 不可删除：${bRaw}`);
  assert.match(await runAuthorized(h, 'data_read_all'), /保留我/, '删除被拒后原档案仍在');
});

test('context.data 五词作用域自动隔离：同一人两个不同 session 互不可见，跨会话隔离真实生效', async (t) => {
  const h = await sdkHarness(t);
  // 关键：两个会话都是同一个发言人 u-a、同一个私聊位置，只有 sessionKey 不同——
  // 这样 location 与 subject 完全相同，只有 session 轴不同；能拦住串读的只有 session 隔离本身。
  await ask(h.host, '同一个人在第二个会话发消息', {
    senderKey: SENDER_A,
    sessionKey: SESSION_C,
    meta: { sender: { openid: 'u-a' } },
  });
  await askPrivate(h, '本人回到原会话再发一句');

  const sessionB = SESSION_C;
  await runAuthorized(h, 'data_set_text', { value: '只属于 A 会话的秘密' }, SESSION_A);

  // 会话 B 读：get 是 undefined、list 为空。
  const otherRaw = await runAuthorized(h, 'data_read_all', {}, sessionB);
  const s = otherRaw.indexOf('{');
  const inB = JSON.parse(otherRaw.slice(s, otherRaw.lastIndexOf('}') + 1)) as { n: unknown; keys: string[] };
  assert.equal(inB.n, null, `会话 B 绝不能读到会话 A 的档案：${otherRaw}`);
  assert.deepEqual(inB.keys, [], '会话 B 的 list 也不含会话 A 的键');

  // 回到会话 A：还在。
  const inA = await runAuthorized(h, 'data_read_all', {}, SESSION_A);
  assert.ok(inA.includes('只属于 A 会话的秘密'), inA);
});

test('context.data 上限生效：单条超字节上限拒绝、条数超上限拒绝且不超量落盘', async (t) => {
  const h = await sdkHarness(t);
  const bigOut = await runAuthorized(h, 'data_overflow_value');
  assert.ok(bigOut.includes('refused:'), `单条字节超限应拒绝：${bigOut}`);
  assert.ok(!bigOut.includes('NOT_REFUSED'));
  assert.ok(!(await runAuthorized(h, 'data_read_all')).includes('xxx'), '超限大值未落盘');

  const countOut = await runAuthorized(h, 'data_overflow_count');
  assert.match(countOut, new RegExp(`written=${SDK_DATA_LIMITS.maxEntriesPerScope},list=${SDK_DATA_LIMITS.maxEntriesPerScope}`), countOut);
});

test('revoke 撤销写授权后：runState 写入立即被重新拦截，不继续用旧授权写', async (t) => {
  const h = await sdkHarness(t);
  await runAuthorized(h, 'inc_bond', { delta: 3 });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=3/);

  // 撤销该工具的全部授权（面板 revoke 接 grant key；先从 state 面板拿 grants）。
  const authState = (await invokePanel(h, 'state')) as { grants: Array<{ key: string; tool: { toolId: string } }> };
  const grants = authState.grants.filter((g) => g.tool.toolId === 'inc_bond');
  assert.ok(grants.length > 0);
  for (const g of grants) await invokePanel(h, 'revoke', [g.key]);

  const blocked = await execTool(h, MODULE, 'inc_bond', { delta: 50 });
  assert.ok(isFailed(blocked) && textOf(blocked).includes('未授权'), `撤销授权后应重新要求确认：${textOf(blocked)}`);
  // peek 是 A 级独立授权仍可读，值仍是 3 没被写成 53。
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=3/);
});

test('已有 B 级许可时，目录仍提示逐次确认，拒绝 C 不写状态也不反复申请', async (t) => {
  const h = await sdkHarness(t);
  await runAuthorized(h, 'inc_bond', { delta: 1 });
  const list = textOf(await callList(h.world, SESSION_A));
  assert.match(list, /garden\/inc_bond[^\n]*C 级[^\n]*每次调用/);
  assert.match(textOf(await execTool(h, MODULE, 'inc_bond', { delta: 50 })), /未授权.*C 级/);
  const requests = async () => (await invokePanel(h, 'pending')) as Array<{
    id: string; level: string; status: string; tool: { toolId: string };
  }>;
  const req = (await requests()).find((p) => p.tool.toolId === 'inc_bond' && p.status === 'pending');
  assert.equal(req?.level, 'C');
  assert.ok(req);
  await invokePanel(h, 'deny', [req.id]);
  assert.match(textOf(await execTool(h, MODULE, 'inc_bond', { delta: 50 })), /已被拒绝/);
  const remaining = (await requests()).filter((p) => p.tool.toolId === 'inc_bond');
  assert.deepEqual(remaining.map((p) => [p.id, p.status]), [[req.id, 'denied']]);
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=1/);
});

test('重复投递不重复写：同一 operationId 同参数重投与重启后再投，值只加一次', async (t) => {
  const h = await sdkHarness(t, { isolation: 'subprocess' });
  await runAuthorized(h, 'inc_bond', { delta: 0 }); // 先完成 B 级授权

  const callFixed = () =>
    callExec(
      h.world,
      { operationId: 'op-idempotent-runstate', packVersion: VERSION, moduleId: MODULE, toolId: 'inc_bond', args: { delta: 3 } },
      SESSION_A,
    );
  await allowNextRun(h, 'inc_bond');
  const r1 = await callFixed();
  assert.ok(!isFailed(r1), textOf(r1));
  assert.match(textOf(r1), /已更新为 3/, textOf(r1));

  // 同进程同号同参重投：回放原回执，不再执行状态写。
  const r2 = await callFixed();
  assert.match(textOf(r2), /已更新为 3/, textOf(r2));
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=3/);

  // 回放旧回执也不能用掉用户刚确认的下一次执行许可。
  await allowNextRun(h, 'inc_bond');
  assert.match(textOf(await callFixed()), /已更新为 3/);
  assert.match(textOf(await execTool(h, MODULE, 'inc_bond', { delta: 0 })), /已更新为 3/);
  assert.match(textOf(await execTool(h, MODULE, 'inc_bond')), /未授权.*C 级/);

  // 模拟重启：停止原世界，在同一 botDir/dataDir 上起一个新 World 实例。
  await h.world.stop();
  const w2 = new HumanlikeRemakeWorld({
    cfg: { ...h.cfg },
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  t.after(async () => {
    await w2.stop();
  });
  await w2.start(h.host);

  // 重启后尚未收到新私信（无当轮谈话上下文）：独立探针不得借上一轮的 person/location 轴读写。
  const probeOut = textOf(await callExec(
    w2,
    { operationId: 'op-scope-probe-after-restart', packVersion: VERSION, moduleId: MODULE, toolId: 'inc_bond', args: { delta: 50, probe: 1 } },
    SESSION_A,
  ));
  assert.ok(
    probeOut.includes('缺少作用域轴') || probeOut.includes('未授权') || probeOut.includes('范围'),
    `重启无上下文时应拒绝借旧范围：${probeOut}`,
  );

  // 新实例第一封只对齐游标基线，第二封才归入会话事实（与仓库重启夹具同口径）。
  await askPrivate(h, '重启后第一封对齐基线');
  await askPrivate(h, '重启后第二封建立当轮事实');

  const callOnW2 = () =>
    callExec(
      w2,
      { operationId: 'op-idempotent-runstate', packVersion: VERSION, moduleId: MODULE, toolId: 'inc_bond', args: { delta: 3 } },
      SESSION_A,
    );
  let out = textOf(await callOnW2());
  if (out.includes('未授权')) {
    const pend = (await w2.webUi().invoke!('authorization', 'pending', [])) as Array<{ id: string; tool: { toolId: string }; status: string }>;
    const req = pend.find((p) => p.tool.toolId === 'inc_bond' && p.status === 'pending');
    assert.ok(req);
    await w2.webUi().invoke!('authorization', 'confirm', [req.id]);
    out = textOf(await callOnW2());
  }
  assert.ok(!out.includes('已更新为 6'), `重启后同 operationId 重投绝不能重复加值：${out}`);
  const peek2 = await runAuthorized({ ...h, world: w2 }, 'peek_bond');
  assert.match(peek2, /bond=3/, `重启后持久化值仍是 3：${peek2}`);
});

test('写失败按结果未知处理、不重试：包代码运行中失去写权，提交被拒、状态未写、同号不重试', async (t) => {
  const h = await sdkHarness(t, { isolation: 'worker' });
  await runAuthorized(h, 'inc_bond', { delta: 1, waitMs: 0 });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=1/);

  const opId = 'op-writer-lost-midrun';
  await allowNextRun(h, 'inc_bond');
  const pendingRun = callExec(
    h.world,
    { operationId: opId, packVersion: VERSION, moduleId: MODULE, toolId: 'inc_bond', args: { delta: 50, waitMs: 200, nonce: 777 } },
    SESSION_A,
  );
  // 包代码已经启动并在 sleep 期间：旧世界被启用，本世界失去写权。
  setTimeout(() => {
    writeFileSync(join(h.botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: true } } }), 'utf8');
  }, 40);

  const lostOut = textOf(await pendingRun);
  assert.ok(lostOut.includes('未知'), `失去写权后必须按结果未知收尾：${lostOut}`);

  // 落盘回执状态为 unknown。
  const receipts = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), 'utf8'),
  ) as { receipts: Array<{ operationId: string; status: string }> };
  assert.equal(receipts.receipts.find((r) => r.operationId === opId)?.status, 'unknown', '账本里该 operationId 为 unknown');

  // 恢复写权后再用同一 operationId 投递：不重新执行副作用，值仍是 1（没有写进那次 +50）。
  writeWritableGate(h.botDir, h.cfg);
  const retrySame = textOf(await callExec(
    h.world,
    { operationId: opId, packVersion: VERSION, moduleId: MODULE, toolId: 'inc_bond', args: { delta: 50, waitMs: 200, nonce: 777 } },
    SESSION_A,
  ));
  assert.ok(retrySame.includes('未知') || retrySame.includes('核对'), `同号重投只能提示核对/未知，不得重跑：${retrySame}`);
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=1/, '未提交的那次 +50 在任何情况下都不得补写');
});

/* ── CodeRabbit #144 评审回归 ───────────────────────────────────── */

test('CR-3 子进程 UTF-8 跨 chunk 解码：多字节 emoji 完整落盘，不产生 U+FFFD 损坏字符', async (t) => {
  const h = await sdkHarness(t, { isolation: 'subprocess' });
  await execTool(h, OTHER_MODULE, 'data_emoji');
  await confirmToolOnce(h, 'data_emoji');
  const wRun = textOf(await execTool(h, OTHER_MODULE, 'data_emoji', { nonce: 'run2' }));
  assert.ok(!wRun.includes('未知') && wRun.includes('done'), `emoji 写入应成功：${wRun}`);

  // 直接核对磁盘持久化 JSON 中的值：必须与期望逐字节相等，无 U+FFFD。
  const files = dataSpaceFiles(h);
  const found = new Map<string, unknown>();
  for (const f of files) {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as { records?: Array<{ key: string; value: unknown }> };
    for (const rec of raw.records ?? []) {
      if (rec.key.startsWith('emoji-')) found.set(rec.key, rec.value);
    }
  }
  assert.equal(found.size, 12, `应有 12 条 emoji 档案，实际 ${found.size}`);
  for (let i = 0; i < 12; i += 1) {
    const expected = 'x' + '😀'.repeat(3500) + '-' + i;
    const got = found.get('emoji-' + i);
    assert.equal(typeof got === 'string' && got.includes('\uFFFD'), false, `emoji-${i} 不得含 U+FFFD`);
    assert.equal(got, expected, `emoji-${i} 必须与原字符串完全相等`);
  }
});

test('CR-2 沙箱与壳配额字节口径一致：贴边大批次在沙箱内同步被 catch，落盘条数与沙箱接受数一致', async (t) => {
  const h = await sdkHarness(t, { isolation: 'worker' });
  const first = await execTool(h, OTHER_MODULE, 'data_quota_sync');
  if (isFailed(first)) await confirmToolOnce(h, 'data_quota_sync');
  const raw = textOf(await execTool(h, OTHER_MODULE, 'data_quota_sync', { nonce: 'run-main' }));
  assert.ok(!raw.includes('未知'), `沙箱应同步拒绝超限部分而不是整批 unknown：${raw}`);
  const m = raw.match(/\{[^{}]*"ok"\s*:\s*\d+[^{}]*\}/);
  assert.ok(m !== null, `回执应含计数 JSON：${raw}`);
  const info = JSON.parse(m![0]) as { ok: number; caught: number; firstErr?: string };
  assert.ok(info.caught >= 1, `贴边大批次应触发沙箱同步配额拒绝：${JSON.stringify(info)}`);
  assert.ok(info.firstErr?.includes('总字节'), `触发的应是作用域总字节配额（而非单条上限）：${info.firstErr}`);
  assert.ok(info.ok >= 10, `至少应有一部分写入成功：${JSON.stringify(info)}`);

  const found = new Set<string>();
  for (const f of dataSpaceFiles(h)) {
    const data = JSON.parse(readFileSync(f, 'utf8')) as { records?: Array<{ key: string }> };
    for (const rec of data.records ?? []) if (rec.key.startsWith('q-')) found.add(rec.key);
  }
  assert.equal(found.size, info.ok, `壳实际落盘的 q-* 条数 (${found.size}) 必须等于沙箱内接受的条数 (${info.ok})`);
});

test('CR-4 运行期间用户撤销 B 级常驻授权：提交前复核拒绝，落结果未知且不写入新值', async (t) => {
  const h = await sdkHarness(t);
  await runAuthorized(h, 'inc_bond', { delta: 1 });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=1/);

  await allowNextRun(h, 'inc_bond');
  const runPromise = execTool(h, MODULE, 'inc_bond', { delta: 50, waitMs: 300, nonce: 'revoke-mid' });
  const revokeTask = afterDelay(60, async () => {
    const st = (await invokePanel(h, 'state')) as { grants: Array<{ key: string; tool: { toolId: string } }> };
    for (const g of st.grants.filter((item) => item.tool.toolId === 'inc_bond')) {
      await invokePanel(h, 'revoke', [g.key]);
    }
  });
  const out = textOf(await runPromise);
  await revokeTask;
  assert.ok(out.includes('未知'), `运行中撤销授权后提交必须按结果未知拒绝：${out}`);

  // peek 的 A 级授权独立未撤，再确认本次执行并核对原值。
  const peekOut = await runAuthorized(h, 'peek_bond');
  assert.match(peekOut, /bond=1/, `撤销授权后未提交的值仍是 1，不能变成 51 或 3：${peekOut}`);
});

test('CR-5 运行期间改包代码并 refresh 重挂载：旧执行不得基于过期挂载提交新状态', async (t) => {
  const h = await sdkHarness(t);
  await runAuthorized(h, 'inc_bond', { delta: 6 });
  assert.match(await runAuthorized(h, 'peek_bond'), /bond=6/);

  const codePath = join(h.dataDir, 'humanlike-remake', 'packs', PACK, CODE_FILE);
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const origCode = readFileSync(codePath, 'utf8');
  await allowNextRun(h, 'inc_bond');
  const runPromise = execTool(h, MODULE, 'inc_bond', { delta: 90, waitMs: 450, nonce: 'hash-change' });
  const mutateTask = afterDelay(40, async () => {
    writeFileSync(codePath, `${origCode}\n// changed during run\n`, 'utf8');
    h.world.refresh();
    // 与并发 refresh 的挂载重读可能有短暂哈希竞态：有界重试读最新哈希再确认，且整个任务被主流程 await。
    let lastErr: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const newHash = contentHashOf(readPackDirectory(packDir));
      try {
        await invokePanel(h, 'setIsolation', [{ packId: PACK, hash: newHash, level: 'worker' }]);
        return;
      } catch (error) {
        lastErr = error;
        if (!String(error).includes('包或选择已变化')) throw error;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    throw lastErr;
  });
  const out = textOf(await runPromise);
  await mutateTask;
  assert.ok(out.includes('未知'), `包内容与挂载已变时旧调用必须按结果未知拒绝：${out}`);

  // 直接核对磁盘上的状态存档值仍是 6（未被改写为 96 或其它）。
  const stateDir = join(h.dataDir, 'humanlike-remake', 'state', PACK, MODULE);
  const values = readdirSync(stateDir)
    .filter((n) => n.startsWith('state-bond-') && !n.endsWith('-index.json'))
    .map((n) => (JSON.parse(readFileSync(join(stateDir, n), 'utf8')) as { value?: { value?: number } }).value?.value);
  assert.ok(values.length > 0 && values.every((v) => v === 6), `磁盘状态仍须保持 6，实际 ${JSON.stringify(values)}`);
});
