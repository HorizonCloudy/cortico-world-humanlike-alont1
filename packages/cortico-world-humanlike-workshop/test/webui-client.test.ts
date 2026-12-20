/**
 * webui/client.js 是手写、预构建的浏览器产物：这里核静态边界、导出形状、
 * 清单与 files 的成对关系，并真正挂载账户面板点一次开始。
 * 它不 import 任何东西、不发第三方请求、不碰 localStorage / sessionStorage / cookie。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import {
  SANDBOX_FORBIDDEN_ACTIONS,
  SANDBOX_FORBIDDEN_TOKENS,
  SANDBOX_IFRAME_SANDBOX,
  checkSandboxAction,
  checkSandboxMessage,
  isSandboxMessage,
  sandboxBridgeScript,
  sandboxCsp,
  sandboxDocument,
  sandboxNonce,
} from '../../humanlike-playbook-schema/src/sandbox.ts';
import bundle from '../webui/client.js';
import { HUMANLIKE_WORKSHOP_DEFAULTS } from '../src/config.ts';
import { HumanlikeWorkshopWorld } from '../src/index.ts';
import { HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS } from '../src/login/index.ts';
import { flush, makePanelContext } from './helpers/panel-ctx.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

interface PackageJson {
  readonly files: string[];
  readonly cortico: { readonly webUiClient?: string; readonly webUiStyle?: string };
}

const packageJson = JSON.parse(
  readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'),
) as PackageJson;

test('浏览器 bundle：无 import、无请求、无本地存储', () => {
  const text = readFileSync(join(PACKAGE_DIR, 'webui', 'client.js'), 'utf8');
  assert.doesNotMatch(text, /^\s*import\s/m);
  assert.doesNotMatch(text, /\bfetch\s*\(/);
  assert.doesNotMatch(text, /XMLHttpRequest|WebSocket|EventSource/);
  assert.doesNotMatch(text, /localStorage|sessionStorage|document\.cookie/);
  // 源码里不出现任何网址：授权链接与验证页都由运行时数据给出。
  assert.doesNotMatch(text, /https?:\/\//);
});

test('清单与 files 成对：webUiClient 存在且被 files 覆盖', () => {
  const clientPath = packageJson.cortico.webUiClient;
  assert.equal(typeof clientPath, 'string');
  assert.ok(clientPath !== undefined && existsSync(join(PACKAGE_DIR, clientPath)));
  for (const entry of packageJson.files) {
    assert.ok(existsSync(join(PACKAGE_DIR, entry)), `files 里的 ${entry} 不存在`);
  }
  assert.ok(
    packageJson.files.some((entry) => clientPath === entry || clientPath?.startsWith(`${entry}/`)),
    'webUiClient 必须被 files 的某一项覆盖',
  );
  // webUiStyle 从属于 webUiClient：有样式就必须有客户端。
  if (packageJson.cortico.webUiStyle !== undefined) {
    assert.equal(typeof clientPath, 'string');
    assert.ok(existsSync(join(PACKAGE_DIR, packageJson.cortico.webUiStyle)));
  }
});

test('panels 与 bundle 键一致', () => {
  const world = new HumanlikeWorkshopWorld({
    cfg: {
      ...HUMANLIKE_WORKSHOP_DEFAULTS,
      login: { ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS },
    },
    dataDir: PACKAGE_DIR,
    identity: { homeDir: PACKAGE_DIR, cwd: PACKAGE_DIR, env: {} },
  });
  const declared = (world.webUi().panels ?? []).map((panel) => panel.id).sort();
  assert.deepEqual(Object.keys(bundle.panels).sort(), declared);
});

const FFA_STATE = {
  login: {
    enabled: true,
    provider: 'ffa',
    providerLabel: 'FFA Hub',
    supported: true,
    unavailableReason: null,
    account: null,
  },
};

const GITHUB_STATE = {
  login: {
    enabled: true,
    provider: 'github',
    providerLabel: 'GitHub',
    supported: true,
    unavailableReason: null,
    account: null,
  },
};

test('账户面板：挂载后点一次开始，FFA 授权链接真的显示', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'state') return FFA_STATE;
      if (method === 'ffaStart') return { ok: true, url: 'https://ffahub.net/authorize?client_id=client-1' };
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['account']?.mount(ctx);
  await flush();

  ctx.checkboxes[0]?.setChecked(true);
  const start = ctx.root.find((element) => element.label === '生成 FFA 授权链接');
  assert.ok(start !== undefined, '开始按钮应存在');
  await start.onClick?.();
  await flush();

  assert.match(ctx.root.text, /https:\/\/ffahub\.net\/authorize\?client_id=client-1/);
  assert.equal(ctx.invocations.some((item) => item.method === 'ffaStart'), true);
  assert.deepEqual(
    ctx.invocations.find((item) => item.method === 'ffaStart')?.args,
    [true],
  );
});

test('账户面板：GitHub 设备码与验证页真的显示，并开始轮询', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'state') return GITHUB_STATE;
      if (method === 'githubStart') {
        return {
          ok: true,
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresIn: 900,
          interval: 5,
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['account']?.mount(ctx);
  await flush();

  ctx.checkboxes[0]?.setChecked(true);
  const start = ctx.root.find((element) => element.label === '开始 GitHub 设备登录');
  assert.ok(start !== undefined, '开始按钮应存在');
  await start.onClick?.();
  await flush();

  assert.match(ctx.root.text, /ABCD-1234/);
  assert.match(ctx.root.text, /https:\/\/github\.com\/login\/device/);
  assert.equal(ctx.intervals.length, 1);
  assert.equal(ctx.intervals[0]?.ms, 5000);
});

test('UI 沙箱助手：iframe 只允许 allow-scripts，CSP 挡网络，消息校验不看 origin', () => {
  const sandbox = bundle.sandbox;
  assert.equal(sandbox.iframeSandbox, 'allow-scripts');
  for (const token of ['allow-same-origin', 'allow-top-navigation', 'allow-popups']) {
    assert.equal(sandbox.forbiddenTokens.includes(token), true, token);
    assert.equal(sandbox.iframeSandbox.includes(token), false, token);
  }
  assert.match(sandbox.csp(), /default-src 'none'/);
  assert.match(sandbox.csp(), /connect-src 'none'/);
  const doc = sandbox.document({ svg: '<svg></svg>', nonce: 'n1', script: 'x()' });
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<svg></svg>'));
  assert.match(doc, /<script nonce="n1">/);

  const message = { type: 'humanlike-sandbox', id: 'req-1' };
  assert.equal(sandbox.isMessage(message), true);
  assert.equal(sandbox.acceptMessage(message, { sourceMatches: true, expectedId: 'req-1' }).ok, true);
  assert.equal(sandbox.acceptMessage(message, { sourceMatches: false }).ok, false);
  assert.equal(sandbox.acceptMessage(message, { sourceMatches: true, expectedId: 'req-2' }).ok, false);
});

test('UI 沙箱与共享 sandbox.ts 逐项一致（防两份实现漂移）', () => {
  const sandbox = bundle.sandbox;
  assert.equal(sandbox.iframeSandbox, SANDBOX_IFRAME_SANDBOX);
  assert.deepEqual([...sandbox.forbiddenTokens], [...SANDBOX_FORBIDDEN_TOKENS]);
  assert.equal(sandbox.csp(), sandboxCsp());
  assert.equal(sandbox.csp('n1'), sandboxCsp({ nonce: 'n1' }));
  const options = { html: '<p>x</p>', svg: '<svg></svg>', script: 'y()', style: 'p{}', nonce: 'n1', title: 't' };
  assert.equal(sandbox.document(options), sandboxDocument(options));
  for (const sample of [
    { type: 'humanlike-sandbox', id: 'a' },
    { type: 'humanlike-sandbox', id: 'a', payload: 1 },
    { type: 'other', id: 'a' },
    { type: 'humanlike-sandbox', id: 'bad id' },
    { type: 'humanlike-sandbox', id: 'a', extra: 1 },
    null,
  ]) {
    assert.equal(sandbox.isMessage(sample), isSandboxMessage(sample), JSON.stringify(sample));
  }
  const message = { type: 'humanlike-sandbox', id: 'a' };
  for (const check of [{ sourceMatches: true }, { sourceMatches: false }, { sourceMatches: true, expectedId: 'b' }]) {
    assert.equal(
      sandbox.acceptMessage(message, check).ok,
      checkSandboxMessage(message, check).ok,
      JSON.stringify(check),
    );
  }
  // 动作桥：同一批样本，两端判定一致。
  assert.deepEqual([...sandbox.forbiddenActions], [...SANDBOX_FORBIDDEN_ACTIONS]);
  const actionSamples = [
    { type: 'humanlike-sandbox', id: 'a', payload: { kind: 'action', action: 'panel.read', args: [] } },
    { type: 'humanlike-sandbox', id: 'a', payload: { kind: 'action', action: 'confirm' } },
    { type: 'humanlike-sandbox', id: 'a', payload: { kind: 'action', action: 'other' } },
    { type: 'humanlike-sandbox', id: 'a', payload: { kind: 'action', action: 'panel.read', extra: 1 } },
    { type: 'humanlike-sandbox', id: 'a', payload: { kind: 'ready' } },
  ];
  for (const sample of actionSamples) {
    for (const check of [
      { sourceMatches: true, allowedActions: ['panel.read'] },
      { sourceMatches: false, allowedActions: ['panel.read'] },
      { sourceMatches: true, allowedActions: ['confirm'] },
    ]) {
      assert.equal(
        sandbox.acceptAction(sample, check).ok,
        checkSandboxAction(sample, check).ok,
        `${JSON.stringify(sample)} ${JSON.stringify(check)}`,
      );
    }
  }
  const bytes = Uint8Array.from({ length: 16 }, (_, index) => index);
  assert.equal(sandbox.nonce(() => bytes), sandboxNonce(() => bytes));
  assert.equal(sandbox.bridgeScript(), sandboxBridgeScript());
  assert.equal(
    sandbox.document({ html: '<p>x</p>', scripts: ['a()', 'b()'], nonce: 'n1' }),
    sandboxDocument({ html: '<p>x</p>', scripts: ['a()', 'b()'], nonce: 'n1' }),
  );
});

test('UI 沙箱：真 iframe 只用 allow-scripts + srcdoc，消息按 event.source 与 schema 过滤', (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const frame = bundle.sandbox.createFrame({ h: (tag: string) => doc.createElement(tag) }, {
    html: '<p>hi</p>',
    nonce: 'n1',
  }) as unknown as {
    frame: {
      tagName: string;
      getAttribute(name: string): string | null;
      contentWindow: unknown;
    };
    handle(event: { source: unknown; data: unknown }): { ok: boolean };
    onMessage(fn: (message: unknown) => void): void;
    dispose(): void;
  };
  doc.body.append(frame.frame as unknown as Node);
  assert.equal(frame.frame.tagName, 'IFRAME');
  assert.equal(frame.frame.getAttribute('sandbox'), 'allow-scripts');
  assert.match(frame.frame.getAttribute('srcdoc') ?? '', /Content-Security-Policy/);
  assert.match(frame.frame.getAttribute('srcdoc') ?? '', /<p>hi<\/p>/);

  const received: unknown[] = [];
  frame.onMessage((message) => received.push(message));
  const message = { type: 'humanlike-sandbox', id: 'req-1' };
  assert.equal(frame.handle({ source: frame.frame.contentWindow, data: message }).ok, true);
  assert.deepEqual(received, [message]);
  assert.equal(frame.handle({ source: dom.window, data: message }).ok, false);
  assert.equal(
    frame.handle({ source: frame.frame.contentWindow, data: { ...message, extra: 1 } }).ok,
    false,
  );
  frame.dispose();
});
