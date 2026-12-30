/**
 * #118 壳内启停与依赖：开关意愿纯函数接入 factsFor / moduleDisabledReason / 面板 RPC，
 * 与 humanlike_list / humanlike_exec 同口径；预览不写盘、确认重算一次写入、必启链阻止单关。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import client from '../webui/client.js';
import { moduleSwitchKey } from '../src/index.ts';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { HumanlikeRemakeWorld } from '../src/world.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import type { FakeHost } from './helpers/fake-host.ts';
import { writeSettings } from './helpers/grants.ts';
import { tempDir } from './helpers/pack.ts';
import { PACKAGE_DIR, callExec, callList, isFailed, textOf } from './helpers/world.ts';

const PACK_ID = 'startup-pack';
const PACK_VERSION = '0.1.0';
const SESSION = 'sess-1';

interface ModuleSpec {
  readonly id: string;
  readonly extra: string;
  readonly tool?: string;
}

function moduleYaml(spec: ModuleSpec): string {
  const tools =
    spec.tool === undefined
      ? 'tools: []'
      : [
          'tools:',
          `  - id: ${spec.tool}`,
          '    implementation: builtin.local_dictionary',
          '    permissions: [dictionary.read_current_session]',
          '    input: {term: string}',
          "    output: {found: boolean, meaning: 'string|null'}",
        ].join('\n');
  return [
    `id: ${spec.id}`,
    'when: [always]',
    'unless: []',
    'inject: [turn_event]',
    `prompt: modules/${spec.id}/prompt.md`,
    spec.extra,
    tools,
    '',
  ].join('\n');
}

function panelField(key: string, def: boolean | string): string {
  const type = typeof def === 'boolean' ? 'boolean' : 'string';
  return [
    `${key}:`,
    `  type: ${type}`,
    `  default: ${def}`,
    `  label: ${key}`,
    '  description: 测试字段',
    '  storage: 壳的设置命名空间',
    '  privacy: 不读取聊天以外的数据',
    '  recover: 在面板里重新打开即可',
  ].join('\n');
}

function packFilesFor(variant: 't05' | 'h04') {
  const specs: ModuleSpec[] =
    variant === 't05'
      ? [
          { id: 'a', extra: 'startup: { mode: optional, defaultEnabled: true }\nrequires: [d]\nenabledBy: a.enabled', tool: 'a_tool' },
          { id: 'b', extra: 'startup: { mode: optional, defaultEnabled: true }\nrequires: [d]\nenabledBy: b.enabled', tool: 'b_tool' },
          { id: 'c', extra: 'startup: { mode: optional, defaultEnabled: true }\nusesIfActive: [d]\nenabledBy: c.enabled', tool: 'c_tool' },
          { id: 'd', extra: 'startup: { mode: optional, defaultEnabled: false }\nenabledBy: d.enabled', tool: 'd_tool' },
          { id: 'g1', extra: 'group: duo\nstartup: { mode: optional, defaultEnabled: true }\nenabledBy: g1.enabled' },
          { id: 'g2', extra: 'group: duo\nstartup: { mode: optional, defaultEnabled: true }\nenabledBy: g2.enabled' },
        ]
      : [
          { id: 'r', extra: 'startup: { mode: required }\nrequires: [a]' },
          { id: 'a', extra: 'startup: { mode: optional, defaultEnabled: true }\nrequires: [d]\nenabledBy: a.enabled' },
          { id: 'd', extra: 'startup: { mode: optional, defaultEnabled: true }\nenabledBy: d.enabled', tool: 'd_tool' },
        ];
  const panelKeys = variant === 't05' ? ['a', 'b', 'c', 'd', 'g1', 'g2'] : ['a', 'd'];
  const defaults: Record<string, boolean> = variant === 't05'
    ? { a: true, b: true, c: true, d: false, g1: true, g2: true }
    : { a: true, d: true };
  return {
    specs,
    files: [
      {
        path: 'playbook.yaml',
        text: [
          `id: ${PACK_ID}`,
          `version: '${PACK_VERSION}'`,
          'schemaVersion: 2',
          'hostApi: 6',
          `modules: [${specs.map((s) => `modules/${s.id}/module.yaml`).join(', ')}]`,
          'panel: panel/fields.yaml',
          '',
        ].join('\n'),
      },
      ...specs.flatMap((s) => [
        { path: `modules/${s.id}/module.yaml`, text: moduleYaml(s) },
        { path: `modules/${s.id}/prompt.md`, text: `${s.id} 提示词正文\n` },
      ]),
      {
        path: 'panel/fields.yaml',
        text: `${panelKeys.map((k) => panelField(`${k}.enabled`, defaults[k] as boolean)).concat(panelField('scene', 'day')).join('\n')}\n`,
      },
    ],
  };
}

interface Harness {
  readonly world: HumanlikeRemakeWorld;
  readonly host: FakeHost;
  readonly dataDir: string;
  readonly botDir: string;
  readonly settingsPath: string;
  invoke(method: string, args?: unknown[]): Promise<unknown>;
  settings(): { modules?: Record<string, boolean>; panel?: Record<string, Record<string, unknown>> };
}

async function harness(t: TestContext, variant: 't05' | 'h04', seedPanel = false): Promise<Harness> {
  const dataDir = tempDir('humanlike-startup-');
  const botDir = tempDir('humanlike-startup-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });

  const { specs, files } = packFilesFor(variant);
  for (const file of files) {
    const target = join(dataDir, 'humanlike-remake', 'packs', PACK_ID, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.text, 'utf8');
  }

  const cfg: HumanlikeRemakeSection = { enabled: true, activePack: PACK_ID, packsRoot: '' };
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: false }, 'humanlike-remake': cfg } }),
    'utf8',
  );

  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  const toolIds = specs.flatMap((s) => (s.tool === undefined ? [] : [s.tool]));
  writeSettings(settingsPath, {
    grants: toolIds.map((toolId) => ({
      packId: PACK_ID,
      packVersion: PACK_VERSION,
      toolId,
      scope: { kind: 'session', sessionId: SESSION } as const,
      level: 'A' as const,
    })),
    ...(seedPanel ? { panel: { [PACK_ID]: { scene: 'night' } } } : {}),
  });

  const world = new HumanlikeRemakeWorld({ cfg, botDir, dataDir, packageDir: PACKAGE_DIR, timezone: 'UTC' });
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost([]);
  await world.start(host);

  const invokeRaw = world.webUi().invoke;
  assert.ok(invokeRaw, 'webUi 必须声明 invoke');

  return {
    world,
    host,
    dataDir,
    botDir,
    settingsPath,
    invoke: (method, args = []) => invokeRaw.call(world.webUi(), 'authorization', method, args),
    settings: () => JSON.parse(readFileSync(settingsPath, 'utf8')) as { modules?: Record<string, boolean> },
  };
}

interface ModuleViewRow {
  readonly moduleId: string;
  readonly requested: string;
  readonly effective: boolean;
  readonly reasons: readonly string[];
  readonly dependents: readonly string[];
}

async function moduleViews(h: Harness): Promise<ModuleViewRow[]> {
  const rows = (await h.invoke('moduleViews')) as ModuleViewRow[];
  assert.ok(Array.isArray(rows));
  return rows;
}

async function viewOf(h: Harness, id: string): Promise<ModuleViewRow> {
  const row = (await moduleViews(h)).find((r) => r.moduleId === id);
  assert.ok(row, `缺 moduleView ${id}`);
  return row;
}

const execTool = (h: Harness, moduleId: string, toolId: string, op: string) =>
  callExec(h.world, {
    operationId: op,
    packVersion: PACK_VERSION,
    moduleId,
    toolId,
    args: { term: '蓝灯' },
  });

test('T05 壳内闭环：关 A 留 D（注明 B 仍在用），再关 B 需确认连带停用；确认后 D 停、C 仍挂载可用', async (t) => {
  const h = await harness(t, 't05');
  const sk = (key: string) => moduleSwitchKey(PACK_ID, key);

  // 初始：d 被 a、b 自动拉起，effective=true 但 requested='default'。
  const d0 = await viewOf(h, 'd');
  assert.equal(d0.effective, true);
  assert.equal(d0.requested, 'default');
  assert.equal(isFailed(await callList(h.world, SESSION)), false);

  // 关 A：D 留下并注明 B 仍在用；自动拉起不写入显式设置键。
  const closeA = (await h.invoke('setModule', [{ key: 'a.enabled', enabled: false }])) as {
    saved: boolean;
    enabled: boolean;
  };
  assert.equal(closeA.saved, true);
  assert.equal(closeA.enabled, false);
  let settings = h.settings();
  assert.equal(settings.modules?.[sk('a.enabled')], false);
  assert.equal(settings.modules?.[sk('d.enabled')], undefined, '自动拉起不写入 d.enabled 显式设置');

  const d1 = await viewOf(h, 'd');
  assert.equal(d1.effective, true);
  assert.ok(d1.reasons.join(' ').includes('b'), 'D 的原因里注明 B 仍在用');

  // D 被拉起时 list 与 exec 都可用。
  const list1 = textOf(await callList(h.world, SESSION));
  assert.ok(list1.includes('d_tool'), 'D 拉起后 d_tool 在 list 中可见');
  assert.equal(isFailed(await execTool(h, 'd', 'd_tool', 'op-d-1')), false, 'D 拉起后 d_tool 可执行');

  // 再关 B（未确认）：返回 needsConfirm，不写盘（取消无改动）。
  const beforeCloseB = readFileSync(h.settingsPath, 'utf8');
  const unconfirmed = (await h.invoke('setModule', [{ key: 'b.enabled', enabled: false }])) as {
    ok: boolean;
    needsConfirm: boolean;
    saved: boolean;
    preview: { cascadeDisabled: string[] };
  };
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.needsConfirm, true);
  assert.equal(unconfirmed.saved, false);
  assert.ok(unconfirmed.preview.cascadeDisabled.includes('d'));
  assert.equal(readFileSync(h.settingsPath, 'utf8'), beforeCloseB, '未确认时 settings.json 一字节都不变');
  assert.equal((await viewOf(h, 'b')).effective, true, '取消后 B 仍启用');

  // 确认关闭 B：一次写入后 D 随之停用，C 用 usesIfActive 仍启用且仍挂载可用。
  const confirmed = (await h.invoke('setModule', [{ key: 'b.enabled', enabled: false, confirm: true }])) as {
    saved: boolean;
  };
  assert.equal(confirmed.saved, true);
  settings = h.settings();
  assert.equal(settings.modules?.[sk('b.enabled')], false);

  assert.equal((await viewOf(h, 'b')).effective, false);
  assert.equal((await viewOf(h, 'd')).effective, false, 'D 无人需要后随之关闭');
  assert.equal((await viewOf(h, 'c')).effective, true, 'C 弱关联 D，不随 D 关闭');

  const list2 = textOf(await callList(h.world, SESSION));
  assert.ok(list2.includes('c_tool'), 'C 仍挂载、工具仍在 list');
  assert.ok(!list2.includes('d_tool'), 'D 停用后 d_tool 不在 list');
  const execB = await execTool(h, 'b', 'b_tool', 'op-b-closed');
  assert.equal(isFailed(execB), true, '停用的 B 工具 exec 被拒');
  assert.ok(textOf(execB).includes('停用'), textOf(execB));
  const execD = await execTool(h, 'd', 'd_tool', 'op-d-closed');
  assert.equal(isFailed(execD), true, '停用的 D 工具 exec 被拒');
  assert.ok(textOf(execD).includes('停用'), textOf(execD));

  // list 对 requires_unmet 的提示与 exec 同口径：C 改成 requires 由外壳断言共享文案已在 plan 层覆盖。
});

test('H04 壳内必启链阻止单关：预览与 setModule 同口径展示 r → a → d，磁盘一项不变', async (t) => {
  const h = await harness(t, 'h04');

  const preview = (await h.invoke('previewModuleChange', [{ key: 'd.enabled', enabled: false }])) as {
    blocked: boolean;
    blockedPath: string[];
    text: string;
  };
  assert.equal(preview.blocked, true);
  assert.deepEqual(preview.blockedPath, ['r', 'a', 'd']);
  assert.ok(preview.text.includes('r → a → d'), preview.text);

  const before = readFileSync(h.settingsPath, 'utf8');
  await assert.rejects(
    h.invoke('setModule', [{ key: 'd.enabled', enabled: false }]),
    /r → a → d/,
  );
  assert.equal(readFileSync(h.settingsPath, 'utf8'), before, '被拒后设置文件完全未变');
  assert.equal(isFailed(await execTool(h, 'd', 'd_tool', 'op-after-block')), false, 'd_tool 仍正常执行');

  // 必启模块本身也不能被关（r 无 enabledBy，用 moduleId 指定）。
  await assert.rejects(
    h.invoke('setModule', [{ moduleId: 'r', requested: 'off' }]),
    /必启/,
  );
});

test('W03 三态意愿落盘与 ModuleView / SettingsView 只读形状', async (t) => {
  const h = await harness(t, 't05', true);
  const sk = (key: string) => moduleSwitchKey(PACK_ID, key);

  // requested: 'on' → 写显式 true。
  await h.invoke('setModule', [{ key: 'd.enabled', requested: 'on' }]);
  assert.equal(h.settings().modules?.[sk('d.enabled')], true);
  assert.equal((await viewOf(h, 'd')).requested, 'on');

  // requested: 'default' → 删除显式键，回到跟随默认。
  await h.invoke('setModule', [{ key: 'd.enabled', requested: 'default' }]);
  assert.equal(h.settings().modules?.[sk('d.enabled')], undefined, '跟随默认不残留显式布尔值');
  assert.equal((await viewOf(h, 'd')).requested, 'default');

  // ModuleView 字段精确为 #78 契约五键。
  const views = await moduleViews(h);
  for (const row of views) {
    assert.deepEqual(Object.keys(row).sort(), ['dependents', 'effective', 'moduleId', 'reasons', 'requested'].sort());
  }

  // SettingsView 经 settingsViews RPC 与 panel 快照均可读，source 只有 user / default。
  const sviews = (await h.invoke('settingsViews')) as Array<Record<string, unknown>>;
  assert.ok(sviews.length >= 7);
  for (const row of sviews) {
    assert.deepEqual(
      Object.keys(row).sort(),
      ['defaultValue', 'editable', 'effectiveValue', 'fieldRef', 'fieldSchema', 'source'].sort(),
    );
    assert.ok(row['source'] === 'user' || row['source'] === 'default');
  }
  const scene = sviews.find((row) => row['fieldRef'] === `${PACK_ID}/scene`)!;
  assert.equal(scene['source'], 'user', '预置的面板值 scene=night 标为 user');
  assert.equal(scene['defaultValue'], 'day');
  assert.equal(scene['effectiveValue'], 'night');

  const panelSnap = (await h.invoke('panel')) as { moduleViews: unknown[]; settingsViews: unknown[] };
  assert.ok(Array.isArray(panelSnap.moduleViews) && panelSnap.moduleViews.length > 0);
  assert.ok(Array.isArray(panelSnap.settingsViews) && panelSnap.settingsViews.length >= 7);
});

test('#118 同启停组在壳面板同开同关、一次写入；与 conflictGroup 互斥分开', async (t) => {
  const h = await harness(t, 't05');
  const sk = (key: string) => moduleSwitchKey(PACK_ID, key);

  await h.invoke('setModule', [{ key: 'g1.enabled', enabled: false }]);
  assert.equal(h.settings().modules?.[sk('g1.enabled')], false);
  assert.equal(h.settings().modules?.[sk('g2.enabled')], false, '同组另一成员的开关意愿同步写一次');
  assert.equal((await viewOf(h, 'g1')).effective, false);
  assert.equal((await viewOf(h, 'g2')).effective, false);

  await h.invoke('setModule', [{ key: 'g1.enabled', requested: 'default' }]);
  assert.equal(h.settings().modules?.[sk('g1.enabled')], undefined);
  assert.equal(h.settings().modules?.[sk('g2.enabled')], undefined);
  assert.equal((await viewOf(h, 'g1')).effective, true, '跟随组默认 true 恢复开启');
  assert.equal((await viewOf(h, 'g2')).effective, true);
});

test('#118 旧模块开关调用形状保持兼容：modules 列表与 setModule 简单返回不变', async (t) => {
  const h = await harness(t, 't05');
  const states = (await h.invoke('modules')) as Array<{ key: string; enabled: boolean; moduleId: string | undefined }>;
  assert.ok(Array.isArray(states) && states.length > 0);
  for (const row of states) {
    assert.deepEqual(Object.keys(row).sort(), ['enabled', 'key', 'moduleId'].sort());
  }
});

/* ── 浏览器面板（webui/client.js）真实 RPC 联动 ───────────────── */

interface MountedUi {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly statusText: () => string;
  readonly flush: () => Promise<void>;
  readonly waitFor: (pred: () => boolean, label: string) => Promise<void>;
}

async function mountAuthUi(t: TestContext, h: Harness): Promise<MountedUi> {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;

  const el = (tag: string): HTMLElement => doc.createElement(tag);
  const ui = {
    h: (tag: string, cls?: string | null, text?: unknown) => {
      const node = el(tag);
      if (typeof cls === 'string' && cls !== '') node.className = cls;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    sheet: () => {
      const box = el('div');
      const body = el('div');
      box.append(body);
      return { el: box, body, note: el('div'), desc: null };
    },
    section: (title: string) => {
      const box = el('section');
      const head = el('h2');
      head.textContent = title;
      box.append(head);
      return box;
    },
    rowbar: () => el('div'),
    button: (label: string, opts: { onClick?: () => unknown } = {}) => {
      const b = el('button') as HTMLButtonElement;
      b.textContent = label;
      if (opts.onClick !== undefined) b.addEventListener('click', () => void opts.onClick!());
      return b;
    },
    msgline: () => el('div'),
    pill: (text: string) => {
      const s = el('span');
      s.textContent = text;
      return s;
    },
    placeholder: (text = '') => {
      const p = el('p');
      p.textContent = text;
      return p;
    },
    input: (opts: { value?: string; onInput?: (value: string) => void } = {}) => {
      const input = el('input') as HTMLInputElement;
      input.value = opts.value ?? '';
      if (opts.onInput !== undefined) {
        input.addEventListener('input', () => opts.onInput!(input.value));
      }
      return input;
    },
    select: (opts: { value?: string; options: Array<{ value: string; label?: string }>; onChange?: (value: string) => void }) => {
      const select = el('select') as HTMLSelectElement;
      for (const item of opts.options) {
        const option = el('option') as HTMLOptionElement;
        option.value = item.value;
        option.textContent = item.label ?? item.value;
        select.append(option);
      }
      select.value = opts.value ?? '';
      if (opts.onChange !== undefined) {
        select.addEventListener('change', () => opts.onChange!(select.value));
      }
      return select;
    },
    field: (_label: string, control: unknown) => control as HTMLElement,
    disable: (button: HTMLButtonElement) => {
      button.disabled = true;
      return { dispose: () => { button.disabled = false; } };
    },
  };

  const root = el('div');
  doc.body.append(root);
  const invoke = h.world.webUi().invoke!;
  const status = el('div');
  doc.body.append(status);

  const ctx = {
    ui,
    root,
    invoke: (method: string, args: unknown[] = []) => invoke('authorization', method, args),
  };
  const panel = client.panels['authorization'] as { mount(c: unknown): { dispose(): void } | void };
  const handle = panel.mount(ctx);
  t.after(() => handle?.dispose());

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const waitFor = async (pred: () => boolean, label: string): Promise<void> => {
    for (let i = 0; i < 100; i += 1) {
      if (pred()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const errs = Array.from(doc.querySelectorAll('.bad')).map((e) => e.textContent).join(' | ');
    throw new Error(`等待超时：${label}；错误行：${errs}；末尾：${doc.body.textContent?.slice(-300)}`);
  };

  await waitFor(() => findToggle(doc, 'b.enabled') !== undefined || doc.body.textContent?.includes('d.enabled'), '初始模块开关渲染');
  return {
    doc,
    root,
    statusText: () => doc.body.textContent ?? '',
    flush,
    waitFor,
  };
}

function findButton(doc: Document, label: string): HTMLButtonElement | undefined {
  return (Array.from(doc.querySelectorAll('button')) as HTMLButtonElement[]).find(
    (b) => b.textContent === label && !b.disabled,
  );
}

function findToggle(doc: Document, panelKey: string, label?: string): HTMLButtonElement | undefined {
  return (Array.from(doc.querySelectorAll('button')) as HTMLButtonElement[]).find(
    (b) =>
      (label === undefined || b.textContent === label) &&
      b.parentElement !== null &&
      (b.parentElement.textContent ?? '').includes(panelKey),
  );
}

test('UI 端到端：连带停用出确认/取消按钮，取消不写盘，确认后一次生效', async (t) => {
  const h = await harness(t, 't05');
  // 先关 A，使再关 B 时触发 D 的连带停用确认。
  await h.invoke('setModule', [{ key: 'a.enabled', enabled: false }]);
  const skB = moduleSwitchKey(PACK_ID, 'b.enabled');
  const ui = await mountAuthUi(t, h);

  let btn: HTMLButtonElement | undefined;
  await ui.waitFor(() => {
    btn = findToggle(ui.doc, 'b.enabled', '停用');
    return btn !== undefined;
  }, 'b.enabled 停用按钮出现');

  (btn as HTMLButtonElement).click();
  await ui.waitFor(() => findButton(ui.doc, '确认变更') !== undefined, '连带停用确认按钮出现');
  assert.equal(h.settings().modules?.[skB], undefined, '预览/待确认阶段未写盘');

  // 取消：不发写请求、不改设置。
  const beforeCancel = readFileSync(h.settingsPath, 'utf8');
  findButton(ui.doc, '取消')!.click();
  await ui.waitFor(() => findButton(ui.doc, '确认变更') === undefined, '取消后确认框消失');
  assert.equal(readFileSync(h.settingsPath, 'utf8'), beforeCancel, '取消后 settings.json 一字节不变');
  assert.equal((await viewOf(h, 'b')).effective, true);

  // 再开确认流程并确认。
  findToggle(ui.doc, 'b.enabled', '停用')!.click();
  await ui.waitFor(() => findButton(ui.doc, '确认变更') !== undefined, '再次弹出确认按钮');
  findButton(ui.doc, '确认变更')!.click();
  await ui.waitFor(() => h.settings().modules?.[skB] === false, '确认后 b.enabled 已落盘为 false');
  await ui.flush();
  assert.equal((await viewOf(h, 'd')).effective, false, '确认后连带 D 一并关闭');
});

test('UI 端到端（H04）：必启链单关 D 被拒，完整路径 r → a → d 上屏且设置不变', async (t) => {
  const h = await harness(t, 'h04');
  const ui = await mountAuthUi(t, h);
  const before = readFileSync(h.settingsPath, 'utf8');
  let btn: HTMLButtonElement | undefined;
  await ui.waitFor(() => {
    btn = findToggle(ui.doc, 'd.enabled', '停用');
    return btn !== undefined;
  }, 'd.enabled 停用按钮出现');
  (btn as HTMLButtonElement).click();
  await ui.waitFor(() => ui.statusText().includes('r → a → d'), '状态行显示必启链 r → a → d');
  assert.equal(readFileSync(h.settingsPath, 'utf8'), before, '必启链被拒后设置文件未变');
  assert.equal(findButton(ui.doc, '确认变更'), undefined, '被阻止时不给确认放行按钮');
});
