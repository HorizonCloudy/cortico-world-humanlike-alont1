/**
 * A3 台账完整性：settings / pending / receipts 每条记录一个 HMAC。
 *
 * 覆盖：签名与校验、密钥来源（宿主 secret 优先、0600 本地文件兜底）、
 * 改动记录被拒、混合签名被拒、旧档一次性导入、密钥不进导出。
 * 全部用临时目录与假宿主；不调模型、不出网。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  HUMANLIKE_REMAKE,
  HumanlikeRemakeWorld,
  INTEGRITY_SECRET_NAME,
  ReceiptStore,
  RecordIntegrity,
  resolveIntegrityKey,
  sessionScope,
  type AuthLevel,
  type HumanlikeRemakeSection,
} from '../src/index.ts';
import { makeFakeHost, type FakeHost } from './helpers/fake-host.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
import { writeSettings, type SettingsSeed } from './helpers/grants.ts';
import { PACKAGE_DIR, callExec, isFailed, textOf } from './helpers/world.ts';

interface IntegrityHarness {
  readonly world: HumanlikeRemakeWorld;
  readonly host: FakeHost;
  readonly cfg: HumanlikeRemakeSection;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  readonly pendingPath: string;
  readonly receiptsPath: string;
}

const CLOCK_MODULE = defaultModule({
  id: 'clock',
  inject: ['tool_receipt'],
  tools: [
    {
      id: 'clock_now',
      implementation: 'builtin.clock_now',
      permissions: ['session.read.clock'],
    },
  ],
});

async function harness(
  t: TestContext,
  options: { readonly secret?: string; readonly level?: AuthLevel; readonly seed?: SettingsSeed } = {},
): Promise<IntegrityHarness> {
  const dataDir = tempDir('humanlike-integrity-');
  const botDir = tempDir('humanlike-integrity-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: false } } }),
  );
  writePack(join(dataDir, 'humanlike-remake', 'packs'), {
    modules: [CLOCK_MODULE],
    id: 'test-pack',
  });
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  writeSettings(settingsPath, {
    grants: [{ toolId: 'clock_now' }],
    ...options.seed,
  });

  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: 'test-pack',
    packsRoot: '',
  };
  const world = new HumanlikeRemakeWorld({
    cfg,
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
    ...(options.secret === undefined ? {} : { secret: () => options.secret ?? '' }),
    ...(options.level === undefined ? {} : { levelOfTool: () => options.level ?? 'A' }),
  });
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost([]);
  await world.start(host);
  return {
    world,
    host,
    cfg,
    dataDir,
    botDir,
    settingsPath,
    pendingPath: join(dataDir, 'humanlike-remake', 'pending.json'),
    receiptsPath: join(dataDir, 'humanlike-remake', 'receipts.json'),
  };
}

const execArgs = (operationId: string): Record<string, unknown> => ({
  operationId,
  packVersion: '0.1.0',
  moduleId: 'clock',
  toolId: 'clock_now',
  args: {},
});

/* ── 签名原语 ───────────────────────────────────────────────────── */

test('RecordIntegrity：签名只覆盖内容，改一个字段就不通过；缺 mac 与坏 mac 分开报', () => {
  const resolved = resolveIntegrityKey({ dataDir: tempDir('humanlike-key-'), secret: () => 'unit-secret' });
  assert.equal(resolved.source, 'host-secret');
  assert.equal(resolved.warning, undefined, '有宿主 secret 时不该有兜底告警');
  const integrity = new RecordIntegrity(resolved);

  const signed = integrity.sign({ toolId: 'lookup_local', level: 'A', scope: { kind: 'session' } });
  assert.equal(integrity.verify(signed), 'ok');
  assert.equal(integrity.verify({ ...signed, level: 'C' }), 'invalid', '改级别即失效');
  assert.equal(integrity.verify({ toolId: 'lookup_local' }), 'missing');
  assert.equal(integrity.verify({ ...signed, mac: 'not-a-mac' }), 'invalid');
  // 键顺序不影响结果。
  assert.equal(integrity.verify({ level: 'A', scope: { kind: 'session' }, toolId: 'lookup_local', mac: signed.mac }), 'ok');
});

test('本地密钥文件兜底：0600、可重读、告警里没有密钥本身', () => {
  const dataDir = tempDir('humanlike-key-file-');
  try {
    const first = resolveIntegrityKey({ dataDir });
    assert.equal(first.source, 'local-file');
    assert.match(first.warning ?? '', new RegExp(INTEGRITY_SECRET_NAME));
    assert.ok(first.path !== undefined);
    const text = readFileSync(first.path, 'utf8').trim();
    assert.match(text, /^[0-9a-f]{64}$/);
    assert.ok(!(first.warning ?? '').includes(text), '告警不含密钥');
    if (process.platform !== 'win32') {
      assert.equal(statSync(first.path).mode & 0o777, 0o600, 'POSIX 上是 0600');
    }
    const second = resolveIntegrityKey({ dataDir });
    assert.deepEqual(second.key, first.key, '同一文件得到同一密钥');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/* ── 旧档一次性导入 ─────────────────────────────────────────────── */

test('旧的无签名 settings：start 时一次性导入并签名，授权照常可用', async (t) => {
  const h = await harness(t);
  const raw = JSON.parse(readFileSync(h.settingsPath, 'utf8')) as {
    integrity?: unknown;
    authorizedTools: Array<{ mac?: string }>;
  };
  assert.ok(raw.integrity !== undefined, '写入完整性标记');
  assert.ok(raw.authorizedTools.every((item) => typeof item.mac === 'string'), '每条记录都签名');

  const outcome = await callExec(h.world, execArgs('op-legacy'));
  assert.equal(isFailed(outcome), false, textOf(outcome));
});

test('宿主 secret 优先：不创建本地密钥文件', async (t) => {
  const h = await harness(t, { secret: 'host-provided-secret' });
  assert.equal(existsSync(join(h.dataDir, 'humanlike-remake', 'integrity.key')), false);
  const panel = (await h.world.webUi().invoke?.('authorization', 'panel', [])) as Record<string, unknown>;
  assert.equal((panel['integrity'] as Record<string, unknown>)['source'], 'host-secret');
  assert.equal((panel['integrity'] as Record<string, unknown>)['warning'], null);
});

/* ── 篡改一律拒绝 ───────────────────────────────────────────────── */

test('settings 被改过：exec 拒绝并报 [WL-GUARD] 台账完整性异常', async (t) => {
  const h = await harness(t);
  const file = JSON.parse(readFileSync(h.settingsPath, 'utf8')) as {
    authorizedTools: Array<Record<string, unknown>>;
  };
  file.authorizedTools[0]!['expiresAt'] = new Date(Date.now() + 3_600_000).toISOString();
  writeFileSync(h.settingsPath, JSON.stringify(file));

  const outcome = await callExec(h.world, execArgs('op-tampered'));
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[WL-GUARD\] 台账完整性异常/);
  assert.doesNotMatch(textOf(outcome), /现在/, '不返回任何数据');
});

test('settings 里混入一条无签名记录：拒绝（不是当旧档再导入）', async (t) => {
  const h = await harness(t);
  const file = JSON.parse(readFileSync(h.settingsPath, 'utf8')) as {
    authorizedTools: Array<Record<string, unknown>>;
  };
  const { mac: _mac, ...body } = file.authorizedTools[0]!;
  file.authorizedTools.push({ ...body, toolId: 'other_tool' });
  writeFileSync(h.settingsPath, JSON.stringify(file));

  const outcome = await callExec(h.world, execArgs('op-mixed'));
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /台账完整性异常/);
});

test('pending 被改过：exec 拒绝并报完整性异常', async (t) => {
  const h = await harness(t, { level: 'B' });
  // B 级没有授权：第一次调用只登记待确认请求。
  const first = await callExec(h.world, execArgs('op-ask'));
  assert.ok(isFailed(first));
  assert.match(textOf(first), /B 级/);
  assert.equal(existsSync(h.pendingPath), true);

  const file = JSON.parse(readFileSync(h.pendingPath, 'utf8')) as {
    pending: Array<Record<string, unknown>>;
  };
  file.pending[0]!['status'] = 'confirmed';
  writeFileSync(h.pendingPath, JSON.stringify(file));

  const after = await callExec(h.world, execArgs('op-after'));
  assert.ok(isFailed(after));
  assert.match(textOf(after), /\[WL-GUARD\] 台账完整性异常/);
});

test('receipts 被改过：拒绝执行，不重发副作用', async (t) => {
  const h = await harness(t);
  const first = await callExec(h.world, execArgs('op-receipt'));
  assert.equal(isFailed(first), false, textOf(first));
  assert.equal(existsSync(h.receiptsPath), true);

  const file = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<Record<string, unknown>>;
  };
  file.receipts[0]!['status'] = 'failed';
  writeFileSync(h.receiptsPath, JSON.stringify(file));

  // 新实例按同一份账本读；这里直接构造一个 ReceiptStore 验证拒绝。
  const resolved = resolveIntegrityKey({ dataDir: h.dataDir });
  const store = new ReceiptStore(h.receiptsPath, { integrity: new RecordIntegrity(resolved) });
  assert.match(store.error() ?? '', /\[WL-GUARD\] 台账完整性异常/);
});

test('回执账本旧档：一次性导入并签名', async (t) => {
  const dataDir = tempDir('humanlike-receipt-legacy-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const path = join(dataDir, 'receipts.json');
  writeFileSync(
    path,
    JSON.stringify({
      version: 2,
      receipts: [
        {
          sessionId: 's-1',
          operationId: 'op-1',
          dedupeKey: 'd-1',
          tool: { pack: { id: 'p', version: '0.1.0' }, toolId: 't' },
          status: 'succeeded',
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          summary: 'ok',
          text: 'ok',
        },
      ],
    }),
  );
  const resolved = resolveIntegrityKey({ dataDir });
  const store = new ReceiptStore(path, { integrity: new RecordIntegrity(resolved) });
  assert.equal(store.error(), undefined);
  assert.equal(store.sealLegacy(), true);
  const file = JSON.parse(readFileSync(path, 'utf8')) as {
    integrity?: unknown;
    receipts: Array<{ mac?: string }>;
  };
  assert.ok(file.integrity !== undefined);
  assert.equal(typeof file.receipts[0]?.mac, 'string');
  const reread = new ReceiptStore(path, { integrity: new RecordIntegrity(resolved) });
  assert.equal(reread.error(), undefined);
  assert.equal(reread.all().length, 1);
});

/* ── 密钥不外流 ─────────────────────────────────────────────────── */

test('密钥不进导出、不进设置文件：导出里也没有 mac', async (t) => {
  const h = await harness(t);
  const keyText = readFileSync(join(h.dataDir, 'humanlike-remake', 'integrity.key'), 'utf8').trim();
  const exported = await h.world.webUi().invoke?.('authorization', 'export', []);
  const exportedText = JSON.stringify(exported);
  assert.ok(!exportedText.includes(keyText), '导出不含密钥');
  assert.doesNotMatch(exportedText, /"mac"|"integrity"/, '导出不带签名');
  const settingsText = readFileSync(h.settingsPath, 'utf8');
  assert.ok(!settingsText.includes(keyText), '设置文件不含密钥');
});

/* 让 helper 的 sessionScope 导入有实际用途：授权夹具与生产用同一份范围构造。 */
test('会话范围夹具与生产同一形状', () => {
  assert.deepEqual(sessionScope('sess-1'), { kind: 'session', sessionId: 'sess-1' });
  assert.equal(HUMANLIKE_REMAKE.id, 'humanlike-remake');
});

test('签名的 modules 被清空成 {}：拒绝，不当作「没什么可核」', async (t) => {
  const h = await harness(t, { seed: { modules: { 'test-pack/clock.enabled': false } } });
  const before = JSON.parse(readFileSync(h.settingsPath, 'utf8')) as Record<string, unknown>;
  assert.ok(before['integrity'] !== undefined, '夹具应当已签名');
  writeFileSync(h.settingsPath, JSON.stringify({ ...before, modules: {} }));
  const outcome = await callExec(h.world, execArgs('op-emptied-modules'));
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /台账完整性异常/);
});

test('签名的 panel 被清空成 {} 或写成字符串：都拒绝', async (t) => {
  for (const emptied of [{}, 'x'] as const) {
    const h = await harness(t, { seed: { panel: { 'test-pack': { preset: 'light_chat' } } } });
    const before = JSON.parse(readFileSync(h.settingsPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(h.settingsPath, JSON.stringify({ ...before, panel: { 'test-pack': emptied } }));
    const outcome = await callExec(h.world, execArgs('op-emptied-panel'));
    assert.ok(isFailed(outcome), JSON.stringify(emptied));
    assert.match(textOf(outcome), /台账完整性异常/);
  }
});


test('台账或队列读不出来时拒绝导出：不给一份空壳备份（审查 M22）', async (t) => {
  const h = await harness(t);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined);
  const pendingPath = join(h.dataDir, 'humanlike-remake', 'pending.json');
  const settingsText = readFileSync(h.settingsPath, 'utf8');
  const pendingText = existsSync(pendingPath) ? readFileSync(pendingPath, 'utf8') : undefined;

  writeFileSync(h.settingsPath, '{ 坏档', 'utf8');
  await assert.rejects(() => invoke('authorization', 'export', []), /导不出授权台账/);
  writeFileSync(h.settingsPath, settingsText, 'utf8');

  writeFileSync(pendingPath, '{ 坏档', 'utf8');
  await assert.rejects(() => invoke('authorization', 'export', []), /导不出待确认队列/);
  if (pendingText !== undefined) writeFileSync(pendingPath, pendingText, 'utf8');
});
