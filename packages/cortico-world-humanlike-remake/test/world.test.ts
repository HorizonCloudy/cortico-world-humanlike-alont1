import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome } from 'cortico/core/types.ts';
import { exportDescribe } from 'cortico/extensions/describe-export.ts';
import {
  AuthorizationLedger,
  HUMANLIKE_REMAKE,
  HumanlikeRemakeWorld,
  TOOL_EXEC,
  TOOL_LIST,
  authorizationKey,
  readLegacyEnableGate,
} from '../src/index.ts';
import type { ModuleFixture } from './helpers/pack.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
import { event, makeFakeHost, noopLogger, type FakeHost } from './helpers/fake-host.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

interface GrantFixture {
  readonly toolId: string;
  readonly scope?: string;
  readonly packVersion?: string;
  readonly expiresAt?: string;
}

interface HarnessOptions {
  readonly modules?: readonly ModuleFixture[];
  readonly activePack?: string;
  readonly legacyEnabled?: boolean;
  /** 直接写 config.json 的原文；给了就忽略 legacyEnabled/writeConfig。 */
  readonly configText?: string;
  readonly writeConfig?: boolean;
  readonly start?: boolean;
  readonly grants?: readonly GrantFixture[];
  readonly always?: string;
  readonly panelKeys?: readonly string[];
}

interface Harness {
  readonly world: HumanlikeRemakeWorld;
  readonly host: FakeHost;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  readonly receiptsPath: string;
}

function writeGrants(
  path: string,
  grants: readonly GrantFixture[],
  packId = 'test-pack',
  modules?: Record<string, boolean>,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const authorizedTools = grants.map((grant) => {
    const parts = {
      packId,
      packVersion: grant.packVersion ?? '0.1.0',
      toolId: grant.toolId,
      scope: grant.scope ?? 'session:sess-1',
      level: 'A' as const,
    };
    return {
      ...parts,
      key: authorizationKey(parts),
      grantedAt: new Date().toISOString(),
      expiresAt: grant.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
  });
  writeFileSync(
    path,
    JSON.stringify({ version: 1, authorizedTools, ...(modules === undefined ? {} : { modules }) }),
  );
}

async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const dataDir = tempDir('humanlike-world-');
  const botDir = tempDir('humanlike-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });

  if (options.configText !== undefined) {
    writeFileSync(join(botDir, 'config.json'), options.configText);
  } else if (options.writeConfig !== false) {
    writeFileSync(
      join(botDir, 'config.json'),
      JSON.stringify({ worlds: { humanlike: { enabled: options.legacyEnabled === true } } }),
    );
  }

  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  writePack(packsRoot, {
    modules: options.modules,
    always: options.always,
    panelKeys: options.panelKeys,
  });
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  if (options.grants !== undefined && options.grants.length > 0) writeGrants(settingsPath, options.grants);

  const world = new HumanlikeRemakeWorld({
    cfg: { enabled: true, activePack: options.activePack ?? 'test-pack', packsRoot: '' },
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
  });
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost([event(1, '会话里聊到了蓝灯。')]);
  if (options.start !== false) await world.start(host);
  return {
    world,
    host,
    dataDir,
    botDir,
    settingsPath,
    receiptsPath: join(dataDir, 'humanlike-remake', 'receipts.json'),
  };
}

const callContext = (role = 'sess-1'): ToolCallContext => ({ role, log: noopLogger });

function tool(world: HumanlikeRemakeWorld, name: string): ToolDef {
  const found = world.tools().find((item) => item.name === name);
  assert.ok(found, `工具 ${name} 不存在`);
  return found;
}

const callList = async (world: HumanlikeRemakeWorld, role = 'sess-1'): Promise<string | ToolOutcome> =>
  tool(world, TOOL_LIST).handler({}, callContext(role));

const callExec = async (
  world: HumanlikeRemakeWorld,
  args: Record<string, unknown>,
  role = 'sess-1',
): Promise<string | ToolOutcome> => tool(world, TOOL_EXEC).handler(args, callContext(role));

const textOf = (outcome: string | ToolOutcome): string => (typeof outcome === 'string' ? outcome : outcome.text);
const isFailed = (outcome: string | ToolOutcome): boolean =>
  typeof outcome !== 'string' && outcome.failed === true;

const baseExec = {
  operationId: 'op-1',
  packVersion: '0.1.0',
  moduleId: 'lookup',
  toolId: 'lookup_local',
  args: { term: '蓝灯' },
};

test('describe.json 与 exportDescribe 的结果整文件一致', async (t) => {
  const scratchDir = tempDir('humanlike-describe-');
  t.after(() => rmSync(scratchDir, { recursive: true, force: true }));
  const generated = await exportDescribe('world', HUMANLIKE_REMAKE as never, {
    scratchDir,
    packageDir: PACKAGE_DIR,
  });
  const onDisk: unknown = JSON.parse(readFileSync(join(PACKAGE_DIR, 'describe.json'), 'utf8'));
  assert.deepEqual(onDisk, generated);
});

test('定义与工具：id、中文文案、exec 标 write、无面板', async (t) => {
  const h = await harness(t);
  assert.deepEqual(h.world.tools().map((item) => item.name), [TOOL_LIST, TOOL_EXEC]);
  assert.equal(h.world.id, 'humanlike-remake');
  assert.equal(HUMANLIKE_REMAKE.id, 'humanlike-remake');
  assert.equal(HUMANLIKE_REMAKE.label, '人味·重制');

  const tools = h.world.tools();
  assert.deepEqual(tools.find((item) => item.name === TOOL_LIST)?.tags, ['read']);
  assert.deepEqual(tools.find((item) => item.name === TOOL_EXEC)?.tags, ['write']);
  // tools() 与 describe 用同一份中文串。
  assert.equal(tools.find((item) => item.name === TOOL_LIST)?.description, HUMANLIKE_REMAKE.describe?.tools[0]?.description);
  assert.equal(tools.find((item) => item.name === TOOL_EXEC)?.description, HUMANLIKE_REMAKE.describe?.tools[1]?.description);

  const decl = h.world.webUi();
  assert.equal(decl.panels, undefined, '没有 webUiClient 就不声明 panels');
  assert.equal(decl.invoke, undefined, '没有 webUiClient 就不声明 invoke');
  const envDoc = decl.promptDocs?.find((doc) => doc.role === 'envPrompt');
  assert.ok(envDoc);
  assert.equal(envDoc.key, 'worlds.humanlike-remake.envPrompt');
  assert.equal(readFileSync(envDoc.path, 'utf8'), readFileSync(join(PACKAGE_DIR, 'src', 'prompts', 'env.md'), 'utf8'));
});

test('list 只列当前可用能力；纯提示词模块也列出', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'memory', inject: ['static_prefix'], tools: [] }),
      defaultModule({ id: 'lookup', tools: [{ id: 'lookup_local' }] }),
      defaultModule({ id: 'second', tools: [{ id: 'lookup_second' }] }),
      defaultModule({
        id: 'turn-only',
        when: ['direct_request'],
        inject: ['turn_event'],
        tools: [{ id: 'turn_tool' }],
      }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });

  const text = textOf(await callList(h.world));
  assert.match(text, /- memory：模块/, '没有工具的纯提示词模块也要列出');
  assert.match(text, /lookup\/lookup_local/);
  assert.doesNotMatch(text, /lookup_second/, '未授权工具不应出现在 list');
  assert.doesNotMatch(text, /turn_tool/, '当轮触发通道未接（#5），不应出现在 list');
});

test('exec：会话、发言人、包版本、参数、授权任一不满足都不返回数据', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'lookup', tools: [{ id: 'lookup_local' }] }),
      defaultModule({ id: 'second', tools: [{ id: 'lookup_second' }] }),
      defaultModule({ id: 'speaker', when: ['speaker_known'], tools: [{ id: 'lookup_speaker' }] }),
    ],
    grants: [{ toolId: 'lookup_local' }, { toolId: 'lookup_speaker' }],
  });

  const cases: Array<{ name: string; args: Record<string, unknown>; role?: string; reason: RegExp }> = [
    { name: '会话', args: baseExec, role: '', reason: /会话/ },
    {
      name: '发言人',
      args: { ...baseExec, operationId: 'op-2', moduleId: 'speaker', toolId: 'lookup_speaker' },
      reason: /发言人/,
    },
    { name: '包版本', args: { ...baseExec, operationId: 'op-3', packVersion: '9.9.9' }, reason: /包版本不匹配/ },
    { name: '参数', args: { ...baseExec, operationId: 'op-4', args: {} }, reason: /参数不合法/ },
    {
      name: '授权',
      args: { ...baseExec, operationId: 'op-5', moduleId: 'second', toolId: 'lookup_second' },
      reason: /未授权/,
    },
  ];

  for (const item of cases) {
    const outcome = await callExec(h.world, item.args, item.role);
    assert.ok(isFailed(outcome), `${item.name} 不满足时应失败：${textOf(outcome)}`);
    assert.match(textOf(outcome), item.reason);
    assert.doesNotMatch(textOf(outcome), /本地词典/, `${item.name} 不满足时不应返回数据`);
  }

  const control = await callExec(h.world, { ...baseExec, operationId: 'op-ok' });
  assert.equal(isFailed(control), false, textOf(control));
  assert.match(textOf(control), /本地词典/);
});

test('直接 exec 与先 list 再 exec 结果一致；同一 operationId 返回同一回执', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });

  const direct = await callExec(h.world, { ...baseExec, operationId: 'op-a' });
  const listed = await callList(h.world);
  assert.match(textOf(listed), /lookup\/lookup_local/);
  const afterList = await callExec(h.world, { ...baseExec, operationId: 'op-b' });
  assert.equal(textOf(direct), textOf(afterList));

  const grepsBefore = h.host.grepKeywords.length;
  const repeated = await callExec(h.world, { ...baseExec, operationId: 'op-a' });
  assert.equal(textOf(repeated), textOf(direct));
  assert.equal(h.host.grepKeywords.length, grepsBefore, '重复 operationId 不应再次执行实现');

  const conflict = await callExec(h.world, { ...baseExec, operationId: 'op-a', args: { term: '别的' } });
  assert.ok(isFailed(conflict));
  assert.match(textOf(conflict), /去重键不同/);
});

test('未启用包不挂载：list 无能力、exec 无数据、环境段整段省略', async (t) => {
  const h = await harness(t, { activePack: '', grants: [] });

  const listed = textOf(await callList(h.world));
  assert.match(listed, /未挂载任何包/);
  const outcome = await callExec(h.world, baseExec);
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /包未挂载/);
  assert.equal(h.world.envPromptVars(), null, '无包时省略整段，不注入模板说明');
});

test('校验失败的包不挂载，状态灯报错', async (t) => {
  const h = await harness(t, { start: false });
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', 'test-pack');
  writeFileSync(
    join(packDir, 'playbook.yaml'),
    ['id: test-pack', "version: '0.1.0'", 'schemaVersion: 1', 'hostApi: 6', 'modules: [modules/lookup/module.yaml]', ''].join('\n'),
  );
  writeFileSync(
    join(packDir, 'modules', 'lookup', 'module.yaml'),
    ['id: lookup', 'when: [always]', 'inject: [turn_event]', 'prompt: modules/lookup/missing.md', 'tools: []', ''].join('\n'),
  );
  h.world.refresh();

  const packLamp = h.world.webUi().lamps?.find((lamp) => lamp.label === '包');
  assert.equal(packLamp?.state, 'error');
  assert.match(packLamp?.hint ?? '', /校验失败/);
  assert.equal(h.world.envPromptVars(), null);

  const outcome = await callExec(h.world, baseExec);
  assert.ok(isFailed(outcome));
});

test('静态前缀：只收 static_prefix 模块，含 playbook.always', async (t) => {
  const h = await harness(t, {
    always: '常驻导航正文。',
    modules: [
      defaultModule({ id: 'static', inject: ['static_prefix'], prompt: '静态正文。\n', tools: [] }),
      defaultModule({ id: 'turn', inject: ['turn_event'], prompt: '当轮正文。\n', tools: [] }),
    ],
  });

  const prefix = h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';
  assert.match(prefix, /常驻导航正文/);
  assert.match(prefix, /静态正文/);
  assert.doesNotMatch(prefix, /当轮正文/);
  assert.ok(prefix.indexOf('常驻导航正文') < prefix.indexOf('静态正文'), 'always 在前，模块按计划顺序在后');
});

test('unless 里的 speaker 事实不 fail-open：speaker_unknown 时不挂载、exec 无数据', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'quiet',
        when: ['always'],
        unless: ['speaker_unknown'],
        inject: ['static_prefix'],
        prompt: '只在发言人确认时出现的正文。',
        tools: [{ id: 'lookup_quiet' }],
      }),
    ],
    grants: [{ toolId: 'lookup_quiet' }],
  });

  const listed = textOf(await callList(h.world));
  assert.doesNotMatch(listed, /quiet/);

  const outcome = await callExec(h.world, {
    ...baseExec,
    operationId: 'op-quiet',
    moduleId: 'quiet',
    toolId: 'lookup_quiet',
  });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /发言人/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);

  const prefix = h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';
  assert.doesNotMatch(prefix, /只在发言人确认时出现的正文/);
});

test('静态前缀 last-known-good：瞬时失败不清空，多轮哈希不变', async (t) => {
  const h = await harness(t, {
    modules: [defaultModule({ id: 'static', inject: ['static_prefix'], tools: [], prompt: '稳定前缀正文。\n' })],
  });
  const hash = (): string =>
    createHash('sha256').update(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '').digest('hex');
  const first = hash();
  assert.notEqual(first, createHash('sha256').update('').digest('hex'));

  for (let round = 0; round < 3; round += 1) {
    h.world.refresh();
    assert.equal(hash(), first, `第 ${round} 轮前缀应逐字节不变`);
  }

  const packsDir = join(h.dataDir, 'humanlike-remake', 'packs');
  const hidden = `${packsDir}.gone`;
  renameSync(packsDir, hidden);
  try {
    for (let round = 0; round < 3; round += 1) {
      h.world.refresh();
      assert.equal(hash(), first, '瞬时读取失败应沿用上一份好前缀');
    }
    const prefixLamp = h.world.webUi().lamps?.find((lamp) => lamp.label === '前缀');
    assert.equal(prefixLamp?.state, 'error');
    assert.match(prefixLamp?.hint ?? '', /沿用上一份好前缀/);
  } finally {
    renameSync(hidden, packsDir);
  }
  h.world.refresh();
  assert.equal(hash(), first, '恢复后前缀仍是同一份');
});

test('未授权的工具模块不进静态前缀；停用的模块也不进', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'toolmod',
        inject: ['static_prefix'],
        prompt: '工具模块正文。',
        enabledBy: 'toolmod.enabled',
        tools: [{ id: 'lookup_tool' }],
      }),
    ],
    panelKeys: ['toolmod.enabled'],
  });

  assert.doesNotMatch(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '', /工具模块正文/);

  writeGrants(h.settingsPath, [{ toolId: 'lookup_tool' }]);
  h.world.refresh();
  assert.match(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '', /工具模块正文/);

  writeGrants(h.settingsPath, [{ toolId: 'lookup_tool' }], 'test-pack', { 'toolmod.enabled': false });
  h.world.refresh();
  assert.doesNotMatch(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '', /工具模块正文/);
});

test('双写权三态：配置缺失/坏 JSON/enabled 形状 → unknown；worlds 段缺失 → disabled', (t) => {
  const cases: Array<{ name: string; text?: string; state: 'enabled' | 'disabled' | 'unknown' }> = [
    { name: '配置文件缺失', state: 'unknown' },
    { name: 'JSON 不可解析', text: '{', state: 'unknown' },
    { name: 'worlds 段缺失', text: '{}', state: 'disabled' },
    { name: 'worlds.humanlike 段缺失', text: JSON.stringify({ worlds: {} }), state: 'disabled' },
    { name: 'enabled 缺失', text: JSON.stringify({ worlds: { humanlike: {} } }), state: 'unknown' },
    { name: 'enabled 非布尔', text: JSON.stringify({ worlds: { humanlike: { enabled: 'yes' } } }), state: 'unknown' },
    { name: 'enabled true', text: JSON.stringify({ worlds: { humanlike: { enabled: true } } }), state: 'enabled' },
    { name: 'enabled false', text: JSON.stringify({ worlds: { humanlike: { enabled: false } } }), state: 'disabled' },
  ];

  for (const item of cases) {
    const dir = tempDir('humanlike-gate-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (item.text !== undefined) writeFileSync(join(dir, 'config.json'), item.text);
    assert.equal(readLegacyEnableGate(dir).state, item.state, item.name);
  }
});

test('双写权：unknown 与 enabled 时拒绝启动与 preflight，disabled 放行', async (t) => {
  const unknown = await harness(t, { writeConfig: false, start: false });
  await assert.rejects(() => unknown.world.start(unknown.host), /fail-closed/);
  assert.throws(() => HUMANLIKE_REMAKE.preflight?.({ botDir: unknown.botDir } as never), /fail-closed/);

  const busy = await harness(t, { legacyEnabled: true, start: false });
  await assert.rejects(() => busy.world.start(busy.host), /旧版人味正在运行/);
  assert.throws(
    () => HUMANLIKE_REMAKE.preflight?.({ botDir: busy.botDir } as never),
    /旧版人味正在运行/,
  );

  const free = await harness(t, { configText: '{}' });
  assert.equal(readLegacyEnableGate(free.botDir).state, 'disabled');
  assert.doesNotThrow(() => HUMANLIKE_REMAKE.preflight?.({ botDir: free.botDir } as never));
});

test('双写权：运行中旧世界被启用后 list 与 exec 都停用', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  writeFileSync(
    join(h.botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: true } } }),
  );

  const outcome = await callExec(h.world, baseExec);
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /旧版人味正在运行/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);

  const listed = textOf(await callList(h.world));
  assert.match(listed, /当前没有可用能力/);
  assert.doesNotMatch(listed, /lookup\/lookup_local/);
});

test('AuthorizationLedger：A 级授权持久化、过期、范围不匹配与读入 TTL 上限都失效', (t) => {
  const dir = tempDir('humanlike-ledger-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const ledger = new AuthorizationLedger(path);
  const parts = {
    packId: 'p',
    packVersion: '0.1.0',
    toolId: 'tool',
    scope: 'session:s1',
    level: 'A' as const,
  };

  assert.equal(ledger.isAuthorized(parts), false, '空台账不授权');
  ledger.grant(parts, new Date('2026-01-01T00:00:00Z'), 60_000);
  assert.equal(ledger.isAuthorized(parts, new Date('2026-01-01T00:00:30Z')), true);
  assert.equal(ledger.isAuthorized(parts, new Date('2026-01-01T00:02:00Z')), false, '过期失效');
  assert.equal(
    ledger.isAuthorized({ ...parts, scope: 'session:s2' }, new Date('2026-01-01T00:00:30Z')),
    false,
    '范围不匹配失效',
  );

  const reloaded = new AuthorizationLedger(path);
  assert.equal(reloaded.isAuthorized(parts, new Date('2026-01-01T00:00:30Z')), true, '写入文件后可重读');
});

test('AuthorizationLedger：读入的 expiresAt 超过 now+24h 一律失效，不被反复读取续期', (t) => {
  const dir = tempDir('humanlike-ledger-ttl-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const now = new Date();
  const grant = (toolId: string, hours: number) => {
    const parts = { packId: 'p', packVersion: '0.1.0', toolId, scope: 'session:s1', level: 'A' as const };
    return {
      ...parts,
      key: authorizationKey(parts),
      grantedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString(),
    };
  };
  writeFileSync(
    path,
    JSON.stringify({ version: 1, authorizedTools: [grant('ok', 1), grant('too-long', 48)] }),
  );

  const ledger = new AuthorizationLedger(path);
  const parts = (toolId: string) => ({
    packId: 'p',
    packVersion: '0.1.0',
    toolId,
    scope: 'session:s1',
    level: 'A' as const,
  });
  assert.equal(ledger.isAuthorized(parts('ok'), now), true);
  assert.equal(ledger.isAuthorized(parts('too-long'), now), false);
});

test('回执按会话分区：不同会话复用同一 operationId 不互相占位', async (t) => {
  const h = await harness(t, {
    grants: [
      { toolId: 'lookup_local', scope: 'session:sess-1' },
      { toolId: 'lookup_local', scope: 'session:sess-2' },
    ],
  });

  const first = await callExec(h.world, { ...baseExec, operationId: 'op-shared' }, 'sess-1');
  assert.equal(isFailed(first), false, textOf(first));
  assert.equal(h.host.grepKeywords.length, 1);

  const second = await callExec(h.world, { ...baseExec, operationId: 'op-shared' }, 'sess-2');
  assert.equal(isFailed(second), false, textOf(second));
  assert.equal(h.host.grepKeywords.length, 2, '同一 operationId 在另一个会话应重新执行');

  const repeat = await callExec(h.world, { ...baseExec, operationId: 'op-shared' }, 'sess-1');
  assert.equal(textOf(repeat), textOf(first));
  assert.equal(h.host.grepKeywords.length, 2, '本会话重复调用才走回执');

  const otherSession = await callExec(h.world, { ...baseExec, operationId: 'op-other' }, 'sess-3');
  assert.ok(isFailed(otherSession));
  assert.match(textOf(otherSession), /未授权/, 'A 级授权不跨会话');
});

test('回执损坏时拒绝执行，不调用实现', async (t) => {
  const cases = ['{ not json', JSON.stringify({ version: 1, receipts: [{ operationId: 'x' }] })];
  for (const [index, text] of cases.entries()) {
    const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
    mkdirSync(join(h.dataDir, 'humanlike-remake'), { recursive: true });
    writeFileSync(h.receiptsPath, text, 'utf8');

    const outcome = await callExec(h.world, { ...baseExec, operationId: `op-broken-${index}` });
    assert.ok(isFailed(outcome), textOf(outcome));
    assert.match(textOf(outcome), /回执账本/);
    assert.equal(h.host.grepKeywords.length, 0, '无法确认是否重复时不应执行实现');
  }
});

test('不写 config.json；失败不写回执，成功才写；设置文件只读不改', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  const configPath = join(h.botDir, 'config.json');
  const configBefore = readFileSync(configPath, 'utf8');
  const settingsBefore = readFileSync(h.settingsPath, 'utf8');
  assert.equal(existsSync(h.receiptsPath), false);

  const denied = await callExec(h.world, {
    ...baseExec,
    operationId: 'op-denied',
    moduleId: 'second',
    toolId: 'lookup_second',
  });
  assert.ok(isFailed(denied));
  assert.equal(existsSync(h.receiptsPath), false, '失败的调用不写回执');

  const ok = await callExec(h.world, { ...baseExec, operationId: 'op-ok' });
  assert.equal(isFailed(ok), false, textOf(ok));
  assert.equal(existsSync(h.receiptsPath), true);
  const receiptFile = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<{ sessionId: string }>;
  };
  assert.equal(receiptFile.receipts[0]?.sessionId, 'sess-1');

  assert.equal(readFileSync(configPath, 'utf8'), configBefore, 'World 不写部署 config.json');
  assert.equal(readFileSync(h.settingsPath, 'utf8'), settingsBefore, '判定只读设置文件');
});

test('checkArgs：扁平类型表校验必填、类型与未知键', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'lookup', tools: [{ id: 'lookup_local', input: { term: 'string' } }] }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });

  const cases: Array<{ args: Record<string, unknown>; reason: RegExp }> = [
    { args: {}, reason: /缺少必填字段：term/ },
    { args: { term: 1 }, reason: /类型应为 string/ },
    { args: { term: '蓝灯', extra: 1 }, reason: /未声明字段：extra/ },
  ];
  for (const [index, item] of cases.entries()) {
    const outcome = await callExec(h.world, { ...baseExec, operationId: `op-args-${index}`, args: item.args });
    assert.ok(isFailed(outcome), textOf(outcome));
    assert.match(textOf(outcome), item.reason);
  }

  const ok = await callExec(h.world, { ...baseExec, operationId: 'op-args-ok', args: { term: '蓝灯' } });
  assert.equal(isFailed(ok), false, textOf(ok));
});

test('checkArgs 用 Object.hasOwn：原型链上的键不算已声明', async (t) => {
  const h = await harness(t, {
    modules: [defaultModule({ id: 'lookup', tools: [{ id: 'lookup_local', input: { toString: 'string' } }] })],
    grants: [{ toolId: 'lookup_local' }],
  });

  const missing = await callExec(h.world, { ...baseExec, operationId: 'op-proto-1', args: {} });
  assert.ok(isFailed(missing));
  assert.match(textOf(missing), /缺少必填字段：toString/);

  const unknown = await callExec(h.world, {
    ...baseExec,
    operationId: 'op-proto-2',
    args: { toString: 'x', constructor: 'y' },
  });
  assert.ok(isFailed(unknown));
  assert.match(textOf(unknown), /未声明字段：constructor/);
});

test('checkArgs：JSON Schema 形状同样校验 required、类型与未知键', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'lookup',
        tools: [
          {
            id: 'lookup_local',
            input: {
              type: 'object',
              properties: { term: { type: 'string' } },
              required: ['term'],
              additionalProperties: false,
            },
          },
        ],
      }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });

  const missing = await callExec(h.world, { ...baseExec, operationId: 'op-schema-1', args: {} });
  assert.ok(isFailed(missing));
  assert.match(textOf(missing), /缺少必填字段：term/);

  const badType = await callExec(h.world, { ...baseExec, operationId: 'op-schema-2', args: { term: 1 } });
  assert.ok(isFailed(badType));
  assert.match(textOf(badType), /类型应为 string/);

  const extra = await callExec(h.world, {
    ...baseExec,
    operationId: 'op-schema-3',
    args: { term: '蓝灯', extra: 1 },
  });
  assert.ok(isFailed(extra));
  assert.match(textOf(extra), /未声明字段：extra/);
});

test('start 重复调用不抛错，stop 幂等', async (t) => {
  const h = await harness(t, { start: false });
  await h.world.start(h.host);
  await h.world.start(h.host);
  await h.world.stop();
  await h.world.stop();
});
