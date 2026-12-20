/**
 * 包 UI 服务端：文件正文只经 invoke 回传；停用、旧包、旧模块 id 与授权类动作
 * 一律在分派处拒绝。不启动世界进程，也不执行包内任何代码。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ModuleManifest, Playbook } from 'humanlike-playbook-schema';
import {
  SANDBOX_FORBIDDEN_ACTIONS,
  sandboxBridgeScript,
} from '../../humanlike-playbook-schema/src/sandbox.ts';
import type { LoadedPack } from '../src/loader.ts';
import {
  PACK_UI_FORBIDDEN_ACTIONS,
  PACK_UI_PANEL,
  invokePackUi,
  packUiActionProblem,
  packUiActionsOf,
} from '../src/pack-ui.ts';
import { PACKAGE_DIR } from './helpers/world.ts';

const playbook = { id: 'demo-pack', version: '1.2.3' } as unknown as Playbook;

const cardModule = {
  id: 'card',
  when: ['always'],
  unless: [],
  inject: ['static_prefix'],
  prompt: '卡片。',
  enabledBy: 'card.enabled',
  reads: ['card.scene'],
  ui: 'ui/card.html',
  uiScript: 'ui/card.js',
  tools: [],
} as ModuleManifest;

function fakePack(overrides: Partial<LoadedPack> = {}): LoadedPack {
  return {
    dir: '/tmp/demo-pack',
    playbook,
    modules: [cardModule],
    files: new Map([
      ['ui/card.html', '<button id="go">刷新</button>'],
      ['ui/card.js', 'window.humanlike.action("module.info")'],
    ]),
    ...overrides,
  };
}

function fakeEnv(options: { pack?: LoadedPack | undefined; blocked?: string | undefined } = {}) {
  const pack = 'pack' in options ? options.pack : fakePack();
  return {
    pack: () => pack,
    moduleBlocked: () => options.blocked,
    panelValue: (_module: ModuleManifest, key: string) =>
      key === 'card.scene' ? 'daily' : undefined,
  };
}

const call = (env: ReturnType<typeof fakeEnv>, method: string, args: unknown[] = []): unknown =>
  invokePackUi(env, method, args);

const identity = { packId: 'demo-pack', version: '1.2.3', moduleId: 'card' };

test('list：只给元信息，包含动作；停用模块带原因且不给动作', () => {
  const enabled = call(fakeEnv(), 'list') as {
    pack: { id: string; version: string };
    entries: Array<Record<string, unknown>>;
  };
  assert.deepEqual(enabled.pack, { id: 'demo-pack', version: '1.2.3' });
  assert.equal(enabled.entries.length, 1);
  assert.equal(enabled.entries[0]?.['moduleId'], 'card');
  assert.equal(enabled.entries[0]?.['enabled'], true);
  assert.deepEqual(
    (enabled.entries[0]?.['actions'] as Array<{ name: string }>).map((item) => item.name),
    ['module.info', 'panel.read'],
  );

  const disabled = call(fakeEnv({ blocked: '模块 card 已停用' }), 'list') as {
    entries: Array<Record<string, unknown>>;
  };
  assert.equal(disabled.entries[0]?.['enabled'], false);
  assert.equal(disabled.entries[0]?.['disabledReason'], '模块 card 已停用');
  assert.deepEqual(disabled.entries[0]?.['actions'], []);

  const empty = call(fakeEnv({ pack: undefined }), 'list');
  assert.deepEqual(empty, { pack: null, entries: [] });
});

test('load：按当前包身份回传 HTML 与 .js UI 脚本正文（纯文本）', () => {
  const loaded = call(fakeEnv(), 'load', [identity]) as Record<string, unknown>;
  assert.equal(loaded['packId'], 'demo-pack');
  assert.equal(loaded['version'], '1.2.3');
  assert.equal(loaded['moduleId'], 'card');
  assert.equal(loaded['html'], '<button id="go">刷新</button>');
  assert.equal(loaded['svg'], undefined);
  assert.equal(loaded['script'], 'window.humanlike.action("module.info")');

  const env = fakeEnv({
    pack: fakePack({
      files: new Map([['ui/card.svg', '<svg></svg>']]),
      modules: [{ ...cardModule, ui: 'ui/card.svg', uiScript: undefined }],
    }),
  });
  const svg = call(env, 'load', [identity]) as Record<string, unknown>;
  assert.equal(svg['svg'], '<svg></svg>');
  assert.equal(svg['html'], undefined);
});

test('load：旧包版本、旧模块 id、停用模块与没有 UI 的模块都拒绝', () => {
  assert.throws(() => call(fakeEnv(), 'load', [{ ...identity, version: '9.9.9' }]), /包已切换或升级/);
  assert.throws(() => call(fakeEnv(), 'load', [{ ...identity, packId: 'other' }]), /包已切换或升级/);
  assert.throws(() => call(fakeEnv(), 'load', [{ ...identity, moduleId: 'ghost' }]), /不在当前包/);
  assert.throws(
    () => call(fakeEnv({ blocked: '模块 card 已停用（开关 card.enabled 为关）' }), 'load', [identity]),
    /模块动作被拒绝/,
  );
  const noUi = fakeEnv({ pack: fakePack({ modules: [{ ...cardModule, ui: undefined }] }) });
  assert.throws(() => call(noUi, 'load', [identity]), /没有声明沙箱 UI/);
  assert.throws(() => call(fakeEnv({ pack: undefined }), 'load', [identity]), /没有挂载包/);
});

test('action：身份、停用、白名单逐项复核；旧帧请求不会执行', () => {
  const env = fakeEnv();
  assert.deepEqual(call(env, 'action', [{ ...identity, action: 'panel.read', args: ['card.scene'] }]), {
    key: 'card.scene',
    value: 'daily',
  });
  const info = call(env, 'action', [{ ...identity, action: 'module.info' }]) as Record<string, unknown>;
  assert.equal(info['moduleId'], 'card');
  assert.equal(info['enabledBy'], 'card.enabled');
  assert.deepEqual(info['reads'], ['card.scene']);

  // 旧包版本 / 旧模块 id / 停用模块：服务端拒绝。
  assert.throws(() => call(env, 'action', [{ ...identity, version: '0.0.1', action: 'module.info' }]), /包已切换或升级/);
  assert.throws(() => call(env, 'action', [{ ...identity, moduleId: 'ghost', action: 'module.info' }]), /不在当前包/);
  assert.throws(
    () => call(fakeEnv({ blocked: '模块 card 已停用' }), 'action', [{ ...identity, action: 'module.info' }]),
    /模块动作被拒绝/,
  );

  // 未声明的面板键、未知动作、多余字段都拒绝。
  assert.throws(() => call(env, 'action', [{ ...identity, action: 'panel.read', args: ['card.other'] }]), /reads 声明/);
  assert.throws(() => call(env, 'action', [{ ...identity, action: 'panel.write' }]), /不在模块 card 的白名单/);
  assert.throws(
    () => call(env, 'action', [{ ...identity, action: 'module.info', extra: 1 }]),
    /不接受字段/,
  );
  assert.throws(() => call(env, 'action', [{ ...identity, action: 'module.info', args: 'x' }]), /args 必须是数组/);
});

test('授权类动作经桥发来也不转发：confirm/deny/grant 等硬拒', () => {
  const env = fakeEnv();
  for (const action of PACK_UI_FORBIDDEN_ACTIONS) {
    const problem = packUiActionProblem(action);
    assert.ok(problem?.includes('授权入口'), action);
    assert.throws(
      () => call(env, 'action', [{ ...identity, action }]),
      /授权入口/,
      action,
    );
  }
  assert.equal(packUiActionProblem('panel.read'), undefined);
  assert.match(
    packUiActionProblem('Confirm') ?? '',
    /动作名不合法/,
    '大小写不同就被形状校验拒绝，同样到不了授权入口',
  );
});

test('未知方法不落到别的面板：只有 list / load / action', () => {
  assert.throws(() => call(fakeEnv(), 'confirm', ['req-1']), /未知的包 UI 方法/);
  assert.throws(() => call(fakeEnv(), 'grant', []), /未知的包 UI 方法/);
});

test('动作白名单随模块能力收缩：没有 reads 就没有 panel.read', () => {
  const names = packUiActionsOf({ ...cardModule, reads: [] }).map((item) => item.name);
  assert.deepEqual(names, ['module.info']);
  assert.equal(PACK_UI_PANEL, 'pack-ui');
});

test('两端禁转发名单一致；桥脚本不暴露 ctx / invoke / ui', () => {
  assert.deepEqual([...PACK_UI_FORBIDDEN_ACTIONS], [...SANDBOX_FORBIDDEN_ACTIONS]);
  const bridge = sandboxBridgeScript();
  assert.doesNotMatch(bridge, /ctx\.invoke|\binvoke\b|ctx\.ui|\bui\./);
  assert.doesNotMatch(bridge, /localStorage|sessionStorage|document\.cookie/);
});

test('源码级：包 UI 模块不 import / eval / require 包内代码', () => {
  const source = readFileSync(join(PACKAGE_DIR, 'src', 'pack-ui.ts'), 'utf8');
  assert.doesNotMatch(source, /\bimport\s*\(/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\beval\s*\(/);
  assert.doesNotMatch(source, /new\s+Function\s*\(/);
});

test('行为级：load 只回传文本，包脚本的副作用不会在世界进程发生', () => {
  const marker = '__packUiLoadedInWorld';
  const globalRecord = globalThis as Record<string, unknown>;
  delete globalRecord[marker];
  const pack = fakePack({
    files: new Map([
      ['ui/card.html', '<p>hi</p>'],
      ['ui/card.js', `globalThis.${marker} = true`],
    ]),
  });
  const loaded = call(fakeEnv({ pack }), 'load', [identity]) as Record<string, unknown>;
  assert.equal(loaded['script'], `globalThis.${marker} = true`);
  assert.equal(globalRecord[marker], undefined);
  delete globalRecord[marker];
});
