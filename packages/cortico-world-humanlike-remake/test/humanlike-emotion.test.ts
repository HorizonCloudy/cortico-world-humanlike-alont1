/**
 * humanlike-emotion 家族包的壳内测试（#19）：
 * - 共享校验器：一个模块、面板可停用、四个工具；
 * - 单装 emotion、没有 memory 包与默认 feeling 时可用；
 * - 八轴 + 强度、事件归因（为什么起、谁引起、哪条证据）、不报数值；
 * - 半衰期衰减（固定时钟）与 delta 0 不重置衰减起点；
 * - 按人存、按人隔离、按人导出/删除、保留期；
 * - 与 affinity 分开存、互不写入；
 * - -scene 四个预设各一条；
 * - 群聊只有群级、工作场景不注入私人内容；
 * - Gross 调节策略只作用于自身表达；
 * - 零模型、零网络（网络端口零调用，modelFacts 一碰就抛）。
 * 全部合成数据与假宿主：不涉及真实用户、不联网、不读本机。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { validatePack, type ScopeExportManifest } from 'humanlike-playbook-schema';
import type { ExportAuditEntry } from '../src/export-audit.ts';
import { readPackDirectory } from '../src/loader.ts';
import { IMPLEMENTATION_INFOS } from '../src/registry.ts';
import { activeAxes, band, snapshotAxes } from '../src/implementations/axes.ts';
import { sceneAllows } from '../src/implementations/shared.ts';
import {
  budgetOf,
  emotionScopeOf,
  regulate,
  renderEmotionNote,
} from '../src/implementations/emotion/note.ts';
import {
  emptyEmotionData,
  readEmotionArchive,
  trimPeople,
} from '../src/implementations/emotion/store.ts';
import {
  AXIS_BY_KEY,
  EMOTION_AXES,
  type EmotionData,
} from '../src/implementations/emotion/types.ts';
import { EMOTION_PERSON_CAP } from '../src/implementations/emotion/types.ts';
import { EMOTION_EXPORT_MAX } from '../src/implementations/emotion/store.ts';
import {
  EMOTION_GROUP_SESSION,
  EMOTION_PACK_DIR,
  EMOTION_PACK_ID,
  EMOTION_SESSION_A,
  EMOTION_SESSION_B,
  emotionAsk,
  emotionAskGroup,
  emotionAskPrivate,
  emotionAskPrivateB,
  emotionAuthorizeAndExec,
  emotionExec,
  emotionHarness,
  emotionInvokePanel,
  emotionPanel,
  type EmotionHarness,
} from './helpers/emotion-pack.ts';
import { ManualClock } from './helpers/clock.ts';
import { PACKAGE_DIR, callList, isFailed, textOf } from './helpers/world.ts';
import client from '../webui/client.js';

const statePath = (h: EmotionHarness): string =>
  join(h.stateRoot, EMOTION_PACK_ID, 'emotion', 'index.json');

const readState = (h: EmotionHarness): string => readFileSync(statePath(h), 'utf8');

/** 直接读档案文件时用真实类型，不手抄一份会和实现漂移的形状。 */
const stored = (h: EmotionHarness): EmotionData => JSON.parse(readState(h)) as EmotionData;

/**
 * 模块声明了 tool_receipt 注入，壳会把模块提示词正文拼在每条回执前面（detail 通道）。
 * 断言只看回执结果本身：提示词里引用的反例不是她的输出。
 */
const resultOf = (text: string): string => {
  const at = text.lastIndexOf('\n\n');
  return at < 0 ? text : text.slice(at + 2);
};

const jsonOf = <T,>(text: string): T => JSON.parse(resultOf(text)) as T;

/** 合成来信的时间：与夹具时钟（2026-12-18）同一时期，保留期不会把刚写的数据清掉。 */
const RECENT = new Date('2026-12-17T10:00:00Z');

const TOOL_IDS = ['emotion_feel', 'emotion_forget', 'emotion_now', 'emotion_recall'];

/** 「替别人判断感受」的典型说法：任何模型可见输出都不许出现。 */
const OTHER_PERSON_CLAIM =
  /(?:他|她|对方|群友|u-[ab])\s*(?:现在|此刻|一定|肯定|很|在|就是|看起来)?\s*(?:生气|难过|开心|害怕|焦虑|委屈|高兴|伤心)/;

test('情绪模块（默认包内）通过共享校验器：面板可停用、四个工具', () => {
  const files = readPackDirectory(EMOTION_PACK_DIR);
  const result = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(
    result.ok,
    true,
    result.ok ? '' : result.issues.map((issue) => `${issue.code} ${issue.message}`).join('\n'),
  );
  if (!result.ok) return;
  assert.equal(result.playbook.id, EMOTION_PACK_ID);
  assert.equal(result.playbook.panel, 'panel/fields.yaml');
  assert.equal(result.playbook.tests, 'tests/cases.yaml');
  const module = result.modules.find((entry) => entry.id === 'emotion');
  assert.ok(module, 'emotion 模块在默认包里');
  assert.equal(module.enabledBy, 'emotion.enabled');
  assert.deepEqual([...module.inject].sort(), ['tool_receipt', 'turn_event']);
  assert.deepEqual(module.tools.map((tool) => tool.id).sort(), TOOL_IDS);
});

test('单装 emotion、没有 memory 与默认 feeling 时可用：拨动→回捞→注入，全程零网络零模型', async (t) => {
  const h = await emotionHarness(t);
  // 壳的顶层工具仍只有三个入口（list / exec / 只读调试）。
  assert.deepEqual(h.world.tools().map((tool) => tool.name).sort(), ['humanlike_debug', 'humanlike_exec', 'humanlike_list']);

  const listed = textOf(await callList(h.world, EMOTION_SESSION_A));
  assert.match(listed, /- emotion：模块/);
  assert.doesNotMatch(listed, /feeling/);
  assert.doesNotMatch(listed, /memory/);

  // 静态提示词先到。
  const before = await emotionAskPrivate(h, '在吗', RECENT);
  assert.match(before ?? '', /此刻的情绪：/);

  const { after } = await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, person: 'u-a', why: '被夸了', evidence: '你真棒' },
    { operationId: 'op-feel' },
  );
  assert.match(after, /拨了一下喜悦/);
  assert.match(after, /只影响你自己的语气/);

  const now = textOf(await emotionExec(h, 'emotion_now', {}));
  assert.match(now, /此刻情绪：/);
  assert.match(now, /最近一次拨动：喜悦/);
  assert.match(now, /因为：被夸了/);
  assert.match(now, /是谁：u-a/);
  assert.match(now, /依据：你真棒/);
  // 不报内部数值：没有百分比、没有小数。
  assert.doesNotMatch(resultOf(now), /\d+%/);
  assert.doesNotMatch(resultOf(now), /\d\.\d/);

  const recall = textOf(await emotionExec(h, 'emotion_recall', { query: '被夸' }));
  assert.match(recall, /\[e1\]/);
  assert.doesNotMatch(resultOf(recall), OTHER_PERSON_CLAIM);

  const note = await emotionAskPrivate(h, '刚才夸了你', RECENT);
  assert.match(note ?? '', /## 这会儿的感觉/);
  assert.doesNotMatch(resultOf(note ?? ''), OTHER_PERSON_CLAIM);

  // 独立于 memory / 默认 feeling / affinity：只写自己的 emotion 命名空间（#117 起都在默认包下）。
  assert.equal(existsSync(statePath(h)), true, 'emotion 自己的档案写在默认包 emotion 命名空间');
  for (const other of ['memory', 'feeling', 'affinity', 'social', 'corpus', 'humanizer']) {
    assert.equal(existsSync(join(h.stateRoot, EMOTION_PACK_ID, other)), false, `不应写 ${other} 的命名空间`);
  }
  assert.equal(existsSync(join(h.stateRoot, 'humanlike-memory')), false, '也不产生旧家族包目录');
  assert.equal(h.fetchCalls(), 0);
});

test('归因只认当前发言人：person 不在本批发言人就拒绝，不编造谁引起', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  // 首次调用先走 B 级确认；确认后的执行才进入参数校验。
  const { after } = await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'anger', person: 'u-x' },
    { operationId: 'op-bad-person' },
  );
  assert.match(after, /person 只能是当前会话里实际发言的人/);
  // 失败不留任何档案（参数校验在任何副作用之前）。
  assert.equal(existsSync(statePath(h)), false);
});

test('半衰期：固定时钟上档位降一级；delta 0 的拨动不重置衰减起点、不加样本', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T00:00:00Z'));
  const h = await emotionHarness(t, { clock });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.6, person: 'u-a', why: '好事' },
    { operationId: 'op-d1' },
  );

  const joy = AXIS_BY_KEY.get('joy')!;
  const entry = stored(h).self.joy!;
  const samples = stored(h).people['u-a']!.samples;
  // 外部行为：拨完是「高」，过恰好一个半衰期降到「中」。
  // 用附注断言而不是 emotion_now：同一内容换新 operationId 会复用旧回执（壳的既定去重）。
  assert.match((await emotionAskPrivate(h, '在吗', RECENT)) ?? '', /此刻：喜悦高/);

  clock.advance(joy.halfLife * 60_000);
  assert.match((await emotionAskPrivate(h, '在吗', RECENT)) ?? '', /此刻：喜悦中/);

  // 再拨 delta 0：值不变、起点不变、样本不加（否则每轮都会「复活」情绪）。
  const noop = textOf(await emotionExec(h, 'emotion_feel', { axis: 'joy', delta: 0 }));
  assert.match(noop, /没有拨动/);
  assert.doesNotMatch(noop, /拨了一下/);
  assert.equal(stored(h).self.joy!.at, entry.at, 'delta 0 不应重置衰减起点');
  assert.equal(stored(h).people['u-a']!.samples, samples, 'delta 0 不应加样本');
});

test('按人存、按人隔离：A 的感受与记忆不进 B 的附注、检索与导出', async (t) => {
  const h = await emotionHarness(t, { scopes: [EMOTION_SESSION_A, EMOTION_SESSION_B] });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.6, person: 'u-a', why: '和 A 的暗号是桂花' },
    { operationId: 'op-a' },
  );
  assert.ok(stored(h).people['u-a'], 'A 的感受应已建立');

  const noteB = await emotionAskPrivateB(h, '你好', RECENT);
  assert.ok(noteB === null || !noteB.includes('桂花'), `B 不应看到 A 的记忆：\n${noteB ?? ''}`);
  assert.ok(noteB === null || !noteB.includes('对这个人的感受'), 'B 不应看到对 A 的感受');

  const exportB = textOf(
    await emotionExec(h, 'emotion_recall', { export: true }, { session: EMOTION_SESSION_B }),
  );
  assert.doesNotMatch(exportB, /桂花/);
  assert.deepEqual(jsonOf<{ memories: unknown[] }>(exportB).memories, []);
  assert.equal(h.fetchCalls(), 0);
});

test('按人导出、按人删除：导出含归因，删除后不可检索，墓碑保留（C 级逐次确认）', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'sadness', delta: 0.5, person: 'u-a', why: '分别', evidence: '再见' },
    { operationId: 'op-f1' },
  );

  const exported = jsonOf<{ format: string; person: string; memories: Array<{ why: string }> }>(
    textOf(await emotionExec(h, 'emotion_recall', { export: true })),
  );
  assert.equal(exported.format, 'humanlike-emotion-export');
  assert.equal(exported.person, 'u-a');
  assert.equal(exported.memories.length, 1);
  assert.match(exported.memories[0]!.why, /分别/);

  // 删除是 C 级：先有逐次确认请求，确认后才执行。
  const first = await emotionExec(h, 'emotion_forget', { person: 'u-a' }, { operationId: 'op-forget-ask' });
  const pending = (await emotionInvokePanel(h, 'pending')) as Array<{
    id: string;
    level: string;
    tool: { toolId: string };
  }>;
  const request = pending.find((item) => item.tool.toolId === 'emotion_forget');
  assert.ok(request, `应有待确认请求：${textOf(first)}`);
  assert.equal(request.level, 'C');
  await emotionInvokePanel(h, 'confirm', [request.id]);
  const done = textOf(
    await emotionExec(h, 'emotion_forget', { person: 'u-a' }, { operationId: 'op-forget-do' }),
  );
  assert.match(done, /已删除 u-a/);

  const state = stored(h);
  assert.equal(state.people['u-a'], undefined);
  assert.equal(state.memories.length, 0);
  assert.ok(state.tombstones.some((item) => item.personId === 'u-a'), '墓碑只留标识与时间');

  // 参数要变一下：同一内容同一会话会按去重键复用旧回执（壳的既定行为）。
  const afterExport = jsonOf<{ memories: unknown[] }>(
    textOf(await emotionExec(h, 'emotion_recall', { export: true, k: 5 })),
  );
  assert.deepEqual(afterExport.memories, []);
  const recall = textOf(await emotionExec(h, 'emotion_recall', { query: '分别' }));
  assert.match(recall, /没有找到相关的情绪记忆/);
});

test('保留期：超期记忆、按人感受与调节日志在下次写入时清理', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T00:00:00Z'));
  const h = await emotionHarness(t, { clock });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'anger', delta: 0.7, person: 'u-a', why: '旧事' },
    { operationId: 'op-old' },
  );
  const first = stored(h);
  const oldId = first.memories[0]!.id;
  assert.ok(first.people['u-a']);

  // 把这份档案改成 200 天前的（不拨时钟：授权仍在有效期内，只测保留期）。
  const raw = JSON.parse(readState(h)) as EmotionData;
  const old = clock.wallNow().getTime() - 200 * 86_400_000;
  raw.memories[0]!.at = old;
  raw.people['u-a']!.at = old;
  for (const entry of raw.regulationLog) entry.at = old;
  // 另放一个只在旧档里出现的人：保留期应把它整条清掉。
  raw.people['u-old'] = { id: 'u-old', at: old, samples: 1, axes: {} };
  writeFileSync(statePath(h), JSON.stringify(raw));

  await emotionExec(h, 'emotion_feel', { axis: 'trust', delta: 0.2, person: 'u-a', why: '新事' });
  const swept = stored(h);
  assert.equal(swept.memories.some((memory) => memory.id === oldId), false, '超期记忆应被清理');
  assert.equal(swept.people['u-old'], undefined, '超期按人感受应被清理');
  assert.ok(swept.people['u-a'], '刚活动过的人保留');
  assert.equal(swept.regulationLog.some((entry) => entry.at <= old), false, '超期调节日志应被清理');
  assert.equal(
    swept.tombstones.some((item) => item.id === oldId),
    false,
    '保留期清理不是用户删除：不写墓碑',
  );
});

test('与 affinity 分开存：不读也不写交情分，导出里没有分数', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  // 预置一份 affinity 档案（另一个包、另一个模块的命名空间）。
  const affinityPath = join(h.stateRoot, 'humanlike-default', 'affinity', 'bonds.json');
  mkdirSync(dirname(affinityPath), { recursive: true });
  const affinityBefore = JSON.stringify({
    version: 1,
    people: { 'u-a': { score: 88, callAs: '阿甲', firstAt: '', lastAt: '' } },
    groups: {},
  });
  writeFileSync(affinityPath, affinityBefore);

  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'anger', delta: 0.4, why: '被放了鸽子' },
    { operationId: 'op-sep' },
  );

  assert.equal(readFileSync(affinityPath, 'utf8'), affinityBefore, 'emotion 不得写 affinity');
  assert.doesNotMatch(readState(h), /score|交情|好感/);
  const exported = jsonOf<Record<string, unknown>>(
    textOf(await emotionExec(h, 'emotion_recall', { export: true })),
  );
  assert.doesNotMatch(JSON.stringify(exported), /score|交情|好感/);
  const now = textOf(await emotionExec(h, 'emotion_now', {}));
  assert.doesNotMatch(resultOf(now), /交情分是|好感 \d/);
});

/* ── 场景预设：四个 -scene 各一条 ─────────────────────────────── */

async function seeded(t: TestContext, scene: string, scopes: string[] = [EMOTION_SESSION_A, EMOTION_GROUP_SESSION]): Promise<EmotionHarness> {
  const h = await emotionHarness(t, { panel: { 'emotion.scene': scene }, scopes });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(h, 'emotion_feel', { axis: 'joy', delta: 0.6, person: 'u-a', why: '一起喝茶' }, { operationId: `op-${scene}-p` });
  await emotionAskGroup(h, '大家好', 'u-b', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'trust', delta: 0.4, why: '群里很热闹' },
    { session: EMOTION_GROUP_SESSION, operationId: `op-${scene}-g` },
  );
  return h;
}

test('scene default：私聊与群聊都注入；私聊带对人的感受，群聊没有；预设不改档案', async (t) => {
  const h = await seeded(t, 'default');
  const before = readState(h);
  const priv = await emotionAskPrivate(h, '在吗', RECENT);
  assert.match(priv ?? '', /## 这会儿的感觉/);
  assert.match(priv ?? '', /对这个人的感受/);
  const group = await emotionAskGroup(h, '在吗', 'u-b', RECENT);
  assert.match(group ?? '', /## 这会儿的感觉/);
  assert.doesNotMatch(group ?? '', /对这个人的感受/);
  // 注入只是读：预设切换或读附注都不改档案与统计。
  assert.equal(readState(h), before, '附注不应改档案');
});

test('scene group：只在群聊注入，私聊连静态正文也不注入', async (t) => {
  const h = await seeded(t, 'group');
  const priv = await emotionAskPrivate(h, '在吗', RECENT);
  assert.ok(priv === null || !priv.includes('## 这会儿的感觉'), `group 预设不应注入私聊：\n${priv ?? ''}`);
  assert.ok(priv === null || !priv.includes('此刻的情绪：'), '场景不符时静态正文也收掉');
  const group = await emotionAskGroup(h, '在吗', 'u-b', RECENT);
  assert.match(group ?? '', /## 这会儿的感觉/);
});

test('scene private：只在私聊注入，群聊连静态正文也不注入', async (t) => {
  const h = await seeded(t, 'private');
  const priv = await emotionAskPrivate(h, '在吗', RECENT);
  assert.match(priv ?? '', /## 这会儿的感觉/);
  const group = await emotionAskGroup(h, '在吗', 'u-b', RECENT);
  assert.ok(group === null || !group.includes('## 这会儿的感觉'), `private 预设不应注入群聊：\n${group ?? ''}`);
  assert.ok(group === null || !group.includes('此刻的情绪：'), '场景不符时静态正文也收掉');
});

test('scene quiet：完全不注入（含静态正文），工具仍可用', async (t) => {
  const h = await seeded(t, 'quiet');
  const priv = await emotionAskPrivate(h, '在吗', RECENT);
  assert.ok(priv === null || !priv.includes('## 这会儿的感觉'), `quiet 预设不应注入：\n${priv ?? ''}`);
  assert.ok(priv === null || !priv.includes('此刻的情绪：'), 'quiet 预设连静态正文也不注入');
  const group = await emotionAskGroup(h, '在吗', 'u-b', RECENT);
  assert.ok(group === null || !group.includes('## 这会儿的感觉'), `quiet 预设不应注入：\n${group ?? ''}`);
  const now = textOf(await emotionExec(h, 'emotion_now', {}));
  assert.match(now, /此刻情绪：/);
});

test('场景预设在纯函数层同口径：default/group/private/quiet 对私聊与群聊的取舍', () => {
  assert.equal(sceneAllows('default', 'private', false), true);
  assert.equal(sceneAllows('default', 'group', true), true);
  assert.equal(sceneAllows('default', 'private', true), false, '工作场景私聊不注入');
  assert.equal(sceneAllows('group', 'private', false), false);
  assert.equal(sceneAllows('group', 'group', false), true);
  assert.equal(sceneAllows('private', 'group', false), false);
  assert.equal(sceneAllows('private', 'private', false), true);
  assert.equal(sceneAllows('private', 'private', true), false);
  assert.equal(sceneAllows('quiet', 'group', false), false);
  assert.equal(sceneAllows('quiet', 'private', false), false);
});

/* ── 群聊、工作场景与隐私 ─────────────────────────────────────── */

test('群聊只有群级：person 参数被拒，群附注不带任何个人内容', async (t) => {
  const h = await emotionHarness(t, { scopes: [EMOTION_SESSION_A, EMOTION_GROUP_SESSION] });
  await emotionAskGroup(h, '大家好', 'u-b', RECENT);
  const { after: rejected } = await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', person: 'u-b' },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-group-person' },
  );
  assert.match(rejected, /person 只在本人私聊里可用/);

  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, why: '群里很热闹' },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-group' },
  );
  const memory = stored(h).memories[0]!;
  assert.equal(memory.personId, undefined);
  assert.equal(memory.groupId, 'group:g1');
  const group = await emotionAskGroup(h, '在吗', 'u-b', RECENT);
  assert.match(group ?? '', /## 这会儿的感觉/);
  assert.doesNotMatch(group ?? '', /对这个人的感受/);
  assert.doesNotMatch(group ?? '', /u-b/);
});

test('工作场景不注入按人的私人内容，检索也读不到', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'sadness', delta: 0.6, person: 'u-a', why: '私事：桂花' },
    { operationId: 'op-work' },
  );
  const workNote = await emotionAskPrivate(h, '这段源码报错，帮我看看堆栈', RECENT);
  assert.match(workNote ?? '', /此刻的情绪：/, '静态提示词仍到');
  assert.doesNotMatch(workNote ?? '', /## 这会儿的感觉/);
  assert.doesNotMatch(workNote ?? '', /桂花/);
  const recall = textOf(await emotionExec(h, 'emotion_recall', { query: '桂花' }));
  assert.match(recall, /没有找到相关的情绪记忆/);
});

/* ── 调节策略与「只说自己」 ───────────────────────────────────── */

test('Gross 调节四类只作用于自身表达：选中策略，行文只说自己的语气', () => {
  const at0 = (axes: Record<string, { value: number; at: number }>) => snapshotAxes(axes, 0);
  const suppression = regulate(at0({ anger: { value: 0.8, at: 0 } }));
  assert.equal(suppression.strategy, 'expressive-suppression');
  const attention = regulate(at0({ sadness: { value: 0.8, at: 0 } }));
  assert.equal(attention.strategy, 'attention-deployment');
  const reappraisal = regulate(at0({ trust: { value: 0.7, at: 0 } }));
  assert.equal(reappraisal.strategy, 'cognitive-reappraisal');
  const situation = regulate(at0({ joy: { value: 0.7, at: 0 } }));
  assert.equal(situation.strategy, 'situation-selection');
  const none = regulate(at0({}));
  assert.equal(none.strategy, 'none');

  for (const regulation of [suppression, attention, reappraisal, situation]) {
    assert.doesNotMatch(regulation.line, /他|她|对方|群友|u-[ab]/, regulation.line);
    assert.doesNotMatch(regulation.line, OTHER_PERSON_CLAIM);
  }
});

test('提示词写明只影响自身表达、不替他人判断；附注与回执不产出他人情绪结论', async (t) => {
  const prompt = readFileSync(join(EMOTION_PACK_DIR, 'modules', 'emotion', 'prompt.md'), 'utf8');
  assert.match(prompt, /不替别人判断感受/);
  assert.match(prompt, /只调节你自己的表达/);

  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'anger', delta: 0.7, why: '对方迟到', evidence: '等了一小时' },
    { operationId: 'op-own' },
  );
  const note = await emotionAskPrivate(h, '你怎么了', RECENT);
  assert.match(note ?? '', /调节：表达抑制/);
  assert.doesNotMatch(resultOf(note ?? ''), OTHER_PERSON_CLAIM);
  assert.doesNotMatch(resultOf(textOf(await emotionExec(h, 'emotion_now', {}))), OTHER_PERSON_CLAIM);
  assert.doesNotMatch(
    resultOf(textOf(await emotionExec(h, 'emotion_recall', { query: '迟到' }))),
    OTHER_PERSON_CLAIM,
  );
});

/* ── 面板、预算与停用 ─────────────────────────────────────────── */

test('面板停用：模块不挂载、不注入，工具不可用', async (t) => {
  const h = await emotionHarness(t, { modules: { 'emotion.enabled': false } });
  const note = await emotionAskPrivate(h, '在吗', RECENT);
  assert.equal(note, null);
  const listed = textOf(await callList(h.world, EMOTION_SESSION_A));
  assert.doesNotMatch(listed, /- emotion：模块/);
  // 不只看 list：真的调一次工具，必须是不可用/未授权，而不是照常执行。
  const denied = await emotionExec(h, 'emotion_now', {});
  assert.ok(isFailed(denied), `停用后工具应失败：${textOf(denied)}`);
  assert.match(textOf(denied), /未授权|不可用|未挂载|不挂载/);
});

test('注入预算：面板值夹到范围内，附注不超过预算', () => {
  assert.equal(budgetOf(undefined), 320);
  assert.equal(budgetOf(1), 80);
  assert.equal(budgetOf(99999), 1200);
  assert.equal(budgetOf('x'), 320);

  const data: EmotionData = {
    version: 1,
    nextId: 1,
    self: { joy: { value: 0.9, at: 0 }, anger: { value: 0.9, at: 0 } },
    people: { 'u-a': { id: 'u-a', at: 0, samples: 3, axes: { joy: { value: 0.8, at: 0 } } } },
    memories: [],
    tombstones: [],
    regulationLog: [],
  };
  const scope = emotionScopeOf(new Set(['private:u-a']), new Set(['u-a']), new Set(), 'sess-a', 'default');
  const note = renderEmotionNote(data, scope, { now: 0, budget: 80 });
  assert.ok(note !== undefined);
  assert.ok(note.length <= 80, `附注超预算：${note.length}`);
});

/* ── 八轴与活性 ──────────────────────────────────────────────── */

test('八轴齐全、每轴有基线与半衰期；明显偏离才进活性列表', () => {
  assert.deepEqual(
    EMOTION_AXES.map((axis) => axis.key),
    ['joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation'],
  );
  for (const axis of EMOTION_AXES) {
    assert.ok(axis.halfLife > 0);
    assert.ok(axis.base >= 0 && axis.base < 1);
  }
  assert.deepEqual(activeAxes(snapshotAxes({}, 0)), []);
  const active = activeAxes(snapshotAxes({ joy: { value: 0.9, at: 0 } }, 0));
  assert.equal(active[0]?.key, 'joy');
  assert.ok(active[0]!.excess > 0.5);
});

test('档位与活性列表同一条线：基线附近两边说法一致（审查 L12）', () => {
  // 没动过的轴不给档位：八轴都按自己的基线判，不按 0 判。
  for (const axis of EMOTION_AXES) assert.equal(band(axis.base, axis.base), '', axis.key);
  // 愤怒基线 0.03：0.11 超出 0.08，活性列表里有它，档位也要说话。
  assert.ok(activeAxes(new Map([['anger', 0.11]])).some((axis) => axis.key === 'anger'));
  assert.equal(band(0.11, 0.03), '低');
  // 喜悦基线 0.12：0.16 只超出 0.04，两边都不算它动了。
  assert.ok(!activeAxes(new Map([['joy', 0.16]])).some((axis) => axis.key === 'joy'));
  assert.equal(band(0.16, 0.12), '');
});

test('情绪面板：每个已声明面板都有 mount；snapshot / setScene / 导出 / 删除走 RPC', async (t) => {
  const h = await emotionHarness(t);
  const declared = h.world.webUi().panels ?? [];
  for (const panel of declared) {
    assert.ok(client.panels[panel.id], `已声明面板 ${panel.id} 缺浏览器端 mount`);
  }

  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, person: 'u-a', why: '面板' },
    { operationId: 'op-panel' },
  );
  const snapshot = (await emotionPanel(h, 'snapshot')) as {
    scene: string;
    scenes: string[];
    counts: { people: number; memories: number };
    people: Array<{ id: string; summary: string }>;
  };
  assert.equal(snapshot.scene, 'default');
  assert.deepEqual(snapshot.scenes, ['default', 'group', 'private', 'quiet']);
  assert.ok(snapshot.counts.memories >= 1);
  // 人物摘要只列明显起来的轴，并且用中文轴名（审查 L14）。
  assert.equal(snapshot.people[0]?.id, 'u-a');
  assert.match(snapshot.people[0]?.summary ?? '', /喜悦/);
  assert.doesNotMatch(snapshot.people[0]?.summary ?? '', /trust|信任/, '没动过的基线不进摘要');
  assert.doesNotMatch(snapshot.people[0]?.summary ?? '', /[a-z]/, '摘要不打印原键名');

  const stateBefore = readState(h);
  const saved = (await emotionPanel(h, 'setScene', ['quiet'])) as { scene: string };
  assert.equal(saved.scene, 'quiet');
  assert.equal(((await emotionPanel(h, 'snapshot')) as { scene: string }).scene, 'quiet');
  assert.equal(readState(h), stateBefore, '场景预设只改设置，不改情绪档案与统计');

  const exported = (await emotionPanel(h, 'exportPerson', ['u-a'])) as {
    person: string;
    memories: unknown[];
  };
  assert.equal(exported.person, 'u-a');
  assert.ok(exported.memories.length >= 1);

  const deleted = (await emotionPanel(h, 'deletePerson', ['u-a'])) as { text: string };
  assert.match(deleted.text, /已删除/);
  assert.equal(
    ((await emotionPanel(h, 'snapshot')) as { counts: { people: number } }).counts.people,
    0,
  );
});

/* ── #19 P0：作用域、归因、检索、导出与坏档 ─────────────────── */

test('emotion_forget all：只删当前作用域可见的记录（含无 personId 的会话记忆）', async (t) => {
  const h = await emotionHarness(t, { scopes: [EMOTION_SESSION_A, EMOTION_GROUP_SESSION] });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '带人的' },
    { operationId: 'op-all-1' },
  );
  // 同一私聊里不给 person 的一条：它没有 personId，只能靠谈话键归属。
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'trust', delta: 0.3, why: '不带人的' },
    { operationId: 'op-all-2' },
  );
  await emotionAskGroup(h, '大家好', 'u-b', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.3, why: '群里的' },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-all-3' },
  );
  assert.equal(stored(h).memories.length, 3);

  const { after } = await emotionAuthorizeAndExec(h, 'emotion_forget', { all: true }, { operationId: 'op-all-del' });
  assert.match(after, /已删除/);
  const left = stored(h);
  assert.deepEqual(left.memories.map((memory) => memory.why), ['群里的'], '只该剩群级那条');
  assert.equal(left.people['u-a'], undefined, '私聊可见的按人感受一起删');
});

test('emotion_forget all 在工作场景只清群级：不删该人的私人档案', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '私人事' },
    { operationId: 'op-work-1' },
  );
  // 这封来信被判定为工作请求：当轮 triggers 带 scene_work。
  await emotionAskPrivate(h, '这段源码报错，帮我看看堆栈', RECENT);
  const { after } = await emotionAuthorizeAndExec(h, 'emotion_forget', { all: true }, { operationId: 'op-work-2' });
  assert.match(after, /已删除/);
  const state = stored(h);
  assert.ok(state.people['u-a'], '工作场景不删私人感受');
  assert.ok(state.memories.some((memory) => memory.personId === 'u-a'), '工作场景不删私人记忆');
});

test('emotion_forget all 在身份不明时给明确结果，不抛错', async (t) => {
  const h = await emotionHarness(t, { scopes: [EMOTION_SESSION_A, 'sess-x'] });
  await emotionAsk(h, '在吗', { senderKey: '', sessionKey: 'sess-x', sender: '', at: RECENT });
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, why: '匿名会话' },
    { session: 'sess-x', operationId: 'op-x1' },
  );
  assert.equal(stored(h).memories.length, 1);
  const { after } = await emotionAuthorizeAndExec(
    h,
    'emotion_forget',
    { all: true },
    { session: 'sess-x', operationId: 'op-x2' },
  );
  assert.match(after, /当前会话 sess-x/);
  assert.doesNotMatch(after, /无法确定/);
  assert.equal(stored(h).memories.length, 0);
});

test('person 写路径与读路径同宽：工作场景不写按人感受', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '这段源码报错，帮我看看堆栈', RECENT);
  const { after } = await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', person: 'u-a' },
    { operationId: 'op-work-person' },
  );
  assert.match(after, /person 只能是当前私聊对象/);
  assert.equal(existsSync(statePath(h)), false, '被拒的写入不留档案');
});

test('不自动归因：私聊里没给 person 就不写按人感受', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, why: '没说是谁' },
    { operationId: 'op-no-person' },
  );
  const state = stored(h);
  assert.deepEqual(Object.keys(state.people), [], '不把私聊里的情绪算到对方头上');
  assert.equal(state.memories[0]!.personId, undefined);
  assert.equal(state.memories[0]!.who, undefined);
});

test('检索有相关度下限：不相干的查询不返回，也不在附注里说「想起」', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, person: 'u-a', why: '桂花茶很好喝' },
    { operationId: 'op-rel' },
  );
  const miss = textOf(await emotionExec(h, 'emotion_recall', { query: '量子力学' }));
  assert.match(miss, /没有找到相关的情绪记忆/);
  const note = await emotionAskPrivate(h, '量子力学怎么入门', RECENT);
  assert.ok(note === null || !note.includes('想起'), `不该硬凑一条：\n${note ?? ''}`);
  const hit = textOf(await emotionExec(h, 'emotion_recall', { query: '桂花' }));
  assert.match(hit, /桂花茶/);
});

test('导出有上限：最多 200 条并说明截断', async (t) => {
  // 夹具日期写死，exportBundle 按 180 天保留期过滤，时钟必须钉住。
  const h = await emotionHarness(t, { clock: new ManualClock() });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '第一条' },
    { operationId: 'op-cap' },
  );
  const raw = stored(h);
  raw.memories = Array.from({ length: 250 }, (_, i) => ({
    id: `e${i + 1}`,
    at: RECENT.getTime() + i,
    channel: 'private:u-a',
    personId: 'u-a',
    label: '喜悦',
    axes: { joy: 0.5 },
    why: `第 ${i + 1} 条`,
    salience: 0.1,
  }));
  raw.nextId = 251;
  writeFileSync(statePath(h), JSON.stringify(raw));
  const exported = jsonOf<{
    memories: Array<{ axes: Record<string, number> }>;
    total: number;
    limit: number;
    truncated: boolean;
    note?: string;
  }>(textOf(await emotionExec(h, 'emotion_recall', { export: true })));
  assert.equal(exported.memories.length, EMOTION_EXPORT_MAX);
  assert.equal(exported.total, 250);
  assert.equal(exported.limit, EMOTION_EXPORT_MAX);
  assert.equal(exported.truncated, true);
  assert.ok(exported.note);
  // 数据出口保留数值；普通回执（now / recall / feel）只给档位词，另有断言。
  assert.equal(typeof exported.memories[0]!.axes['joy'], 'number');
});

test('按人上限：读档与写路径同一淘汰规则（最近活跃优先，不按 id 字典序）', () => {
  const data = emptyEmotionData();
  for (let i = 0; i < EMOTION_PERSON_CAP + 1; i += 1) {
    const id = `u-${String(i).padStart(3, '0')}`;
    data.people[id] = { id, at: i, samples: i, axes: {} };
  }
  // 字典序最小的人改成最近活跃：按 id 淘汰会错删它。
  data.people['u-000']!.at = 10_000;
  assert.equal(trimPeople(data), 1);
  assert.ok(data.people['u-000'], '最近活跃的人保留');
  assert.equal(data.people['u-001'], undefined, '最久没活动的人被淘汰');

  const raw = { ...emptyEmotionData(), people: {} as Record<string, unknown> };
  for (let i = 0; i < EMOTION_PERSON_CAP + 1; i += 1) {
    const id = `u-${String(i).padStart(3, '0')}`;
    raw.people[id] = { id, at: i, samples: i, axes: {} };
  }
  (raw.people['u-000'] as { at: number }).at = 10_000;
  const kept = readEmotionArchive(raw).data.people;
  assert.equal(Object.keys(kept).length, EMOTION_PERSON_CAP);
  assert.ok(kept['u-000'], '读档也保留最近活跃的人');
  assert.equal(kept['u-001'], undefined, '读档不按 id 字典序丢人');
});

test('坏档：附注跳过并标记，工具路径明确报错', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  mkdirSync(dirname(statePath(h)), { recursive: true });
  writeFileSync(statePath(h), JSON.stringify({ version: 999 }));
  const note = await emotionAskPrivate(h, '在吗', RECENT);
  assert.match(note ?? '', /情绪附注已跳过/);
  assert.doesNotMatch(note ?? '', /## 这会儿的感觉/);
  const now = textOf(await emotionExec(h, 'emotion_now', {}));
  assert.match(now, /旧档已丢弃/);
});

test('按人感受也按半衰期衰减：一个半衰期后档位降一级', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T00:00:00Z'));
  const h = await emotionHarness(t, { clock });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.6, person: 'u-a', why: '一起喝茶' },
    { operationId: 'op-pd' },
  );
  assert.match((await emotionAskPrivate(h, '在吗', RECENT)) ?? '', /对这个人的感受：喜悦高/);
  clock.advance(AXIS_BY_KEY.get('joy')!.halfLife * 60_000);
  assert.match((await emotionAskPrivate(h, '在吗', RECENT)) ?? '', /对这个人的感受：喜悦中/);
});

test('B 级授权显式：feel 的待确认请求标 B，不是借 A 级只读授权', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionExec(h, 'emotion_feel', { axis: 'joy' }, { operationId: 'op-b-ask' });
  const pending = (await emotionInvokePanel(h, 'pending')) as Array<{
    id: string;
    level: string;
    tool: { toolId: string };
  }>;
  const request = pending.find((item) => item.tool.toolId === 'emotion_feel');
  assert.ok(request);
  assert.equal(request.level, 'B');
});

test('与 affinity 不读：预置的交情称呼不进附注、回执或导出', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  const affinityPath = join(h.stateRoot, 'humanlike-default', 'affinity', 'bonds.json');
  mkdirSync(dirname(affinityPath), { recursive: true });
  writeFileSync(
    affinityPath,
    JSON.stringify({
      version: 1,
      people: { 'u-a': { score: 88, callAs: '阿甲', firstAt: '', lastAt: '' } },
      groups: {},
    }),
  );
  const note = await emotionAskPrivate(h, '你怎么了', RECENT);
  assert.doesNotMatch(note ?? '', /阿甲/);
  assert.doesNotMatch(textOf(await emotionExec(h, 'emotion_now', {})), /阿甲/);
  assert.doesNotMatch(textOf(await emotionExec(h, 'emotion_recall', { export: true })), /阿甲/);
});

test('回执范围：同群换人重新导出情绪档案，只为实际导出各记一次审计', async (t) => {
  const session = EMOTION_GROUP_SESSION;
  const h = await emotionHarness(t, { scopes: [session] });
  const auditPath = join(h.dataDir, 'humanlike-remake', 'export-audit.json');
  const audited = () => {
    const log = JSON.parse(readFileSync(auditPath, 'utf8')) as { entries: ExportAuditEntry[] };
    return log.entries.map(({ scope }) => [scope.session, scope.subject]);
  };
  const download = (operationId: string) =>
    emotionExec(h, 'emotion_recall', { export: true }, { session, operationId });

  await emotionAskGroup(h, '在吗', 'u-a');
  const first = await download('op-export-a');
  assert.equal(isFailed(first), false, textOf(first));
  assert.equal(jsonOf<{ manifest: ScopeExportManifest }>(textOf(first)).manifest.scope.subject, 'u-a');
  assert.deepEqual(audited(), [[session, 'u-a']]);

  await emotionAskGroup(h, '我也在', 'u-b');
  const denied = await download('op-export-a');
  assert.equal(isFailed(denied), true, textOf(denied));
  assert.match(textOf(denied), /作用域/);
  assert.doesNotMatch(textOf(denied), /u-a|op-export-a/);
  assert.deepEqual(audited(), [[session, 'u-a']]);

  const fresh = await download('op-export-b');
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.equal(jsonOf<{ manifest: ScopeExportManifest }>(textOf(fresh)).manifest.scope.subject, 'u-b');
  assert.doesNotMatch(textOf(fresh), /u-a|op-export-a/);
  assert.deepEqual(audited(), [[session, 'u-a'], [session, 'u-b']]);
  const replay = await download('op-export-b-again');
  assert.equal(textOf(replay), textOf(fresh));
  assert.deepEqual(audited(), [[session, 'u-a'], [session, 'u-b']]);
});

test('群级 id/all 删除与群级导出', async (t) => {
  const h = await emotionHarness(t, { scopes: [EMOTION_SESSION_A, EMOTION_GROUP_SESSION] });
  await emotionAskGroup(h, '大家好', 'u-b', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, why: '群里的事' },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-g1' },
  );
  const id = stored(h).memories[0]!.id;
  const exported = jsonOf<{ group: string; memories: unknown[] }>(
    textOf(await emotionExec(h, 'emotion_recall', { export: true }, { session: EMOTION_GROUP_SESSION })),
  );
  assert.equal(exported.group, 'group:g1');
  assert.equal(exported.memories.length, 1);

  const byId = await emotionAuthorizeAndExec(
    h,
    'emotion_forget',
    { id },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-g2' },
  );
  assert.match(byId.after, /已删除/);
  assert.equal(stored(h).memories.length, 0);

  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'trust', delta: 0.4, why: '再来一条' },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-g3' },
  );
  const all = await emotionAuthorizeAndExec(
    h,
    'emotion_forget',
    { all: true },
    { session: EMOTION_GROUP_SESSION, operationId: 'op-g4' },
  );
  assert.match(all.after, /群 group:g1/);
  assert.equal(stored(h).memories.length, 0);
});

/* ── 代码级独立 ─────────────────────────────────────────────── */

test('实现不 import memory 或 feeling：家族包各走各的档案', () => {
  const root = join(PACKAGE_DIR, 'src', 'implementations');
  // 明确文件清单，不遍历目录：目录里有子目录或临时文件时不会崩，也不会漏检。
  const files = [
    join(root, 'emotion.ts'),
    join(root, 'emotion', 'types.ts'),
    join(root, 'emotion', 'store.ts'),
    join(root, 'emotion', 'note.ts'),
    join(root, 'emotion', 'tools.ts'),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /from\s+['"][^'"]*\bmemory[^'"]*['"]/, `${file} 不应 import memory`);
    assert.doesNotMatch(source, /from\s+['"][^'"]*\bfeeling[^'"]*['"]/, `${file} 不应 import feeling`);
    assert.doesNotMatch(source, /from\s+['"][^'"]*\bsocial[^'"]*['"]/, `${file} 不应 import social`);
  }
});


test('面板清空后新记忆不复用旧 id：emotion_now 与召回仍看得见（审查 H18）', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '清空前的' },
    { operationId: 'op-reuse-1' },
  );
  const before = stored(h);
  assert.deepEqual(before.memories.map((memory) => memory.id), ['e1']);
  const cleared = (await emotionPanel(h, 'deleteAll', [true])) as { text: string };
  assert.match(cleared.text, /已清空/);
  assert.ok(stored(h).nextId > 1, '清空后 id 计数器不回退');

  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, person: 'u-a', why: '清空后的新记忆' },
    { operationId: 'op-reuse-2' },
  );
  const after = stored(h);
  assert.deepEqual(after.memories.map((memory) => memory.id), ['e2']);
  const now = textOf(await emotionExec(h, 'emotion_now', {}));
  assert.match(now, /清空后的新记忆/);
  const recall = textOf(await emotionExec(h, 'emotion_recall', { query: '清空后' }));
  assert.match(recall, /清空后的新记忆/);
});


/* ── 墓碑只按 id 比、面板保留期与空查询（审查 M24 / M27 / M78） ── */

test('删掉一条记忆后，同一句理由的新记忆照常可见（审查 M24）', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '同一句理由' },
    { operationId: 'op-same-1' },
  );
  const deleted = (await emotionPanel(h, 'deletePerson', ['u-a'])) as { text: string };
  assert.match(deleted.text, /已删除/);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.5, person: 'u-a', why: '同一句理由' },
    { operationId: 'op-same-2' },
  );
  const now = textOf(await emotionExec(h, 'emotion_now', {}));
  assert.match(now, /同一句理由/, '同正文的新记忆不该被旧墓碑按正文压掉');
  const listed = (await emotionPanel(h, 'memories', ['同一句理由'])) as unknown[];
  assert.equal(listed.length, 1);
});

test('面板只读路径也按保留期过滤：超期的人与记忆不再显示（审查 M27）', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T00:00:00Z'));
  const h = await emotionHarness(t, { clock });
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '很久以前的事' },
    { operationId: 'op-stale' },
  );
  const raw = JSON.parse(readState(h)) as EmotionData;
  const old = clock.wallNow().getTime() - 200 * 86_400_000;
  raw.memories[0]!.at = old;
  raw.people['u-a']!.at = old;
  writeFileSync(statePath(h), JSON.stringify(raw));
  assert.deepEqual(await emotionPanel(h, 'people', []), []);
  assert.deepEqual(await emotionPanel(h, 'memories', []), []);
  const snapshot = (await emotionPanel(h, 'snapshot', [])) as {
    counts: { people: number; memories: number };
  };
  assert.equal(snapshot.counts.people, 0);
  assert.equal(snapshot.counts.memories, 0);
});

test('记忆搜索框清空就是不过滤：空串不报参数错（审查 M78）', async (t) => {
  const h = await emotionHarness(t);
  await emotionAskPrivate(h, '在吗', RECENT);
  await emotionAuthorizeAndExec(
    h,
    'emotion_feel',
    { axis: 'joy', delta: 0.4, person: 'u-a', why: '清空搜索框' },
    { operationId: 'op-empty-query' },
  );
  for (const query of ['', '   ']) {
    const listed = (await emotionPanel(h, 'memories', [query])) as { why: string }[];
    assert.equal(listed.length, 1, `查询 ${JSON.stringify(query)} 应返回全部`);
  }
});
