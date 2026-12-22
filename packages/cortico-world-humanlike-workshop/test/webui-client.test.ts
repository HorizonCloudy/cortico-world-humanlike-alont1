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
import { DESK_PANEL_ID, WORKSHOP_PANEL_IDS } from '../src/desk.ts';
import { HumanlikeWorkshopWorld } from '../src/index.ts';
import { HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS } from '../src/login/index.ts';
import { flush, makePanelContext } from './helpers/panel-ctx.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

interface PackageJson {
  readonly main?: string;
  readonly files: string[];
  readonly cortico: { readonly webUiClient?: string; readonly webUiStyle?: string };
}

const packageJson = JSON.parse(
  readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'),
) as PackageJson;

test('浏览器 bundle：无 import、无请求、无本地存储、无自带 YAML 解析', () => {
  const text = readFileSync(join(PACKAGE_DIR, 'webui', 'client.js'), 'utf8');
  assert.doesNotMatch(text, /^\s*import\s/m);
  assert.doesNotMatch(text, /\bfetch\s*\(/);
  assert.doesNotMatch(text, /XMLHttpRequest|WebSocket|EventSource/);
  assert.doesNotMatch(text, /localStorage|sessionStorage|indexedDB|document\.cookie/);
  // 标签与值一律 textContent：不拼 HTML 字符串。
  assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  // YAML 的解析 / 序列化只在共享包里；浏览器产物不自己实现一套。
  assert.doesNotMatch(text, /parseDocument|parseAllDocuments|YAML\.parse/);
  // 源码里不出现任何网址：授权链接与验证页都由运行时数据给出。
  // SVG 命名空间是 XML 标识符，不是可访问地址，先摘掉再查。
  assert.doesNotMatch(text.replaceAll('http://www.w3.org/2000/svg', ''), /https?:\/\//);
});

test('清单与 files 成对：webUiClient 存在且被 files 覆盖', () => {
  const clientPath = packageJson.cortico.webUiClient;
  assert.equal(typeof clientPath, 'string');
  assert.ok(clientPath !== undefined && existsSync(join(PACKAGE_DIR, clientPath)));
  // 入口所在的目录由 build / prepack 产出，干净检出上还没有：它的存在由 verify:install 核。
  const built = packageJson.main?.replace(/^\.\//, '').split('/')[0];
  for (const entry of packageJson.files) {
    if (entry === built) continue;
    assert.ok(existsSync(join(PACKAGE_DIR, entry)), `files 里的 ${entry} 不存在`);
  }
  assert.ok(
    packageJson.files.some((entry) => clientPath === entry || clientPath?.startsWith(`${entry}/`)),
    'webUiClient 必须被 files 的某一项覆盖',
  );
  const cssPath = packageJson.cortico.webUiStyle;
  assert.equal(cssPath, 'webui/desk.css');
  assert.ok(packageJson.files.some((entry) => cssPath === entry || cssPath.startsWith(`${entry}/`)));
  assert.match(readFileSync(join(PACKAGE_DIR, cssPath), 'utf8'), /\.bd-desk\b/);
});

test('bundle 键覆盖装订台声明，原 4 个 mount 仍在', () => {
  const world = new HumanlikeWorkshopWorld({
    cfg: {
      ...HUMANLIKE_WORKSHOP_DEFAULTS,
      login: { ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS },
    },
    dataDir: PACKAGE_DIR,
    identity: { homeDir: PACKAGE_DIR, cwd: PACKAGE_DIR, env: {} },
  });
  const declared = (world.webUi().panels ?? []).map((panel) => panel.id).sort();
  assert.deepEqual(declared, [DESK_PANEL_ID]);
  // 抽屉靠转发复用原 mount，所以 bundle 是「1 个装订台 + 4 个原分区」的并集。
  assert.deepEqual(
    Object.keys(bundle.panels).sort(),
    [DESK_PANEL_ID, ...WORKSHOP_PANEL_IDS].sort(),
  );
  // 面板 id 只用 [a-z0-9-]：路由按 id 拼，不接受其它字符。
  for (const id of Object.keys(bundle.panels)) assert.match(id, /^[a-z0-9-]+$/);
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

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const HASH = 'a'.repeat(64);

const EDITOR_MODEL = {
  sections: [
    {
      file: 'playbook.yaml',
      kind: 'root',
      label: '包根清单（playbook.yaml）',
      description: '包的身份、结构与元信息。',
      groups: [
        {
          id: 'identity',
          label: '包身份',
          fields: [
            {
              key: 'id',
              label: '包 id',
              description: '小写字母、数字、点、下划线或连字符。',
              type: 'text',
              required: true,
              covered: true,
              present: true,
              editable: true,
              value: 'demo',
            },
            {
              key: 'modules',
              label: '模块清单',
              description: '每行一个路径。',
              type: 'list',
              required: true,
              covered: true,
              present: true,
              editable: true,
              value: ['modules/a/module.yaml'],
            },
          ],
        },
        {
          id: 'advanced',
          label: '进阶字段',
          fields: [
            {
              key: 'derived',
              label: '派生记录',
              description: '父包身份。',
              type: 'textarea',
              required: false,
              covered: false,
              present: true,
              editable: false,
              value: undefined,
              note: '进阶字段：普通模式不覆盖，原样保留。',
            },
          ],
        },
      ],
      uncovered: [
        { key: 'derived', label: '派生记录', valueText: '{"parent":"x"}', reason: 'advanced' },
      ],
    },
  ],
};

test('表单面板：分组字段、未覆盖字段、即时错误、预览与带哈希的保存', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'read') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          files: [{ path: 'playbook.yaml', bytes: 12 }],
          issues: [],
          model: EDITOR_MODEL,
        };
      }
      if (method === 'validateField') {
        return { ok: false, code: 'E_FORM_ENUM', reason: '模块清单第 1 项格式不对' };
      }
      if (method === 'preview') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          problems: [],
          issues: [],
          changed: [{ path: 'playbook.yaml', text: 'modules:\n  - modules/b/module.yaml\n' }],
        };
      }
      if (method === 'save') {
        return { ok: false, code: 'E_EDITOR_CONFLICT', reason: '草稿在读取之后被修改', currentHash: 'b'.repeat(64) };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();

  // 分组、字段与未覆盖字段都渲染出来。
  assert.match(ctx.root.text, /包身份/);
  assert.match(ctx.root.text, /包 id/);
  assert.match(ctx.root.text, /未覆盖字段（进阶模式编辑）/);
  assert.match(ctx.root.text, /derived（派生记录）/);

  // 改列表字段：防抖后走 validateField，错误即时显示在字段下。
  const list = ctx.root.find((element) => element.tag === 'textarea');
  assert.ok(list !== undefined, '列表字段应有 textarea');
  list.onInput?.('modules/b/module.yaml');
  await sleep(220);
  await flush();
  assert.match(ctx.root.text, /E_FORM_ENUM：模块清单第 1 项格式不对/);
  assert.equal(ctx.invocations.some((item) => item.method === 'validateField'), true);
  const fieldError = ctx.root.find((element) => element.className === 'field-error bad');
  assert.ok(fieldError !== undefined, '字段错误行要有 bad 样式');
  assert.equal(fieldError.getAttribute('role'), 'alert', '字段错误也要能被读屏软件听到（审查 L30）');

  // 预览：显示改动后的 YAML，不发保存。
  const preview = ctx.root.find((element) => element.label === '预览（不落盘）');
  assert.ok(preview !== undefined);
  await preview.onClick?.();
  await flush();
  assert.match(ctx.root.text, /modules\/b\/module\.yaml/);

  // 保存：带上读时哈希；冲突回执只提示，不谎报成功。
  const save = ctx.root.find((element) => element.label === '保存');
  assert.ok(save !== undefined);
  await save.onClick?.();
  await flush();
  const call = ctx.invocations.find((item) => item.method === 'save');
  assert.deepEqual(call?.args, [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', key: 'modules', value: ['modules/b/module.yaml'] }],
      expectedHash: HASH,
    },
  ]);
  assert.match(ctx.root.text, /E_EDITOR_CONFLICT/);
});

test('开发者面板：源码、SDK、日志与测试入口都经 RPC，浏览器不解析 YAML', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'source') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          files: [
            {
              file: 'playbook.yaml',
              bytes: 9,
              text: 'id: demo\n',
              outline: { file: 'playbook.yaml', nodes: [], truncated: false },
            },
          ],
          note: 'source note',
        };
      }
      if (method === 'sdk') return { ok: true, contextKeys: ['panel'], text: 'SDK 文本：只有 panel' };
      if (method === 'logs') {
        return {
          ok: true,
          workshop: [{ at: '2026-01-01T00:00:00.000Z', op: 'sdk', ok: true }],
          external: [],
          note: '只给 basename 与错误码',
        };
      }
      if (method === 'tests') {
        return {
          ok: true,
          passed: true,
          summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
          skippedForRuntime: 0,
          text: '测试文本',
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['developer']?.mount(ctx);
  await flush();

  assert.match(ctx.root.text, /开发者模式/);
  assert.match(ctx.root.text, /playbook\.yaml/);
  assert.ok(ctx.invocations.some((item) => item.method === 'drafts'));
  assert.ok(ctx.invocations.some((item) => item.method === 'source'));

  const sdkTab = ctx.root.find((element) => element.label === 'SDK');
  assert.ok(sdkTab, '应有 SDK 标签');
  await sdkTab.onClick?.();
  await flush();
  assert.ok(ctx.invocations.some((item) => item.method === 'sdk'));
  assert.match(ctx.root.text, /SDK 文本/);

  const logsTab = ctx.root.find((element) => element.label === '日志');
  assert.ok(logsTab, '应有日志标签');
  await logsTab.onClick?.();
  await flush();
  assert.ok(ctx.invocations.some((item) => item.method === 'logs'));
  assert.match(ctx.root.text, /只给 basename 与错误码/);

  const testsTab = ctx.root.find((element) => element.label === '测试');
  await testsTab?.onClick?.();
  await flush();
  const run = ctx.root.find((element) => element.label === '运行静态用例');
  assert.ok(run);
  await run.onClick?.();
  await flush();
  assert.ok(ctx.invocations.some((item) => item.method === 'tests'));
  assert.match(ctx.root.text, /测试文本/);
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

/* ── 动作结果与异步渲染（审查 M68 / M72 / M80）─────────────────── */

test('GitHub 登录终态的失败原因不被随后的刷新覆盖（审查 M68）', async () => {
  let pollResult: Record<string, unknown> = { status: 'pending' };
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
      if (method === 'githubPoll') return pollResult;
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['account']?.mount(ctx);
  await flush();
  ctx.checkboxes[0]?.setChecked(true);
  const start = ctx.root.find((element) => element.label === '开始 GitHub 设备登录');
  assert.ok(start);
  await start.onClick?.();
  await flush();
  pollResult = { status: 'expired_token', reason: '设备码已过期，请重新开始' };
  ctx.intervals[0]?.fn();
  await flush();
  assert.match(ctx.root.text, /设备码已过期，请重新开始/);
  assert.equal(ctx.root.text.includes('账户面板已刷新。'), false, '刷新不能盖掉失败原因');
});

test('FFA 登录失败后还能取消并重新生成链接（审查 M80）', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'state') return FFA_STATE;
      if (method === 'ffaStart') return { ok: true, url: 'https://ffahub.net/authorize?client_id=c1' };
      if (method === 'ffaComplete') return { ok: false, code: 'E_LOGIN_STATE', reason: 'state 对不上' };
      if (method === 'cancel') return { ok: true };
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['account']?.mount(ctx);
  await flush();
  ctx.checkboxes[0]?.setChecked(true);
  const start = ctx.root.find((element) => element.label === '生成 FFA 授权链接');
  assert.ok(start);
  await start.onClick?.();
  await flush();
  const finish = ctx.root.find((element) => element.label === '完成 FFA 登录');
  assert.ok(finish);
  await finish.onClick?.();
  await flush();
  assert.match(ctx.root.text, /state 对不上/);
  const cancel = ctx.root.find((element) => element.label === '取消登录');
  assert.ok(cancel, 'FFA 也要有取消口，否则失败的尝试锁住按钮');
  await cancel.onClick?.();
  await flush();
  const again = ctx.root.find((element) => element.label === '生成 FFA 授权链接');
  assert.ok(again);
  assert.equal(again.disabled, false, '取消后能重新生成链接');
});

test('开发者面板换页签后旧页签的回执不画进新 body（审查 M72）', async () => {
  let releaseSource: ((value: unknown) => void) | undefined;
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'source') {
        return new Promise((resolve) => {
          releaseSource = resolve;
        });
      }
      if (method === 'sdk') return { ok: true, contextKeys: ['panel'], text: 'SDK 文本：只有 panel' };
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['developer']?.mount(ctx);
  await flush();
  assert.ok(releaseSource, '源码回执应还在途中');
  const sdkTab = ctx.root.find((element) => element.label === 'SDK');
  assert.ok(sdkTab);
  await sdkTab.onClick?.();
  await flush();
  assert.match(ctx.root.text, /SDK 文本/);
  releaseSource({
    ok: true,
    name: 'alpha',
    hash: HASH,
    files: [{ file: 'playbook.yaml', bytes: 9, text: 'id: demo\n', outline: { file: 'playbook.yaml', nodes: [], truncated: false } }],
    note: 'source note',
  });
  await flush();
  const text = ctx.root.text;
  assert.match(text, /SDK 文本/);
  assert.equal(text.includes('playbook.yaml'), false, '旧页签的 YAML 卡片不能追加到 SDK 页');
});

test('开发者面板异步渲染失败要上屏，不是未处理的 promise 拒绝（审查 M72）', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'source') {
        return { ok: true, name: 'alpha', hash: HASH, files: [], note: '' };
      }
      if (method === 'review') throw new Error('宿主中止了这次调用');
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['developer']?.mount(ctx);
  await flush();
  const reviewTab = ctx.root.find((element) => element.label === '审核准备');
  assert.ok(reviewTab);
  await reviewTab.onClick?.();
  await flush();
  assert.match(ctx.root.text, /宿主中止了这次调用/);
});

test('控件有可读名字：草稿下拉与字段控件都带 aria-label', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'read') {
        return { ok: true, name: 'alpha', hash: HASH, files: [], issues: [], model: EDITOR_MODEL };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const draft = ctx.root.find(
    (element) => element.tag === 'select' && element.getAttribute('aria-label') === '选择草稿',
  );
  assert.ok(draft !== undefined, '草稿下拉要有可读名字');
  const field = ctx.root.find(
    (element) => element.tag === 'textarea' && (element.getAttribute('aria-label') ?? '') !== '',
  );
  assert.ok(field !== undefined, '字段控件要有可读名字');
});

test('状态行给读屏软件播报：成功 polite，报错 alert（审查 L30）', async () => {
  let broken = false;
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method !== 'state') throw new Error(`unexpected ${method}`);
      if (broken) throw new Error('状态读不到');
      return {
        world: 'humanlike-workshop',
        enabled: true,
        draftsRoot: 'drafts',
        author: '',
        authorSource: 'config',
        implementations: [],
      };
    },
  });
  await bundle.panels['status']?.mount(ctx);
  await flush();
  const status = ctx.root.find((element) => element.className === 'msgline');
  assert.ok(status !== undefined, '状态行要渲染出来');
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.getAttribute('aria-live'), 'polite');

  broken = true;
  const refresh = ctx.root.find((element) => element.label === '刷新');
  assert.ok(refresh !== undefined);
  await refresh.onClick?.();
  await flush();
  assert.match(status.textContent, /状态读不到/);
  assert.equal(status.getAttribute('role'), 'alert', '报错要立刻播报，不能只换个颜色');
  assert.equal(status.getAttribute('aria-live'), 'assertive');
});

/** 脚本里的命令 → 提供它的包：只列本仓脚本真的用到的三个。 */
const BIN_OWNER: Record<string, string> = { esbuild: 'esbuild', tsx: 'tsx', tsc: 'typescript' };

test('脚本调用的构建器都在本包 devDependencies 里：过滤安装也能 prepack（审查 L31）', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  const missing = [];
  for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
    for (const segment of String(script).split('&&')) {
      const bin = segment.trim().split(/\s+/)[0];
      const owner = BIN_OWNER[bin];
      if (owner !== undefined && !declared.has(owner)) missing.push(`${name} → ${bin}`);
    }
  }
  assert.deepEqual(missing, [], '根目录的 .bin 不算：单包安装与 --filter 安装都要能跑');
});

test('同时编辑两份源码：跨页保留、切换先问、顺序提交沿用新哈希且不会覆盖外部版本', async () => {
  const files = ['a.yaml', 'b.yaml'].map((file) => ({ file, bytes: 4, text: 'a: 1' }));
  const hashes: string[] = [];
  let hash = HASH;
  const ctx = makePanelContext({
    invoke: (method, args) => {
      if (method === 'drafts') return { ok: true, drafts: ['alpha', 'beta'] };
      if (method === 'source') return { ok: true, name: 'alpha', hash, files: structuredClone(files) };
      if (method === 'sdk') return { ok: true, text: 'SDK' };
      if (method === 'sourceReplace') {
        const input = args?.[0] as { file: string; text: string; expectedHash: string };
        hashes.push(input.expectedHash);
        if (input.expectedHash !== hash) return { ok: false, code: 'E_EDITOR_CONFLICT', reason: '已被修改' };
        files.find((file) => file.file === input.file)!.text = input.text;
        hash = 'b'.repeat(64);
        return { ok: true, hash };
      }
      throw new Error(method);
    },
  });
  await bundle.panels['developer']?.mount(ctx);
  await flush();
  const area = (name: string) => ctx.root.find((el) => el.getAttribute('aria-label') === `${name}.yaml 原文`)!;
  const click = async (label: string, index = 0) => {
    const button = ctx.root.findAll((el) => el.label === label)[index];
    assert.ok(button);
    await button.onClick?.();
    await flush();
  };
  for (const name of ['a', 'b']) {
    area(name).value = `a: ${name}`;
    area(name).onInput?.(area(name).value);
  }
  assert.match(ctx.guards[0]?.() ?? '', /2 份/);
  await click('结构化写回');
  assert.equal(ctx.invocations.some((i) => i.method === 'sourceSave'), false);
  assert.match(ctx.root.text, /未保存的原文/);
  await click('保存原文');
  assert.equal(files[0]!.text, 'a: a');
  assert.equal(files[1]!.text, 'a: 1');
  assert.equal(area('b').value, 'a: b');
  assert.match(ctx.guards[0]?.() ?? '', /1 份/);
  await click('SDK');
  await click('YAML 源码');
  const globals = globalThis as unknown as { confirm?: () => boolean };
  const previous = globals.confirm;
  let confirms = 0;
  try {
    globals.confirm = () => { confirms += 1; return false; };
    const select = ctx.root.find((el) => el.getAttribute('aria-label') === '选择草稿')!;
    select.value = 'beta';
    select.onChange?.('beta');
    await click('刷新草稿');
    assert.equal(select.value, 'alpha');
    assert.equal(confirms, 2);
    assert.equal(area('b').value, 'a: b');
  } finally {
    if (previous === undefined) delete globals.confirm;
    else globals.confirm = previous;
  }
  hash = 'c'.repeat(64);
  await click('保存原文', 1);
  assert.deepEqual(hashes, [HASH, 'b'.repeat(64)]);
  assert.match(ctx.root.text, /E_EDITOR_CONFLICT/);
  assert.equal(area('b').value, 'a: b');
  assert.equal(files[1]!.text, 'a: 1');
});

for (const mode of ['throw', 'error', 'changed', 'truncated'] as const) {
  test(`写入成功后重读 ${mode}：切到 SDK 不丢原文，核对前不重写，核对后只用新版本`, async () => {
    let hash = HASH;
    const submitted = 'a: submitted';
    const disk = new Map([['a.yaml', 'a: old'], ['b.yaml', 'b: old']]);
    const writes: string[] = [];
    let reads = 0;
    const ctx = makePanelContext({
      invoke: (method, args) => {
        if (method === 'drafts') return { ok: true, drafts: ['alpha'] };
        if (method === 'sdk') return { ok: true, text: 'SDK' };
        if (method === 'sourceReplace') {
          const { expectedHash, file, text } = args?.[0] as { expectedHash: string; file: string; text: string };
          assert.equal(expectedHash, hash);
          writes.push(expectedHash);
          disk.set(file, text);
          hash = ['b', 'd', 'e'][writes.length - 1]!.repeat(64);
          return { ok: true, hash };
        }
        assert.equal(method, 'source');
        reads++;
        if (reads === 2) {
          if (mode === 'throw') throw new Error('模拟中断');
          if (mode === 'error') return { ok: false, reason: '模拟中断' };
          if (mode === 'changed') {
            hash = 'c'.repeat(64);
            disk.set('a.yaml', 'a: external');
          }
        }
        const truncated = mode === 'truncated' && reads === 2;
        const files = [...disk].map(([file, text]) => ({ file, text, bytes: text.length }));
        return { ok: true, name: 'alpha', hash, files: truncated ? files.slice(1) : files, truncated };
      },
    });
    await bundle.panels['developer']?.mount(ctx);
    await flush();
    const area = (file: string) => ctx.root.find((el) => el.getAttribute('aria-label') === file + '.yaml 原文')!;
    const click = async (label: string, index = 0) => {
      const button = ctx.root.findAll((el) => el.label === label)[index];
      assert.ok(button, label);
      if (!button.disabled) await button.onClick?.();
      await flush();
    };
    for (const [file, text] of [['a', submitted], ['b', 'b: local']] as const) {
      area(file).value = text;
      area(file).onInput?.(text);
    }
    await click('保存原文');
    await click('SDK');
    await click('YAML 源码');
    assert.equal(area('a').value, submitted);
    assert.equal(area('b').value, 'b: local');
    assert.match(ctx.guards[0]?.() ?? '', /2 份/);
    await click('保存原文', 1);
    assert.deepEqual(writes, [HASH], '核对之前，不能拿旧哈希再写');
    await click('重新核对源码');
    assert.equal(reads, 3);
    assert.equal(area('a').value, submitted);
    assert.equal(area('b').value, 'b: local');
    if (mode === 'changed') {
      assert.match(ctx.root.text, /a: external/);
      await click('保存原文');
      assert.deepEqual(writes, [HASH], '冲突未解决，不覆盖外部新稿');
      await click('保留我的输入');
      assert.equal(area('a').value, submitted);
      assert.match(ctx.guards[0]?.() ?? '', /2 份/);
    } else {
      assert.match(ctx.guards[0]?.() ?? '', /1 份/);
    }
    const expectedHash = hash;
    await click('保存原文', 1);
    assert.deepEqual(writes, [HASH, expectedHash]);
    assert.equal(disk.get('b.yaml'), 'b: local');
    if (mode === 'changed') {
      assert.equal(disk.get('a.yaml'), 'a: external');
      assert.match(ctx.guards[0]?.() ?? '', /1 份/);
      await click('保存原文');
      assert.deepEqual(writes, [HASH, expectedHash, 'd'.repeat(64)]);
    }
    assert.equal(disk.get('a.yaml'), submitted);
    assert.equal(ctx.guards[0]?.(), null);
  });
}

test('结构化输入按文件保留：冲突、切页和重读失败不丢值，核对成功后才允许手动重试', async () => {
  const fresh = 'b'.repeat(64);
  const saved = 'c'.repeat(64);
  const writes: unknown[] = [];
  let reads = 0;
  const ctx = makePanelContext({
    invoke: (method, args) => {
      if (method === 'drafts') return { ok: true, drafts: ['alpha', 'beta'] };
      if (method === 'sdk') return { ok: true, text: 'SDK' };
      if (method === 'sourceSave') {
        writes.push(args?.[0]);
        if (writes.length === 1) return { ok: false, code: 'E_EDITOR_CONFLICT', reason: '草稿已变动' };
        return { ok: true, hash: saved };
      }
      assert.equal(method, 'source');
      reads++;
      if (reads === 2 || reads === 5) throw new Error('模拟重读中断');
      const hash = reads === 1 ? HASH : writes.length === 1 ? fresh : saved;
      const files = [
        { file: 'a.yaml', text: hash === saved ? 'items: [{n: 0, ok: false}]' : 'items: []' },
        { file: 'b.yaml', text: 'other: true' },
      ].map((item) => ({ ...item, bytes: item.text.length }));
      if (reads === 3) files.pop(); // 读回被截断，另一份有输入的文件缺失。
      return { ok: true, name: 'alpha', hash, files };
    },
  });
  await bundle.panels['developer']?.mount(ctx);
  await flush();
  const fields = (i: number) => [
    ctx.root.findAll((el) => el.tag === 'input')[i]!,
    ctx.root.findAll((el) => el.tag === 'select' && !el.getAttribute('aria-label'))[i]!,
    ctx.root.findAll((el) => el.tag === 'textarea' && !el.getAttribute('aria-label'))[i]!,
  ];
  const click = async (label: string, index = 0) => {
    const button = ctx.root.findAll((el) => el.label === label)[index]!;
    await button.onClick?.();
    await flush();
  };
  const edits = [['[ "items", 0 ]', 'insert', '{ "n": 0, "ok": false }'], ['["other"]', 'remove', 'null']];
  edits.forEach((values, i) => fields(i).forEach((el, j) => {
    el.value = values[j]!;
    (el.onInput ?? el.onChange)?.(el.value);
  }));
  const values = () => [0, 1].map((i) => fields(i).map((el) => el.value));
  const blocked = () => {
    const buttons = ctx.root.findAll((el) => el.label === '保存原文' || el.label === '结构化写回');
    assert.equal(buttons.length, 4);
    assert.ok(buttons.every((el) => el.disabled));
  };
  await click('结构化写回');
  assert.match(ctx.root.text, /E_EDITOR_CONFLICT/);
  assert.deepEqual(values(), edits);
  blocked();
  await click('SDK');
  await click('YAML 源码');
  for (const reason of [/模拟重读中断/, /读取被截断/]) {
    await click('重新核对源码');
    assert.match(ctx.root.text, reason);
    assert.deepEqual(values(), edits);
    blocked();
  }
  await click('结构化写回', 1); // 直接调回调，按钮禁用以外也要防重写。
  assert.equal(writes.length, 1);
  await click('重新核对源码');
  assert.equal(writes.length, 1);
  assert.deepEqual(values(), edits);
  assert.match(ctx.root.text, /结构化输入基于旧版/);
  const applyButtons = () => ctx.root.findAll((el) => el.label === '结构化写回');
  assert.ok(applyButtons().every((el) => el.disabled));
  await click('结构化写回');
  assert.equal(writes.length, 1, '下标可能已移位，不能直接沿用旧路径');
  await click('已核对结构化路径');
  assert.deepEqual(applyButtons().map((el) => el.disabled), [false, true]);
  assert.equal(writes.length, 1, '核对路径不自动写回');
  await click('结构化写回');
  const edit = { file: 'a.yaml', path: ['items', 0], op: 'insert', value: { n: 0, ok: false } };
  assert.deepEqual(writes, [HASH, fresh].map((expectedHash) => ({ name: 'alpha', expectedHash, edits: [edit] })));
  blocked();
  assert.deepEqual(values(), edits);
  await click('重新核对源码');
  assert.equal(writes.length, 2, '核对已提交的 insert 不会再插入一次');
  assert.deepEqual(values(), [['', 'set', ''], edits[1]]);
  assert.ok(applyButtons()[1]!.disabled, '确认第一份文件不能解锁另一份文件');
  assert.match(ctx.guards[0]?.() ?? '', /1 份/);
});
