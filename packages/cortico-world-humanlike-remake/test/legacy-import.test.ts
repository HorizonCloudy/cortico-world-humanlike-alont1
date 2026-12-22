/**
 * 旧配置与旧档的一次性导入（#15）。
 *
 * 全部用合成档案：临时目录里手写 worlds.humanlike 段与 <dataDir>/humanlike/ 下的假状态文件，
 * 不读任何真实用户档案。断言的重点是：
 * - 预览只读，且把将导入/不会导入的项、文件摘要、覆盖与冲突都列出来；
 * - 取消或未确认零改动（逐字节）；
 * - 确认后新设置与旧档副本正确，旧世界一字节未改；
 * - 显式关闭项不被预设矩阵或默认值覆盖，缺失项不写；
 * - 写入进度记在快照里：完成与否不靠当前磁盘内容反推；
 * - 中途失去写权：停止、保留现场、可回滚；回滚每个写点也复读写权；
 * - 回滚只撤销本次导入涉及的键，导入后的其它设置变化保留；
 * - 导入目录里的链接与越界快照路径一律拒绝；
 * - 旧档缺失/损坏：明确错误，不写；
 * - 重复导入幂等或明确拒绝。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  AUTHORIZATION_PANEL,
  AuthorizationLedger,
  HumanlikeRemakeWorld,
  LegacyImporter,
  moduleSwitchKey,
  rpBoostEffect,
  type LegacyImportPreview,
  type LegacyWrittenRecord,
} from '../src/index.ts';
import { ManualClock } from './helpers/clock.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
import { writeSettings } from './helpers/grants.ts';
import { PACKAGE_DIR } from './helpers/world.ts';

const PACK_ID = 'humanlike-default';

/* ── 合成档案 ───────────────────────────────────────────────────── */

const legacyConfig = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  enabled: false,
  preset: 'daily',
  rpBoost: true,
  compactTools: false,
  customPrompt: '旧配置里的提示词',
  migrateLegacyData: true,
  modules: {
    affinity: false,
    life: true,
    together: true,
    mind: true,
    pulse: true,
    learn: false,
    clock: false,
    real: false,
    voice: true,
    feeling: true,
  },
  affinity: { enabled: true, favoredId: 'u1' },
  learn: { enabled: false },
  ...overrides,
});

const legacyFiles = (): Record<string, unknown> => ({
  'affinity.json': { people: { u1: { score: 3 }, u2: { score: 1 } }, groups: { g1: {} } },
  'mind.json': { items: [{ id: 'm1', text: '提醒' }], recent: [] },
  'pulse.json': { notes: [{ id: 'n1' }], obsessions: [], milestones: [] },
  'custom.json': { version: 1, rpBoostMode: 'append', customPrompt: '养成台的提示词', modules: [] },
  'real.json': { desk: { windows: ['不该导入的窗口标题'] } },
  'learn.json': { notes: [{ query: '不该导入的查询词' }] },
  'voice-review.jsonl': '{"sample":1}\n',
});

interface FixtureOptions {
  readonly guard?: (what?: string) => string | undefined;
  readonly config?: Record<string, unknown> | null;
  readonly files?: Record<string, unknown> | null;
  /** 数据目录根上的旧白名单文件（旧合并版的位置）。 */
  readonly rootFiles?: Record<string, unknown> | null;
  readonly settings?: Parameters<typeof writeSettings>[1];
  readonly clock?: ManualClock;
  readonly packId?: string;
  readonly moduleIds?: readonly string[];
  readonly moduleDefaults?: ReadonlyMap<string, unknown>;
  /** 不占预设名额的零工具模块（与壳的有效选择同一判据）。 */
  readonly exemptModuleIds?: readonly string[];
}

interface Fixture {
  readonly botDir: string;
  readonly dataDir: string;
  readonly legacyDir: string;
  readonly settingsPath: string;
  readonly ledger: AuthorizationLedger;
  readonly importer: LegacyImporter;
  readonly clock: ManualClock;
}

function fixture(t: TestContext, options: FixtureOptions = {}): Fixture {
  const botDir = tempDir('legacy-bot-');
  const dataDir = tempDir('legacy-data-');
  t.after(() => {
    rmSync(botDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  const config = options.config === undefined ? legacyConfig() : options.config;
  if (config !== null) {
    writeFileSync(
      join(botDir, 'config.json'),
      JSON.stringify({ worlds: { humanlike: config, 'humanlike-remake': { enabled: true } } }, null, 2),
    );
  }
  const legacyDir = join(dataDir, 'humanlike');
  const files = options.files === undefined ? legacyFiles() : options.files;
  if (files !== null) {
    mkdirSync(legacyDir, { recursive: true });
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(
        join(legacyDir, name),
        typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      );
    }
  }
  if (options.rootFiles !== undefined && options.rootFiles !== null) {
    for (const [name, value] of Object.entries(options.rootFiles)) {
      writeFileSync(
        join(dataDir, name),
        typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      );
    }
  }
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  const clock = options.clock ?? new ManualClock();
  // 夹具的时间必须与台账同源：台账读入时会核每级 TTL 上限，用真实时钟写 expiresAt、
  // 再让手动时钟（固定基准日）去读，A 级记录会在基准日过去约一天后被判超限丢弃。
  if (options.settings !== undefined) writeSettings(settingsPath, options.settings, clock.wallNow());
  const ledger = new AuthorizationLedger(settingsPath, () => undefined, { clock });
  const importer = new LegacyImporter({
    botDir,
    dataDir,
    packId: () => options.packId ?? PACK_ID,
    ledger,
    guard: options.guard ?? (() => undefined),
    clock,
    moduleIds: () => options.moduleIds ?? ['affinity', 'life', 'together', 'mind', 'pulse', 'learn', 'clock', 'real', 'voice', 'feeling'],
    moduleDefaults: () => options.moduleDefaults ?? new Map<string, unknown>(),
    exemptModuleIds: () => options.exemptModuleIds ?? [],
  });
  return { botDir, dataDir, legacyDir, settingsPath, ledger, importer, clock };
}

/** 目录树的逐字节指纹：相对路径 → sha256；用来断言「一个字节都没改」。 */
function treeOf(root: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const path = join(dir, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) {
        out.push([
          relative(root, path).split(sep).join('/'),
          createHash('sha256').update(readFileSync(path)).digest('hex'),
        ]);
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

const previewOf = (importer: LegacyImporter): LegacyImportPreview => {
  const plan = importer.preview();
  assert.ok(plan.ok, plan.ok ? '' : plan.error);
  return plan;
};

const itemOf = (preview: LegacyImportPreview, key: string) => {
  const item = preview.configItems.find((entry) => entry.key === key);
  assert.ok(item, `预览里应有 ${key}`);
  return item;
};

const itemByTarget = (preview: LegacyImportPreview, target: string) => {
  const item = preview.configItems.find((entry) => entry.target === target);
  assert.ok(item, `预览里应有目标 ${target}`);
  return item;
};

const importedRootOf = (dataDir: string): string =>
  join(dataDir, 'humanlike-remake', 'import', 'humanlike');

const snapshotOf = (dataDir: string): string =>
  join(dataDir, 'humanlike-remake', 'import', 'snapshot.json');

const kindsOf = (records: readonly LegacyWrittenRecord[]): string[] =>
  records.map((record) => record.kind);

/** 建目录链接：Windows 用 junction（不需要管理员），其它平台用 dir 链接。 */
function makeDirLink(target: string, link: string): boolean {
  try {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

/* ── 预览 ───────────────────────────────────────────────────────── */

test('预览：列出配置映射、模块选择、文件摘要、敏感跳过与冲突，且只读', (t) => {
  const f = fixture(t, {
    settings: {
      panel: { [PACK_ID]: { preset: 'custom', rpBoost: 'off' } },
      modules: { [moduleSwitchKey(PACK_ID, 'voice.enabled')]: false },
    },
  });
  const before = [...treeOf(f.dataDir), ...treeOf(f.botDir)];
  const preview = previewOf(f.importer);

  // 顶层映射：preset / rpBoost / customPrompt
  assert.equal(preview.preset, 'daily');
  assert.equal(preview.rpBoost, 'append');
  assert.equal(preview.customPrompt, '养成台的提示词', '养成台的提示词优先于配置里的文字');
  assert.match(preview.summary, /将导入/);
  assert.ok(preview.token.length > 0);
  assert.equal(preview.source.configSectionPresent, true);

  // 配置项：可映射的标 import，旧细项与总开关标 skip。
  assert.equal(itemOf(preview, 'worlds.humanlike.preset').action, 'import');
  assert.equal(itemOf(preview, 'worlds.humanlike.modules.affinity').mapped, false);
  assert.equal(itemOf(preview, 'worlds.humanlike.enabled').action, 'skip');
  assert.match(itemOf(preview, 'worlds.humanlike.enabled').reason ?? '', /宿主管理/);
  assert.equal(itemOf(preview, 'worlds.humanlike.affinity').action, 'skip');
  assert.match(itemOf(preview, 'worlds.humanlike.affinity').reason ?? '', /Playbook/);
  assert.equal(itemByTarget(preview, 'panel.rpBoost').mapped, 'append');

  // 文件：导入件有名、字节与条数摘要；敏感件单列且不导入。
  const names = preview.files.map((file) => file.name).sort();
  assert.deepEqual(names, ['affinity.json', 'custom.json', 'mind.json', 'pulse.json']);
  for (const file of preview.files) {
    assert.ok(file.bytes > 0, `${file.name} 应有字节数`);
    assert.ok(file.summary.length > 0, `${file.name} 应有摘要`);
    assert.equal(file.origin, f.legacyDir);
  }
  const skipped = new Map(preview.skippedFiles.map((file) => [file.name, file.reason]));
  assert.match(skipped.get('real.json') ?? '', /敏感数据/);
  assert.match(skipped.get('learn.json') ?? '', /敏感数据/);
  assert.match(skipped.get('voice-review.jsonl') ?? '', /未知旧档文件/);
  assert.deepEqual(preview.overwrites, [], '首次导入没有要覆盖的副本');

  // 冲突：现有 preset/rpBoost 与旧档不同，voice 开关也不同。
  assert.ok(preview.conflicts.some((item) => item.target === 'panel.preset'));
  assert.ok(preview.conflicts.some((item) => item.target === 'modules.voice.enabled'));

  // 模块选择：daily 矩阵里有 affinity，但显式关闭压过它。
  assert.equal(preview.modules.presetAfter, 'daily');
  assert.equal(preview.modules.explicit['affinity.enabled'], false);
  assert.equal(preview.modules.effectiveAfter['affinity'], false);
  assert.equal(preview.modules.effectiveBefore['affinity'], true);

  assert.deepEqual([...treeOf(f.dataDir), ...treeOf(f.botDir)], before, '预览不改任何文件');
});

test('P0-1 判空：只有 customPrompt/compactTools/migrateLegacyData/rpBoost 也算有内容', (t) => {
  const f = fixture(t, {
    config: {
      customPrompt: '只有提示词',
      compactTools: true,
      migrateLegacyData: false,
      rpBoost: false,
    },
    files: null,
  });
  const preview = previewOf(f.importer);
  assert.equal(itemOf(preview, 'worlds.humanlike.customPrompt').target, 'panel.customPrompt');
  assert.equal(itemOf(preview, 'worlds.humanlike.compactTools').mapped, true);
  assert.equal(itemOf(preview, 'worlds.humanlike.migrateLegacyData').mapped, false);
  assert.equal(itemOf(preview, 'worlds.humanlike.rpBoost').mapped, 'off');
  assert.equal(preview.rpBoost, 'off');
});

test('P0-9 预览列出导入目录里将被覆盖的文件（含内容相同）', (t) => {
  const f = fixture(t);
  const importedRoot = importedRootOf(f.dataDir);
  mkdirSync(importedRoot, { recursive: true });
  writeFileSync(join(importedRoot, 'affinity.json'), '{"existing":"不同"}');
  writeFileSync(join(importedRoot, 'mind.json'), readFileSync(join(f.legacyDir, 'mind.json')));

  const preview = previewOf(f.importer);
  const byName = new Map(preview.overwrites.map((item) => [item.name, item]));
  assert.equal(byName.get('affinity.json')?.sameContent, false);
  assert.equal(byName.get('mind.json')?.sameContent, true);
  assert.ok(preview.notes.some((note) => note.includes('会被覆盖') || note.includes('会覆盖')));
});

test('P0-8 预览：缺 worlds.humanlike 段的文案准确；提示词截断只给长度', (t) => {
  const missingSection = fixture(t, { config: null });
  writeFileSync(
    join(missingSection.botDir, 'config.json'),
    JSON.stringify({ worlds: { 'humanlike-remake': { enabled: true } } }),
  );
  const withFiles = previewOf(missingSection.importer);
  assert.ok(withFiles.notes.some((note) => note.includes('没有 worlds.humanlike 段')));

  const empty = fixture(t, { config: null, files: null });
  writeFileSync(
    join(empty.botDir, 'config.json'),
    JSON.stringify({ worlds: { 'humanlike-remake': { enabled: true } } }),
  );
  const failed = empty.importer.preview();
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.match(failed.error, /没有 worlds\.humanlike 段/);
    assert.match(failed.error, /没有可导入的内容/);
  }

  const longPrompt = 'x'.repeat(3200);
  const truncated = fixture(t, { config: { customPrompt: longPrompt }, files: null });
  const preview = previewOf(truncated.importer);
  const item = itemOf(preview, 'worlds.humanlike.customPrompt');
  assert.equal(typeof item.value, 'string');
  assert.match(item.value as string, /3200/);
  assert.match(item.value as string, /截断/);
  assert.ok(!(item.value as string).includes('x'.repeat(200)), 'value 不展示未截断全文');
  assert.equal((item.mapped as string).length, 3000);
  assert.ok(preview.notes.some((note) => note.includes('超过 3000 字')));
});

test('P0-12 modules 里的未知模块键列进「不导入」，不静默丢弃', (t) => {
  const f = fixture(t, {
    config: { modules: { affinity: false, mystery: true, another: 'x' } },
    files: { 'affinity.json': { people: {} } },
  });
  const preview = previewOf(f.importer);
  assert.equal(itemOf(preview, 'worlds.humanlike.modules.affinity').action, 'import');
  const mystery = itemOf(preview, 'worlds.humanlike.modules.mystery');
  assert.equal(mystery.action, 'skip');
  assert.match(mystery.reason ?? '', /未知模块 id/);
  assert.equal(itemOf(preview, 'worlds.humanlike.modules.another').action, 'skip');
});

test('P0-7 非默认包：预览不套默认包预设矩阵，按 custom 实算', (t) => {
  const defaults = new Map<string, unknown>([['mind.enabled', true]]);
  const other = fixture(t, {
    packId: 'other-pack',
    config: { preset: 'daily' },
    files: { 'affinity.json': { people: {} } },
    moduleIds: ['affinity', 'mind'],
    moduleDefaults: defaults,
  });
  const otherPreview = previewOf(other.importer);
  assert.equal(otherPreview.preset, 'custom');
  assert.equal(otherPreview.modules.matrix, null);
  assert.equal(otherPreview.modules.effectiveAfter['mind'], true, 'custom 下按包默认值');
  assert.ok(otherPreview.notes.some((note) => note.includes('非默认包')));

  const preset = fixture(t, {
    config: { preset: 'daily' },
    files: { 'affinity.json': { people: {} } },
    moduleIds: ['affinity', 'mind'],
    moduleDefaults: defaults,
  });
  const presetPreview = previewOf(preset.importer);
  assert.equal(presetPreview.preset, 'daily');
  assert.ok(presetPreview.modules.matrix?.includes('affinity'));
  assert.ok(!presetPreview.modules.matrix?.includes('mind'));
  assert.equal(presetPreview.modules.effectiveAfter['mind'], false, 'daily 矩阵外，默认值不能加回');
});

test('旧档预览与壳同一豁免判据：零工具的 group 在 daily 下仍算有效', (t) => {
  const defaults = new Map<string, unknown>([['group.enabled', true]]);
  const f = fixture(t, {
    config: { preset: 'daily' },
    files: { 'affinity.json': { people: {} } },
    moduleIds: ['affinity', 'group'],
    moduleDefaults: defaults,
    exemptModuleIds: ['group'],
  });
  const preview = previewOf(f.importer);
  assert.ok(!preview.modules.matrix?.includes('group'), '豁免模块不在矩阵里');
  assert.equal(preview.modules.effectiveAfter['group'], true, '按独立开关，不被矩阵裁掉');
  assert.equal(preview.modules.effectiveBefore['group'], true);
});

/* ── 取消 / 未确认 ──────────────────────────────────────────────── */

test('取消：错误令牌或过期令牌都不改文件（逐字节）', (t) => {
  const clock = new ManualClock();
  const f = fixture(t, { clock });
  const before = [...treeOf(f.dataDir), ...treeOf(f.botDir)];

  assert.throws(() => f.importer.import('not-a-token'), /令牌无效或已使用/);
  assert.deepEqual([...treeOf(f.dataDir), ...treeOf(f.botDir)], before);

  const preview = previewOf(f.importer);
  clock.advance(6 * 60_000);
  assert.throws(() => f.importer.import(preview.token), /预览已过期/);
  assert.deepEqual([...treeOf(f.dataDir), ...treeOf(f.botDir)], before);
});

/* ── 确认导入 ───────────────────────────────────────────────────── */

test('确认导入：新设置与旧档副本正确，written 是结构化记录，旧世界一字节未改', (t) => {
  const f = fixture(t);
  const oldConfig = readFileSync(join(f.botDir, 'config.json'));
  const oldFiles = treeOf(f.legacyDir);
  const preview = previewOf(f.importer);
  const result = f.importer.import(preview.token);

  assert.ok(result.ok);
  assert.equal(result.alreadyImported, false);
  assert.deepEqual(kindsOf(result.written).slice(0, 2), ['settings-init', 'panel']);
  const panelRecord = result.written.find((record) => record.kind === 'panel');
  assert.ok(panelRecord?.kind === 'panel');
  assert.deepEqual(panelRecord.keys, ['compactTools', 'customPrompt', 'migrateLegacyData', 'preset', 'rpBoost']);
  const moduleRecord = result.written.find((record) => record.kind === 'module');
  assert.ok(moduleRecord?.kind === 'module');
  assert.equal(moduleRecord.key, 'affinity.enabled');
  const fileRecord = result.written.find((record) => record.kind === 'file');
  assert.ok(fileRecord?.kind === 'file');
  assert.equal(fileRecord.rel, 'humanlike-remake/import/humanlike/affinity.json');

  // 新设置：面板值与模块开关（含显式 false）。
  const panel = f.ledger.panelValues(PACK_ID);
  assert.equal(panel['preset'], 'daily');
  assert.equal(panel['rpBoost'], 'append');
  assert.equal(panel['customPrompt'], '养成台的提示词');
  assert.equal(panel['compactTools'], false);
  assert.equal(panel['migrateLegacyData'], true);
  assert.equal(f.ledger.moduleSetting(PACK_ID, 'affinity.enabled'), false);
  assert.equal(f.ledger.moduleSetting(PACK_ID, 'voice.enabled'), true);

  // 旧档副本：内容逐字节相同，落在新命名空间。
  const importedRoot = importedRootOf(f.dataDir);
  for (const name of ['affinity.json', 'custom.json', 'mind.json', 'pulse.json']) {
    assert.deepEqual(
      readFileSync(join(importedRoot, name)),
      readFileSync(join(f.legacyDir, name)),
      `${name} 应逐字节复制`,
    );
  }
  assert.ok(existsSync(snapshotOf(f.dataDir)));

  // 旧命名空间：配置与数据文件都没变。
  assert.deepEqual(readFileSync(join(f.botDir, 'config.json')), oldConfig);
  assert.deepEqual(treeOf(f.legacyDir), oldFiles);
});

test('P0-2 只导入文件：设置文件不存在也算完成，重复导入幂等', (t) => {
  const f = fixture(t, { config: null, files: { 'affinity.json': { people: {} } } });
  const first = previewOf(f.importer);
  const done = f.importer.import(first.token);
  assert.ok(done.ok);
  assert.equal(existsSync(f.settingsPath), false, '只导入文件不建设置文件');

  const second = previewOf(f.importer);
  assert.equal(second.previousImport?.complete, true, '按快照 written 判定完成，不因设置文件缺失误判');
  const again = f.importer.import(second.token);
  assert.ok(again.ok);
  assert.equal(again.alreadyImported, true);
});

test('P0-2 中途停止但目标值原本相同：仍判未完成', (t) => {
  let blockAt = '';
  const f = fixture(t, {
    config: { preset: 'daily' },
    files: null,
    settings: { panel: { [PACK_ID]: { preset: 'daily' } } },
    guard: (what) => (what === blockAt ? '测试注入：写权不在本世界' : undefined),
  });
  const preview = previewOf(f.importer);
  blockAt = '写面板设置';
  const stopped = f.importer.import(preview.token);
  assert.equal(stopped.ok, false);
  if (stopped.ok) return;
  assert.deepEqual(stopped.written, [], '被拦下时没有成功写入');
  blockAt = '';
  const again = previewOf(f.importer);
  assert.equal(again.previousImport?.complete, false, '目标值原本相同也不能反推成完成');
});

test('P0-3 rpBoost：显式 false 不被 custom.json 默认 append 覆盖', (t) => {
  const f = fixture(t, {
    config: { preset: 'custom', rpBoost: false },
    files: { 'custom.json': { rpBoostMode: 'append', customPrompt: '提示词' } },
  });
  const preview = previewOf(f.importer);
  assert.equal(preview.rpBoost, 'off');
  const item = itemOf(preview, 'worlds.humanlike.rpBoost');
  assert.equal(item.mapped, 'off');
  assert.match(item.reason ?? '', /false/);
  assert.equal(preview.customPrompt, '提示词');
  assert.equal(rpBoostEffect('off', 'custom', '提示词').usesCustomPrompt, true);
});

test('P0-3 rpBoost：custom.json 无 rpBoostMode 时提示准确，提示词仍生效', (t) => {
  const f = fixture(t, {
    config: { preset: 'custom' },
    files: { 'custom.json': { customPrompt: '提示词' } },
  });
  const preview = previewOf(f.importer);
  assert.equal(preview.rpBoost, 'append');
  const item = itemOf(preview, 'data.custom.json.rpBoostMode');
  assert.match(item.reason ?? '', /没有 rpBoostMode/);
  assert.match(item.reason ?? '', /append/);
  assert.equal(preview.customPrompt, '提示词');
  assert.notEqual(preview.rpBoost, 'use', '有提示词时不能导入一个不生效的 use');
});

test('P0-3 rpBoost：strong_model 强制关内置语感，提示词按 off 导入', (t) => {
  const f = fixture(t, {
    config: { preset: 'strong_model' },
    files: { 'custom.json': { customPrompt: '提示词' } },
  });
  const preview = previewOf(f.importer);
  assert.equal(preview.rpBoost, 'off');
  assert.equal(preview.customPrompt, '提示词');
  assert.equal(rpBoostEffect('off', 'strong_model', '提示词').usesCustomPrompt, true);
});

/* ── 回滚 ───────────────────────────────────────────────────────── */

test('回滚：恢复导入件原字节，只撤销本次涉及的键，costPreview 的后改保留', (t) => {
  const f = fixture(t, {
    settings: {
      grants: [{ packId: PACK_ID, toolId: 'lookup_local' }],
      panel: { [PACK_ID]: { costPreview: true } },
    },
  });
  const importedRoot = importedRootOf(f.dataDir);
  mkdirSync(importedRoot, { recursive: true });
  writeFileSync(join(importedRoot, 'affinity.json'), '{"old":"副本"}');

  const preview = previewOf(f.importer);
  const imported = f.importer.import(preview.token);
  assert.ok(imported.ok);
  f.ledger.setPanelValues(PACK_ID, { costPreview: false });

  const rolled = f.importer.rollback();
  assert.ok(rolled.ok);
  assert.equal(rolled.importId, imported.importId);
  const panel = f.ledger.panelValues(PACK_ID);
  assert.equal(panel['costPreview'], false, '导入后改的 costPreview 保留');
  assert.equal(panel['preset'], undefined, '导入写入的预设被撤回');
  assert.equal(f.ledger.moduleSetting(PACK_ID, 'affinity.enabled'), undefined);
  assert.equal(f.ledger.list().length, 1, '授权记录不受回滚影响');
  assert.equal(readFileSync(join(importedRoot, 'affinity.json'), 'utf8'), '{"old":"副本"}');
  assert.equal(existsSync(join(importedRoot, 'mind.json')), false, '原本不存在的导入件被删掉');
  assert.equal(existsSync(snapshotOf(f.dataDir)), false);
});

test('P0-5 回滚每个写点复读写权：失去写权时停止并保留现场，可重试', (t) => {
  let blockAt = '';
  const f = fixture(t, {
    guard: (what) => (what === blockAt ? '测试注入：写权不在本世界' : undefined),
  });
  const preview = previewOf(f.importer);
  assert.ok(f.importer.import(preview.token).ok);

  blockAt = '回滚模块开关';
  const stopped = f.importer.rollback();
  assert.equal(stopped.ok, false);
  if (stopped.ok) return;
  assert.match(stopped.reason, /写权不在本世界|测试注入/);
  assert.ok(stopped.restored.some((record) => record.kind === 'panel'));
  assert.ok(existsSync(snapshotOf(f.dataDir)), '快照保留');

  blockAt = '';
  const retried = f.importer.rollback();
  assert.ok(retried.ok);
  assert.equal(existsSync(snapshotOf(f.dataDir)), false);
});

test('P0-5 删快照前也复读写权：被拒时快照与现场都在', (t) => {
  let blockAt = '';
  const f = fixture(t, {
    guard: (what) => (what === blockAt ? '测试注入：写权不在本世界' : undefined),
  });
  const preview = previewOf(f.importer);
  assert.ok(f.importer.import(preview.token).ok);

  blockAt = '删除导入快照';
  const stopped = f.importer.rollback();
  assert.equal(stopped.ok, false);
  if (stopped.ok) return;
  assert.ok(existsSync(snapshotOf(f.dataDir)));

  blockAt = '';
  assert.ok(f.importer.rollback().ok);
});

test('P0-6 导入目录被换成链接：拒绝写入，旧命名空间不动', (t) => {
  const f = fixture(t);
  const preview = previewOf(f.importer);
  const importedRoot = importedRootOf(f.dataDir);
  if (!makeDirLink(f.legacyDir, importedRoot)) {
    t.skip('当前环境无法创建目录链接');
    return;
  }
  const before = treeOf(f.legacyDir);
  try {
    assert.throws(() => f.importer.import(preview.token), /链接|联接点|真实路径/);
    assert.deepEqual(treeOf(f.legacyDir), before);
  } finally {
    try {
      rmdirSync(importedRoot);
    } catch {
      // 清理失败不掩盖断言结果。
    }
  }
});

test('P0-6 快照 rel 越界：回滚预检拒绝，不动现场', (t) => {
  const f = fixture(t);
  const preview = previewOf(f.importer);
  assert.ok(f.importer.import(preview.token).ok);
  const snapshotPath = snapshotOf(f.dataDir);
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    files: Array<{ rel: string }>;
  };
  assert.ok(snapshot.files.length > 0);
  snapshot.files[0].rel = '../outside.json';
  writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2));
  const settingsBefore = readFileSync(f.settingsPath);

  assert.throws(() => f.importer.rollback(), /快照路径|越出数据目录/);
  assert.deepEqual(readFileSync(f.settingsPath), settingsBefore, '预检失败不恢复任何东西');
  assert.ok(existsSync(snapshotPath));
  assert.equal(existsSync(join(f.dataDir, '..', 'outside.json')), false);
});

/* ── 显式关闭与缺失项 ──────────────────────────────────────────── */

test('显式关闭项保留：预设矩阵不覆盖 false；缺失的模块开关不写', (t) => {
  const f = fixture(t, {
    config: legacyConfig({
      modules: { affinity: false },
      preset: 'daily',
    }),
    files: { 'affinity.json': { people: {} } },
  });
  const preview = previewOf(f.importer);
  assert.equal(preview.modules.effectiveAfter['affinity'], false, 'daily 矩阵选中 affinity，但显式关闭优先');
  assert.ok(preview.notes.some((note) => note.includes('缺少')));

  const imported = f.importer.import(preview.token);
  assert.ok(imported.ok);
  assert.equal(f.ledger.moduleSetting(PACK_ID, 'affinity.enabled'), false);
  assert.equal(f.ledger.moduleSetting(PACK_ID, 'mind.enabled'), undefined, '缺失项不写');
});

/* ── 旧档位置 ──────────────────────────────────────────────────── */

test('P0-11 数据目录根的旧白名单文件也读；humanlike/ 优先；更早的位置只列出不读', (t) => {
  const f = fixture(t, {
    config: null,
    files: { 'mind.json': { items: [{ id: 'new' }] } },
    rootFiles: { 'life.json': { energy: 1 }, 'mind.json': { items: [{ id: 'old' }] } },
  });
  const liteDir = join(f.dataDir, 'humanlike-lite');
  mkdirSync(liteDir, { recursive: true });
  writeFileSync(join(liteDir, 'voice.json'), JSON.stringify({ samples: [] }));

  const preview = previewOf(f.importer);
  const life = preview.files.find((file) => file.name === 'life.json');
  assert.equal(life?.origin, f.dataDir, '根上的白名单文件被读入');
  const mind = preview.files.find((file) => file.name === 'mind.json');
  assert.equal(mind?.origin, f.legacyDir, 'humanlike/ 有同名文件时以它为准');
  assert.ok(preview.source.unreadLocations.some((item) => item.path === liteDir && item.present));
  assert.ok(preview.notes.some((note) => note.includes('humanlike-lite')));
  assert.ok(!preview.files.some((file) => file.name === 'voice.json'), 'lite 里的文件不读');

  const done = f.importer.import(preview.token);
  assert.ok(done.ok);
  assert.ok(existsSync(join(importedRootOf(f.dataDir), 'life.json')));
});

/* ── 令牌绑定与幂等 ────────────────────────────────────────────── */

test('P1-20 预览后新侧设置变化：导入被拒，要求重新预览', (t) => {
  const f = fixture(t);
  const preview = previewOf(f.importer);
  assert.ok(f.ledger.ensureSettingsFile());
  f.ledger.setPanelValues(PACK_ID, { costPreview: false });
  assert.throws(() => f.importer.import(preview.token), /重新预览/);
  assert.equal(existsSync(snapshotOf(f.dataDir)), false, '拒绝发生在写快照之前');
});

test('重复导入：同一来源幂等；来源变化或导入结果被改后明确拒绝，回滚后可再来', (t) => {
  const f = fixture(t);
  const first = previewOf(f.importer);
  assert.ok(f.importer.import(first.token).ok);
  const afterFirst = [...treeOf(f.dataDir), ...treeOf(f.botDir)];

  const again = previewOf(f.importer);
  assert.ok(again.previousImport !== undefined);
  assert.equal(again.previousImport?.complete, true);
  const second = f.importer.import(again.token);
  assert.ok(second.ok);
  assert.equal(second.alreadyImported, true);
  assert.deepEqual([...treeOf(f.dataDir), ...treeOf(f.botDir)], afterFirst, '幂等：没有新写入');

  // 导入后的设置被改动：不能冒充「已导入过」。
  f.ledger.setPanelValues(PACK_ID, { preset: 'custom' });
  const changedSettings = previewOf(f.importer);
  assert.throws(() => f.importer.import(changedSettings.token), /已被改动|先回滚/);
  assert.ok(f.importer.rollback().ok);

  // 来源变了：拒绝，必须先回滚（上面已回滚，这里重新导入后再改来源）。
  const retry = previewOf(f.importer);
  assert.ok(f.importer.import(retry.token).ok);
  writeFileSync(
    join(f.legacyDir, 'affinity.json'),
    JSON.stringify({ people: { u1: { score: 9 } } }, null, 2),
  );
  const changed = previewOf(f.importer);
  assert.throws(() => f.importer.import(changed.token), /先回滚/);

  assert.ok(f.importer.rollback().ok);
  const final = previewOf(f.importer);
  assert.ok(f.importer.import(final.token).ok);
});

/* ── 缺失 / 损坏 ───────────────────────────────────────────────── */

test('旧档缺失：明确错误，不写任何文件', (t) => {
  const f = fixture(t, { config: null, files: null });
  const before = [...treeOf(f.dataDir), ...treeOf(f.botDir)];
  const plan = f.importer.preview();
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.match(plan.error, /没有可导入的旧配置或旧档/);
  assert.throws(() => f.importer.import('anything'), /令牌无效或已使用/);
  assert.deepEqual([...treeOf(f.dataDir), ...treeOf(f.botDir)], before);
});

test('旧档损坏：预览明确报错，导入被拒且不写', (t) => {
  const f = fixture(t, { files: { 'affinity.json': '{oops' } });
  const before = [...treeOf(f.dataDir), ...treeOf(f.botDir)];
  const plan = f.importer.preview();
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.match(plan.error, /旧档文件损坏/);
  // 损坏时 preview 不发令牌，import 无从开始。
  assert.throws(() => f.importer.import('anything'), /令牌无效或已使用/);
  assert.deepEqual([...treeOf(f.dataDir), ...treeOf(f.botDir)], before);
});

test('旧档目录读不了：预览返回 ok:false 而不是抛', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 上 chmod 不生效，无法稳定造出 readdir 失败');
    return;
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root 不受目录权限限制');
    return;
  }
  const f = fixture(t);
  chmodSync(f.legacyDir, 0o000);
  // t.after 按登记顺序跑，fixture 的 rmSync 登记在前：权限要在测试体里还回去，
  // 否则清理钩子扫不开这个目录。finally 让断言失败时也还。
  try {
    const plan = f.importer.preview();
    assert.equal(plan.ok, false);
    if (!plan.ok) assert.match(plan.error, /读不到旧档目录/);
  } finally {
    chmodSync(f.legacyDir, 0o755);
  }
});

/* ── 面板 RPC ──────────────────────────────────────────────────── */

test('面板 RPC：previewLegacyImport / importLegacy / rollbackLegacy 走真实入口', async (t) => {
  const dataDir = tempDir('legacy-rpc-data-');
  const botDir = tempDir('legacy-rpc-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: false, preset: 'daily', modules: { affinity: false } } } }),
  );
  mkdirSync(join(dataDir, 'humanlike'), { recursive: true });
  writeFileSync(join(dataDir, 'humanlike', 'affinity.json'), JSON.stringify({ people: { u1: {} } }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  writePack(packsRoot, { modules: [defaultModule()] });

  const world = new HumanlikeRemakeWorld({
    cfg: { enabled: true, activePack: 'test-pack', packsRoot: '' },
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  t.after(async () => {
    await world.stop();
  });
  const invoke = async (method: string, ...args: unknown[]): Promise<unknown> => {
    const decl = world.webUi();
    assert.equal(typeof decl.invoke, 'function');
    return decl.invoke?.(AUTHORIZATION_PANEL, method, args);
  };

  await assert.rejects(() => invoke('importLegacy', 'nope'), /令牌无效或已使用/);
  const preview = (await invoke('previewLegacyImport')) as LegacyImportPreview;
  assert.equal(preview.ok, true);
  // test-pack 不是默认包：预览按实际行为强制 custom，不套默认包矩阵。
  assert.equal(preview.preset, 'custom');
  assert.equal(preview.modules.matrix, null);

  const imported = (await invoke('importLegacy', preview.token)) as { ok: boolean };
  assert.equal(imported.ok, true);
  const settings = JSON.parse(
    readFileSync(join(dataDir, 'humanlike-remake', 'settings.json'), 'utf8'),
  ) as { panel?: Record<string, Record<string, unknown>>; modules?: Record<string, unknown> };
  assert.equal(settings.panel?.['test-pack']?.['preset'], 'daily');
  assert.equal(settings.modules?.[moduleSwitchKey('test-pack', 'affinity.enabled')], false);

  const rolled = (await invoke('rollbackLegacy')) as { ok: boolean };
  assert.equal(rolled.ok, true);
  assert.equal(existsSync(join(dataDir, 'humanlike-remake', 'settings.json')), false);
});

test('strong_model 的语感说明不自相矛盾：关了内置就别说还在用（审查 L28）', () => {
  for (const mode of ['use', 'append', 'replace'] as const) {
    for (const custom of ['', '提示词']) {
      const effect = rpBoostEffect(mode, 'strong_model', custom);
      assert.match(effect.text, /强制关闭内置语感/, `${mode}/${custom}`);
      assert.doesNotMatch(effect.text, /仍用内置语感|只注入内置语感/, `${mode}/${custom}`);
    }
  }
  assert.match(rpBoostEffect('replace', 'strong_model', '').text, /不注入语感/);
  assert.match(rpBoostEffect('replace', 'strong_model', '提示词').text, /只注入自定义提示词/);
  // off 模式说的是自己关的，不套 strong_model 那句。
  assert.match(rpBoostEffect('off', 'strong_model', '提示词').text, /当前模式关闭内置语感/);
});

test('半途停住的导入回滚只撤销写过的：没碰过的开关与文件留住别人的改动（审查 L6）', (t) => {
  let moduleWrites = 0;
  let block = false;
  const f = fixture(t, {
    guard: (what) => {
      if (what !== '写模块开关') return undefined;
      moduleWrites += 1;
      return block && moduleWrites === 2 ? '测试注入：写权不在本世界' : undefined;
    },
  });
  const preview = previewOf(f.importer);
  block = true;
  const stopped = f.importer.import(preview.token);
  assert.equal(stopped.ok, false, '第二个模块开关应当被拒');
  const snapshot = JSON.parse(readFileSync(snapshotOf(f.dataDir), 'utf8')) as {
    modules: Array<{ key: string }>;
    files: Array<{ rel: string }>;
    written: Array<{ kind: string; key?: string; rel?: string }>;
  };
  const unwrittenModule = snapshot.modules.find(
    (entry) => !snapshot.written.some((have) => have.kind === 'module' && have.key === entry.key),
  );
  assert.ok(unwrittenModule, '应当有一个没写过的模块开关');
  const unwrittenFile = snapshot.files.find(
    (entry) => !snapshot.written.some((have) => have.kind === 'file' && have.rel === entry.rel),
  );
  assert.ok(unwrittenFile, '应当有一个没写过的旧档副本路径');
  // 导入停住之后，别人改了那个没写过的开关，也在那个路径上放了自己的文件。
  f.ledger.setModule(PACK_ID, unwrittenModule.key, true, f.clock.wallNow());
  const filePath = join(f.dataDir, unwrittenFile.rel);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, '{"别人的":"内容"}');
  block = false;
  const rolled = f.importer.rollback();
  assert.ok(rolled.ok, rolled.ok ? '' : rolled.reason);
  assert.equal(f.ledger.moduleSetting(PACK_ID, unwrittenModule.key), true, '没写过的开关不回滚');
  assert.equal(readFileSync(filePath, 'utf8'), '{"别人的":"内容"}', '没写过的文件不删');
});
