/**
 * #14 八预设与面板：矩阵、旧映射、显式关闭、切回、首次默认值、预览/撤销与隐私。
 *
 * 全部用合成数据与假宿主；不调模型、不出网、不读本机。
 * 矩阵与策略的纯函数来自壳的 presets.ts；面板与挂载行为走假宿主上的真实壳。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { panelDefaults } from 'humanlike-playbook-schema';
import {
  CUSTOM_INITIAL_MODULES,
  DEFAULT_PACK_ID,
  MODULE_IDS,
  PANEL_SETTINGS_DEFAULTS,
  PRESET_MODULES,
  PRESET_NAMES,
  PRESET_POLICIES,
  exemptModuleIdsOf,
  normalizePreset,
  normalizeRpBoost,
  panelSettingsOf,
  presetPolicy,
  renderRpBoost,
  rpBoostEffect,
  rpBoostUsesCustomPrompt,
  selectModules,
  toolBlockedByPreset,
  type ModuleId,
  type PresetName,
} from '../src/index.ts';
import type { HumanizerData } from '../src/implementations/humanizer.ts';
import type { PresetPreview } from '../src/preset-preview.ts';
import {
  DEFAULT_PACK_DIR,
  READ_TOOLS,
  askPrivate,
  assertInjected,
  assertNotInjected,
  authorizeAndExec,
  emptyPackageDir,
  exec,
  harness,
  invokePanel,
  type DefaultHarness,
} from './helpers/default-pack.ts';
import { ManualClock } from './helpers/clock.ts';
import { humanizerHarness, pushOwnOutputA, readHumanizerState } from './helpers/humanizer-pack.ts';
import { tempDir } from './helpers/pack.ts';
import { PACKAGE_DIR, isFailed, textOf } from './helpers/world.ts';

/** 全部只读工具：授予 A 级后各模块都能挂载。 */
const ALL_READ_TOOLS = [
  ...READ_TOOLS,
  'voice_summary',
  'feeling_now',
  'clock_now',
  'learn_recall',
] as const;

const none = (): undefined => undefined;

/** 按面板默认值（fields.yaml）解析 custom。 */
const PANEL_DEFAULT_OF = (moduleId: ModuleId): unknown => {
  const text = readFileSync(join(DEFAULT_PACK_DIR, 'panel', 'fields.yaml'), 'utf8');
  return panelDefaults(new Map([['panel/fields.yaml', text]]), 'panel/fields.yaml').get(
    `${moduleId}.enabled`,
  );
};

const selectedOf = (preset: PresetName, explicit: (id: ModuleId) => boolean | undefined = none): ModuleId[] =>
  MODULE_IDS.filter((moduleId) => selectModules(preset, explicit, PANEL_DEFAULT_OF)[moduleId]);

const settingsJson = (h: DefaultHarness): Record<string, any> =>
  JSON.parse(readFileSync(h.settingsPath, 'utf8')) as Record<string, any>;

/* ── 矩阵 ─────────────────────────────────────────────────────── */

test('八预设的选中集合逐项断言', () => {
  const expected: Record<PresetName, ModuleId[]> = {
    light_chat: [],
    roleplay: ['feeling', 'voice'],
    daily: ['affinity', 'life', 'together', 'pulse', 'feeling'],
    autonomous: ['affinity', 'life', 'clock', 'together', 'mind', 'pulse', 'feeling'],
    custom: ['affinity', 'life', 'together', 'mind', 'pulse'],
    companion: ['affinity', 'life', 'together', 'mind', 'pulse'],
    group: ['affinity', 'learn', 'life', 'pulse'],
    strong_model: ['affinity', 'life', 'together', 'mind', 'pulse'],
  };
  // 按 MODULE_IDS 的声明顺序比较，不依赖手写数组的顺序。
  const canonical = (ids: readonly ModuleId[]): ModuleId[] =>
    MODULE_IDS.filter((moduleId) => ids.includes(moduleId));
  assert.deepEqual([...PRESET_NAMES].sort(), Object.keys(expected).sort(), '八个值一个不多一个不少');
  for (const preset of PRESET_NAMES) {
    assert.deepEqual(selectedOf(preset), canonical(expected[preset]), preset);
    const declared = PRESET_MODULES[preset];
    assert.deepEqual(
      declared === null ? null : canonical(declared),
      preset === 'custom' ? null : canonical(expected[preset]),
      `${preset} 的矩阵与解析一致`,
    );
  }
});

test('零工具豁免模块不占预设名额：除 roleplay 外按独立开关，显式关闭优先', () => {
  for (const preset of PRESET_NAMES) {
    // roleplay 是角色扮演场合：上游明确关闭群聊提示，矩阵不含它即关闭。
    const byDefault = preset !== 'roleplay';
    assert.equal(
      selectModules(preset, () => undefined, () => true, ['group'] as const, () => true)['group'],
      byDefault,
      `${preset}：默认${byDefault ? '开' : '关'}`,
    );
    assert.equal(
      selectModules(preset, () => false, () => true, ['group'] as const, () => true)['group'],
      false,
      `${preset}：显式关闭优先`,
    );
  }
  // roleplay 下显式打开也不能加回：豁免在 roleplay 不生效。
  assert.equal(selectModules('roleplay', () => true, () => true, ['group'] as const, () => true)['group'], false);
  // 面板用的同一判据：roleplay 没有豁免模块，其它预设按零工具集合。
  const modules = [{ id: 'group', tools: [] }];
  assert.deepEqual([...exemptModuleIdsOf('daily', modules)], ['group']);
  assert.deepEqual([...exemptModuleIdsOf('roleplay', modules)], []);
});

test('light_chat 无子模块；daily 有 feeling 无 mind；autonomous 再加 mind 与 clock', () => {
  assert.equal(selectedOf('light_chat').length, 0);
  const daily = new Set(selectedOf('daily'));
  assert.ok(daily.has('feeling'), 'daily 有 feeling');
  assert.ok(!daily.has('mind'), 'daily 没有 mind');
  const autonomous = new Set(selectedOf('autonomous'));
  for (const moduleId of daily) assert.ok(autonomous.has(moduleId), `autonomous 含 daily 的 ${moduleId}`);
  assert.ok(autonomous.has('mind'));
  assert.ok(autonomous.has('clock'));
  assert.deepEqual(
    selectedOf('autonomous').filter((id) => !daily.has(id)),
    ['clock', 'mind'],
    'autonomous 相对 daily 只多 mind 与 clock',
  );
});

test('旧预设映射：companion/strong_model 同 custom 初始，group 四项；旧布尔 rpBoost 映射成四档', () => {
  assert.deepEqual(selectedOf('companion'), [...CUSTOM_INITIAL_MODULES]);
  assert.deepEqual(selectedOf('strong_model'), selectedOf('companion'));
  assert.deepEqual(selectedOf('group'), ['affinity', 'learn', 'life', 'pulse']);

  // 旧档的值原样认识；缺失或未知按 custom，不静默改成别的预设。
  for (const legacy of ['custom', 'companion', 'group', 'strong_model'] as const) {
    assert.equal(normalizePreset(legacy), legacy);
  }
  assert.equal(normalizePreset(undefined), 'custom');
  assert.equal(normalizePreset('no_such_preset'), 'custom');

  // 旧档的显式关闭项保留：companion 矩阵含 mind，但明确关过就不选。
  assert.equal(selectModules('companion', (id) => (id === 'mind' ? false : undefined))['mind'], false);

  // 旧版 rpBoost 是布尔值：true → use，false → off。
  const old = panelSettingsOf({ preset: 'companion', rpBoost: true });
  assert.equal(old.preset, 'companion');
  assert.equal(old.rpBoost, 'use');
  assert.equal(panelSettingsOf({ preset: 'group', rpBoost: false }).rpBoost, 'off');
  // 旧档没有的新键落默认，不抛错。
  const bare = panelSettingsOf({ preset: 'daily' });
  assert.equal(bare.customPrompt, '');
  assert.equal(bare.migrateLegacyData, false);
  assert.equal(bare.compactTools, true);
});

/* ── 显式关闭与切回 ──────────────────────────────────────────── */

test('明确关闭项不被预设覆盖；预设不写回独立开关，切回 custom 原样恢复', async (t) => {
  const h = await harness(t, {
    readTools: ALL_READ_TOOLS,
    modules: { 'mind.enabled': false, 'voice.enabled': true },
    packPanel: { preset: 'autonomous' },
  });

  // autonomous 矩阵含 mind，但显式关闭优先；用与时间相关的一句让 clock 也挂上。
  const note = await askPrivate(h, '现在几点了？');
  assertNotInjected(note, 'mind');
  for (const moduleId of ['affinity', 'life', 'together', 'pulse', 'feeling', 'clock'] as const) {
    assertInjected(note, moduleId);
  }
  // 显式开启不能把矩阵外的 voice 加回来。
  assertNotInjected(note, 'voice');

  // 切回 custom：两个显式值都还在，mind 仍关、voice 仍开。
  await invokePanel(h, 'resetPanelValue', ['preset']);
  const after = await askPrivate(h, '在吗');
  assertNotInjected(after, 'mind');
  assertInjected(after, 'voice');
  const saved = settingsJson(h);
  assert.equal(saved.modules[`${DEFAULT_PACK_ID}/mind.enabled`], false, '显式关闭没被覆盖');
  assert.equal(saved.modules[`${DEFAULT_PACK_ID}/voice.enabled`], true, '显式开启没被覆盖');
  assert.equal(saved.panel?.[DEFAULT_PACK_ID]?.preset, undefined, '恢复默认即删键');
});

/* ── 首次启用默认值 ──────────────────────────────────────────── */

test('首次明确启用且无旧配置：custom、rpBoost=use、compactTools=true、migrate=false、customPrompt 空', async (t) => {
  assert.deepEqual(panelSettingsOf(undefined), PANEL_SETTINGS_DEFAULTS);
  assert.deepEqual(PANEL_SETTINGS_DEFAULTS, {
    preset: 'custom',
    rpBoost: 'use',
    customPrompt: '',
    migrateLegacyData: false,
    compactTools: true,
    costPreview: true,
  });

  // fields.yaml 的 default 与壳的默认是同一份口径。
  const defaults = panelDefaults(
    new Map([['panel/fields.yaml', readFileSync(join(DEFAULT_PACK_DIR, 'panel', 'fields.yaml'), 'utf8')]]),
    'panel/fields.yaml',
  );
  assert.equal(defaults.get('preset'), 'custom');
  assert.equal(defaults.get('rpBoost'), 'use');
  assert.equal(defaults.get('customPrompt'), '');
  assert.equal(defaults.get('migrateLegacyData'), false);
  assert.equal(defaults.get('compactTools'), true);
  assert.equal(defaults.get('costPreview'), true);
  for (const moduleId of MODULE_IDS) {
    assert.equal(
      defaults.get(`${moduleId}.enabled`),
      CUSTOM_INITIAL_MODULES.includes(moduleId),
      `${moduleId}.enabled 的默认值`,
    );
  }
  // 零工具提示模块不在 MODULE_IDS 的类型表里，但同样有独立开关且默认开。
  assert.equal(defaults.get('group.enabled'), true, '群聊提示默认开');
  // #117 并入的五个模块：memory/social/emotion 默认开，corpus/humanizer 默认关。
  for (const id of ['memory', 'social', 'emotion'] as const) {
    assert.equal(defaults.get(`${id}.enabled`), true, `${id}.enabled 默认开`);
  }
  for (const id of ['corpus', 'humanizer'] as const) {
    assert.equal(defaults.get(`${id}.enabled`), false, `${id}.enabled 默认关`);
  }

  // 空设置文件：面板读到同一份默认，有效选择是 custom 五项 + 零工具提示 + 默认开的 memory/social/emotion。
  const h = await harness(t);
  const panelValues = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(panelValues.preset, 'custom');
  assert.deepEqual(panelValues.settings, PANEL_SETTINGS_DEFAULTS);
  const defaultOnFamily = ['memory', 'social', 'emotion'];
  assert.deepEqual(
    [...panelValues.effective].sort(),
    [...CUSTOM_INITIAL_MODULES, 'group', ...defaultOnFamily].sort(),
  );
  assert.equal(panelValues.cost.moduleCount, CUSTOM_INITIAL_MODULES.length + 1 + defaultOnFamily.length);
  assert.ok(panelValues.cost.totalTokens > 0);
  assert.equal(panelValues.cost.estimate, true);
});

/* ── 预览与撤销 ──────────────────────────────────────────────── */

test('面板把豁免模块单列：daily 下 group 仍给开关，矩阵外的 voice 标「预设未选」', async (t) => {
  const h = await harness(t, { packPanel: { preset: 'daily' } });
  const values = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.ok(values.exempt.includes('group'), '豁免模块单列');
  assert.ok(!values.matrix.includes('group'), '豁免模块不在矩阵里');
  const byKey = new Map<string, any>(values.modules.map((item: any) => [item.key, item]));
  assert.equal(byKey.get('group.enabled').enabled, true, 'daily 下 group 仍按独立开关（默认开）');
  assert.equal(byKey.get('group.enabled').cappedByPreset, false, 'UI 必须给豁免模块渲染开关');
  assert.equal(byKey.get('voice.enabled').cappedByPreset, true, '矩阵外的普通模块不能被加回');
  assert.equal(byKey.get('life.enabled').cappedByPreset, false, '矩阵内的模块可重新启用');

  // custom 没有矩阵：所有模块都不标 capped。
  await invokePanel(h, 'resetPanelValue', ['preset']);
  const custom = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(custom.exempt.includes('group'), true);
  assert.equal(custom.modules.every((item: any) => item.cappedByPreset === false), true);

  // 浏览器端只渲染壳的判定：不再自己拿 matrix 比对（否则豁免模块又会被藏掉）。
  const client = readFileSync(join(PACKAGE_DIR, 'webui', 'client.js'), 'utf8');
  assert.match(client, /item\.cappedByPreset === true/);
  assert.doesNotMatch(client, /panelState\.matrix\.includes/);

  // roleplay 明确关闭群聊提示：没有豁免，group 按矩阵外处理（UI 显示「预设未选」）。
  const roleplay = await harness(t, { packPanel: { preset: 'roleplay' } });
  const rpPanel = (await invokePanel(roleplay, 'panel')) as Record<string, any>;
  assert.deepEqual(rpPanel.exempt, []);
  assert.equal(
    rpPanel.modules.find((item: any) => item.key === 'group.enabled').cappedByPreset,
    true,
  );
});

const readPresetChange = (h: DefaultHarness, to: PresetName) =>
  invokePanel(h, 'previewPreset', [to]) as Promise<PresetPreview & { token: string }>;

test('同一策略下切换也列出联网导入工具，粘贴、本地导入和显式关闭的模块不算', async (t) => {
  const h = await harness(t, { packPanel: { preset: 'companion' }, modules: { 'corpus.enabled': true } });
  const on = await readPresetChange(h, 'custom');
  assert.match(on.network.join(''), /新增.*不会联网.*授权/);
  await invokePanel(h, 'applyPreset', ['custom', on.token]);
  const off = await readPresetChange(h, 'companion');
  assert.match(off.network.join(''), /移除/);
  for (const id of ['corpus_import_url', 'corpus_import_ffa']) {
    assert.ok(on.toolsAdded.includes(id));
    assert.ok(off.toolsRemoved.includes(id));
  }
  for (const preview of [on, off]) {
    assert.deepEqual(preview.network.join('').match(/corpus_\w+/g), ['corpus_import_ffa', 'corpus_import_url']);
  }
  await invokePanel(h, 'undoPreset');
  await invokePanel(h, 'setModule', [{ key: 'corpus.enabled', enabled: false }]);
  assert.deepEqual((await readPresetChange(h, 'custom')).network, []);
});

test('联网查词随实际工具增减只提示一次，策略变更也不误报关闭的工具', async (t) => {
  const h = await harness(t, { packPanel: { preset: 'companion' } });
  const group = await readPresetChange(h, 'group');
  assert.match(group.network.join(''), /learn_query/);
  await invokePanel(h, 'applyPreset', ['group', group.token]);
  const daily = await readPresetChange(h, 'daily');
  assert.deepEqual(daily.network.join('').match(/learn_query/g), ['learn_query']);
  assert.doesNotMatch(daily.network.join(''), /real_env|real_desk|corpus/);
  assert.doesNotMatch(daily.background.join(''), /voice_collect|口风校准/);
  await invokePanel(h, 'setModule', [{ key: 'learn.enabled', enabled: false }]);
  assert.deepEqual((await readPresetChange(h, 'daily')).network, []);
});

test('口风校准没有工具也会后台统计，预览与暂停、恢复和显式关闭后的档案一致', async (t) => {
  const h = await humanizerHarness(t, {
    clock: new ManualClock(),
    panel: { preset: 'roleplay' },
    modules: { 'humanizer.enabled': true },
  });
  const on = await readPresetChange(h, 'light_chat');
  assert.ok(on.enabled.includes('humanizer'));
  assert.match(on.background.join(''), /口风校准.*自己的发言.*不保存原文/);
  assert.equal(readHumanizerState(h), undefined, '预览不建档');
  await invokePanel(h, 'applyPreset', ['light_chat', on.token]);
  h.world.refresh();
  await pushOwnOutputA(h, '今天下雨了');
  h.world.refresh();
  const samples = () => {
    const data = JSON.parse(readHumanizerState(h) ?? '{}') as HumanizerData;
    return Object.values(data.profiles).map((profile) => profile.samples);
  };
  const before = readHumanizerState(h);
  assert.ok(before);
  assert.deepEqual(samples(), [1]);
  assert.doesNotMatch(before, /今天下雨了/);

  const off = await readPresetChange(h, 'roleplay');
  assert.ok(off.disabled.includes('humanizer'));
  assert.match(off.background.join(''), /口风校准.*暂停.*补计/);
  await invokePanel(h, 'applyPreset', ['roleplay', off.token]);
  await pushOwnOutputA(h, '雨停了');
  h.world.refresh();
  assert.equal(readHumanizerState(h), before);
  await invokePanel(h, 'undoPreset');
  h.world.refresh();
  assert.deepEqual(samples(), [2], '恢复后会补计暂停期间的发言');
  await invokePanel(h, 'setModule', [{ key: 'humanizer.enabled', enabled: false }]);
  assert.doesNotMatch((await readPresetChange(h, 'roleplay')).background.join(''), /口风校准/);
});

test('切换前预览工具、留存、网络与后台行为；确认后保存；可撤销', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS });
  const before = readFileSync(h.settingsPath, 'utf8');

  const preview = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  assert.equal(preview.from, 'custom');
  assert.equal(preview.to, 'daily');
  assert.ok(preview.enabled.includes('feeling'), 'daily 新挂 feeling');
  assert.ok(preview.disabled.includes('mind'), 'daily 不再挂 mind');
  assert.ok(preview.toolsAdded.includes('feeling_now'));
  assert.ok(preview.toolsRemoved.includes('mind_list'));
  assert.ok(preview.retention.join('').includes('不删除任何档案'));
  assert.ok(preview.background.join('').includes('主动联系'), 'custom → daily 收掉主动联系');
  assert.ok(typeof preview.token === 'string' && preview.token.length > 0);

  // 预览只读：设置文件逐字节不变。
  assert.equal(readFileSync(h.settingsPath, 'utf8'), before, '预览不写设置');

  // 没预览令牌 / 令牌不对都不保存。
  await assert.rejects(() => invokePanel(h, 'applyPreset', ['daily']), /一次性令牌/);
  await assert.rejects(() => invokePanel(h, 'applyPreset', ['daily', 'wrong']), /令牌不匹配/);
  await assert.rejects(() => invokePanel(h, 'setPanelValue', [{ key: 'preset', value: 'daily' }]), /预览/);

  const applied = (await invokePanel(h, 'applyPreset', ['daily', preview.token])) as Record<string, any>;
  assert.equal(applied.preset, 'daily');
  assert.equal(applied.undoAvailable, true);
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, 'daily');
  // 独立开关一个都没改。
  assert.equal(settingsJson(h).modules, undefined);

  const undone = (await invokePanel(h, 'undoPreset')) as Record<string, any>;
  assert.equal(undone.preset, 'custom');
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, 'custom');
  await assert.rejects(() => invokePanel(h, 'undoPreset'), /没有可撤销/);
});

/** 旧档导入：唯一一条「改预设但不登记撤销快照」的写入路径。 */
async function importLegacyPreset(h: DefaultHarness, preset: PresetName): Promise<void> {
  writeFileSync(
    join(h.botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: false, preset } } }),
  );
  mkdirSync(join(h.dataDir, 'humanlike'), { recursive: true });
  writeFileSync(join(h.dataDir, 'humanlike', 'affinity.json'), JSON.stringify({ people: { u1: {} } }));
  const preview = (await invokePanel(h, 'previewLegacyImport')) as Record<string, any>;
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const imported = (await invokePanel(h, 'importLegacy', [preview.token])) as Record<string, any>;
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, preset);
}

test('预设差异依赖模块开关，预览后关闭目标模块会拒绝旧确认，重读后可保存和撤销', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS });
  const read = () => invokePanel(h, 'previewPreset', ['daily']) as Promise<{
    enabled: string[]; toolsAdded: string[]; token: string;
  }>;
  const shown = await read();
  assert.ok(shown.enabled.includes('feeling'));
  assert.ok(shown.toolsAdded.includes('feeling_now'));
  await invokePanel(h, 'setModule', [{ key: 'feeling.enabled', enabled: false }]);
  const before = readFileSync(h.settingsPath, 'utf8');
  const stale = () => invokePanel(h, 'applyPreset', ['daily', shown.token]);
  await assert.rejects(stale, /重新预览/);
  assert.equal(readFileSync(h.settingsPath, 'utf8'), before);
  await invokePanel(h, 'setModule', [{ key: 'feeling.enabled', enabled: true }]);
  await assert.rejects(stale, /令牌不匹配/);
  await invokePanel(h, 'setModule', [{ key: 'feeling.enabled', enabled: false }]);
  const current = await read();
  assert.ok(!current.enabled.includes('feeling'));
  assert.ok(!current.toolsAdded.includes('feeling_now'));
  await invokePanel(h, 'applyPreset', ['daily', current.token]);
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, 'daily');
  await invokePanel(h, 'undoPreset');
  const modules = await invokePanel(h, 'modules') as Array<{ key: string; enabled: boolean }>;
  assert.equal(modules.find((m) => m.key === 'feeling.enabled')?.enabled, false);
});

test('预设预览的语感说明变化要重读，不影响预览的成本开关无需重读', async (t) => {
  const h = await harness(t);
  const read = () => invokePanel(h, 'previewPreset', ['daily']) as Promise<{ token: string }>;
  const old = await read();
  await invokePanel(h, 'setPanelValue', [{ key: 'rpBoost', value: 'append' }]);
  await assert.rejects(() => invokePanel(h, 'applyPreset', ['daily', old.token]), /重新预览/);
  const next = await read();
  await invokePanel(h, 'setPanelValue', [{ key: 'customPrompt', value: '说一句就好' }]);
  await assert.rejects(() => invokePanel(h, 'applyPreset', ['daily', next.token]), /重新预览/);
  const same = await read();
  await invokePanel(h, 'setPanelValue', [{ key: 'costPreview', value: false }]);
  await invokePanel(h, 'applyPreset', ['daily', same.token]);
  const saved = settingsJson(h).panel[DEFAULT_PACK_ID];
  assert.equal(saved.preset, 'daily');
  assert.equal(saved.costPreview, false);
  assert.equal(saved.customPrompt, '说一句就好');
});

test('预设预览恰好满五分钟时不能再保存', async (t) => {
  const clock = new ManualClock();
  const h = await harness(t, { clock });
  const { token } = await invokePanel(h, 'previewPreset', ['daily']) as { token: string };
  clock.advance(5 * 60_000);
  await assert.rejects(() => invokePanel(h, 'applyPreset', ['daily', token]), /已过期/);
});

test('预览之后预设被别的操作改过：旧令牌算不出这次的差异，必须重新预览', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS });
  const daily = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  await invokePanel(h, 'applyPreset', ['daily', daily.token]);

  const preview = (await invokePanel(h, 'previewPreset', ['companion'])) as Record<string, any>;
  assert.equal(preview.from, 'daily');
  await importLegacyPreset(h, 'roleplay');

  await assert.rejects(
    () => invokePanel(h, 'applyPreset', ['companion', preview.token]),
    /预设或包内容已经变了/,
  );
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, 'roleplay', '被拒的确认不许写盘');
});

test('撤销之前预设被别的操作改过：撤销已不是回到上一步，直接失效', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS });
  const daily = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  await invokePanel(h, 'applyPreset', ['daily', daily.token]);
  await importLegacyPreset(h, 'companion');

  await assert.rejects(() => invokePanel(h, 'undoPreset'), /被别的操作改过/);
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, 'companion', '失效的撤销不许写盘');
  // 快照同时清掉：再点一次只说「没有可撤销」，不会把 companion 顶回 daily。
  await assert.rejects(() => invokePanel(h, 'undoPreset'), /没有可撤销/);
  assert.equal(settingsJson(h).panel[DEFAULT_PACK_ID].preset, 'companion');
});

/* ── rpBoost ────────────────────────────────────────────────── */

test('rpBoost 四档与 strong_model：只决定内置语感与自定义提示词怎么合', async (t) => {
  const style = '基础语感正文';
  assert.equal(renderRpBoost('use', 'custom', style, '自定义'), style);
  assert.match(renderRpBoost('append', 'custom', style, '自定义'), /基础语感正文[\s\S]*自定义/);
  const replaced = renderRpBoost('replace', 'custom', style, '自定义');
  assert.ok(!replaced.includes(style), '替代时不带内置语感正文');
  assert.match(replaced, /自定义/);
  assert.equal(renderRpBoost('off', 'custom', style, '自定义'), '## 自定义提示词（内置语感已关闭）\n\n自定义');
  assert.equal(renderRpBoost('use', 'strong_model', style, ''), '', 'strong_model 关闭内置语感');

  const h = await harness(t, { packPanel: { rpBoost: 'replace', customPrompt: '我的语感' } });
  let vars = h.world.envPromptVars();
  assert.ok(vars !== null);
  assert.match(vars['humanlike_static_prefix'] ?? '', /我的语感/);
  assert.doesNotMatch(vars['humanlike_static_prefix'] ?? '', /先看是谁在对谁说话/);
  let panelValues = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(panelValues.rpBoostEffect.usesCustomPrompt, true, 'replace + 有自定义：会用');

  await invokePanel(h, 'setPanelValue', [{ key: 'rpBoost', value: 'use' }]);
  vars = h.world.envPromptVars();
  assert.match(vars?.['humanlike_static_prefix'] ?? '', /先看是谁在对谁说话/);
  assert.doesNotMatch(vars?.['humanlike_static_prefix'] ?? '', /我的语感/);
  // 面板明示：use 不会再使用已保存的自定义提示词。
  panelValues = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(panelValues.rpBoostEffect.usesCustomPrompt, false);
  assert.match(panelValues.rpBoostEffect.text, /不会使用/);
});

/* ── 预设策略：联网、本机、采集、主动联系 ──────────────────── */

test('策略表：四个新预设不联网/不看本机/不采集；其中三个不主动联系', () => {
  for (const preset of ['light_chat', 'roleplay', 'daily', 'autonomous'] as const) {
    const policy = presetPolicy(preset);
    assert.equal(policy.web, false, preset);
    assert.equal(policy.local, false, preset);
    assert.equal(policy.collect, false, preset);
    assert.match(
      toolBlockedByPreset(preset, { id: 'learn_query', permissions: ['network.search'] }) ?? '',
      /不联网/,
    );
    assert.match(
      toolBlockedByPreset(preset, { id: 'real_env', permissions: ['local.env'] }) ?? '',
      /不观察本机/,
    );
    assert.match(
      toolBlockedByPreset(preset, { id: 'voice_collect', permissions: ['state.write.voice'] }) ?? '',
      /不自动采集口风/,
    );
  }
  for (const preset of ['light_chat', 'roleplay', 'daily'] as const) {
    assert.equal(presetPolicy(preset).proactive, false, preset);
    assert.match(
      toolBlockedByPreset(preset, { id: 'life_contact', permissions: ['proactive.contact'] }) ?? '',
      /不主动联系/,
    );
  }
  assert.equal(presetPolicy('autonomous').proactive, true);
  assert.equal(presetPolicy('custom').proactive, true);
  assert.equal(presetPolicy('group').web, true, '旧预设不额外收紧');
});

test('新预设下真正调工具：不联网、不采集、不看本机、不主动联系、不闲置唤醒', async (t) => {
  const h = await harness(t, {
    readTools: ALL_READ_TOOLS,
    packPanel: { preset: 'roleplay' },
  });
  await askPrivate(h, '在吗');

  // roleplay 选中 voice，但采集被预设拦下：不登记、不落盘。
  const collect = await exec(h, 'voice', 'voice_collect', { text: '这句不该被收' }, { operationId: 'op-preset-collect' });
  assert.equal(isFailed(collect), true);
  assert.match(textOf(collect), /不自动采集口风/);
  assert.doesNotMatch(textOf(collect), /未授权/);

  // roleplay 选中 feeling，但闲置唤醒被预设拦下。
  const wake = await exec(
    h,
    'feeling',
    'feeling_wake',
    { content: '想起你了', reason: '闲了一会儿' },
    { operationId: 'op-preset-wake' },
  );
  assert.equal(isFailed(wake), true);
  assert.match(textOf(wake), /不主动联系/);

  const pending = (await invokePanel(h, 'pending')) as Array<{ tool: { toolId: string } }>;
  assert.deepEqual(
    pending.filter((item) => ['voice_collect', 'feeling_wake'].includes(item.tool.toolId)),
    [],
    '被预设拦下不登记待确认',
  );

  // 工具面也不列被拦下的工具；只读的口风摘要仍在。
  const tools = (await invokePanel(h, 'tools')) as Array<{ toolId: string }>;
  const ids = tools.map((item) => item.toolId);
  assert.ok(ids.includes('voice_summary'));
  assert.ok(!ids.includes('voice_collect'));
  assert.ok(!ids.includes('feeling_wake'));
});

test('daily 预设：life 与 feeling 选中，但主动联系与闲置唤醒工具不可用', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS, packPanel: { preset: 'daily' } });
  await askPrivate(h, '在吗');

  for (const [module, tool, args] of [
    ['life', 'life_contact', { content: '在吗', reason: '想你了' }],
    ['feeling', 'feeling_wake', { content: '在吗', reason: '闲了' }],
  ] as const) {
    const outcome = await exec(h, module, tool, args, { operationId: `op-${tool}` });
    assert.equal(isFailed(outcome), true, tool);
    assert.match(textOf(outcome), /不主动联系/, tool);
  }
  const pending = (await invokePanel(h, 'pending')) as Array<{ tool: { toolId: string } }>;
  assert.equal(pending.some((item) => ['life_contact', 'feeling_wake'].includes(item.tool.toolId)), false);
});

test('light_chat 预设：一个子模块都不挂，工具面为空', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS, packPanel: { preset: 'light_chat' } });
  const note = await askPrivate(h, '在吗');
  for (const moduleId of MODULE_IDS) assertNotInjected(note, moduleId);
  const tools = (await invokePanel(h, 'tools')) as Array<{ toolId: string }>;
  assert.deepEqual(tools, []);
});

test('预设按包分层：别的包不套用默认包的矩阵', async (t) => {
  // idiom-session 是另一个包；即使设置里给默认包写了 light_chat，它也不受影响。
  const h = await harness(t, {
    activePack: 'idiom-session',
    packPanel: { preset: 'light_chat' },
  });
  const panelValues = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(panelValues.preset, 'custom', '非默认包一律按 custom');
  assert.equal(panelValues.pack.id, 'idiom-session');
});


/* ── P0 复审补测：策略表、rpBoost 旧值、非默认包、fail-closed 与复位 ── */

test('策略表对 PRESET_NAMES 全覆盖：显式 Record，不靠集合成员关系', () => {
  assert.deepEqual(Object.keys(PRESET_POLICIES).sort(), [...PRESET_NAMES].sort());
  for (const preset of PRESET_NAMES) {
    assert.ok(Object.hasOwn(PRESET_POLICIES, preset), `${preset} 有显式策略`);
    assert.deepEqual(presetPolicy(preset), PRESET_POLICIES[preset], preset);
  }
});

test('rpBoost 旧布尔映射：true 有自定义提示词时映射成 append，不静默丢弃；未知值 fail-closed', () => {
  assert.equal(normalizeRpBoost(true, ''), 'use', '没有自定义提示词：true 就是 use');
  assert.equal(normalizeRpBoost(true, '自定义'), 'append', '有自定义提示词：true 不能再吞掉它');
  assert.equal(normalizeRpBoost(false, '自定义'), 'off');
  assert.equal(normalizeRpBoost('append'), 'append');
  assert.equal(normalizeRpBoost(undefined), 'use', '缺省是默认值，不是未知值');
  assert.equal(normalizeRpBoost('no_such_mode'), 'off', '未知值 fail-closed');
  assert.equal(normalizeRpBoost(42), 'off');
  assert.equal(normalizeRpBoost(null), 'off');
  assert.equal(panelSettingsOf({ rpBoost: true, customPrompt: '自定义' }).rpBoost, 'append');

  // 面板与预览要明示当前模式会不会用自定义提示词。
  assert.equal(rpBoostUsesCustomPrompt('use', '自定义'), false);
  assert.equal(rpBoostEffect('use', 'custom', '自定义').usesCustomPrompt, false);
  assert.match(rpBoostEffect('use', 'custom', '自定义').text, /不会使用/);
  assert.equal(rpBoostUsesCustomPrompt('append', '自定义'), true);
  assert.equal(rpBoostUsesCustomPrompt('replace', ''), false);
  assert.equal(rpBoostUsesCustomPrompt('off', '自定义'), true);
});

test('roleplay 最终验收：只挂 voice 与 feeling，life 等其余模块不挂载', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS, packPanel: { preset: 'roleplay' } });
  const note = await askPrivate(h, '在吗');
  assertInjected(note, 'voice');
  assertInjected(note, 'feeling');
  for (const moduleId of ['affinity', 'life', 'together', 'mind', 'pulse', 'clock', 'learn', 'real'] as const) {
    assertNotInjected(note, moduleId);
  }
  const tools = (await invokePanel(h, 'tools')) as Array<{ toolId: string }>;
  const ids = tools.map((item) => item.toolId);
  assert.ok(ids.includes('voice_summary'));
  assert.ok(ids.includes('feeling_now'));
  assert.ok(!ids.includes('life_now'), 'life 不挂载，工具面也没有它');
  assert.ok(!ids.includes('mind_list'));
});

test('面板每项都能恢复默认：resetPanelValue 逐项删键；预设恢复后可撤销', async (t) => {
  const h = await harness(t);

  // 没有显式值时：removed=false，且不登记「可撤销」。
  const missing = (await invokePanel(h, 'resetPanelValue', ['preset'])) as Record<string, any>;
  assert.equal(missing.removed, false);
  assert.equal(((await invokePanel(h, 'panel')) as Record<string, any>).undoAvailable, false);

  const values: Record<string, unknown> = {
    rpBoost: 'replace',
    customPrompt: '我的语感',
    migrateLegacyData: true,
    compactTools: false,
    costPreview: false,
  };
  for (const [key, value] of Object.entries(values)) {
    await invokePanel(h, 'setPanelValue', [{ key, value }]);
    assert.deepEqual(settingsJson(h).panel[DEFAULT_PACK_ID][key], value, `${key} 已写入`);
    const reset = (await invokePanel(h, 'resetPanelValue', [key])) as Record<string, any>;
    assert.equal(reset.removed, true, key);
    assert.equal(settingsJson(h).panel?.[DEFAULT_PACK_ID]?.[key], undefined, `${key} 已删除`);
  }

  // 预设：预览确认后保存，再恢复默认；撤销快照只在真的删掉后登记。
  const preview = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  await invokePanel(h, 'applyPreset', ['daily', preview.token]);
  const resetPreset = (await invokePanel(h, 'resetPanelValue', ['preset'])) as Record<string, any>;
  assert.equal(resetPreset.removed, true);
  const afterReset = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(afterReset.preset, 'custom');
  assert.equal(afterReset.undoAvailable, true, '恢复预设后可撤销回 daily');
  await invokePanel(h, 'undoPreset');
  assert.equal(((await invokePanel(h, 'panel')) as Record<string, any>).preset, 'daily');
});

test('恢复面板默认不动模块开关：显式关闭保留，重新启用即挂载', async (t) => {
  const h = await harness(t, { readTools: ALL_READ_TOOLS, packPanel: { preset: 'daily' } });
  await invokePanel(h, 'setModule', [{ key: 'mind.enabled', enabled: false }]);
  await invokePanel(h, 'resetPanelValue', ['preset']);

  const modules = (await invokePanel(h, 'modules')) as Array<{ key: string; enabled: boolean }>;
  assert.equal(modules.find((item) => item.key === 'mind.enabled')?.enabled, false, '显式关闭还在');
  assert.equal(modules.find((item) => item.key === 'voice.enabled')?.enabled, false, 'voice 回到默认关');

  await invokePanel(h, 'setModule', [{ key: 'voice.enabled', enabled: true }]);
  const note = await askPrivate(h, '在吗');
  assertNotInjected(note, 'mind');
  assertInjected(note, 'voice');
});

test('切到安静预设后：已登记的主动联系意图被丢弃，不再发送', async (t) => {
  const clock = new ManualClock(new Date('2026-12-18T12:00:00Z'));
  const h = await harness(t, { clock });
  await askPrivate(h, '在吗');
  await authorizeAndExec(h, 'life', 'life_contact', {
    eventKey: 'ev-quiet',
    content: '想起你上次说的面试',
    reason: '她说今天出结果',
  });
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const before = (await invoke('proactive', 'state', [])) as Record<string, any>;
  assert.equal(before.pending.length, 1, '意图已登记');

  const preview = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  await invokePanel(h, 'applyPreset', ['daily', preview.token]);
  // apply 的 refresh 会顺手 pump 一次；再 await 一次确保它跑完（在跑时复用同一个）。
  await h.world.pumpProactive();

  const after = (await invoke('proactive', 'state', [])) as Record<string, any>;
  assert.equal(after.pending.length, 0, '安静预设下不再留着待发意图');
  assert.ok(
    after.history.some(
      (record: any) =>
        record.outcome === 'dropped' && /不主动联系/.test(record.note ?? record.reason ?? ''),
    ),
    JSON.stringify(after.history),
  );
  assert.equal(h.host.pushed.length, 1, '只有来信本身落库，没有主动联系推送');
});

test('非默认包面板：模块与成本按它自己的模块表算；预设 UI 与 RPC 一致拒绝', async (t) => {
  const h = await harness(t, { activePack: 'idiom-session' });
  // idiom 包自己的面板偏好（不是默认包的）：经面板写入，不手改设置文件。
  await invokePanel(h, 'setPanelValue', [{ key: 'rpBoost', value: 'replace' }]);
  await invokePanel(h, 'setPanelValue', [{ key: 'customPrompt', value: '我的语感' }]);
  h.world.refresh();

  const panelValues = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(panelValues.pack.id, 'idiom-session');
  assert.equal(panelValues.presetEditable, false, '非默认包隐藏预设 UI');
  assert.equal(panelValues.settings.rpBoost, 'replace', '非默认包的 rpBoost 也读');
  assert.equal(panelValues.settings.customPrompt, '我的语感');
  assert.deepEqual(panelValues.modules.map((item: any) => item.key), ['lookup.enabled']);
  assert.deepEqual(panelValues.effective, ['lookup'], '有效模块来自 idiom 自己的模块表');
  assert.equal(panelValues.modules[0].moduleId, 'lookup');
  // 工具面也来自 idiom 自己的模块表。
  const tools = (await invokePanel(h, 'tools')) as Array<{ moduleId: string; toolId: string }>;
  assert.deepEqual(
    tools.map((item) => [item.moduleId, item.toolId]),
    [['lookup', 'lookup_local']],
  );

  // 成本按 lookup 的通道：当轮附注 + 按需回执，没有 static_prefix 模块。
  const cost = panelValues.cost;
  assert.deepEqual(cost.modules.map((row: any) => row.module), ['lookup']);
  assert.equal(cost.channels.staticPrefix.moduleTokens, 0);
  assert.ok(cost.channels.turnEvent.moduleTokens > 0);
  assert.ok(cost.channels.toolReceipt.moduleTokens > 0);

  // rpBoost 对非默认包确实生效：自定义语感进前缀。
  const vars = h.world.envPromptVars();
  assert.match(vars?.['humanlike_static_prefix'] ?? '', /我的语感/);

  // 预设 RPC 与 UI 规则一致：隐藏 + 拒绝。
  await assert.rejects(() => invokePanel(h, 'previewPreset', ['daily']), /只属于默认包/);
  await assert.rejects(() => invokePanel(h, 'resetPanelValue', ['preset']), /只属于默认包/);
  // 通用偏好仍可写。
  await invokePanel(h, 'setPanelValue', [{ key: 'customPrompt', value: '改过的语感' }]);
});

test('设置文件读不了：panel 报错，运行期按最严策略（不挂模块、不用语感）', async (t) => {
  const h = await harness(t);
  writeFileSync(h.settingsPath, '{ 坏掉的 json');
  h.world.refresh();

  await assert.rejects(() => invokePanel(h, 'panel'), /授权台账不可读/);
  const note = await askPrivate(h, '在吗');
  for (const moduleId of MODULE_IDS) assertNotInjected(note, moduleId);
  const prefix = h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';
  assert.doesNotMatch(prefix, /先看是谁在对谁说话/, '不注入语感');
  assert.match(prefix, /常驻导航与硬规则/, 'always 与台账无关，仍保留');
});

test('没有挂载包：panel 返回默认值的副本，改它不污染下一次', async (t) => {
  const root = tempDir('humanlike-empty-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = await harness(t, { packageDir: emptyPackageDir(root) });
  const first = (await invokePanel(h, 'panel')) as Record<string, any>;
  first.settings.preset = 'light_chat';
  first.settings.customPrompt = '改过';
  first.panelDefaults.rpBoost = 'off';
  const second = (await invokePanel(h, 'panel')) as Record<string, any>;
  assert.equal(second.settings.preset, 'custom');
  assert.equal(second.settings.customPrompt, '');
  assert.equal(second.panelDefaults.rpBoost, 'use');
  assert.equal(PANEL_SETTINGS_DEFAULTS.preset, 'custom');
});

test('预览令牌绑定包版本：预览后包升级，旧令牌不能确认', async (t) => {
  const root = tempDir('humanlike-upgrade-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = await harness(t, { packageDir: emptyPackageDir(root) });
  // 把默认包复制进数据目录（模拟用户包），让版本可以被改。
  const packTarget = join(h.dataDir, 'humanlike-remake', 'packs', DEFAULT_PACK_ID);
  cpSync(DEFAULT_PACK_DIR, packTarget, { recursive: true });
  h.world.refresh();

  const preview = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  const rootYaml = join(packTarget, 'playbook.yaml');
  writeFileSync(rootYaml, readFileSync(rootYaml, 'utf8').replace("version: '0.1.0'", "version: '0.1.1'"));
  h.world.refresh();

  await assert.rejects(
    () => invokePanel(h, 'applyPreset', ['daily', preview.token]),
    /包已升级|令牌不匹配/,
  );
  // 重新预览新版本后可以确认。
  const again = (await invokePanel(h, 'previewPreset', ['daily'])) as Record<string, any>;
  const applied = (await invokePanel(h, 'applyPreset', ['daily', again.token])) as Record<string, any>;
  assert.equal(applied.preset, 'daily');
});
