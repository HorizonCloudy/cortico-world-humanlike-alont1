import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { exportDescribe } from 'cortico/extensions/describe-export.ts';
import {
  AUTHORIZATION_PANEL,
  AuthorizationLedger,
  HUMANLIKE_REMAKE,
  HumanlikeRemakeWorld,
  PROACTIVE_PANEL,
  RECEIPTS_PANEL,
  TOOL_DEBUG,
  TOOL_EXEC,
  TOOL_LIST,
  TURN_NOTE_TYPE,
  loadPack,
  moduleSwitchKey,
  readLegacyEnableGate,
  readPackDirectory,
  sessionScope,
} from '../src/index.ts';
import type { LegacyGate } from '../src/index.ts';
import { DESK_HANDLE_SPECS, type IsolationLevel } from 'humanlike-playbook-schema';
import { MEMORY_PANEL } from '../src/implementations/memory.ts';
import { SOCIAL_PANEL } from '../src/implementations/social.ts';
import { EMOTION_PANEL } from '../src/implementations/emotion.ts';
import { CORPUS_PANEL } from '../src/implementations/corpus.ts';
import { HUMANIZER_PANEL } from '../src/implementations/humanizer.ts';
import { FFA_PAIRING_PANEL } from '../src/ffa-pairing/types.ts';
import { PACK_UI_PANEL } from '../src/pack-ui.ts';
import { STATE_PANEL } from '../src/declarative-state.ts';
import { COLLECTIONS_PANEL } from '../src/declarative-collections.ts';
import { PACKS_PANEL } from '../src/packs/panel.ts';
import { stableJson } from '../src/util.ts';
import { DESK_FORWARD_TABLE, DESK_PANEL_ID, DESK_PANEL_IDS } from '../src/desk.ts';
import { IMPLEMENTATIONS, type RegisteredImplementation } from '../src/registry.ts';
import { ImplementationArgError } from '../src/implementations/shared.ts';
import { IsolationStore } from '../src/reviewed/isolation.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import type { WritePhase } from '../src/writer.ts';
import type { GrantSeed } from './helpers/grants.ts';
import { seedGrant, writeSettings } from './helpers/grants.ts';
import type { ModuleFixture } from './helpers/pack.ts';
import { defaultModule, purePromptPack, tempDir, writePack } from './helpers/pack.ts';
import { event, makeFakeHost, type FakeHost } from './helpers/fake-host.ts';
import {
  PACKAGE_DIR,
  ask,
  callContext,
  callExec,
  callList,
  isFailed,
  pushIncoming,
  textOf,
  tool,
} from './helpers/world.ts';

type GrantFixture = GrantSeed;

interface HarnessOptions {
  readonly modules?: readonly ModuleFixture[];
  readonly activePack?: string;
  readonly legacyEnabled?: boolean;
  /** 直接写 config.json 的原文；给了就忽略 legacyEnabled/writeConfig。 */
  readonly configText?: string;
  readonly writeConfig?: boolean;
  readonly start?: boolean;
  readonly grants?: readonly GrantFixture[];
  /** 模块开关（包内键，写盘时补包 id）；与 grants 一起写进设置文件。 */
  readonly moduleSwitches?: Readonly<Record<string, boolean>>;
  readonly always?: string;
  readonly panelKeys?: readonly string[];
  /** 受审代码文件：路径 → 正文；每个路径都写进根清单 code。 */
  readonly code?: Readonly<Record<string, string>>;
  /** 沙箱 UI 文件：路径 → 正文；每个路径都写进根清单 ui。 */
  readonly ui?: Readonly<Record<string, string>>;
  /** 第一次 pushDeferred 抛错，用来验证附注队列失败后可恢复。 */
  readonly failDeferredOnce?: boolean;
  /** 第一次 pushDeferred 静默丢弃（隐藏 World 的行为），用来验证 pending 不会永久卡住。 */
  readonly dropDeferredOnce?: boolean;
  /** 测试缝（#129）：话头投递的外部闸；返回原因则该轮不提示也不标记。 */
  readonly dueThreadGate?: (input: { readonly threadId: string; readonly version: number }) =>
    | string
    | undefined;
  /**
   * 测试缝：注入旧世界启用位读取器，按复读阶段翻转启用位，
   * 不数「第几次调用」（那会把测试钉在实现细节上）。
   */
  readonly readLegacyGate?: (botDir: string, phase: WritePhase) => LegacyGate;
  /** 测试缝：替换预审实现的行为（如慢实现），用来模拟超时。 */
  readonly implementations?: ReadonlyMap<string, RegisteredImplementation>;
}

interface Harness {
  readonly world: HumanlikeRemakeWorld;
  /** 可变的配置引用：测试可以改 activePack 再 refresh，模拟切包。 */
  readonly cfg: { enabled: boolean; activePack: string; packsRoot: string };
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
  writeSettings(
    path,
    {
      grants: grants.map((grant) => ({ packId, ...grant })),
      // 模块开关按包分层：夹具收包内键，写盘时补上包 id。
      ...(modules === undefined
        ? {}
        : {
            modules: Object.fromEntries(
              Object.entries(modules).map(([key, enabled]) => [moduleSwitchKey(packId, key), enabled]),
            ),
          }),
    },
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
    ...(options.code === undefined ? {} : { code: options.code }),
    ...(options.ui === undefined ? {} : { ui: options.ui }),
  });
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  if (options.grants !== undefined || options.moduleSwitches !== undefined) {
    writeGrants(settingsPath, options.grants ?? [], 'test-pack', options.moduleSwitches);
  }

  const cfg = { enabled: true, activePack: options.activePack ?? 'test-pack', packsRoot: '' };
  const world = new HumanlikeRemakeWorld({
    cfg,
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
    ...(options.readLegacyGate === undefined ? {} : { readLegacyGate: options.readLegacyGate }),
    ...(options.implementations === undefined ? {} : { implementations: options.implementations }),
    ...(options.dueThreadGate === undefined ? {} : { dueThreadGate: options.dueThreadGate }),
  });
  t.after(async () => {
    await world.stop();
  });
  const baseHost = makeFakeHost([{ ...event(1, '词典：蓝灯 = 指对方突然沉默。'), senderKey: 'sess-1' }]);
  let failDeferred = options.failDeferredOnce === true;
  let host: FakeHost = failDeferred
    ? {
        ...baseHost,
        pushDeferred: (input, opts) => {
          if (failDeferred) {
            failDeferred = false;
            throw new Error('队列已满');
          }
          baseHost.pushDeferred(input, opts);
        },
      }
    : baseHost;
  let dropDeferred = options.dropDeferredOnce === true;
  if (dropDeferred) {
    const inner = host;
    host = {
      ...inner,
      pushDeferred: (input, opts) => {
        if (dropDeferred) {
          dropDeferred = false;
          return;
        }
        inner.pushDeferred(input, opts);
      },
    };
  }
  if (options.start !== false) await world.start(host);
  return {
    world,
    cfg,
    host,
    dataDir,
    botDir,
    settingsPath,
    receiptsPath: join(dataDir, 'humanlike-remake', 'receipts.json'),
  };
}

const baseExec = {
  operationId: 'op-1',
  packVersion: '0.1.0',
  moduleId: 'lookup',
  toolId: 'lookup_local',
  args: { term: '蓝灯' },
};

/** 改写旧世界启用位：模拟用户在部署里启用/停用旧世界。 */
function writeLegacyEnabled(botDir: string, enabled: boolean): void {
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ worlds: { humanlike: { enabled } } }));
}

/** 手动控制的 promise：卡住实现，模拟慢调用/超时。 */
function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 用测试实现替换预审实现（同 id）：只改行为，不改登记的权限。 */
function overrideImplementation(
  run: RegisteredImplementation['run'],
): ReadonlyMap<string, RegisteredImplementation> {
  const base = IMPLEMENTATIONS.get('builtin.local_dictionary');
  assert.ok(base, '预审实现存在');
  return new Map([['builtin.local_dictionary', { ...base, run }]]);
}

type PreflightContext = Parameters<NonNullable<typeof HUMANLIKE_REMAKE.preflight>>[0];

/**
 * preflight 只读 botDir；其余上下文成员在单测里用不到。
 * 唯一一处形状断言放在这个具名助手，调用点不再写 `as never`。
 */
const preflightContext = (botDir: string): PreflightContext =>
  ({ botDir }) as unknown as PreflightContext;

test('describe.json 与 exportDescribe 的结果整文件一致', async (t) => {
  const scratchDir = tempDir('humanlike-describe-');
  t.after(() => rmSync(scratchDir, { recursive: true, force: true }));
  const generated = await exportDescribe('world', HUMANLIKE_REMAKE, {
    scratchDir,
    packageDir: PACKAGE_DIR,
  });
  const onDisk: unknown = JSON.parse(readFileSync(join(PACKAGE_DIR, 'describe.json'), 'utf8'));
  // 与生成脚本同一套行尾归一化：CRLF 检出的提示词原文不该判成漂移。
  const normalized: unknown = JSON.parse(
    JSON.stringify(generated, (_key, value) =>
      typeof value === 'string' ? value.replace(/\r\n/g, '\n') : value,
    ),
  );
  assert.deepEqual(onDisk, normalized);
});

test('定义与工具：id、中文文案、exec 标 write、调试只读、授权面板已声明', async (t) => {
  const h = await harness(t);
  assert.deepEqual(h.world.tools().map((item) => item.name), [TOOL_LIST, TOOL_EXEC, TOOL_DEBUG]);
  assert.equal(h.world.id, 'humanlike-remake');
  assert.equal(HUMANLIKE_REMAKE.id, 'humanlike-remake');
  assert.equal(HUMANLIKE_REMAKE.label, '人味·重制');

  const tools = h.world.tools();
  assert.deepEqual(tools.find((item) => item.name === TOOL_LIST)?.tags, ['read']);
  assert.deepEqual(tools.find((item) => item.name === TOOL_EXEC)?.tags, ['write']);
  assert.deepEqual(tools.find((item) => item.name === TOOL_DEBUG)?.tags, ['read']);
  // tools() 与 describe 用同一份中文串。
  assert.equal(tools.find((item) => item.name === TOOL_LIST)?.description, HUMANLIKE_REMAKE.describe?.tools[0]?.description);
  assert.equal(tools.find((item) => item.name === TOOL_EXEC)?.description, HUMANLIKE_REMAKE.describe?.tools[1]?.description);
  assert.equal(tools.find((item) => item.name === TOOL_DEBUG)?.description, HUMANLIKE_REMAKE.describe?.tools[2]?.description);

  const decl = h.world.webUi();
  // 装订台：只声明一个面板。五个抽屉由台面把手条切换，宿主不再多出一排页签。
  // 原 13 个内部 id 也不对宿主声明，但 RPC 仍经 call 转发可达。
  assert.deepEqual(decl.panels?.map((panel) => panel.id), [DESK_PANEL_ID]);
  assert.equal(decl.panels?.[0]?.title, '装订台');
  for (const handle of DESK_HANDLE_SPECS) {
    assert.ok(decl.panels?.[0]?.description?.includes(handle.title), `${handle.title} 的去处写进说明`);
  }
  for (const internal of [
    AUTHORIZATION_PANEL,
    RECEIPTS_PANEL,
    PROACTIVE_PANEL,
    MEMORY_PANEL,
    SOCIAL_PANEL,
    EMOTION_PANEL,
    CORPUS_PANEL,
    HUMANIZER_PANEL,
    FFA_PAIRING_PANEL,
    PACK_UI_PANEL,
    STATE_PANEL,
    COLLECTIONS_PANEL,
    PACKS_PANEL,
  ]) {
    assert.ok(DESK_FORWARD_TABLE[internal] !== undefined, `${internal} 在转发允许表内`);
    assert.ok(!DESK_PANEL_IDS.includes(internal), `${internal} 不再声明给宿主`);
  }
  assert.deepEqual(
    await decl.invoke?.(DESK_PANEL_ID, 'call', [RECEIPTS_PANEL, 'state', []]),
    await decl.invoke?.(RECEIPTS_PANEL, 'state', []),
    '转发结果与直调逐字相同',
  );
  assert.equal(typeof decl.invoke, 'function', '授权与回执 RPC 经 webUi().invoke 提供');
  const envDoc = decl.promptDocs?.find((doc) => doc.role === 'envPrompt');
  assert.ok(envDoc);
  assert.equal(envDoc.key, 'worlds.humanlike-remake.envPrompt');
  assert.equal(readFileSync(envDoc.path, 'utf8'), readFileSync(join(PACKAGE_DIR, 'src', 'prompts', 'env.md'), 'utf8'));

  // 清单与 README 的工具面跟着真实工具面走，不留在两个工具的旧说法上（审查 L32）。
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    description: string;
  };
  const readme = readFileSync(join(PACKAGE_DIR, 'README.md'), 'utf8');
  for (const tool of tools) {
    assert.ok(manifest.description.includes(tool.name), `package.json description 要提到 ${tool.name}`);
    assert.ok(readme.includes(tool.name), `README 要提到 ${tool.name}`);
  }
  assert.ok(!readme.includes('两个工具'), 'README 不能再说模型只有两个工具');
});

test('包 UI 面板：文本经 invoke 回传；停用后旧按钮动作被服务端拒绝', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'card',
        enabledBy: 'card.enabled',
        reads: ['card.enabled'],
        inject: ['static_prefix'],
        tools: [],
        ui: 'ui/card.html',
        uiScript: 'ui/card.js',
      }),
    ],
    panelKeys: ['card.enabled'],
    moduleSwitches: { 'card.enabled': true },
    code: { 'ui/card.js': 'window.humanlike.action("module.info")' },
    ui: { 'ui/card.html': '<button id="go">go</button>' },
  });
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined);

  const identity = { packId: 'test-pack', version: '0.1.0', moduleId: 'card' };
  const list = (await invoke(PACK_UI_PANEL, 'list', [])) as {
    entries: Array<{ enabled: boolean; actions: Array<{ name: string }> }>;
  };
  assert.equal(list.entries.length, 1);
  assert.equal(list.entries[0]?.enabled, true);

  // 没有保存过选择时只显示静态内容。确认允许代码后才把脚本交给沙箱。
  const readCard = () => invoke(PACK_UI_PANEL, 'load', [identity]) as Promise<Record<string, unknown>>;
  const initial = await readCard();
  assert.equal(initial['html'], '<button id="go">go</button>');
  assert.equal(initial['script'], undefined);
  assert.deepEqual(initial['actions'], []);
  assert.deepEqual(list.entries[0]?.actions, []);
  const { pack } = await invoke(AUTHORIZATION_PANEL, 'isolation', []) as { pack: { id: string; hash: string } };
  const choose = (level: IsolationLevel) => invoke(AUTHORIZATION_PANEL, 'setIsolation', [
    { packId: pack.id, hash: pack.hash, level },
  ]);
  await choose('subprocess');
  const loaded = await readCard();
  assert.equal(loaded['html'], '<button id="go">go</button>');
  assert.equal(loaded['script'], 'window.humanlike.action("module.info")');
  assert.deepEqual(
    (loaded['actions'] as Array<{ name: string }>).map((item) => item.name),
    ['module.info', 'panel.read'],
  );

  const frame = { ...identity, packContentHash: loaded['packContentHash'] };
  assert.equal(frame.packContentHash, pack.hash);
  await assert.rejects(
    invoke(PACK_UI_PANEL, 'action', [{ ...identity, packContentHash: 'old', action: 'module.info' }]),
    /内容已变化/,
  );

  // 当前包、当前模块：动作执行。
  const info = (await invoke(PACK_UI_PANEL, 'action', [{ ...frame, action: 'module.info' }])) as Record<
    string,
    unknown
  >;
  assert.equal(info['moduleId'], 'card');

  // 旧包版本：拒绝（旧帧不能借新包执行）。
  await assert.rejects(
    invoke(PACK_UI_PANEL, 'action', [{ ...identity, version: '9.9.9', action: 'module.info' }]),
    /包已切换或升级/,
  );
  // 旧模块 id：拒绝。
  await assert.rejects(
    invoke(PACK_UI_PANEL, 'action', [{ ...identity, moduleId: 'ghost', action: 'module.info' }]),
    /不在当前包/,
  );
  // 授权确认不从桥走：即使包 UI 发来也拒绝。
  await assert.rejects(
    invoke(PACK_UI_PANEL, 'action', [{ ...identity, action: 'confirm' }]),
    /授权入口/,
  );

  // 阻断后旧帧不能继续读取。静态正文仍可见。
  await choose('block');
  const blocked = await readCard();
  assert.equal(blocked['script'], undefined);
  assert.equal(blocked['html'], initial['html']);
  await assert.rejects(invoke(PACK_UI_PANEL, 'action', [{ ...frame, action: 'module.info' }]), /隔离级别/);

  // 页面开着时停用模块：旧帧的同一个动作被 #50 的停用判据拒绝。
  await invoke(AUTHORIZATION_PANEL, 'setModule', [{ key: 'card.enabled', enabled: false }]);
  await assert.rejects(
    invoke(PACK_UI_PANEL, 'action', [{ ...frame, action: 'module.info' }]),
    /模块动作被拒绝：模块 card 已停用/,
  );
  await assert.rejects(invoke(PACK_UI_PANEL, 'load', [identity]), /模块动作被拒绝/);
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
  assert.match(text, /待授权/);
  assert.match(text, /second\/lookup_second.*A 级：需在面板授予会话范围/, '未授权工具明确标为待授权');
  assert.doesNotMatch(text, /turn_tool/, '不可评估的模块不列工具');
  assert.match(text, /turn-only：未挂载/, '不可评估的模块要说明原因');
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

  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const control = await callExec(h.world, { ...baseExec, operationId: 'op-ok' });
  assert.equal(isFailed(control), false, textOf(control));
  assert.match(textOf(control), /本地词典/);
});

test('直接 exec 与先 list 再 exec 结果一致；同一 operationId 返回同一回执', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const direct = await callExec(h.world, { ...baseExec, operationId: 'op-a' });
  const listed = await callList(h.world);
  assert.match(textOf(listed), /lookup\/lookup_local/);
  const afterList = await callExec(h.world, { ...baseExec, operationId: 'op-b' });
  assert.equal(textOf(direct), textOf(afterList));

  const readsBefore = h.host.storeReads();
  const repeated = await callExec(h.world, { ...baseExec, operationId: 'op-a' });
  assert.equal(textOf(repeated), textOf(direct));
  assert.equal(h.host.storeReads(), readsBefore, '重复 operationId 不应再次执行实现');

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
    ['id: test-pack', "version: '0.1.0'", 'schemaVersion: 2', 'hostApi: 6', 'modules: [modules/lookup/module.yaml]', ''].join('\n'),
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

test('重复提示词合并后仍进静态前缀：通道按计划判，不看清单 inject（审查 M60）', async (t) => {
  const shared = '共用正文：先听人说完。\n';
  const h = await harness(t, {
    modules: [
      // 高优先级的 A 只声明 turn_event；低优先级的 B 声明 static_prefix。
      // 计划把 B 的通道并进 A 并跳过 B：前缀不能因此丢掉共用正文。
      defaultModule({
        id: 'a',
        inject: ['turn_event'],
        priority: 20,
        tools: [],
        promptPath: 'modules/shared.md',
        prompt: shared,
      }),
      defaultModule({
        id: 'b',
        inject: ['static_prefix'],
        priority: 10,
        tools: [],
        promptPath: 'modules/shared.md',
        prompt: shared,
      }),
    ],
  });
  const prefix = h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';
  assert.match(prefix, /共用正文：先听人说完。/, prefix);
});

test('回执去重键不是原话的裸散列：拿 receipts.json 猜不出正文（审查 M46）', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-keyed' });
  assert.equal(isFailed(outcome), false, textOf(outcome));

  const raw = readFileSync(h.receiptsPath, 'utf8');
  assert.equal(raw.includes('legacyDedupeKey'), false, '裸散列只能比对，不能落盘');
  const file = JSON.parse(raw) as {
    receipts: {
      sessionId: string;
      operationId: string;
      dedupeKey: string;
      tool: { pack: { id: string; version: string }; moduleId: string; toolId: string };
    }[];
  };
  const receipt = file.receipts.find((item) => item.operationId === 'op-keyed');
  assert.ok(receipt);
  // 攻击者手里有 receipts.json 的身份字段，只差正文：按同一套拼法算裸散列。
  const body = stableJson([
    receipt.tool.pack.id,
    receipt.tool.pack.version,
    receipt.tool.moduleId,
    receipt.tool.toolId,
    receipt.sessionId,
    baseExec.args,
  ]);
  const bare = createHash('sha256').update(body).digest('hex');
  assert.notEqual(receipt.dedupeKey, bare, '去重键不能是正文的裸散列');
  assert.equal(raw.includes(bare), false, '文件里任何位置都不该出现裸散列');
  assert.match(receipt.dedupeKey, /^[0-9a-f]{64}$/);
});

test('静态前缀按计划顺序排模块，不按清单声明顺序（审查 M60）', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'z', inject: ['static_prefix'], priority: 5, tools: [], prompt: 'ZZZ 低优先级\n' }),
      defaultModule({ id: 'a', inject: ['static_prefix'], priority: 50, tools: [], prompt: 'AAA 高优先级\n' }),
    ],
  });
  const prefix = h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';
  assert.ok(prefix.includes('AAA 高优先级'), prefix);
  assert.ok(prefix.includes('ZZZ 低优先级'), prefix);
  assert.ok(prefix.indexOf('AAA 高优先级') < prefix.indexOf('ZZZ 低优先级'), `按计划顺序：${prefix}`);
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

test('当轮附注：零工具调用的一轮也拿到纯提示词模块正文', async (t) => {
  const h = await harness(t, { modules: purePromptPack() });
  assert.equal(h.host.pushed.length, 0);

  assert.equal(await h.host.renderNext(), null, '没有新来信时不投递');
  assert.equal(h.host.pushed.length, 0, '附注不推即时事件');

  await pushIncoming(h.host, '在吗？');
  const note = await h.host.renderNext();
  assert.equal(typeof note, 'string');
  assert.match(note as string, /口风提示：先听人说完，再答。/);
  assert.equal(h.host.pushed.length, 1, '只有那封来信被落库，附注本身不推即时事件');

  const next = h.host.deferred.at(-1);
  assert.equal(next?.spec.type, TURN_NOTE_TYPE);
  assert.equal(next?.trigger, 'piggyback', '附注只随轮投递，不单独唤醒模型');
});

test('当轮附注：没有新来信时 render 返回 null，不投递也不推即时事件', async (t) => {
  const h = await harness(t, { modules: purePromptPack() });
  const before = h.host.pushed.length;

  assert.equal(await h.host.renderNext(), null);
  assert.equal(h.host.pushed.length, before);
  const next = h.host.deferred.at(-1);
  assert.equal(next?.trigger, 'piggyback', '下一条附注仍只是 piggyback，留在队列里等下一轮');
});

test('当轮附注：多轮之后静态前缀哈希不变，只有附注内容变化', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'static', inject: ['static_prefix'], tools: [], prompt: '固定前缀正文。' }),
      ...purePromptPack(),
      defaultModule({
        id: 'speaker-only',
        when: ['speaker_known'],
        inject: ['turn_event'],
        tools: [],
        prompt: '已确认发言人时的附注。',
      }),
    ],
  });
  const prefix = (): string => h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '';
  const hash = (): string => createHash('sha256').update(prefix()).digest('hex');
  const before = hash();
  assert.match(prefix(), /固定前缀正文/);
  assert.doesNotMatch(prefix(), /口风提示|已确认发言人/);

  await pushIncoming(h.host, '第一封');
  const first = await h.host.renderNext();
  assert.equal(typeof first, 'string');
  assert.match(first as string, /口风提示/);
  assert.doesNotMatch(first as string, /已确认发言人/);
  assert.doesNotMatch(first as string, /固定前缀正文/);
  h.world.refresh();
  assert.equal(hash(), before, '第一轮之后前缀逐字节不变');

  await pushIncoming(h.host, '第二封', { meta: { senderId: 'u-1' } });
  const second = await h.host.renderNext();
  assert.match(second as string, /已确认发言人/);
  assert.notEqual(second, first, '事实变化只改附注');
  h.world.refresh();
  assert.equal(hash(), before, '第二轮之后前缀仍逐字节不变');
});

/* ── 到期待续话头随轮投递（#129）────────────────────────────────── */

const togetherDirOf = (dataDir: string): string =>
  join(dataDir, 'humanlike-remake', 'state', 'test-pack', 'together');

/** 直接落盘一份 threads 档（v4）：壳侧接线测试用，不走工具授权。 */
function writeThreads(dataDir: string, data: unknown): void {
  mkdirSync(togetherDirOf(dataDir), { recursive: true });
  writeFileSync(join(togetherDirOf(dataDir), 'threads.json'), JSON.stringify(data));
}

function readThreads(dataDir: string): {
  byScope: Record<string, { threads: Array<{ offeredVersion?: number; claim?: unknown }> }>;
} {
  return JSON.parse(readFileSync(join(togetherDirOf(dataDir), 'threads.json'), 'utf8')) as {
    byScope: Record<string, { threads: Array<{ offeredVersion?: number; claim?: unknown }> }>;
  };
}

const dueThreadFixture = (): unknown => ({
  version: 4,
  byScope: {
    [JSON.stringify(['sess-1', 'u-1'])]: {
      moments: [],
      threads: [
        { id: 't1', text: '周四一起去市场', followAfter: '2020-01-01T00:00:00.000Z', version: 1 },
      ],
      pauses: [],
    },
  },
  nextId: 2,
});

test('当轮附注：换发言人先来也看不到；到期待续话头对原发言人随轮提示一次，台账记已提示，下一轮不再提（#129）', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'together', inject: ['static_prefix'], tools: [], prompt: 'together 正文。' }),
    ],
  });
  writeThreads(h.dataDir, dueThreadFixture());

  // 换发言人：作用域隔离，u-2 的档里没有这条话头，不借别人的约定。
  // 这一轮必须放在 u-1 领取之前：u-1 已标已提示之后再来测换人就测不出回归了。
  const other = await ask(h.host, '我也在', { sessionKey: 'sess-1', meta: { senderId: 'u-2' } });
  assert.doesNotMatch(other ?? '', /待续话头/);
  assert.doesNotMatch(other ?? '', /周四一起去市场/);
  const before = readThreads(h.dataDir).byScope[JSON.stringify(['sess-1', 'u-1'])]!;
  assert.equal(before.threads[0]!.offeredVersion, undefined, '别人的轮次不标记 A 的话头');
  assert.equal(before.threads[0]!.claim, undefined, '别人的轮次不占 A 的领取位');

  const first = await ask(h.host, '在吗？', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  assert.match(first ?? '', /待续话头/);
  assert.match(first ?? '', /周四一起去市场/);

  // 台账：已提示版本落盘、领取占位已清。
  const scope = readThreads(h.dataDir).byScope[JSON.stringify(['sess-1', 'u-1'])]!;
  assert.equal(scope.threads[0]!.offeredVersion, 1);
  assert.equal(scope.threads[0]!.claim, undefined);

  // 同一约定版本最多提一次：下一轮不再提。
  const second = await ask(h.host, '接着聊', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  assert.doesNotMatch(second ?? '', /待续话头/);

  // 换发言人再来一轮也不提：A 的台账不因换人转移或清空。
  const after = await ask(h.host, '再问一次', { sessionKey: 'sess-1', meta: { senderId: 'u-2' } });
  assert.doesNotMatch(after ?? '', /周四一起去市场/);
});

test('当轮附注：工作场景来信不领取私下约定（与回忆同一作用域授权），普通轮次再投（#129）', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'together', inject: ['static_prefix'], tools: [], prompt: 'together 正文。' }),
    ],
  });
  writeThreads(h.dataDir, dueThreadFixture());

  // 工作/技术求助来信：当轮 triggers 带 scene_work → 作用域授权拒绝按人数据。
  const work = await ask(h.host, '帮我看一下这个报错堆栈', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  assert.doesNotMatch(work ?? '', /待续话头/);
  assert.doesNotMatch(work ?? '', /周四一起去市场/);
  const scope = readThreads(h.dataDir).byScope[JSON.stringify(['sess-1', 'u-1'])]!;
  assert.equal(scope.threads[0]!.offeredVersion, undefined, '被拒不标记');
  assert.equal(scope.threads[0]!.claim, undefined, '被拒不占位');

  // 符合条件的下一轮（普通来信）照常投出这一次。
  const normal = await ask(h.host, '在吗？', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  assert.match(normal ?? '', /待续话头/);
  assert.match(normal ?? '', /周四一起去市场/);
  assert.equal(
    readThreads(h.dataDir).byScope[JSON.stringify(['sess-1', 'u-1'])]!.threads[0]!.offeredVersion,
    1,
  );
});

test('当轮附注：两类暂停互不混淆——暂停挡、闸拒挡、闸开仍暂停仍不提、恢复后闸开放行（#129）', async (t) => {
  let gateReason: string | undefined = '宿主暂停中';
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'together', inject: ['static_prefix'], tools: [], prompt: 'together 正文。' }),
    ],
    dueThreadGate: () => gateReason,
  });
  const key = JSON.stringify(['sess-1', 'u-1']);
  const pausedFixture = {
    version: 4,
    byScope: {
      [key]: {
        moments: [],
        threads: [
          { id: 't1', text: '周四一起去市场', followAfter: '2020-01-01T00:00:00.000Z', version: 1 },
        ],
        pauses: [{ topic: '市场', at: '2020-01-01T00:00:00.000Z' }],
      },
    },
    nextId: 2,
  };
  writeThreads(h.dataDir, pausedFixture);
  const threadOf = () => readThreads(h.dataDir).byScope[key]!.threads[0]!;
  const askU1 = (text: string) => ask(h.host, text, { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });

  // 1. 话题暂停 + 宿主闸拒绝 → 不提示不标记不占位。
  const both = await askU1('在吗？');
  assert.doesNotMatch(both ?? '', /待续话头/);
  assert.equal(threadOf().offeredVersion, undefined);
  assert.equal(threadOf().claim, undefined);

  // 2. 闸打开、话题仍暂停 → 仍然不提（解除宿主暂停不清除话题暂停）。
  gateReason = undefined;
  const gateOpen = await askU1('闸开了吗？');
  assert.doesNotMatch(gateOpen ?? '', /待续话头/);
  assert.equal(threadOf().offeredVersion, undefined, '闸开仍暂停：不标记');
  assert.equal(threadOf().claim, undefined, '闸开仍暂停：不占位');

  // 3. 恢复话题但宿主闸再次拒绝 → 仍然不提（恢复话题不绕过宿主暂停）。
  writeThreads(h.dataDir, {
    ...pausedFixture,
    byScope: {
      [key]: {
        ...pausedFixture.byScope[key],
        pauses: [{ topic: '市场', at: '2020-01-01T00:00:00.000Z', released: true }],
      },
    },
  });
  gateReason = '宿主暂停中';
  const hostPaused = await askU1('恢复了吗？');
  assert.doesNotMatch(hostPaused ?? '', /待续话头/);
  assert.equal(threadOf().offeredVersion, undefined, '宿主闸仍拒：不标记');

  // 4. 两类暂停都解除 → 提示这一次并落已提示。
  gateReason = undefined;
  const open = await askU1('在吗？');
  assert.match(open ?? '', /待续话头/);
  assert.match(open ?? '', /周四一起去市场/);
  assert.equal(threadOf().offeredVersion, 1);
  assert.equal(threadOf().claim, undefined);
});

test('当轮附注：标记写盘失败（失去写权）就不投；恢复写权且占位过期后可复领（#129）', async (t) => {
  let armed = false;
  let writeGuards = 0;
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'together', inject: ['static_prefix'], tools: [], prompt: 'together 正文。' }),
    ],
    readLegacyGate: (botDir, phase) => {
      if (armed && phase === 'implementation-write') {
        writeGuards += 1;
        // 第 1 次是领取占位写；第 2 次是标记已提示写：此刻失去写权 → 标记写盘失败。
        if (writeGuards === 2) writeLegacyEnabled(botDir, true);
      }
      return readLegacyEnableGate(botDir);
    },
  });
  writeThreads(h.dataDir, dueThreadFixture());
  const key = JSON.stringify(['sess-1', 'u-1']);
  const threadOf = () => readThreads(h.dataDir).byScope[key]!.threads[0]!;

  armed = true;
  const blocked = await ask(h.host, '在吗？', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  armed = false;
  assert.doesNotMatch(blocked ?? '', /待续话头/, '标记失败就不投递');
  assert.ok(threadOf().claim, '领取占位已落盘（第 1 次写成功）');
  assert.equal(threadOf().offeredVersion, undefined, '已提示没有落盘');

  // 恢复写权；把占位时刻改成早已过期，模拟崩溃窗口后复领。
  writeLegacyEnabled(h.botDir, false);
  h.world.refresh();
  const recovered = JSON.parse(JSON.stringify(readThreads(h.dataDir))) as ReturnType<typeof readThreads>;
  (recovered.byScope[key]!.threads[0] as unknown as { claim?: { at: string } }).claim = {
    at: '2020-01-01T00:00:00.000Z',
  };
  writeThreads(h.dataDir, recovered);

  const again = await ask(h.host, '在吗？', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  assert.match(again ?? '', /待续话头/, '占位过期且写权恢复后可复领并投出');
  assert.equal(threadOf().offeredVersion, 1, '这次标记成功');
  assert.equal(threadOf().claim, undefined, '占位已清');
});

test('当轮附注：together 模块未挂载时不扫描话头（#129）', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'static', inject: ['static_prefix'], tools: [], prompt: '别的模块正文。' }),
    ],
  });
  writeThreads(h.dataDir, dueThreadFixture());

  const note = await ask(h.host, '在吗？', { sessionKey: 'sess-1', meta: { senderId: 'u-1' } });
  assert.doesNotMatch(note ?? '', /待续话头/);
  const scope = readThreads(h.dataDir).byScope[JSON.stringify(['sess-1', 'u-1'])]!;
  assert.equal(scope.threads[0]!.offeredVersion, undefined, '未挂载不领取也不标记');
});

test('回执通道：tool_receipt 模块正文只在 exec 回执里按需返回', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'lookup',
        inject: ['tool_receipt'],
        prompt: '详细查词说明：只查当前会话。',
        tools: [{ id: 'lookup_local' }],
      }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });

  assert.doesNotMatch(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '', /详细查词说明/);

  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  const note = await h.host.renderNext();
  assert.doesNotMatch(note ?? '', /详细查词说明/);

  const listed = textOf(await callList(h.world));
  assert.doesNotMatch(listed, /详细查词说明/, 'list 只是目录，不给详细内容');

  const outcome = await callExec(h.world, baseExec);
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /详细查词说明/, '回执按需带出模块正文');
  assert.match(textOf(outcome), /本地词典/, '实现结果也在回执里');
});

test('纯提示词模块只声明 tool_receipt 时壳不挂载（共享校验器已拒绝）', async (t) => {
  const h = await harness(t, {
    modules: [defaultModule({ id: 'bad', inject: ['tool_receipt'], tools: [], prompt: '没有工具的纯提示词。' })],
  });

  const lamp = h.world.webUi().lamps?.find((item) => item.label === '包');
  assert.equal(lamp?.state, 'error');
  assert.match(lamp?.hint ?? '', /校验失败/);
  assert.equal(h.world.envPromptVars(), null, '不挂载就没有静态前缀');

  const loaded = loadPack({ dataDir: h.dataDir, packsRoot: '', activePack: 'test-pack' });
  assert.equal(loaded.ok, false);
  if (!loaded.ok) assert.ok(loaded.issues.some((issue) => issue.code === 'E_INJECT_SHAPE'));

  await pushIncoming(h.host, '新来信');
  assert.equal(await h.host.renderNext(), null, '不挂载就不进当轮附注');

  const listed = textOf(await callList(h.world));
  assert.match(listed, /未挂载任何包/);
});

test('双写权三态：配置缺失/坏 JSON/形状不对 → unknown；只有段缺失才 disabled', (t) => {
  const cases: Array<{ name: string; text?: string; state: 'enabled' | 'disabled' | 'unknown' }> = [
    { name: '配置文件缺失', state: 'unknown' },
    { name: 'JSON 不可解析', text: '{', state: 'unknown' },
    { name: '顶层不是对象', text: 'null', state: 'unknown' },
    { name: 'worlds 段缺失', text: '{}', state: 'disabled' },
    { name: 'worlds.humanlike 段缺失', text: JSON.stringify({ worlds: {} }), state: 'disabled' },
    // worlds 存在但形状不对：读不到启用位，必须 fail-closed，不能当成「旧世界没配置」。
    { name: 'worlds 是字符串', text: JSON.stringify({ worlds: 'x' }), state: 'unknown' },
    { name: 'worlds 是数组', text: JSON.stringify({ worlds: [] }), state: 'unknown' },
    { name: 'worlds 是 null', text: JSON.stringify({ worlds: null }), state: 'unknown' },
    { name: 'worlds.humanlike 是布尔', text: JSON.stringify({ worlds: { humanlike: true } }), state: 'unknown' },
    { name: 'worlds.humanlike 是 null', text: JSON.stringify({ worlds: { humanlike: null } }), state: 'unknown' },
    { name: 'worlds.humanlike 是数组', text: JSON.stringify({ worlds: { humanlike: [] } }), state: 'unknown' },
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
  assert.throws(() => HUMANLIKE_REMAKE.preflight?.(preflightContext(unknown.botDir)), /fail-closed/);

  const busy = await harness(t, { legacyEnabled: true, start: false });
  await assert.rejects(() => busy.world.start(busy.host), /旧世界人味正在运行/);
  assert.throws(
    () => HUMANLIKE_REMAKE.preflight?.(preflightContext(busy.botDir)),
    /旧世界人味正在运行/,
  );

  const free = await harness(t, { configText: '{}' });
  assert.equal(readLegacyEnableGate(free.botDir).state, 'disabled');
  assert.doesNotThrow(() => HUMANLIKE_REMAKE.preflight?.(preflightContext(free.botDir)));
});

test('双写权：运行中旧世界被启用后 list 与 exec 都停用', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  writeFileSync(
    join(h.botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: true } } }),
  );

  const outcome = await callExec(h.world, baseExec);
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /旧世界人味正在运行/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);

  const listed = textOf(await callList(h.world));
  assert.match(listed, /当前没有可用能力/);
  assert.doesNotMatch(listed, /lookup\/lookup_local/);
});

test('写权顺序一：旧世界先启用 → preflight/start 拒绝，文案给持有者与切换方式，面板显示旧世界', async (t) => {
  const h = await harness(t, { legacyEnabled: true, start: false });

  await assert.rejects(
    () => h.world.start(h.host),
    (error: Error) => {
      assert.match(error.message, /旧世界人味正在运行/);
      assert.match(error.message, /当前写权由旧世界持有/);
      assert.match(error.message, /先停用旧世界/);
      return true;
    },
  );
  assert.throws(
    () => HUMANLIKE_REMAKE.preflight?.(preflightContext(h.botDir)),
    /旧世界人味正在运行.*先停用旧世界/,
  );

  const decl = h.world.webUi();
  const lamp = decl.lamps?.find((item) => item.label === '写权');
  assert.equal(lamp?.state, 'offline');
  assert.match(lamp?.hint ?? '', /当前持有者：旧世界/);
  assert.match(lamp?.hint ?? '', /先停用旧世界/);
  assert.equal(decl.badges?.find((item) => item.label === '写权')?.value, '旧世界');
});

test('写权顺序二：重制版先启用、旧世界后启用 → 下一轮转只读：list/exec 无数据、不推附注、面板显示原因', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const before = await callExec(h.world, { ...baseExec, operationId: 'op-before' });
  assert.equal(isFailed(before), false, textOf(before));
  assert.match(textOf(before), /本地词典/);

  // 旧世界后被启用：定时复查（refresh）或下一次调用都会复读到。
  writeLegacyEnabled(h.botDir, true);
  h.world.refresh();

  const listed = textOf(await callList(h.world));
  assert.match(listed, /只读/);
  assert.doesNotMatch(listed, /lookup\/lookup_local/, '只读时 list 不再返回能力数据');
  assert.doesNotMatch(listed, /test-pack|0\.1\.0/, '只读时 list 不回显包 id 与版本');

  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-after' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /旧世界人味正在运行/);
  assert.doesNotMatch(textOf(outcome), /本地词典/, '只读时 exec 不返回数据');
  assert.doesNotMatch(textOf(outcome), /test-pack|0\.1\.0/, '只读时 exec 不回显包 id 与版本');

  // 不再推送事件：队列里的下一条附注渲染成 null，不产生任何事件。
  const pushedBefore = h.host.pushed.length;
  assert.equal(await h.host.renderNext(), null);
  assert.equal(h.host.pushed.length, pushedBefore, '只读时不推送事件');

  const decl = h.world.webUi();
  const lamp = decl.lamps?.find((item) => item.label === '写权');
  assert.equal(lamp?.state, 'offline');
  assert.match(lamp?.hint ?? '', /当前持有者：旧世界/);
  assert.match(lamp?.hint ?? '', /只读/);
});

test('只读入口顺序与 list 一致：写权先于会话与包，不回显包 id/版本/挂载原因', async (t) => {
  // 包未启用、会话也缺失，但还是先报只读：不泄露包状态。
  const h = await harness(t, { legacyEnabled: true, start: false, activePack: '' });

  const exec = await callExec(h.world, baseExec, '');
  assert.ok(isFailed(exec));
  assert.match(textOf(exec), /旧世界人味正在运行/);
  assert.doesNotMatch(textOf(exec), /包未挂载|没有启用任何包|test-pack|0\.1\.0/);

  const listed = textOf(await callList(h.world, ''));
  assert.match(listed, /只读/);
  assert.doesNotMatch(listed, /会话|未挂载任何包|test-pack|0\.1\.0/);
});

test('只读时停注入、停推附注且不推进游标；旧世界停用后恢复可写', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'static', inject: ['static_prefix'], tools: [], prompt: '固定前缀正文。' }),
      ...purePromptPack(),
    ],
  });
  assert.notEqual(h.world.envPromptVars(), null, '可写时注入静态前缀');
  assert.equal(await h.host.renderNext(), null, '先消耗无来信的那一项');

  writeLegacyEnabled(h.botDir, true);
  h.world.refresh();
  assert.equal(h.world.envPromptVars(), null, '只读时不再注入静态前缀');

  const queriesBefore = h.host.rangeQueries.length;
  await pushIncoming(h.host, '只读时的新来信');
  assert.equal(await h.host.renderNext(), null, '只读时不产生附注');
  assert.equal(h.host.rangeQueries.length, queriesBefore, '只读时连事件库都不读，游标不前进');

  // 旧世界停用：下一次复查恢复可写，同一封来信仍会投递（证明游标没被推进）。
  writeLegacyEnabled(h.botDir, false);
  h.world.refresh();
  assert.notEqual(h.world.envPromptVars(), null, '恢复可写后重新注入');
  assert.match((await h.host.renderNext()) ?? '', /口风提示/);
  assert.match(textOf(await callList(h.world)), /voice/);
});

test('写权面板映射：三种持有者的灯与徽标文案固定，不出现 undefined', async (t) => {
  const cases: Array<{
    name: string;
    options: HarnessOptions;
    holder: string;
    lampState: 'online' | 'offline' | 'error';
    badge: string;
  }> = [
    { name: '重制版', options: {}, holder: '重制版', lampState: 'online', badge: '重制版' },
    {
      name: '旧世界',
      options: { legacyEnabled: true, start: false },
      holder: '旧世界',
      lampState: 'offline',
      badge: '旧世界',
    },
    { name: '未知', options: { configText: '{', start: false }, holder: '未知', lampState: 'error', badge: '未知' },
  ];

  for (const item of cases) {
    const h = await harness(t, item.options);
    const decl = h.world.webUi();
    const lamp = decl.lamps?.find((entry) => entry.label === '写权');
    assert.equal(lamp?.state, item.lampState, item.name);
    assert.match(lamp?.hint ?? '', new RegExp(`当前持有者：${item.holder}`), item.name);
    assert.doesNotMatch(lamp?.hint ?? '', /undefined/, item.name);
    assert.equal(decl.badges?.find((entry) => entry.label === '写权')?.value, item.badge, item.name);
  }
});

test('写权切换瞬间的在途写：副作用只发生一次，以结果未知中止；回执落 unknown，同 id 重试只回人工核对', async (t) => {
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    // 实现已经执行、成功回执即将落盘时翻转：这是最后一个写点。
    readLegacyGate: (botDir, phase) => {
      if (phase === 'before-final-receipt') writeLegacyEnabled(botDir, true);
      return readLegacyEnableGate(botDir);
    },
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const readsBefore = h.host.storeReads();
  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-inflight' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /结果未知/);
  assert.match(textOf(outcome), /不重试/);
  assert.doesNotMatch(textOf(outcome), /找到「蓝灯」/);
  assert.equal(h.host.storeReads(), readsBefore + 1, '副作用只发生一次，没有重试');
  const receiptFile = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<{ operationId: string; status: string }>;
  };
  const record = receiptFile.receipts.find((item) => item.operationId === 'op-inflight');
  assert.equal(record?.status, 'unknown', '失去写权时持久化的是 unknown，不是停在 running');

  // 恢复可写后同一 operationId 重试：命中 unknown，只回人工核对，不再次执行。
  writeLegacyEnabled(h.botDir, false);
  h.world.refresh();
  const retry = await callExec(h.world, { ...baseExec, operationId: 'op-inflight' });
  assert.ok(isFailed(retry));
  assert.match(textOf(retry), /结果未知/);
  assert.match(textOf(retry), /人工核对/);
  assert.equal(h.host.storeReads(), readsBefore + 1, '重试不再次执行副作用');

  // 同一内容换个新 operationId：去重键命中未知回执，同样拒绝，不重发。
  const otherId = await callExec(h.world, { ...baseExec, operationId: 'op-inflight-other' });
  assert.ok(isFailed(otherId));
  assert.match(textOf(otherId), /不会重新执行/);
  assert.equal(h.host.storeReads(), readsBefore + 1, '换 id 也不重发同一内容的副作用');

  const conflict = await callExec(h.world, {
    ...baseExec,
    operationId: 'op-inflight',
    args: { term: '别的' },
  });
  assert.ok(isFailed(conflict));
  assert.match(textOf(conflict), /去重键不同/);
});

test('未知回执跨重启仍然生效：新实例读回 unknown，同一 operationId 不重发副作用', async (t) => {
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    readLegacyGate: (botDir, phase) => {
      if (phase === 'before-final-receipt') writeLegacyEnabled(botDir, true);
      return readLegacyEnableGate(botDir);
    },
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const first = await callExec(h.world, { ...baseExec, operationId: 'op-restart' });
  assert.ok(isFailed(first), textOf(first));
  assert.match(textOf(first), /结果未知/);
  const reads = h.host.storeReads();

  // 模拟重启：旧世界停用、停掉当前 World，在同一数据目录上新建一个实例。
  writeLegacyEnabled(h.botDir, false);
  await h.world.stop();
  const second = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  t.after(async () => second.stop());
  await second.start(h.host);

  const again = await callExec(second, { ...baseExec, operationId: 'op-restart' });
  assert.ok(isFailed(again), textOf(again));
  assert.match(textOf(again), /结果未知/);
  assert.match(textOf(again), /人工核对/);
  assert.equal(h.host.storeReads(), reads, '重启后的实例也不重发副作用');
});

test('写权切换在检查通过之后、实现调用之前：中止且不执行副作用，回执记确定失败', async (t) => {
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    readLegacyGate: (botDir, phase) => {
      if (phase === 'before-implementation') writeLegacyEnabled(botDir, true);
      return readLegacyEnableGate(botDir);
    },
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const readsBefore = h.host.storeReads();
  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-pre' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /旧世界人味正在运行/);
  assert.equal(h.host.storeReads(), readsBefore, '调用前发现写权转走，不执行副作用');
  const receiptFile = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<{ operationId: string; status: string }>;
  };
  assert.equal(
    receiptFile.receipts.find((item) => item.operationId === 'op-pre')?.status,
    'failed',
    '没有副作用：回执是确定失败，不是未完成',
  );
});

test('复读阶段：一次成功 exec 覆盖入口、执行中回执、实现前与最终回执四个写点', async (t) => {
  const seen: WritePhase[] = [];
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    readLegacyGate: (botDir, phase) => {
      seen.push(phase);
      return readLegacyEnableGate(botDir);
    },
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  seen.length = 0;
  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-phases' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  for (const phase of [
    'entry',
    'before-running-receipt',
    'before-implementation',
    'before-final-receipt',
  ] as const) {
    assert.ok(seen.includes(phase), `缺少复读阶段 ${phase}，实际：${seen.join(', ')}`);
  }
});

test('在途写的另一侧：最后一次复读通过后写权才翻转，事务带回执完成', async (t) => {
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    readLegacyGate: (botDir, phase) => {
      // 先按当时的状态判定；判定返回可写之后、回执落盘之前才翻转。
      const gate = readLegacyEnableGate(botDir);
      if (phase === 'before-final-receipt') writeLegacyEnabled(botDir, true);
      return gate;
    },
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const readsBefore = h.host.storeReads();
  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-complete' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.equal(h.host.storeReads(), readsBefore + 1);
  const receiptFile = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<{ operationId: string; text: string }>;
  };
  assert.equal(receiptFile.receipts.at(-1)?.operationId, 'op-complete', '已通过最后写点的操作带回执完成');

  // 旧世界停用后同一 operationId 命中回执，不重执行。
  writeLegacyEnabled(h.botDir, false);
  h.world.refresh();
  const again = await callExec(h.world, { ...baseExec, operationId: 'op-complete' });
  assert.equal(textOf(again), textOf(outcome));
  assert.equal(h.host.storeReads(), readsBefore + 1, '回执命中不重执行');
});

test('写权面板：可写显示重制版与切换方式；未知显示原因并拒绝写', async (t) => {
  const free = await harness(t, {});
  const freeLamp = free.world.webUi().lamps?.find((item) => item.label === '写权');
  assert.equal(freeLamp?.state, 'online');
  assert.match(freeLamp?.hint ?? '', /当前持有者：重制版/);
  assert.match(freeLamp?.hint ?? '', /切换方式/);
  assert.equal(free.world.webUi().badges?.find((item) => item.label === '写权')?.value, '重制版');

  const unknown = await harness(t, { configText: '{', start: false });
  const unknownLamp = unknown.world.webUi().lamps?.find((item) => item.label === '写权');
  assert.equal(unknownLamp?.state, 'error');
  assert.match(unknownLamp?.hint ?? '', /当前持有者：未知/);
  assert.match(unknownLamp?.hint ?? '', /fail-closed/);
  assert.equal(unknown.world.webUi().badges?.find((item) => item.label === '写权')?.value, '未知');
  assert.match(textOf(await callList(unknown.world)), /只读/);
});

test('授权台账写也过写权闸：守卫拒绝时不落盘', (t) => {
  const dir = tempDir('humanlike-ledger-gate-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const parts = {
    tool: { pack: { id: 'p', version: '0.1.0' }, toolId: 'tool' },
    scope: sessionScope('s1'),
    level: 'A' as const,
  };

  const blocked = new AuthorizationLedger(path, () => '旧世界人味正在运行（测试守卫）');
  assert.throws(() => blocked.grant(parts), /写授权台账被拒/);
  assert.equal(existsSync(path), false, '守卫拒绝时台账不落盘');

  const free = new AuthorizationLedger(path, () => undefined);
  free.grant(parts);
  assert.equal(existsSync(path), true);
});

test('授权台账 revoke 也过写权闸：守卫拒绝时不落盘、文件不变', (t) => {
  const dir = tempDir('humanlike-ledger-revoke-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const parts = {
    tool: { pack: { id: 'p', version: '0.1.0' }, toolId: 'tool' },
    scope: sessionScope('s1'),
    level: 'A' as const,
  };

  const free = new AuthorizationLedger(path, () => undefined);
  const grant = free.grant(parts);
  const before = readFileSync(path, 'utf8');

  const blocked = new AuthorizationLedger(path, () => '旧世界人味正在运行（测试守卫）');
  assert.throws(() => blocked.revoke(grant.key), /写授权台账被拒/);
  assert.equal(readFileSync(path, 'utf8'), before, '守卫拒绝时文件不变');

  free.revoke(grant.key);
  assert.equal(
    (JSON.parse(readFileSync(path, 'utf8')) as { authorizedTools: unknown[] }).authorizedTools.length,
    0,
  );
});

test('世界把写权守卫接到授权台账：只读时 grant 被拒（运行级）', async (t) => {
  const h = await harness(t, {});
  // 测试缝：台账是 World 的私有字段，运行时仍可达；这里验证 World 真的把守卫传进去了。
  const ledger = (h.world as unknown as { ledger: AuthorizationLedger }).ledger;
  const parts = {
    tool: { pack: { id: 'test-pack', version: '0.1.0' }, toolId: 'lookup_local' },
    scope: sessionScope('sess-1'),
    level: 'A' as const,
  };

  writeLegacyEnabled(h.botDir, true);
  assert.throws(() => ledger.grant(parts), /写授权台账被拒/);
  assert.equal(existsSync(h.settingsPath), false, '只读时台账不落盘');

  writeLegacyEnabled(h.botDir, false);
  ledger.grant(parts);
  assert.equal(existsSync(h.settingsPath), true, '恢复可写后台账可写');
});

test('AuthorizationLedger：A 级授权持久化、过期、范围不匹配与读入 TTL 上限都失效', (t) => {
  const dir = tempDir('humanlike-ledger-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const ledger = new AuthorizationLedger(path, () => undefined);
  const parts = {
    tool: { pack: { id: 'p', version: '0.1.0' }, toolId: 'tool' },
    scope: sessionScope('s1'),
    level: 'A' as const,
  };

  assert.equal(ledger.isAuthorized(parts), false, '空台账不授权');
  ledger.grant(parts, new Date('2026-01-01T00:00:00Z'), 60_000);
  assert.equal(ledger.isAuthorized(parts, new Date('2026-01-01T00:00:30Z')), true);
  assert.equal(ledger.isAuthorized(parts, new Date('2026-01-01T00:02:00Z')), false, '过期失效');
  assert.equal(
    ledger.isAuthorized({ ...parts, scope: sessionScope('s2') }, new Date('2026-01-01T00:00:30Z')),
    false,
    '范围不匹配失效',
  );

  const reloaded = new AuthorizationLedger(path, () => undefined);
  assert.equal(reloaded.isAuthorized(parts, new Date('2026-01-01T00:00:30Z')), true, '写入文件后可重读');
});

test('AuthorizationLedger：读入的 expiresAt 超过 now+24h 一律失效，不被反复读取续期', (t) => {
  const dir = tempDir('humanlike-ledger-ttl-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const now = new Date();
  const grant = (toolId: string, hours: number) =>
    seedGrant({
      packId: 'p',
      toolId,
      scope: sessionScope('s1'),
      level: 'A',
      grantedAt: now,
      expiresAt: new Date(now.getTime() + hours * 60 * 60 * 1000),
    });
  writeFileSync(
    path,
    JSON.stringify({ version: 1, authorizedTools: [grant('ok', 1), grant('too-long', 48)] }),
  );

  const ledger = new AuthorizationLedger(path, () => undefined);
  const parts = (toolId: string) => ({
    tool: { pack: { id: 'p', version: '0.1.0' }, toolId },
    scope: sessionScope('s1'),
    level: 'A' as const,
  });
  assert.equal(ledger.isAuthorized(parts('ok'), now), true);
  assert.equal(ledger.isAuthorized(parts('too-long'), now), false);
});

test('回执按会话分区：不同会话复用同一 operationId 不互相占位', async (t) => {
  const h = await harness(t, {
    grants: [
      { toolId: 'lookup_local', scope: sessionScope('sess-1') },
      { toolId: 'lookup_local', scope: sessionScope('sess-2') },
    ],
  });

  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-2', sessionKey: 'sess-2' });
  await h.host.renderNext();
  const readsBefore = h.host.storeReads();
  const first = await callExec(h.world, { ...baseExec, operationId: 'op-shared' }, 'sess-1');
  assert.equal(isFailed(first), false, textOf(first));
  assert.equal(h.host.storeReads(), readsBefore + 1);

  const second = await callExec(h.world, { ...baseExec, operationId: 'op-shared' }, 'sess-2');
  assert.equal(isFailed(second), false, textOf(second));
  assert.equal(h.host.storeReads(), readsBefore + 2, '同一 operationId 在另一个会话应重新执行');

  const repeat = await callExec(h.world, { ...baseExec, operationId: 'op-shared' }, 'sess-1');
  assert.equal(textOf(repeat), textOf(first));
  assert.equal(h.host.storeReads(), readsBefore + 2, '本会话重复调用才走回执');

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
    assert.equal(h.host.storeReads(), 0, '无法确认是否重复时不应执行实现');
  }
});

test('并发重复投递同一 operationId：只执行一次，两次拿到同一结果', async (t) => {
  const gate = deferred<void>();
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      await gate.promise;
      return { text: '慢成功' };
    }),
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const first = callExec(h.world, { ...baseExec, operationId: 'op-concurrent' });
  const second = callExec(h.world, { ...baseExec, operationId: 'op-concurrent' });
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(runs, 1, '同一 operationId 只执行一次');
  assert.match(textOf(a), /慢成功/);
  assert.match(textOf(b), /慢成功/);
});

test('超时后先查回执：再次投递命中已记录结果，不重执行；已中止的投递不重放旧结果', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const first = await callExec(h.world, { ...baseExec, operationId: 'op-timeout-hit' });
  assert.equal(isFailed(first), false, textOf(first));
  const reads = h.host.storeReads();

  // 超时/放弃后同一 operationId 再投递（新的调用）：先查回执，命中就原样返回，不再执行。
  const replay = await callExec(h.world, { ...baseExec, operationId: 'op-timeout-hit' });
  assert.equal(textOf(replay), textOf(first));
  assert.equal(h.host.storeReads(), reads, '回执命中不重执行');

  // 已中止的投递不重放：中止检查先于回执重放，不假装这次完成了旧操作。
  const controller = new AbortController();
  controller.abort();
  const aborted = await callExec(h.world, { ...baseExec, operationId: 'op-timeout-hit' }, 'sess-1', {
    signal: controller.signal,
  });
  assert.ok(isFailed(aborted), textOf(aborted));
  assert.match(textOf(aborted), /中止/);
  assert.doesNotMatch(textOf(aborted), /本地词典/);
  assert.equal(h.host.storeReads(), reads);
});

test('撤销授权后不返回旧成功结果：回执重放排在授权检查之后', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const first = await callExec(h.world, { ...baseExec, operationId: 'op-revoked' });
  assert.equal(isFailed(first), false, textOf(first));
  assert.match(textOf(first), /本地词典/);

  // 撤销走面板 RPC（外部手改设置文件会被台账完整性拒绝）。
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const grants = (await invoke(AUTHORIZATION_PANEL, 'grants', [])) as Array<{ key: string }>;
  for (const grant of grants) await invoke(AUTHORIZATION_PANEL, 'revoke', [grant.key]);
  h.world.refresh();
  const again = await callExec(h.world, { ...baseExec, operationId: 'op-revoked' });
  assert.ok(isFailed(again), textOf(again));
  assert.doesNotMatch(textOf(again), /本地词典/, '撤销授权后不得返回旧结果');
  assert.match(textOf(again), /未授权|已登记请求/);
});

test('同一内容换新 operationId：命中已有成功回执，不重执行', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const first = await callExec(h.world, { ...baseExec, operationId: 'op-content-1' });
  assert.equal(isFailed(first), false, textOf(first));
  const reads = h.host.storeReads();

  const second = await callExec(h.world, { ...baseExec, operationId: 'op-content-2' });
  assert.equal(textOf(second), textOf(first), '同内容直接复用回执');
  assert.equal(h.host.storeReads(), reads, '同一去重键不重执行');
});

test('确定失败可换新 operationId 重试；同一 id 只回失败记录', async (t) => {
  let calls = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new ImplementationArgError('term 不能为空');
      return { text: '执行成功' };
    }),
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const bad = await callExec(h.world, { ...baseExec, operationId: 'op-failed' });
  assert.ok(isFailed(bad), textOf(bad));
  assert.match(textOf(bad), /参数不合法/);
  const receiptFile = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<{ operationId: string; status: string }>;
  };
  assert.equal(receiptFile.receipts.find((item) => item.operationId === 'op-failed')?.status, 'failed');

  const reads = h.host.storeReads();
  const repeat = await callExec(h.world, { ...baseExec, operationId: 'op-failed' });
  assert.match(textOf(repeat), /确定失败/);
  assert.match(textOf(repeat), /重试/);
  assert.equal(h.host.storeReads(), reads, '同一 id 不再执行');

  // 同参数换新 id：确定失败不占位，允许再试一次。
  const retry = await callExec(h.world, { ...baseExec, operationId: 'op-failed-2' });
  assert.equal(isFailed(retry), false, textOf(retry));
  assert.match(textOf(retry), /执行成功/);
  assert.equal(calls, 2);
});

test('并发重复投递：第二个调用被中止时不再等共享结果，第一个照常完成', async (t) => {
  const gate = deferred<void>();
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      await gate.promise;
      return { text: '慢成功' };
    }),
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const controller = new AbortController();
  const first = callExec(h.world, { ...baseExec, operationId: 'op-two' });
  const second = callExec(h.world, { ...baseExec, operationId: 'op-two' }, 'sess-1', {
    signal: controller.signal,
  });
  controller.abort();
  const secondOutcome = await second;
  assert.ok(isFailed(secondOutcome), textOf(secondOutcome));
  assert.match(textOf(secondOutcome), /中止/);

  gate.resolve();
  const firstOutcome = await first;
  assert.match(textOf(firstOutcome), /慢成功/);
  assert.equal(runs, 1, '底层只执行一次');
});

test('超时且没有完成回执：结果未知，不重试，不落成功回执', async (t) => {
  const controller = new AbortController();
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async (_args, ctx) => {
      runs += 1;
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted === true) {
          resolve();
          return;
        }
        ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { text: '迟到的成功不应被采纳' };
    }),
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const pending = callExec(h.world, { ...baseExec, operationId: 'op-timeout-miss' }, 'sess-1', {
    signal: controller.signal,
  });
  controller.abort();
  const outcome = await pending;
  assert.ok(isFailed(outcome), textOf(outcome));
  assert.match(textOf(outcome), /结果未知/);
  assert.match(textOf(outcome), /不重试/);
  assert.match(textOf(outcome), /人工核对/);
  assert.doesNotMatch(textOf(outcome), /迟到的成功不应被采纳/);
  assert.equal(runs, 1);

  const file = JSON.parse(readFileSync(h.receiptsPath, 'utf8')) as {
    receipts: Array<{ operationId: string; status: string }>;
  };
  const record = file.receipts.find((item) => item.operationId === 'op-timeout-miss');
  assert.notEqual(record?.status, 'succeeded', '不落半条成功');

  // 同一 operationId 再投递：只回记录，绝不再执行。
  const again = await callExec(h.world, { ...baseExec, operationId: 'op-timeout-miss' });
  assert.ok(isFailed(again), textOf(again));
  assert.match(textOf(again), /不会重发副作用|尚未完成|结果未知/);
  assert.equal(runs, 1, '同一 operationId 不再执行');
});

test('signal 已中止：不登记授权、不写回执、不执行实现', async (t) => {
  const controller = new AbortController();
  controller.abort();

  const granted = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(granted.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await granted.host.renderNext();
  const reads = granted.host.storeReads();
  const outcome = await callExec(granted.world, { ...baseExec, operationId: 'op-pre-aborted' }, 'sess-1', {
    signal: controller.signal,
  });
  assert.ok(isFailed(outcome), textOf(outcome));
  assert.match(textOf(outcome), /中止/);
  assert.match(textOf(outcome), /没有产生副作用/);
  assert.equal(granted.host.storeReads(), reads, '中止时不执行实现');
  assert.equal(existsSync(granted.receiptsPath), false, '中止时不写回执');

  // 未授权时也一样：中止先于待确认请求的登记。
  const ungranted = await harness(t, {});
  await pushIncoming(ungranted.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await ungranted.host.renderNext();
  const blocked = await callExec(ungranted.world, { ...baseExec, operationId: 'op-pre-aborted-2' }, 'sess-1', {
    signal: controller.signal,
  });
  assert.ok(isFailed(blocked), textOf(blocked));
  assert.match(textOf(blocked), /中止/);
  assert.equal(
    existsSync(join(ungranted.dataDir, 'humanlike-remake', 'pending.json')),
    false,
    '中止时不登记待确认请求',
  );
});

test('回执面板 RPC：按 operationId 查状态、时间、摘要，并列出最近若干条', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const outcome = await callExec(h.world, { ...baseExec, operationId: 'op-query' });
  assert.equal(isFailed(outcome), false, textOf(outcome));

  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined, '回执面板经 webUi().invoke 提供');

  const recent = (await invoke(RECEIPTS_PANEL, 'recent', [5])) as Array<Record<string, unknown>>;
  const hit = recent.find((item) => item.operationId === 'op-query');
  assert.ok(hit, '最近列表包含刚执行的操作');
  assert.equal(hit.status, 'succeeded');
  assert.equal(typeof hit.createdAt, 'string');
  assert.equal(typeof hit.updatedAt, 'string');
  assert.equal(typeof hit.summary, 'string');

  const found = (await invoke(RECEIPTS_PANEL, 'get', ['op-query'])) as Array<Record<string, unknown>>;
  assert.equal(found.length, 1);
  assert.match(String(found[0]?.text), /本地词典/);

  const state = (await invoke(RECEIPTS_PANEL, 'state', [])) as Record<string, unknown>;
  assert.equal(state.error, null);
  assert.match(String(state.path), /receipts\.json$/);

  await assert.rejects(async () => invoke(RECEIPTS_PANEL, 'get', []), /operationId/);
  await assert.rejects(async () => invoke(RECEIPTS_PANEL, 'recent', [0]), /limit/);
});

test('回执损坏时面板查询报错，不返回空列表冒充没有记录', async (t) => {
  const h = await harness(t, {});
  mkdirSync(join(h.dataDir, 'humanlike-remake'), { recursive: true });
  writeFileSync(h.receiptsPath, '{ not json', 'utf8');

  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined);
  await assert.rejects(async () => invoke(RECEIPTS_PANEL, 'recent', []), /回执账本不可读/);
  const state = (await invoke(RECEIPTS_PANEL, 'state', [])) as Record<string, unknown>;
  assert.match(String(state.error), /回执账本不可读/);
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

  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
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

  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const ok = await callExec(h.world, { ...baseExec, operationId: 'op-args-ok', args: { term: '蓝灯' } });
  assert.equal(isFailed(ok), false, textOf(ok));
  assert.match(textOf(ok), /本地词典/, '有当轮上下文时才真正读到词典');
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

test('不可评估的触发词 fail-closed：unless: [history_only] 不再永不命中', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'quoted',
        when: ['always'],
        unless: ['history_only'],
        inject: ['static_prefix', 'turn_event'],
        prompt: '历史才出现的正文。',
        tools: [{ id: 'lookup_quoted' }],
      }),
      defaultModule({ id: 'plain', when: ['always'], inject: ['turn_event'], tools: [], prompt: '常驻附注正文。' }),
    ],
    grants: [{ toolId: 'lookup_quoted' }],
  });

  assert.doesNotMatch(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? '', /历史才出现的正文/);

  const listed = textOf(await callList(h.world));
  assert.match(listed, /quoted：未挂载（引用了本次无法评估的触发词：history_only）/);

  await pushIncoming(h.host, '在吗');
  const note = await h.host.renderNext();
  assert.match(note ?? '', /常驻附注正文/);
  assert.doesNotMatch(note ?? '', /历史才出现的正文/);

  const outcome = await callExec(h.world, {
    ...baseExec,
    operationId: 'op-quoted',
    moduleId: 'quoted',
    toolId: 'lookup_quoted',
  });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /无法评估的触发词/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
});

test('quoted_only 在当轮可评估：只引用别人提问时 unless 命中、不挂载', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'guard',
        when: ['always'],
        unless: ['quoted_only'],
        inject: ['turn_event'],
        tools: [],
        prompt: '引用守卫正文。',
      }),
    ],
  });

  await pushIncoming(h.host, '蓝灯是什么意思？', { meta: { quote: '蓝灯是什么意思？' } });
  assert.equal(await h.host.renderNext(), null, '整批只有引用时不挂载');

  await pushIncoming(h.host, '蓝灯是什么意思？');
  assert.match((await h.host.renderNext()) ?? '', /引用守卫正文/);
});

test('当轮附注：一批多封来信合并事实，后一封空文本不盖掉前一封的 direct_request', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'req', when: ['direct_request'], inject: ['turn_event'], tools: [], prompt: '请求附注。' }),
    ],
  });
  await pushIncoming(h.host, '有正文吗？');
  await pushIncoming(h.host, '');
  assert.match((await h.host.renderNext()) ?? '', /请求附注/);
});

test('当轮附注：游标只推进到最后一封来信，不按 latestCursor 吞掉后续附注', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'req', when: ['direct_request'], inject: ['turn_event'], tools: [], prompt: '请求附注。' }),
    ],
  });
  await pushIncoming(h.host, '第一封？');
  await h.host.pushEvent({
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    text: '出站回显',
    meta: { direction: 'outbound' },
  });

  assert.match((await h.host.renderNext()) ?? '', /请求附注/);
  // 第二次渲染从最后一封来信的下一条开始（2 + 1），不是 latest + 1（3 + 1）。
  await h.host.renderNext();
  assert.equal(h.host.rangeQueries.at(-1)?.fromCursor, 3);
});

test('重挂防重：stop→start 后旧队列项渲染成 null，不重复投递', async (t) => {
  const h = await harness(t, { modules: purePromptPack() });
  await pushIncoming(h.host, '第一封');
  assert.match((await h.host.renderNext()) ?? '', /口风提示/);

  await h.world.stop();
  await h.world.start(h.host);
  // 队列里还留着断开前的那一项：代数失效，必须渲染成 null。
  assert.equal(await h.host.renderNext(), null);
  // 新挂的项不受旧项影响。
  await pushIncoming(h.host, '第二封');
  assert.match((await h.host.renderNext()) ?? '', /口风提示/);
});

test('start 期间 stop：不留 5 秒刷新定时器（审查 L25）', async (t) => {
  const markerDir = tempDir('start-race-');
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const began = join(markerDir, 'began.txt');
  const release = join(markerDir, 'release.txt');
  const source = [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { setTimeout as sleep } from 'node:timers/promises';",
    'export async function run() {',
    `  writeFileSync(${JSON.stringify(began)}, 'began');`,
    `  while (!existsSync(${JSON.stringify(release)})) await sleep(20);`,
    '  return {};',
    '}',
    '',
  ].join('\n');

  // 壳里只有刷新定时器用 setInterval：直接数真实计时器，不给壳另开测试缝。
  const live = new Set<object>();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  globalThis.setInterval = ((_handler: () => void, ms: number) => {
    const handle = { ms };
    live.add(handle);
    return handle;
  }) as unknown as typeof globalThis.setInterval;
  globalThis.clearInterval = ((handle: unknown) => {
    live.delete(handle as object);
  }) as unknown as typeof globalThis.clearInterval;
  t.after(() => {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  });

  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'codey',
        when: ['always'],
        inject: ['turn_event'],
        tools: [],
        reads: ['probe.value'],
        code: 'modules/codey/hook.mjs',
      }),
    ],
    panelKeys: ['probe.value'],
    code: { 'modules/codey/hook.mjs': source },
    start: false,
  });
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', 'test-pack');
  new IsolationStore(h.dataDir).choose('test-pack', contentHashOf(readPackDirectory(packDir)), 'worker');

  const starting = h.world.start(h.host);
  for (let round = 0; round < 200 && !existsSync(began); round += 1) await sleep(20);
  assert.equal(existsSync(began), true, '包代码没有开始运行，用例前提不成立');
  // start 停在 await 上时停用：这一代的 start 已经作废。
  await h.world.stop();
  writeFileSync(release, 'go');
  await starting;
  assert.equal(live.size, 0, 'stop 之后这一代 start 不能再补挂刷新定时器');

  // 探针本身有效：正常启动确实建了一个定时器。
  await h.world.start(h.host);
  assert.equal(live.size, 1, '正常启动应当挂上一个刷新定时器');
});

test('start 抛错后自己拆干净：宿主不再被补挂附注（审查 L25）', async (t) => {
  let armed = false;
  let failed = false;
  const h = await harness(t, {
    modules: purePromptPack(),
    start: false,
    // 挂载之后才失败：宿主只作废租约、移出挂载表，不会调用 stop。
    readLegacyGate: (botDir, phase) => {
      if (armed && !failed && phase === 'refresh') {
        failed = true;
        throw new Error('启用位读不到');
      }
      return readLegacyEnableGate(botDir);
    },
  });
  armed = true;
  await assert.rejects(h.world.start(h.host), /启用位读不到/);
  assert.equal(h.host.deferred.length, 0);
  h.world.refresh();
  assert.equal(h.host.deferred.length, 0, 'start 抛错后宿主已断开：刷新不再补挂附注');
});

test('附注入队失败不卡死：pushDeferred 抛错后下一次 start 仍能挂上', async (t) => {
  const h = await harness(t, { modules: purePromptPack(), failDeferredOnce: true });
  assert.equal(h.host.deferred.length, 0, '第一次入队失败，队列里没有悬挂项');

  await h.world.start(h.host);
  assert.equal(h.host.deferred.length, 1, '失败只清在途标记，下一次还能重新排队');

  await pushIncoming(h.host, '在吗');
  assert.match((await h.host.renderNext()) ?? '', /口风提示/);
});

test('附注入队失败后刷新就补挂，不必等下一次 start（审查 M61）', async (t) => {
  const h = await harness(t, { modules: purePromptPack(), failDeferredOnce: true });
  assert.equal(h.host.deferred.length, 0, '第一次入队失败，队列里没有悬挂项');
  h.world.refresh();
  assert.equal(h.host.deferred.length, 1, '刷新就补挂，不用重挂 World');
  await pushIncoming(h.host, '在吗');
  assert.match((await h.host.renderNext()) ?? '', /口风提示/);
});

test('宿主静默丢弃延迟项时 pending 不永久卡住（审查 M61）', async (t) => {
  const h = await harness(t, { modules: purePromptPack(), dropDeferredOnce: true });
  assert.equal(h.host.deferred.length, 0, '隐藏 World 会静默丢弃，队列里什么都没有');
  for (let round = 0; round < 3; round += 1) h.world.refresh();
  assert.equal(h.host.deferred.length, 1, '连续几轮没渲染就当成丢了，重新排一条');
  await pushIncoming(h.host, '在吗');
  assert.match((await h.host.renderNext()) ?? '', /口风提示/);
});

test('游标回退：换到游标更小的宿主后重新立基线，不长期不投递', async (t) => {
  const h = await harness(t, { modules: purePromptPack(), start: false });
  const first = makeFakeHost([event(5, '旧会话末尾')]);
  await h.world.start(first);

  const second = makeFakeHost([event(1, '重启前的旧事件'), event(2, '重启前的旧事件')]);
  await h.world.stop();
  await h.world.start(second);

  await second.pushEvent({
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    text: '新来信',
  });
  assert.match((await second.renderNext()) ?? '', /口风提示/);
});

test('长停用后只从末尾按 limit 读取，仍能拿到最后一封来信的附注', async (t) => {
  const h = await harness(t, { modules: purePromptPack() });
  for (let index = 0; index < 300; index += 1) {
    await h.host.pushEvent({
      type: 'test.message',
      ts: new Date(0).toISOString(),
      source: 'test',
      text: `积压 ${index}`,
    });
  }
  await pushIncoming(h.host, '最后一封');

  assert.match((await h.host.renderNext()) ?? '', /口风提示/);
  const query = h.host.rangeQueries.at(-1);
  assert.equal(typeof query?.limit, 'number');
  assert.ok((query?.limit ?? 0) > 0, '读取必须带 limit');
});

test('当轮附注：direct_request 与 scene_group/scene_private 真的进入触发匹配', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'req', when: ['direct_request'], inject: ['turn_event'], tools: [], prompt: '请求附注。' }),
      defaultModule({ id: 'group', when: ['scene_group'], inject: ['turn_event'], tools: [], prompt: '群聊附注。' }),
      defaultModule({ id: 'priv', when: ['scene_private'], inject: ['turn_event'], tools: [], prompt: '私聊附注。' }),
    ],
  });

  await pushIncoming(h.host, '在吗？', { senderKey: 'group:42' });
  const groupNote = await h.host.renderNext();
  assert.match(groupNote ?? '', /请求附注/);
  assert.match(groupNote ?? '', /群聊附注/);
  assert.doesNotMatch(groupNote ?? '', /私聊附注/);

  await pushIncoming(h.host, '', { senderKey: 'private:u-1' });
  const privateNote = await h.host.renderNext();
  assert.match(privateNote ?? '', /私聊附注/);
  assert.doesNotMatch(privateNote ?? '', /请求附注|群聊附注/);
});

test('多会话不串用：A 的提问不被 B 的闲聊挤掉，B 也拿不到 A 的当轮事实', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'lookup', when: ['direct_request'], inject: ['turn_event'], tools: [{ id: 'lookup_local' }] }),
    ],
    grants: [
      { toolId: 'lookup_local', scope: sessionScope('sess-a') },
      { toolId: 'lookup_local', scope: sessionScope('sess-b') },
    ],
  });

  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'private:u-a', sessionKey: 'sess-a' });
  assert.match((await h.host.renderNext()) ?? '', /模块 lookup 的固定提示词/);

  // B 的闲聊：只更新 B 的上下文，不清掉 A 的。
  await pushIncoming(h.host, '今天天气不错', { senderKey: 'private:u-b', sessionKey: 'sess-b' });
  assert.equal(await h.host.renderNext(), null);

  assert.match(textOf(await callList(h.world, 'sess-a')), /lookup\/lookup_local/, 'A 的当轮提问仍然有效');
  assert.doesNotMatch(
    textOf(await callList(h.world, 'sess-b')),
    /lookup\/lookup_local/,
    'B 不能借 A 的 direct_request 挂载',
  );

  const execB = await callExec(h.world, baseExec, 'sess-b');
  assert.ok(isFailed(execB));
  assert.match(textOf(execB), /触发条件不满足/);
  assert.doesNotMatch(textOf(execB), /本地词典/);
});

test('切包 refresh 让当轮上下文失效：不把旧包的 direct_request 带进新包', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'lookup', when: ['direct_request'], inject: ['turn_event'], tools: [{ id: 'lookup_local' }] }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  assert.match(textOf(await callList(h.world)), /lookup\/lookup_local/);

  const packsRoot = join(h.dataDir, 'humanlike-remake', 'packs');
  writePack(packsRoot, {
    id: 'other-pack',
    modules: [
      defaultModule({ id: 'lookup', when: ['direct_request'], inject: ['turn_event'], tools: [{ id: 'lookup_local' }] }),
    ],
  });
  writeGrants(h.settingsPath, [{ toolId: 'lookup_local' }], 'other-pack');
  h.cfg.activePack = 'other-pack';
  h.world.refresh();

  // 新包同形模块、同授权，但没有当轮上下文：direct_request 不可评估，不挂载。
  assert.doesNotMatch(textOf(await callList(h.world)), /lookup\/lookup_local/);
});

test('游标回退让当轮上下文失效', async (t) => {
  const h = await harness(t, {
    start: false,
    modules: [
      defaultModule({ id: 'lookup', when: ['direct_request'], inject: ['turn_event'], tools: [{ id: 'lookup_local' }] }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });
  const first = makeFakeHost([]);
  await h.world.start(first);
  await pushIncoming(first, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await first.renderNext();
  assert.match(textOf(await callList(h.world)), /lookup\/lookup_local/);

  // 新事件库的末尾游标更小：对齐基线并作废旧会话事实。
  const second = makeFakeHost([]);
  await h.world.stop();
  await h.world.start(second);
  assert.doesNotMatch(textOf(await callList(h.world)), /lookup\/lookup_local/);
});

test('无来信批次让当轮上下文失效', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'lookup', when: ['direct_request'], inject: ['turn_event'], tools: [{ id: 'lookup_local' }] }),
    ],
    grants: [{ toolId: 'lookup_local' }],
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  assert.match(textOf(await callList(h.world)), /lookup\/lookup_local/);

  // 只有出站回显的批次：没有来信，无法归属会话，全部当轮事实失效。
  await h.host.pushEvent({
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    text: '出站回显',
    meta: { direction: 'outbound' },
  });
  assert.equal(await h.host.renderNext(), null);
  assert.doesNotMatch(textOf(await callList(h.world)), /lookup\/lookup_local/);
});

test('reads：工具 ctx.panel 只给声明过的键，并按字段默认值解析', async (t) => {
  const seen: Array<[string, unknown]> = [];
  const probe: RegisteredImplementation = {
    id: 'test.panel_probe',
    permissions: ['session.read.probe'],
    description: '测试实现：读 ctx.panel',
    run: async (_args, ctx) => {
      seen.push(['flag.on', ctx.panel?.('flag.on')]);
      seen.push(['secret.key', ctx.panel?.('secret.key')]);
      seen.push(['level.count', ctx.panel?.('level.count')]);
      return { text: 'ok' };
    },
  };
  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'probe',
        reads: ['flag.on', 'level.count'],
        tools: [
          { id: 'probe_tool', implementation: 'test.panel_probe', permissions: ['session.read.probe'] },
        ],
      }),
    ],
    panelKeys: ['flag.on', 'secret.key', 'level.count'],
    implementations: new Map([['test.panel_probe', probe]]),
    start: false,
  });
  // 两项存了值：只有 reads 里的 flag.on 能被工具读到；level.count 没存过，用字段默认值 true。
  writeSettings(h.settingsPath, {
    grants: [{ toolId: 'probe_tool' }],
    panel: { 'test-pack': { 'flag.on': false, 'secret.key': 'hidden' } },
  });
  await h.world.start(h.host);

  const outcome = await callExec(h.world, {
    operationId: 'op-reads',
    packVersion: '0.1.0',
    moduleId: 'probe',
    toolId: 'probe_tool',
    args: {},
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.deepEqual(seen, [
    ['flag.on', false],
    // 没在 reads 里声明：即使设置里存了值也读不到。
    ['secret.key', undefined],
    ['level.count', true],
  ]);
});

test('模块受审代码：block 不加载，worker 运行且只拿到 reads 解析的面板值', async (t) => {
  const markerDir = tempDir('module-code-');
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const marker = join(markerDir, 'ran.txt');
  const source = [
    "import { writeFileSync } from 'node:fs';",
    'export async function run(context) {',
    `  writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    '  return { panel: context.panel };',
    '}',
    '',
  ].join('\n');

  const boot = async (level: 'block' | 'worker') => {
    const h = await harness(t, {
      modules: [
        defaultModule({
          id: 'codey',
          when: ['always'],
          inject: ['turn_event'],
          tools: [],
          reads: ['probe.value'],
          code: 'modules/codey/hook.mjs',
        }),
      ],
      panelKeys: ['probe.value'],
      code: { 'modules/codey/hook.mjs': source },
      start: false,
    });
    const packDir = join(h.dataDir, 'humanlike-remake', 'packs', 'test-pack');
    // 预置隔离确认：内容哈希与将要加载的包一致。
    new IsolationStore(h.dataDir).choose('test-pack', contentHashOf(readPackDirectory(packDir)), level);
    await h.world.start(h.host);
    const snapshot = (await h.world.webUi().invoke?.('authorization', 'isolation', [])) as {
      codeRuns: Array<{ level: string; ran: boolean; output?: unknown; reason?: string }>;
    };
    return { h, run: snapshot.codeRuns[0] };
  };

  const blocked = await boot('block');
  assert.equal(blocked.run?.level, 'block');
  assert.equal(blocked.run?.ran, false);
  assert.equal(existsSync(marker), false, 'block 不加载代码，更不能执行');

  const ran = await boot('worker');
  assert.equal(ran.run?.level, 'worker');
  assert.equal(ran.run?.ran, true, ran.run?.reason);
  assert.deepEqual(ran.run?.output, { panel: { 'probe.value': true } });
  assert.equal(existsSync(marker), true, 'worker 里代码真的执行了');
});

/* ── 模块停用：五类入口（#50） ─────────────────────────────────── */

test('停用不等待在途：在途跑完并照实写回执；停用期间不重放、不重发，回执仍可查', async (t) => {
  const gate = deferred<void>();
  const started = deferred<void>();
  let runs = 0;
  const h = await harness(t, {
    modules: [defaultModule({ enabledBy: 'lookup.enabled' })],
    panelKeys: ['lookup.enabled'],
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      started.resolve();
      await gate.promise;
      return { text: '慢操作完成' };
    }),
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();

  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const inflight = callExec(h.world, { ...baseExec, operationId: 'op-inflight' });
  await started.promise;
  let inflightSettled = false;
  void inflight.then(() => {
    inflightSettled = true;
  });

  // 停用立即返回：不等待在途，也不中止它。
  await invoke(AUTHORIZATION_PANEL, 'setModule', [{ key: 'lookup.enabled', enabled: false }]);
  assert.equal(inflightSettled, false, '停用不等待在途执行');

  gate.resolve();
  const outcome = await inflight;
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.equal(runs, 1, '在途只执行一次');

  // 在途的回执照实落账（成功）。
  const stored = (await invoke(RECEIPTS_PANEL, 'get', ['op-inflight', 'sess-1'])) as Array<{
    status: string;
  }>;
  assert.equal(stored[0]?.status, 'succeeded');

  // 停用期间：同一 operationId 直接拒绝，不查回执「补做」，也不发起第二次执行。
  const blockedReplay = await callExec(h.world, { ...baseExec, operationId: 'op-inflight' });
  assert.equal(isFailed(blockedReplay), true);
  assert.match(textOf(blockedReplay), /已停用/);
  assert.doesNotMatch(textOf(blockedReplay), /慢操作完成/);
  assert.equal(runs, 1, '停用期间不重发副作用');

  // 回执查询是只读，停用期间仍可查看（不算重放）。
  const still = (await invoke(RECEIPTS_PANEL, 'get', ['op-inflight', 'sess-1'])) as Array<{
    status: string;
  }>;
  assert.equal(still[0]?.status, 'succeeded', '停用期间回执仍可人工查看');

  // 重新启用：旧回执原样返回，不重新执行。
  await invoke(AUTHORIZATION_PANEL, 'setModule', [{ key: 'lookup.enabled', enabled: true }]);
  const replay = await callExec(h.world, { ...baseExec, operationId: 'op-inflight' });
  assert.equal(textOf(replay), textOf(outcome));
  assert.equal(runs, 1, '重新启用只恢复回执，不恢复执行');
});

test('受审代码：停用不加载；重新启用不自动加载，保存隔离级别时才运行', async (t) => {
  const markerDir = tempDir('module-code-disabled-');
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const marker = join(markerDir, 'ran.txt');
  const source = [
    "import { writeFileSync } from 'node:fs';",
    'export async function run() {',
    `  writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    '  return { ok: true };',
    '}',
    '',
  ].join('\n');

  const h = await harness(t, {
    modules: [
      defaultModule({
        id: 'codey',
        when: ['always'],
        inject: ['turn_event'],
        tools: [],
        enabledBy: 'codey.enabled',
        code: 'modules/codey/hook.mjs',
      }),
    ],
    moduleSwitches: { 'codey.enabled': false },
    panelKeys: ['codey.enabled'],
    code: { 'modules/codey/hook.mjs': source },
    start: false,
  });
  const packDir = join(h.dataDir, 'humanlike-remake', 'packs', 'test-pack');
  new IsolationStore(h.dataDir).choose('test-pack', contentHashOf(readPackDirectory(packDir)), 'worker');
  await h.world.start(h.host);

  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const runsOf = async (): Promise<Array<{ ran: boolean; reason?: string }>> =>
    ((await invoke(AUTHORIZATION_PANEL, 'isolation', [])) as {
      codeRuns: Array<{ ran: boolean; reason?: string }>;
    }).codeRuns;

  assert.equal((await runsOf())[0]?.ran, false);
  assert.match((await runsOf())[0]?.reason ?? '', /已停用/);
  assert.equal(existsSync(marker), false, '停用时不加载也不执行代码');

  // 重新启用：不自动重新加载（本启用期内 codeRuns 不变，marker 仍不存在）。
  await invoke(AUTHORIZATION_PANEL, 'setModule', [{ key: 'codey.enabled', enabled: true }]);
  assert.equal(existsSync(marker), false, '重新启用不自动加载');

  // 用户显式保存隔离级别：按新状态重新运行。
  const { pack } = await invoke(AUTHORIZATION_PANEL, 'isolation', []) as { pack: { id: string; hash: string } };
  await invoke(AUTHORIZATION_PANEL, 'setIsolation', [{ level: 'worker', packId: pack.id, hash: pack.hash }]);
  assert.equal((await runsOf())[0]?.ran, true);
  assert.equal(existsSync(marker), true, '保存隔离级别后代码运行');
});

test('一批模块运行中改选阻断，不再启动后续模块，也不拿旧回执覆盖新选择', async (t) => {
  const dir = tempDir('isolation-revoke-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'second.txt');
  const h = await harness(t, {
    modules: ['first', 'second'].map((id) => defaultModule({
      id, inject: ['static_prefix'], code: 'modules/' + id + '/run.mjs', tools: [],
    })),
    code: {
      'modules/first/run.mjs': 'export function run() { return "first"; }',
      'modules/second/run.mjs':
        "import { writeFileSync } from 'node:fs';" +
        `export function run() { writeFileSync(${JSON.stringify(marker)}, 'second'); }`,
    },
  });
  const invoke = h.world.webUi().invoke!;
  const read = () => invoke(AUTHORIZATION_PANEL, 'isolation', []) as Promise<{
    pack: { id: string; hash: string };
    choice: { level: string };
    codeRuns: { ran: boolean; level: string }[];
  }>;
  const { pack } = await read();
  const choice = { packId: pack.id, hash: pack.hash };
  const earlier = invoke(AUTHORIZATION_PANEL, 'setIsolation', [{ ...choice, level: 'worker' }]);
  await invoke(AUTHORIZATION_PANEL, 'setIsolation', [{ ...choice, level: 'block' }]);
  await assert.rejects(earlier, /重新读取隔离级别/);
  const saved = await read();
  assert.equal(saved.choice.level, 'block');
  assert.equal(existsSync(marker), false);
  assert.deepEqual(saved.codeRuns.map((run) => [run.level, run.ran]), [['block', false], ['block', false]]);

  h.cfg.activePack = 'other';
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), { id: 'other' });
  h.world.refresh();
  const next = await read();
  assert.equal(next.pack.id, 'other');
  assert.deepEqual(next.codeRuns, []);
});

test('台账损坏 fail-closed：exec、附注与静态前缀都按停用处理', async (t) => {
  const h = await harness(t, {
    modules: [
      defaultModule({ id: 'prompt', when: ['always'], inject: ['turn_event', 'static_prefix'], tools: [] }),
    ],
  });
  await pushIncoming(h.host, '在吗', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  assert.match((await h.host.renderNext()) ?? '', /模块 prompt 的固定提示词/);

  writeFileSync(h.settingsPath, '{ 坏掉的 json', 'utf8');
  h.world.refresh();

  await pushIncoming(h.host, '在吗', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  assert.equal(await h.host.renderNext(), null, '台账读不了时不渲染附注');
  assert.equal(h.world.envPromptVars(), null, '台账读不了时不注入静态前缀');
  const outcome = await callExec(h.world, baseExec);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /授权台账不可读/);
});

test('list 与 exec 都不忽略未知参数：拼错的键当场拒绝（审查 L26）', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }] })
  // list 声明 additionalProperties:false：给参数就拒，不静默忽略。
  const listed = await tool(h.world, TOOL_LIST).handler({ scope: 'all' }, callContext())
  assert.ok(isFailed(listed))
  assert.match(textOf(listed), /不接受参数/)
  // exec 把 args 拼成 arg：不能当成「没给参数」而按默认值执行。
  const misspelled = await callExec(h.world, {
    operationId: 'op-typo',
    packVersion: '0.1.0',
    moduleId: 'lookup',
    toolId: 'lookup_local',
    arg: { term: '蓝灯' },
  })
  assert.ok(isFailed(misspelled))
  assert.match(textOf(misspelled), /未知参数：arg/)
})

async function sendLookupInGroup(h: Harness, senderId: string) {
  await pushIncoming(h.host, '蓝灯是什么意思？', {
    senderKey: 'group:club', sessionKey: 'sess-1', meta: { senderId },
  });
  await h.host.renderNext();
}

test('回执范围：同群换发言人，不共享在途结果，也不重新执行', async (t) => {
  const gate = deferred<void>();
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      await gate.promise;
      return { text: '甲的在途结果' };
    }),
  });
  const args = { ...baseExec, operationId: 'op-shared' };
  await sendLookupInGroup(h, 'a');
  const first = callExec(h.world, args);
  await sendLookupInGroup(h, 'b');
  const next = callExec(h.world, args);
  gate.resolve();
  const [a, b] = await Promise.all([first, next]);
  assert.match(textOf(a), /甲的在途结果/);
  assert.doesNotMatch(textOf(b), /甲的在途结果/);
  assert.equal(isFailed(b), true);
  assert.equal(runs, 1);
});

test('回执范围：结果未知时换群，隐藏旧摘要与原操作号；原号不重试，只读换号重跑', async (t) => {
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      if (runs === 1) throw new Error('甲群详情');
      return { text: `新范围第${runs}次的结果` };
    }),
  });
  const send = async (senderKey: string) => {
    await pushIncoming(h.host, '蓝灯是什么意思？', {
      senderKey, sessionKey: 'sess-1', meta: { senderId: 'a' },
    });
    await h.host.renderNext();
  };
  const query = (operationId: string) => callExec(h.world, { ...baseExec, operationId });
  await send('group:one');
  assert.match(textOf(await query('op-private')), /结果未知/);
  await send('group:two');
  // 同一操作号跨范围：未完成回执照旧只回人工核对，旧摘要与原操作号不出现，也不再执行。
  const original = await query('op-private');
  assert.ok(isFailed(original));
  assert.doesNotMatch(textOf(original), /甲群详情|op-private/);
  assert.match(textOf(original), /人工核对/);
  assert.equal(runs, 1, '同一操作号不重发未知结果');
  // 只读工具换新操作号：放行重新执行，拿到的是这一次算出的结果。
  const fresh = await query('op-new');
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.match(textOf(fresh), /新范围第2次的结果/);
  assert.doesNotMatch(textOf(fresh), /甲群详情|op-private/);
  assert.equal(runs, 2, '只读放行恰好重跑一次');
});

test('回执范围：旧档没有范围标签，保留面板查询和去重；原号不取正文，只读换号重新执行', async (t) => {
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }], start: false });
  const dedupeKey = createHash('sha256')
    .update(stableJson(['test-pack', '0.1.0', 'lookup', 'lookup_local', 'sess-1', baseExec.args]))
    .digest('hex');
  writeFileSync(h.receiptsPath, JSON.stringify({
    version: 1,
    receipts: [{
      sessionId: 'sess-1', operationId: 'op-old', dedupeKey, createdAt: '2026-01-01T00:00:00.000Z',
      packId: 'test-pack', packVersion: '0.1.0', moduleId: 'lookup', toolId: 'lookup_local', text: '旧档私有结果',
    }],
  }));
  await h.world.start(h.host);
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const reads = h.host.storeReads();
  // 同一操作号：旧档无法确认范围，照旧拒绝，不返回旧正文，也不执行。
  const original = await callExec(h.world, { ...baseExec, operationId: 'op-old' });
  assert.match(textOf(original), /作用域/);
  assert.doesNotMatch(textOf(original), /旧档私有结果/);
  assert.equal(h.host.storeReads(), reads, '同一操作号不执行');
  // 只读工具换新操作号：没有范围标签的旧成功回执也放行，重新执行拿新算的结果。
  const fresh = await callExec(h.world, { ...baseExec, operationId: 'op-again' });
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.doesNotMatch(textOf(fresh), /旧档私有结果|人工核对/, '放行后返回的是新算的结果');
  assert.equal(h.host.storeReads(), reads + 1, '只读换号恰好执行一次');
  const records = await h.world.webUi().invoke!(RECEIPTS_PANEL, 'get', ['op-old']);
  assert.match(JSON.stringify(records), /旧档私有结果/, '旧档仍在面板里可核对');
});

test('回执范围：同一范围撤销授权后，再投递不能旁听在途结果', async (t) => {
  const gate = deferred<void>();
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      await gate.promise;
      return { text: '撤销前的结果' };
    }),
  });
  await pushIncoming(h.host, '蓝灯是什么意思？', { senderKey: 'sess-1', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const first = callExec(h.world, baseExec);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const grants = (await invoke(AUTHORIZATION_PANEL, 'grants', [])) as Array<{ key: string }>;
  assert.equal(grants.length, 1);
  await invoke(AUTHORIZATION_PANEL, 'revoke', [grants[0]!.key]);
  const again = callExec(h.world, baseExec);
  gate.resolve();
  const [a, b] = await Promise.all([first, again]);
  assert.match(textOf(a), /撤销前的结果/);
  assert.doesNotMatch(textOf(b), /撤销前的结果/);
  assert.ok(isFailed(b));
  assert.equal(runs, 1);
});

type ReceiptSender = readonly [senderKey: string, senderId?: string];

/**
 * 各批共用同一会话和参数，只改变来信。#95 起的边界：
 * - 相同范围仍能复用成功回执（不重跑）；
 * - 范围变化后，同一操作号照旧拒绝（不回放旧正文也不执行）；
 * - 只读工具换新操作号放行重跑一次，拿到的是这一次的结果；重跑留下的回执属于
 *   当前范围，之后再投同范围的新操作号复用它，不再执行。
 * 实现按执行次数回不同的正文，便于区分「回放旧结果」与「新算的结果」。
 */
async function checkReceiptBoundary(
  t: TestContext,
  initial: readonly ReceiptSender[],
  changed: readonly ReceiptSender[],
  intervening?: readonly ReceiptSender[],
): Promise<void> {
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      runs += 1;
      return { text: `第${runs}次执行的结果` };
    }),
  });
  const deliver = async (batch: readonly ReceiptSender[]) => {
    for (const [senderKey, senderId] of batch) {
      await pushIncoming(h.host, '蓝灯是什么意思？', {
        sessionKey: 'sess-1', senderKey,
        ...(senderId === undefined ? {} : { meta: { senderId } }),
      });
    }
    assert.notEqual(await h.host.renderNext(), undefined, '本批应有附注任务');
  };
  const query = (operationId: string) => callExec(h.world, { ...baseExec, operationId });

  await deliver(initial);
  const first = await query('op-original');
  assert.equal(isFailed(first), false, textOf(first));
  assert.match(textOf(first), /第1次执行的结果/);
  await deliver(initial);
  const same = await query('op-same');
  assert.equal(isFailed(same), false, textOf(same));
  assert.equal(textOf(same), textOf(first), '同范围重投复用成功回执的原文');
  assert.equal(runs, 1, '同范围重投复用成功回执');

  if (intervening !== undefined) await deliver(intervening);
  await deliver(changed);
  // 同一操作号跨范围：照旧拒绝，不回放旧正文也不执行。
  const original = await query('op-original');
  assert.doesNotMatch(textOf(original), /第1次执行的结果|op-original/);
  assert.ok(isFailed(original));
  assert.match(textOf(original), /作用域/);
  assert.equal(runs, 1, '同一操作号跨范围不重放也不执行');
  // 只读工具换新操作号：放行重新执行，拿到的是这一次算出的结果，不含旧正文与旧操作号。
  const fresh = await query('op-new');
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.match(textOf(fresh), /第2次执行的结果/);
  assert.doesNotMatch(textOf(fresh), /第1次执行的结果|op-original/);
  assert.equal(runs, 2, '只读放行恰好重跑一次');
  // 重跑留下的回执属于当前范围：同范围再投新操作号复用它，不再执行。
  const again = await query('op-again');
  assert.equal(isFailed(again), false, textOf(again));
  assert.equal(textOf(again), textOf(fresh), '新范围的成功回执照常复用');
  assert.equal(runs, 2, '新范围内不因重投再次执行');
}

test('回执范围：第二个私聊对象出现后，原对象也不能取回更早的结果', async (t) => {
  const a: ReceiptSender = ['private:a', 'a'];
  const b: ReceiptSender = ['private:b', 'b'];
  await checkReceiptBoundary(t, [a], [a], [b]);
  // 先混入群聊，令前后两次都只能定位到会话。最后来信和发言人相同，只有累计来源不同。
  await checkReceiptBoundary(t, [['group:club', 'a'], a], [a], [b]);
});

test('回执范围：同批群聊与私聊次序互换，最后一封改为群聊时不回放', async (t) => {
  const group: ReceiptSender = ['group:club', 'a'];
  const direct: ReceiptSender = ['private:a', 'a'];
  await checkReceiptBoundary(t, [group, direct], [direct, group]);
});

test('回执范围：同群发言人未知与多发言人互不取用', async (t) => {
  const unknown: ReceiptSender = ['group:club'];
  const several: ReceiptSender[] = [['group:club', 'a'], ['group:club', 'b']];
  await checkReceiptBoundary(t, [unknown], several);
  await checkReceiptBoundary(t, several, [unknown]);
});

test('回执范围：同群两个多人批次都没有唯一主体，仍要核对发言人集合', async (t) => {
  const a: ReceiptSender = ['group:club', 'a'];
  await checkReceiptBoundary(t, [['group:club', 'b'], a], [['group:club', 'c'], a]);
});

test('回执范围：同群已知发言人相同，混入缺少身份的来信时不回放', async (t) => {
  const a: ReceiptSender = ['group:club', 'a'];
  await checkReceiptBoundary(t, [a], [['group:club'], a]);
});

test('回执范围：群聊换人只读换号重跑各拿各的结果，原发言人新号同范围回放', async (t) => {
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async (_args, ctx) => {
      runs += 1;
      const speaker = [...ctx.speakerIds].sort().join('、') || '未知';
      return { text: `第${runs}次给${speaker}的结果` };
    }),
  });
  const query = (operationId: string) => callExec(h.world, { ...baseExec, operationId });

  await sendLookupInGroup(h, 'a');
  assert.match(textOf(await query('op-a')), /第1次给a的结果/);
  await sendLookupInGroup(h, 'b');
  // 乙用同样参数、新操作号：放行重跑，拿到乙这一次算出的结果，不含甲那一次的正文。
  const b = await query('op-b');
  assert.equal(isFailed(b), false, textOf(b));
  assert.match(textOf(b), /第2次给b的结果/);
  assert.doesNotMatch(textOf(b), /第1次给a的结果|op-a/);
  assert.equal(runs, 2, '只读换号恰好重跑一次');
  // 甲再来一封信后用新操作号：发言人集合回到只有甲，同范围，照旧回放甲自己的
  // 成功回执（它比乙的回执旧，但同范围优先），不重跑第三次。
  await sendLookupInGroup(h, 'a');
  const a = await query('op-a2');
  assert.equal(isFailed(a), false, textOf(a));
  assert.match(textOf(a), /第1次给a的结果/);
  assert.doesNotMatch(textOf(a), /第2次/);
  assert.equal(runs, 2, '甲的同范围新号复用原文，不重跑');
});

test('回执范围：甲的记录未完成或结果未知时，乙较新的成功回执不能遮住甲的记录', async (t) => {
  const started = deferred<void>();
  const finish = deferred<void>();
  let runs = 0;
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async (_args, ctx) => {
      runs += 1;
      if (runs === 1) {
        started.resolve();
        await finish.promise;
        throw new Error('甲的核对标记');
      }
      return { text: `本次查询给 ${[...ctx.speakerIds].join('、')}` };
    }),
  });
  const query = (operationId: string) => callExec(h.world, { ...baseExec, operationId });
  const expectManualCheck = async (operationId: string, status: RegExp) => {
    const retry = await query(operationId);
    assert.equal(isFailed(retry), true, textOf(retry));
    assert.match(textOf(retry), status);
    assert.match(textOf(retry), /人工核对/);
    assert.match(textOf(retry), /op-first-a/);
    assert.doesNotMatch(textOf(retry), /本次查询给 b|op-success-b/);
    assert.equal(runs, 2, '甲的同范围未决记录仍挡住重新执行');
  };

  await sendLookupInGroup(h, 'a');
  const first = query('op-first-a');
  try {
    await Promise.race([started.promise, first.then((reply) => assert.fail(textOf(reply)))]);
    await sendLookupInGroup(h, 'b');
    const other = await query('op-success-b');
    assert.equal(isFailed(other), false, textOf(other));
    assert.match(textOf(other), /本次查询给 b/);
    assert.doesNotMatch(textOf(other), /甲的核对标记|op-first-a/);

    await sendLookupInGroup(h, 'a');
    await expectManualCheck('op-running-a', /未完成/);
  } finally {
    finish.resolve();
  }
  assert.match(textOf(await first), /结果未知/);
  await expectManualCheck('op-unknown-a', /结果未知/);
});

async function checkRestartedLookup(t: TestContext, scenario: 'no-mail' | 'same-speaker') {
  const calls: string[][] = [];
  const implementations = overrideImplementation(async (_args, ctx) => {
    calls.push([...ctx.speakerIds]);
    return { text: `第${calls.length}次执行的结果` };
  });
  const h = await harness(t, { grants: [{ toolId: 'lookup_local' }], implementations });
  const send = async (host: FakeHost, senderId: string) => {
    await pushIncoming(host, '蓝灯是什么意思？', {
      senderKey: `private:${senderId}`, sessionKey: 'sess-1', meta: { senderId },
    });
    await host.renderNext();
  };
  const query = (world: HumanlikeRemakeWorld, operationId: string) =>
    callExec(world, { ...baseExec, operationId });

  // 先收到乙的信再由甲查询，重启后甲仍是发言人，但累计来源从乙和甲变成了只有甲。
  if (scenario === 'same-speaker') await send(h.host, 'b');
  await send(h.host, 'a');
  assert.match(textOf(await query(h.world, 'op-restart-a')), /第1次执行的结果/);
  assert.deepEqual(calls, [['a']]);
  if (scenario === 'no-mail') await send(h.host, 'b');
  await h.world.stop();
  const second = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
    implementations,
  });
  t.after(async () => second.stop());
  const host = makeFakeHost();
  await second.start(host);
  if (scenario === 'same-speaker') await send(host, 'a');

  // 只读工具换新操作号：放行重新执行，拿到的是重启后这一次算出的结果。
  const fresh = await query(second, 'op-restart-b');
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.match(textOf(fresh), /第2次执行的结果/);
  assert.doesNotMatch(textOf(fresh), /第1次执行的结果|op-restart-a/);
  assert.deepEqual(calls, [['a'], scenario === 'same-speaker' ? ['a'] : []]);
  // 同一操作号跨重启：照旧拒绝，不回放旧正文也不执行。
  const original = await query(second, 'op-restart-a');
  assert.doesNotMatch(textOf(original), /第1次执行的结果|op-restart-a/);
  assert.ok(isFailed(original));
  assert.match(textOf(original), /作用域/);
  assert.equal(calls.length, 2);
  // 重跑留下的回执属于重启后的范围：同范围再投新操作号复用它，不再执行。
  const again = await query(second, 'op-restart-c');
  assert.equal(isFailed(again), false, textOf(again));
  assert.equal(textOf(again), textOf(fresh), '重启后范围的成功回执照常复用');
  assert.equal(calls.length, 2);
}

test('回执范围：重启后尚无来信，只读换新操作号重新执行，原操作号照旧拒绝', async (t) => {
  await checkRestartedLookup(t, 'no-mail');
});

test('回执范围：重启后原发言人再来信，来源范围变化时只读换号重新执行', async (t) => {
  await checkRestartedLookup(t, 'same-speaker');
});

test('回执核对：调用方中止后仍在运行的实现不能结单，真正停下后才允许核对', async (t) => {
  const started = deferred<void>();
  const finish = deferred<void>();
  const h = await harness(t, {
    grants: [{ toolId: 'lookup_local' }],
    implementations: overrideImplementation(async () => {
      started.resolve();
      await finish.promise;
      return { text: '迟到的内容' };
    }),
  });
  const controller = new AbortController();
  const invoke = h.world.webUi().invoke!;
  const call = callExec(h.world, baseExec, 'sess-1', { signal: controller.signal });
  await started.promise;
  const pendingRow = async () => {
    const records = await invoke(RECEIPTS_PANEL, 'pending', []) as Array<{ operationId: string; active: boolean; status: string; version: string }>;
    return records.find((row) => row.operationId === 'op-1')!;
  };
  const preview = async () => {
    const row = await pendingRow();
    return invoke(RECEIPTS_PANEL, 'previewReview', ['sess-1', 'op-1', 'not-executed', row.version]);
  };
  try {
    await assert.rejects(preview, /仍在执行/);
    controller.abort();
    assert.match(textOf(await call), /未知/);
    const rows = await invoke(RECEIPTS_PANEL, 'pending', []) as Array<{ active: boolean; status: string }>;
    assert.equal(rows[0].status, 'unknown');
    assert.equal(rows[0].active, true);
    await assert.rejects(preview, /仍在执行/);
  } finally {
    finish.resolve();
  }
  await new Promise((resolve) => setImmediate(resolve));
  const decision = await invoke(
    RECEIPTS_PANEL, 'previewReview', ['sess-1', 'op-1', 'executed', (await pendingRow()).version],
  ) as { token: string };
  await invoke(RECEIPTS_PANEL, 'confirmReview', [decision.token]);
  assert.deepEqual(await invoke(RECEIPTS_PANEL, 'pending', []), []);
  assert.match(textOf(await callExec(h.world, baseExec)), /人工核对已执行/);
});
