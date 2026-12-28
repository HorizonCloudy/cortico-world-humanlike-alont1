import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import client from '../webui/client.js';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import { deskCopy, ISOLATION_OPTIONS } from 'humanlike-playbook-schema';
import { deskSnapshot, type DeskFacts } from '../src/desk.ts';
import { packHarness } from './helpers/pack-harness.ts';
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

test('主包不带可选面板，逐个切包后能读到对应档案，移除后拒绝旧卡', async (t) => {
  const h = await mounted(t);
  assert.deepEqual((await h.snapshot()).facts.families, {});
  for (const panel of ['memory', 'humanizer', 'social', 'corpus', 'emotion']) {
    const packId = 'humanlike-' + panel;
    await h.desk('call', ['packs', 'selectPack', [{ packId }]]);
    const owner = (await h.snapshot()).facts.families[panel];
    assert.ok(owner?.startsWith(packId + '@'), panel);
    const method = panel === 'memory' ? 'status' : 'snapshot';
    const state = await h.desk('call', [panel, method, [], owner]) as { pack: { id: string } };
    assert.equal(state.pack.id, packId);
    await h.desk('call', ['packs', 'selectPack', [{ packId: 'humanlike-default' }]]);
    await assert.rejects(h.desk('call', [panel, method, [], owner]), /归属已经变化/);
    assert.deepEqual((await h.snapshot()).facts.families, {});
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
  const { root } = browser(t, 'content', (method, args) => h.desk(method, args));
  await flush();
  const row = [...root.querySelectorAll('.bd-packcard')].find(
    item => item.querySelector('.bd-packcard-id')?.textContent === 'humanlike-memory',
  );
  assert.ok(row);
  const button = [...row.querySelectorAll('button')].find(item => item.textContent === '设为当前包');
  assert.ok(button);
  button.click();
  await flush();
  assert.equal(h.cfg.activePack, 'humanlike-memory');
  assert.match((await h.snapshot()).facts.families.memory, /^humanlike-memory@/);
  assert.doesNotMatch(root.textContent ?? '', /预览组合|保存组合|加入扩展/);
});

test('切包已保存后请求报错，装订台和包列表一起刷新并保留原错误', async t => {
  const h = await mounted(t);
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
    item => item.querySelector('.bd-packcard-id')?.textContent === 'humanlike-memory',
  );
  const button = [...row!.querySelectorAll('button')].find(item => item.textContent === '设为当前包');
  assert.ok(button);
  button.click();
  await flush();
  assert.equal(h.cfg.activePack, 'humanlike-memory');
  assert.ok(snapshots > before);
  assert.match(root.textContent ?? '', /当前包：humanlike-memory/);
  assert.match(root.textContent ?? '', /只读：需要核对基线/);
  assert.match(root.textContent ?? '', /写后核对失败/);
});
