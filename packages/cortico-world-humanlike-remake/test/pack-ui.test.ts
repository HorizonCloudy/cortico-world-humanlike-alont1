/**
 * 包 UI 服务端：文件正文只经 invoke 回传；停用、旧包、旧模块 id 与授权类动作
 * 一律在分派处拒绝。不启动世界进程，也不执行包内任何代码。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ModuleManifest, Playbook, UiView } from 'humanlike-playbook-schema';
import { readStateDeclaration, readUiView } from 'humanlike-playbook-schema';
import {
  SANDBOX_FORBIDDEN_ACTIONS,
  sandboxBridgeScript,
} from '../../humanlike-playbook-schema/src/sandbox.ts';
import type { LoadedPack } from '../src/loader.ts';
import {
  PACK_UI_ACTIONS,
  PACK_UI_FORBIDDEN_ACTIONS,
  PACK_UI_PANEL,
  invokePackUi,
  packUiActionProblem,
  packUiActionsOf,
  packUiRulePlan,
  type PackUiEnvironment,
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

function fakeEnv(options: { pack?: LoadedPack | undefined; blocked?: string | undefined } = {}): PackUiEnvironment {
  const pack = 'pack' in options ? options.pack : fakePack();
  return {
    pack: () => pack,
    approvedPackHash: 'verified',
    moduleBlocked: () => options.blocked,
    panelValue: (_module: ModuleManifest, key: string) =>
      key === 'card.scene' ? 'daily' : undefined,
    stateValue: (_module: ModuleManifest, declaration: { default: unknown }) => ({
      value: declaration.default,
      usedDefault: true,
      visible: true,
    }),
    runRuleAction: (_module: ModuleManifest, ruleId: string) => ({
      status: 'executed' as const,
      level: 'B',
      text: `已执行 ${ruleId}`,
    }),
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

test('旧脚本同名同版本也不能读新内容，移除 uiScript 后不给动作', () => {
  const action = { ...identity, action: 'module.info', packContentHash: 'verified' };
  assert.throws(() => call(fakeEnv(), 'action', [{ ...action, packContentHash: 'old' }]), /内容已变化/);
  assert.throws(() => call(fakeEnv(), 'action', [{ ...identity, action: 'module.info' }]), /内容已变化/);
  const { uiScript: _removed, ...staticCard } = cardModule;
  const env = fakeEnv({ pack: fakePack({ modules: [staticCard] }) });
  assert.throws(() => call(env, 'action', [action]), /界面脚本/);
  assert.deepEqual((call(env, 'load', [identity]) as Record<string, unknown>)['actions'], []);
  const list = call(env, 'list') as { entries: Array<Record<string, unknown>> };
  assert.deepEqual(list.entries[0]?.['actions'], []);
});

test('action：身份、停用、白名单逐项复核；旧帧请求不会执行', () => {
  const env = fakeEnv();
  const frame = { ...identity, packContentHash: 'verified' };
  assert.deepEqual(call(env, 'action', [{ ...frame, action: 'panel.read', args: ['card.scene'] }]), {
    key: 'card.scene',
    value: 'daily',
  });
  const info = call(env, 'action', [{ ...frame, action: 'module.info' }]) as Record<string, unknown>;
  assert.equal(info['moduleId'], 'card');
  assert.equal(info['enabledBy'], 'card.enabled');
  assert.deepEqual(info['reads'], ['card.scene']);

  // 旧包版本 / 旧模块 id / 停用模块：服务端拒绝。
  assert.throws(() => call(env, 'action', [{ ...identity, version: '0.0.1', action: 'module.info' }]), /包已切换或升级/);
  assert.throws(() => call(env, 'action', [{ ...identity, moduleId: 'ghost', action: 'module.info' }]), /不在当前包/);
  assert.throws(
    () => call(fakeEnv({ blocked: '模块 card 已停用' }), 'action', [{ ...frame, action: 'module.info' }]),
    /模块动作被拒绝/,
  );

  // 未声明的面板键、未知动作、多余字段都拒绝。
  assert.throws(() => call(env, 'action', [{ ...frame, action: 'panel.read', args: ['card.other'] }]), /reads 声明/);
  assert.throws(() => call(env, 'action', [{ ...frame, action: 'panel.write' }]), /不在模块 card 的白名单/);
  assert.throws(
    () => call(env, 'action', [{ ...frame, action: 'module.info', extra: 1 }]),
    /不接受字段/,
  );
  assert.throws(() => call(env, 'action', [{ ...frame, action: 'module.info', args: 'x' }]), /args 必须是数组/);
});

test('授权类动作经桥发来也不转发：confirm/deny/grant 等硬拒', () => {
  const env = fakeEnv();
  const frame = { ...identity, packContentHash: 'verified' };
  for (const action of PACK_UI_FORBIDDEN_ACTIONS) {
    const problem = packUiActionProblem(action);
    assert.ok(problem?.includes('授权入口'), action);
    assert.throws(
      () => call(env, 'action', [{ ...frame, action }]),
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

/* ── 声明式界面（#55） ───────────────────────────────────────── */

const energyDeclaration = (() => {
  const result = readStateDeclaration(
    { name: 'energy', type: 'number', default: 50, min: 0, max: 100 },
    new Set(),
    'state[0]',
  );
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems));
  return result.declaration!;
})();

/** 用共享校验器归一化一份视图：测试夹具与真实包走同一条路。 */
function viewOf(raw: Record<string, unknown>): UiView {
  const result = readUiView(raw, {
    panelKeys: new Set(['card.scene']),
    reads: ['card.scene'],
    declarations: new Map([['energy', energyDeclaration]]),
    ruleIds: new Set(['boost']),
    otherModules: [],
  });
  assert.deepEqual(result.problems, [], JSON.stringify(result.problems));
  assert.ok(result.view);
  return result.view;
}

const viewModule: ModuleManifest = {
  ...cardModule,
  state: [energyDeclaration],
  rules: [{ id: 'boost', unless: [], actions: [{ type: 'expression', text: '加油' }] }],
  uiView: viewOf({
    title: '卡片',
    root: {
      type: 'page',
      children: [
        { type: 'text', binding: { source: 'panel', name: 'card.scene' } },
        { type: 'progress', binding: { source: 'state', name: 'energy' } },
        { type: 'button', label: '加油', action: 'boost' },
        { type: 'confirmDialog', title: '确认', text: '包内容', action: 'boost' },
      ],
    },
  }),
};

const viewPack = (): LoadedPack => fakePack({ modules: [viewModule] });

test('view：按当前包身份回传渲染模型；只带绑定过的值', () => {
  const loaded = call(fakeEnv({ pack: viewPack() }), 'view', [identity]) as Record<string, unknown>;
  assert.equal(loaded['packId'], 'demo-pack');
  assert.equal(loaded['version'], '1.2.3');
  assert.equal(loaded['moduleId'], 'card');
  assert.deepEqual(loaded['actions'], ['boost']);
  const model = loaded['model'] as {
    title?: string;
    root: { children?: Array<Record<string, unknown>> };
  };
  assert.equal(model.title, '卡片');
  const [text, progress, button, dialog] = model.root.children ?? [];
  assert.equal(text?.['valueText'], 'daily');
  assert.equal(progress?.['valueText'], '50/100');
  assert.equal(button?.['action'], 'boost');
  assert.equal(dialog?.['type'], 'confirmDialog');
});

test('view：旧包、旧模块、停用模块与没有声明式界面都拒绝', () => {
  const env = fakeEnv({ pack: viewPack() });
  assert.throws(() => call(env, 'view', [{ ...identity, version: '9.9.9' }]), /包已切换或升级/);
  assert.throws(() => call(env, 'view', [{ ...identity, packId: 'other' }]), /包已切换或升级/);
  assert.throws(() => call(env, 'view', [{ ...identity, moduleId: 'ghost' }]), /不在当前包/);
  assert.throws(
    () => call(fakeEnv({ pack: viewPack(), blocked: '模块 card 已停用' }), 'view', [identity]),
    /模块动作被拒绝/,
  );
  assert.throws(() => call(fakeEnv(), 'view', [identity]), /没有声明声明式 UI/);
});

test('list：声明式界面的模块也在列表里，并标出 hasView', () => {
  const state = call(fakeEnv({ pack: viewPack() }), 'list') as {
    entries: Array<Record<string, unknown>>;
  };
  assert.equal(state.entries[0]?.['hasView'], true);
  const sandboxOnly = call(fakeEnv(), 'list') as { entries: Array<Record<string, unknown>> };
  assert.equal(sandboxOnly.entries[0]?.['hasView'], false);
});

test('uiAction：只执行视图里声明的动作；身份与停用逐项复核', () => {
  const env = fakeEnv({ pack: viewPack() });
  const result = call(env, 'uiAction', [{ ...identity, ruleId: 'boost' }]) as Record<string, unknown>;
  assert.equal(result['status'], 'executed');
  assert.equal(result['text'], '已执行 boost');

  assert.throws(() => call(env, 'uiAction', [{ ...identity, ruleId: 'ghost' }]), /不在模块 card 的界面声明/);
  assert.throws(
    () => call(env, 'uiAction', [{ ...identity, version: '0.0.1', ruleId: 'boost' }]),
    /包已切换或升级/,
  );
  assert.throws(
    () =>
      call(fakeEnv({ pack: viewPack(), blocked: '模块 card 已停用' }), 'uiAction', [
        { ...identity, ruleId: 'boost' },
      ]),
    /模块动作被拒绝/,
  );
});

test('uiAction：需要授权时原样回结论，不伪造确认结果', () => {
  const env = {
    ...fakeEnv({ pack: viewPack() }),
    runRuleAction: () => ({
      status: 'needs-authorization' as const,
      level: 'B',
      permissions: ['prompt.inject.card'],
      reason: '请在授权面板确认',
    }),
  };
  const result = call(env, 'uiAction', [{ ...identity, ruleId: 'boost' }]) as Record<string, unknown>;
  assert.equal(result['status'], 'needs-authorization');
  assert.equal(result['level'], 'B');
  assert.equal('text' in result, false);
});

const formModule: ModuleManifest = {
  ...viewModule,
  uiView: viewOf({
    root: {
      type: 'page',
      children: [
        {
          type: 'form',
          title: '设置',
          submit: 'boost',
          fields: [
            { name: 'mood', label: '心情', type: 'enum', options: ['happy', 'sad'], required: true },
            { name: 'count', label: '次数', type: 'number' },
          ],
        },
      ],
    },
  }),
};

test('uiAction：表单值按字段声明核对（必填、类型、enum、未知字段）', () => {
  const env = fakeEnv({ pack: fakePack({ modules: [formModule] }) });
  const ok = call(env, 'uiAction', [
    { ...identity, ruleId: 'boost', values: { mood: 'happy', count: 3 } },
  ]) as Record<string, unknown>;
  assert.deepEqual(ok['values'], { mood: 'happy', count: 3 });

  for (const [values, reason] of [
    [{ count: 1 }, /缺少必填字段：mood/],
    [{ mood: 'angry' }, /mood 必须是 happy、sad 之一/],
    [{ mood: 'happy', count: 'x' }, /count 必须是有限数字/],
    [{ mood: 'happy', extra: true }, /未声明的表单字段：extra/],
  ] as const) {
    assert.throws(
      () => call(env, 'uiAction', [{ ...identity, ruleId: 'boost', values }]),
      reason,
      JSON.stringify(values),
    );
  }
  assert.throws(
    () => call(env, 'uiAction', [{ ...identity, ruleId: 'boost', values: 'x' }]),
    /values 必须是对象/,
  );
});

test('uiAction：动作没有表单时不接受 values', () => {
  const env = fakeEnv({ pack: viewPack() });
  assert.throws(
    () => call(env, 'uiAction', [{ ...identity, ruleId: 'boost', values: { x: 1 } }]),
    /没有表单字段/,
  );
});

test('packUiRulePlan：所需权限、级别与授权载体', () => {
  const module: ModuleManifest = {
    ...viewModule,
    tools: [
      { id: 'pet', implementation: 'builtin.pet', permissions: ['prompt.inject.card'], callers: ['model'] },
    ],
  };
  const plan = packUiRulePlan(module, 'boost');
  assert.equal(plan.ok, true);
  if (plan.ok) {
    assert.equal(plan.level, 'B');
    assert.deepEqual(plan.permissions, ['prompt.inject.card']);
    assert.equal(plan.carrier.id, 'pet');
  }

  const noCarrier = packUiRulePlan({ ...module, tools: [] }, 'boost');
  assert.equal(noCarrier.ok, false);
  if (!noCarrier.ok) assert.match(noCarrier.reason, /没有授权载体/);

  const unknown = packUiRulePlan(module, 'ghost');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.reason, /规则未声明/);
});

test('声明式界面的方法不暴露给沙箱桥：白名单仍是两个只读动作', () => {
  assert.deepEqual([...PACK_UI_ACTIONS], ['module.info', 'panel.read']);
});
