/**
 * 工坊的装订台：五个抽屉声明、转发允许表与真实分派一致、时刻与理由、浏览器产物成对。
 *
 * 浏览器端用宿主的真实 ctx.ui（createWebUi）+ JSDOM 跑一遍，不手搓 ui 桩：
 * 手搓的桩会把 API 用错的地方藏起来。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import { DESK_GLOSSARY, DESK_HANDLE_SPECS, deskCopy } from 'humanlike-playbook-schema';
import {
  DESK_DRAWER_CONTENT,
  DESK_FORWARD_TABLE,
  DESK_OWN_METHODS,
  DESK_PANEL_ID,
  DESK_PANEL_IDS,
  WORKSHOP_PANEL_IDS,
  deskForward,
  deskSnapshot,
  deskWhy,
  isDeskPanel,
  type DeskFacts,
} from '../src/desk.ts';
import client from '../webui/client.js';
import { harness } from './helpers/harness.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { templateFiles } from '../src/index.ts';
import { filesIn, modulesOf, rpc } from './helpers/common.ts';
import { writeDraft } from './helpers/draft.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

const CALM: DeskFacts = {
  enabled: true,
  draftsRoot: '/tmp/drafts',
  author: 'workshop-tester',
  authorSourceLabel: '手填',
};

test('五个抽屉：id 与共享把手同源，每个都带去处清单', () => {
  assert.deepEqual(
    [...DESK_PANEL_IDS],
    DESK_HANDLE_SPECS.map((item) => item.panelId),
  );
  for (const handle of DESK_HANDLE_SPECS) {
    assert.ok(isDeskPanel(handle.panelId), handle.id);
    assert.ok(DESK_DRAWER_CONTENT[handle.id]?.startsWith('收进来：'), handle.id);
  }
  for (const panel of WORKSHOP_PANEL_IDS) assert.equal(isDeskPanel(panel), false, panel);
});

test('转发允许表：原 4 个面板都在，抽屉自身不在', () => {
  assert.deepEqual(Object.keys(DESK_FORWARD_TABLE).sort(), [...WORKSHOP_PANEL_IDS].sort());
  for (const id of DESK_PANEL_IDS) assert.equal(DESK_FORWARD_TABLE[id], undefined, id);
  for (const [panel, methods] of Object.entries(DESK_FORWARD_TABLE)) {
    assert.ok(methods.length > 0, panel);
    assert.equal(new Set(methods).size, methods.length, `${panel} 方法名不重复`);
  }
});

test('call 校验：目标不在表内、方法不在表内、转发到抽屉自身、参数不是数组都拒', () => {
  assert.deepEqual(deskForward(['status', 'state', []]), {
    target: 'status',
    method: 'state',
    args: [],
  });
  assert.throws(() => deskForward(['status', 'state']), /三个参数/);
  assert.throws(() => deskForward(['nope', 'state', []]), /不在允许表内/);
  assert.throws(() => deskForward(['status', 'nope', []]), /方法不在/);
  assert.throws(() => deskForward(['desk-now', 'snapshot', []]), /不能转发到抽屉自身/);
  assert.throws(() => deskForward(['status', 'state', 'x']), /必须是数组/);
  assert.throws(() => deskForward(['status', '', []]), /非空字符串/);
  assert.throws(() => deskForward(['', 'state', []]), /非空字符串/);
});

test('允许表与真实分派一致：表里每个方法都能分派，表外的方法被拒', async (t) => {
  const h = await harness(t);
  const decl = h.world.webUi();
  const unknown = /未知方法/;
  const invoke = decl.invoke;
  assert.ok(invoke, 'webUi 必须声明 invoke');
  for (const [panel, methods] of Object.entries(DESK_FORWARD_TABLE)) {
    for (const method of methods) {
      const outcome = await invoke.call(decl, panel, method, []).then(
        () => 'ok',
        (error: unknown) => String(error),
      );
      assert.ok(!unknown.test(outcome), `${panel}.${method} 应当能分派，实得：${outcome}`);
    }
    const outcome = await invoke.call(decl, panel, 'definitelyNotAMethod', []).then(
      () => 'ok',
      (error: unknown) => String(error),
    );
    assert.ok(unknown.test(outcome), `${panel} 的未知方法应当被拒，实得：${outcome}`);
  }
});

test('转发不绕过闸：工坊停用时写方法经 call 与直调一样被拒', async (t) => {
  const h = await harness(t, { enabled: false });
  const decl = h.world.webUi();
  const direct = await decl.invoke?.('editor', 'save', [{ name: 'alpha' }]);
  const viaDesk = await decl.invoke?.('desk-content', 'call', ['editor', 'save', [{ name: 'alpha' }]]);
  assert.deepEqual(viaDesk, direct, '转发与直调结果逐字相同');
  assert.equal((viaDesk as { code: string }).code, 'E_EDITOR_DISABLED');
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
  assert.equal(snapshot.moment, 'ok');
  assert.deepEqual(snapshot.waiting, [], '工坊没有后台队列，不假造');
  assert.deepEqual(snapshot.drawerContent, DESK_DRAWER_CONTENT);
  assert.match(snapshot.footer, /workshop-tester/);
  assert.deepEqual([...DESK_OWN_METHODS], ['copy', 'snapshot', 'call']);
  const invoke = decl.invoke;
  assert.ok(invoke, 'webUi 必须声明 invoke');
  await assert.rejects(() => invoke.call(decl, 'desk-now', 'nope', []), /未知的装订台方法/);
});

test('停用的工坊：快照给 locked，抽屉转发也拿到同一份', async (t) => {
  const h = await harness(t, { enabled: false });
  const decl = h.world.webUi();
  const snapshot = (await decl.invoke?.('desk-now', 'snapshot', [])) as { moment: string; why: string };
  assert.equal(snapshot.moment, 'locked');
  assert.match(snapshot.why, /enabled=false/);
});

test('时刻与理由：无草稿目录=出错了，目录不可用给原文，正常=能用', () => {
  const ok = deskSnapshot(CALM);
  assert.equal(ok.moment, 'ok');
  assert.match(ok.footer, /\/tmp\/drafts/);
  assert.match(ok.footer, /不联网 · 不调模型/);

  const noRoot = deskSnapshot({ ...CALM, draftsRoot: null });
  assert.equal(noRoot.moment, 'empty');
  assert.match(noRoot.footer, /草稿目录不可用/);

  const broken = deskSnapshot({ ...CALM, error: 'EACCES /tmp/drafts' });
  assert.equal(broken.moment, 'error');
  assert.equal(broken.why, 'EACCES /tmp/drafts');

  const locked = deskSnapshot({ ...CALM, enabled: false });
  assert.equal(locked.moment, 'locked');
});

test('deskWhy：八个时刻各给一句工坊知道的事实，不猜', () => {
  assert.match(deskWhy('ok', CALM), /草稿目录可读写/);
  assert.match(deskWhy('locked', CALM), /已停用/);
  assert.match(deskWhy('empty', CALM), /还没建立/);
  assert.match(deskWhy('busy', CALM), /正在读草稿/);
  assert.match(deskWhy('starting', CALM), /正在挂载/);
  assert.match(deskWhy('done', CALM), /保存成功/);
  assert.match(deskWhy('waiting', CALM), /等你点头/);
  assert.equal(deskWhy('error', CALM), '草稿目录读不到');
});

test('浏览器产物：五个抽屉 mount 齐全，原 4 个 mount 一个都没删', () => {
  assert.equal(typeof client.panels[DESK_PANEL_ID]?.mount, 'function', DESK_PANEL_ID);
  for (const id of DESK_PANEL_IDS) {
    assert.equal(client.panels[id], undefined, `${id} 不再单独占宿主页签`);
  }
  for (const panel of WORKSHOP_PANEL_IDS) {
    assert.equal(typeof client.panels[panel]?.mount, 'function', `${panel} 的原 mount 必须保留`);
  }
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    cortico: { webUiStyle?: string };
  };
  assert.equal(manifest.cortico.webUiStyle, 'webui/desk.css');
});

test('两个 World 的 desk.css 逐字节相同：同一套原件不各画一遍', () => {
  const mine = readFileSync(join(PACKAGE_DIR, 'webui', 'desk.css'));
  const shell = readFileSync(
    join(PACKAGE_DIR, '..', 'cortico-world-humanlike-remake', 'webui', 'desk.css'),
  );
  assert.ok(mine.equals(shell), '工坊的 desk.css 必须与壳那份逐字节相同');
  assert.match(mine.toString('utf8'), /--bd-clip: #b45950/);
});

/** 真宿主 ui + JSDOM 的台面上下文。invoke 记下每一次调用，好核转发路径。 */
function deskCtx(snapshot: ReturnType<typeof deskSnapshot>) {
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
  const calls: string[] = [];
  const ctx = {
    ui,
    root: doc.getElementById('root') as HTMLElement,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      calls.push(method);
      if (method === 'copy') return deskCopy();
      if (method === 'snapshot') return snapshot;
      if (method === 'call') {
        const [panel, name] = (args ?? []) as [string, string];
        calls.push(`call:${panel}.${name}`);
        if (name === 'state') {
          return {
            world: 'humanlike-workshop',
            enabled: true,
            draftsRoot: '/tmp/drafts',
            author: 'workshop-tester',
            authorSourceLabel: '手填',
            implementations: [],
            login: { supported: false, unavailableReason: '未启用' },
          };
        }
        return { ok: true, drafts: [] };
      }
      return [];
    },
  };
  return { ctx, calls, dom, controller, root: ctx.root };
}

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/** 宿主只有一个面板：切抽屉像操作员那样点把手。 */
async function openDrawer(root: HTMLElement, title: string): Promise<void> {
  const handle = [...root.querySelectorAll('.bd-handle')].find((el) =>
    el.textContent?.startsWith(title),
  ) as HTMLElement;
  handle.click();
  await settle();
}

test('浏览器端装订台真跑一遍：五个把手、时刻一句话、底栏给草稿目录', async () => {
  const { ctx, calls, dom, controller, root } = deskCtx(deskSnapshot(CALM));
  await client.panels.desk?.mount(ctx as never);
  await settle();

  assert.ok(calls.includes('copy') && calls.includes('snapshot'), '先读文案再读快照');
  const handles = [...root.querySelectorAll('.bd-handle')];
  assert.equal(handles.length, 5, '五个把手都在');
  assert.deepEqual(
    handles.map((el) => el.textContent?.trim()),
    DESK_HANDLE_SPECS.map((item) => item.title),
  );
  assert.equal(root.querySelectorAll('.bd-handle.is-current').length, 1, '只有一个当前把手');
  assert.match(root.querySelector('.bd-moment-line')?.textContent ?? '', /./);
  assert.match(root.querySelector('.bd-rail-card .bd-rail-line')?.textContent ?? '', /草稿目录可读写/);
  assert.match(root.querySelector('.bd-footer')?.textContent ?? '', /\/tmp\/drafts/);
  assert.equal(root.innerHTML.includes('undefined'), false, '文案里没有 undefined 漏出来');
  controller.abort();
  dom.window.close();
});

test('浏览器端切抽屉：设置抽屉出 58 词词典与八条规则，原分区经 call 转发', async () => {
  const { ctx, calls, dom, controller, root } = deskCtx(deskSnapshot(CALM));
  await client.panels.desk?.mount(ctx as never);
  await settle();
  await openDrawer(root, '设置');
  assert.equal(root.querySelectorAll('.bd-term').length, DESK_GLOSSARY.length, '58 词都在');
  assert.equal(root.querySelectorAll('.bd-rule').length, 8, '八条规则都在');
  assert.ok(calls.includes('call:status.state'), '状态分区经抽屉转发读状态');
  // 白话名在前，原面板名进 sheet 的英文小注。
  const embedded = root.querySelector('.bd-drawer--settings .bd-embedded') as HTMLElement;
  assert.match(embedded.textContent ?? '', /工坊能不能用/);

  const waiting = [...root.querySelectorAll('.bd-handle')].find((el) =>
    el.textContent?.startsWith('等你'),
  ) as HTMLElement;
  waiting.click();
  await settle();
  const drawer = root.querySelector('.bd-drawer--waiting') as HTMLElement;
  assert.equal(drawer.hidden, false, '切过去就显示');
  assert.equal((root.querySelector('.bd-drawer--settings') as HTMLElement).hidden, true, '切走就隐藏');
  assert.ok(calls.includes('call:account.state'), '账户分区也经转发');
  controller.abort();
  dom.window.close();
});
test('装订台按原件摆：把手带图标、亮位一张纸卡、右栏解说、小注可折', async () => {
  const { ctx, dom, controller, root } = deskCtx(deskSnapshot(CALM));
  await client.panels.desk?.mount(ctx as never);
  await settle();

  assert.equal(root.querySelectorAll('.bd-handle .bd-handle-icon').length, 5, '五个把手各一个描线图标');
  assert.equal(root.querySelectorAll('.bd-handles-note').length, 1, '把手条右端有计数位');
  assert.equal(root.querySelectorAll('.bd-lamp-chip').length, 1, '状态行只放一枚灯');
  const lit = root.querySelector('.bd-lit') as HTMLElement;
  assert.equal(lit.querySelectorAll('.bd-slip.is-lit').length, 1, '亮位摆当前时刻这张纸卡');
  assert.equal(lit.querySelectorAll('.bd-stamp.is-primary').length, 1, '纸卡只有一个主章');
  const rail = root.querySelector('.bd-rail') as HTMLElement;
  assert.equal(rail.querySelectorAll('.bd-rail-card').length, 2, '右栏两张解说卡');
  assert.equal(rail.querySelectorAll('.bd-rail-card.is-dark').length, 1, '其中一张墨绿底');
  assert.equal(root.querySelectorAll('.bd-footer-left').length, 1, '底栏分两段');
  assert.equal(root.querySelectorAll('.bd-footer-right').length, 1, '底栏分两段');

  const settings = [...root.querySelectorAll('.bd-handle')].find((el) =>
    el.textContent?.startsWith('设置'),
  ) as HTMLElement;
  settings.click();
  await settle();
  const note = root.querySelector('.bd-drawer--settings .bd-note') as HTMLElement;
  assert.equal(note.tagName, 'DETAILS', '抽屉的问题折成小注，不占台面');
  assert.match(note.querySelector('.bd-note-q')?.textContent ?? '', /./);
  controller.abort();
  dom.window.close();
});

async function openMixDesk(t: test.TestContext, h: Awaited<ReturnType<typeof harness>>) {
  const { ctx, dom, controller, root } = deskCtx(deskSnapshot(CALM));
  t.after(() => { controller.abort(); dom.window.close(); });
  const click = async (label: string) => {
    const button = [...root.querySelectorAll('button')].find((node) => node.textContent === label);
    assert.ok(button, label + ' · ' + root.textContent?.slice(-240));
    assert.ok(!button.disabled, label);
    button.click();
    await settle();
  };
  await client.panels.desk?.mount({ ...ctx, invoke: rpc(h.world, 'desk') } as never);
  await settle();
  const content = DESK_HANDLE_SPECS.find((handle) => handle.id === 'content')!;
  await openDrawer(root, content.title);
  await click('混搭');
  assert.match(root.textContent ?? '', /合入草稿「desk」/);
  return { click, root, dom };
}

test('装订台只在两次明确确认后发出请求，模型输出按原文显示，采纳前不改草稿', async (t) => {
  const h = await harness(t);
  const host = makeFakeHost();
  host.modelFacts.contextWindow = () => 8192;
  const phases: string[] = [];
  await h.world.start({ ...host, workshopFusion: {
    authorized: true, maxCostPerCall: 0.5, currency: 'CNY',
    async request({ phase, data }) {
      phases.push(phase);
      assert.equal(JSON.parse(data).materials[0].excerpt, '固定口风');
      if (phase === 'generate') return { trigger: 0, prompt: '<em id="proposed">合并</em>' };
      return [0, 1].map(() => ({ pros: '易触发', cons: '范围宽', evidence: 'when', conflicts: '重名', unknowns: '未实测' }));
    },
  } });
  const dir = writeDraft(h.draftsRoot, 'desk', templateFiles('family'));
  const before = filesIn(dir);
  for (const name of ['first', 'second']) writeDraft(h.draftsRoot, name, templateFiles('family'));
  const { click, root, dom } = await openMixDesk(t, h);
  await click('添加整包');
  await click('添加整包');
  const id = root.querySelector<HTMLInputElement>('[aria-label="first 的 memory 目标编号"]')!;
  id.value = 'notes';
  id.dispatchEvent(new dom.window.Event('input'));
  await click('辅助融合');
  assert.match(root.textContent ?? '', /合计上限 1 CNY/);
  root.querySelector<HTMLTextAreaElement>('[aria-label="first / memory 摘录"]')!.value = '固定口风';
  assert.deepEqual(phases, []);
  await click('同意范围和费用，调用模型比较');
  assert.match(root.textContent ?? '', /模型判断/);
  await click('锁定并检查方案');
  assert.deepEqual(phases, ['compare']);
  await click('开始融合');
  assert.deepEqual(phases, ['compare', 'generate']);
  assert.ok(root.textContent?.includes('<em id="proposed">合并</em>'));
  assert.equal(root.querySelector('#proposed'), null);
  assert.deepEqual(filesIn(dir), before);
  await click('确认采纳');
  assert.deepEqual(modulesOf(filesIn(dir)).map(m => m.id), ['memory', 'notes']);
  assert.equal(phases.length, 2);
});

test('从宿主实际声明的装订台进入混搭，按模块选择、预览、确认、导出并整次撤销', async (t) => {
  const h = await harness(t);
  const dir = writeDraft(h.draftsRoot, 'desk', templateFiles('family'));
  const before = filesIn(dir);
  writeDraft(h.draftsRoot, 'terms', templateFiles('minimal'));
  const { click, root } = await openMixDesk(t, h);
  await click('选择模块');
  const select = root.querySelector<HTMLInputElement>('.mix-module input[type="checkbox"]');
  assert.ok(select, root.textContent?.slice(-320));
  assert.equal(select.checked, false);
  select.click();
  await settle();
  await click('预览混搭');
  assert.match(root.textContent ?? '', /新增权限.*dictionary.read_current_session/);
  assert.deepEqual(filesIn(dir), before);
  const review = [...root.querySelectorAll('label')].find((el) => el.textContent?.includes('已核对人工清单'));
  review?.querySelector('input')?.click();
  await click('确认合并');
  assert.deepEqual(modulesOf(filesIn(dir)).map((m) => m.id), ['memory', 'lookup']);
  await click('导出当前纯数据包');
  assert.match(root.textContent ?? '', /已导出.*未签名/);
  await click('撤销整次混搭');
  await click('确认撤销');
  assert.deepEqual(filesIn(dir), before);
});
