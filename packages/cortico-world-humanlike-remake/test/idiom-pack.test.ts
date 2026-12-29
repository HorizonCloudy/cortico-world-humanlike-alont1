/**
 * idiom-session 样包在壳内的往返：导入 → 启用 → 触发 → 授权执行 → 返回 → 卸载后档案仍在。
 * 词典夹具全部是假宿主事件库里的合成词条，不依赖真实聊天、不调模型、不出网。
 * 跨包往返（工坊导出 → 壳导入）等 #24，这里只测壳内。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { isToolBinding, utf8Length, validatePack } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { HumanlikeRemakeWorld, TURN_NOTE_TYPE, loadPack } from '../src/index.ts';
import { IMPLEMENTATION_INFOS } from '../src/registry.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import type { FakeHost } from './helpers/fake-host.ts';
import {
  IDIOM_MODULE_ID,
  IDIOM_PACK_DIR,
  IDIOM_PACK_ID,
  IDIOM_PACK_VERSION,
  IDIOM_TOOL_ID,
  SENDER_A,
  SENDER_B,
  SESSION_A,
  SESSION_B,
  dictionaryEvents,
  installIdiomPack,
  writeIdiomGrant,
} from './helpers/idiom.ts';
import { tempDir } from './helpers/pack.ts';
import {
  PACKAGE_DIR,
  ask,
  callExec,
  callList,
  drainStale,
  isFailed,
  pushIncoming,
  textOf,
} from './helpers/world.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

interface HarnessOptions {
  readonly activePack?: string;
  readonly install?: boolean;
  readonly modules?: Readonly<Record<string, boolean>>;
  readonly grant?: boolean;
  readonly grantScopes?: readonly string[];
  readonly events?: readonly EventEnvelope[];
}

interface Harness {
  readonly world: HumanlikeRemakeWorld;
  readonly cfg: HumanlikeRemakeSection;
  readonly host: FakeHost;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  readonly receiptsPath: string;
}

async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const dataDir = tempDir('humanlike-idiom-');
  const botDir = tempDir('humanlike-idiom-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });

  const activePack = options.activePack ?? IDIOM_PACK_ID;
  // 旧世界未启用：双写权放行；壳配置段与传入的 cfg 一致，模拟宿主同一份 config.json。
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({
      worlds: {
        humanlike: { enabled: false },
        'humanlike-remake': { enabled: true, activePack, packsRoot: '' },
      },
    }),
  );
  if (options.install !== false) installIdiomPack(dataDir);

  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  if (options.grant === true || options.modules !== undefined) {
    writeIdiomGrant(settingsPath, {
      ...(options.grantScopes === undefined ? {} : { scopes: options.grantScopes }),
      ...(options.modules === undefined ? {} : { modules: options.modules }),
    });
  }

  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: options.activePack ?? IDIOM_PACK_ID,
    packsRoot: '',
  };
  const world = new HumanlikeRemakeWorld({ cfg, botDir, dataDir, packageDir: PACKAGE_DIR, timezone: 'UTC' });
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost(options.events ?? dictionaryEvents());
  await world.start(host);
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

const execArgs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  operationId: 'op-1',
  packVersion: IDIOM_PACK_VERSION,
  moduleId: IDIOM_MODULE_ID,
  toolId: IDIOM_TOOL_ID,
  args: { term: '蓝灯' },
  ...overrides,
});

/** 会话 A 的一封来信并渲染附注。 */
const askA = (host: FakeHost, text: string, meta?: Record<string, unknown>): Promise<string | null> =>
  ask(host, text, { ...(meta === undefined ? {} : { meta }), senderKey: SENDER_A, sessionKey: SESSION_A });

/** 会话 B 的一封来信并渲染附注。 */
const askB = (host: FakeHost, text: string): Promise<string | null> =>
  ask(host, text, { senderKey: SENDER_B, sessionKey: SESSION_B });

const execA = (world: HumanlikeRemakeWorld, args: Record<string, unknown> = execArgs()) =>
  callExec(world, args, SESSION_A);

function packFiles(dir: string): PackFile[] {
  const files: PackFile[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(join(current, entry.name), rel);
        continue;
      }
      files.push({ path: rel, text: readFileSync(join(current, entry.name), 'utf8') });
    }
  };
  walk(dir, '');
  return files;
}

/* ── 样包本身 ───────────────────────────────────────────────────── */

test('样包通过共享校验器：模块触发/通道与工具绑定都合规', () => {
  const result = validatePack({ files: packFiles(IDIOM_PACK_DIR) }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(
    result.ok,
    true,
    result.ok ? '' : result.issues.map((issue) => `${issue.code} ${issue.message}`).join('\n'),
  );
  if (!result.ok) return;

  assert.equal(result.playbook.id, IDIOM_PACK_ID);
  assert.equal(result.playbook.version, IDIOM_PACK_VERSION);
  assert.equal(result.playbook.panel, 'panel/fields.yaml');
  assert.equal(result.playbook.tests, undefined, '不发行没有解释器的 tests 文件');

  const module = result.modules.find((item) => item.id === IDIOM_MODULE_ID);
  assert.ok(module);
  assert.deepEqual(module.when, ['direct_request']);
  assert.deepEqual(module.unless, []);
  assert.deepEqual(module.inject, ['turn_event', 'tool_receipt']);
  assert.equal(module.enabledBy, 'lookup.enabled');
  const first = module.tools[0];
  assert.ok(first !== undefined && isToolBinding(first), '第一个工具是实现绑定');
  assert.equal(first.implementation, 'builtin.local_dictionary');
  assert.deepEqual(first.permissions, ['dictionary.read_current_session']);
  assert.deepEqual(first.output, { text: 'string' });
});

/* ── 壳内往返 ───────────────────────────────────────────────────── */

test('壳内往返：导入→启用→授权→触发→执行→返回→卸载后档案仍在', async (t) => {
  const h = await harness(t, { activePack: '' });

  // 导入但未启用：包已经在数据目录里，壳还没挂它。
  assert.match(textOf(await callList(h.world, SESSION_A)), /未挂载任何包/);

  // 启用：真实宿主写 worlds.<id>.enabled 并保存 activePack；这里同时更新磁盘配置与内存后刷新。
  h.cfg.activePack = IDIOM_PACK_ID;
  const configPath = join(h.botDir, 'config.json');
  const configJson = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, any>;
  configJson.worlds['humanlike-remake'] = { enabled: true, activePack: IDIOM_PACK_ID, packsRoot: '' };
  writeFileSync(configPath, JSON.stringify(configJson));
  h.world.refresh();
  assert.equal(h.world.webUi().lamps?.find((lamp) => lamp.label === '包')?.state, 'online');
  // 数据目录里有一份同 id 用户副本、但没有替换批准：内置包生效并说明原因。
  assert.match(textOf(await callList(h.world, SESSION_A)), /内置包优先/);

  // A 级授权按会话生效：壳在未授权前不会挂载工具模块，所以先确认授权（#8 才有面板入口）。
  writeIdiomGrant(h.settingsPath);

  // 触发：直接问词义，当轮附注带出查梗模块正文。
  const note = await askA(h.host, '蓝灯是什么意思？');
  assert.equal(typeof note, 'string');
  assert.match(note as string, /本地查梗/);
  assert.equal(h.host.pushed.length, 1, '附注只 piggyback，不推即时事件');
  assert.equal(h.host.deferred.at(-1)?.spec.type, TURN_NOTE_TYPE);
  assert.equal(h.host.deferred.at(-1)?.trigger, 'piggyback');

  // 执行并返回：命中合成词典里的词条。
  const outcome = await execA(h.world);
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /本地词典：找到「蓝灯」/);
  assert.match(textOf(outcome), /指对方突然沉默/);
  assert.equal(existsSync(h.receiptsPath), true, '成功执行写回执');

  // 卸载：停世界、删包目录；档案（授权与回执）不动。
  await h.world.stop();
  await drainStale(h.host);
  rmSync(join(h.dataDir, 'humanlike-remake', 'packs', IDIOM_PACK_ID), { recursive: true, force: true });
  assert.equal(existsSync(h.settingsPath), true, '卸载不删授权档案');
  assert.equal(existsSync(h.receiptsPath), true, '卸载不删回执档案');
  assert.ok(h.host.store.range({ fromCursor: 1 }).length > 0, '会话记录仍在宿主事件库');

  // 用户副本删掉后，随壳分发的内置包仍在：壳回落到内置包，而不是「包不存在」。
  const packedAway = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  await packedAway.start(h.host);
  // 包目录被删是「不是本面板写入」的改动：先转只读并报告差异，人工确认后才继续。
  assert.match(textOf(await callList(packedAway, SESSION_A)), /启动基线异常/);
  const invokeAway = packedAway.webUi().invoke;
  assert.ok(invokeAway);
  await invokeAway('authorization', 'acceptBaseline', []);
  assert.ok(
    textOf(await callList(packedAway, SESSION_A)).includes(`${IDIOM_PACK_ID}@${IDIOM_PACK_VERSION}`),
    '用户副本删掉后回落到内置包',
  );
  const noPack = await callExec(packedAway, execArgs({ operationId: 'op-away' }), SESSION_A);
  assert.equal(isFailed(noPack), true);
  assert.doesNotMatch(textOf(noPack), /本地词典/);
  await packedAway.stop();
  await drainStale(h.host);

  // 真正不存在的包 id 仍然明确拒绝。
  const missing = new HumanlikeRemakeWorld({
    cfg: { ...h.cfg, activePack: 'no-such-pack' },
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  await missing.start(h.host);
  assert.match(textOf(await callList(missing, SESSION_A)), /未挂载任何包：包不存在/);
  await missing.stop();
  await drainStale(h.host);

  // 重装：同一 operationId 返回持久化的回执，不重新执行；新 id 仍能查到词条。
  installIdiomPack(h.dataDir);
  const reinstalled = new HumanlikeRemakeWorld({
    cfg: h.cfg,
    botDir: h.botDir,
    dataDir: h.dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
  });
  await reinstalled.start(h.host);
  // 重装包目录同样改了「已挂载包清单」：人工确认基线后再继续。
  const invokeReinstalled = reinstalled.webUi().invoke;
  assert.ok(invokeReinstalled);
  await invokeReinstalled('authorization', 'acceptBaseline', []);
  assert.match((await askA(h.host, '蓝灯是什么意思？')) ?? '', /本地查梗/);

  const readsBefore = h.host.storeReads();
  const replay = await callExec(reinstalled, execArgs(), SESSION_A);
  assert.equal(textOf(replay), textOf(outcome), '回执跨卸载重装仍在');
  assert.equal(h.host.storeReads(), readsBefore, '命中回执不重新执行实现');

  // 同一内容换新 operationId：仍复用回执，不重发副作用。
  const sameContent = await callExec(reinstalled, execArgs({ operationId: 'op-2' }), SESSION_A);
  assert.equal(textOf(sameContent), textOf(outcome), '同一去重键换 id 也复用回执');
  assert.equal(h.host.storeReads(), readsBefore, '同一去重键不重新执行');

  // 不同内容才会重新执行。
  const fresh = await callExec(reinstalled, execArgs({ operationId: 'op-3', args: { term: '量子玫瑰' } }), SESSION_A);
  assert.equal(isFailed(fresh), false, textOf(fresh));
  assert.equal(h.host.storeReads(), readsBefore + 1, '不同内容才重新执行');
  await reinstalled.stop();
});

test('未命中：明确说本地没查到，不推断词义不存在', async (t) => {
  const h = await harness(t, { grant: true });
  assert.match((await askA(h.host, '量子玫瑰是什么意思？')) ?? '', /本地查梗/);

  const outcome = await execA(h.world, execArgs({ args: { term: '量子玫瑰' } }));
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /本地没查到「量子玫瑰」/);
  assert.match(textOf(outcome), /不代表它不存在/);
});

/* ── 反例：每条一条测试 ─────────────────────────────────────────── */

test('反例：只引用别人提问（quoted_only）时不挂载', async (t) => {
  const h = await harness(t, { grant: true });

  const question = '蓝灯是什么意思？';
  const note = await askA(h.host, question, { quote: question });
  assert.equal(note, null, '只引用别人的提问不挂载');
  assert.doesNotMatch(textOf(await callList(h.world, SESSION_A)), /lookup/);

  const readsBefore = h.host.storeReads();
  const outcome = await execA(h.world);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /触发条件不满足/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
  assert.equal(h.host.storeReads(), readsBefore);
});

test('反例：普通闲聊不挂载', async (t) => {
  const h = await harness(t, { grant: true });

  assert.equal(await askA(h.host, '今天天气不错'), null);
  const outcome = await execA(h.world);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /触发条件不满足/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
});

test('反例：模块关闭时不挂载', async (t) => {
  const h = await harness(t, { grant: true, modules: { 'lookup.enabled': false } });

  assert.equal(await askA(h.host, '蓝灯是什么意思？'), null);
  assert.doesNotMatch(textOf(await callList(h.world, SESSION_A)), /lookup/);

  const readsBefore = h.host.storeReads();
  const outcome = await execA(h.world);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /已停用/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
  assert.equal(h.host.storeReads(), readsBefore);
});

test('反例：包未启用时不挂载', async (t) => {
  const h = await harness(t, { activePack: '', grant: true });

  assert.equal(await askA(h.host, '蓝灯是什么意思？'), null);
  assert.match(textOf(await callList(h.world, SESSION_A)), /未挂载任何包/);
  assert.equal(h.world.envPromptVars(), null);

  const outcome = await execA(h.world);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /包未挂载/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
});

test('反例：未授权的 exec 无数据返回', async (t) => {
  const h = await harness(t);

  const outcome = await execA(h.world);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /未授权/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
  assert.equal(h.host.storeReads(), 0, '未授权不执行实现');
});

test('反例：跨会话读取无数据（另一个会话没有授权）', async (t) => {
  const h = await harness(t, { grant: true, grantScopes: [SESSION_A] });
  assert.match((await askA(h.host, '蓝灯是什么意思？')) ?? '', /本地查梗/);

  const readsBefore = h.host.storeReads();
  const outcome = await callExec(h.world, execArgs(), SESSION_B);
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /未授权/);
  assert.doesNotMatch(textOf(outcome), /本地词典/);
  assert.equal(h.host.storeReads(), readsBefore, 'A 级授权不跨会话');
});

test('会话隔离：另一个会话即使有授权也读不到本会话的词典', async (t) => {
  const h = await harness(t, { grant: true, grantScopes: [SESSION_A, SESSION_B] });

  // A 的词典在事件库里；A 问一句，建立 A 的当轮范围。
  assert.match((await askA(h.host, '蓝灯是什么意思？')) ?? '', /本地查梗/);
  // B 也有授权、也有当轮上下文，但发送者范围是 B 的。
  await askB(h.host, '在吗？');

  const outcome = await callExec(h.world, execArgs({ operationId: 'op-b' }), SESSION_B);
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /本地没查到「蓝灯」/);
  assert.doesNotMatch(textOf(outcome), /指对方突然沉默/, 'B 读不到 A 的词条');
});

/* ── 词典边界 ──────────────────────────────────────────────────── */

test('早先的提问不算词条：不只看本批', async (t) => {
  const h = await harness(t, { grant: true, events: [] });

  // 上一轮的提问（不在本批）里出现该词：不能变成下一轮查到的词条。
  await askA(h.host, '蓝灯是什么意思？');
  // 再问一次；本批边界只排第二封，第一封要靠问句判定排除。
  await askA(h.host, '蓝灯是什么意思？');

  const outcome = await execA(h.world);
  assert.match(textOf(outcome), /本地没查到「蓝灯」/);
});

test('历史边界是开区间：等于本批起始游标的来信不算词条', async (t) => {
  const h = await harness(t, { grant: true, events: [] });

  // 同一批里：第一封（游标 = 本批起点）带词条形状但不像问句，第二封才是提问。
  // 只有开区间边界能排除第一封；问句判定只排第二封。
  await pushIncoming(h.host, '词典：紫灯 = 提问本身不该是词条', { senderKey: SENDER_A, sessionKey: SESSION_A });
  await askA(h.host, '紫灯是什么意思？');
  assert.match(textOf(await execA(h.world, execArgs({ args: { term: '紫灯' } }))), /本地没查到「紫灯」/);

  // 下一条非提问来信在边界之前，能被查到：先把它消费成历史，再提问。
  await h.host.pushEvent({
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    text: '词典：蓝灯 = 真正的词条',
    senderKey: SENDER_A,
    meta: { sessionKey: SESSION_A },
  });
  await askA(h.host, '今天天气不错');
  await askA(h.host, '蓝灯是什么意思？');
  assert.match(textOf(await execA(h.world, execArgs({ operationId: 'op-2' }))), /真正的词条/);
});

test('历史窗口先过滤再截断：本批重复词与别的会话的旧命中不挤掉本会话词条', async (t) => {
  const h = await harness(t, { grant: true, events: [] });

  // 别的会话的 10 条同词噪声排在本会话词条之前。
  for (let index = 0; index < 10; index += 1) {
    await h.host.pushEvent({
      type: 'test.message',
      ts: new Date(0).toISOString(),
      source: 'test',
      text: `蓝灯 别处的旧消息 ${index}`,
      senderKey: SENDER_B,
      meta: { sessionKey: SESSION_B },
    });
  }
  await h.host.pushEvent({
    type: 'test.message',
    ts: new Date(0).toISOString(),
    source: 'test',
    text: '词典：蓝灯 = 本会话的词条',
    senderKey: SENDER_A,
    meta: { sessionKey: SESSION_A },
  });
  // 先消费掉这批历史（推进游标），之后的重复词才属于新的一批。
  await askA(h.host, '今天天气不错');

  // 本批里重复出现该词，且它们比历史词条更新。
  for (let index = 0; index < 10; index += 1) {
    await pushIncoming(h.host, `本批重复蓝灯 ${index}`, { senderKey: SENDER_A, sessionKey: SESSION_A });
  }
  await askA(h.host, '蓝灯是什么意思？');

  const outcome = await execA(h.world);
  assert.match(textOf(outcome), /本会话的词条/, '先过滤再截断，不因前 5 条噪声误报没查到');
  assert.doesNotMatch(textOf(outcome), /别处的旧消息|本批重复/);
});

/* ── 成本 ──────────────────────────────────────────────────────── */

test('未触发：模块正文为 0，但目录、list 与冷启动仍计成本', async (t) => {
  const h = await harness(t, { grant: true });

  assert.equal(await askA(h.host, '今天天气不错'), null, '未触发不投递附注');
  assert.equal(h.world.envPromptVars(), null, '没有 static_prefix 模块就没有前缀正文');

  const listed = textOf(await callList(h.world, SESSION_A));
  assert.ok(utf8Length(listed) > 0, 'list 回执仍有成本');
  assert.ok(listed.includes(`可用能力（包 ${IDIOM_PACK_ID}@${IDIOM_PACK_VERSION}，会话 sess-a）：`));
  assert.match(listed, /（没有可用能力）/);
  assert.doesNotMatch(listed, /本地查梗/, '未挂载模块的正文不出现在 list');

  // 冷启动照常读包、静态校验、登记实现，只是不挂载模块。
  const loaded = loadPack({ dataDir: h.dataDir, packsRoot: '', activePack: IDIOM_PACK_ID });
  assert.equal(loaded.ok, true);
  const lamp = h.world.webUi().lamps?.find((item) => item.label === '包');
  assert.equal(lamp?.state, 'online');

  // 同一轮再确认：前缀与附注都是 0 字符，成本只在目录/list/冷启动。
  assert.equal(utf8Length(h.world.envPromptVars()?.['humanlike_static_prefix'] ?? ''), 0);
});
