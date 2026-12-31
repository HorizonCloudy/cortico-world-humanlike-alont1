/** 默认包丢失情绪索引后，面板和补迁移都应遵守删除记录。只使用临时目录和模拟宿主。 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DEFAULT_PACK_ID, HumanlikeRemakeWorld, LEGACY_FAMILY_STATE_MARKER } from '../src/index.ts';
import type { EmotionData } from '../src/implementations/emotion/types.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { SUPPRESSION_FILE, TombstoneLedger, deriveTombstoneKey } from '../src/tombstones.ts';
import {
  EMOTION_SESSION_A, EMOTION_SESSION_B, emotionAskPrivate, emotionAskPrivateB,
  emotionAuthorizeAndExec, emotionHarness, emotionPanel, type EmotionHarness,
} from './helpers/emotion-pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { PACKAGE_DIR } from './helpers/world.ts';

const current = (h: EmotionHarness) => join(h.stateRoot, DEFAULT_PACK_ID, 'emotion', 'index.json');
const stored = (h: EmotionHarness): EmotionData => JSON.parse(readFileSync(current(h), 'utf8'));

function keepCopy(h: EmotionHarness) {
  const legacy = join(h.stateRoot, 'humanlike-emotion', 'emotion', 'index.json');
  mkdirSync(dirname(legacy), { recursive: true });
  copyFileSync(current(h), legacy);
  const bytes = readFileSync(legacy);
  return () => assert.deepEqual(readFileSync(legacy), bytes, '保留旧索引原始字节');
}

async function feelings(t: TestContext) {
  const h = await emotionHarness(t, { scopes: [EMOTION_SESSION_A, EMOTION_SESSION_B] });
  await emotionAskPrivate(h, '甲的来信');
  const feel = async (person: string, why: string, session = EMOTION_SESSION_A) => {
    const { after } = await emotionAuthorizeAndExec(h, 'emotion_feel',
      { axis: 'joy', delta: 0.4, person, why }, { session });
    assert.match(after, /拨了一下/);
  };
  await feel('u-a', '一起看烟花。');
  await feel('u-a', '河岸的灯亮了。');
  await emotionAskPrivateB(h, '乙的来信');
  await feel('u-b', '一起看烟花。', EMOTION_SESSION_B);
  return h;
}

async function view(h: EmotionHarness) {
  const snapshot = await emotionPanel(h, 'snapshot') as { counts: { people: number; memories: number } };
  const people = await emotionPanel(h, 'people') as Array<{ id: string }>;
  const memories = await emotionPanel(h, 'memories') as Array<{ id: string }>;
  return { counts: snapshot.counts, people: people.map(row => row.id), memories: memories.map(row => row.id).sort() };
}

test('按人删除后回读旧情绪：面板和导出不恢复甲的相处感受，乙的同文记忆仍在', async (t) => {
  const h = await feelings(t);
  const checkCopy = keepCopy(h);
  const deleted = await emotionPanel(h, 'deletePerson', ['u-a']) as { memories: number; cascadeError?: string };
  assert.equal(deleted.memories, 2);
  assert.equal(deleted.cascadeError, undefined);
  const expected = await view(h);
  assert.deepEqual(expected.people, ['u-b']);
  assert.deepEqual(expected.memories, ['e3']);
  const kept = stored(h).people['u-b'];
  rmSync(current(h));
  assert.deepEqual(await view(h), expected);
  assert.deepEqual(await emotionPanel(h, 'memories', ['河岸']), []);
  const a = await emotionPanel(h, 'exportPerson', ['u-a']) as { samples: number; axes: unknown; total: number };
  assert.deepEqual([a.samples, a.axes, a.total], [0, {}, 0]);
  assert.equal(existsSync(current(h)), false);
  checkCopy();

  await emotionPanel(h, 'maintain');
  assert.deepEqual(stored(h).people, { 'u-b': kept });
  assert.deepEqual(stored(h).memories.map(row => row.id), ['e3']);
  assert.doesNotMatch(readFileSync(current(h), 'utf8'), /河岸/);
  checkCopy();
});

test('面板清空旧情绪后回读和重启补迁移：不恢复记忆、人物、八轴和调节日志，编号不回退', async (t) => {
  const h = await feelings(t);
  // 早期索引没有 scope，私聊中未指定人物的记录在面板按包级删除。
  await emotionAuthorizeAndExec(h, 'emotion_feel', { axis: 'trust', delta: 0.3, why: '窗外的雨停了。' },
    { session: EMOTION_SESSION_B });
  const data = stored(h);
  assert.equal(data.memories.length, 4);
  assert.ok(data.regulationLog.length > 0);
  for (const row of data.memories) delete row.scope;
  data.memories[0]!.channel = 'sess-a';
  writeFileSync(current(h), JSON.stringify(data));
  const checkCopy = keepCopy(h);
  const deleted = await emotionPanel(h, 'deleteAll', [true]) as { cleared: boolean; cascadeError?: string };
  assert.equal(deleted.cleared, true);
  assert.equal(deleted.cascadeError, undefined);
  const expected = stored(h);
  assert.equal(expected.nextId, 5);
  const empty = await view(h);
  rmSync(current(h));
  assert.deepEqual(await view(h), empty);
  assert.equal(existsSync(current(h)), false);
  checkCopy();

  await h.world.stop();
  const marker = join(h.stateRoot, LEGACY_FAMILY_STATE_MARKER);
  assert.equal(existsSync(marker), false);
  const world = new HumanlikeRemakeWorld({
    cfg: h.cfg, botDir: h.botDir, dataDir: h.dataDir, packageDir: PACKAGE_DIR, timezone: 'UTC',
  });
  t.after(() => world.stop());
  await world.start(makeFakeHost());
  assert.ok(existsSync(marker));
  assert.deepEqual(await world.webUi().invoke!('emotion', 'people', []), []);
  assert.deepEqual(stored(h), expected);
  checkCopy();
});

test('甲的记忆全部命中时，保留没有关联记忆的乙的相处感受', async (t) => {
  const h = await feelings(t);
  const result = await emotionAuthorizeAndExec(h, 'emotion_forget', { id: 'e3' }, { session: EMOTION_SESSION_B });
  assert.match(result.after, /已删除/);
  const checkCopy = keepCopy(h);
  await emotionPanel(h, 'deletePerson', ['u-a']);
  const expected = await view(h);
  assert.deepEqual(expected.people, ['u-b']);
  assert.deepEqual(expected.memories, []);
  rmSync(current(h));
  assert.deepEqual(await view(h), expected);
  checkCopy();
});

test('旧家族情绪删除记录按编号和范围命中，保留同人的其他记忆，去掉已删归因', async (t) => {
  const h = await feelings(t);
  const checkCopy = keepCopy(h);
  const resolved = resolveIntegrityKey({ dataDir: h.dataDir });
  const old = new TombstoneLedger({
    path: join(h.dataDir, 'humanlike-remake', SUPPRESSION_FILE),
    key: deriveTombstoneKey(resolved.key, resolved.source),
    integrity: new RecordIntegrity(resolved),
  });
  const scope = { pack: 'humanlike-emotion', location: { kind: 'private' as const, id: 'u-a' }, subject: 'u-a' };
  old.record({ id: 'e2', scope });
  old.record({ id: 'e3', scope }); // 乙的同号记录不受甲的范围限制。
  old.record({ id: 'e9', text: '一起看烟花。', scope });
  assert.equal(old.status().verified, 3);
  // 旧家族凭据由夹具在宿主外写入，先经过面板确认。
  const accepted = await h.world.webUi().invoke!('authorization', 'acceptBaseline', []) as { state: string };
  assert.equal(accepted.state, 'ok');
  rmSync(current(h));
  const restored = await view(h);
  assert.deepEqual(restored.memories, ['e1', 'e3']);
  assert.deepEqual(restored.people.sort(), ['u-a', 'u-b']);
  assert.equal(existsSync(current(h)), false);
  await emotionPanel(h, 'maintain');
  assert.doesNotMatch(readFileSync(current(h), 'utf8'), /河岸/);
  checkCopy();
});

for (const file of [SUPPRESSION_FILE, 'baseline.json']) {
  test(`丢失 ${file} 时情绪面板不回读旧档，也不把空档写回`, async (t) => {
    const h = await feelings(t);
    const checkCopy = keepCopy(h);
    await emotionPanel(h, 'deletePerson', ['u-a']);
    rmSync(current(h));
    rmSync(join(h.dataDir, 'humanlike-remake', file));
    for (const method of ['snapshot', 'people', 'memories', 'maintain']) {
      await assert.rejects(async () => emotionPanel(h, method), /旧档恢复被拒/);
    }
    assert.equal(existsSync(current(h)), false);
    checkCopy();
  });
}
