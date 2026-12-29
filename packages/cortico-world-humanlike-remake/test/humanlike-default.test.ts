/**
 * 默认包 humanlike-default 的壳内测试：十六个模块的挂载、正文通道、逐项停用与状态档案。
 * 全部用合成数据与假宿主；不调模型、不出网、不读本机。
 *
 * 覆盖票 #12 的验收：
 * - custom 初始选中五项；
 * - 每模块正例 + 反例（命中注入、未命中不注入）；
 * - 面板可逐项停用；
 * - 群聊/私聊/工作场景的裁剪；
 * - 有状态模块重启后状态还在、卸载不删档。
 * #13 的其余五个模块（voice、feeling、clock、learn、real）见 humanlike-default-rest.test.ts。
 * #117 起 memory / social / emotion / corpus / humanizer 五个家族模块并入默认包（共 16 个）。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { validatePack } from 'humanlike-playbook-schema';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { AuthorizationLedger, HumanlikeRemakeWorld, loadPack, moduleSwitchKey, sessionScope } from '../src/index.ts';
import { readPackDirectory } from '../src/loader.ts';
import { IMPLEMENTATION_INFOS, IMPLEMENTATIONS } from '../src/registry.ts';
import { stableJson } from '../src/util.ts';
import { ManualClock } from './helpers/clock.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { seedGrant } from './helpers/grants.ts';
import {
  DEFAULT_PACK_DIR,
  DEFAULT_PACK_ID,
  DEFAULT_PACK_VERSION,
  GROUP_SENDER,
  GROUP_SESSION,
  MODULE_MARKERS,
  READ_TOOLS,
  SENDER_A,
  SESSION_A,
  askGroup,
  askPrivate,
  askUnknown,
  assertInjected,
  assertNotInjected,
  authorizeAndExec,
  emptyPackageDir,
  exec,
  harness,
  invokePanel,
} from './helpers/default-pack.ts';
import { tempDir } from './helpers/pack.ts';
import { PACKAGE_DIR, callList, isFailed, pushIncoming, textOf } from './helpers/world.ts';

const MODULES = ['affinity', 'life', 'together', 'mind', 'pulse'] as const;
/** #13 的五个模块：与 custom 初始五项并列在同一个包里。 */
const LATER_MODULES = ['voice', 'feeling', 'clock', 'learn', 'real'] as const;
/** #37 的零工具提示模块：只走群聊当轮附注，没有工具可授权。 */
const HINT_MODULES = ['group'] as const;
/** #117 并入默认包的五个家族模块（memory/social/emotion 默认开，corpus/humanizer 默认关）。 */
const FAMILY_MODULES = ['memory', 'social', 'emotion', 'corpus', 'humanizer'] as const;
const ALL_MODULES = [...MODULES, ...LATER_MODULES, ...HINT_MODULES, ...FAMILY_MODULES] as const;
/** 零工具模块：group 与 humanizer（#117 并包后 humanizer 仍为纯提示词模块）。 */
const ZERO_TOOL_MODULES: ReadonlySet<string> = new Set(['group', 'humanizer']);

test('默认包通过共享校验器：十六个模块、面板与测试文件都合规', () => {
  const files = readPackDirectory(DEFAULT_PACK_DIR);
  const result = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(
    result.ok,
    true,
    result.ok ? '' : result.issues.map((issue) => `${issue.code} ${issue.message}`).join('\n'),
  );
  if (!result.ok) return;
  assert.equal(result.playbook.id, DEFAULT_PACK_ID);
  assert.equal(result.playbook.version, DEFAULT_PACK_VERSION);
  assert.equal(result.playbook.panel, 'panel/fields.yaml');
  assert.equal(result.playbook.tests, 'tests/cases.yaml');
  assert.equal(result.playbook.always, 'always.md');
  assert.deepEqual(result.modules.map((module) => module.id).sort(), [...ALL_MODULES].sort());
  for (const module of result.modules) {
    assert.equal(module.enabledBy, `${module.id}.enabled`, `${module.id} 的面板键`);
    assert.ok(module.inject.includes('turn_event'), `${module.id} 至少走当轮附注`);
    // group / humanizer 是纯提示模块：零工具，只提供当轮附注。
    if (ZERO_TOOL_MODULES.has(module.id)) assert.deepEqual(module.tools, []);
    else assert.ok(module.tools.length > 0, `${module.id} 至少绑定一个预审实现`);
  }
});

test('custom 初始选中五项：默认设置下五个模块全部挂载，正文进当轮附注', async (t) => {
  const h = await harness(t);
  const note = await askPrivate(h, '在吗');
  for (const module of MODULES) assertInjected(note, module);
  // 基础语感走静态前缀，不混进当轮附注。
  assert.ok(!note!.includes('先看是谁在对谁说话'));
  const vars = h.world.envPromptVars();
  assert.ok(vars !== null);
  assert.match(vars['humanlike_static_prefix'] ?? '', /先看是谁在对谁说话/);
});

test('每模块正例与反例：命中注入、未命中不注入', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });

  // 正例：私聊、发言人可认 → 五项都在。
  const privateNote = await askPrivate(h, '今天好累');
  for (const module of MODULES) assertInjected(privateNote, module);

  // 反例（affinity/together）：认不出发言人 → 依赖 speaker_known 的模块不挂载。
  const unknownNote = await askUnknown(h, '今天好累');
  assertNotInjected(unknownNote, 'affinity');
  assertNotInjected(unknownNote, 'together');
  assertInjected(unknownNote, 'life');
  assertInjected(unknownNote, 'mind');
  assertInjected(unknownNote, 'pulse');

  // 反例（together/mind/pulse）：群聊裁剪；affinity/life 照常；group 只在群里出现。
  const groupNote = await askGroup(h, '大家谁知道这个怎么弄？');
  assertNotInjected(groupNote, 'together');
  assertNotInjected(groupNote, 'mind');
  assertNotInjected(groupNote, 'pulse');
  assertInjected(groupNote, 'affinity');
  assertInjected(groupNote, 'life');
  assertInjected(groupNote, 'group');
  assertNotInjected(privateNote, 'group');

  // 反例（pulse）：工作/技术场景裁剪；其余照常。
  const workNote = await askPrivate(h, '这段源码报错，帮我看看堆栈');
  assertNotInjected(workNote, 'pulse');
  for (const module of ['affinity', 'life', 'together', 'mind'] as const) assertInjected(workNote, module);
});

test('面板可逐项停用：停一个只少一个，重新启用即恢复', async (t) => {
  for (const module of MODULES) {
    await t.test(module, async (t) => {
      const h = await harness(t);
      await invokePanel(h, 'setModule', [{ key: `${module}.enabled`, enabled: false }]);

      const note = await askPrivate(h, '在吗');
      assertNotInjected(note, module);
      for (const other of MODULES) {
        if (other !== module) assertInjected(note, other);
      }
      const saved = JSON.parse(readFileSync(h.settingsPath, 'utf8')) as {
        modules?: Record<string, boolean>;
      };
      assert.equal(
        saved.modules?.[moduleSwitchKey(DEFAULT_PACK_ID, `${module}.enabled`)],
        false,
        '停用写进壳设置文件（键含包 id）',
      );

      await invokePanel(h, 'setModule', [{ key: `${module}.enabled`, enabled: true }]);
      const restored = await askPrivate(h, '在吗');
      assertInjected(restored, module);
    });
  }
});

test('工具回执通道：exec 返回模块正文与实际结果', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const outcome = await exec(h, 'affinity', 'affinity_lookup', { person: 'u-a' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /交情：/, 'tool_receipt 通道带模块正文');
  assert.match(textOf(outcome), /还没有 u-a 的交情记录/, '并附上真实查询结果，不编造');
});

test('有状态模块：重启后状态还在，卸载不删档（前五个与 voice/feeling/learn）', async (t) => {
  const h = await harness(t, {
    readTools: [...READ_TOOLS, 'voice_summary', 'feeling_now', 'learn_recall'],
    // custom 初始只开五项；本用例要覆盖后加的模块，逐项显式打开。
    modules: { 'voice.enabled': true, 'feeling.enabled': true, 'learn.enabled': true },
  });
  await askPrivate(h, '在吗');

  const writes = [
    ['affinity', 'affinity_update', { person: 'u-a', delta: 5, callAs: '小 A' }, '记下了：u-a'],
    ['life', 'life_update', { activity: '在赶工', mood: '专注', energy: 0.3 }, '改好了'],
    ['together', 'together_note', { text: '一起修好了测试', thread: true }, '记下了'],
    ['mind', 'mind_register', { text: '明天问面试结果', why: '她紧张' }, '记好了 [m1]'],
    ['pulse', 'pulse_update', { mood: '开心', reason: '被夸了' }, '记下心境'],
    ['voice', 'voice_collect', { text: '这句是跨重启的样本' }, '收下了 1 句新样本'],
    ['feeling', 'feeling_feel', { axis: 'joy', delta: 0.8 }, '拨了一下喜悦'],
    ['learn', 'learn_note', { kind: 'term', key: '破防', meaning: '防线被击穿' }, '记住了'],
  ] as const;
  for (const [module, tool, args, success] of writes) {
    const { after } = await authorizeAndExec(h, module, tool, args, { operationId: `op-write-${module}` });
    assert.ok(after.includes(success), `${module} 写入应成功：${after}`);
  }

  await h.world.stop();

  // 重启：同一个数据目录；A 级授权按会话仍然有效，状态从磁盘读回。
  const restarted = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  t.after(async () => {
    await restarted.stop();
  });
  const restartedHost = makeFakeHost();
  await restarted.start(restartedHost);
  const h2 = { ...h, world: restarted, host: restartedHost };
  await askPrivate(h2, '在吗');

  const reads = [
    ['affinity', 'affinity_lookup', { person: 'u-a' }, /小 A/],
    ['life', 'life_now', {}, /在赶工/],
    ['together', 'together_recall', {}, /一起修好了测试/],
    ['mind', 'mind_list', {}, /明天问面试结果/],
    ['pulse', 'pulse_now', {}, /开心/],
    ['voice', 'voice_summary', {}, /口风参考/],
    ['feeling', 'feeling_now', {}, /喜悦高/],
    ['learn', 'learn_recall', { query: '破防' }, /破防/],
  ] as const;
  for (const [module, tool, args, pattern] of reads) {
    const outcome = await exec(h2, module, tool, args, { operationId: `op-read-${module}` });
    assert.equal(isFailed(outcome), false, textOf(outcome));
    assert.match(textOf(outcome), pattern, `${module} 的状态应跨重启保留`);
  }

  // 卸载：安装目录里没有这个包（模拟扩展被移除），数据目录一行不动。
  const emptyDir = tempDir('humanlike-default-empty-');
  t.after(() => {
    rmSync(emptyDir, { recursive: true, force: true });
  });
  const uninstalled = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: emptyPackageDir(emptyDir),
    timezone: 'UTC',
  });
  t.after(async () => {
    await uninstalled.stop();
  });
  const listed = await callList(uninstalled, SESSION_A);
  assert.match(textOf(listed as string | ToolOutcome), /未挂载任何包/);

  const archived = [
    'affinity/bonds.json',
    'life/life.json',
    'together/threads.json',
    'mind/mind.json',
    'pulse/pulse.json',
    'voice/voice.json',
    'feeling/feeling.json',
    'learn/learn.json',
  ];
  for (const rel of archived) {
    assert.equal(
      existsSync(join(h.stateRoot, DEFAULT_PACK_ID, rel)),
      true,
      `卸载后档案仍在：${rel}`,
    );
  }
  const bonds = JSON.parse(
    readFileSync(join(h.stateRoot, DEFAULT_PACK_ID, 'affinity', 'bonds.json'), 'utf8'),
  ) as { people?: Record<string, { callAs?: string }> };
  assert.equal(bonds.people?.['u-a']?.callAs, '小 A', '档案内容未被清空或重写');
});

test('五个实现的反例：坏参数在任何写入之前被拒绝', async () => {
  const store = makeFakeHost().store;
  const context = {
    store,
    sessionId: 'sess-a',
    senderKeys: new Set<string>(),
    speakerIds: new Set<string>(),
    triggers: new Set<string>(),
  };
  const cases = [
    ['builtin.affinity_update', {}, /person 或 group/],
    ['builtin.life_update', {}, /至少给一个/],
    ['builtin.together_note', {}, /text、resolve、revise、pause 或 resume/],
    ['builtin.mind_register', { text: '' }, /text 不能为空/],
    ['builtin.pulse_update', {}, /至少给一个/],
  ] as const;
  for (const [id, args, pattern] of cases) {
    const implementation = IMPLEMENTATIONS.get(id);
    assert.ok(implementation, `实现已登记：${id}`);
    await assert.rejects(() => implementation.run(args, context), pattern, id);
  }
});

test('默认包可经加载器读入：内置目录、id 与版本一致', () => {
  const dataDir = tempDir('humanlike-default-load-');
  try {
    const result = loadPack({
      dataDir,
      packsRoot: '',
      activePack: DEFAULT_PACK_ID,
      builtinPacksRoot: join(PACKAGE_DIR, 'packs'),
    });
    assert.equal(result.ok, true, result.ok ? '' : result.reason);
    if (!result.ok) return;
    assert.equal(result.pack.playbook.id, DEFAULT_PACK_ID);
    assert.equal(result.pack.playbook.version, DEFAULT_PACK_VERSION);
    assert.equal(result.pack.origin, 'builtin');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/* ── 第二轴：负例、边界与隐私 ──────────────────────────────────── */

test('静态前缀负例：五个模块的正文只走当轮附注，不混进静态前缀', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const vars = h.world.envPromptVars();
  assert.ok(vars !== null);
  const prefix = vars['humanlike_static_prefix'] ?? '';
  assert.match(prefix, /常驻导航与硬规则/, 'always.md 进前缀');
  assert.match(prefix, /先看是谁在对谁说话/, 'style/base.md 进前缀（rpBoost 默认使用内置语感）');
  for (const module of MODULES) {
    assert.ok(!prefix.includes(MODULE_MARKERS[module]!), `${module} 的正文不进静态前缀：\n${prefix}`);
  }
});

test('工具回执负例：实现报参数错时不附模块正文，也不落状态', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const { after } = await authorizeAndExec(h, 'together', 'together_note', {
    text: '改天再聊',
    followAfter: '不是时间',
  });
  assert.match(after, /参数不合法/);
  assert.ok(!after.includes(MODULE_MARKERS['together']!), '失败回执不附模块正文');
  assert.equal(
    existsSync(join(h.stateRoot, DEFAULT_PACK_ID, 'together', 'threads.json')),
    false,
    '失败不写状态',
  );
});

test('停用后工具不可调用：不返回数据，也不附模块正文', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  await invokePanel(h, 'setModule', [{ key: 'affinity.enabled', enabled: false }]);
  const outcome = await exec(h, 'affinity', 'affinity_lookup', { person: 'u-a' }, { operationId: 'op-disabled' });
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /已停用/);
  assert.ok(!textOf(outcome).includes(MODULE_MARKERS['affinity']!), '停用后不返回模块正文');
});

test('排队后停用：附注在渲染时复读，已排队的一条不再注入；重新启用后恢复', async (t) => {
  const h = await harness(t);
  // 先排队（pushDeferred 已入队），渲染前才停用。
  await pushIncoming(h.host, '在吗', {
    senderKey: SENDER_A,
    sessionKey: SESSION_A,
    meta: { sender: { openid: 'u-a' } },
  });
  await invokePanel(h, 'setModule', [{ key: 'affinity.enabled', enabled: false }]);
  const queued = await h.host.renderNext();
  assertNotInjected(queued ?? null, 'affinity');
  assertInjected(queued ?? null, 'life');

  await invokePanel(h, 'setModule', [{ key: 'affinity.enabled', enabled: true }]);
  await pushIncoming(h.host, '在吗', {
    senderKey: SENDER_A,
    sessionKey: SESSION_A,
    meta: { sender: { openid: 'u-a' } },
  });
  assertInjected((await h.host.renderNext()) ?? null, 'affinity');
});

test('停用后旧回执不重放：停用期间拒绝，重新启用后原样返回已记录结果', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const first = await exec(h, 'affinity', 'affinity_lookup', { person: 'u-a' }, { operationId: 'op-replay' });
  assert.equal(isFailed(first), false, textOf(first));

  await invokePanel(h, 'setModule', [{ key: 'affinity.enabled', enabled: false }]);
  const blocked = await exec(h, 'affinity', 'affinity_lookup', { person: 'u-a' }, { operationId: 'op-replay' });
  assert.equal(isFailed(blocked), true);
  assert.match(textOf(blocked), /已停用/);
  assert.doesNotMatch(textOf(blocked), /交情：/, '停用期间不重放旧回执');

  await invokePanel(h, 'setModule', [{ key: 'affinity.enabled', enabled: true }]);
  const replayed = await exec(h, 'affinity', 'affinity_lookup', { person: 'u-a' }, { operationId: 'op-replay' });
  assert.equal(textOf(replayed), textOf(first), '重新启用后只返回已记录结果');
});

test('模块停用时 confirm 拒绝：请求保留，重新启用后可确认', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const first = await exec(h, 'together', 'together_note', { text: '记一下' }, { operationId: 'op-confirm-ask' });
  assert.equal(isFailed(first), true, textOf(first));
  const pending = (await invokePanel(h, 'pending')) as Array<{ id: string; tool: { toolId: string } }>;
  const request = pending.find((item) => item.tool.toolId === 'together_note');
  assert.ok(request, '已登记待确认请求');

  await invokePanel(h, 'setModule', [{ key: 'together.enabled', enabled: false }]);
  await assert.rejects(() => invokePanel(h, 'confirm', [request.id]), /已停用/);
  const still = (await invokePanel(h, 'pending')) as Array<{ id: string }>;
  assert.ok(still.some((item) => item.id === request.id), '停用不作废待确认请求');

  await invokePanel(h, 'setModule', [{ key: 'together.enabled', enabled: true }]);
  const confirmed = (await invokePanel(h, 'confirm', [request.id])) as { confirmed: string };
  assert.equal(confirmed.confirmed, request.id);
});

test('停用/重新启用不撤销也不续期授权：B 级到期时刻与键不变', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const { after } = await authorizeAndExec(h, 'together', 'together_note', { text: '记一下' });
  assert.doesNotMatch(after, /未授权/);
  const grants = (await invokePanel(h, 'grants')) as Array<{ key: string; expiresAt: string; level: string }>;
  const before = grants.find((item) => item.level === 'B');
  assert.ok(before, '确认后有一条 B 级授权');

  await invokePanel(h, 'setModule', [{ key: 'together.enabled', enabled: false }]);
  await invokePanel(h, 'setModule', [{ key: 'together.enabled', enabled: true }]);
  const afterToggle = (await invokePanel(h, 'grants')) as Array<{ key: string; expiresAt: string }>;
  assert.deepEqual(
    afterToggle.find((item) => item.key === before.key),
    before,
    '停用与重新启用不删授权、不改到期时刻（不续期）',
  );
});

test('面板模块开关：十六个模块的键都在；custom 默认开九项，其余按 fields.yaml 默认关', async (t) => {
  const h = await harness(t);
  const modules = (await invokePanel(h, 'modules')) as Array<{ key: string; enabled: boolean }>;
  assert.deepEqual(
    modules.map((item) => item.key).sort(),
    ALL_MODULES.map((module) => `${module}.enabled`).sort(),
  );
  // 没写过设置时按包声明的默认值：custom 初始五项 + 群聊提示 + #117 并入的 memory/social/emotion 开，
  // 其余（voice/feeling/clock/learn/real/corpus/humanizer）关。
  for (const module of [...MODULES, ...HINT_MODULES, 'memory', 'social', 'emotion'] as const) {
    assert.equal(modules.find((item) => item.key === `${module}.enabled`)?.enabled, true, module);
  }
  for (const module of ['voice', 'feeling', 'clock', 'learn', 'real', 'corpus', 'humanizer'] as const) {
    assert.equal(modules.find((item) => item.key === `${module}.enabled`)?.enabled, false, module);
  }
});

test('面板模块开关：台账读不了时报错，不显示成全部启用', async (t) => {
  const h = await harness(t);
  writeFileSync(h.settingsPath, '{ 坏掉的 json');
  await assert.rejects(() => invokePanel(h, 'modules'), /授权台账不可读/);
});

test('心力：同一次调用改心境并把日子加满；满了之后失败不半写', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const pulsePath = join(h.stateRoot, DEFAULT_PACK_ID, 'pulse', 'pulse.json');
  mkdirSync(dirname(pulsePath), { recursive: true });
  writeFileSync(
    pulsePath,
    JSON.stringify({
      version: 1,
      mood: null,
      milestones: Array.from({ length: 49 }, (_, index) => ({
        id: `d${index + 1}`,
        date: '12-25',
        title: `日子${index + 1}`,
      })),
      nextId: 50,
    }),
  );

  const { after } = await authorizeAndExec(h, 'pulse', 'pulse_update', {
    mood: '开心',
    reason: '被夸了',
    milestoneDate: '12-31',
    milestoneTitle: '跨年',
  });
  assert.match(after, /记下心境：开心/);
  assert.match(after, /记下重要日子 \[d50\]/);

  const saved = JSON.parse(readFileSync(pulsePath, 'utf8')) as {
    mood: { mood: string } | null;
    milestones: unknown[];
  };
  assert.equal(saved.milestones.length, 50);
  assert.equal(saved.mood?.mood, '开心');

  // 日子本已满：失败时不落半点心境改动。
  const failed = await exec(
    h,
    'pulse',
    'pulse_update',
    { mood: '难过', milestoneDate: '01-01', milestoneTitle: '元旦' },
    { operationId: 'op-pulse-full' },
  );
  assert.equal(isFailed(failed), true);
  assert.match(textOf(failed), /日子本已经满了/);
  const afterFail = JSON.parse(readFileSync(pulsePath, 'utf8')) as {
    mood: { mood: string } | null;
    milestones: unknown[];
  };
  assert.equal(afterFail.milestones.length, 50);
  assert.equal(afterFail.mood?.mood, '开心', '失败不半写');
});

test('交情时间戳取宿主时钟（ctx.now），不读系统时间', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T03:04:05Z'));
  const h = await harness(t, { clock });
  await askPrivate(h, '在吗');
  await authorizeAndExec(h, 'affinity', 'affinity_update', { person: 'u-a', delta: 5, callAs: '小 A' });
  const bonds = JSON.parse(
    readFileSync(join(h.stateRoot, DEFAULT_PACK_ID, 'affinity', 'bonds.json'), 'utf8'),
  ) as { people?: Record<string, { firstAt?: string; lastAt?: string }> };
  assert.equal(bonds.people?.['u-a']?.firstAt, '2026-12-18T03:04:05.000Z');
  assert.equal(bonds.people?.['u-a']?.lastAt, '2026-12-18T03:04:05.000Z');
});

test('交情身份：引用里的名字、同名者、别处的人都不误记', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });
  await askPrivate(h, '在吗');

  // 引用文本里的名字不是身份：person 传它直接被拒，不建档案。
  const quoted = await exec(h, 'affinity', 'affinity_lookup', { person: '小明' }, { operationId: 'op-quoted' });
  assert.equal(isFailed(quoted), true);
  assert.match(textOf(quoted), /当前会话里实际发言的人/);
  assert.ok(!textOf(quoted).includes(MODULE_MARKERS['affinity']!));

  const first = await authorizeAndExec(h, 'affinity', 'affinity_update', { person: 'u-a', callAs: '同名' });
  assert.match(first.after, /记下了/);

  // 群聊里按实际发言人 u-b 记：B 级授权已在同一启用期内，无需再次确认。
  await askGroup(h, '大家好');
  const second = await exec(
    h,
    'affinity',
    'affinity_update',
    { person: 'u-b', callAs: '同名' },
    { session: GROUP_SESSION, operationId: 'op-group-update' },
  );
  assert.equal(isFailed(second), false, textOf(second));

  // 同名不合并：按稳定 id 各存一份。
  const bonds = JSON.parse(
    readFileSync(join(h.stateRoot, DEFAULT_PACK_ID, 'affinity', 'bonds.json'), 'utf8'),
  ) as { people?: Record<string, { callAs?: string }> };
  assert.deepEqual(Object.keys(bonds.people ?? {}).sort(), ['u-a', 'u-b']);
  assert.equal(bonds.people?.['u-a']?.callAs, '同名');
  assert.equal(bonds.people?.['u-b']?.callAs, '同名');

  // 别处的人不读：群会话里查私聊的 u-a 被拒。
  const cross = await exec(
    h,
    'affinity',
    'affinity_lookup',
    { person: 'u-a' },
    { session: GROUP_SESSION, operationId: 'op-cross-session' },
  );
  assert.equal(isFailed(cross), true);
  assert.match(textOf(cross), /当前会话里实际发言的人/);
});

test('群聊：pulse 仍在选中集合里，但当轮不挂载（选中 ≠ 挂载）', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });

  // 面板/预设的选中状态还在：pulse.enabled 是可停用的键，默认启用。
  const modules = (await invokePanel(h, 'modules')) as Array<{ key: string; enabled: boolean }>;
  assert.ok(modules.some((item) => item.key === 'pulse.enabled' && item.enabled));

  const note = await askGroup(h, '大家好');
  assertNotInjected(note, 'pulse');
  // 代价写清：不挂载时工具也不可用。
  const listed = textOf(await callList(h.world, GROUP_SESSION));
  assert.doesNotMatch(listed, /pulse/);
});

test('心力回执不报内部数值：没有百分比，也没有剩余时间', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  await authorizeAndExec(h, 'pulse', 'pulse_update', { mood: '开心', reason: '被夸了' });
  const outcome = await exec(h, 'pulse', 'pulse_now', {}, { operationId: 'op-pulse-now' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const text = textOf(outcome);
  assert.match(text, /正在慢慢淡下去/);
  assert.doesNotMatch(text, /\d+\s*%/, '不报百分比');
  assert.doesNotMatch(text, /还剩\s*\d+/, '不报剩余分钟');
  assert.match(text, /不替代长期关系/);
});

test('模块开关按包分层：一个包的停用不影响另一个包', () => {
  const dir = tempDir('humanlike-switch-');
  try {
    const path = join(dir, 'settings.json');
    writeFileSync(path, JSON.stringify({ version: 1, authorizedTools: [] }));
    const ledger = new AuthorizationLedger(path, () => undefined);
    ledger.setModule('pack-a', 'lookup.enabled', false);
    assert.equal(ledger.isModuleDisabled('pack-a', 'lookup.enabled'), true);
    assert.equal(ledger.isModuleDisabled('pack-b', 'lookup.enabled'), false, '不跨包沿用停用状态');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setModule 只改 modules 段：授权记录（含解析不了的）原样保留', () => {
  const dir = tempDir('humanlike-setmodule-');
  try {
    const path = join(dir, 'settings.json');
    const grant = seedGrant({ toolId: 'lookup_local', scope: sessionScope('sess-1') });
    // 第一条带本版本不认识的附加字段，第二条根本不是合法授权：旧写法会把两条都丢掉。
    const authorizedTools = [{ ...grant, note: 'keep-me' }, { key: 'junk', expiresAt: 'not-a-date' }];
    writeFileSync(path, JSON.stringify({ version: 1, authorizedTools }));
    const ledger = new AuthorizationLedger(path, () => undefined);
    ledger.setModule(DEFAULT_PACK_ID, 'affinity.enabled', false);

    const saved = JSON.parse(readFileSync(path, 'utf8')) as {
      authorizedTools: unknown[];
      modules?: Record<string, boolean>;
    };
    assert.deepEqual(saved.authorizedTools, authorizedTools, '授权记录逐字段原样保留');
    assert.equal(saved.modules?.[moduleSwitchKey(DEFAULT_PACK_ID, 'affinity.enabled')], false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C 级单次令牌：停用/重新启用不重新发牌，执行时只焚毁一次', () => {
  const dir = tempDir('humanlike-c-token-');
  try {
    const path = join(dir, 'settings.json');
    // C 级只活 15 分钟，且必须绑定当前启用期，否则读入时就按失效丢弃。
    const grant = seedGrant({
      toolId: 'lookup_local',
      level: 'C',
      scope: sessionScope('sess-1'),
      enablementId: 'enablement-1',
      ttlMs: 10 * 60 * 1000,
    });
    writeFileSync(path, JSON.stringify({ version: 1, authorizedTools: [grant] }));
    const ledger = new AuthorizationLedger(path, () => undefined, {
      enablementId: () => 'enablement-1',
    });
    const parts = { tool: grant.tool, scope: grant.scope, level: grant.level };
    assert.equal(ledger.isAuthorized(parts), true);

    ledger.setModule(DEFAULT_PACK_ID, 'affinity.enabled', false);
    ledger.setModule(DEFAULT_PACK_ID, 'affinity.enabled', true);
    assert.deepEqual(ledger.get(grant.key), grant, '开关来回不改令牌，也不续期');

    assert.ok(ledger.consume(parts), '第一次执行焚毁令牌');
    assert.equal(ledger.consume(parts), undefined, '同一令牌只能用一次，不会被重新启用复活');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('共同经历：区分陈述/承诺/猜测，改期是修订原话头而不是追加', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const opened = await authorizeAndExec(h, 'together', 'together_note', {
    text: '周末一起看电影',
    kind: 'promise',
    thread: true,
    followAfter: '2026-12-20T00:00:00Z',
  });
  assert.match(opened.after, /话头 \[t1\]/);

  const revised = await exec(
    h,
    'together',
    'together_note',
    { revise: 't1', text: '周末一起看展', followAfter: '2026-12-21T00:00:00Z' },
    { operationId: 'op-revise' },
  );
  assert.equal(isFailed(revised), false, textOf(revised));
  assert.match(textOf(revised), /改好了话头 \[t1\]/);

  const data = JSON.parse(
    readFileSync(join(h.stateRoot, DEFAULT_PACK_ID, 'together', 'threads.json'), 'utf8'),
  ) as { byScope: Record<string, { threads: Array<{ id: string; text: string; kind?: string; followAfter?: string }> }> };
  const scopes = Object.keys(data.byScope);
  assert.equal(scopes.length, 1);
  // 结构化作用域键：不是用 | 拼接的字符串。
  assert.deepEqual(JSON.parse(scopes[0]!), ['sess-a', 'u-a']);
  const threads = Object.values(data.byScope)[0]!.threads;
  assert.equal(threads.length, 1, '修订不追加第二条');
  assert.equal(threads[0]!.id, 't1');
  assert.equal(threads[0]!.text, '周末一起看展');
  assert.equal(threads[0]!.kind, 'promise', '修订不改来源');
  assert.equal(threads[0]!.followAfter, '2026-12-21T00:00:00.000Z');
});

test('惦记：到期只在对话里提，不另发主动联系，也不绕过停用', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const { after } = await authorizeAndExec(h, 'mind', 'mind_register', {
    text: '提醒她喝水',
    dueAt: '2020-01-01T00:00:00Z',
    kind: 'entrusted',
  });
  assert.match(after, /受托提醒/);

  const pushedBefore = h.host.pushed.length;
  const note = await askPrivate(h, '在吗');
  assertInjected(note, 'mind');
  assert.equal(h.host.pushed.length, pushedBefore + 1, '只有来信本身落库，没有额外的主动联系推送');

  // 停用后：到期条目也不会绕过面板开关。
  await invokePanel(h, 'setModule', [{ key: 'mind.enabled', enabled: false }]);
  assertNotInjected(await askPrivate(h, '在吗'), 'mind');
  const outcome = await exec(h, 'mind', 'mind_list', {}, { operationId: 'op-mind-off' });
  assert.equal(isFailed(outcome), true);
});

test('作息：主动联系只登记意图，发送由壳调度', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const { after } = await authorizeAndExec(h, 'life', 'life_contact', {
    eventKey: 'evt-1',
    content: '想起你上次说的面试',
    reason: '她说今天出结果',
    notBefore: '2026-12-18T01:00:00Z',
  });
  assert.match(after, /已登记主动联系意图/);
  assert.match(after, /尚未发送/);
  assert.equal(h.host.pushed.length, 1, '登记不发消息：只有来信本身落库');
});

test('回执范围：从私聊切到工作场景，只读换号重跑不带走私人交情，原号照旧拒绝', async (t) => {
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const target = { person: 'u-a' };
  await authorizeAndExec(h, 'affinity', 'affinity_update', { ...target, note: '蓝叶标记' });
  const lookup = (operationId: string) => exec(h, 'affinity', 'affinity_lookup', target, { operationId });
  assert.match(textOf(await lookup('private-read')), /蓝叶标记/);

  await askPrivate(h, '请检查单元测试');
  // 只读工具换新操作号：放行重新执行。工作场景下按人档案不可读，
  // 新算的结果不含上一次查到的私人交情。
  const workRead = await lookup('work-read');
  assert.equal(isFailed(workRead), false, textOf(workRead));
  assert.match(textOf(workRead), /不在当前作用域/);
  assert.doesNotMatch(textOf(workRead), /蓝叶标记/);
  // 同一操作号跨范围：照旧拒绝，不回放旧正文也不执行。
  const restricted = await lookup('private-read');
  assert.doesNotMatch(textOf(restricted), /蓝叶标记/);
  assert.equal(isFailed(restricted), true);
  assert.match(textOf(restricted), /作用域/);
  await askPrivate(h, '回来啦');
  assert.match(textOf(await lookup('private-read')), /蓝叶标记/, '相同范围仍可取回原结果');
});

/** 保留真实的授权和写入路径，只统计交情更新实现实际收到几次调用。 */
function countAffinityUpdates(t: TestContext): () => number {
  const update = IMPLEMENTATIONS.get('builtin.affinity_update');
  assert.ok(update);
  const run = t.mock.method(update, 'run');
  return () => run.mock.callCount();
}

test('回执范围：同群换人，原号和新号都不能重复写入群印象', async (t) => {
  const runs = countAffinityUpdates(t);
  const h = await harness(t, { scopes: [GROUP_SESSION] });
  const session = GROUP_SESSION;
  const args = { group: GROUP_SENDER, groupNote: '群印象标记' };
  await askGroup(h, '大家好');
  const first = await authorizeAndExec(h, 'affinity', 'affinity_update', args, {
    session, operationId: 'op-group',
  });
  assert.match(first.after, /记下了群.*群印象标记/);
  assert.equal(runs(), 1);

  // 仍是同一个群，同一份参数对第二人也有效，只有发言人改变。
  await pushIncoming(h.host, '我也来啦', {
    senderKey: GROUP_SENDER, sessionKey: session, meta: { sender: { openid: 'u-c' } },
  });
  await h.host.renderNext();
  for (const operationId of ['op-group-do', 'op-group-next']) {
    const retry = await exec(h, 'affinity', 'affinity_update', args, { session, operationId });
    assert.equal(isFailed(retry), true, textOf(retry));
    assert.match(textOf(retry), /作用域/);
    assert.doesNotMatch(textOf(retry), /记下了|群印象标记|op-group-do/);
    assert.equal(runs(), 1, '换人重投没有再次调用写入实现');
  }
});

test('回执范围：会写入的工具换新操作号跨范围仍被拒，存下的交情不被覆盖', async (t) => {
  const runs = countAffinityUpdates(t);
  const h = await harness(t);
  await askPrivate(h, '在吗');
  const target = { person: 'u-a' };
  const update = await authorizeAndExec(h, 'affinity', 'affinity_update', { ...target, note: '蓝叶标记' });
  assert.match(update.after, /记下了/);

  await askPrivate(h, '请检查单元测试');
  // 会写入的工具换新操作号、同样参数（去重键相同）跨范围：照旧拒绝
  // （文案含「作用域」），不重发写副作用。
  const retry = await exec(h, 'affinity', 'affinity_update', { ...target, note: '蓝叶标记' }, { operationId: 'op-work-update' });
  assert.equal(isFailed(retry), true, textOf(retry));
  assert.match(textOf(retry), /作用域/);
  assert.doesNotMatch(textOf(retry), /记下了/);
  // 同一操作号、同样参数跨范围：照旧拒绝，不回放旧正文也不执行。
  const sameOp = await exec(h, 'affinity', 'affinity_update', { ...target, note: '蓝叶标记' }, { operationId: 'op-affinity-do' });
  assert.equal(isFailed(sameOp), true, textOf(sameOp));
  assert.match(textOf(sameOp), /作用域/);
  assert.doesNotMatch(textOf(sameOp), /记下了/);

  await askPrivate(h, '回来啦');
  const readBack = await exec(h, 'affinity', 'affinity_lookup', target, { operationId: 'op-read-back' });
  assert.equal(isFailed(readBack), false, textOf(readBack));
  assert.match(textOf(readBack), /蓝叶标记/);

  assert.equal(runs(), 1);
  // 拒绝的投递没有执行：账本里没有它的回执，档案也没有第二次写入。
  const receiptsPath = join(h.dataDir, 'humanlike-remake', 'receipts.json');
  const receipts = JSON.parse(readFileSync(receiptsPath, 'utf8')) as {
    receipts: Array<{ operationId: string; status: string }>;
  };
  assert.ok(
    receipts.receipts.some((item) => item.operationId === 'op-affinity-do' && item.status === 'succeeded'),
    '首次写入留有成功回执',
  );
  assert.equal(
    receipts.receipts.some((item) => item.operationId === 'op-work-update'),
    false,
    '范围外重投没有执行，也没有留下新回执',
  );
  const bonds = JSON.parse(
    readFileSync(join(h.stateRoot, DEFAULT_PACK_ID, 'affinity', 'bonds.json'), 'utf8'),
  ) as { people: Record<string, { note?: string }> };
  assert.equal(bonds.people?.['u-a']?.note, '蓝叶标记', '存下的交情没有被第二次写覆盖');
});

test('回执范围：旧档没有范围标签，会写入的工具换新操作号照旧被拒', async (t) => {
  const h = await harness(t, { start: false });
  const runs = countAffinityUpdates(t);
  const legacyArgs = { person: 'u-a', note: '旧档标记' };
  const dedupeKey = createHash('sha256')
    .update(stableJson(['humanlike-default', DEFAULT_PACK_VERSION, 'affinity', 'affinity_update', SESSION_A, legacyArgs]))
    .digest('hex');
  writeFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), JSON.stringify({
    version: 1,
    receipts: [{
      sessionId: SESSION_A, operationId: 'op-old-update', dedupeKey, createdAt: '2026-01-01T00:00:00.000Z',
      packId: DEFAULT_PACK_ID, packVersion: DEFAULT_PACK_VERSION, moduleId: 'affinity', toolId: 'affinity_update',
      text: '记下了：旧档的结果',
    }],
  }));
  await h.world.start(h.host);
  await askPrivate(h, '在吗');
  // 走一次真实的 B 级确认流程拿到授权；确认之后，同一内容的重写仍被旧档回执挡住。
  const legacy = await authorizeAndExec(h, 'affinity', 'affinity_update', legacyArgs, { operationId: 'op-legacy' });
  assert.match(legacy.after, /作用域/);
  assert.doesNotMatch(legacy.after, /记下了|旧档的结果|op-old-update/);
  assert.equal(runs(), 0);
  // 同一操作号：同样被拒。
  const original = await exec(h, 'affinity', 'affinity_update', legacyArgs, { operationId: 'op-old-update' });
  assert.equal(isFailed(original), true, textOf(original));
  assert.match(textOf(original), /作用域/);
  assert.doesNotMatch(textOf(original), /记下了|旧档的结果/);
  assert.equal(runs(), 0);
  // 旧档的「成功」没有落进档案：本地没有这次写入的数据，也不返回旧档正文。
  const readBack = await exec(h, 'affinity', 'affinity_lookup', { person: 'u-a' }, { operationId: 'op-legacy-read' });
  assert.match(textOf(readBack), /还没有 u-a 的交情记录/);
  assert.doesNotMatch(textOf(readBack), /旧档标记/);
});
