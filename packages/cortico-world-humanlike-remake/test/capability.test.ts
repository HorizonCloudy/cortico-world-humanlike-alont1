/**
 * 模型与联网能力（#124 slice 4 / #75 §2）：
 * - 可选能力、默认阻断：声明了联网/模型代理的模块在用户显式允许前不加载、不运行；
 * - 允许按「包 id + 内容哈希」保存，内容一变旧允许作废；
 * - 联网只走壳的 guardedText（主机允许清单、阻止名单、https、私网拒绝、重定向拒绝、上限、不重试）；
 * - 模型只走宿主 cognition 端口（次数与字数上限、不重试）；
 * - 调用次数与字数计入回执摘要与本地用量台账。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CognitionHost } from 'cortico/core/types.ts';
import {
  CAPABILITY_LIMITS,
  MODEL_CAPABILITY_NOTICE,
  NETWORK_CAPABILITY_NOTICE,
  PACK_IMPLEMENTATION,
} from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/index.ts';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import type { FetchPort } from '../src/registry.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { createCapabilityPortRuntime } from '../src/reviewed/capability-ports.ts';
import { CapabilityStore } from '../src/capability-store.ts';
import { RecordIntegrity } from '../src/integrity.ts';
import { receiptTextWithUsage } from '../src/reviewed/pack-tool.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { SESSION_A, askPrivate, invokePanel } from './helpers/default-pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { callExec, isFailed, textOf } from './helpers/world.ts';
import { writePack } from './helpers/pack.ts';

const PACK = 'cap-pack';
const VERSION = '0.1.0';
const MODULE = 'agent';
const CODE_FILE = 'modules/agent/run.mjs';

const CODE = [
  'export async function run(context) {',
  '  if (context.tool === undefined) return { keys: Object.keys(context) };',
  '  if (context.tool === "throw_after_model") {',
  '    const out = await context.model.complete(context.args.prompt);',
  '    throw new Error("boom:" + out);',
  '  }',
  '  try {',
  '    if (context.tool === "net") {',
  '      const r = await context.network.fetch(context.args.url, context.args.options);',
  '      return JSON.stringify({ ok: true, status: r.status, okFlag: r.ok, text: r.text, keys: Object.keys(r) });',
  '    }',
  '    if (context.tool === "model") {',
  '      return "MODEL:" + (await context.model.complete(context.args.prompt));',
  '    }',
  '    if (context.tool === "model_many") {',
  '      const outs = [];',
  '      for (const p of context.args.prompts) {',
  '        try { outs.push(await context.model.complete(p)); } catch (e) { outs.push("ERR:" + e.message); }',
  '      }',
  '      return JSON.stringify(outs);',
  '    }',
  '    if (context.tool === "ports") {',
  '      return JSON.stringify({ keys: Object.keys(context), hasNetwork: "network" in context, hasModel: "model" in context });',
  '    }',
  '    if (context.tool === "net_many") {',
  '      const outs = [];',
  '      for (const url of context.args.urls) {',
  '        try {',
  '          const r = await context.network.fetch(url);',
  '          outs.push("OK:" + r.status);',
  '        } catch (e) {',
  '          outs.push("ERR:" + (e && e.message ? e.message : String(e)));',
  '        }',
  '      }',
  '      return JSON.stringify(outs);',
  '    }',
  '  } catch (e) {',
  '    return "ERR:" + (e && e.message ? e.message : String(e));',
  '  }',
  '  return "unknown-tool";',
  '}',
].join('\n');

const NETWORK_HOSTS = [
  { host: 'api.example.com', purpose: '查询示例数据' },
  { host: 'big.example.com', purpose: '测试响应上限' },
  { host: 'redirect.example.com', purpose: '测试重定向拒绝' },
  { host: 'private.example.com', purpose: '测试私网拒绝' },
  { host: 'slow.example.com', purpose: '测试超时' },
  { host: 'blocked.example.com', purpose: '测试追加阻止名单' },
  { host: 'scam.invalid', purpose: '测试内置阻止名单' },
] as const;

type Reply = { status: number; body: string; headers?: Record<string, string> };
type FetchCall = {
  url: string;
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  };
};

function makeFetch(handler?: (url: string, init: FetchCall['init']) => Promise<Reply> | Reply) {
  const calls: FetchCall[] = [];
  const fetch: FetchPort = async (url, init) => {
    calls.push({ url, init: init as FetchCall['init'] });
    const reply = await (handler ?? defaultReply)(url, init as FetchCall['init']);
    const headers = reply.headers ?? {};
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => reply.body,
    };
  };
  return { fetch, calls };
}

function defaultReply(url: string, init: FetchCall['init']): Reply | Promise<Reply> {
  if (url.startsWith('https://slow.example.com/')) {
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('port-aborted')), { once: true });
    });
  }
  if (url.startsWith('https://redirect.example.com/')) {
    return { status: 302, body: '', headers: { location: 'https://api.example.com/after' } };
  }
  if (url.startsWith('https://big.example.com/')) {
    return { status: 200, body: 'x'.repeat(70 * 1024) };
  }
  return { status: 200, body: `ok:${init.method ?? 'GET'}:${url}` };
}

async function defaultResolve(host: string): Promise<readonly string[]> {
  if (host === 'private.example.com') return ['127.0.0.1'];
  return ['93.184.216.34'];
}

function packSpec(options: {
  readonly network?: boolean;
  readonly model?: boolean;
} = {}) {
  const network = options.network === false ? undefined : NETWORK_HOSTS;
  return {
    id: PACK,
    version: VERSION,
    code: { [CODE_FILE]: CODE },
    modules: [
      {
        id: MODULE,
        when: ['always'],
        inject: ['tool_receipt'],
        code: CODE_FILE,
        ...(network === undefined ? {} : { network }),
        ...(options.model === true ? { model: true } : {}),
        tools: [
          { id: 'net', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'model', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'model_many', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'ports', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'throw_after_model', implementation: PACK_IMPLEMENTATION, permissions: [] },
          { id: 'net_many', implementation: PACK_IMPLEMENTATION, permissions: [] },
        ],
      },
    ],
  };
}

interface CapHarnessOptions {
  readonly network?: boolean;
  readonly model?: boolean;
  readonly cognition?: CognitionHost;
  readonly networkBlocklist?: string;
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
  readonly handler?: (url: string, init: FetchCall['init']) => Promise<Reply> | Reply;
  readonly level?: 'worker' | 'subprocess';
  readonly grant?: { readonly network?: boolean; readonly model?: boolean };
  readonly packCodeTimeoutMs?: number;
}

interface CapHarness extends PackHarness {
  readonly hash: string;
  readonly fetchCalls: readonly FetchCall[];
  readonly dataRoot: string;
}

let opSeq = 0;

async function capHarness(t: TestContext, options: CapHarnessOptions = {}): Promise<CapHarness> {
  const fake = makeFetch(options.handler);
  const host = options.cognition === undefined ? makeFakeHost() : makeFakeHost([], { cognition: options.cognition });
  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: PACK,
    packsRoot: '',
    ...(options.networkBlocklist === undefined ? {} : { networkBlocklist: options.networkBlocklist }),
    ...(options.packCodeTimeoutMs === undefined ? {} : { packCodeTimeoutMs: options.packCodeTimeoutMs }),
  };
  const h = await packHarness(t, {
    dataDirPrefix: 'cap-',
    botDirPrefix: 'cap-bot-',
    cfg,
    writeSettings: () => {},
    start: false,
    host,
    fetch: fake.fetch,
    resolveHost: options.resolveHost ?? defaultResolve,
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), packSpec(options));
  h.world.refresh();
  await h.world.start(h.host);
  await askPrivate(h, '你好');
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', PACK);
  const hash = contentHashOf(readPackDirectory(packDir));
  await invokePanel(h, 'setIsolation', [{ packId: PACK, hash, level: options.level ?? 'worker' }]);
  if (options.grant !== undefined) {
    await invokePanel(h, 'setCapabilities', [{ packId: PACK, hash, allow: options.grant }]);
  }
  return { ...h, hash, fetchCalls: fake.calls, dataRoot: join(h.dataDir, 'humanlike-remake') };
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

function callTool(h: PackHarness, toolId: string, args: Record<string, unknown>) {
  opSeq += 1;
  return callExec(
    h.world,
    {
      operationId: `cap-${opSeq}`,
      packVersion: VERSION,
      moduleId: MODULE,
      toolId,
      args: { ...args, nonce: opSeq },
    },
    SESSION_A,
  );
}

/** 走完一次 C 级确认后拿到执行结果正文。 */
async function runTool(h: PackHarness, toolId: string, args: Record<string, unknown> = {}): Promise<string> {
  const first = await callTool(h, toolId, args);
  if (!isFailed(first)) return textOf(first);
  await confirmPending(h, toolId);
  return textOf(await callTool(h, toolId, args));
}

function snapshot(h: PackHarness): Promise<{
  pack: { id: string; version: string; hash: string } | null;
  declarations: Array<{ moduleId: string; network?: Array<{ host: string; purpose: string }>; model?: boolean }>;
  choice: { network: boolean; model: boolean; needsPrompt: boolean; changed: boolean } | null;
  notices: { network: string; model: string };
  limits: Record<string, number>;
  usage: { networkCalls: number; modelCalls: number; modelRequestChars: number; modelResponseChars: number };
  modelAvailable: boolean;
}> {
  return invokePanel(h, 'capabilities', []) as never;
}

function isoRuns(h: PackHarness): Promise<{ codeRuns: Array<{ moduleId: string; ran: boolean; reason?: string }> }> {
  return invokePanel(h, 'isolation', []) as never;
}

test('能力快照：声明、默认阻断、壳固定说明、上限与用量', async (t) => {
  const h = await capHarness(t, { model: true });

  const snap = await snapshot(h);
  assert.deepEqual(snap.pack, { id: PACK, version: VERSION, hash: h.hash });
  assert.deepEqual(snap.declarations, [
    { moduleId: MODULE, network: [...NETWORK_HOSTS], model: true },
  ]);
  assert.deepEqual(snap.choice, { network: false, model: false, needsPrompt: true, changed: false });
  assert.equal(snap.notices.network, NETWORK_CAPABILITY_NOTICE);
  assert.equal(snap.notices.model, MODEL_CAPABILITY_NOTICE);
  assert.equal(snap.limits['networkTimeoutMs'], CAPABILITY_LIMITS.networkTimeoutMs);
  assert.equal(snap.limits['networkMaxResponseBytes'], CAPABILITY_LIMITS.networkMaxResponseBytes);
  assert.equal(snap.limits['networkMaxRequestBytes'], CAPABILITY_LIMITS.networkMaxRequestBytes);
  assert.equal(snap.limits['modelMaxCallsPerRun'], CAPABILITY_LIMITS.modelMaxCallsPerRun);
  assert.equal(snap.limits['modelMaxRequestCharsPerRun'], CAPABILITY_LIMITS.modelMaxRequestCharsPerRun);
  assert.equal(snap.limits['modelMaxResponseCharsPerRun'], CAPABILITY_LIMITS.modelMaxResponseCharsPerRun);
  assert.equal(snap.usage.networkCalls, 0);
  assert.equal(snap.usage.modelCalls, 0);
  assert.equal(snap.modelAvailable, false, '假宿主未提供 cognition');

  // 默认阻断也体现在启用时的模块加载记录：声明了能力就不加载代码。
  const runs = (await isoRuns(h)).codeRuns;
  const run = runs.find((item) => item.moduleId === MODULE);
  assert.ok(run !== undefined, `应有模块加载记录：${JSON.stringify(runs)}`);
  assert.equal(run.ran, false);
  assert.match(run.reason ?? '', /默认阻断/);
  assert.match(run.reason ?? '', /不加载代码/);
});

test('默认阻断：未允许时 pack.run 确定失败、不启动包代码、不写任何台账', async (t) => {
  const h = await capHarness(t, {});
  const text = await runTool(h, 'net', { url: 'https://api.example.com/data' });
  assert.match(text, /模块声明了联网能力：默认阻断/);
  assert.match(text, /未启动包代码/);
  assert.equal(h.fetchCalls.length, 0, '未允许不得发出任何请求');
  assert.equal(existsSync(join(h.dataRoot, 'capabilities.json')), false, '未允许不写能力允许表');
  assert.equal(existsSync(join(h.dataRoot, 'capability-usage.json')), false, '未允许不写用量台账');

  // 只声明模型代理的模块同样默认阻断。
  const h2 = await capHarness(t, { network: false, model: true });
  const modelText = await runTool(h2, 'model', { prompt: '你好' });
  assert.match(modelText, /模块声明了模型代理能力：默认阻断/);
  assert.match(modelText, /未启动包代码/);
});

test('能力允许 RPC：参数校验、packId/hash 匹配、保存与撤销', async (t) => {
  const h = await capHarness(t, { model: true });
  const bad = async (args: unknown[], pattern: RegExp): Promise<void> => {
    await assert.rejects(invokePanel(h, 'setCapabilities', args), pattern);
  };
  await bad([], /只接受一个对象参数/);
  await bad([{}], /需要 allow 对象/);
  await bad([{ allow: { network: true } }], /无法确认当前包/);
  await bad([{ packId: PACK, hash: 'deadbeef', allow: { network: true } }], /无法确认当前包/);
  await bad([{ packId: PACK, hash: h.hash, allow: {} }], /只接受 network 与 model/);
  await bad([{ packId: PACK, hash: h.hash, allow: { network: true, extra: true } }], /只接受 network 与 model/);
  await bad([{ packId: PACK, hash: h.hash, allow: { network: 'yes' } }], /必须是布尔值/);
  await bad([{ packId: PACK, hash: h.hash, allow: { model: 1 } }], /必须是布尔值/);

  const allowed = (await invokePanel(h, 'setCapabilities', [
    { packId: PACK, hash: h.hash, allow: { network: true } },
  ])) as Awaited<ReturnType<typeof snapshot>> & { saved: boolean };
  assert.equal(allowed.saved, true);
  assert.equal(allowed.choice?.network, true);
  assert.equal(allowed.choice?.model, false, '未给的开关保持 false');
  assert.equal(allowed.choice?.needsPrompt, false);

  const file = join(h.dataRoot, 'capabilities.json');
  assert.equal(existsSync(file), true);
  // 信封形状：{ version, packs: { 包 id: 记录 }, mac }——顶层 mac 是签名，不让包 id 叫 mac 时冲突。
  const onDisk = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number;
    packs: Record<string, { hash: string; network: boolean; model: boolean }>;
    mac?: string;
  };
  assert.equal(onDisk.version, 1);
  assert.deepEqual(onDisk.packs[PACK], { hash: h.hash, network: true, model: false });
  assert.match(onDisk.mac ?? '', /^[0-9a-f]{64}$/);
  // 面板写入同步进基线：不触发「能力允许表被改」的异常。
  const baseline = (await invokePanel(h, 'baseline', [])) as {
    snapshot: { state: string; differences?: Array<{ item: string }> };
  };
  assert.equal(baseline.snapshot.state, 'ok');
  assert.equal(
    (baseline.snapshot.differences ?? []).some((diff) => diff.item === 'capabilities'),
    false,
  );

  // 给 model 开关：network 沿用旧值。
  const both = (await invokePanel(h, 'setCapabilities', [
    { packId: PACK, hash: h.hash, allow: { model: true } },
  ])) as Awaited<ReturnType<typeof snapshot>> & { saved: boolean };
  assert.equal(both.choice?.network, true);
  assert.equal(both.choice?.model, true);

  // 撤销联网：model 保持允许。
  const revoked = (await snapshot(h)).choice;
  assert.deepEqual(revoked, { network: true, model: true, needsPrompt: false, changed: false });
  const off = (await invokePanel(h, 'setCapabilities', [
    { packId: PACK, hash: h.hash, allow: { network: false } },
  ])) as Awaited<ReturnType<typeof snapshot>> & { saved: boolean };
  assert.equal(off.choice?.network, false);
  assert.equal(off.choice?.model, true);

  // 换内容哈希：旧允许作废，需重新询问；用错误哈希保存被拒。
  await assert.rejects(
    invokePanel(h, 'setCapabilities', [{ packId: PACK, hash: 'other-hash', allow: { network: true } }]),
    /无法确认当前包/,
  );
});

test('允许联网：主机清单内成功并计入回执与台账', async (t) => {
  const h = await capHarness(t, { network: true, grant: { network: true } });
  const text = await runTool(h, 'net', { url: 'https://api.example.com/data' });
  const payload = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    ok: boolean;
    status: number;
    okFlag: boolean;
    text: string;
    keys: string[];
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.status, 200);
  assert.equal(payload.okFlag, true);
  assert.equal(payload.text, 'ok:GET:https://api.example.com/data');
  assert.deepEqual(payload.keys.sort(), ['ok', 'status', 'text']);
  assert.match(text, /（联网 1 次）$/, '回执带联网用量摘要');
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0]?.url, 'https://api.example.com/data');
  assert.equal(h.fetchCalls[0]?.init.method, 'GET');

  // 用量台账落盘并反映到快照。
  const usage = JSON.parse(readFileSync(join(h.dataRoot, 'capability-usage.json'), 'utf8')) as {
    version: number;
    packs: Record<string, { networkCalls: number; modelCalls: number; modelRequestChars: number; modelResponseChars: number }>;
  };
  assert.equal(usage.version, 1);
  assert.equal(usage.packs[PACK]?.networkCalls, 1);
  assert.equal(usage.packs[PACK]?.modelCalls, 0);
  const snap = await snapshot(h);
  assert.equal(snap.usage.networkCalls, 1);

  // 端口只在允许后挂载：未声明的模型端口不出现在上下文里。
  const portsText = await runTool(h, 'ports');
  const ports = JSON.parse(portsText.slice(portsText.indexOf('{'), portsText.lastIndexOf('}') + 1)) as {
    keys: string[];
    hasNetwork: boolean;
    hasModel: boolean;
  };
  assert.equal(ports.hasNetwork, true);
  assert.equal(ports.hasModel, false);
  assert.deepEqual(ports.keys.sort(), ['args', 'data', 'network', 'panel', 'tool']);
});

test('联网守卫：主机清单、阻止名单、https、私网、重定向、超大响应与参数复核', async (t) => {
  const h = await capHarness(t, {
    network: true,
    grant: { network: true },
    networkBlocklist: 'blocked.example.com',
  });

  // 清单外主机：不解析也不发请求。
  let text = await runTool(h, 'net', { url: 'https://other.example.com/x' });
  assert.match(text, /ERR:联网被拒：主机不在允许清单里：other\.example\.com。/);
  assert.equal(h.fetchCalls.length, 0);

  // 内置阻止名单与用户追加的阻止名单（含子域）：先于请求拒绝。
  text = await runTool(h, 'net', { url: 'https://scam.invalid/a' });
  assert.match(text, /ERR:联网被拒：主机命中阻止名单：scam\.invalid。/);
  text = await runTool(h, 'net', { url: 'https://blocked.example.com/a' });
  assert.match(text, /ERR:联网被拒：主机命中阻止名单：blocked\.example\.com。/);
  text = await runTool(h, 'net', { url: 'https://sub.blocked.example.com/a' });
  assert.match(text, /ERR:联网被拒：主机命中阻止名单：sub\.blocked\.example\.com。/);
  assert.equal(h.fetchCalls.length, 0, '阻止名单命中不发请求');

  // 非 https。
  text = await runTool(h, 'net', { url: 'http://api.example.com/x' });
  assert.match(text, /ERR:联网被拒：只允许 https: 地址。/);
  assert.equal(h.fetchCalls.length, 0);

  // 解析到私网 / 回环：拒绝。
  text = await runTool(h, 'net', { url: 'https://private.example.com/x' });
  assert.match(text, /ERR:联网被拒：该域名解析到内网 \/ 本机地址（127\.0\.0\.1），已拒绝：private\.example\.com。/);
  assert.equal(h.fetchCalls.length, 0);

  // 重定向：3xx 不跟随，直接拒绝。
  text = await runTool(h, 'net', { url: 'https://redirect.example.com/x' });
  assert.match(text, /ERR:联网被拒：不允许重定向（302）/);
  assert.equal(h.fetchCalls.length, 1);

  // 响应超过 64 KiB：读完按字节拒绝。
  text = await runTool(h, 'net', { url: 'https://big.example.com/x' });
  assert.match(text, /ERR:联网被拒：响应 71680 字节，超过上限 65536，已丢弃。/);
  assert.equal(h.fetchCalls.length, 2);

  // 地址格式非法、参数非法：不发请求。
  text = await runTool(h, 'net', { url: 'not a url' });
  assert.match(text, /ERR:联网被拒：地址格式不正确。/);
  text = await runTool(h, 'net', { url: 'https://api.example.com/x', options: { cache: 'no' } });
  assert.match(text, /ERR:network\.fetch 不支持的选项：cache（只有 method \/ headers \/ body）/);
  text = await runTool(h, 'net', { url: 'https://api.example.com/x', options: { method: 'DELETE' } });
  assert.match(text, /ERR:network\.fetch 只支持 GET \/ POST，收到：DELETE/);
  text = await runTool(h, 'net', { url: 'https://api.example.com/x', options: { body: '{"a":1}' } });
  assert.match(text, /ERR:network\.fetch 只有 POST 可以带 body/);
  text = await runTool(h, 'net', {
    url: 'https://api.example.com/x',
    options: { headers: { Host: 'evil.example.com' } },
  });
  assert.match(text, /ERR:network\.fetch 不允许设置 header：Host/);
  text = await runTool(h, 'net', {
    url: 'https://api.example.com/x',
    options: { headers: { 'X-Ok': 'a\r\nb' } },
  });
  assert.match(text, /ERR:network\.fetch 的 header X-Ok 值不合法/);
  assert.equal(h.fetchCalls.length, 2, '参数非法时不得发请求');

  // POST 带 headers 与 body：原样交给端口。
  text = await runTool(h, 'net', {
    url: 'https://api.example.com/post',
    options: { method: 'post', headers: { 'X-Test': '1' }, body: '{"a":1}' },
  });
  assert.match(text, /"text":"ok:POST:https:\/\/api\.example\.com\/post"/, text);
  const last = h.fetchCalls[h.fetchCalls.length - 1];
  assert.equal(last?.init.method, 'POST');
  assert.equal(last?.init.body, '{"a":1}');
  assert.deepEqual(last?.init.headers, { 'X-Test': '1' });

  // 用量计数：阻止名单与参数校验不计，真正进入守卫的尝试才计（本次 4 次：redirect/big/POST 成功 + 非 https 未到守卫？）。
  // 断言口径：进入 handleNetwork 校验后、阻止名单检查之后才计数；参数非法与阻止名单命中不计。
  const usage = JSON.parse(readFileSync(join(h.dataRoot, 'capability-usage.json'), 'utf8')) as {
    packs: Record<string, { networkCalls: number }>;
  };
  // 计数尝试：other（清单外）、scam/blocked/sub（阻止名单不计）、http、private、redirect、big、3 个参数非法不计、Host/header 不计、POST。
  // 即：other(1) + http(1) + private(1) + redirect(1) + big(1) + POST(1) = 6；阻止名单与参数校验不计。
  assert.equal(usage.packs[PACK]?.networkCalls, 6);
  assert.match(text, /（联网 1 次）$/, '单次回执只计本次运行的调用');
});

test('模型代理：只走宿主 cognition、返回文本并计入回执与台账', async (t) => {
  const briefs: string[] = [];
  const cognition: CognitionHost = {
    request: async (req) => {
      briefs.push(req.brief);
      return { text: `答复:${req.brief}` };
    },
  };
  const h = await capHarness(t, { network: false, model: true, grant: { model: true }, cognition });
  const snap = await snapshot(h);
  assert.equal(snap.modelAvailable, true);
  assert.equal(snap.choice?.model, true);

  const text = await runTool(h, 'model', { prompt: '你好' });
  assert.match(text, /MODEL:答复:你好/);
  assert.match(text, /（模型调用 1 次（发送 2 字，返回 5 字））$/);
  assert.deepEqual(briefs, ['你好']);

  const usage = JSON.parse(readFileSync(join(h.dataRoot, 'capability-usage.json'), 'utf8')) as {
    packs: Record<string, { modelCalls: number; modelRequestChars: number; modelResponseChars: number }>;
  };
  assert.equal(usage.packs[PACK]?.modelCalls, 1);
  assert.equal(usage.packs[PACK]?.modelRequestChars, 2);
  assert.equal(usage.packs[PACK]?.modelResponseChars, 5);
  assert.equal((await snapshot(h)).usage.modelCalls, 1);
});

test('模型代理上限：每次运行最多 3 次、请求 4000 字、返回 8000 字；失败不重试', async (t) => {
  // 次数上限：3 次成功，第 4 次被拒且不调用宿主。
  const calls1: string[] = [];
  const h1 = await capHarness(t, {
    network: false,
    model: true,
    grant: { model: true },
    cognition: {
      request: async (req) => {
        calls1.push(req.brief);
        return { text: 'ok' };
      },
    },
  });
  const many = await runTool(h1, 'model_many', { prompts: ['a', 'b', 'c', 'd'] });
  assert.match(many, /模型调用次数超过上限（每次运行最多 3 次）/);
  assert.deepEqual(calls1, ['a', 'b', 'c'], '第 4 次不调用宿主模型');

  // 请求字数上限：单次超过 4000 直接拒绝；累计超过也拒绝。
  const calls2: string[] = [];
  const h2 = await capHarness(t, {
    network: false,
    model: true,
    grant: { model: true },
    cognition: {
      request: async (req) => {
        calls2.push(req.brief);
        return { text: 'ok' };
      },
    },
  });
  let text = await runTool(h2, 'model', { prompt: 'x'.repeat(4001) });
  assert.match(text, /ERR:模型请求字数超过上限（单次 4000 字\/次运行）/);
  assert.equal(calls2.length, 0);
  // 两次累计超过 4000 字：参数总字节仍在工具参数上限内（1900 + 2150 + JSON 外壳 ≤ 4096）。
  const over = await runTool(h2, 'model_many', {
    prompts: ['x'.repeat(1900), 'y'.repeat(2150)],
  });
  assert.match(over, /模型请求字数超过上限（每次运行最多 4000 字）/);
  assert.equal(calls2.length, 1, '第二次超出累计上限不调用宿主');

  // 返回字数上限：单次超过 8000 丢弃并报错。
  const h3 = await capHarness(t, {
    network: false,
    model: true,
    grant: { model: true },
    cognition: { request: async () => ({ text: 'r'.repeat(8001) }) },
  });
  text = await runTool(h3, 'model', { prompt: 'p' });
  assert.match(text, /ERR:模型返回字数超过上限（每次运行最多 8000 字）：本次返回已丢弃/);

  // 宿主 cognition 返回 error：报错且不重试（只调用一次）。
  const calls4: string[] = [];
  const h4 = await capHarness(t, {
    network: false,
    model: true,
    grant: { model: true },
    cognition: {
      request: async (req) => {
        calls4.push(req.brief);
        return { error: '上游不可用' };
      },
    },
  });
  text = await runTool(h4, 'model', { prompt: 'hello' });
  assert.match(text, /ERR:模型端口失败：上游不可用/);
  assert.equal(calls4.length, 1);
});

test('宿主未提供模型端口：允许已保存但 pack.run 预检确定失败、不启动', async (t) => {
  const h = await capHarness(t, { network: false, model: true, grant: { model: true } });
  const snap = await snapshot(h);
  assert.equal(snap.choice?.model, true, '允许可以保存');
  assert.equal(snap.modelAvailable, false);
  const text = await runTool(h, 'model', { prompt: '你好' });
  assert.match(text, /宿主未提供模型端口（host\.cognition 不可用）：未启动包代码/);
});

test('未声明能力：上下文没有 network / model 端口', async (t) => {
  const h = await capHarness(t, { network: false });
  const text = await runTool(h, 'ports');
  const payload = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    keys: string[];
    hasNetwork: boolean;
    hasModel: boolean;
  };
  assert.equal(payload.hasNetwork, false);
  assert.equal(payload.hasModel, false);
  assert.deepEqual(payload.keys.sort(), ['args', 'data', 'panel', 'tool']);
});

test('能力调用超时：结果未知、不交付输出', async (t) => {
  const h = await capHarness(t, {
    network: true,
    grant: { network: true },
    packCodeTimeoutMs: 150,
  });
  const text = await runTool(h, 'net', { url: 'https://slow.example.com/x' });
  assert.match(text, /结果未知/, text);
  assert.match(text, /超时（150ms）/, text);
});

test('subprocess 档：能力端口经行协议可用', async (t) => {
  const h = await capHarness(t, { network: true, grant: { network: true }, level: 'subprocess' });
  const text = await runTool(h, 'net', { url: 'https://api.example.com/sub' });
  assert.match(text, /"text":"ok:GET:https:\/\/api\.example\.com\/sub"/, text);
  assert.match(text, /（联网 1 次）$/);
  assert.equal(h.fetchCalls.length, 1);
});

test('端口运行时单测：超时、取消、未挂载、未知方法、用量计数', async () => {
  const hosts = [{ host: 'slow.example.com', purpose: '耗时' }];
  const slowFetch: FetchPort = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('port-aborted')), { once: true });
    });
  const usage: Array<{ networkCalls?: number }> = [];
  const runtime = createCapabilityPortRuntime({
    network: { hosts, fetch: slowFetch, resolve: async () => ['93.184.216.34'], blocklist: [] },
    networkTimeoutMs: 40,
    onUsage: (delta) => {
      usage.push(delta);
    },
  });
  assert.deepEqual(runtime.spec, { network: true, model: false, timers: false });

  const signal = new AbortController().signal;
  await assert.rejects(
    runtime.call('network', 'fetch', { url: 'https://slow.example.com/x' }, signal),
    /联网超时（40ms）/,
  );
  assert.deepEqual(usage, [{ networkCalls: 1 }], '超时也计入尝试');
  assert.equal(runtime.usage().networkCalls, 1);
  assert.equal(runtime.usage().modelCalls, 0);

  // 中止信号触发：报取消。
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runtime.call('network', 'fetch', { url: 'https://slow.example.com/x' }, controller.signal),
    /联网已取消（宿主中止）/,
  );

  // 未知方法与未挂载端口。
  await assert.rejects(runtime.call('network', 'post', {}, signal), /network 端口没有方法：post/);
  await assert.rejects(runtime.call('model', 'complete', { prompt: 'hi' }, signal), /模块未声明模型代理：model 端口未挂载/);

  // onUsage 抛错不影响调用结果。
  const okRuntime = createCapabilityPortRuntime({
    network: {
      hosts: [{ host: 'api.example.com', purpose: '成功' }],
      fetch: async () => ({ ok: true, status: 200, text: async () => 'done' }),
      resolve: async () => ['93.184.216.34'],
      blocklist: [],
    },
    onUsage: () => {
      throw new Error('台账写失败');
    },
  });
  const result = (await okRuntime.call(
    'network',
    'fetch',
    { url: 'https://api.example.com/x' },
    signal,
  )) as { status: number; ok: boolean; text: string };
  assert.deepEqual(result, { status: 200, ok: true, text: 'done' });
});

test('能力允许表：包 id 为 mac 不与签名元数据冲突', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-mac-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'host-secret' });
  const store = new CapabilityStore(dir, { integrity });
  store.choose('mac', 'h1', { network: true, model: true });
  const raw = JSON.parse(readFileSync(store.path, 'utf8')) as Record<string, unknown>;
  // 顶层 mac 仍是签名（64 位十六进制），包记录在 packs.mac 里，原样可读回。
  assert.match(String(raw['mac']), /^[0-9a-f]{64}$/);
  assert.deepEqual((raw['packs'] as Record<string, unknown>)['mac'], {
    hash: 'h1',
    network: true,
    model: true,
  });
  const again = new CapabilityStore(dir, { integrity }).lookup('mac', 'h1');
  assert.equal(again.network, true);
  assert.equal(again.model, true);
  assert.equal(again.needsPrompt, false);
});

test('撤销允许：同一运行内后续调用在宿主派发前被拒，不再发出请求', async () => {
  const allow = { network: true, model: true };
  let fetches = 0;
  let modelCalls = 0;
  const usage: Array<{ networkCalls?: number; modelCalls?: number }> = [];
  const runtime = createCapabilityPortRuntime({
    network: {
      hosts: [{ host: 'api.example.com', purpose: '成功' }],
      fetch: async () => {
        fetches += 1;
        return { ok: true, status: 200, text: async () => 'done' };
      },
      resolve: async () => ['93.184.216.34'],
      blocklist: [],
    },
    model: {
      cognition: () => ({
        request: async () => {
          modelCalls += 1;
          return { text: 'pong' };
        },
      }),
    },
    consent: (port) => allow[port],
    onUsage: (delta) => {
      usage.push(delta);
    },
  });
  const signal = new AbortController().signal;
  const first = (await runtime.call('network', 'fetch', { url: 'https://api.example.com/1' }, signal)) as {
    status: number;
  };
  assert.equal(first.status, 200);
  assert.equal(fetches, 1);
  const firstModel = await runtime.call('model', 'complete', { prompt: 'ping' }, signal);
  assert.equal(firstModel, 'pong');
  assert.equal(modelCalls, 1);

  // 运行中途撤销两项允许：第二次调用在派发前被拒，不计数、不发请求。
  allow.network = false;
  allow.model = false;
  await assert.rejects(
    runtime.call('network', 'fetch', { url: 'https://api.example.com/2' }, signal),
    /能力允许已被撤销：联网能力不再获准，未发出请求/,
  );
  await assert.rejects(
    runtime.call('model', 'complete', { prompt: 'again' }, signal),
    /能力允许已被撤销：模型代理能力不再获准，未发出请求/,
  );
  assert.equal(fetches, 1, '撤销后不得到达 fetch');
  assert.equal(modelCalls, 1, '撤销后不得到达宿主模型端口');
  // 用量通知共 3 次：联网 1 次、模型请求 1 次、模型返回 1 次；撤销后的两次被拒调用不计。
  assert.equal(usage.length, 3, '撤销后的调用不计用量');
  assert.deepEqual(runtime.usage(), {
    networkCalls: 1,
    modelCalls: 1,
    modelRequestChars: 4,
    modelResponseChars: 4,
  });
  assert.equal(runtime.usage().networkCalls, 1);
  assert.equal(runtime.usage().modelCalls, 1);
});

test('联网预算：同一调用内第 9 次联网在壳侧被拒（每包每次调用 8 次上限）', async (t) => {
  const h = await capHarness(t, { network: true, grant: { network: true } });
  const urls = Array.from({ length: 9 }, (_, i) => `https://api.example.com/n${i + 1}`);
  const text = await runTool(h, 'net_many', { urls });
  assert.match(text, /联网次数超过壳上限 8/, text);
  assert.equal(h.fetchCalls.length, 8, '超限的那一次不得到达端口');
});

test('回执用量摘要：正文截断仍为摘要预留位置，总码点数不超上限', () => {
  const long = 'x'.repeat(100);
  const withUsage = receiptTextWithUsage(long, '联网 3 次', 20);
  assert.ok(withUsage.endsWith('（联网 3 次）'), withUsage);
  assert.equal([...withUsage].length, 20);
  // 没有用量：只截正文。
  assert.equal(receiptTextWithUsage(long, undefined, 10), `${'x'.repeat(9)}…`);
  // 摘要本身超过上限：仍保留截断后的摘要，不退化成只有正文。
  const tiny = receiptTextWithUsage(long, '模型调用 1 次（发送 4 字，返回 5 字）', 6);
  assert.ok(tiny.startsWith('（模型调用'), tiny);
  assert.equal([...tiny].length, 6);
});

test('未知结果回执保留能力用量：模型调用后抛错仍带用量摘要', async (t) => {
  const cognition: CognitionHost = { request: async () => ({ text: 'pong' }) };
  const h = await capHarness(t, { network: false, model: true, grant: { model: true }, cognition });
  const text = await runTool(h, 'throw_after_model', { prompt: 'ping' });
  assert.match(text, /结果未知/, text);
  assert.match(text, /boom:pong/, text);
  assert.match(text, /模型调用 1 次（发送 4 字，返回 4 字）/, text);
});

test('能力允许表：配了签名密钥时，缺签名（missing）的允许表也按未允许处理', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-unsigned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 9), source: 'host-secret' });
  const store = new CapabilityStore(dir, { integrity });
  mkdirSync(join(dir, 'humanlike-remake'), { recursive: true });
  // 手写一份没有 mac 的「已允许」内容：验签 verdict = missing，不能当作用户的同意。
  writeFileSync(
    store.path,
    JSON.stringify({
      version: 1,
      packs: { 'unsigned-pack': { hash: 'h1', network: true, model: true } },
    }),
  );
  const lookup = store.lookup('unsigned-pack', 'h1');
  assert.equal(lookup.network, false);
  assert.equal(lookup.model, false);
  assert.equal(lookup.needsPrompt, true);

  // 正常经 store 写入的记录带签名，仍然有效。
  store.choose('signed-pack', 'h1', { network: true });
  const signed = store.lookup('signed-pack', 'h1');
  assert.equal(signed.network, true);
  assert.equal(signed.needsPrompt, false);
});
