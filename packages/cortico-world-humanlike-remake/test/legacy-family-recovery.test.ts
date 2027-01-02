/**
 * #117 缺档兜底。真实工具生成两条合成记录，临时旧档保留删除前的内容。
 * 只在模拟宿主的临时数据目录中操作，不接网络和真实用户。
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DEFAULT_PACK_ID,
  HumanlikeRemakeWorld,
  LEGACY_FAMILY_STATE_MARKER,
  ModuleStateStore,
  sessionScope,
} from '../src/index.ts';
import { readCorpusArchive } from '../src/implementations/corpus/store.ts';
import { recordScopeOf } from '../src/implementations/memory/scope.ts';
import { legacyRecoveryFor } from '../src/legacy-family-recovery.ts';
import { groupDataScopeOf, personDataScopeOf } from '../src/implementations/social/scope.ts';
import { SOCIAL_STATE_NAME, SOCIAL_STATE_VERSION } from '../src/implementations/social/types.ts';
import { migrateLegacyFamilyState } from '../src/state.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { SUPPRESSION_FILE, TombstoneLedger, deriveTombstoneKey } from '../src/tombstones.ts';
import {
  CORPUS_SESSION_A,
  corpusAsk,
  corpusAskPrivate,
  corpusAuthorizeAndExec,
  corpusExec,
  corpusHarness,
  corpusInvokePanel,
} from './helpers/corpus-pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { writeSettings } from './helpers/grants.ts';
import { PACKAGE_DIR, pushIncoming, textOf } from './helpers/world.ts';
import {
  MEMORY_GROUP_SESSION,
  MEMORY_SESSION_A,
  MEMORY_SESSION_B,
  memoryAskPrivate,
  memoryAskPrivateB,
  memoryAuthorizeAndExec,
  memoryExec,
  memoryHarness,
  type MemoryHarness,
  memoryPanel,
} from './helpers/memory-pack.ts';

async function startAgain(t: TestContext, h: MemoryHarness): Promise<HumanlikeRemakeWorld> {
  const world = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  t.after(() => world.stop());
  await world.start(makeFakeHost());
  return world;
}

function keepOldCopy(root: string, moduleId: 'memory' | 'corpus') {
  const primary = join(root, DEFAULT_PACK_ID, moduleId, 'index.json');
  const legacy = join(root, `humanlike-${moduleId}`, moduleId, 'index.json');
  mkdirSync(dirname(legacy), { recursive: true });
  copyFileSync(primary, legacy);
  const old = readFileSync(legacy);
  return {
    primary,
    legacy,
    old,
    loseCurrent() {
      rmSync(primary);
    },
    assertReadOnly() {
      assert.deepEqual(readFileSync(legacy), old, '保留原始旧档');
      assert.equal(existsSync(primary), false, '读取不应重建新档');
    },
  };
}

test('旧键兜底：记忆面板仍能读未删条目，搜索和详情不复活已删正文', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '纸鸢落在门口。' });
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '她喜欢桂花茶。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const list = () => memoryPanel(h, 'search', ['']) as Promise<Array<{ id: string; text: string }>>;
  const before = await list();
  const id = before.find((item) => item.text.includes('纸鸢'))!.id;
  const kept = before.find((item) => item.text.includes('桂花茶'))!.id;
  await memoryPanel(h, 'remove', [id]);
  assert.deepEqual((await list()).map((item) => item.id), [kept]);

  archive.loseCurrent();
  assert.deepEqual((await list()).map((item) => item.id), [kept]);
  await assert.rejects(async () => memoryPanel(h, 'get', [id]), /没有找到记忆/);
  assert.match(JSON.stringify(await memoryPanel(h, 'get', [kept])), /桂花茶/);
  archive.assertReadOnly();

  // 正常写入只发布裁剪后的新档，不把被删除的正文顺带存回去。
  await memoryPanel(h, 'pin', [kept, true]);
  assert.doesNotMatch(readFileSync(archive.primary, 'utf8'), /纸鸢/);
  assert.deepEqual(readFileSync(archive.legacy), archive.old);
  assert.equal((await memoryPanel(h, 'get', [kept]) as { pinned: boolean }).pinned, true);
});

test('旧键兜底：语料检索和首次导出都排除已删来源，其他来源仍可读', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '纸鸢落在门口。' });
  await corpusExec(h, 'corpus_import_paste', { text: '她喜欢桂花茶。' });
  const archive = keepOldCopy(h.stateRoot, 'corpus');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_forget', { source: 's1' });
  assert.match(after, /不可再检索/);
  assert.doesNotMatch(textOf(await corpusExec(h, 'corpus_recall', { query: '门口' })), /纸鸢/);

  archive.loseCurrent();
  const recall = textOf(await corpusExec(h, 'corpus_recall', { query: '纸鸢' }));
  const exported = textOf(await corpusExec(h, 'corpus_export', {}));
  assert.doesNotMatch(recall, /纸鸢落在门口/);
  assert.doesNotMatch(exported, /纸鸢/);
  assert.match(exported, /桂花茶/);
  archive.assertReadOnly();
});

test('迁移标记与新档同缺：重启补迁移仍遵守删除记录，保留未删除的记忆', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '蓝色风车在河边。' });
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '她想吃芋圆。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const before = (await memoryPanel(h, 'search', [''])) as Array<{ id: string; text: string }>;
  const id = before.find((item) => item.text.includes('风车'))!.id;
  await memoryPanel(h, 'remove', [id]);
  await h.world.stop();
  archive.loseCurrent();
  assert.equal(existsSync(join(h.stateRoot, LEGACY_FAMILY_STATE_MARKER)), false);

  const world = await startAgain(t, h);
  assert.ok(existsSync(join(h.stateRoot, LEGACY_FAMILY_STATE_MARKER)));
  const invoke = world.webUi().invoke!;
  const rows = await invoke('memory', 'search', ['']);
  assert.doesNotMatch(JSON.stringify(rows), /风车/);
  assert.match(JSON.stringify(rows), /芋圆/);
});

test('补迁移：有删除记录但未命中旧副本，原有两个文件逐字节保留', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const remember = (text: string) => memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  await remember('秋天一起坐船。');
  const archive = keepOldCopy(h.stateRoot, 'memory');
  await remember('临时的票号。');
  await memoryPanel(h, 'remove', ['m2']);
  await h.world.stop();
  archive.loseCurrent();

  await startAgain(t, h);
  assert.deepEqual(readFileSync(archive.primary), archive.old);
  assert.deepEqual(readFileSync(archive.legacy), archive.old);
});

test('旧键兜底：无法验证删除记录时不显示正文，也不把空档写回', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '青石小径。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const rows = (await memoryPanel(h, 'search', [''])) as Array<{ id: string }>;
  await memoryPanel(h, 'remove', [rows[0]!.id]);
  const suppression = join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE);
  assert.ok(existsSync(suppression));
  archive.loseCurrent();
  writeFileSync(suppression, '{', 'utf8');
  await assert.rejects(async () => memoryPanel(h, 'search', ['']), /旧档恢复被拒/);
  archive.assertReadOnly();
});

test('补迁移时不解释无关的旧状态文件，坏档仍按原字节复制并在读取时才报错', async (t) => {
  const h = await memoryHarness(t);
  const legacy = join(h.stateRoot, 'humanlike-social', 'social', 'index.json');
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, '{', 'utf8');
  await h.world.stop();
  await startAgain(t, h);
  const target = join(h.stateRoot, DEFAULT_PACK_ID, 'social', 'index.json');
  assert.equal(readFileSync(target, 'utf8'), '{');
  assert.ok(existsSync(join(h.stateRoot, LEGACY_FAMILY_STATE_MARKER)));
  const store = new ModuleStateStore(h.stateRoot, DEFAULT_PACK_ID, 'social', () => undefined);
  assert.throws(() => store.read('index'), /JSON/);
});

async function mentionedPerson(t: TestContext) {
  const session = MEMORY_GROUP_SESSION;
  const h = await memoryHarness(t, { scopes: [session] });
  for (const openid of ['u-a', 'u-b']) {
    await pushIncoming(h.host, '同组讨论', {
      senderKey: 'group:g1', sessionKey: session, meta: { sender: { openid } },
    });
  }
  await h.host.renderNext();
  const remember = (args: Record<string, unknown>) =>
    memoryAuthorizeAndExec(h, 'memory', 'memory_remember', args, { session });
  assert.match((await remember({ text: '周六去写生。', person: 'u-a' })).after, /记好了/);
  assert.match((await remember({
    text: '那我带画架。', person: 'u-b', mentions: ['u-a'], replyTo: 'u-a',
  })).after, /记好了/);
  return { h, session, remember };
}

test('旧键兜底：仍有同一人的其他记忆时，保留他人的回复与提及', async (t) => {
  const { h, remember } = await mentionedPerson(t);
  await remember({ text: '周日还得给花浇水。', person: 'u-a' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  await memoryPanel(h, 'remove', ['m1']);
  archive.loseCurrent();

  const other = await memoryPanel(h, 'get', ['m2']) as { mentions: string[]; replyTo: string };
  assert.deepEqual(other.mentions, ['u-a']);
  assert.equal(other.replyTo, 'u-a');
  assert.match(JSON.stringify(await memoryPanel(h, 'get', ['m3'])), /浇水/);
  archive.assertReadOnly();
});

test('旧键兜底：按人删除后回读，别人的记录不恢复对该人的提及、回复和关系边', async (t) => {
  const { h, session } = await mentionedPerson(t);
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const view = async () => {
    const record = await memoryPanel(h, 'get', ['m2']) as { text: string; mentions?: string[]; replyTo?: string };
    return { text: record.text, mentions: record.mentions, replyTo: record.replyTo, edges: await memoryPanel(h, 'edges') };
  };
  assert.equal((await view()).replyTo, 'u-a');
  const { after } = await memoryAuthorizeAndExec(h, 'memory', 'memory_forget', { person: 'u-a' }, { session });
  assert.match(after, /已删掉 u-a 的 1 条/);
  const expected = await view();
  assert.deepEqual(expected, { text: '那我带画架。', mentions: undefined, replyTo: undefined, edges: [] });

  archive.loseCurrent();
  const restored = await view();
  archive.assertReadOnly();
  assert.deepEqual(restored, expected);
});

test('旧键兜底：语料来源的标题与另一来源的一段相同，删除来源后不丢未删段落', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  const title = '春游安排';
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { title, text: '第一份草稿。' });
  await corpusExec(h, 'corpus_import_paste', { title: '社团日历', text: title + '\n\n周六去写生。' });
  const archive = keepOldCopy(h.stateRoot, 'corpus');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_forget', { source: 's1' });
  assert.match(after, /不可再检索/);
  // 两次导出使用不同参数，以免读取上一次的回执。
  assert.match(textOf(await corpusExec(h, 'corpus_export', { source: 's2' })), /春游安排/);
  const count = async () => (await corpusInvokePanel(h, 'snapshot') as { counts: { paragraphs: number } }).counts.paragraphs;
  assert.equal(await count(), 2);

  archive.loseCurrent();
  const exported = textOf(await corpusExec(h, 'corpus_export', {}));
  archive.assertReadOnly();
  assert.doesNotMatch(exported, /第一份草稿/);
  assert.match(exported, /周六去写生/);
  assert.deepEqual({ paragraphs: await count(), retained: exported.includes(title) }, { paragraphs: 2, retained: true });
});

test('旧键兜底：旧语料只有 owner，按来源删除后回读不得再显示已删除来源和段落', async (t) => {
  const h = await corpusHarness(t);
  await corpusAskPrivate(h, '在吗');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: '旧档里的白鹭。' });
  await corpusExec(h, 'corpus_import_paste', { text: '另一份竹林笔记。' });
  // 旧语料只有 owner，首次写入时由壳添加 scope。
  const store = new ModuleStateStore(h.stateRoot, DEFAULT_PACK_ID, 'corpus', () => undefined);
  const { data } = readCorpusArchive(store.read('index'));
  data.sources = data.sources.map(({ scope, ...legacy }) => legacy);
  store.write('index', data);
  const archive = keepOldCopy(h.stateRoot, 'corpus');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_forget', { source: 's1' });
  assert.match(after, /不可再检索/);
  const sources = async () => {
    const snapshot = await corpusInvokePanel(h, 'snapshot') as { sources: Array<{ id: string }> };
    return snapshot.sources.map((row) => row.id);
  };
  assert.deepEqual(await sources(), ['s2']);
  archive.loseCurrent();
  const exported = textOf(await corpusExec(h, 'corpus_export', {}));
  assert.match(exported, /竹林笔记/);
  const ids = await sources();
  archive.assertReadOnly();
  assert.deepEqual({ ids, deletedText: exported.includes('旧档里的白鹭') }, { ids: ['s2'], deletedText: false });
});

test('旧键兜底：私聊甲编辑后批量忘记，私聊乙的同文记忆保留', async (t) => {
  const h = await memoryHarness(t, { scopes: [MEMORY_SESSION_A, MEMORY_SESSION_B] });
  const text = '周六去写生。';
  await memoryAskPrivate(h, '甲的日历');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '预订画室。' });
  await memoryAskPrivateB(h, '乙的日历');
  const session = MEMORY_SESSION_B;
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text }, { session });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  await memoryPanel(h, 'edit', ['m1', { text: '周日去写生。' }]);
  await memoryAskPrivate(h, '清空我的日历');
  const { after } = await memoryAuthorizeAndExec(h, 'memory', 'memory_forget', { all: true });
  assert.match(after, /已删掉当前作用域可见的 2 条/);
  const list = async () => (await memoryPanel(h, 'search', ['']) as Array<{ id: string }>).map((row) => row.id);
  assert.deepEqual(await list(), ['m3']);

  archive.loseCurrent();
  assert.deepEqual(await list(), ['m3']);
  await memoryAskPrivateB(h, '看我的日历');
  assert.match(textOf(await memoryExec(h, 'memory', 'memory_inspect', { id: 'm3' }, { session })), /周六去写生/);
  archive.assertReadOnly();
});

test('旧键兜底：跨会话同文语料，甲清空自己的来源后，乙仍可导出同文', async (t) => {
  const session = 'sess-b';
  const h = await corpusHarness(t, { scopes: [CORPUS_SESSION_A, session] });
  const text = '一张合照。';
  await corpusAskPrivate(h, '甲的剪报');
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text });
  const askB = () => corpusAsk(h, '乙的剪报', { sessionKey: session, senderKey: 'private:u-b', sender: 'u-b' });
  await askB();
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text }, { session });
  const archive = keepOldCopy(h.stateRoot, 'corpus');
  await corpusAskPrivate(h, '清空我的剪报');
  const { after } = await corpusAuthorizeAndExec(h, 'corpus_forget', { all: true });
  assert.match(after, /已清空自己导入的语料（1 个来源/);

  archive.loseCurrent();
  const snapshot = await corpusInvokePanel(h, 'snapshot') as { sources: Array<{ id: string }> };
  assert.deepEqual(snapshot.sources.map((row) => row.id), ['s2']);
  await askB();
  const exported = textOf(await corpusExec(h, 'corpus_export', {}, { session }));
  assert.match(exported, /一张合照/);
  assert.match(exported, /"sourceId": "s2"/);
  archive.assertReadOnly();
});

test('旧键兜底：签名的旧家族包段落删除记录只移除命中段落，更新来源字数和段数', async (t) => {
  const h = await corpusHarness(t, { panel: { 'corpus.retentionDays': 7, 'corpus.shared': true } });
  await corpusAskPrivate(h, '在吗');
  const kept = '山脚有小溪。';
  const deleted = '山顶的风车。';
  await corpusAuthorizeAndExec(h, 'corpus_import_paste', { text: deleted + '\n\n' + kept });
  const archive = keepOldCopy(h.stateRoot, 'corpus');
  // 使用夹具的临时数据目录，用旧家族包身份写入有效的签名删除记录。
  const resolved = resolveIntegrityKey({ dataDir: h.dataDir });
  const old = new TombstoneLedger({
    path: join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE),
    key: deriveTombstoneKey(resolved.key, resolved.source),
    integrity: new RecordIntegrity(resolved),
  });
  old.record({
    id: 'd1',
    text: deleted,
    scope: { pack: 'humanlike-corpus', location: { kind: 'private', id: 'u-a' }, subject: 'u-a' },
  });
  assert.equal(old.status().verified, 1);
  // 夹具在宿主之外补写了旧凭据，先让操作者核对并确认这份删除记录。
  const accepted = await h.world.webUi().invoke!('authorization', 'acceptBaseline', []) as { state: string };
  assert.equal(accepted.state, 'ok');
  archive.loseCurrent();
  const snapshot = await corpusInvokePanel(h, 'snapshot') as {
    shared: boolean; retentionDays: number; sources: { id: string; chars: number; paragraphs: number }[];
  };
  assert.equal(snapshot.shared, true);
  assert.equal(snapshot.retentionDays, 7);
  assert.deepEqual(snapshot.sources.map(({ id, chars, paragraphs }) => ({ id, chars, paragraphs })), [
    { id: 's1', chars: kept.length, paragraphs: 1 },
  ]);
  const exported = textOf(await corpusExec(h, 'corpus_export', {}));
  assert.ok(exported.includes(kept), exported.slice(-180));
  assert.ok(!exported.includes(deleted));
  archive.assertReadOnly();
});

test('旧键兜底：比基线更早的有效删除记录不能用来恢复已删内容', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  const remember = (text: string) => memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text });
  await remember('院外有棵白杨。');
  await remember('屋后有棵柳树。');
  const archive = keepOldCopy(h.stateRoot, 'memory');
  await memoryPanel(h, 'remove', ['m1']);
  const path = join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE);
  const previous = readFileSync(path);
  await memoryPanel(h, 'remove', ['m2']);
  const current = readFileSync(path);
  archive.loseCurrent();
  writeFileSync(path, previous);
  await assert.rejects(async () => memoryPanel(h, 'search', ['']), /删除记录与启动基线不一致/);
  archive.assertReadOnly();

  writeFileSync(path, current);
  assert.deepEqual(await memoryPanel(h, 'search', ['']), []);
  archive.assertReadOnly();
});

test('删除记录曾经存在又丢失：运行中和重启后都不从旧档交付正文', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '小院有两株海棠。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const rows = (await memoryPanel(h, 'search', [''])) as Array<{ id: string }>;
  await memoryPanel(h, 'remove', [rows[0]!.id]);
  const suppression = join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE);
  const backup = readFileSync(suppression);
  rmSync(suppression);
  archive.loseCurrent();
  await assert.rejects(async () => memoryPanel(h, 'search', ['']), /旧档恢复被拒/);
  archive.assertReadOnly();
  await h.world.stop();

  const world = await startAgain(t, h);
  const list = async () => world.webUi().invoke!('memory', 'search', ['']);
  await assert.rejects(list, /旧档恢复被拒/);
  archive.assertReadOnly();
  await world.stop();

  writeFileSync(suppression, backup);
  const restored = await startAgain(t, h);
  assert.deepEqual(await restored.webUi().invoke!('memory', 'search', ['']), []);
});

test('运行时丢失基线也要复核，当前新档优先，恢复原基线后才回读旧档', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '午饭后去湖边散步。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const path = join(h.dataDir, 'humanlike-remake', 'baseline.json');
  const valid = readFileSync(path);
  rmSync(path);
  const list = async () => memoryPanel(h, 'search', ['']);
  assert.match(JSON.stringify(await list()), /湖边散步/);
  archive.loseCurrent();
  await assert.rejects(list, /旧档恢复被拒/);
  archive.assertReadOnly();
  writeFileSync(path, valid);
  assert.match(JSON.stringify(await list()), /湖边散步/);
  archive.assertReadOnly();
});

for (const problem of ['缺失', '损坏'] as const) {
  test(`启动基线${problem}时，即使旧删除记录可验证也拒绝恢复和补迁移`, async (t) => {
    const h = await memoryHarness(t);
    await memoryAskPrivate(h, '在吗');
    await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '潮水涨到了石阶。' });
    const archive = keepOldCopy(h.stateRoot, 'memory');
    await memoryPanel(h, 'remove', ['m1']);
    await h.world.stop();
    archive.loseCurrent();
    const dir = join(h.dataDir, 'humanlike-remake');
    const baseline = join(dir, 'baseline.json');
    const suppression = join(dir, SUPPRESSION_FILE);
    const good = { baseline: readFileSync(baseline), suppression: readFileSync(suppression) };
    const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: h.dataDir }));
    const empty = integrity.sign({
      version: 1, entries: [], integrity: { version: 1 as const, algorithm: 'hmac-sha256' as const },
    });
    assert.equal(integrity.verify(empty), 'ok');
    writeFileSync(suppression, JSON.stringify(empty));
    if (problem === '缺失') rmSync(baseline);
    else writeFileSync(baseline, '{');

    const restarted = await startAgain(t, h);
    const list = async () => restarted.webUi().invoke!('memory', 'search', ['']);
    await assert.rejects(list, /旧档恢复被拒/);
    archive.assertReadOnly();
    assert.equal(existsSync(join(h.stateRoot, LEGACY_FAMILY_STATE_MARKER)), false);
    await restarted.stop();

    writeFileSync(suppression, good.suppression);
    writeFileSync(baseline, good.baseline);
    const restored = await startAgain(t, h);
    assert.deepEqual(await restored.webUi().invoke!('memory', 'search', ['']), []);
    assert.doesNotMatch(readFileSync(archive.primary, 'utf8'), /潮水/);
    assert.deepEqual(readFileSync(archive.legacy), archive.old);
  });
}

test('规则(c) unit：allowLegacyRead 闸在基线未确认时不兜底读旧档，放行或缺省时行为不变', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rule-c-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyDir = join(root, 'humanlike-memory', 'memory');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'index.json'), JSON.stringify({ version: 1, records: [{ id: 'm1', text: '旧记忆' }] }));

  const blocked = new ModuleStateStore(
    { directory: root, recoveryFor: () => undefined, allowLegacyRead: () => false },
    DEFAULT_PACK_ID,
    'memory',
    () => undefined,
  );
  assert.equal(blocked.read('index'), undefined, '基线未确认时不兜底读旧档');
  assert.equal(existsSync(join(root, DEFAULT_PACK_ID, 'memory')), false, '拦截不写新键不建目录');

  const open = new ModuleStateStore(
    { directory: root, recoveryFor: () => undefined, allowLegacyRead: () => true },
    DEFAULT_PACK_ID,
    'memory',
    () => undefined,
  );
  assert.match(JSON.stringify(open.read('index')), /旧记忆/, '放行时正常兜底读旧');

  const plain = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () => undefined);
  assert.match(JSON.stringify(plain.read('index')), /旧记忆/, '直接传目录的既有用法行为不变');
});

test('旧键正文损坏时，未确认不解析，确认后才报告坏档；无旧键时无需核验恢复', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-before-accept-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'humanlike-memory', 'memory');
  const file = join(dir, 'index.json');
  let confirmed = false;
  const store = new ModuleStateStore(
    {
      directory: root,
      recoveryFor: () => {
        assert.ok(existsSync(file), '旧键不存在时不应尝试恢复');
        return undefined;
      },
      allowLegacyRead: () => confirmed,
    },
    DEFAULT_PACK_ID,
    'memory',
    () => undefined,
  );
  assert.equal(store.read('index'), undefined);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, '{');
  assert.equal(store.read('index'), undefined);
  assert.equal(existsSync(join(root, DEFAULT_PACK_ID)), false);
  confirmed = true;
  assert.throws(() => store.read('index'), /不是合法 JSON/);
  assert.equal(readFileSync(file, 'utf8'), '{');
});

test('规则(c)（发起人拍板）：基线存在未确认差异时连只读也拦住旧档，确认新基线后恢复可读', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '纸鸢落在门口。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const before = (await h.world.webUi().invoke!('authorization', 'baseline', [])) as { snapshot: { state: string } };
  assert.equal(before.snapshot.state, 'ok');

  // 新键缺失（走兜底路径），旧档仍在；随后在基线之外合法重写 settings（签名有效）制造未确认差异。
  archive.loseCurrent();
  writeSettings(
    join(h.dataDir, 'humanlike-remake', 'settings.json'),
    {
      grants: [
        {
          packId: DEFAULT_PACK_ID,
          packVersion: '0.1.0',
          toolId: 'memory_recall',
          moduleId: 'memory',
          scope: sessionScope('sess-probe'),
          level: 'A',
        },
      ],
    },
    new Date('2026-12-31T00:00:00Z'),
  );
  await h.world.stop();

  const restarted = await startAgain(t, h);
  const invoke = restarted.webUi().invoke!;
  const snapRes = (await invoke('authorization', 'baseline', [])) as {
    snapshot: { state: string; differences?: Array<{ item: string }> };
  };
  assert.equal(snapRes.snapshot.state, 'anomaly', `settings 基线外变更应进入未确认状态：${JSON.stringify(snapRes)}`);
  const diffItems = (snapRes.snapshot.differences ?? []).map((d) => d.item).sort();
  assert.deepEqual(diffItems, ['settings'], `本场景只应差异 settings（suppression 等不变）：${JSON.stringify(diffItems)}`);

  const searchBefore = (await invoke('memory', 'search', [''])) as Array<{ text: string }>;
  assert.deepEqual(searchBefore, [], '确认前不应经兜底读到旧记忆');
  assert.equal(existsSync(archive.primary), false, '读兜底不应偷偷写新键');
  archive.assertReadOnly();

  const accepted = (await invoke('authorization', 'acceptBaseline', [])) as { state: string };
  assert.equal(accepted.state, 'ok');
  const searchAfter = (await invoke('memory', 'search', [''])) as Array<{ text: string }>;
  assert.ok(searchAfter.some((item) => item.text.includes('纸鸢')), `确认后旧记忆必须恢复可读：${JSON.stringify(searchAfter)}`);
});

test('删除记录按模块家族匹配：corpus 记录不压制 memory 的同文条目（台账 unit）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tombstone-module-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new TombstoneLedger({
    path: join(dir, SUPPRESSION_FILE),
    key: deriveTombstoneKey(Buffer.alloc(32, 7), 'local-file'),
  });
  const axes = { location: { kind: 'private' as const, id: 'u-a' }, subject: 'u-a' };
  ledger.record({ id: 'c9', text: '同文一句。', scope: { pack: 'humanlike-corpus', ...axes } });

  assert.equal(
    ledger.isSuppressed({ id: 'x1', text: '同文一句。', scope: { pack: DEFAULT_PACK_ID, ...axes }, module: 'corpus' }).suppressed,
    true,
    '同模块（corpus 自己家族的记录）仍然命中',
  );
  assert.equal(
    ledger.isSuppressed({ id: 'm1', text: '同文一句。', scope: { pack: DEFAULT_PACK_ID, ...axes }, module: 'memory' }).suppressed,
    false,
    '跨模块：corpus 的删除记录不压制 memory 的同文条目',
  );
  assert.equal(
    ledger.isSuppressed({ id: 'm1', text: '同文一句。', scope: { pack: DEFAULT_PACK_ID, ...axes } }).suppressed,
    true,
    '未声明模块的调用方保守默认仍查全部旧家族身份（宁可多挡）',
  );

  const gate = ledger.restoreLookup();
  assert.ok(gate.ok, gate.ok ? '' : gate.reason);
  if (gate.ok) {
    assert.equal(
      gate.isSuppressed({ id: 'm1', text: '同文一句。', scope: { pack: DEFAULT_PACK_ID, ...axes }, module: 'memory' }),
      false,
      '恢复闸同口径：跨模块不命中',
    );
    assert.equal(
      gate.isSuppressed({ id: 'x1', text: '同文一句。', scope: { pack: DEFAULT_PACK_ID, ...axes }, module: 'corpus' }),
      true,
      '恢复闸同口径：同模块命中',
    );
  }
});

test('旧键兜底：旧语料删除记录不压制同文同范围的独立记忆', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '巷口有一家书店。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const resolved = resolveIntegrityKey({ dataDir: h.dataDir });
  const old = new TombstoneLedger({
    path: join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE),
    key: deriveTombstoneKey(resolved.key, resolved.source),
    integrity: new RecordIntegrity(resolved),
  });
  // 旧语料包身份下的删除记录：同文同范围，但属于 corpus，不应压制 memory 的记录。
  const parsed = JSON.parse(archive.old.toString('utf8')) as {
    records: Array<{ id: string; text: string; personId?: string; sessionKey?: string; scope?: unknown }>;
  };
  const record = parsed.records.find((item) => item.text.includes('巷口有一家书店。'))!;
  old.record({
    id: 'd1',
    text: record.text,
    scope: recordScopeOf(record as Parameters<typeof recordScopeOf>[0], 'humanlike-corpus'),
  });
  assert.equal(old.status().verified, 1);
  const accepted = await h.world.webUi().invoke!('authorization', 'acceptBaseline', []) as { state: string };
  assert.equal(accepted.state, 'ok');
  archive.loseCurrent();
  const list = (await memoryPanel(h, 'search', [''])) as Array<{ id: string; text: string }>;
  assert.ok(
    list.some((item) => item.text.includes('巷口有一家书店。')),
    `语料删除记录不压制同文记忆：${JSON.stringify(list)}`,
  );
  archive.assertReadOnly();
});

test('旧键兜底：memory 自己家族的删除记录仍压制同文记忆', async (t) => {
  const h = await memoryHarness(t);
  await memoryAskPrivate(h, '在吗');
  await memoryAuthorizeAndExec(h, 'memory', 'memory_remember', { text: '院里有一棵石榴。' });
  const archive = keepOldCopy(h.stateRoot, 'memory');
  const resolved = resolveIntegrityKey({ dataDir: h.dataDir });
  const old = new TombstoneLedger({
    path: join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE),
    key: deriveTombstoneKey(resolved.key, resolved.source),
    integrity: new RecordIntegrity(resolved),
  });
  const parsed = JSON.parse(archive.old.toString('utf8')) as {
    records: Array<{ id: string; text: string; personId?: string; sessionKey?: string; scope?: unknown }>;
  };
  const record = parsed.records.find((item) => item.text.includes('院里有一棵石榴。'))!;
  old.record({
    id: 'd1',
    text: record.text,
    scope: recordScopeOf(record as Parameters<typeof recordScopeOf>[0], 'humanlike-memory'),
  });
  assert.equal(old.status().verified, 1);
  const accepted = await h.world.webUi().invoke!('authorization', 'acceptBaseline', []) as { state: string };
  assert.equal(accepted.state, 'ok');
  archive.loseCurrent();
  const list = (await memoryPanel(h, 'search', [''])) as Array<{ id: string; text: string }>;
  assert.deepEqual(list, [], '同家族删除记录仍挡住旧档恢复');
  archive.assertReadOnly();
});

test('旧键兜底：旧社交删除记录让已删人物与群不出现在兜底读和补迁移里', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-social-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyDir = join(root, 'humanlike-social', 'social');
  mkdirSync(legacyDir, { recursive: true });
  const legacyArchive = {
    version: SOCIAL_STATE_VERSION,
    nextId: 3,
    people: { 'u-a': { summary: '甲的画像' }, 'u-b': { summary: '乙的画像' } },
    groups: { g1: { summary: '一群的画像' }, g2: { summary: '二群的画像' } },
    lexicon: [],
    topics: [],
    styleCards: {},
    review: [],
    terms: {},
    mainTopicByChannel: {},
    lastSpeakerByChannel: {},
    tombstones: [],
  };
  const legacyPath = join(legacyDir, `${SOCIAL_STATE_NAME}.json`);
  const legacyBytes = JSON.stringify(legacyArchive);
  writeFileSync(legacyPath, legacyBytes);

  const ledgerPath = join(root, 'suppression.json');
  const ledger = new TombstoneLedger({
    path: ledgerPath,
    key: deriveTombstoneKey(Buffer.alloc(32, 9), 'local-file'),
  });
  // 旧时代（家族包）的删除记账：形状与面板 cascadePanel 完全一致。
  ledger.record({ id: 'person:u-a', text: '甲的画像', scope: personDataScopeOf('u-a', 'humanlike-social') });
  ledger.record({ id: 'group:g1', text: '一群的画像', scope: groupDataScopeOf('g1', 'humanlike-social') });
  const now = 1_800_000_000_000;
  const recoveryFor = (moduleId: string, name: string) =>
    legacyRecoveryFor(moduleId, name, ledger, now, () => true);

  assert.equal(recoveryFor('social', SOCIAL_STATE_NAME) !== undefined, true, '有删除记录时 social 也要参与恢复核对');
  assert.equal(recoveryFor('social', 'other-state'), undefined, '非档案状态不参与');
  const emptyLedger = new TombstoneLedger({
    path: join(root, 'absent.json'),
    key: deriveTombstoneKey(Buffer.alloc(32, 9), 'local-file'),
  });
  assert.equal(
    legacyRecoveryFor('social', SOCIAL_STATE_NAME, emptyLedger, now, () => true),
    undefined,
    '没有删除记录时不额外解析旧档',
  );

  const store = new ModuleStateStore(
    { directory: root, recoveryFor },
    DEFAULT_PACK_ID,
    'social',
    () => undefined,
  );
  const recovered = store.read(SOCIAL_STATE_NAME) as { people: Record<string, unknown>; groups: Record<string, unknown> };
  assert.equal(recovered.people['u-a'], undefined, '已删人物不出现在兜底读');
  assert.ok(recovered.people['u-b'], '未删人物保留');
  assert.equal(recovered.groups['g1'], undefined, '已删群不出现在兜底读');
  assert.ok(recovered.groups['g2'], '未删群保留');
  assert.deepEqual(readFileSync(legacyPath, 'utf8'), legacyBytes, '恢复只裁剪内存副本，不更改旧档');

  const migrated = migrateLegacyFamilyState({ directory: root, recoveryFor }, now);
  assert.deepEqual(migrated.migrated, ['social/index.json'], `补迁移应发布裁剪后的副本：${JSON.stringify(migrated)}`);
  const published = JSON.parse(
    readFileSync(join(root, DEFAULT_PACK_ID, 'social', `${SOCIAL_STATE_NAME}.json`), 'utf8'),
  ) as { people: Record<string, unknown>; groups: Record<string, unknown> };
  assert.equal(published.people['u-a'], undefined, '补迁移不复活已删人物');
  assert.ok(published.people['u-b'], '补迁移保留未删人物');
  assert.equal(published.groups['g1'], undefined, '补迁移不复活已删群');
  assert.deepEqual(readFileSync(legacyPath, 'utf8'), legacyBytes, '补迁移保留原始旧档字节');
});
