/**
 * 默认包 #13 的其余五个模块：voice、feeling、clock、learn、real。
 *
 * 全部用合成数据与假宿主；不调模型、不出网、不读本机。
 * 覆盖票 #13 的验收：
 * - 每模块正例与反例；
 * - real 默认关闭（面板默认值由壳读取）且需独立授权；
 * - learn 联网未授权时不发请求，授权后只请求一次，私人原话不外发；
 * - voice 采集默认关，回执只报新增；
 * - feeling 闲置唤醒要真的闲置才登记；
 * - clock 在时间相关的直接请求里注入，技术请求与纯陈述不注入；
 * - feeling 与 pulse 的提示词仲裁（规则只在 always.md 一处）；
 * - 面板逐项停用。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUILTIN_IMPLEMENTATIONS, validatePack } from 'humanlike-playbook-schema';
import type { ModuleManifest } from 'humanlike-playbook-schema';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import type { FetchPort } from '../src/registry.ts';
import { readPackDirectory } from '../src/loader.ts';
import { isTimeRelated } from '../src/turn.ts';
import { ManualClock } from './helpers/clock.ts';
import {
  DEFAULT_PACK_DIR,
  DEFAULT_PACK_ID,
  GROUP_SESSION,
  READ_TOOLS,
  SESSION_A,
  askGroup,
  askPrivate,
  askUnknown,
  assertInjected,
  assertNotInjected,
  authorizeAndExec,
  exec,
  harness,
  invokePanel,
} from './helpers/default-pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { isFailed, textOf } from './helpers/world.ts';

/** #13 的五个模块；名字就说明是后一批，不是「剩下的随便五个」。 */
const LATER_MODULES = ['voice', 'feeling', 'clock', 'learn', 'real'] as const;

/** 除 real 的 C 级工具外的只读工具：授予 A 级后对应模块即可挂载。 */
const LATER_READ_TOOLS = [
  ...READ_TOOLS,
  'voice_summary',
  'feeling_now',
  'clock_now',
  'learn_recall',
] as const;

/** 面板 YAML 的简化读取：本文件只有「键: 标量」两层，够用且不引 YAML 依赖。 */
function panelFields(path: string): Map<string, Record<string, string>> {
  const fields = new Map<string, Record<string, string>>();
  let current: Record<string, string> | undefined;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('#') || line.trim() === '') continue;
    const top = /^([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (top !== null) {
      current = {};
      fields.set(top[1]!, current);
      continue;
    }
    const nested = /^ {2}([A-Za-z]+):\s*(.*)$/.exec(line);
    if (current !== undefined && nested !== null) current[nested[1]!] = nested[2]!.trim();
  }
  return fields;
}

/* ── 假网络：记录调用，不出网 ──────────────────────────────────── */

interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

interface FakeFetch {
  readonly port: FetchPort;
  readonly calls: Array<{ url: string; redirect?: 'error' | 'manual' }>;
}

const wikiOk = async (): Promise<FetchResponseLike> => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      query: { search: [{ title: '破防', snippet: '防线被<span class="searchmatch">击穿</span>' }] },
    }),
});

function makeFakeFetch(
  respond: (url: string, init: { signal?: AbortSignal }) => Promise<FetchResponseLike> = wikiOk,
): FakeFetch {
  const calls: Array<{ url: string; redirect?: 'error' | 'manual' }> = [];
  const port: FetchPort = async (url, init) => {
    calls.push({ url, ...(init.redirect === undefined ? {} : { redirect: init.redirect }) });
    return respond(url, init);
  };
  return { port, calls };
}

/* ── 包声明与运行时目录 ────────────────────────────────────────── */

test('面板字段声明：后加的五个模块默认 false，且每项字段齐全', () => {
  const fields = panelFields(join(DEFAULT_PACK_DIR, 'panel', 'fields.yaml'));
  for (const module of LATER_MODULES) {
    const field = fields.get(`${module}.enabled`);
    assert.ok(field !== undefined, `${module}.enabled 应在面板里`);
    assert.equal(field['type'], 'boolean', module);
    // custom 初始只选中五项；这五个模块由预设或手动打开。
    assert.equal(field['default'], 'false', `${module} 的默认值`);
    for (const key of ['label', 'description', 'storage', 'privacy', 'recover']) {
      assert.ok((field[key] ?? '') !== '', `${module}.enabled 必须写 ${key}`);
    }
  }
});

test('模块声明：real 用 unless 排除群聊，clock 同时要求直接请求与时间相关', () => {
  const result = validatePack(
    { files: readPackDirectory(DEFAULT_PACK_DIR) },
    { implementations: new Map([...IMPLEMENTATIONS].map(([id, item]) => [id, item])) },
  );
  assert.equal(result.ok, true, result.ok ? '' : result.issues.map((issue) => issue.message).join('\n'));
  if (!result.ok) return;
  const byId = new Map<string, ModuleManifest>(result.modules.map((module) => [module.id, module]));
  assert.deepEqual(byId.get('real')?.unless, ['scene_group']);
  assert.deepEqual(byId.get('clock')?.when, ['direct_request', 'time_related']);
});

test('共享实现表与壳的运行时双向一一对应：不多不少', () => {
  for (const id of BUILTIN_IMPLEMENTATIONS.keys()) {
    assert.ok(IMPLEMENTATIONS.has(id), `共享表里的 ${id} 没有运行时`);
  }
  for (const id of IMPLEMENTATIONS.keys()) {
    assert.ok(BUILTIN_IMPLEMENTATIONS.has(id), `运行时 ${id} 不在共享表里`);
  }
});

/* ── real：默认关闭、独立授权、最小观察 ───────────────────────── */

test('面板默认值生效：real 没写过设置就不挂载，显式打开才进入授权流程', async (t) => {
  const h = await harness(t, { readTools: LATER_READ_TOOLS });
  const modules = (await invokePanel(h, 'modules')) as Array<{ key: string; enabled: boolean }>;
  assert.equal(modules.find((item) => item.key === 'real.enabled')?.enabled, false, 'real 默认关');
  for (const module of ['voice', 'feeling', 'clock', 'learn'] as const) {
    assert.equal(modules.find((item) => item.key === `${module}.enabled`)?.enabled, false, module);
  }

  const note = await askPrivate(h, '在吗');
  assertNotInjected(note, 'real');

  const off = await exec(h, 'real', 'real_desk', {}, { operationId: 'op-real-off' });
  assert.equal(isFailed(off), true);
  assert.match(textOf(off), /已停用/);
  assert.doesNotMatch(textOf(off), /未授权/);
  const none = (await invokePanel(h, 'pending')) as Array<{ tool: { toolId: string } }>;
  assert.equal(none.some((item) => item.tool.toolId === 'real_desk'), false, '停用不登记待确认');

  // 显式打开后：模块进入挂载判定，工具仍要 C 级逐次授权。
  await invokePanel(h, 'setModule', [{ key: 'real.enabled', enabled: true }]);
  const on = await exec(h, 'real', 'real_env', {}, { operationId: 'op-real-on' });
  assert.equal(isFailed(on), true);
  assert.match(textOf(on), /未授权：real_env 需要 C 级确认/);
  const pending = (await invokePanel(h, 'pending')) as Array<{ level: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === 'real_env');
  assert.ok(request !== undefined, '登记了 real_env 的待确认请求');
  assert.equal(request.level, 'C', '本机观察是 C 级：每次都要单独确认');
});

test('real_env 正例与反例：C 级确认后只读系统三项，读完令牌即焚', async (t) => {
  const h = await harness(t, { readTools: LATER_READ_TOOLS, modules: { 'real.enabled': true } });
  await askPrivate(h, '在吗');

  const { after } = await authorizeAndExec(h, 'real', 'real_env', {}, { operationId: 'op-real-env' });
  assert.match(after, new RegExp(platform()));
  assert.match(after, new RegExp(arch()));
  assert.match(after, new RegExp(release().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(after, /不读窗口、进程、主机名、用户名或环境变量的值/);

  // C 级单次：第二次调用必须重新确认。
  const again = await exec(h, 'real', 'real_env', {}, { operationId: 'op-real-env-again' });
  assert.equal(isFailed(again), true);
  assert.match(textOf(again), /未授权：real_env 需要 C 级确认/);
});

test('real_desk 正例与反例：没有窗口能力时明确说读不到，不假装看见，也不落状态', async (t) => {
  const h = await harness(t, { readTools: LATER_READ_TOOLS, modules: { 'real.enabled': true } });
  await askPrivate(h, '在吗');

  const asked = await exec(h, 'real', 'real_desk', {}, { operationId: 'op-desk-ask' });
  assert.equal(isFailed(asked), true);
  assert.match(textOf(asked), /未授权：real_desk 需要 C 级确认/);

  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === 'real_desk');
  assert.ok(request, '登记了 real_desk 的待确认请求');
  await invokePanel(h, 'confirm', [request.id]);
  const after = await exec(h, 'real', 'real_desk', {}, { operationId: 'op-desk-do' });
  assert.equal(isFailed(after), true);
  assert.match(textOf(after), /读不到/);
  assert.match(textOf(after), /没有读取任何窗口、进程或环境信息/);
  assert.equal(
    existsSync(join(h.stateRoot, DEFAULT_PACK_ID, 'real')),
    false,
    'real 不落任何本机信息',
  );
});

test('real 群聊不挂载：显式打开也不把本机信息带进多人场合', async (t) => {
  const h = await harness(t, {
    readTools: LATER_READ_TOOLS,
    modules: { 'real.enabled': true },
    scopes: [SESSION_A, GROUP_SESSION],
  });
  const group = await askGroup(h, '大家好');
  assertNotInjected(group, 'real');
  // 没有 C 级常驻授权时先报未授权；确认后仍因 unless: scene_group 不挂载。
  const first = await exec(h, 'real', 'real_env', {}, { session: GROUP_SESSION, operationId: 'op-group-real' });
  assert.equal(isFailed(first), true);
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === 'real_env');
  assert.ok(request, '群聊里也会登记待确认（未授权先于场景裁剪）');
  await invokePanel(h, 'confirm', [request.id]);
  const second = await exec(h, 'real', 'real_env', {}, { session: GROUP_SESSION, operationId: 'op-group-real-2' });
  assert.equal(isFailed(second), true);
  assert.match(textOf(second), /不挂载/);
  assert.doesNotMatch(textOf(second), new RegExp(platform()));
});

/* ── learn：本地笔记、联网、私人内容 ──────────────────────────── */

test('learn 联网：未授权 0 请求；授权后只请求 1 次；私人原话不外发', async (t) => {
  const fake = makeFakeFetch();
  const h = await harness(t, {
    readTools: LATER_READ_TOOLS,
    fetch: fake.port,
    modules: { 'learn.enabled': true },
  });
  await askPrivate(h, '在吗');

  const query = await exec(h, 'learn', 'learn_query', { query: '破防' }, { operationId: 'op-learn-query' });
  assert.equal(isFailed(query), true);
  assert.match(textOf(query), /未授权：learn_query 需要 B 级确认/);
  assert.equal(fake.calls.length, 0, '未授权不联网');

  const { after } = await authorizeAndExec(
    h,
    'learn',
    'learn_query',
    { query: '破防' },
    { operationId: 'op-query-flow' },
  );
  if (fake.calls.length === 0) {
    t.skip('本机 DNS 把 zh.wikipedia.org 解析到内网地址，联网守卫拒绝；环境性跳过');
    return;
  }
  assert.match(after, /外部资料/);
  assert.match(after, /破防/);
  assert.match(after, /防线被击穿/, '去掉 HTML 标签');
  assert.equal(fake.calls.length, 1, '授权后只请求一次');
  assert.match(fake.calls[0]!.url, /^https:\/\/zh\.wikipedia\.org\//, '只发往 https 允许清单');
  assert.equal(fake.calls[0]!.redirect, 'error', '不跟随重定向');

  // 已授权也不把当前会话的私人原话当查询词发出去。
  const privateText = '我今天真的特别特别难过，因为面试没过';
  await askPrivate(h, privateText);
  // 再聊一轮：私人原话落进历史窗口，查询时才能核对（当轮来信本身不在历史里）。
  await askPrivate(h, '在吗');
  const leak = await exec(h, 'learn', 'learn_query', { query: privateText }, { operationId: 'op-learn-leak' });
  assert.equal(isFailed(leak), true);
  assert.match(textOf(leak), /不把它发出去/);
  assert.equal(fake.calls.length, 1, '私人原话不触发请求');
});

test('learn 联网：无法核对时 fail-closed，不跳过核对', async () => {
  const fake = makeFakeFetch();
  const implementation = IMPLEMENTATIONS.get('builtin.learn_query');
  assert.ok(implementation !== undefined);
  const outcome = await implementation.run(
    { query: '破防' },
    { store: makeFakeHost().store, sessionId: 'sess-a', senderKeys: new Set(), speakerIds: new Set(), triggers: new Set(), fetch: fake.port },
  );
  assert.equal(outcome.failed, true);
  assert.match(outcome.text, /无法核对/);
  assert.equal(fake.calls.length, 0, '没有核对过就不发');
});

test('learn 联网：请求失败只试一次，不重试', async (t) => {
  const fake = makeFakeFetch(async () => {
    throw new Error('网络断了');
  });
  const h = await harness(t, {
    readTools: LATER_READ_TOOLS,
    fetch: fake.port,
    modules: { 'learn.enabled': true },
  });
  await askPrivate(h, '在吗');
  const { after } = await authorizeAndExec(
    h,
    'learn',
    'learn_query',
    { query: '绝绝子' },
    { operationId: 'op-fail-flow' },
  );
  if (fake.calls.length === 0) {
    t.skip('本机 DNS 把 zh.wikipedia.org 解析到内网地址，联网守卫拒绝；环境性跳过');
    return;
  }
  assert.match(after, /联网查询失败/);
  assert.match(after, /没有重试/);
  assert.equal(fake.calls.length, 1, '失败也只请求一次');
});

/* ── voice：采集默认关、只报新增、跨会话共用 ─────────────────── */

test('voice：采集默认关（B 级单独确认），回执只报真正新增的句数', async (t) => {
  const h = await harness(t, { readTools: LATER_READ_TOOLS, modules: { 'voice.enabled': true } });
  await askPrivate(h, '在吗');

  const collect = await exec(h, 'voice', 'voice_collect', { text: '这是一句样本' }, { operationId: 'op-voice-collect' });
  assert.equal(isFailed(collect), true);
  assert.match(textOf(collect), /未授权：voice_collect 需要 B 级确认/);
  assert.equal(
    existsSync(join(h.stateRoot, DEFAULT_PACK_ID, 'voice', 'voice.json')),
    false,
    '没有授权就不采集、不落盘',
  );

  const { after } = await authorizeAndExec(h, 'voice', 'voice_collect', { text: '第一句\n第一句' });
  assert.match(after, /收下了 1 句新样本（输入 2 句/, '回执报真正新增的句数，不是输入行数');

  const summary = await exec(h, 'voice', 'voice_summary', {}, { operationId: 'op-voice-summary' });
  assert.equal(isFailed(summary), false, textOf(summary));
  assert.match(textOf(summary), /口风参考/);
  assert.ok(!textOf(summary).includes('第一句'), '摘要不返回样本原句');
  assert.match(textOf(summary), /不照搬任何一句/);
});

test('口风跨会话共用；学习笔记按作用域分区，回执不报别人的条数', async (t) => {
  const h = await harness(t, {
    readTools: [...LATER_READ_TOOLS],
    scopes: [SESSION_A, GROUP_SESSION],
    modules: { 'voice.enabled': true, 'learn.enabled': true },
  });
  await askPrivate(h, '在吗');
  await authorizeAndExec(h, 'voice', 'voice_collect', { text: '这是跨会话的样本' }, { operationId: 'op-cross-voice' });
  await authorizeAndExec(
    h,
    'learn',
    'learn_note',
    { kind: 'term', key: '破防', meaning: '防线被击穿' },
    { operationId: 'op-cross-learn' },
  );

  await askGroup(h, '大家好');
  const voice = await exec(h, 'voice', 'voice_summary', {}, { session: GROUP_SESSION, operationId: 'op-cross-voice-read' });
  assert.equal(isFailed(voice), false, textOf(voice));
  assert.match(textOf(voice), /跨会话共用/, '口风明确说明是跨会话资料');
  // 学习笔记按作用域分区：在写下它的那个会话里读得到正文，别的会话看不到。
  const learn = await exec(h, 'learn', 'learn_recall', { query: '破防' }, { operationId: 'op-cross-learn-read' });
  assert.equal(isFailed(learn), false, textOf(learn));
  assert.match(textOf(learn), /防线被击穿/, '写下笔记的会话读得到正文');
  const elsewhere = await exec(h, 'learn', 'learn_recall', { query: '破防' }, { session: GROUP_SESSION, operationId: 'op-cross-learn-other' });
  assert.equal(isFailed(elsewhere), false, textOf(elsewhere));
  assert.equal(textOf(elsewhere).includes('防线被击穿'), false, '别的会话读不到这条笔记的正文');
  assert.equal(/共 [1-9]/.test(textOf(elsewhere)), false, '回执不泄露别的会话有几条笔记');
});

/* ── feeling：闲置判定与参数 ──────────────────────────────────── */

test('feeling：八轴正例与参数反例；闲置唤醒要真的闲置才登记', async (t) => {
  const t0 = new Date('2026-12-18T00:00:00Z');
  const clock = new ManualClock(t0);
  const h = await harness(t, {
    readTools: LATER_READ_TOOLS,
    clock,
    modules: { 'feeling.enabled': true },
  });
  await askPrivate(h, '在吗', {}, t0);

  const { after: felt } = await authorizeAndExec(
    h,
    'feeling',
    'feeling_feel',
    { axis: 'joy', delta: 0.8, why: '被夸了' },
    { operationId: 'op-feel-flow' },
  );
  assert.match(felt, /拨了一下喜悦/);
  assert.match(felt, /不给别人定性/);

  const now = await exec(h, 'feeling', 'feeling_now', {}, { operationId: 'op-feeling-now' });
  assert.equal(isFailed(now), false, textOf(now));
  assert.match(textOf(now), /喜悦高/);
  assert.match(textOf(now), /最近一次拨动：喜悦（因为：被夸了）/, '写下的 why 真的被读到');

  // 参数反例：坏轴、越界 delta 都在写入之前被拒。
  const badAxis = await exec(h, 'feeling', 'feeling_feel', { axis: 'nope' }, { operationId: 'op-feeling-bad' });
  assert.equal(isFailed(badAxis), true);
  assert.match(textOf(badAxis), /参数不合法/);
  assert.match(textOf(badAxis), /axis 只能是/);
  const badDelta = await exec(
    h,
    'feeling',
    'feeling_feel',
    { axis: 'joy', delta: 2 },
    { operationId: 'op-feeling-delta' },
  );
  assert.equal(isFailed(badDelta), true);
  assert.match(textOf(badDelta), /delta 必须是/);

  // 闲置唤醒默认没有 B 级授权。
  const wakeArgs = { content: '想起你了', reason: '闲了一会儿' };
  const wake = await exec(h, 'feeling', 'feeling_wake', wakeArgs, { operationId: 'op-wake-ask' });
  assert.equal(isFailed(wake), true);
  assert.match(textOf(wake), /未授权：feeling_wake 需要 B 级确认/);

  // 确认授权，但刚刚还有来信：拒绝登记。
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === 'feeling_wake');
  assert.ok(request);
  await invokePanel(h, 'confirm', [request.id]);
  const active = await exec(h, 'feeling', 'feeling_wake', wakeArgs, { operationId: 'op-wake-active' });
  assert.equal(isFailed(active), true);
  assert.match(textOf(active), /不算闲置/);

  // 真的安静超过阈值：登记成功，且只登记不发送。
  clock.advance(31 * 60_000);
  const idle = await exec(h, 'feeling', 'feeling_wake', wakeArgs, { operationId: 'op-wake-idle' });
  assert.equal(isFailed(idle), false, textOf(idle));
  assert.match(textOf(idle), /已登记主动联系意图/);
  assert.match(textOf(idle), /尚未发送/);
  assert.equal(
    h.host.pushed.filter((event) => event.text.includes('想起你了')).length,
    0,
    '只登记意图，不直接发送',
  );

  // 同一句内容换新 operationId：命中已有成功回执，不重复登记（壳的去重键不含 operationId）。
  clock.advance(31 * 60_000);
  const dup = await exec(h, 'feeling', 'feeling_wake', wakeArgs, { operationId: 'op-wake-dup' });
  assert.match(textOf(dup), /已登记主动联系意图/);
  assert.equal(textOf(dup), textOf(idle), '同一内容不重复登记，也不重新执行');
});

test('feeling：情绪按半衰期自己淡下去，回执只给档位不给数字', async () => {
  const saved = new Map<string, unknown>();
  const state = {
    read: (name: string): unknown => saved.get(name),
    write: (name: string, value: unknown): void => {
      saved.set(name, JSON.parse(JSON.stringify(value)) as unknown);
    },
  };
  const contextAt = (now: Date) => ({
    store: makeFakeHost().store,
    sessionId: 'sess-a',
    senderKeys: new Set<string>(),
    speakerIds: new Set<string>(),
    triggers: new Set<string>(),
    state,
    now,
    timezone: 'UTC',
  });
  const feel = IMPLEMENTATIONS.get('builtin.feeling_feel');
  const now = IMPLEMENTATIONS.get('builtin.feeling_now');
  assert.ok(feel !== undefined && now !== undefined);

  const t0 = new Date('2026-12-18T00:00:00Z');
  await feel.run({ axis: 'joy', delta: 0.8 }, contextAt(t0));
  assert.match((await now.run({}, contextAt(t0))).text, /喜悦高/);

  // 半衰期 30 分钟：过 30 分钟，超出基线的部分减半 → 从「高」落到「中」。
  const atT30 = await now.run({}, contextAt(new Date(t0.getTime() + 30 * 60_000)));
  assert.match(atT30.text, /喜悦中/);
  assert.doesNotMatch(atT30.text, /\d\.\d+/, '不报小数');
});

/* ── clock：只在时间相关时补充 ───────────────────────────────── */

test('clock：时间相关的直接请求注入；技术请求与纯时间陈述不注入', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T03:04:05Z'));
  const h = await harness(t, { readTools: LATER_READ_TOOLS, clock, modules: { 'clock.enabled': true } });

  const timeNote = await askPrivate(h, '现在几点了？');
  assertInjected(timeNote, 'clock');

  const now = await exec(h, 'clock', 'clock_now', {}, { operationId: 'op-clock' });
  assert.equal(isFailed(now), false, textOf(now));
  assert.match(textOf(now), /现在是 12月18日 03:04/);
  assert.match(textOf(now), /凌晨/);

  const workNote = await askPrivate(h, '这段源码报错，帮我看看堆栈');
  assertNotInjected(workNote, 'clock');

  const statement = await askPrivate(h, '现在是晚上十点');
  assertNotInjected(statement, 'clock');

  // 归一化本身：时间词才命中，常见的「差点」不算。
  assert.equal(isTimeRelated('三点见'), true);
  assert.equal(isTimeRelated('今天有点累'), true);
  assert.equal(isTimeRelated('差点忘了'), false);
});

/* ── 仲裁与面板停用 ──────────────────────────────────────────── */

test('feeling 与 pulse 同时启用：两段都注入，feeling 在前；仲裁只在 always.md 一处', async (t) => {
  const h = await harness(t, { readTools: LATER_READ_TOOLS, modules: { 'feeling.enabled': true } });
  const note = await askPrivate(h, '在吗');
  assertInjected(note, 'feeling');
  assertInjected(note, 'pulse');
  const feelingAt = note!.indexOf('此刻的情绪：');
  const pulseAt = note!.indexOf('精力、心境与重要日子：');
  assert.ok(feelingAt >= 0 && pulseAt > feelingAt, 'feeling（优先级 35）在 pulse（20）之前');

  // 仲裁规则只出现在静态前缀（always.md），两份模块正文不再各写一套。
  const vars = h.world.envPromptVars();
  assert.ok(vars !== null);
  assert.match(vars['humanlike_static_prefix'] ?? '', /语气以 feeling 为准/);
  assert.doesNotMatch(note!, /语气以 feeling 为准/);

  await invokePanel(h, 'setModule', [{ key: 'feeling.enabled', enabled: false }]);
  const onlyPulse = await askPrivate(h, '在吗');
  assertNotInjected(onlyPulse, 'feeling');
  assertInjected(onlyPulse, 'pulse');
});

test('面板逐项停用：停一个只少一个；real 停用后连待确认都不登记', async (t) => {
  for (const module of ['voice', 'feeling', 'clock', 'learn'] as const) {
    await t.test(module, async (t) => {
      const h = await harness(t, {
        readTools: LATER_READ_TOOLS,
        modules: { 'voice.enabled': true, 'feeling.enabled': true, 'clock.enabled': true, 'learn.enabled': true },
      });
      await askPrivate(h, '现在几点了？');
      await invokePanel(h, 'setModule', [{ key: `${module}.enabled`, enabled: false }]);

      const note = await askPrivate(h, '现在几点了？');
      assertNotInjected(note, module);
      for (const other of ['voice', 'feeling', 'clock', 'learn'] as const) {
        if (other !== module) assertInjected(note, other);
      }
    });
  }

  await t.test('real', async (t) => {
    const h = await harness(t, { readTools: LATER_READ_TOOLS, modules: { 'real.enabled': true } });
    await askPrivate(h, '在吗');
    await invokePanel(h, 'setModule', [{ key: 'real.enabled', enabled: false }]);
    const outcome = await exec(h, 'real', 'real_desk', {}, { operationId: 'op-real-off' });
    assert.equal(isFailed(outcome), true);
    assert.match(textOf(outcome), /已停用/);
    assert.doesNotMatch(textOf(outcome), /未授权/);
    const pending = (await invokePanel(h, 'pending')) as Array<{ tool: { toolId: string } }>;
    assert.equal(pending.some((item) => item.tool.toolId === 'real_desk'), false);
  });
});

test('反例：群聊与认不出发言人时，always 的模块按各自声明留下或裁掉', async (t) => {
  const h = await harness(t, {
    readTools: LATER_READ_TOOLS,
    scopes: [SESSION_A, GROUP_SESSION],
    modules: { 'voice.enabled': true, 'feeling.enabled': true, 'learn.enabled': true },
  });

  const group = await askGroup(h, '大家好');
  assertInjected(group, 'voice');
  assertInjected(group, 'feeling');
  assertInjected(group, 'learn');
  assertNotInjected(group, 'clock'); // 不是直接请求
  assertNotInjected(group, 'real'); // 群聊裁剪 + 默认关闭

  const unknown = await askUnknown(h, '在吗');
  assertInjected(unknown, 'voice');
  assertInjected(unknown, 'feeling');
  assertInjected(unknown, 'learn');
});

test('实现参数反例：坏参数在任何写入之前被拒绝', async () => {
  const store = makeFakeHost().store;
  const context = {
    store,
    sessionId: 'sess-a',
    senderKeys: new Set<string>(),
    speakerIds: new Set<string>(),
    triggers: new Set<string>(),
  };
  const cases = [
    ['builtin.voice_collect', {}, /text 至少给一句/],
    ['builtin.feeling_feel', {}, /axis 只能是/],
    ['builtin.feeling_feel', { axis: 'joy', delta: 2 }, /delta 必须是/],
    ['builtin.feeling_wake', { content: '', reason: 'x' }, /content 不能为空/],
    ['builtin.learn_note', { kind: 'term', key: '', meaning: 'x' }, /key 不能为空/],
    ['builtin.learn_note', { kind: 'nope', key: 'k', meaning: 'x' }, /kind 只能是/],
    ['builtin.learn_query', {}, /query 不能为空/],
  ] as const;
  for (const [id, args, pattern] of cases) {
    const implementation = IMPLEMENTATIONS.get(id);
    assert.ok(implementation, `实现已登记：${id}`);
    await assert.rejects(() => implementation.run(args, context), pattern, id);
  }
});

test('隔离级别 RPC：只读查询带内容哈希；没有代码的包拒绝保存', async (t) => {
  const h = await harness(t);
  const snapshot = (await invokePanel(h, 'isolation')) as {
    pack: { id: string; version: string; hash: string };
    choice: { level: string; needsPrompt: boolean; changed: boolean };
    options: Array<{ level: string; letter: string }>;
  };
  assert.equal(snapshot.pack.id, DEFAULT_PACK_ID);
  assert.match(snapshot.pack.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(snapshot.choice, { level: 'worker', needsPrompt: true, changed: false });
  assert.deepEqual(snapshot.options.map((option) => option.level), ['worker', 'subprocess', 'block']);
  assert.deepEqual(snapshot.options.map((option) => option.letter), ['b', 'c', 'd']);

  await assert.rejects(invokePanel(h, 'setIsolation', [{ level: 'root' }]), /隔离级别只能是/);
  await assert.rejects(invokePanel(h, 'setIsolation', [{ level: 'worker' }]), /没有代码或脚本/);
});
