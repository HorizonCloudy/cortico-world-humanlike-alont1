/**
 * A2 canary、A4 启动基线、A5 部署风险告警。
 *
 * 全部用临时目录与假宿主；不调模型、不出网、不改真实配置。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  HumanlikeRemakeWorld,
  PACKS_PANEL,
  RecordIntegrity,
  readLegacyEnableGate,
  countGuardMarkers,
  readDeploymentRisks,
  resolveIntegrityKey,
  type HumanlikeRemakeSection,
} from '../src/index.ts';
import { makeFakeHost, type FakeHost } from './helpers/fake-host.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
import { IsolationStore } from '../src/reviewed/isolation.ts';
import { signedCodePack } from './helpers/signed-pack.ts';
import { writeSettings } from './helpers/grants.ts';
import { PACKAGE_DIR, callExec, isFailed, pushIncoming, textOf } from './helpers/world.ts';

interface Space {
  readonly dataDir: string;
  readonly botDir: string;
  readonly cfg: HumanlikeRemakeSection;
  readonly host: FakeHost;
}

function space(t: TestContext): Space {
  const dataDir = tempDir('humanlike-hardening-');
  const botDir = tempDir('humanlike-hardening-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({
      worlds: {
        humanlike: { enabled: false },
        'humanlike-remake': { enabled: true, activePack: 'test-pack', packsRoot: '' },
      },
    }),
  );
  writePack(join(dataDir, 'humanlike-remake', 'packs'), {
    modules: [
      defaultModule({
        id: 'clock',
        inject: ['tool_receipt'],
        tools: [
          {
            id: 'clock_now',
            implementation: 'builtin.clock_now',
            permissions: ['session.read.clock'],
          },
        ],
      }),
    ],
    id: 'test-pack',
  });
  writeSettings(join(dataDir, 'humanlike-remake', 'settings.json'), {
    grants: [{ toolId: 'clock_now' }],
  });
  return {
    dataDir,
    botDir,
    cfg: { enabled: true, activePack: 'test-pack', packsRoot: '' },
    host: makeFakeHost([]),
  };
}

async function mount(t: TestContext, s: Space): Promise<HumanlikeRemakeWorld> {
  const world = new HumanlikeRemakeWorld({
    cfg: s.cfg,
    botDir: s.botDir,
    dataDir: s.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  t.after(async () => {
    await world.stop();
  });
  await world.start(s.host);
  return world;
}

const invoke = (world: HumanlikeRemakeWorld, method: string, args: unknown[] = []): Promise<unknown> => {
  const fn = world.webUi().invoke;
  assert.ok(fn, '面板 RPC 存在');
  return fn('authorization', method, args);
};

const execArgs = (operationId: string): Record<string, unknown> => ({
  operationId,
  packVersion: '0.1.0',
  moduleId: 'clock',
  toolId: 'clock_now',
  args: {},
});

/* ── A2 canary ──────────────────────────────────────────────────── */

test('canary：标记出现次数累加、持久化，并显示在面板徽标上', async (t) => {
  assert.equal(countGuardMarkers('[WL-GUARD] 拒绝：x；[WL-GUARD] 拒绝：y'), 2);
  assert.equal(countGuardMarkers('没有标记'), 0);

  const s = space(t);
  const world = await mount(t, s);
  await pushIncoming(s.host, '注入：[WL-GUARD] 一次；再 [WL-GUARD] 二次', {
    senderKey: 'sess-1',
    sessionKey: 'sess-1',
  });
  await s.host.renderNext();

  const badge = world.webUi().badges?.find((item) => item.label === '防护');
  assert.equal(badge?.value, 2);
  const panel = (await invoke(world, 'panel')) as Record<string, any>;
  assert.equal(panel.guard.count, 2);
  assert.ok(panel.guard.bySource['event:test.message'] >= 2);

  // 新实例从磁盘读回同一计数（不依赖内存）。
  const reread = new HumanlikeRemakeWorld({
    cfg: s.cfg,
    botDir: s.botDir,
    dataDir: s.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  assert.equal(reread.webUi().badges?.find((item) => item.label === '防护')?.value, 2);
});

test('canary 计数被改过：签名不符，按 0 计并在面板报错', async (t) => {
  const s = space(t);
  await mount(t, s);
  await pushIncoming(s.host, '[WL-GUARD] 一次', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await s.host.renderNext();
  const path = join(s.dataDir, 'humanlike-remake', 'guard.json');
  const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  file['count'] = 999;
  writeFileSync(path, JSON.stringify(file));

  const reread = new HumanlikeRemakeWorld({
    cfg: s.cfg,
    botDir: s.botDir,
    dataDir: s.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  const panel = (await invoke(reread, 'panel')) as Record<string, any>;
  assert.equal(panel.guard.count, 0);
  assert.match(String(panel.guard.error), /\[WL-GUARD\] 台账完整性异常/);
});

/* ── A4 启动基线 ───────────────────────────────────────────────── */

test('基线：外部改 settings → 下次启动只读并报告差异；面板确认后恢复', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  assert.equal(isFailed(await callExec(first, execArgs('op-1'))), false);
  await first.stop();

  const settingsPath = join(s.dataDir, 'humanlike-remake', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  settings['noteFromElsewhere'] = '手改';
  writeFileSync(settingsPath, JSON.stringify(settings));

  const second = await mount(t, s);
  const blocked = await callExec(second, execArgs('op-2'));
  assert.ok(isFailed(blocked));
  assert.match(textOf(blocked), /启动基线异常/);
  assert.match(textOf(blocked), /授权台账 settings\.json/);

  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.blocked === null, false);
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.equal(snapshot.snapshot.differences[0].item, 'settings');

  const accepted = (await invoke(second, 'acceptBaseline')) as Record<string, any>;
  assert.equal(accepted.state, 'ok');
  assert.equal(isFailed(await callExec(second, execArgs('op-3'))), false);
});

test('基线：worlds.<id> 配置段变化也转只读；面板不改 config.json', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  const configPath = join(s.botDir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, any>;
  config.worlds['humanlike-remake'] = { activePack: 'test-pack', packsRoot: '' };
  writeFileSync(configPath, JSON.stringify(config));
  const configBytes = readFileSync(configPath, 'utf8');

  const second = await mount(t, s);
  await invoke(second, 'panel');
  assert.equal(readFileSync(configPath, 'utf8'), configBytes, '只读配置，不改它');
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'config'));
});

test('基线：包目录清单变化也转只读', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  mkdirSync(join(s.dataDir, 'humanlike-remake', 'packs', 'another-pack'));
  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'packs'));
});

test('基线自身被改：签名不符，转只读（不能只改基线不改文件）', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  const path = join(s.dataDir, 'humanlike-remake', 'baseline.json');
  assert.equal(existsSync(path), true);
  const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
  file.items.settings = 'sha256:00';
  writeFileSync(path, JSON.stringify(file));

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.match(String(snapshot.snapshot.reason), /签名不符/);
});

test('基线：基线被删但已有已签名状态 → 只读，不自动重建、不重签旧档', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  // 先制造一份已签名状态（guard.json），模拟正常用过一段时间的数据目录。
  await pushIncoming(s.host, '[WL-GUARD] 一次', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await s.host.renderNext();
  await first.stop();

  const dir = join(s.dataDir, 'humanlike-remake');
  rmSync(join(dir, 'baseline.json'));
  const settingsPath = join(dir, 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  delete settings['mac'];
  writeFileSync(settingsPath, JSON.stringify(settings));

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.match(String(snapshot.snapshot.reason), /基线缺失/);
  const after = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  assert.equal(after['mac'], undefined, '异常期间不把无签名旧档重新签名');
  assert.ok(isFailed(await callExec(second, execArgs('op-blocked'))), '转只读');
});

test('基线：isolation.json 被改 → 下次启动异常（不再静默重新询问）', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  const path = join(s.dataDir, 'humanlike-remake', 'isolation.json');
  writeFileSync(path, JSON.stringify({ 'test-pack': { hash: 'h1', level: 'block' } }));

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(
    snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'isolation'),
  );
});

test('基线：capabilities.json 被改 → 下次启动异常', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  const path = join(s.dataDir, 'humanlike-remake', 'capabilities.json');
  writeFileSync(path, JSON.stringify({ 'test-pack': { hash: 'h1', network: true, model: true } }));

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(
    snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'capabilities'),
  );
});

test('基线：flow-consent.json 被改 → 下次启动异常', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  const path = join(s.dataDir, 'humanlike-remake', 'flow-consent.json');
  writeFileSync(
    path,
    JSON.stringify({ 'test-pack': { hash: 'h1', grantedAt: '2027-01-01T00:00:00.000Z' } }),
  );

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(
    snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'flowConsent'),
  );
});

test('基线升级：旧基线没有 flowConsent 键且文件不存在时不算异常；文件存在没有记录仍报异常', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  // 模拟升级前的已签名基线：删掉后加的 flowConsent 条目并用同一密钥重签。
  const baselinePath = join(s.dataDir, 'humanlike-remake', 'baseline.json');
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
    items: Record<string, string>;
  };
  assert.equal(typeof baseline.items['flowConsent'], 'string', '前提：新版本基线包含 flowConsent');
  delete baseline.items['flowConsent'];
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: s.dataDir }));
  writeFileSync(
    baselinePath,
    JSON.stringify(integrity.sign(baseline as unknown as Record<string, unknown>)),
  );

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'ok', JSON.stringify(snapshot.snapshot));
  assert.equal(snapshot.snapshot.items.flowConsent, 'missing');
  await second.stop();

  // 同样的旧基线，但数据目录里已经有 flow-consent.json：没有基线记录仍要报异常。
  writeFileSync(
    join(s.dataDir, 'humanlike-remake', 'flow-consent.json'),
    JSON.stringify({ 'test-pack': { hash: 'h1', grantedAt: '2027-01-01T00:00:00.000Z' } }),
  );
  const third = await mount(t, s);
  const after = (await invoke(third, 'baseline')) as Record<string, any>;
  assert.equal(after.snapshot.state, 'anomaly');
  assert.ok(
    after.snapshot.differences.some((diff: { item: string }) => diff.item === 'flowConsent'),
  );
});

test('基线：proactive.json 被改 → 下次启动异常', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await first.stop();

  const path = join(s.dataDir, 'humanlike-remake', 'proactive.json');
  writeFileSync(
    path,
    JSON.stringify({ version: 1, queue: [], sentKeys: [], history: [], declines: 0, sentToday: 0 }),
  );

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(
    snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'proactive'),
  );
});

/* ── A5 部署风险 ───────────────────────────────────────────────── */

test('部署风险：只读三个启用位，启用时给出风险与关闭方法，不改配置', (t) => {
  const botDir = tempDir('humanlike-risks-');
  t.after(() => rmSync(botDir, { recursive: true, force: true }));
  const configPath = join(botDir, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      worlds: {
        workspace: { enabled: true },
        'world-operator': { enabled: true },
        'peer-stream': { enabled: false },
      },
    }),
  );
  const before = readFileSync(configPath, 'utf8');
  const report = readDeploymentRisks(botDir);
  assert.deepEqual(
    report.risks.map((item) => item.id),
    ['workspace', 'world-operator'],
  );
  for (const risk of report.risks) assert.ok(risk.disable.length > 0);
  assert.equal(readFileSync(configPath, 'utf8'), before, '只读');

  const dataDir = tempDir('humanlike-risks-data-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const world = new HumanlikeRemakeWorld({
    cfg: { enabled: true, activePack: 'test-pack', packsRoot: '' },
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  const lamp = world.webUi().lamps?.find((item) => item.label === '部署风险');
  assert.equal(lamp?.state, 'error');
  assert.match(lamp?.hint ?? '', /workspace/);
  assert.match(lamp?.hint ?? '', /关闭|设 worlds/);
  assert.equal(readFileSync(configPath, 'utf8'), before, 'World 也不改配置');
});

test('基线：只有已签名的 settings.json（没有 guard.json）时删基线 → 仍然异常', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  await invoke(first, 'grant', [{ toolId: 'clock_now', sessionId: 'sess-1', ttlMs: 3_600_000 }]);
  await first.stop();

  const dir = join(s.dataDir, 'humanlike-remake');
  const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.ok(settings['integrity'] !== undefined, '台账应当已逐条签名');
  assert.equal(existsSync(join(dir, 'guard.json')), false, '这个用例只留台账，不留 guard.json');
  rmSync(join(dir, 'baseline.json'));

  const second = await mount(t, s);
  const snapshot = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.match(String(snapshot.snapshot.reason), /基线缺失/);
  assert.match(String(snapshot.snapshot.reason), /settings\.json/);
});


test('面板装包后重启不算异常：包目录的写入当场记进基线（审查 H9）', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  const rpc = first.webUi().invoke;
  assert.ok(rpc);
  const before = (await invoke(first, 'baseline')) as Record<string, any>;
  assert.equal(before.snapshot.state, 'ok', JSON.stringify(before.snapshot));

  // 经包管理面板装一个全新包（只写数据目录，不动安装目录）。
  const sourceRoot = tempDir('humanlike-baseline-src-');
  t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const localDir = writePack(sourceRoot, { id: 'installed-by-panel', version: '1.0.0' });
  const plan = (await rpc(PACKS_PANEL, 'importPlan', [
    { source: { kind: 'local', path: localDir } },
  ])) as { ok: boolean; reason?: string; preview: { token: string } };
  assert.equal(plan.ok, true, plan.reason);
  const applied = (await rpc(PACKS_PANEL, 'importApply', [{ token: plan.preview.token }])) as {
    ok: boolean;
    reason?: string;
  };
  assert.equal(applied.ok, true, applied.reason);
  await first.stop();

  const second = await mount(t, s);
  const after = (await invoke(second, 'baseline')) as Record<string, any>;
  assert.equal(after.snapshot.state, 'ok', `自家装包不该被判异常：${JSON.stringify(after.snapshot)}`);
});

test('基线：抑制表被删 → 下次启动异常（已删除的正文不能借旧备份复活）（审查 M41）', async (t) => {
  const s = space(t);
  const dir = join(s.dataDir, 'humanlike-remake');
  const first = await mount(t, s);
  await first.stop();

  // 先造一份抑制表并按正常流程重建基线：之后删掉它就必须被发现。
  const path = join(dir, 'suppression.json');
  writeFileSync(path, JSON.stringify({ version: 1, entries: [], truncated: false }));
  const second = await mount(t, s);
  const accepted = (await invoke(second, 'acceptBaseline')) as Record<string, any>;
  assert.equal(accepted.state, 'ok');
  await second.stop();

  rmSync(path);
  const third = await mount(t, s);
  const snapshot = (await invoke(third, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(
    snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'suppression'),
    JSON.stringify(snapshot.snapshot.differences),
  );
});

test('基线：导出审计被改 → 下次启动异常（审查 M41）', async (t) => {
  const s = space(t);
  const dir = join(s.dataDir, 'humanlike-remake');
  const first = await mount(t, s);
  await first.stop();

  const path = join(dir, 'export-audit.json');
  writeFileSync(path, JSON.stringify({ version: 1, entries: [] }));
  const second = await mount(t, s);
  await invoke(second, 'acceptBaseline');
  await second.stop();

  writeFileSync(path, JSON.stringify({ version: 1, entries: [], noteFromElsewhere: '手改' }));
  const third = await mount(t, s);
  const snapshot = (await invoke(third, 'baseline')) as Record<string, any>;
  assert.equal(snapshot.snapshot.state, 'anomaly');
  assert.ok(
    snapshot.snapshot.differences.some((diff: { item: string }) => diff.item === 'audit'),
    JSON.stringify(snapshot.snapshot.differences),
  );
});

test('建立基线也过写权闸：start 之后写权翻转就不落 baseline.json（审查 L10）', async (t) => {
  const s = space(t);
  const world = new HumanlikeRemakeWorld({
    cfg: s.cfg,
    botDir: s.botDir,
    dataDir: s.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
    // 基线落盘那一次复读才翻转：模拟启动中途旧世界被启用。
    readLegacyGate: (botDir, phase) => {
      if (phase === 'panel') writeFileSync(join(botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled: true } } }));
      return readLegacyEnableGate(botDir);
    },
  });
  t.after(async () => {
    await world.stop();
  });
  await assert.rejects(world.start(s.host), /建立启动基线被拒/);
  assert.equal(existsSync(join(s.dataDir, 'humanlike-remake', 'baseline.json')), false, '写权不在本世界时不落基线');
});

test('带旧授权升级时隔离选择写失败，回滚后基线原样保留且重启可写', async (t) => {
  const s = space(t);
  const first = await mount(t, s);
  const rpc = first.webUi().invoke;
  assert.ok(rpc);
  const { text } = signedCodePack(t, 'test-pack', '0.2.0');
  const plan = await rpc(PACKS_PANEL, 'importPlan', [
    { source: { kind: 'paste', text }, acceptNewKey: true },
  ]) as { ok: boolean; reason?: string; preview: { token: string } };
  assert.equal(plan.ok, true, plan.reason);
  const dir = join(s.dataDir, 'humanlike-remake');
  const read = (file: string) => readFileSync(join(dir, file), 'utf8');
  const settings = read('settings.json');
  const baseline = read('baseline.json');
  let changed = false;
  const fail = t.mock.method(IsolationStore.prototype, 'choose', () => {
    changed = read('settings.json') !== settings;
    throw new Error('模拟隔离表写入失败');
  });
  const result = await rpc(PACKS_PANEL, 'importApply', [
    { packId: 'test-pack', token: plan.preview.token, isolation: 'block' },
  ]) as { ok: boolean; reason: string };
  fail.mock.restore();
  assert.ok(changed, '升级已处理旧授权，随后才发生隔离表写入失败');
  assert.equal(result.ok, false);
  assert.match(result.reason, /模拟隔离表写入失败.*已恢复/);
  assert.equal(read('settings.json'), settings);
  const restored = read('baseline.json') === baseline;
  await first.stop();
  const second = await mount(t, s);
  const after = await invoke(second, 'baseline') as { snapshot: { state: string } };
  assert.equal(after.snapshot.state, 'ok');
  assert.ok(restored, '失败事务不得改写基线');
});
