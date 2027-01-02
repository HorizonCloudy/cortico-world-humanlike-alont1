/**
 * #117：五个家族包并入默认包后的旧状态键兜底读与确认后一次性迁移。
 *
 * 全部用临时目录与假宿主；不涉及真实用户、不联网、不读本机。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  DEFAULT_PACK_ID,
  HumanlikeRemakeWorld,
  LEGACY_FAMILY_PACK_IDS,
  LEGACY_FAMILY_STATE_MARKER,
  ModuleStateStore,
  jsonSectionDigest,
  legacyFamilyNamespaceOf,
  migrateLegacyFamilyState,
  sessionScope,
  type HumanlikeRemakeSection,
} from '../src/index.ts';
import { emptyCorpusData } from '../src/implementations/corpus/types.ts';
import { emptyEmotionData } from '../src/implementations/emotion/store.ts';
import { emptyHumanizerData } from '../src/implementations/humanizer/archive.ts';
import { emptyMemoryData, newMemoryRecord } from '../src/implementations/memory/store.ts';
import { emptySocialData } from '../src/implementations/social/store.ts';
import { ManualClock } from './helpers/clock.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { writeSettings } from './helpers/grants.ts';
import { tempDir } from './helpers/pack.ts';
import { PACKAGE_DIR, ask, callExec, isFailed, textOf } from './helpers/world.ts';

const STATE_ROOT = (dataDir: string): string => join(dataDir, 'humanlike-remake', 'state');

const oldPathOf = (stateRoot: string, packId: string, moduleId: string, name: string): string =>
  join(stateRoot, packId, moduleId, `${name}.json`);

function writeRaw(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

/** 递归找出仍残留的迁移临时文件（`*.tmp`）：正常/失败路径都不该留下。 */
function tmpFilesUnder(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tmpFilesUnder(full));
    else if (entry.name.endsWith('.tmp')) out.push(full);
  }
  return out;
}

/* ── a. 旧键兜底读：新文件优先、其它模块不受影响、remove 不复活 ───── */

test('ModuleStateStore：新键缺值时兜底读旧家族键，新文件存在时新值优先', () => {
  const root = tempDir('humanlike-legacy-fallback-');
  try {
    const legacy = oldPathOf(root, LEGACY_FAMILY_PACK_IDS['memory']!, 'memory', 'index');
    writeRaw(legacy, JSON.stringify({ from: 'legacy' }));
    const store = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () => undefined);
    assert.deepEqual(store.read('index'), { from: 'legacy' }, '仅旧键时读到旧值');

    // 写入只写新路径；读返回新值，旧文件保持原样。
    store.write('index', { from: 'new' });
    const primary = oldPathOf(root, DEFAULT_PACK_ID, 'memory', 'index');
    assert.equal(existsSync(primary), true, '写入落在默认包新键');
    assert.deepEqual(store.read('index'), { from: 'new' });
    assert.deepEqual(JSON.parse(readFileSync(legacy, 'utf8')), { from: 'legacy' }, '写入不碰旧档');

    // 新文件存在时，即使旧文件损坏也绝不读旧（新键优先）。
    writeRaw(legacy, '{bad json');
    assert.deepEqual(store.read('index'), { from: 'new' });

    // 删除：新旧两处一起清，删除后旧值不再复活。
    store.remove('index');
    assert.deepEqual(store.read('index'), undefined);
    assert.equal(existsSync(legacy), false, '旧文件也随删除清掉');
    assert.equal(existsSync(primary), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧家族命名空间：同名于对象属性的普通模块不兜底', () => {
  assert.equal(legacyFamilyNamespaceOf(DEFAULT_PACK_ID, 'constructor'), undefined);
});

test('ModuleStateStore：其它包/其它模块不兜底；旧档损坏按原口径抛错；守卫不变', () => {
  const root = tempDir('humanlike-legacy-scope-');
  try {
    const memoryLegacy = oldPathOf(root, LEGACY_FAMILY_PACK_IDS['memory']!, 'memory', 'index');
    writeRaw(memoryLegacy, JSON.stringify({ ok: true }));
    // 别的模块即使同名也不借用 memory 的旧目录。
    const otherModule = new ModuleStateStore(root, DEFAULT_PACK_ID, 'affinity', () => undefined);
    assert.equal(otherModule.read('index'), undefined);
    // 别的包里的 memory 模块也不兜底到默认包旧家族目录。
    const otherPack = new ModuleStateStore(root, 'other-pack', 'memory', () => undefined);
    assert.equal(otherPack.read('index'), undefined);

    // 仅旧文件损坏：新键缺值时照原口径抛错，不静默当空。
    writeRaw(memoryLegacy, '{bad json');
    const store = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () => undefined);
    assert.throws(() => store.read('index'), /不是合法 JSON/);

    // 守卫：写/删被拒时不动文件。
    const guarded = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () => '只读');
    assert.throws(() => guarded.write('index', { x: 1 }), /写模块状态被拒：只读/);
    assert.throws(() => guarded.remove('index'), /删除模块状态被拒：只读/);
    assert.equal(existsSync(memoryLegacy), true, '被拒的删除不清旧文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ModuleStateStore.remove：旧键清除后失去写权，保留新值，恢复写权后可重试', () => {
  const root = tempDir('humanlike-legacy-remove-guard-');
  try {
    const legacy = new ModuleStateStore(root, 'humanlike-memory', 'memory', () => undefined);
    legacy.write('index', { from: 'legacy' });
    const current = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () => undefined);
    current.write('index', { from: 'new' });

    // 旧键刚清除，写权交给别的世界。下一次落盘前必须停手。
    const guarded = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () =>
      legacy.read('index') === undefined ? '写权已移交' : undefined,
    );
    assert.throws(() => guarded.remove('index'), /删除模块状态被拒：写权已移交/);
    assert.equal(legacy.read('index'), undefined);
    assert.deepEqual(guarded.read('index'), { from: 'new' });

    current.remove('index');
    assert.equal(current.read('index'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ModuleStateStore.remove：先清旧档再删新键，旧档删不掉时新值仍在', () => {
  const root = tempDir('humanlike-legacy-remove-order-');
  try {
    const store = new ModuleStateStore(root, DEFAULT_PACK_ID, 'memory', () => undefined);
    store.write('index', { from: 'new' });
    const primary = oldPathOf(root, DEFAULT_PACK_ID, 'memory', 'index');
    // 把旧路径建成目录：rmSync 不带 recursive 时在跨平台上都会抛错，模拟旧档删不掉。
    const legacy = oldPathOf(root, LEGACY_FAMILY_PACK_IDS['memory']!, 'memory', 'index');
    mkdirSync(legacy, { recursive: true });

    assert.throws(() => store.remove('index'));
    assert.equal(existsSync(primary), true, '旧档删除失败时新键不被提前删掉');
    assert.deepEqual(store.read('index'), { from: 'new' }, '异常后读路径仍返回新值，不回退旧值');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ── b. 迁移函数：幂等、旧档保留、新键优先、无旧状态不写标记 ─────── */

test('migrateLegacyFamilyState：无旧状态不建目录不写标记；有旧状态才复制并写一次性标记', () => {
  const root = tempDir('humanlike-legacy-migrate-');
  try {
    const emptyResult = migrateLegacyFamilyState(root, new Date('2026-12-29T00:00:00Z'));
    assert.deepEqual(emptyResult, { alreadyMigrated: false, migrated: [], skipped: [] });
    assert.equal(existsSync(join(root, DEFAULT_PACK_ID)), false, '无旧状态不建新目录');
    assert.equal(existsSync(join(root, LEGACY_FAMILY_STATE_MARKER)), false, '无旧状态不写标记');

    const oldMemory = oldPathOf(root, 'humanlike-memory', 'memory', 'index');
    writeRaw(oldMemory, '{"version":1,"records":[]}\n');
    const oldHumanizer = oldPathOf(root, 'humanlike-humanizer', 'humanizer', 'profile');
    writeRaw(oldHumanizer, '{"焦圈":true}');
    // 目标已存在：新键优先，不覆盖。
    const existing = oldPathOf(root, DEFAULT_PACK_ID, 'memory', 'index');
    writeRaw(existing, '{"already":"new"}');

    const result = migrateLegacyFamilyState(root, new Date('2026-12-29T01:02:03Z'));
    assert.equal(result.alreadyMigrated, false);
    assert.deepEqual(result.skipped, ['memory/index.json']);
    assert.deepEqual(result.migrated, ['humanizer/profile.json']);
    assert.equal(readFileSync(oldMemory, 'utf8'), '{"version":1,"records":[]}\n', '旧档保留');
    assert.equal(readFileSync(existing, 'utf8'), '{"already":"new"}', '已有新键不覆盖');
    assert.equal(readFileSync(oldHumanizer, 'utf8'), '{"焦圈":true}');
    const newHumanizer = oldPathOf(root, DEFAULT_PACK_ID, 'humanizer', 'profile');
    assert.equal(readFileSync(newHumanizer, 'utf8'), '{"焦圈":true}', '按原字节复制到新键');
    assert.deepEqual(tmpFilesUnder(root), [], '迁移完成后不残留临时文件');

    const marker = JSON.parse(readFileSync(join(root, LEGACY_FAMILY_STATE_MARKER), 'utf8')) as {
      version?: number;
      migratedAt?: string;
    };
    assert.equal(marker.version, 1);
    assert.equal(marker.migratedAt, '2026-12-29T01:02:03.000Z');

    // 第二次直接跳过；旧档后来被改也不会覆盖新键。
    writeRaw(oldHumanizer, '{"焦圈":false}');
    const again = migrateLegacyFamilyState(root, new Date('2026-12-30T00:00:00Z'));
    assert.deepEqual(again, { alreadyMigrated: true, migrated: [], skipped: [] });
    assert.equal(readFileSync(newHumanizer, 'utf8'), '{"焦圈":true}', '迁移一次，不覆盖新键');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('migrateLegacyFamilyState：中途失败不写标记，下次续做且幂等', () => {
  const root = tempDir('humanlike-legacy-resume-');
  try {
    const oldMemory = oldPathOf(root, 'humanlike-memory', 'memory', 'index');
    const oldSocial = oldPathOf(root, 'humanlike-social', 'social', 'index');
    writeRaw(oldMemory, '{"m":1}');
    writeRaw(oldSocial, '{"s":1}');
    // 在 social 新键目录位置放一个普通文件，让 mkdir/复制失败（先复制 memory 成功）。
    const blocker = join(root, DEFAULT_PACK_ID, 'social');
    writeRaw(blocker, 'blocker');

    assert.throws(() => migrateLegacyFamilyState(root, new Date('2026-12-29T00:00:00Z')));
    assert.equal(existsSync(join(root, LEGACY_FAMILY_STATE_MARKER)), false, '中途失败不写标记');
    assert.equal(
      readFileSync(oldPathOf(root, DEFAULT_PACK_ID, 'memory', 'index'), 'utf8'),
      '{"m":1}',
      '已复制的目标保留',
    );
    assert.deepEqual(tmpFilesUnder(root), [], '中途失败不残留临时文件');

    // 修好障碍后重试：跳过已存在的 memory 新键，只补 social，标记一次写成。
    rmSync(blocker, { recursive: true, force: true });
    const resumed = migrateLegacyFamilyState(root, new Date('2026-12-29T00:05:00Z'));
    assert.equal(resumed.alreadyMigrated, false);
    assert.deepEqual(resumed.skipped, ['memory/index.json']);
    assert.deepEqual(resumed.migrated, ['social/index.json']);
    assert.equal(resumed.blocked, undefined);
    assert.equal(existsSync(join(root, LEGACY_FAMILY_STATE_MARKER)), true);
    assert.deepEqual(tmpFilesUnder(root), [], '续做完成后不残留临时文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('migrateLegacyFamilyState：写权守卫拒绝时不建新键不写标记；中途被拒停手且可续做', () => {
  const root = tempDir('humanlike-legacy-guard-');
  try {
    const oldMemory = oldPathOf(root, 'humanlike-memory', 'memory', 'index');
    const oldSocial = oldPathOf(root, 'humanlike-social', 'social', 'index');
    writeRaw(oldMemory, '{"m":1}');
    writeRaw(oldSocial, '{"s":1}');
    const marker = join(root, LEGACY_FAMILY_STATE_MARKER);
    const firstTarget = oldPathOf(root, DEFAULT_PACK_ID, 'memory', 'index');
    const secondTarget = oldPathOf(root, DEFAULT_PACK_ID, 'social', 'index');

    // 1) 守卫一开始就拒绝：不建目录、不写任何新文件、不写标记。
    const refused = migrateLegacyFamilyState(
      root,
      new Date('2026-12-29T00:00:00Z'),
      () => '写权不在本世界',
    );
    assert.equal(refused.alreadyMigrated, false);
    assert.deepEqual(refused.migrated, []);
    assert.deepEqual(refused.skipped, []);
    assert.equal(refused.blocked, '写权不在本世界');
    assert.equal(existsSync(join(root, DEFAULT_PACK_ID)), false, '被拒不建默认包状态目录');
    assert.equal(existsSync(marker), false, '被拒不写标记');
    assert.deepEqual(tmpFilesUnder(root), [], '被拒不残留临时文件');

    // 2) 临时文件已写完、link 发布前守卫转为拒绝：停手、清理临时文件、目标不出现。
    const beforeLink = migrateLegacyFamilyState(
      root,
      new Date('2026-12-29T00:00:30Z'),
      () => (tmpFilesUnder(root).length > 0 ? '写权在发布前被收回' : undefined),
    );
    assert.equal(beforeLink.blocked, '写权在发布前被收回');
    assert.deepEqual(beforeLink.migrated, []);
    assert.equal(existsSync(firstTarget), false, '发布前被拒时目标不出现');
    assert.equal(existsSync(marker), false, '发布前被拒不写标记');
    assert.deepEqual(tmpFilesUnder(root), [], '临时文件在 finally 清理');

    // 3) 第一份完整发布后守卫转为拒绝：已发布的保留，后续停手、不写标记。
    const midRun = migrateLegacyFamilyState(
      root,
      new Date('2026-12-29T00:01:00Z'),
      () => (existsSync(firstTarget) ? '写权中途切换' : undefined),
    );
    assert.equal(midRun.alreadyMigrated, false);
    assert.equal(midRun.blocked, '写权中途切换');
    assert.deepEqual(midRun.migrated, ['memory/index.json']);
    assert.deepEqual(midRun.skipped, []);
    assert.equal(readFileSync(firstTarget, 'utf8'), '{"m":1}');
    assert.equal(existsSync(secondTarget), false, '被拒后的文件不再发布');
    assert.equal(existsSync(marker), false, '中途被拒不写标记');
    assert.deepEqual(tmpFilesUnder(root), [], '成功发布后临时文件也被清理');

    // 4) 重试（不传守卫）：已发布的新键成为 skipped，只补未完成的，最后写标记。
    const resumed = migrateLegacyFamilyState(root, new Date('2026-12-29T00:02:00Z'));
    assert.equal(resumed.alreadyMigrated, false);
    assert.equal(resumed.blocked, undefined);
    assert.deepEqual(resumed.skipped, ['memory/index.json']);
    assert.deepEqual(resumed.migrated, ['social/index.json']);
    assert.equal(readFileSync(secondTarget, 'utf8'), '{"s":1}');
    assert.equal(existsSync(marker), true);
    assert.deepEqual(tmpFilesUnder(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('migrateLegacyFamilyState：发布前目标被并发创建时按 skipped 处理，不覆盖也不留临时文件', () => {
  const root = tempDir('humanlike-legacy-race-');
  try {
    const oldMemory = oldPathOf(root, 'humanlike-memory', 'memory', 'index');
    writeRaw(oldMemory, '{"legacy":1}');
    const target = oldPathOf(root, DEFAULT_PACK_ID, 'memory', 'index');
    let raced = false;
    const result = migrateLegacyFamilyState(root, new Date('2026-12-29T00:00:00Z'), () => {
      // 模拟 existsSync 检查通过后、link 发布前，外部写入了新键。
      if (!raced) {
        raced = true;
        writeRaw(target, '{"raced":"new"}');
      }
      return undefined;
    });
    assert.equal(result.alreadyMigrated, false);
    assert.equal(result.blocked, undefined);
    assert.deepEqual(result.migrated, []);
    assert.deepEqual(result.skipped, ['memory/index.json'], 'link 遇到 EEXIST 按 skipped 处理');
    assert.equal(readFileSync(target, 'utf8'), '{"raced":"new"}', '并发出现的新键不被覆盖');
    assert.equal(readFileSync(oldMemory, 'utf8'), '{"legacy":1}', '旧档原样保留');
    assert.equal(existsSync(join(root, LEGACY_FAMILY_STATE_MARKER)), true);
    assert.deepEqual(tmpFilesUnder(root), [], '并发跳过时临时文件也被清理');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ── b/c. 完整升级流程：确认前不迁移；确认后复制；工具读到旧记忆 ── */

interface UpgradeSpace {
  readonly dataDir: string;
  readonly botDir: string;
  readonly stateRoot: string;
  readonly cfg: HumanlikeRemakeSection;
  readonly oldBytes: Readonly<Record<string, Buffer>>;
}

function upgradeSpace(t: TestContext): UpgradeSpace {
  const dataDir = tempDir('humanlike-upgrade-data-');
  const botDir = tempDir('humanlike-upgrade-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });
  const stateRoot = STATE_ROOT(dataDir);
  const cfg: HumanlikeRemakeSection = { enabled: true, activePack: DEFAULT_PACK_ID, packsRoot: '' };
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({
      worlds: { humanlike: { enabled: false }, 'humanlike-remake': { ...cfg } },
    }),
  );
  // 旧类型 settings：无签名台账 + 默认包的记忆只读授权（升级后包 id 是默认包）。
  // 授权时间钉在世界 ManualClock 同一时刻，避免偏移时钟下 grantedAt 落到未来。
  writeSettings(
    join(dataDir, 'humanlike-remake', 'settings.json'),
    {
      grants: [
        {
          packId: DEFAULT_PACK_ID,
          packVersion: '0.1.0',
          toolId: 'memory_recall',
          moduleId: 'memory',
          scope: sessionScope('sess-a'),
          level: 'A',
        },
      ],
    },
    new Date('2026-12-29T00:00:00Z'),
  );

  const memory = emptyMemoryData();
  memory.records = [
    newMemoryRecord({
      id: 'm1',
      text: '旧记忆：对方喜欢乌龙茶',
      at: Date.parse('2026-12-20T00:00:00Z'),
      sessionKey: 'private:u-a',
      personId: 'u-a',
      scope: { location: { kind: 'private', id: 'u-a' }, subject: 'u-a' },
    }),
  ];
  memory.nextId = 2;
  const social = emptySocialData();
  social.nextId = 7;
  const emotion = emptyEmotionData();
  emotion.nextId = 5;
  const corpus = emptyCorpusData();
  corpus.nextSource = 3;
  const humanizer = emptyHumanizerData();
  humanizer.lastCursor = 9;

  const seeds: ReadonlyArray<readonly [string, string, string, unknown]> = [
    ['humanlike-memory', 'memory', 'index', memory],
    ['humanlike-social', 'social', 'index', social],
    ['humanlike-emotion', 'emotion', 'index', emotion],
    ['humanlike-corpus', 'corpus', 'index', corpus],
    ['humanlike-humanizer', 'humanizer', 'profile', humanizer],
  ];
  const oldBytes: Record<string, Buffer> = {};
  for (const [packId, moduleId, name, value] of seeds) {
    const path = oldPathOf(stateRoot, packId, moduleId, name);
    writeRaw(path, `${JSON.stringify(value, null, 2)}\n`);
    oldBytes[`${moduleId}/${name}.json`] = readFileSync(path);
  }
  return { dataDir, botDir, stateRoot, cfg, oldBytes };
}

function newWorld(space: UpgradeSpace): HumanlikeRemakeWorld {
  return new HumanlikeRemakeWorld({
    cfg: space.cfg,
    botDir: space.botDir,
    dataDir: space.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
    clock: new ManualClock(new Date('2026-12-29T00:00:00Z')),
  });
}

const invokeAuth = (world: HumanlikeRemakeWorld, method: string, args: unknown[] = []): Promise<unknown> => {
  const invoke = world.webUi().invoke;
  assert.ok(invoke, '壳没有面板 RPC');
  return invoke('authorization', method, args);
};

test('升级流程：基线确认前不迁移；确认后复制五份旧档并保留旧档；旧记忆可经工具读回', async (t) => {
  const space = upgradeSpace(t);
  const world = newWorld(space);
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost();
  await world.start(host);

  // 有旧 state/ 目录且没有基线：启动必须是异常、不能自动建立信任。
  const before = (await invokeAuth(world, 'baseline')) as { snapshot: { state: string; reason?: string } };
  assert.equal(before.snapshot.state, 'anomaly');
  assert.match(String(before.snapshot.reason), /基线缺失|先前状态/);

  // 确认前绝不迁移：新键目录/文件与迁移标记都不存在，旧档原样。
  for (const [label, bytes] of Object.entries(space.oldBytes)) {
    const [moduleId, file] = label.split('/');
    assert.equal(
      existsSync(join(space.stateRoot, DEFAULT_PACK_ID, moduleId!, file)),
      false,
      `确认前不创建新键：${label}`,
    );
    const oldPackId = LEGACY_FAMILY_PACK_IDS[moduleId!]!;
    const oldFile = join(space.stateRoot, oldPackId, moduleId!, file);
    assert.deepEqual(readFileSync(oldFile), bytes, `确认前旧档原样：${label}`);
  }
  assert.equal(existsSync(join(space.stateRoot, LEGACY_FAMILY_STATE_MARKER)), false);
  assert.equal(existsSync(join(space.stateRoot, DEFAULT_PACK_ID)), false, '确认前不建默认包状态目录');

  // 确认前只读：写权被拒，工具也读不到（不改旧档）。
  const configPath = join(space.botDir, 'config.json');
  const configBefore = readFileSync(configPath, 'utf8');

  const accepted = (await invokeAuth(world, 'acceptBaseline')) as {
    state: string;
    items: { config: string; settings: string };
  };
  assert.equal(accepted.state, 'ok');
  // config 基线项来自磁盘；迁移不写 config：磁盘配置逐字节不变，摘要与基线一致。
  assert.equal(readFileSync(configPath, 'utf8'), configBefore, '迁移不改 config.json');
  assert.equal(
    accepted.items.config,
    jsonSectionDigest(configPath, (value) => {
      const worlds = (value as { worlds?: Record<string, unknown> }).worlds;
      return worlds?.['humanlike-remake'];
    }),
    'config 基线项与磁盘一致',
  );

  // 确认后：五份文件按原字节复制到默认包新键，旧文件保留，标记写成。
  for (const [label, bytes] of Object.entries(space.oldBytes)) {
    const [moduleId, file] = label.split('/');
    const newFile = join(space.stateRoot, DEFAULT_PACK_ID, moduleId!, file);
    const oldFile = join(space.stateRoot, LEGACY_FAMILY_PACK_IDS[moduleId!]!, moduleId!, file);
    assert.deepEqual(readFileSync(newFile), bytes, `新键按字节复制：${label}`);
    assert.deepEqual(readFileSync(oldFile), bytes, `旧档保留不删：${label}`);
  }
  const marker = JSON.parse(
    readFileSync(join(space.stateRoot, LEGACY_FAMILY_STATE_MARKER), 'utf8'),
  ) as { version?: number; migratedAt?: string };
  assert.equal(marker.version, 1);
  assert.ok(typeof marker.migratedAt === 'string' && !Number.isNaN(Date.parse(marker.migratedAt)));
  const baselineAfter = (await invokeAuth(world, 'baseline')) as { snapshot: { state: string } };
  assert.equal(baselineAfter.snapshot.state, 'ok');

  // 真实 memory 实现经工具读回旧记忆（旧记忆不丢）。
  await ask(host, '在吗', {
    senderKey: 'private:u-a',
    sessionKey: 'sess-a',
    meta: { sender: { openid: 'u-a' } },
  });
  const recalled = await callExec(
    world,
    {
      operationId: 'op-legacy-memory-read',
      packVersion: '0.1.0',
      moduleId: 'memory',
      toolId: 'memory_recall',
      args: { query: '乌龙茶' },
    },
    'sess-a',
  );
  assert.equal(isFailed(recalled), false, textOf(recalled));
  assert.match(textOf(recalled), /旧记忆：对方喜欢乌龙茶/, '工具读到迁移后的旧记忆');

  // 面板也能读到同一份档案。
  const invoke = world.webUi().invoke;
  assert.ok(invoke);
  const status = (await invoke('memory', 'status', [])) as { counts: { records: number } };
  assert.equal(status.counts.records, 1, '记忆面板读到迁移后的旧记忆');
});

test('迁移一次与删除兜底：旧档后来被改不覆盖新键；删掉新键仍可读旧档', async (t) => {
  const space = upgradeSpace(t);
  const world = newWorld(space);
  t.after(async () => {
    await world.stop();
  });
  await world.start(makeFakeHost());

  const baselineBefore = (await invokeAuth(world, 'baseline')) as { snapshot: { state: string } };
  assert.equal(baselineBefore.snapshot.state, 'anomaly');
  const accepted = (await invokeAuth(world, 'acceptBaseline')) as {
    items: { config: string };
  };
  const newMemory = join(space.stateRoot, DEFAULT_PACK_ID, 'memory', 'index.json');
  const newBytes = readFileSync(newMemory);

  // 基线文件与 config 基线项不因迁移/再次调用迁移函数改变。
  const baselinePath = join(space.dataDir, 'humanlike-remake', 'baseline.json');
  const baselineBytes = readFileSync(baselinePath);
  const oldMemory = join(space.stateRoot, 'humanlike-memory', 'memory', 'index.json');
  writeRaw(oldMemory, '{"version":1,"records":[{"id":"m-old","text":"后来改过的旧档"}]}\n');
  assert.equal(migrateLegacyFamilyState(space.stateRoot, new Date()).alreadyMigrated, true);
  assert.deepEqual(readFileSync(baselinePath), baselineBytes, '迁移函数不改基线文件');
  assert.equal(
    ((await invokeAuth(world, 'baseline')) as { snapshot: { state: string } }).snapshot.state,
    'ok',
  );
  const acceptedAgain = (await invokeAuth(world, 'acceptBaseline')) as {
    state: string;
    items: { config: string };
  };
  assert.equal(acceptedAgain.state, 'ok');
  assert.equal(acceptedAgain.items.config, accepted.items.config, 'config 基线项不变（未写 config）');
  assert.deepEqual(readFileSync(newMemory), newBytes, '再次确认不覆盖新键（迁移一次）');

  // 重启后同样不再迁移覆盖：即使删掉标记，基线正常启动也只会补写标记、不覆盖已有新键。
  rmSync(join(space.stateRoot, LEGACY_FAMILY_STATE_MARKER), { force: true });
  await world.stop();
  const restarted = newWorld(space);
  t.after(async () => {
    await restarted.stop();
  });
  await restarted.start(makeFakeHost());
  assert.deepEqual(readFileSync(newMemory), newBytes, '重启后旧档改动不覆盖新键');
  assert.equal(
    existsSync(join(space.stateRoot, LEGACY_FAMILY_STATE_MARKER)),
    true,
    '基线正常启动会补做迁移并重写标记',
  );

  // 删除新键后仍可经旧键兜底读（旧档是后来改过的那份）。
  rmSync(newMemory, { force: true });
  const fallbackStore = new ModuleStateStore(space.stateRoot, DEFAULT_PACK_ID, 'memory', () => undefined);
  const fallback = fallbackStore.read('index') as { records?: Array<{ text?: string }> };
  assert.equal(fallback.records?.[0]?.text, '后来改过的旧档', '新键缺失时回读旧键');

  // 旧状态键删除后不会复活。
  fallbackStore.remove('index');
  assert.equal(fallbackStore.read('index'), undefined);
  assert.equal(existsSync(oldMemory), false);
});
