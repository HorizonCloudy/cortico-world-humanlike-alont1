/**
 * 包自带工具（implementation: pack.run）的壳侧行为。
 *
 * 用真实包文件走完整加载与校验，用真实 worker 跑包内代码：
 * - exec 派发它，包代码拿到 panel 只读值加本次 tool 与 args；
 * - 隔离级别仍是闸：没确认过不跑，block 不跑；
 * - 参数与回执上限按模块 toolLimits；
 * - 代码启动后失败按结果未知收尾（worker 同进程，可能已经写过文件）；
 * - 声明式规则叠在这份实现之后，写状态仍走壳的那一条路径。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { PACK_IMPLEMENTATION, REVIEWED_TOOL_CONTEXT_KEYS, TOOL_HARD_LIMITS } from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/index.ts';
import { reviewedContext } from '../src/reviewed/entry.ts';
import { IsolationStore } from '../src/reviewed/isolation.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { SESSION_A, authorizeAndExec, askPrivate, execArgs, invokePanel } from './helpers/default-pack.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { callExec, callList, isFailed, textOf } from './helpers/world.ts';
import { writePack } from './helpers/pack.ts';

const PACK = 'pack-tool-test';
const MODULE = 'calc';
const CODE_FILE = 'modules/calc/run.mjs';

/** 包代码：把工具 id、入参与面板值拼成一句可断言的正文。 */
const CODE = [
  'export function run(context) {',
  '  if (context.tool === undefined) return { started: true };',
  '  if (context.tool === "boom") throw new Error("包代码自己炸了");',
  '  if (context.tool === "flood") return "x".repeat(5000);',
  '  return `${context.tool}:${context.args.amount}:${context.panel["calc.enabled"]}`;',
  '}',
  '',
].join('\n');

interface ToolOptions {
  readonly code?: string;
  readonly toolLimits?: Readonly<Record<string, number>>;
  readonly rules?: readonly Record<string, unknown>[];
  readonly state?: readonly Record<string, unknown>[];
  /** 第二个工具：证明一份 code 按 context.tool 分派多个工具。 */
  readonly extraTools?: readonly string[];
}

async function codeHarness(t: TestContext, options: ToolOptions = {}): Promise<PackHarness> {
  const h = await packHarness(t, {
    dataDirPrefix: 'pack-tool-',
    botDirPrefix: 'pack-tool-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
    start: false,
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    panelKeys: ['calc.enabled'],
    code: { [CODE_FILE]: options.code ?? CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        enabledBy: 'calc.enabled',
        reads: ['calc.enabled'],
        code: CODE_FILE,
        ...(options.toolLimits === undefined ? {} : { toolLimits: options.toolLimits }),
        ...(options.rules === undefined ? {} : { rules: options.rules }),
        ...(options.state === undefined ? {} : { state: options.state }),
        tools: [
          {
            id: 'double',
            implementation: PACK_IMPLEMENTATION,
            permissions: ['state.write.calc'],
            input: {
              type: 'object',
              properties: { amount: { type: 'number' } },
              required: ['amount'],
              additionalProperties: false,
              description: '把幅度交给包内代码算一遍',
            },
          },
          ...(options.extraTools ?? []).map((id) => ({
            id,
            implementation: PACK_IMPLEMENTATION,
            permissions: [],
          })),
        ],
      },
    ],
  });
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '算一下？');
  return h;
}

/** 用户在安装弹窗里选级别：与面板保存同一条落盘路径。 */
function chooseLevel(h: PackHarness, level: 'worker' | 'subprocess' | 'block'): void {
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  new IsolationStore(h.dataDir).choose(PACK, contentHashOf(readPackDirectory(packDir)), level);
}

test('旧面板不能把隔离选择保存给内容变更后的同名包', async (t) => {
  const h = await codeHarness(t);
  const read = () => invokePanel(h, 'isolation') as Promise<{
    pack: { id: string; hash: string };
    choice: { level: string; needsPrompt: boolean };
    codeRuns: { ran: boolean }[];
  }>;
  const before = await read();
  writeFileSync(join(h.dataDir, 'humanlike-remake', 'packs', PACK, CODE_FILE), CODE + '\n');
  h.world.refresh();
  const after = await read();
  assert.notEqual(after.pack.hash, before.pack.hash);
  for (const identity of [
    { packId: PACK, hash: before.pack.hash },
    { packId: 'another', hash: after.pack.hash },
    {},
  ]) {
    await assert.rejects(invokePanel(h, 'setIsolation', [{ ...identity, level: 'worker' }]), /重新读取隔离级别/);
  }
  const unchanged = await read();
  assert.equal(unchanged.choice.needsPrompt, true);
  assert.equal(unchanged.choice.level, 'block');
  assert.equal(unchanged.codeRuns.some((entry) => entry.ran), false);
});

test('exec 派发包自带工具：真实 worker 跑出结果，上下文只有 panel / tool / args', async (t) => {
  const h = await codeHarness(t);
  chooseLevel(h, 'worker');
  const { after } = await authorizeAndExec(h, MODULE, 'double', { amount: 7 });
  assert.ok(after.includes('double:7:true'), after);
  // 外层工具面不变：包自带工具只是 exec 的内层参数。
  assert.deepEqual(
    h.world.tools().map((item) => item.name).sort(),
    ['humanlike_debug', 'humanlike_exec', 'humanlike_list'],
  );
});

test('list 说清它是包自带实现、判 C 级，说明取 input.description', async (t) => {
  const h = await codeHarness(t);
  const listed = textOf(await callList(h.world, SESSION_A));
  assert.ok(listed.includes(`${MODULE}/double`), listed);
  assert.ok(listed.includes(PACK_IMPLEMENTATION), listed);
  assert.ok(listed.includes('把幅度交给包内代码算一遍'), listed);
  assert.ok(listed.includes('C 级'), listed);
  assert.equal(listed.includes('实现未登记'), false, listed);
});

test('一份 code 带多个工具：按 context.tool 分派', async (t) => {
  const h = await codeHarness(t, { extraTools: ['echo'] });
  chooseLevel(h, 'worker');
  const { after } = await authorizeAndExec(h, MODULE, 'echo', {});
  assert.ok(after.includes('echo:undefined:true'), after);
});

test('没确认隔离级别：不运行包内代码，回执说清要先确认', async (t) => {
  const h = await codeHarness(t);
  const { after } = await authorizeAndExec(h, MODULE, 'double', { amount: 7 });
  assert.match(after, /等待用户在面板确认隔离级别/);
});

test('用户选了阻断：包自带工具拒绝运行，不当成成功', async (t) => {
  const h = await codeHarness(t);
  chooseLevel(h, 'block');
  const { after } = await authorizeAndExec(h, MODULE, 'double', { amount: 7 });
  assert.match(after, /阻断代码/);
});

test('子进程级别同样跑得通：包代码只拿 JSON 上下文', async (t) => {
  const h = await codeHarness(t);
  chooseLevel(h, 'subprocess');
  const { after } = await authorizeAndExec(h, MODULE, 'double', { amount: 3 });
  assert.ok(after.includes('double:3:true'), after);
});

test('参数超过模块降低后的字节上限：确定失败，允许换新 operationId', async (t) => {
  const h = await codeHarness(t, { toolLimits: { maxArgsBytes: 16 } });
  chooseLevel(h, 'worker');
  const { after } = await authorizeAndExec(h, MODULE, 'double', { amount: 1234567890 });
  assert.match(after, /参数不合法/);
  assert.match(after, /超过上限 16/);

  const retry = (operationId: string, amount: number) =>
    callExec(h.world, execArgs(MODULE, 'double', { amount }, { operationId }), SESSION_A);
  // {"amount":12345} 正好 16 字节，沿用刚才的确认。真正执行后下一次仍要重新确认。
  const corrected = await retry('op-corrected', 12345);
  assert.match(textOf(corrected), /double:12345:true/);
  const next = await retry('op-again', 5);
  assert.doesNotMatch(textOf(next), /double:5:true/);
  assert.match(textOf(next), /确认/);
});

test('回执按模块降低后的字符上限截断', async (t) => {
  const h = await codeHarness(t, { extraTools: ['flood'], toolLimits: { maxReceiptChars: 120 } });
  chooseLevel(h, 'worker');
  const { after } = await authorizeAndExec(h, MODULE, 'flood', {});
  assert.ok(after.includes('x'.repeat(40)), after);
  assert.equal(after.includes('x'.repeat(200)), false, '包代码的长输出被截断');
});

test('代码启动后抛错：按结果未知收尾，落 unknown，不当确定失败', async (t) => {
  const h = await codeHarness(t, { extraTools: ['boom'] });
  chooseLevel(h, 'worker');
  const first = await callExec(h.world, execArgs(MODULE, 'boom', {}, { operationId: 'op-boom-ask' }), SESSION_A);
  assert.ok(isFailed(first));
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === 'boom');
  assert.ok(request !== undefined);
  await invokePanel(h, 'confirm', [request.id]);

  const outcome = await callExec(h.world, execArgs(MODULE, 'boom', {}, { operationId: 'op-boom' }), SESSION_A);
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /结果未知/);
  assert.match(textOf(outcome), /包代码自己炸了/);
  const receipts = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), 'utf8'),
  ) as { receipts: Array<{ operationId: string; status: string }> };
  assert.equal(receipts.receipts.find((item) => item.operationId === 'op-boom')?.status, 'unknown');
});

test('声明式规则叠在包自带实现之后：状态仍走壳的写路径', async (t) => {
  const h = await codeHarness(t, {
    state: [{ name: 'hits', type: 'number', default: 0, min: 0, max: 99 }],
    rules: [{ id: 'count', actions: [{ type: 'increase', state: 'hits', by: 1 }] }],
  });
  chooseLevel(h, 'worker');
  const { after } = await authorizeAndExec(h, MODULE, 'double', { amount: 2 });
  assert.ok(after.includes('double:2:true'), after);
  assert.ok(after.includes('已执行 count#0'), after);
});

test('包代码改不了上下文：panel 与 args 都深冻结，函数被丢掉', () => {
  const context = reviewedContext(
    { 'calc.enabled': true, nested: { list: [1, 2] } },
    { tool: 'double', args: { amount: 7, fn: () => 1 } },
  );
  assert.deepEqual(Object.keys(context), [...REVIEWED_TOOL_CONTEXT_KEYS]);
  const call = context as { tool: string; args: Record<string, unknown>; panel: Record<string, unknown> };
  assert.equal(call.tool, 'double');
  assert.deepEqual(Object.keys(call.args), ['amount']);
  assert.equal(Object.isFrozen(call.args), true);
  assert.equal(Object.isFrozen(call.panel), true);
  assert.equal(Object.isFrozen((call.panel['nested'] as object)), true);
  // 没给 call 就是启用时那一次运行：只有 panel。
  assert.deepEqual(Object.keys(reviewedContext({ a: 1 })), ['panel']);
});

test('上限只降不升：模块 toolLimits 高于硬常量时校验就拒绝', async (t) => {
  const h = await packHarness(t, {
    dataDirPrefix: 'pack-tool-limit-',
    botDirPrefix: 'pack-tool-limit-bot-',
    cfg: { enabled: true, activePack: PACK, packsRoot: '' },
    writeSettings: () => {},
    start: false,
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    id: PACK,
    code: { [CODE_FILE]: CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        toolLimits: { maxArgsBytes: TOOL_HARD_LIMITS.maxArgsBytes + 1 },
        tools: [{ id: 'double', implementation: PACK_IMPLEMENTATION, permissions: [] }],
      },
    ],
  });
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '算一下？');
  const listed = textOf(await callList(h.world, SESSION_A));
  assert.equal(listed.includes(`${MODULE}/double`), false, listed);
});