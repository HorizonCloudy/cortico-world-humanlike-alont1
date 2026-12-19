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
  countGuardMarkers,
  readDeploymentRisks,
  type HumanlikeRemakeSection,
} from '../src/index.ts';
import { makeFakeHost, type FakeHost } from './helpers/fake-host.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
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
    JSON.stringify({ worlds: { humanlike: { enabled: false } } }),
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
