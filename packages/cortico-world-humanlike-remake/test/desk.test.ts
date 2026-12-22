import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import client from '../webui/client.js';
import { deskCall, deskCopy, deskMomentFor } from 'humanlike-playbook-schema';
import { deskSnapshot, type DeskQueues, type DeskFacts } from '../src/desk.ts';
import { packHarness } from './helpers/pack-harness.ts';
import { writeSettings } from './helpers/grants.ts';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const facts: DeskFacts = {
  pack: { id: 'demo', version: '0.1.0' }, families: {}, extensions: 0, mounting: false,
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
  const snapshot = () => desk('snapshot') as Promise<ReturnType<typeof deskSnapshot>>;
  return { ...h, desk, snapshot };
}

test('装订台只转发白名单里的分区和方法，保留数组原样', () => {
  const table = { packs: ['list'] };
  assert.deepEqual(deskCall(table, ['packs', 'list', [{ offset: 5 }]]), {
    target: 'packs', method: 'list', args: [{ offset: 5 }],
  });
  for (const args of [
    ['desk', 'call', []], ['constructor', 'apply', []], ['__proto__', 'list', []],
    ['packs', 'unknown', []], ['packs', 'list', {}], ['packs', 'list', [], 'extra'],
  ]) assert.throws(() => deskCall(table, args));
  const copy = deskCopy();
  assert.equal(new Set(copy.handles.map((h) => h.id)).size, 5);
  assert.equal(new Set(copy.moments.map((m) => m.id)).size, 8);
  assert.ok(copy.cards.every((c) => copy.tiers.some((tier) => tier.tier === c.tier)));
  assert.ok(copy.cards.filter((c) => c.tier !== 'A').every((c) => copy.tiers.find((x) => x.tier === c.tier)?.reconfirm));
  assert.equal(deskMomentFor({ ...facts, locked: true, empty: false, waiting: 2 }), 'locked');
});

test('审核卡只列待审项目，同名 id 按来源分开，拒绝过的请求不重复询问', () => {
  const req = {
    id: 'r', reason: '测试', tool: { pack: facts.pack!, toolId: 'save' },
    level: 'B', scope: { kind: 'enablement', enablementId: 'test' },
    createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-01T01:00:00Z',
  } as const;
  const queues: DeskQueues = {
    authorization: [{ ...req, status: 'denied' }, { ...req, id: 'n', status: 'pending' }],
    proactive: [],
    memoryReview: [{ id: '1', status: 'pending', text: '记忆' }, { id: '2', status: 'approved', text: '旧' }],
    socialReview: [{ id: '1', status: 'pending', term: '简称', suggestion: '解释', scope: 'group' }],
  };
  const snap = deskSnapshot(facts, queues);
  assert.equal(snap.moment, 'waiting');
  assert.match(snap.waiting[0]!.detail, /本次启用期间.*8 小时，重启失效/);
  assert.deepEqual(snap.waiting.map((item) => [item.key, item.confirmMethod, item.confirmArgs]), [
    ['authorization:n', 'confirm', ['n']], ['memory:1', 'approve', ['1']], ['social:1', 'approve', ['1']],
  ]);
  assert.ok(snap.waiting.every((item) => deskCopy().cards.some((spec) => item.card === spec.id)));
});

test('主包不带可选面板，逐个挂扩展后能读到对应档案，移除后拒绝旧卡', async (t) => {
  const h = await mounted(t);
  assert.deepEqual((await h.snapshot()).facts.families, {});
  for (const panel of ['memory', 'humanizer', 'social', 'corpus', 'emotion']) {
    const packId = 'humanlike-' + panel;
    await h.desk('call', ['packs', 'setExtension', [{ packId, enabled: true }]]);
    const owner = (await h.snapshot()).facts.families[panel];
    assert.ok(owner?.startsWith(packId + '@'), panel);
    const method = panel === 'memory' ? 'status' : 'snapshot';
    const state = await h.desk('call', [panel, method, [], owner]) as { pack: { id: string } };
    assert.equal(state.pack.id, packId);
    await h.desk('call', ['packs', 'setExtension', [{ packId, remove: true }]]);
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

test('装订台浏览器：首读失败可重试，两条卡逐条暂缓，键盘重选后取消不写、失败不报成功', async (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const root = doc.body;
  const h = (tag: string, cls?: string | null, text = '') => {
    const el = doc.createElement(tag);
    el.className = cls ?? '';
    el.textContent = text;
    return el;
  };
  let confirm = false;
  let started = false;
  const ui = {
    h,
    sheet: () => {
      const el = h('div');
      const body = h('div', 'sheetbody');
      el.append(body);
      return { el, body };
    },
    msgline: () => h('div'),
    rowbar: () => h('div'),
    placeholder: (text: string) => h('div', '', text),
    button: (label: string, opts: { onClick?: () => void } = {}) => {
      const button = h('button', '', label);
      if (opts.onClick) button.addEventListener('click', opts.onClick);
      return button;
    },
    confirm: async () => confirm,
  };
  const calls: unknown[][] = [];
  const waiting = ['first', 'second'].map((key) => ({
    key, card: 'authorize-C', title: key, family: 'demo', plain: '测试', detail: '',
    panel: 'authorization', confirmMethod: 'confirm', confirmArgs: [key],
  }));
  await client.panels['desk']!.mount({
    root, ui,
    invoke: async (method: string, args: unknown[] = []) => {
      if (method === 'copy') return deskCopy();
      if (method === 'snapshot') {
        if (!started) throw new Error('暂不可用');
        return { facts, moment: 'waiting', why: '两件', footer: 'demo', waiting };
      }
      calls.push(args);
      return { ok: false, reason: '模拟拒绝' };
    },
  });
  const find = (selector: string) => {
    const el = root.querySelector<HTMLElement>(selector);
    assert.ok(el, selector + ' ' + root.textContent?.slice(0, 180));
    return el;
  };
  await flush();
  assert.match(find('.bd-status').textContent ?? '', /暂不可用/);
  started = true;
  find('.bd-moment button').click();
  await flush();
  assert.equal(find('.bd-lit .bd-slip-title').textContent, 'first');
  assert.equal(find('.bd-why').hidden, false);
  find('.bd-stacked .is-stacked').click();
  assert.equal(find('.bd-lit .bd-slip-title').textContent, 'second');
  for (let i = 0; i < 2; i++) find('.bd-lit .bd-slip-actions button:nth-of-type(2)').click();
  assert.equal(root.querySelectorAll('.bd-stacked .is-stacked').length, 2);
  assert.equal(find('.bd-why').hidden, true, '右栏已有说明时不再重复显示');
  find('.bd-stacked .is-stacked').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter' }));
  const id = find('.bd-lit .bd-slip-title').textContent;
  find('.bd-lit .is-primary').click();
  await flush();
  assert.equal(calls.length, 0);
  confirm = true;
  find('.bd-lit .is-primary').click();
  await flush();
  assert.deepEqual(calls, [['authorization', 'confirm', [id]]]);
  assert.match(find('.bd-status.bad').textContent ?? '', /模拟拒绝/);
});
