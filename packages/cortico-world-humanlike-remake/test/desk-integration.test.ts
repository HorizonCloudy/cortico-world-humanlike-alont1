import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import client from '../webui/client.js';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import { deskCopy, ISOLATION_OPTIONS } from 'humanlike-playbook-schema';
import { deskSnapshot, type DeskFacts } from '../src/desk.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { packHarness } from './helpers/pack-harness.ts';
import { writePack } from './helpers/pack.ts';
import { callExec, textOf } from './helpers/world.ts';
import { writeSettings } from './helpers/grants.ts';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const facts: DeskFacts = {
  pack: { id: 'demo', version: '0.1.0' }, mounting: false,
  busy: false, locked: false, lastReceiptSucceeded: false, baselineState: 'ok', writable: true,
};

async function mounted(t: TestContext) {
  const h = await packHarness(t, {
    dataDirPrefix: 'desk-data-', botDirPrefix: 'desk-bot-',
    cfg: { enabled: true, activePack: 'humanlike-default', packsRoot: '' },
    writeSettings: (path, now) => writeSettings(path, {}, now),
  });
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  const desk = (method: string, args: unknown[] = []) => invoke('desk', method, args);
  const snapshot = () => desk('snapshot') as Promise<ReturnType<typeof deskSnapshot> & {
    facts: { families: Record<string, string> };
  }>;
  return { ...h, desk, snapshot };
}

/** 写一个用户包到用户包根并确认基线（#117 后家族包已并入默认包，用用户包测切包/归属）。 */
async function addUserPack(
  h: Awaited<ReturnType<typeof mounted>>,
  id = 'user-pack',
): Promise<void> {
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), { id, version: '1.0.0' });
  await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
}

test('默认包聚合五个家族面板：归属正确，切到用户包后拒绝旧卡', async (t) => {
  const h = await mounted(t);
  // #117：五个家族面板都归属默认包，初始快照就能读到各自档案。
  const owners: Record<string, string> = {};
  for (const panel of ['memory', 'humanizer', 'social', 'corpus', 'emotion']) {
    const owner = (await h.snapshot()).facts.families[panel];
    assert.ok(owner?.startsWith('humanlike-default@0.1.0/'), `${panel}: ${owner}`);
    owners[panel] = owner;
    const method = panel === 'memory' ? 'status' : 'snapshot';
    const state = await h.desk('call', [panel, method, [], owner]) as { pack: { id: string } };
    assert.equal(state.pack.id, 'humanlike-default');
  }
  await addUserPack(h);
  await h.desk('call', ['packs', 'selectPack', [{ packId: 'user-pack' }]]);
  // 切到没有家族模块的用户包：旧归属全部失效，旧卡被拒。
  assert.deepEqual((await h.snapshot()).facts.families, {});
  for (const panel of ['memory', 'humanizer', 'social', 'corpus', 'emotion']) {
    const method = panel === 'memory' ? 'status' : 'snapshot';
    await assert.rejects(h.desk('call', [panel, method, [], owners[panel]]), /归属已经变化/);
  }
  await assert.rejects(h.desk('call', ['packs', 'list', [], 'fake']), /归属已经变化/);
});

test('主动联系坏档只报错，不锁死装订台，不改写原文，修复后可刷新', async (t) => {
  const h = await mounted(t);
  const dir = join(h.dataDir, 'humanlike-remake');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'proactive.json');
  const saved = existsSync(path) ? readFileSync(path) : null;
  writeFileSync(path, '{bad');
  const snap = await h.snapshot();
  assert.equal(snap.moment, 'error');
  assert.match(snap.why, /主动联系/);
  assert.ok(await h.desk('call', ['receipts', 'recent', []]));
  assert.equal(readFileSync(path, 'utf8'), '{bad');
  if (saved) writeFileSync(path, saved);
  else rmSync(path);
  assert.notEqual((await h.snapshot()).moment, 'error');
});

/** 用宿主控件逐个追踪真实监听函数，不能只数剩下几个 iframe。 */
function browser(t: TestContext, initial: string, invoke: (method: string, args: unknown[]) => unknown) {
  const dom = new JSDOM('<body><div id="root"></div><div id="overlay"></div></body>');
  const { document: doc } = dom.window;
  const root = doc.getElementById('root')!;
  const controller = new dom.window.AbortController();
  const listeners = new Set<unknown>();
  const win = dom.window as unknown as Record<'addEventListener' | 'removeEventListener', (...args: unknown[]) => void>;
  const add = win.addEventListener.bind(win);
  const remove = win.removeEventListener.bind(win);
  win.addEventListener = (...args) => {
    if (args[0] === 'message') listeners.add(args[1]);
    add(...args);
  };
  win.removeEventListener = (...args) => {
    if (args[0] === 'message') listeners.delete(args[1]);
    remove(...args);
  };
  const memo = { get: (key: string, fallback: unknown) => (key === 'desk-handle' ? initial : fallback) as never, set: () => {} };
  const ui = createWebUi({ memo, overlayHost: doc.getElementById('overlay')!, signal: controller.signal, doc });
  const mount = client.panels.desk!.mount({
    ui, root, memo, signal: controller.signal,
    invoke: async (method: string, args: unknown[] = []) => method === 'copy' ? deskCopy() : invoke(method, args),
  } as never) as unknown as { dispose: () => void };
  t.after(() => { mount.dispose(); controller.abort(); dom.window.close(); });
  const click = async (selector: string) => {
    const el = root.querySelector<HTMLElement>(selector);
    assert.ok(el, selector);
    el.click();
    await flush();
  };
  return { root, doc, listeners, mount, click };
}

const empty = { authorization: [], memoryReview: [], socialReview: [], proactive: [] };
const entry = {
  packId: 'demo', moduleId: 'life', version: '0.1.0', enabled: true,
  title: '作息', uiPath: 'ui.html', scriptPath: null, hasView: false,
};

for (const pending of ['none', 'list', 'load'] as const) {
  test(`换包后卸载旧面板，迟到的 ${pending} 不能遗留帧监听`, async (t) => {
    let generation = 0;
    let resume: (() => void) | undefined;
    const { root, listeners, mount, click } = browser(t, 'content', async (method, [panel, rpc]) => {
      if (method === 'snapshot') {
        // 模拟挂载身份改变，触发旧面板卸载。
        const active = { ...facts, mountKey: 'demo-' + generation };
        return deskSnapshot(active, empty);
      }
      if (panel !== 'pack-ui') return rpc === 'panel' ? { cost: null } : [];
      if (generation === 0 && rpc === pending) await new Promise<void>((done) => { resume = done; });
      if (rpc === 'list') return { pack: facts.pack, entries: [entry] };
      return { ...entry, html: '<p>内容</p>', script: null, svg: null, actions: [] };
    });
    await flush();
    if (pending !== 'none') assert.ok(resume);
    assert.equal(listeners.size, pending === 'none' ? 1 : 0);
    for (generation = 1; generation <= 3; generation++) {
      await click('.bd-moment button');
      assert.equal(root.querySelectorAll('[data-panel="pack-ui"] iframe').length, 1);
      assert.equal(listeners.size, 1, '换包后只保留新面板的监听');
    }
    mount.dispose();
    assert.equal(listeners.size, 0);
    resume?.();
    await flush();
    assert.equal(listeners.size, 0, '迟到回执不能重挂帧');
  });
}

test('装订台保存阻断后销毁原沙箱帧，静态内容保留，旧监听不残留', async (t) => {
  let blocked = false;
  const { root, listeners } = browser(t, 'content', (method, [panel, rpc]) => {
    if (method === 'snapshot') return deskSnapshot(facts, empty);
    if (panel === 'pack-ui') {
      if (rpc === 'list') return { pack: facts.pack, entries: [{
        ...entry, scriptPath: blocked ? null : 'card.js', scriptBlocked: blocked,
      }] };
      return { ...entry, html: '<p>静态内容</p>', script: blocked ? null : '/*合成脚本*/', actions: [] };
    }
    if (rpc === 'panel') return { cost: null };
    if (rpc === 'isolation') return {
      pack: { ...facts.pack, hash: 'h' }, options: ISOLATION_OPTIONS,
      choice: { level: 'worker', needsPrompt: false, changed: false },
    };
    if (rpc === 'setIsolation') {
      blocked = true;
      return { choice: { level: 'block', needsPrompt: false, changed: false } };
    }
    return [];
  });
  await flush();
  const frame = () => root.querySelector<HTMLIFrameElement>('[data-panel="pack-ui"] iframe')!;
  const old = frame();
  assert.ok(old.srcdoc.includes('合成脚本'));
  const press = async (text: string) => {
    const button = [...root.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
    assert.ok(button, text);
    button.click();
    await flush();
  };
  await press('设置');
  await press('读取隔离级别');
  const choice = root.querySelector<HTMLOptionElement>('option[value="worker"]')!.parentElement as HTMLSelectElement;
  choice.value = 'block';
  choice.dispatchEvent(new choice.ownerDocument.defaultView!.Event('change'));
  await press('保存隔离级别');
  assert.ok(blocked);
  assert.ok(root.querySelector('.bd-drawer--settings')?.textContent?.includes('隔离级别已保存'));
  assert.equal(old.isConnected, false);
  assert.ok(frame().srcdoc.includes('静态内容'));
  assert.ok(!frame().srcdoc.includes('合成脚本'));
  assert.equal(listeners.size, 1);
});

test('点先不不写，点拒绝只向当前请求发一次 deny', async (t) => {
  const calls: unknown[][] = [];
  const authorization = [{ id: 'example', level: 'B', tool: { moduleId: 'life', toolId: 'example' } }];
  const { root, click } = browser(t, 'now', (method, args) => {
    if (method === 'snapshot') return deskSnapshot(facts, { ...empty, authorization });
    calls.push(args);
    return {};
  });
  await flush();
  const press = async (label: string) => {
    const button = [...root.querySelectorAll<HTMLButtonElement>('.bd-lit button')].find((el) => el.textContent === label);
    assert.ok(button, label);
    button.click();
    button.click();
    await flush();
  };
  await press('先不');
  assert.deepEqual(calls, []);
  await click('.bd-stacked .bd-slip');
  await press('拒绝');
  assert.deepEqual(calls, [['authorization', 'deny', ['example']]]);
});

test('授权卡按真实权限时长显示，拒绝后不把历史记录重新摆成待办', async (t) => {
  const h = await mounted(t);
  for (const [moduleId, toolId, level, duration] of [
    ['learn', 'learn_query', 'B', /本次启用期间.*8 小时，重启失效/],
    ['real', 'real_env', 'C', /会话 sess-1.*仅一次/],
  ] as const) {
    await h.desk('call', ['authorization', 'setModule', [{ key: moduleId + '.enabled', enabled: true }]]);
    const outcome = await callExec(h.world, {
      operationId: 'ask-' + toolId, moduleId, toolId, packVersion: '0.1.0',
      args: moduleId === 'real' ? {} : { query: '测试' },
    });
    assert.match(textOf(outcome), /未授权/);
    const { waiting } = await h.snapshot();
    assert.equal(waiting.length, 1);
    const card = waiting[0]!;
    assert.equal(card.family, level + ' 级授权');
    assert.ok('result' in card);
    assert.match(String(card.result), duration);
    await h.desk('call', ['authorization', 'deny', card.denyArgs]);
    assert.equal((await h.snapshot()).waiting.length, 0);
  }
});

test('装订台实际点击切包，更新宿主选择并撤下旧包内容', async t => {
  const h = await mounted(t);
  await addUserPack(h);
  const { root } = browser(t, 'content', (method, args) => h.desk(method, args));
  await flush();
  const row = [...root.querySelectorAll('.bd-packcard')].find(
    item => item.querySelector('.bd-packcard-id')?.textContent === 'user-pack',
  );
  assert.ok(row);
  const button = [...row.querySelectorAll('button')].find(item => item.textContent === '设为当前包');
  assert.ok(button);
  button.click();
  await flush();
  assert.equal(h.cfg.activePack, 'user-pack');
  // 切到用户包后不再归属任何家族面板，页脚显示新包。
  assert.deepEqual((await h.snapshot()).facts.families, {});
  assert.match(root.querySelector('.bd-footer-left')?.textContent ?? '', /当前包 user-pack@/);
  assert.doesNotMatch(root.textContent ?? '', /预览组合|保存组合|加入扩展/);
});

test('切包已保存后请求报错，装订台和包列表一起刷新并保留原错误', async t => {
  const h = await mounted(t);
  await addUserPack(h);
  let snapshots = 0;
  let saved = false;
  const { root } = browser(t, 'content', async (method, args) => {
    if (method === 'snapshot') snapshots++;
    const result = await h.desk(method, args);
    if (method === 'call' && args[1] === 'selectPack') {
      saved = true;
      throw new Error('写后核对失败');
    }
    if (saved && method === 'call' && args[1] === 'list') {
      return { ...result as object, blockedReason: '需要核对基线' };
    }
    return result;
  });
  await flush();
  const before = snapshots;
  const row = [...root.querySelectorAll('.bd-packcard')].find(
    item => item.querySelector('.bd-packcard-id')?.textContent === 'user-pack',
  );
  const button = [...row!.querySelectorAll('button')].find(item => item.textContent === '设为当前包');
  assert.ok(button);
  button.click();
  await flush();
  assert.equal(h.cfg.activePack, 'user-pack');
  assert.ok(snapshots > before);
  assert.match(root.textContent ?? '', /当前包：user-pack/);
  assert.match(root.textContent ?? '', /只读：需要核对基线/);
  assert.match(root.textContent ?? '', /写后核对失败/);
});

/* ── 外部审查 #135：装订台按钮级的基线刷新与切包反馈 ───────────── */

const waitFor = async (check: () => boolean, message: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await flush();
  }
  assert.fail(message);
};

const waitForAsync = async <T>(check: () => Promise<T | undefined>, message: string): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await flush();
  }
  throw new Error(message);
};

const clickHandle = async (root: HTMLElement, label: string): Promise<void> => {
  const handle = [...root.querySelectorAll<HTMLButtonElement>('.bd-handle')]
    .find((el) => el.textContent?.includes(label));
  assert.ok(handle, `把手 ${label}`);
  handle.click();
  await flush();
};

const clickButton = async (root: ParentNode, label: string): Promise<HTMLButtonElement> => {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')]
    .find((el) => el.textContent?.includes(label));
  assert.ok(button, `按钮 ${label}`);
  button.click();
  await flush();
  return button;
};

const packButton = (root: ParentNode, id: string): HTMLButtonElement => {
  const row = [...root.querySelectorAll('.bd-packcard')]
    .find((item) => item.querySelector('.bd-packcard-id')?.textContent === id);
  assert.ok(row, `包 ${id}`);
  const button = [...row.querySelectorAll<HTMLButtonElement>('button')]
    .find((item) => item.textContent === '设为当前包');
  assert.ok(button, `设为当前包：${id}`);
  return button;
};

test('切包被拒后设置立刻出现基线差异与确认入口，核对后可重试（135-04）', async (t) => {
  const h = await mounted(t);
  await addUserPack(h);
  const configPath = join(h.botDir, 'config.json');
  const data = JSON.parse(readFileSync(configPath, 'utf8')) as {
    worlds: Record<string, Record<string, unknown>>;
  };
  // 运行中另一路改了磁盘上的其他配置（如 proactive.enabled）。
  data.worlds['humanlike-remake'] = {
    ...data.worlds['humanlike-remake'],
    proactive: { enabled: false },
  };
  writeFileSync(configPath, JSON.stringify(data));
  const { root } = browser(t, 'settings', (method, args) => h.desk(method, args));
  await waitFor(() => (root.textContent ?? '').includes('启动基线'), '设置先显示基线正常');
  await clickHandle(root, '内容');
  await waitFor(() => root.querySelectorAll('.bd-packcard').length > 0, '包列表加载');
  packButton(root, 'user-pack').click();
  await waitFor(() => (root.textContent ?? '').includes('配置已有其他改动'), '切包被拒并提示核对基线');
  assert.equal(h.cfg.activePack, 'humanlike-default');

  // 不刷新浏览器，进入设置：差异与「确认并重建基线」入口都应在。
  await clickHandle(root, '设置');
  await waitFor(
    () => [...root.querySelectorAll('button')].some((el) => el.textContent?.includes('确认并重建基线')),
    '设置出现确认并重建基线',
  );
  assert.match(root.textContent ?? '', /worlds 配置段/);
  await clickButton(root, '确认并重建基线');
  await waitFor(
    () => ![...root.querySelectorAll('button')].some((el) => el.textContent?.includes('确认并重建基线')),
    '确认后差异入口消失',
  );

  // 核对完成后可重试切包。
  await clickHandle(root, '内容');
  await waitFor(() => root.querySelectorAll('.bd-packcard').length > 0, '重试前包列表可见');
  packButton(root, 'user-pack').click();
  await waitFor(() => (root.textContent ?? '').includes('已把 user-pack 设为当前包'), '界面显示切包成功');
  await waitFor(
    () => (root.querySelector('.bd-footer-left')?.textContent ?? '').includes('当前包 user-pack@'),
    '页脚更新为新包',
  );
  assert.equal(h.cfg.activePack, 'user-pack');
  assert.equal((await h.snapshot()).facts.pack?.id, 'user-pack');
});

test('缺基线确认重建后，装订台页脚、挂载包与只读标志无需刷新即与服务端一致（135-05）', async (t) => {
  const h = await packHarness(t, {
    dataDirPrefix: 'desk-baseline-', botDirPrefix: 'desk-baseline-bot-',
    cfg: { enabled: true, activePack: 'new-b', packsRoot: '' },
    writeSettings: (path, now) => writeSettings(path, {}, now),
    start: false,
  });
  const dir = join(h.dataDir, 'humanlike-remake');
  writePack(join(dir, 'packs'), { id: 'old-a', version: '1.0.0' });
  writePack(join(dir, 'packs'), { id: 'new-b', version: '1.0.0' });
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: h.dataDir }));
  writeFileSync(
    join(dir, 'composition.json'),
    JSON.stringify(integrity.sign({
      formatVersion: 1, primary: 'old-a',
      extensions: [{ id: 'new-b', enabled: true }], overrides: [],
    })),
  );
  await h.world.start(h.host);
  const desk = (method: string, args: unknown[] = []): Promise<unknown> =>
    h.world.webUi().invoke!('desk', method, args);
  const snap0 = await desk('snapshot') as {
    facts: { baselineState: string; writable: boolean; pack?: { id: string } };
    footer: string;
  };
  assert.equal(snap0.facts.baselineState, 'anomaly');
  assert.equal(snap0.facts.writable, false);
  assert.equal(snap0.facts.pack, undefined);
  assert.match(snap0.footer, /没有挂载包/);

  // 先看已安装包（内容），再到设置确认重建基线。
  const { root } = browser(t, 'content', (method, args) => desk(method, args));
  await waitFor(() => root.querySelectorAll('.bd-packcard').length >= 2, '已安装包列表加载');
  assert.match(root.querySelector('.bd-footer-left')?.textContent ?? '', /没有挂载包/);
  await clickHandle(root, '设置');
  await waitFor(
    () => [...root.querySelectorAll('button')].some((el) => el.textContent?.includes('确认并重建基线')),
    '设置出现确认并重建基线',
  );
  await clickButton(root, '确认并重建基线');

  // 不刷新浏览器：页脚、挂载包、只读标志与服务端一致。
  const snap1 = await waitForAsync(async () => {
    const snap = await desk('snapshot') as typeof snap0;
    return snap.facts.baselineState === 'ok' && snap.facts.pack?.id === 'old-a' ? snap : undefined;
  }, '服务端重建后已迁移到 old-a');
  assert.equal(snap1.facts.writable, true);
  await waitFor(
    () => (root.querySelector('.bd-footer-left')?.textContent ?? '').includes('当前包 old-a@1.0.0'),
    '页脚显示新挂载包',
  );
  await waitFor(
    () => (root.querySelector('.bd-footer-left')?.textContent ?? '').includes('启动基线与记录一致'),
    '页脚基线恢复正常',
  );
  const packsBox = root.querySelector('.bd-drawer--content [data-panel="packs"]') ?? root;
  await waitFor(
    () => (packsBox.textContent ?? '').includes('当前包：old-a'),
    '包列表刷新为新选择',
  );
  assert.doesNotMatch(packsBox.textContent ?? '', /只读：/);
  const list = await desk('call', ['packs', 'list', []]) as {
    activePack: string; blockedReason: string | null;
  };
  assert.equal(list.activePack, 'old-a');
  assert.equal(list.blockedReason, null);
});

test('装订台点击已退役第 1 版包不会给出切换成功反馈（135-07）', async (t) => {
  const h = await mounted(t);
  const packsRoot = join(h.dataDir, 'humanlike-remake', 'packs');
  const dir = writePack(packsRoot, { id: 'retired-pack', version: '1.0.0' });
  writeFileSync(
    join(dir, 'playbook.yaml'),
    readFileSync(join(dir, 'playbook.yaml'), 'utf8').replace('schemaVersion: 2', 'schemaVersion: 1'),
  );
  const { root } = browser(t, 'content', (method, args) => h.desk(method, args));
  await waitFor(
    () => [...root.querySelectorAll('.bd-packcard')]
      .some((item) => item.querySelector('.bd-packcard-id')?.textContent === 'retired-pack'),
    '旧版包出现在包列表',
  );
  packButton(root, 'retired-pack').click();
  await waitFor(
    () => (root.textContent ?? '').includes('无法挂载') || (root.textContent ?? '').includes('选择包被拒'),
    '界面显示拒绝原因',
  );
  assert.equal(h.cfg.activePack, 'humanlike-default');
  assert.doesNotMatch(root.textContent ?? '', /已把 retired-pack 设为当前包/);
  assert.equal((await h.snapshot()).facts.pack?.id, 'humanlike-default');
});

test('卸载因基线异常被拒时刷新装订台与设置并保留卸载错误（CR-04）', async (t) => {
  const h = await packHarness(t, {
    dataDirPrefix: 'desk-uninstall-',
    botDirPrefix: 'desk-uninstall-bot-',
    cfg: { enabled: true, activePack: 'user-pack', packsRoot: '' },
    writeSettings: (path, now) => writeSettings(path, {}, now),
    start: false,
  });
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), { id: 'user-pack', version: '1.0.0' });
  await h.world.start(h.host);
  const invoke = h.world.webUi().invoke!;
  const desk = (method: string, args: unknown[] = []): Promise<unknown> => invoke('desk', method, args);
  let snapshots = 0;
  const { root, doc } = browser(t, 'content', (method, args) => {
    if (method === 'snapshot') snapshots += 1;
    return desk(method, args);
  });
  await waitFor(() => root.querySelectorAll('.bd-packcard').length > 0, '已安装包列表加载');
  // 卸载分区在「等你」抽屉。
  await clickHandle(root, '等你');
  await waitFor(
    () => root.querySelector('input[placeholder="要卸载的用户包 id"]') !== null,
    '卸载区出现',
  );
  const input = root.querySelector<HTMLInputElement>('input[placeholder="要卸载的用户包 id"]');
  assert.ok(input, '卸载输入框');
  input.value = 'user-pack';
  input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input', { bubbles: true }));
  await clickButton(root, '预览卸载');
  await waitFor(() => (root.textContent ?? '').includes('卸载 user-pack'), '卸载预览出现');
  assert.match(root.querySelector('.bd-footer-left')?.textContent ?? '', /当前包 user-pack@1\.0\.0/);
  // 预览后基线文件消失：确认卸载被拒（ok:false 且无 partial），服务端基线转异常。
  rmSync(join(h.dataDir, 'humanlike-remake', 'baseline.json'), { force: true });
  const before = snapshots;
  // JSDOM 的 EventTarget 只认它自己 realm 的 AbortSignal；浮层内部 new AbortController()
  // 走 Node 全局，确认操作期间临时换成 JSDOM 的构造器，结束后还原。
  const win = root.ownerDocument.defaultView!;
  const NodeAbortController = globalThis.AbortController;
  const globalScope = globalThis as unknown as { AbortController: typeof AbortController };
  globalScope.AbortController = win.AbortController as unknown as typeof AbortController;
  try {
    await clickButton(root, '确认卸载');
    await waitFor(() => doc.querySelector('.confirm-card') !== null, '确认框出现');
    const buttons = [...doc.querySelectorAll<HTMLButtonElement>('.confirm-card button')];
    const proceed = buttons[buttons.length - 1];
    assert.ok(proceed, '确认按钮');
    proceed.click();
    await waitFor(() => (root.textContent ?? '').includes('卸载未完成'), '卸载错误保留');
  } finally {
    globalScope.AbortController = NodeAbortController;
  }
  assert.match(root.textContent ?? '', /未做任何改动|基线/);
  assert.ok(snapshots > before, '装订台快照已重读');
  await waitFor(
    () => (root.querySelector('.bd-footer-left')?.textContent ?? '').includes('启动基线anomaly'),
    '页脚显示基线异常',
  );
  await clickHandle(root, '设置');
  await waitFor(
    () => [...root.querySelectorAll('button')].some((el) => el.textContent?.includes('确认并重建基线')),
    '设置出现确认并重建基线',
  );
  assert.match(root.textContent ?? '', /卸载未完成/);
  assert.equal(h.cfg.activePack, 'user-pack');
});
