/**
 * 装订台：五个抽屉声明、转发允许表与真实分派一致、时刻与等你队列、浏览器产物成对。
 *
 * 浏览器端用宿主的真实 ctx.ui（createWebUi）+ JSDOM 跑一遍，不手搓 ui 桩：
 * 手搓的桩会把 API 用错的地方藏起来。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import { DESK_GLOSSARY, DESK_HANDLE_SPECS, deskCopy } from 'humanlike-playbook-schema';
import {
  DESK_DRAWER_CONTENT,
  DESK_FORWARD_TABLE,
  DESK_OWN_METHODS,
  DESK_PANEL_ID,
  DESK_PANEL_IDS,
  authorizationWaiting,
  deskForward,
  deskSnapshot,
  deskWhy,
  isDeskPanel,
  proactiveWaiting,
  reviewWaiting,
  type DeskFacts,
} from '../src/desk.ts';
import { AUTHORIZATION_PANEL } from '../src/authorization/panel.ts';
import { RECEIPTS_PANEL } from '../src/receipts.ts';
import { PROACTIVE_PANEL } from '../src/proactive/panel.ts';
import { MEMORY_PANEL } from '../src/implementations/memory/panel.ts';
import { SOCIAL_PANEL } from '../src/implementations/social/panel.ts';
import { PACKS_PANEL } from '../src/packs/panel.ts';
import client from '../webui/client.js';
import type { TestContext } from 'node:test';
import { PACKAGE_DIR } from './helpers/world.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writeSettings } from './helpers/grants.ts';

const CALM: DeskFacts = {
  extensions: 0,
  mounting: false,
  busy: false,
  locked: false,
  lastReceiptSucceeded: false,
  baselineState: 'ok',
  writable: true,
};

const EMPTY = { authorization: [], proactive: [], memoryReview: [], socialReview: [] };

/** 装内置默认包的真实壳：转发与分派一致性要在真世界面上验，不用桩。 */
async function harness(t: TestContext, activePack = 'humanlike-default'): Promise<PackHarness> {
  return packHarness(t, {
    dataDirPrefix: 'desk-',
    botDirPrefix: 'desk-bot-',
    cfg: { enabled: true, activePack, packsRoot: '', compositionFile: '' },
    writeSettings: (path, now) => writeSettings(path, {}, now),
  });
}

test('五个抽屉：id 与共享把手同源，每个都带去处清单', () => {
  assert.deepEqual(
    [...DESK_PANEL_IDS],
    DESK_HANDLE_SPECS.map((item) => item.panelId),
  );
  for (const handle of DESK_HANDLE_SPECS) {
    assert.ok(isDeskPanel(handle.panelId), handle.id);
    assert.ok(DESK_DRAWER_CONTENT[handle.id]?.startsWith('收进来：'), handle.id);
  }
  assert.equal(isDeskPanel(AUTHORIZATION_PANEL), false, '原面板 id 不是抽屉');
});

test('转发允许表：13 个内部面板都在，抽屉自身不在', () => {
  assert.equal(Object.keys(DESK_FORWARD_TABLE).length, 13);
  for (const id of DESK_PANEL_IDS) assert.equal(DESK_FORWARD_TABLE[id], undefined, id);
  for (const [panel, methods] of Object.entries(DESK_FORWARD_TABLE)) {
    assert.ok(methods.length > 0, panel);
    assert.equal(new Set(methods).size, methods.length, `${panel} 方法名不重复`);
  }
});

test('call 校验：目标不在表内、方法不在表内、转发到抽屉自身、参数不是数组都拒', () => {
  assert.deepEqual(deskForward([RECEIPTS_PANEL, 'recent', [5]]), {
    target: RECEIPTS_PANEL,
    method: 'recent',
    args: [5],
  });
  assert.throws(() => deskForward([RECEIPTS_PANEL, 'recent']), /三个参数/);
  assert.throws(() => deskForward(['nope', 'recent', []]), /不在允许表内/);
  assert.throws(() => deskForward([RECEIPTS_PANEL, 'nope', []]), /方法不在/);
  assert.throws(() => deskForward(['desk-now', 'snapshot', []]), /不能转发到抽屉自身/);
  assert.throws(() => deskForward([RECEIPTS_PANEL, 'recent', 'x']), /必须是数组/);
  assert.throws(() => deskForward([RECEIPTS_PANEL, '', []]), /非空字符串/);
  assert.throws(() => deskForward(['', 'recent', []]), /非空字符串/);
});

test('转发不绕过闸：写方法经 call 与直调一样被写权闸拒', async (t) => {
  const h = await harness(t);
  const decl = h.world.webUi();
  const direct = await decl.invoke?.(AUTHORIZATION_PANEL, 'setModule', ['voice.enabled', true]).then(
    () => 'ok',
    (error: unknown) => String(error),
  );
  const viaDesk = await decl
    .invoke?.('desk-waiting', 'call', [AUTHORIZATION_PANEL, 'setModule', ['voice.enabled', true]])
    .then(
      () => 'ok',
      (error: unknown) => String(error),
    );
  assert.equal(viaDesk, direct, '转发与直调结果逐字相同');
});

test('允许表与真实分派一致：表里每个方法都能分派，表外的方法被拒', async (t) => {
  // 家族面板要它自己的包挂上才可达；按包分组，每组一个真实壳。
  const homePack: Record<string, string> = {
    [MEMORY_PANEL]: 'humanlike-memory',
    [SOCIAL_PANEL]: 'humanlike-social',
    emotion: 'humanlike-emotion',
    corpus: 'humanlike-corpus',
    humanizer: 'humanlike-humanizer',
  };
  const groups = new Map<string, string[]>();
  for (const panel of Object.keys(DESK_FORWARD_TABLE)) {
    const pack = homePack[panel] ?? 'humanlike-default';
    if (!groups.has(pack)) groups.set(pack, []);
    groups.get(pack)?.push(panel);
  }
  // 只认「未知…方法」这一类拒绝；参数校验错（如「未知预设」）不算未知方法。
  const unknown = /未知.*方法/;
  for (const [pack, panels] of groups) {
    const h = await harness(t, pack);
    const decl = h.world.webUi();
    const invoke = decl.invoke;
    assert.ok(invoke, 'webUi 必须声明 invoke');
    for (const panel of panels) {
      for (const method of DESK_FORWARD_TABLE[panel] ?? []) {
        const outcome = await invoke.call(decl, panel, method, []).then(
          () => 'ok',
          (error: unknown) => String(error),
        );
        assert.ok(!unknown.test(outcome), `${pack} / ${panel}.${method} 应当能分派，实得：${outcome}`);
      }
      const outcome = await invoke.call(decl, panel, 'definitelyNotAMethod', []).then(
        () => 'ok',
        (error: unknown) => String(error),
      );
      assert.ok(unknown.test(outcome), `${pack} / ${panel} 的未知方法应当被拒，实得：${outcome}`);
    }
  }
});

test('抽屉自己的三个方法：copy 给共享文案，snapshot 给时刻，未知方法被拒', async (t) => {
  const h = await harness(t);
  const decl = h.world.webUi();
  assert.deepEqual(await decl.invoke?.('desk-now', 'copy', []), deskCopy());
  const snapshot = (await decl.invoke?.('desk-now', 'snapshot', [])) as {
    moment: string;
    waiting: unknown[];
    footer: string;
    drawerContent: Record<string, string>;
  };
  assert.ok(typeof snapshot.moment === 'string');
  assert.deepEqual(snapshot.waiting, []);
  assert.deepEqual(snapshot.drawerContent, DESK_DRAWER_CONTENT);
  for (const method of DESK_OWN_METHODS) {
    assert.ok(['copy', 'snapshot', 'call'].includes(method));
  }
  const invoke = decl.invoke;
  assert.ok(invoke, 'webUi 必须声明 invoke');
  await assert.rejects(() => invoke.call(decl, 'desk-now', 'nope', []), /未知的装订台方法/);
});

test('等你队列：授权 A 级用第 1 张卡、B/C 级用第 2 张，次按钮分别是先不与拒绝', () => {
  const items = authorizationWaiting([
    {
      id: 'p1',
      level: 'A',
      tool: { pack: { id: 'p', version: '1.0.0' }, moduleId: 'life', toolId: 'life_now' },
      reason: '读作息',
      createdAt: '2026-12-21T08:00:00.000Z',
    },
    {
      id: 'p2',
      level: 'B',
      tool: { pack: { id: 'p', version: '1.0.0' }, moduleId: 'social', toolId: 'profile' },
      reason: '写交情',
    },
  ]);
  assert.deepEqual(
    items.map((item) => item.card),
    ['grant-a', 'grant-bc'],
  );
  assert.deepEqual(
    items.map((item) => item.secondaryAction),
    ['snooze', 'deny'],
  );
  assert.deepEqual(items[0]?.confirmArgs, ['p1']);
  assert.deepEqual(items[0]?.denyArgs, ['p1']);
  assert.equal(items[0]?.panel, AUTHORIZATION_PANEL);
  assert.match(items[0]?.title ?? '', /life\/life_now/);
});

test('等你队列：形状不对的条目不抛，缺字段按空串处理', () => {
  const items = authorizationWaiting([null, 1, 'x', {}]);
  assert.equal(items.length, 4);
  for (const item of items) {
    assert.equal(item.card, 'grant-bc', '没给级别按最严处理');
    assert.equal(item.secondaryAction, 'deny');
  }
});

test('等你队列：主动联系用第 4 张卡，次按钮是留着（本地压后）', () => {
  const items = proactiveWaiting([
    { eventKey: 'e1', pack: { id: 'p', version: '1.0.0' }, reason: '想问一句', notBefore: '12:00' },
  ]);
  assert.equal(items[0]?.card, 'proactive-cancel');
  assert.equal(items[0]?.secondaryAction, 'snooze');
  assert.equal(items[0]?.panel, PROACTIVE_PANEL);
  assert.equal(items[0]?.confirmMethod, 'cancel');
  assert.deepEqual(items[0]?.confirmArgs, ['e1']);
  assert.equal(items[0]?.denyMethod, undefined);
});

test('等你队列：审核候选只收 pending，用第 3 张卡，拒绝走 reject', () => {
  const items = reviewWaiting(MEMORY_PANEL, '记忆', [
    { id: 'c1', status: 'pending', kind: 'fact', confidence: 0.8, text: '下周搬家' },
    { id: 'c2', status: 'approved', kind: 'fact', confidence: 0.9, text: '已批准' },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.card, 'review-approve');
  assert.equal(items[0]?.confirmMethod, 'approve');
  assert.equal(items[0]?.denyMethod, 'reject');
  assert.equal(items[0]?.secondaryAction, 'deny');
  assert.match(items[0]?.detail ?? '', /下周搬家/);
  const social = reviewWaiting(SOCIAL_PANEL, '社交', [{ id: 's1', term: '搬砖', kind: 'idiom' }]);
  assert.match(social[0]?.title ?? '', /搬砖/);
});

test('时刻与理由：无包=还没内容，有待确认=有事等你，只读=被锁住，台账坏了=出错了', () => {
  const empty = deskSnapshot(CALM, EMPTY);
  assert.equal(empty.moment, 'empty');
  assert.match(empty.why, /主包为空/);
  assert.match(empty.footer, /没有挂载包/);

  const withPack: DeskFacts = { ...CALM, pack: { id: 'p', version: '1.0.0' }, enablementId: 'e1' };
  assert.equal(deskSnapshot(withPack, EMPTY).moment, 'ok');
  assert.match(deskSnapshot(withPack, EMPTY).footer, /p@1\.0\.0/);

  const waiting = deskSnapshot(withPack, {
    ...EMPTY,
    authorization: [{ id: 'p1', level: 'A', tool: { pack: {}, moduleId: 'm', toolId: 't' } }],
  });
  assert.equal(waiting.moment, 'waiting');
  assert.equal(waiting.waiting.length, 1);
  assert.match(waiting.why, /队列长度 1/);

  const locked = deskSnapshot({ ...withPack, locked: true, writable: false, baselineState: 'anomaly' }, EMPTY);
  assert.equal(locked.moment, 'locked');
  assert.match(locked.why, /anomaly/);

  const broken = deskSnapshot({ ...withPack, error: 'EACCES /data/memory' }, EMPTY);
  assert.equal(broken.moment, 'error');
  assert.equal(broken.why, 'EACCES /data/memory');

  const done = deskSnapshot({ ...withPack, lastReceiptSucceeded: true }, EMPTY);
  assert.equal(done.moment, 'done');
});

test('等你队列顺序：授权、记忆审核、社交审核、主动联系', () => {
  const snapshot = deskSnapshot(
    { ...CALM, pack: { id: 'p', version: '1.0.0' } },
    {
      authorization: [{ id: 'a', level: 'A', tool: { pack: {}, moduleId: 'm', toolId: 't' } }],
      memoryReview: [{ id: 'm1', status: 'pending' }],
      socialReview: [{ id: 's1', status: 'pending', term: 'x' }],
      proactive: [{ eventKey: 'e1', pack: {} }],
    },
  );
  assert.deepEqual(
    snapshot.waiting.map((item) => item.family),
    ['授权', '记忆', '社交', '主动联系'],
  );
});

test('deskWhy：八个时刻各给一句壳知道的事实，不猜', () => {
  const facts: DeskFacts = { ...CALM, pack: { id: 'p', version: '1.0.0' } };
  assert.match(deskWhy('ok', facts, 0), /基线一致/);
  assert.match(deskWhy('busy', facts, 0), /维护任务/);
  assert.match(deskWhy('starting', facts, 0), /正在挂载/);
  assert.match(deskWhy('done', facts, 0), /succeeded/);
  assert.match(deskWhy('waiting', facts, 3), /3/);
  assert.match(deskWhy('error', facts, 0), /失败/);
});

test('浏览器产物：五个抽屉 mount 齐全，13 个原 mount 一个都没删', () => {
  assert.equal(typeof client.panels[DESK_PANEL_ID]?.mount, 'function', DESK_PANEL_ID);
  for (const id of DESK_PANEL_IDS) {
    assert.equal(client.panels[id], undefined, `${id} 不再单独占宿主页签`);
  }
  for (const panel of Object.keys(DESK_FORWARD_TABLE)) {
    assert.equal(typeof client.panels[panel]?.mount, 'function', `${panel} 的原 mount 必须保留`);
  }
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    cortico: { webUiClient?: string; webUiStyle?: string };
  };
  assert.equal(manifest.cortico.webUiStyle, 'webui/desk.css');
  const css = readFileSync(join(PACKAGE_DIR, 'webui', 'desk.css'), 'utf8');
  assert.match(css, /--bd-clip: #b45950/);
  assert.match(css, /\.bd-drawer--waiting \.bd-stamp\.is-danger/, '红色只给等你');
});

test('纸岛钉住宿主浅色方案：宿主切深色时，岛里的标题与下拉仍读得清', () => {
  const css = readFileSync(join(PACKAGE_DIR, 'webui', 'desk.css'), 'utf8');
  const desk = css.slice(css.indexOf('.bd-desk {'), css.indexOf('.bd-desk :focus-visible'));
  assert.match(desk, /color-scheme: light/, '原生控件也按浅色画');
  // 基础量与派生量都要钉：派生量在 :root 上已经算成深色，改基础量不会让它们重算。
  for (const name of ['--ink', '--sheet', '--paper', '--line', '--foreground', '--surface', '--border']) {
    assert.ok(desk.includes(`${name}:`), `纸岛要钉 ${name}`);
  }
  assert.match(desk, /--ink: #1b1a1e/, '岛里的墨是深墨，不是宿主的近白色');
  // 三级墨与两种绿比原件取样各深一档，否则在切割垫上只有 2.8–4.4 的对比度。
  assert.match(desk, /--bd-ink-3: #67676b/);
  assert.match(desk, /--bd-stamp: #0b7656/);
  assert.match(desk, /--bd-stamp-2: #008656/);
  assert.match(desk, /--bd-note-ink: #7d5f31/);
  // 原面板把状态事实也画成 placeholder。宿主的空态是居中 + 上下 30px，纸卡里要左对齐收紧。
  const ph = css.slice(css.indexOf('.bd-desk .placeholder {'));
  assert.match(ph.slice(0, 200), /text-align: left/);
  assert.match(ph.slice(0, 200), /padding: 5px 0/);
  // 墨绿卡里的空态句子要用条上的浅墨，不能跟着纸面的深墨走。
  // 同权重靠先后取胜：墨绿卡那条必须排在纸面那条之后，否则深墨又落回墨绿上。
  assert.ok(css.indexOf(".bd-budget .placeholder") > css.indexOf(".bd-desk .placeholder"), "墨绿卡的空态色要排在纸面规则之后");
  assert.match(css, /\.bd-rail-card\.is-dark \.placeholder \{[\s\S]{0,60}--bd-bar-ink-hi/);
});

/** 宿主只有一个面板：切抽屉像操作员那样点把手。 */
async function openDrawer(root: HTMLElement, title: string): Promise<void> {
  const handle = [...root.querySelectorAll('.bd-handle')].find((el) =>
    el.textContent?.startsWith(title),
  ) as HTMLElement;
  handle.click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('浏览器端装订台真跑一遍：五个把手、时刻一句话、亮着的卡与压着的卡', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  // JSDOM 的 addEventListener 只认它自己的 AbortSignal，不用 Node 全局那个。
  const controller = new dom.window.AbortController();
  const store = new Map<string, unknown>();
  const ui = createWebUi({
    memo: {
      get: (key, fallback) => (store.has(key) ? store.get(key) : fallback) as never,
      set: (key, value) => void store.set(key, value),
    },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const root = doc.getElementById('root') as HTMLElement;
  const calls: string[] = [];
  const pending = [
    {
      id: 'p1',
      level: 'A',
      tool: { pack: { id: 'humanlike-default', version: '0.1.0' }, moduleId: 'life', toolId: 'life_now' },
      reason: '读作息',
    },
    {
      id: 'p2',
      level: 'B',
      tool: { pack: { id: 'humanlike-default', version: '0.1.0' }, moduleId: 'social', toolId: 'profile' },
      reason: '写交情',
    },
  ];
  const snapshot = deskSnapshot(
    { ...CALM, pack: { id: 'humanlike-default', version: '0.1.0' }, enablementId: 'e1' },
    { ...EMPTY, authorization: pending },
  );
  const ctx = {
    ui,
    root,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      calls.push(method);
      if (method === 'copy') return deskCopy();
      if (method === 'snapshot') return snapshot;
      if (method === 'call') {
        const [panel, name] = (args ?? []) as [string, string];
        calls.push(`call:${panel}.${name}`);
        if (name === 'panel') return { cost: null };
        return [];
      }
      return [];
    },
  };
  await client.panels.desk?.mount(ctx as never);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(calls.includes('copy') && calls.includes('snapshot'), '先读文案再读快照');
  const handles = [...root.querySelectorAll('.bd-handle')];
  assert.equal(handles.length, 5, '五个把手都在');
  assert.deepEqual(
    handles.map((el) => el.textContent?.replace(/\d+$/, '').trim()),
    DESK_HANDLE_SPECS.map((item) => item.title),
  );
  assert.equal(root.querySelectorAll('.bd-handle.is-current').length, 1, '只有一个当前把手');
  assert.match(root.querySelector('.bd-moment-line')?.textContent ?? '', /2 件事等你盖章/);
  assert.equal(root.querySelectorAll('.bd-lit .bd-slip.is-lit').length, 1, '只有一张亮着的卡');
  assert.equal(root.querySelectorAll('.bd-stacked .bd-slip.is-stacked').length, 1, '其余压着但看得见');
  assert.match(root.querySelector('.bd-stacked-note')?.textContent ?? '', /还压着 1 张/);
  assert.match(root.querySelector('.bd-why-text')?.textContent ?? '', /队列长度 2/);
  assert.match(root.querySelector('.bd-footer')?.textContent ?? '', /humanlike-default@0\.1\.0/);
  // 亮卡一个主按钮；压着的卡整张可点，点了换到亮位，屏幕上永远只有一个章。
  assert.equal(root.querySelectorAll('.bd-slip.is-lit .bd-stamp.is-primary').length, 1, '亮卡一个主按钮');
  for (const slip of root.querySelectorAll('.bd-slip.is-stacked')) {
    assert.equal(slip.querySelectorAll('.bd-stamp').length, 0, '压着的卡不摆按钮');
    assert.equal(slip.getAttribute('role'), 'button', '整张可点');
  }
  (root.querySelector('.bd-slip.is-stacked') as HTMLElement).click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(
    root.querySelector('.bd-lit .bd-slip-title')?.textContent ?? '',
    /social\/profile/,
    '点压着的卡就把它换到亮位',
  );
  assert.equal(root.querySelectorAll('.bd-slip.is-lit').length, 1, '仍然只有一张亮着');
  assert.equal(root.innerHTML.includes('undefined'), false, '文案里没有 undefined 漏出来');
  controller.abort();
  dom.window.close();
});

test('浏览器端切抽屉：等你抽屉出红夹子，设置抽屉出 58 词词典与八条规则', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  // JSDOM 的 addEventListener 只认它自己的 AbortSignal，不用 Node 全局那个。
  const controller = new dom.window.AbortController();
  const ui = createWebUi({
    memo: { get: (_k, f) => f as never, set: () => {} },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const root = doc.getElementById('root') as HTMLElement;
  const snapshot = deskSnapshot({ ...CALM, pack: { id: 'p', version: '1.0.0' } }, {
    ...EMPTY,
    authorization: [
      {
        id: 'p1',
        level: 'A',
        tool: { pack: { id: 'p', version: '1.0.0' }, moduleId: 'life', toolId: 'life_now' },
      },
    ],
  });
  const ctx = {
    ui,
    root,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      if (method === 'copy') return deskCopy();
      if (method === 'snapshot') return snapshot;
      if (method === 'call') {
        const [, name] = (args ?? []) as [string, string];
        if (name === 'panel') return { cost: null };
        if (name === 'state') return { pack: null, enablement: null, clock: 'now', ledgerError: null, pendingError: null };
        return [];
      }
      return [];
    },
  };
  await client.panels.desk?.mount(ctx as never);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await openDrawer(root, '设置');
  assert.equal(root.querySelectorAll('.bd-term').length, DESK_GLOSSARY.length, '58 词都在');
  assert.equal(root.querySelectorAll('.bd-rule').length, 8, '八条规则都在');
  const waiting = [...root.querySelectorAll('.bd-handle')].find((el) =>
    el.textContent?.startsWith('等你'),
  ) as HTMLElement;
  waiting.click();
  await new Promise((resolve) => setImmediate(resolve));
  const drawer = root.querySelector('.bd-drawer--waiting') as HTMLElement;
  assert.equal(drawer.hidden, false, '切过去就显示');
  assert.match(drawer.querySelector('.bd-clip')?.textContent ?? '', /等你盖章/);
  assert.equal((root.querySelector('.bd-drawer--settings') as HTMLElement).hidden, true, '切走就隐藏');
  controller.abort();
  dom.window.close();
});
test('原分区按内容地图进抽屉：授权的安全去设置、待确认去等你、已授权去记录、模块开关去内容', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  const controller = new dom.window.AbortController();
  const ui = createWebUi({
    memo: { get: (_k, f) => f as never, set: () => {} },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const root = doc.getElementById('root') as HTMLElement;
  const facts = {
    ...CALM,
    pack: { id: 'p', version: '1.0.0' },
    families: {
      memory: 'p@1.0.0/memory',
      social: 'p@1.0.0/social',
      emotion: 'p@1.0.0/emotion',
      corpus: 'p@1.0.0/corpus',
      humanizer: 'p@1.0.0/humanizer',
    },
  };
  const snapshot = deskSnapshot(facts, EMPTY);
  const ctx = {
    ui,
    root,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      if (method === 'copy') return deskCopy();
      if (method === 'snapshot') return snapshot;
      if (method === 'call') {
        const [, name] = (args ?? []) as [string, string];
        if (name === 'panel') return { cost: null };
        if (name === 'state') return { pack: null, packs: [], enablement: null, clock: 'now', grants: [], pending: [], migration: null, ledgerError: null, pendingError: null };
        return [];
      }
      return [];
    },
  };
  await client.panels.desk?.mount(ctx as never);
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  for (const handle of ['waiting', 'records', 'content', 'settings']) {
    const tab = [...root.querySelectorAll('.bd-handle')].find((el) =>
      el.textContent?.includes(DESK_HANDLE_SPECS.find((item) => item.id === handle)?.title ?? ''),
    ) as HTMLElement;
    tab.click();
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  const homeOf = (title: string): string[] => {
    const out: string[] = [];
    for (const drawer of root.querySelectorAll('.bd-drawer')) {
      for (const head of drawer.querySelectorAll('.sectionhead > h4')) {
        if (head.textContent === title) out.push(drawer.className.replace('bd-drawer bd-drawer--', ''));
      }
    }
    return out;
  };
  assert.deepEqual(homeOf('安全'), ['settings'], '安全去设置');
  assert.deepEqual(homeOf('待确认'), ['waiting'], '待确认去等你');
  assert.deepEqual(homeOf('已授权'), ['records'], '已授权去记录');
  assert.deepEqual(homeOf('模块开关'), ['content'], '模块开关去内容');
  assert.deepEqual(homeOf('场景与面板'), ['settings']);
  const contentTitle = DESK_HANDLE_SPECS.find((item) => item.id === 'content')?.title;
  assert.ok(contentTitle);
  for (const title of ['场景与面板', '设置镜像', '场景、隐私与预算', '场景、保留期与预算', '场景与限制']) {
    const heads = [...root.querySelectorAll('.bd-drawer--settings .sectionhead')]
      .filter((head) => head.querySelector('h4')?.textContent === title);
    assert.equal(heads.length, title === '场景、保留期与预算' ? 2 : 1, title);
    for (const head of heads) {
      const hint = head.querySelector('.sectiondesc')?.textContent ?? '';
      assert.ok(hint.includes('「' + contentTitle + '」') && hint.includes('模块开关'), title + '：' + hint);
    }
  }
  assert.deepEqual(homeOf('旧档导入'), ['waiting'], '旧档导入去等你');
  assert.deepEqual(homeOf('授予 A 级授权'), ['waiting'], '授予 A 级授权去等你');
  assert.deepEqual(homeOf('已安装包'), ['content'], '已安装包去内容');
  assert.deepEqual(homeOf('卸载'), ['waiting'], '卸载去等你');
  controller.abort();
  dom.window.close();
});

test('装订台卸载时摘掉内嵌包界面的帧监听：dispose 转交内嵌面板', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  const controller = new dom.window.AbortController();
  // 帧监听挂在 window 上：数挂了几次、摘了几次，差额就是漏掉的监听。
  const added: string[] = [];
  const removed: string[] = [];
  const win = dom.window as unknown as {
    addEventListener: (...args: unknown[]) => void;
    removeEventListener: (...args: unknown[]) => void;
  };
  const add = win.addEventListener.bind(dom.window);
  const remove = win.removeEventListener.bind(dom.window);
  win.addEventListener = (...args: unknown[]) => {
    if (args[0] === 'message') added.push('message');
    add(...args);
  };
  win.removeEventListener = (...args: unknown[]) => {
    if (args[0] === 'message') removed.push('message');
    remove(...args);
  };
  const ui = createWebUi({
    memo: { get: (_key, fallback) => fallback as never, set: () => {} },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const root = doc.getElementById('root') as HTMLElement;
  const entry = {
    packId: 'humanlike-default',
    version: '0.1.0',
    moduleId: 'life',
    title: '作息',
    enabled: true,
    uiPath: 'ui.html',
    scriptPath: null,
    hasView: false,
  };
  const ctx = {
    ui,
    root,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      if (method === 'copy') return deskCopy();
      if (method === 'snapshot') {
        return deskSnapshot(
          { ...CALM, pack: { id: 'humanlike-default', version: '0.1.0' }, enablementId: 'e1' },
          EMPTY,
        );
      }
      if (method === 'call') {
        const [panel, name] = (args ?? []) as [string, string];
        if (panel === 'pack-ui' && name === 'list') {
          return { pack: { id: 'humanlike-default', version: '0.1.0' }, entries: [entry] };
        }
        if (panel === 'pack-ui' && name === 'load') {
          return {
            packId: entry.packId,
            version: entry.version,
            moduleId: entry.moduleId,
            html: '<p>包内容</p>',
            svg: null,
            script: null,
            actions: [],
          };
        }
        if (name === 'panel') return { cost: null };
        return [];
      }
      return [];
    },
  };
  const handle = (await client.panels.desk?.mount(ctx as never)) as
    | { dispose?: () => void }
    | undefined;
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await openDrawer(root, '内容');
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));

  assert.ok(added.length > 0, '包界面挂上了帧监听');
  assert.equal(typeof handle?.dispose, 'function', '台面把 dispose 交回宿主');
  handle?.dispose?.();
  assert.deepEqual(removed, added, '挂上的每个帧监听都摘掉');
  controller.abort();
  dom.window.close();
});
