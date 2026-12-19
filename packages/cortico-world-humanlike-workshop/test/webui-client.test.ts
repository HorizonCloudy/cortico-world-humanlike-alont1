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
