/**
 * humanlike-humanizer 家族包的壳内测试（#21）：
 * - 共享校验器：一个模块、零工具、只有 turn_event、默认关闭；
 * - 零工具调用也生效：自己的回复被统计，一行校准随当轮附注到达；
 * - 不调模型：modelFacts 只读模型名，能力查询零次，网络零次；
 * - 真实信封形状：原生 QQ 的 qq.self、目标 conv 对象、主动联系 intentId；
 * - 16 类特征各自可计数，中英文都能分句，提示永远只有一行；
 * - 档案按模型家族分开；按谈话隔离，不读他人输出；积压分窗口消化不丢；
 * - -scene 四个预设各一条；工作场景不注入；
 * - 坏档 fail-closed：不提示、不覆盖原文件；个别坏条目保留并报告；
 * - 保留期与删除（面板 snapshot 过滤 / prune / reset），只读时写方法被拒。
 * 全部合成数据与假宿主：不涉及真实用户、不联网、不读本机。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { BUILTIN_IMPLEMENTATIONS, BUILTIN_TURN_NOTE_PROVIDERS, panelDefaults, validatePack } from 'humanlike-playbook-schema';
import { readPackDirectory } from '../src/loader.ts';
import { IMPLEMENTATION_INFOS, TURN_NOTE_MODULE_PROVIDERS, TURN_NOTE_PROVIDERS } from '../src/registry.ts';
import {
  HUMANIZER_CALIBRATE,
  HUMANIZER_MODULE_ID,
  HUMANIZER_PANEL_METHODS,
  TELLS,
  TELL_KEYS,
  analyzeText,
  buildHint,
  conversationOfEvent,
  deleteConversation,
  emptyHumanizerData,
  foldOutput,
  hintFor,
  maintainHumanizerProfile,
  modelFamilyOf,
  ownReplyText,
  profileKeyOf,
  readHumanizerArchive,
  splitSentences,
  sweepRetention,
  type HumanizerData,
  type TellKey,
} from '../src/implementations/humanizer.ts';
import { isSelfAuthored, sessionKeyOf } from '../src/turn.ts';
import { ManualClock } from './helpers/clock.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { familyAsk } from './helpers/pack-harness.ts';
import { pushIncoming } from './helpers/world.ts';
import {
  HUMANIZER_GROUP_SENDER,
  HUMANIZER_GROUP_SESSION,
  HUMANIZER_PACK_DIR,
  HUMANIZER_PACK_ID,
  HUMANIZER_SENDER_A,
  HUMANIZER_SESSION_A,
  SLOP,
  humanizerAsk,
  humanizerAskB,
  humanizerAskGroup,
  humanizerHarness,
  humanizerStatePath,
  pushOwnOutput,
  pushOwnOutputA,
  pushOwnOutputB,
  readHumanizerState,
} from './helpers/humanizer-pack.ts';

const CLOCK_START = new Date('2026-12-18T00:00:00Z');

const clockOf = (): ManualClock => new ManualClock(CLOCK_START);

const ENABLED = { modules: { 'humanizer.enabled': true } } as const;

const stored = (h: Awaited<ReturnType<typeof humanizerHarness>>): HumanizerData =>
  JSON.parse(readHumanizerState(h) ?? '{}') as HumanizerData;

/** 面板 RPC：壳的 invoke 路由，不经过授权服务。 */
async function callPanel(
  h: Awaited<ReturnType<typeof humanizerHarness>>,
  method: string,
  args: unknown[] = [],
): Promise<unknown> {
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke, '壳没有面板 RPC');
  return invoke('humanizer', method, args);
}

/** 建好包、拉到样本，返回可继续断言的环境。 */
async function seeded(t: TestContext, options: { scene?: string } = {}) {
  const h = await humanizerHarness(t, {
    clock: clockOf(),
    ...ENABLED,
    ...(options.scene === undefined ? {} : { panel: { 'humanizer.scene': options.scene } }),
  });
  await pushOwnOutputA(h, SLOP);
  await pushOwnOutputA(h, SLOP);
  h.world.refresh();
  return h;
}

test('humanizer 模块（默认包内）通过共享校验器：零工具、只有 turn_event、默认关闭', () => {
  const files = readPackDirectory(HUMANIZER_PACK_DIR);
  const result = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(
    result.ok,
    true,
    result.ok ? '' : result.issues.map((issue) => `${issue.code} ${issue.message}`).join('\n'),
  );
  if (!result.ok) return;
  assert.equal(result.playbook.id, HUMANIZER_PACK_ID);
  assert.equal(result.playbook.panel, 'panel/fields.yaml');
  assert.equal(result.playbook.tests, 'tests/cases.yaml');
  const module = result.modules.find((entry) => entry.id === HUMANIZER_MODULE_ID);
  assert.ok(module, 'humanizer 模块在默认包里');
  assert.equal(module.enabledBy, 'humanizer.enabled');
  assert.deepEqual([...module.inject], ['turn_event']);
  assert.deepEqual(module.tools, [], '纯提示词模块：零工具');
  const fileMap = new Map(files.map((file) => [file.path, file.text] as const));
  assert.equal(panelDefaults(fileMap, result.playbook.panel).get('humanizer.enabled'), false);
});

test('默认关：不挂载、不注入、不统计，也不建档案文件', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf() });
  assert.equal(await humanizerAsk(h, '在吗'), null);
  assert.equal(readHumanizerState(h), undefined, '关闭时不统计，不落档案');
  assert.deepEqual(h.world.tools().map((tool) => tool.name).sort(), ['humanlike_debug', 'humanlike_exec', 'humanlike_list']);
});

test('零工具调用也生效：自己的回复被统计，一行校准随当轮附注到达', async (t) => {
  const h = await seeded(t);
  assert.deepEqual(h.world.tools().map((tool) => tool.name).sort(), ['humanlike_debug', 'humanlike_exec', 'humanlike_list']);
  const note = await humanizerAsk(h, '在吗');
  assert.ok(note, '零工具调用也要有附注');
  assert.match(note, /口风校准：/, '静态说明先到');
  assert.match(note, /少用/, '按样本给出一行校准');
  const hintLines = note.split('\n').filter((line) => line.startsWith('少用'));
  assert.equal(hintLines.length, 1, '提示只有一行');
  assert.match(hintLines[0]!, /^少用.+，按人话直接说。$/);
});

test('不调模型：modelFacts 只读模型名，能力查询与网络都是零', async (t) => {
  const h = await seeded(t);
  await humanizerAsk(h, '在吗');
  assert.ok(h.host.modelReads() > 0, '模型名是只读事实，可以读');
  assert.equal(h.host.capabilityReads(), 0, '不查询 accepts/contextWindow');
  assert.equal(h.fetchCalls(), 0, '不联网');
});

/* ── 真实信封形状 ────────────────────────────────────────────── */

test('原生 QQ 的 qq.self 是本人回复：isSelfAuthored 认它，口风档案能采样', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  const envelope = (cursor: number) => ({
    type: 'qq.self',
    ts: new Date('2026-12-17T10:00:00Z').toISOString(),
    source: 'qq',
    text: SLOP,
    senderKey: '10000',
    meta: { conv: { kind: 'private', id: 10001 }, message_id: cursor },
  });
  await h.host.pushEvent(envelope(1));
  await h.host.pushEvent(envelope(2));
  h.world.refresh();

  const data = stored(h);
  assert.equal(data.profiles[profileKeyOf('private:10001', 'qwen')]?.samples, 2);
  assert.equal(ownReplyText(h.host.pushed[0]!), SLOP);
  // qq.self 是「本人发出」的平台标记；普通入站消息不是。
  assert.equal(isSelfAuthored(h.host.pushed[0]!), true);
  assert.equal(isSelfAuthored({ ...h.host.pushed[0]!, type: 'qq.message' }), false);
});

test('主动联系：内部来源 + 本世界 + intentId 才算回复；附注与普通内部事件不算', () => {
  const base = {
    cursor: 1,
    type: 'humanlike-remake.proactive',
    ts: CLOCK_START.toISOString(),
    source: 'humanlike-remake',
    origin: 'internal' as const,
    text: SLOP,
  };
  assert.equal(ownReplyText({ ...base, meta: { intentId: 'intent-1' } }), SLOP);
  assert.equal(ownReplyText({ ...base, meta: {} }), undefined, '内部回执不是回复');
  assert.equal(
    ownReplyText({ ...base, type: 'humanlike-remake.turn_note', meta: { intentId: 'intent-1' } }),
    undefined,
    '附注事件明确排除',
  );
});

test('谈话键从目标会话派生：出站 senderKey 是 bot 号也不合并会话', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  // 出站：senderKey 是 bot 自己的 QQ 号，目标会话在 conv 对象里。
  await h.host.pushEvent({
    type: 'qq.self',
    ts: new Date('2026-12-17T10:00:00Z').toISOString(),
    source: 'qq',
    text: SLOP,
    senderKey: '10000',
    meta: { conv: { kind: 'group', id: 20002 } },
  });
  await h.host.pushEvent({
    type: 'qq.self',
    ts: new Date('2026-12-17T10:00:01Z').toISOString(),
    source: 'qq',
    text: SLOP,
    senderKey: '10000',
    meta: { conv: { kind: 'group', id: 20002 } },
  });
  h.world.refresh();
  assert.equal(Object.keys(stored(h).profiles).length, 1, '两个会话不合并');
  assert.equal(stored(h).profiles[profileKeyOf('group:20002', 'qwen')]?.samples, 2);

  // 入站：同群来信，conv 对象同形；sessionKeyOf 能解析对象。
  const incoming = {
    cursor: 99,
    type: 'qq.message',
    ts: new Date('2026-12-17T10:00:02Z').toISOString(),
    source: 'qq',
    origin: 'external' as const,
    text: '大家好',
    senderKey: 'group:20002',
    meta: { conv: { kind: 'group', id: 20002 } },
  };
  assert.equal(sessionKeyOf(incoming), 'group:20002');
  assert.equal(conversationOfEvent(incoming), 'group:20002');
  assert.equal(
    conversationOfEvent(h.host.pushed[0]!),
    'group:20002',
    '出站不拿 senderKey（bot 号）当谈话键',
  );
});

test('模型家族按事件取：同一批里不同模型各归各的家族', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  await pushOwnOutputA(h, SLOP, { meta: { model: 'deepseek-v4-flash' } });
  await pushOwnOutputA(h, SLOP, { meta: { model: 'qwen3-235b' } });
  h.world.refresh();
  const families = Object.values(stored(h).profiles)
    .map((profile) => profile.family)
    .sort();
  assert.deepEqual(families, ['deepseek', 'qwen']);
});

test('积压超过一个窗口也全量消化：游标不跳到末尾', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  for (let index = 0; index < 450; index += 1) await pushOwnOutputA(h, SLOP);
  h.world.refresh();
  const data = stored(h);
  assert.equal(Object.values(data.profiles).reduce((sum, profile) => sum + profile.samples, 0), 450);
  assert.equal(data.lastCursor, 450, '游标停在最后一条已处理事件');
  assert.deepEqual(
    h.host.rangeQueries.map((query) => query.limit),
    [400, 400],
    '分两个有界窗口读取，不静默丢样本',
  );
});

test('窗口上限到了：游标停在已处理处并报告积压，下次维护从那里继续', () => {
  const events = Array.from({ length: 25 }, (_, index) => ({
    cursor: index + 1,
    type: 'test.message',
    ts: CLOCK_START.toISOString(),
    source: 'test',
    origin: 'external' as const,
    text: SLOP,
    meta: { direction: 'outbound', conv: { kind: 'private', id: 'u-a' } },
  }));
  let raw: unknown = { version: 1, lastCursor: 0, profiles: {} };
  const state = {
    read: () => raw,
    write: (_name: string, value: unknown) => {
      raw = value;
    },
  };
  const context = {
    store: makeFakeHost(events).store,
    latestCursor: 25,
    state,
    model: 'qwen3-235b',
    retentionDays: 180,
    now: CLOCK_START.getTime(),
    scanLimit: 10,
    scanWindows: 2,
  };
  const first = maintainHumanizerProfile(context);
  assert.equal(first.folded, 20, '一次最多两窗');
  assert.equal(first.cursor, 20, '不跳到末尾');
  assert.equal(first.remaining, 5);
  const second = maintainHumanizerProfile(context);
  assert.equal(second.cursor, 25, '第二次把剩下的读完');
  assert.equal(second.remaining, undefined);
  assert.equal(
    Object.values((raw as HumanizerData).profiles).reduce((sum, profile) => sum + profile.samples, 0),
    25,
    '两次合计不丢样本',
  );
});

/* ── 特征与提示 ──────────────────────────────────────────────── */

test('16 类特征各自可计数，清单固定且不重复', () => {
  assert.equal(TELLS.length, 16);
  assert.deepEqual(new Set(TELL_KEYS).size, 16);
  assert.deepEqual(TELLS.map((tell) => tell.key), [...TELL_KEYS]);
  const samples: Record<TellKey, string> = {
    parallel: '这不是简单的优化，而是彻底的赋能。',
    triple_list: '我们要对齐颗粒度、形成闭环、提升体验。',
    empty_summary: '总而言之，就这样。',
    boilerplate: '总的来说，这事不难。',
    over_polite: '非常抱歉，希望这能帮到你。',
    paragraph_summary: '第一段说了很多。所以第一段就到这里。\n\n第二段继续。因此第二段结束。',
    dash_chain: '好——真的很好——就是这样。',
    hype_adjectives: '这个方案令人惊叹、完美、无与伦比。',
    emoji_pattern: '好的😀收到😀明白😀',
    service_question: '需要我帮你总结一下吗？',
    repeated_opening: '我们先看这里。我们再看看那里。',
    over_hedge: '或许大概可能是这样的吧。',
    mechanical_connector: '首先，这样做。其次，那样做。',
    uniform_sentences: '我们今天去公园散步了。我们明天去图书馆看书。我们后天在办公室开会。我们周末在家里休息。',
    nominalization: '我们进行了优化，提升了体验，形成闭环。',
    templated_closing: '愿你一切顺利，未来可期。',
  };
  for (const tell of TELLS) {
    const sample = samples[tell.key];
    assert.ok(sample !== undefined, `${tell.key} 缺样例`);
    const count = tell.count(sample);
    assert.ok(count > 0, `${tell.key} 没计数：${sample}`);
    const hit = analyzeText(sample).tells.find((item) => item.key === tell.key);
    assert.ok(hit !== undefined && hit.count > 0, `${tell.key} 没进分析结果`);
  }
  const clean = analyzeText('行，那就这么办。晚点我把文件发你。');
  assert.ok(clean.tells.length <= 1, JSON.stringify(clean.tells));
});

test('分句：中英文标点都断句，小数与省略号不误断', () => {
  assert.deepEqual(splitSentences('我喜欢这个。I like it. Do you?'), [
    '我喜欢这个',
    'I like it',
    'Do you',
  ]);
  assert.deepEqual(splitSentences('版本 0.7.7 可用。'), ['版本 0.7.7 可用']);
  assert.deepEqual(splitSentences('等等... 好吧'), ['等等... 好吧']);
  assert.deepEqual(splitSentences('第一句！第二句？第三句；第四句'), [
    '第一句',
    '第二句',
    '第三句',
    '第四句',
  ]);
});

test('提示只有一行：压掉换行、按预算截断', () => {
  const data = emptyHumanizerData();
  for (let index = 0; index < 4; index += 1) {
    foldOutput(data, {
      conversation: 'private:u-a',
      family: 'qwen',
      label: 'Qwen / 通义',
      model: 'qwen3-235b',
      text: SLOP,
      at: CLOCK_START.getTime(),
    });
  }
  const profile = data.profiles[profileKeyOf('private:u-a', 'qwen')]!;
  const hint = buildHint(profile, 3);
  assert.match(hint, /^少用.+，按人话直接说。$/);
  assert.equal(hint.split('\n').length, 1);
  const short = hintFor(data, 'private:u-a', 'qwen', {
    now: CLOCK_START.getTime(),
    settings: { retentionDays: 180, minSamples: 1, maxTells: 3, budget: 8 },
  });
  assert.ok(short !== undefined && short.length <= 8);
});

test('档案按模型家族分开：同名谈话、不同模型各记各的', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  await pushOwnOutputA(h, SLOP);
  await pushOwnOutputA(h, SLOP);
  h.world.refresh();
  h.host.setModel('deepseek-v4-flash');
  await pushOwnOutputA(h, SLOP);
  await pushOwnOutputA(h, SLOP);
  h.world.refresh();

  const data = stored(h);
  assert.deepEqual(
    Object.values(data.profiles).map((profile) => profile.family).sort(),
    ['deepseek', 'qwen'],
  );
  assert.equal(data.profiles[profileKeyOf(HUMANIZER_SENDER_A, 'deepseek')]?.samples, 2);

  // 删掉 qwen 家族后，qwen 不再有提示，deepseek 仍有。
  await callPanel(h, 'reset', [{ family: 'qwen' }]);
  h.host.setModel('qwen3-235b');
  assert.doesNotMatch((await humanizerAsk(h, '在吗')) ?? '', /少用/);
  h.host.setModel('deepseek-v4-flash');
  assert.match((await humanizerAsk(h, '在吗')) ?? '', /少用/);
});

test('按谈话隔离、不读他人输出：他人的来信不统计，B 的样本不影响 A', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  // 他人的来信：即使满篇 AI 腔也不进统计，正文不落档案。
  await pushIncoming(h.host, 'MARKER-他人原话：总而言之，这不是优化，而是赋能。', {
    senderKey: HUMANIZER_SENDER_A,
    sessionKey: HUMANIZER_SESSION_A,
    meta: { sender: { openid: 'u-a' } },
  });
  h.world.refresh();
  assert.equal(Object.keys(stored(h).profiles).length, 0);
  assert.doesNotMatch(readHumanizerState(h) ?? '', /MARKER-他人原话/);

  await pushOwnOutputA(h, SLOP);
  await pushOwnOutputA(h, SLOP);
  h.world.refresh();
  assert.match((await humanizerAsk(h, '在吗')) ?? '', /少用/);
  assert.doesNotMatch((await humanizerAskB(h, '在吗')) ?? '', /少用/, 'B 的谈话读不到 A 的档案');

  const before = stored(h).profiles[profileKeyOf(HUMANIZER_SENDER_A, 'qwen')]!;
  await pushOwnOutputB(h, SLOP);
  await pushOwnOutputB(h, SLOP);
  h.world.refresh();
  const after = stored(h).profiles[profileKeyOf(HUMANIZER_SENDER_A, 'qwen')]!;
  assert.equal(after.samples, before.samples);
  // 读档会清洗零值键，比较前只留真正出现过的特征。
  const nonzero = (tells: Record<string, number | undefined>): Record<string, number> =>
    Object.fromEntries(Object.entries(tells).filter((entry): entry is [string, number] => (entry[1] ?? 0) > 0));
  assert.deepEqual(nonzero(after.tells), nonzero(before.tells));
});

/* ── 坏档、保留期与删除 ─────────────────────────────────────── */

test('坏档 fail-closed：不提示、不改写原文件', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  const path = humanizerStatePath(h);
  mkdirSync(dirname(path), { recursive: true });
  const broken = '{"version":1,"profiles":{oops';
  writeFileSync(path, broken);
  h.world.refresh(); // 不抛
  const note = await humanizerAsk(h, '在吗');
  assert.match(note ?? '', /口风校准：/, '静态说明照常');
  assert.doesNotMatch(note ?? '', /少用/, '坏档不给动态提示');
  assert.equal(readFileSync(path, 'utf8'), broken, '不覆盖坏档');

  const wrongVersion = JSON.stringify({ version: 99, lastCursor: 3, profiles: {} });
  writeFileSync(path, wrongVersion);
  h.world.refresh();
  assert.equal(readFileSync(path, 'utf8'), wrongVersion);
  assert.equal(readHumanizerArchive({ version: 99 }).discarded !== undefined, true);
});

test('部分坏档：认不出的条目原样保留并报告，超长谈话键读得回来', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  const path = humanizerStatePath(h);
  mkdirSync(dirname(path), { recursive: true });
  const longConversation = `group:${'9'.repeat(300)}`;
  const longProfile = {
    conversation: longConversation,
    family: 'qwen',
    label: 'Qwen / 通义',
    modelNames: ['qwen3'],
    samples: 2,
    chars: 10,
    tells: { boilerplate: 1 },
    weights: { boilerplate: 0.5 },
    at: CLOCK_START.getTime(),
  };
  const archive = {
    version: 1,
    lastCursor: 0,
    profiles: { [profileKeyOf(longConversation, 'qwen')]: longProfile, bad: 42 },
  };
  writeFileSync(path, JSON.stringify(archive));

  const snapshot = (await callPanel(h, 'snapshot')) as {
    profiles: Array<{ conversation: string }>;
    unreadable: number;
  };
  assert.equal(snapshot.profiles.length, 1, '超长谈话键不被丢弃');
  assert.equal(snapshot.profiles[0]!.conversation, longConversation);
  assert.equal(snapshot.unreadable, 1, '认不出的条目有报告');

  // 写回（删除这条谈话）时，认不出的条目原样保留，不被静默清洗。
  assert.deepEqual(await callPanel(h, 'reset', [{ conversation: longConversation }]), { removed: 1 });
  const written = JSON.parse(readFileSync(path, 'utf8')) as { profiles: Record<string, unknown> };
  assert.equal(written.profiles['bad'], 42, '坏条目写回时保留');
});

test('保留期：超期档案不提示、快照只过滤，面板 prune 清理后不可检索', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  const old = new Date('2026-05-01T10:00:00Z'); // 超过 180 天
  await pushOwnOutputA(h, SLOP, { at: old });
  await pushOwnOutputA(h, SLOP, { at: old });
  h.world.refresh();
  assert.equal(Object.keys(stored(h).profiles).length, 1, '档案还在，只是超期');
  assert.doesNotMatch((await humanizerAsk(h, '在吗')) ?? '', /少用/, '读路径过滤超期档案');

  const snapshot = (await callPanel(h, 'snapshot')) as { profiles: unknown[]; expired: number };
  assert.equal(snapshot.profiles.length, 0, '快照不返回超期档案');
  assert.equal(snapshot.expired, 1);
  assert.equal(Object.keys(stored(h).profiles).length, 1, '快照只过滤，不写回');

  const pruned = (await callPanel(h, 'prune')) as { removed: number };
  assert.equal(pruned.removed, 1);
  assert.equal(Object.keys(stored(h).profiles).length, 0);
});

test('删除：面板 reset 按谈话 / 家族 / 全部，必须明确范围', async (t) => {
  const h = await humanizerHarness(t, { clock: clockOf(), ...ENABLED });
  await pushOwnOutputA(h, SLOP);
  await pushOwnOutputA(h, SLOP);
  await pushOwnOutputB(h, SLOP);
  await pushOwnOutputB(h, SLOP);
  h.world.refresh();
  const snapshot = (await callPanel(h, 'snapshot')) as { profiles: unknown[] };
  assert.equal(snapshot.profiles.length, 2);

  await assert.rejects(callPanel(h, 'reset', [{}]), /必须且只能指定/);
  await assert.rejects(callPanel(h, 'reset', [{ all: true, family: 'qwen' }]), /必须且只能指定/);
  await assert.rejects(callPanel(h, 'reset', [{ nope: 1 }]), /不认识字段/);

  assert.deepEqual(await callPanel(h, 'reset', [{ conversation: HUMANIZER_SENDER_A }]), { removed: 1 });
  assert.deepEqual(await callPanel(h, 'reset', [{ family: 'qwen' }]), { removed: 1 });
  assert.deepEqual(await callPanel(h, 'reset', [{ all: true }]), { removed: 0 });
  assert.equal(Object.keys(stored(h).profiles).length, 0);
  assert.doesNotMatch((await humanizerAsk(h, '在吗')) ?? '', /少用/);
});

/* ── 面板设置：每项可写、可恢复、只读时被拒 ─────────────────── */

test('面板设置：五项 RPC 写入并生效，越界拒绝，可恢复默认', async (t) => {
  const h = await seeded(t);
  assert.deepEqual(
    HUMANIZER_PANEL_METHODS.filter((method) => method.startsWith('set')).sort(),
    ['setBudget', 'setMaxTells', 'setMinSamples', 'setRetention', 'setScene'],
  );

  const snapshot = (await callPanel(h, 'snapshot')) as {
    scene: string;
    retentionDays: number;
    minSamples: number;
    maxTells: number;
    promptBudget: number;
    defaults: { scene: string; promptBudget: number };
    facts: { llm: string; network: string };
  };
  assert.deepEqual(snapshot.facts, { llm: 'off', network: 'off' });
  assert.equal(snapshot.retentionDays, 180);

  await callPanel(h, 'setScene', ['quiet']);
  assert.equal(await humanizerAsk(h, '在吗'), null, 'quiet 立即生效');
  await callPanel(h, 'setScene', [snapshot.defaults.scene]);
  assert.match((await humanizerAsk(h, '在吗')) ?? '', /少用/);

  await callPanel(h, 'setRetention', [30]);
  await callPanel(h, 'setMinSamples', [1]);
  await callPanel(h, 'setMaxTells', [1]);
  await callPanel(h, 'setBudget', [snapshot.defaults.promptBudget]);
  const after = (await callPanel(h, 'snapshot')) as typeof snapshot;
  assert.equal(after.retentionDays, 30);
  assert.equal(after.minSamples, 1);
  assert.equal(after.maxTells, 1);

  await assert.rejects(callPanel(h, 'setRetention', [3]), /7–3650/);
  await assert.rejects(callPanel(h, 'setMinSamples', [0]), /1–20/);
  await assert.rejects(callPanel(h, 'setMaxTells', [7]), /1–6/);
  await assert.rejects(callPanel(h, 'setBudget', [10]), /40–240/);
  await assert.rejects(callPanel(h, 'setScene', ['nope']), /未知场景预设/);
});

test('只读时 reset/prune/设置被拒，且不落盘', async (t) => {
  const h = await seeded(t);
  const path = humanizerStatePath(h);
  const before = readFileSync(path, 'utf8');
  // 旧世界成为唯一写者：重制版转只读。
  writeFileSync(join(h.botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: true } } }));
  h.world.refresh();

  await assert.rejects(callPanel(h, 'reset', [{ all: true }]), /口风档案操作被拒/);
  await assert.rejects(callPanel(h, 'prune'), /口风档案操作被拒/);
  await assert.rejects(callPanel(h, 'setScene', ['quiet']), /口风档案操作被拒/);
  await assert.rejects(callPanel(h, 'setRetention', [30]), /口风档案操作被拒/);
  assert.equal(readFileSync(path, 'utf8'), before, '被拒时不落盘');

  writeFileSync(join(h.botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: false } } }));
  h.world.refresh();
  assert.deepEqual(await callPanel(h, 'reset', [{ all: true }]), { removed: 1 });
});

/* ── 场景预设：每个 -scene 差异各一条 ─────────────────────────── */

test('scene=default：私聊与群聊都注入', async (t) => {
  const h = await seeded(t, { scene: 'default' });
  await pushOwnOutput(h.host, SLOP, { senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_GROUP_SESSION });
  await pushOwnOutput(h.host, SLOP, { senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_GROUP_SESSION });
  h.world.refresh();
  assert.match((await humanizerAsk(h, '在吗')) ?? '', /少用/);
  assert.match((await humanizerAskGroup(h, '大家好')) ?? '', /少用/);
  // 工作场景的私聊不注入（连静态说明一起收掉）。
  assert.equal(await humanizerAsk(h, '这段源码报错，帮我看看堆栈'), null);
});

test('scene=group：只在群聊注入，私聊连静态说明也没有', async (t) => {
  const h = await seeded(t, { scene: 'group' });
  await pushOwnOutput(h.host, SLOP, { senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_GROUP_SESSION });
  await pushOwnOutput(h.host, SLOP, { senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_GROUP_SESSION });
  h.world.refresh();
  assert.equal(await humanizerAsk(h, '在吗'), null);
  assert.match((await humanizerAskGroup(h, '大家好')) ?? '', /少用/);
});

test('scene=private：只在私聊注入，群聊连静态说明也没有', async (t) => {
  const h = await seeded(t, { scene: 'private' });
  await pushOwnOutput(h.host, SLOP, { senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_GROUP_SESSION });
  await pushOwnOutput(h.host, SLOP, { senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_GROUP_SESSION });
  h.world.refresh();
  assert.equal(await humanizerAskGroup(h, '大家好'), null);
  assert.match((await humanizerAsk(h, '在吗')) ?? '', /少用/);
});

test('口风场景：同一会话从群聊回到私聊，群聊预设不再注入', async (t) => {
  const h = await seeded(t, { scene: 'group' });
  const group = await familyAsk(h, '大家好', {
    senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_SESSION_A, sender: 'u-a',
  });
  assert.match(group ?? '', /口风校准/);
  assert.equal(await humanizerAsk(h, '在吗'), null);
});

test('口风场景：群聊后回到私聊恢复静态说明，混合位置不放宽档案读取', async (t) => {
  const h = await seeded(t, { scene: 'private' });
  assert.match((await humanizerAsk(h, '在吗')) ?? '', /少用/);
  const group = await familyAsk(h, '大家好', {
    senderKey: HUMANIZER_GROUP_SENDER, sessionKey: HUMANIZER_SESSION_A, sender: 'u-a',
  });
  assert.equal(group, null);
  const back = await humanizerAsk(h, '又见面啦');
  assert.match(back ?? '', /口风校准/);
  assert.doesNotMatch(back ?? '', /少用/);
  assert.equal(await humanizerAsk(h, '请检查这个单元测试。'), null);
});

test('scene=quiet：完全不注入，含静态说明', async (t) => {
  const h = await seeded(t, { scene: 'quiet' });
  assert.equal(await humanizerAsk(h, '在吗'), null);
  assert.equal(await humanizerAskGroup(h, '大家好'), null);
});

/* ── 单元：保留期、删除、家族识别、附注提供者登记 ────────────── */

test('单元：sweepRetention 按天清理，deleteConversation 只删指定谈话', () => {
  const data = emptyHumanizerData();
  const now = CLOCK_START.getTime();
  foldOutput(data, {
    conversation: 'private:u-a',
    family: 'qwen',
    label: 'Qwen / 通义',
    model: 'qwen3',
    text: SLOP,
    at: now - 200 * 86_400_000,
  });
  foldOutput(data, {
    conversation: 'private:u-b',
    family: 'qwen',
    label: 'Qwen / 通义',
    model: 'qwen3',
    text: SLOP,
    at: now,
  });
  assert.equal(Object.keys(data.profiles).length, 2);
  assert.equal(sweepRetention(data, now, 180), 1);
  assert.equal(Object.keys(data.profiles).length, 1);
  assert.equal(deleteConversation(data, 'private:u-b'), 1);
  assert.equal(Object.keys(data.profiles).length, 0);
});

test('单元：模型家族识别与附注提供者登记（不是工具）', () => {
  assert.equal(modelFamilyOf('deepseek-v4-flash').id, 'deepseek');
  assert.equal(modelFamilyOf('qwen3-235b').id, 'qwen');
  assert.equal(modelFamilyOf('gpt-5.2').id, 'gpt');
  assert.equal(modelFamilyOf('claude-opus-4-6').id, 'claude');
  assert.equal(modelFamilyOf('new-provider/subq-savant-latest').id, 'generic');
  assert.equal(HUMANIZER_CALIBRATE.id, 'builtin.humanizer_calibrate');
  assert.deepEqual(HUMANIZER_CALIBRATE.permissions, ['session.read.humanizer']);
  assert.equal(typeof HUMANIZER_CALIBRATE.provide, 'function');
  assert.equal('run' in HUMANIZER_CALIBRATE, false, '附注提供者不是工具，没有 run');
  // 附注提供者不进工具实现表（工坊因此绑不上），但进附注表与模块键表。
  assert.equal(IMPLEMENTATION_INFOS.has('builtin.humanizer_calibrate'), false);
  assert.equal(BUILTIN_IMPLEMENTATIONS.has('builtin.humanizer_calibrate'), false);
  assert.equal(BUILTIN_TURN_NOTE_PROVIDERS.has('builtin.humanizer_calibrate'), true);
  assert.equal(TURN_NOTE_PROVIDERS.has('builtin.humanizer_calibrate'), true);
  assert.equal(TURN_NOTE_MODULE_PROVIDERS.get(`${HUMANIZER_PACK_ID}/${HUMANIZER_MODULE_ID}`), 'builtin.humanizer_calibrate');
});
