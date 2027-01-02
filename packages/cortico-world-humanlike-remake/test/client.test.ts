/**
 * 授权面板产物：客户端自包含、manifest 成对声明，且 mount 真的走面板 RPC。
 * 不启动浏览器：用一个最小的 ctx 桩验证调用面。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { FLOW_PACK_RUN_CONSENT_COPY, ISOLATION_OPTIONS, type IsolationLevel } from 'humanlike-playbook-schema';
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
import { AUTHORIZATION_PANEL, PACKS_PANEL } from '../src/index.ts';
import { PACK_UI_PANEL } from '../src/pack-ui.ts';
import client from '../webui/client.js';
import { PACKAGE_DIR } from './helpers/world.ts';

test('授权面板客户端与 manifest 成对：panels 声明、webUiClient 指向真实产物、files 带上它', () => {
  const panel = client.panels[AUTHORIZATION_PANEL];
  assert.ok(panel, '客户端必须提供授权面板');
  assert.equal(typeof panel.mount, 'function');

  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    cortico: { webUiClient?: string; webUiStyle?: string };
    files: string[];
  };
  assert.equal(manifest.cortico.webUiClient, 'webui/client.js');
  assert.equal(manifest.cortico.webUiStyle, 'webui/desk.css');
  assert.match(readFileSync(join(PACKAGE_DIR, manifest.cortico.webUiStyle), 'utf8'), /\.bd-desk\b/);
  assert.ok(manifest.files.includes('webui'), 'files 必须带上浏览器端产物');
  const source = readFileSync(join(PACKAGE_DIR, 'webui', 'client.js'), 'utf8');
  assert.ok(source.length > 0);
  assert.doesNotMatch(source, /^\s*import\s/m, '预构建产物必须自包含');
  // 面板 id 与壳的声明同源：两边各写一个字面量就会在这里对不上。
  assert.ok(client.panels[PACK_UI_PANEL], '包界面面板必须由浏览器端产物提供');
  // 帧是 opaque origin：父页不碰浏览器存储，也不自己发网络请求。
  assert.doesNotMatch(source, /localStorage|sessionStorage|document\.cookie/);
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/);
});

test('面板 mount 第一件事就是读面板状态：调用落在 authorization 的 RPC 面上', async () => {
  const node = (): Record<string, unknown> => ({
    children: [] as unknown[],
    textContent: '',
    classList: { add: () => {}, remove: () => {} },
    append(this: { children: unknown[] }, ...items: unknown[]) {
      this.children.push(...items);
    },
    replaceChildren(this: { children: unknown[] }, ...items: unknown[]) {
      this.children = items;
    },
  });
  const ui = {
    h: () => node(),
    sheet: () => ({ el: node(), body: node(), note: node(), desc: null }),
    section: () => node(),
    rowbar: () => node(),
    button: () => node(),
    msgline: () => node(),
    pill: () => node(),
    placeholder: () => node(),
    input: () => node(),
    select: () => node(),
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const calls: string[] = [];
  const ctx = {
    ui,
    root: node(),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'state') {
        return { pack: null, enablement: null, clock: 'now', ledgerError: null, pendingError: null };
      }
      return [];
    },
  };

  await client.panels[AUTHORIZATION_PANEL]?.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  // panel 已带模块开关，客户端不再单独请求 modules。
  assert.deepEqual(calls.sort(), ['grants', 'panel', 'pending', 'state', 'tools']);
});

interface StubNode {
  children: unknown[];
  textContent: string;
  classList: { add(): void; remove(): void };
  append(...items: unknown[]): void;
  replaceChildren(...items: unknown[]): void;
}

const stubNode = (): StubNode => ({
  children: [],
  textContent: '',
  classList: { add: () => {}, remove: () => {} },
  append(this: StubNode, ...items: unknown[]) {
    this.children.push(...items);
  },
  replaceChildren(this: StubNode, ...items: unknown[]) {
    this.children = items;
  },
});

test('回执面板：挂载列出最近回执；get 的结果正文与错误可展开', async () => {
  const details: StubNode[] = [];
  let queryButton: { onClick?: () => Promise<void> } | undefined;
  let setInput: ((value: string) => void) | undefined;
  const ui = {
    h: (tag: string) => {
      const item = stubNode();
      if (tag === 'details') details.push(item);
      return item;
    },
    sheet: () => ({ el: stubNode(), body: stubNode(), note: stubNode(), desc: null }),
    msgline: () => stubNode(),
    rowbar: () => stubNode(),
    pill: () => stubNode(),
    placeholder: () => stubNode(),
    input: (options: { onInput?: (value: string) => void }) => {
      setInput = options.onInput;
      return stubNode();
    },
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      if (label === '查询') queryButton = options ?? {};
      return stubNode();
    },
    disable: () => ({ dispose: () => {} }),
  };
  const calls: string[] = [];
  const ctx = {
    ui,
    root: stubNode(),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'get') {
        return [
          {
            operationId: 'op-1',
            sessionId: 's1',
            status: 'unknown',
            summary: '超时',
            createdAt: 't0',
            updatedAt: 't1',
            tool: { pack: { id: 'p', version: '0.1.0' }, toolId: 't' },
            text: '部分结果',
            error: '超时',
          },
        ];
      }
      return [];
    },
  };

  const panel = client.panels['receipts'];
  assert.ok(panel, '客户端必须提供回执面板');
  await panel.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.includes('recent'), '挂载先列最近回执');

  setInput?.('op-1');
  await queryButton?.onClick?.();
  assert.ok(calls.includes('get'), '查询按 operationId 调 get');
  assert.equal(details.length, 3, '摘要、结果正文与错误各一个可展开块：行上只留时间、做了什么、成没成');
});

test('回执面板：受审代码审计按钮调 packAudit，展示结果码、耗时与回执引用', async () => {
  interface CapturedNode {
    children: CapturedNode[];
    textContent: string;
    classList: { add(): void; remove(): void };
    append(...items: unknown[]): void;
    replaceChildren(...items: unknown[]): void;
  }
  const asNode = (value: unknown): CapturedNode =>
    typeof value === 'string'
      ? { children: [], textContent: value, classList: { add: () => {}, remove: () => {} }, append: () => {}, replaceChildren: () => {} }
      : (value as CapturedNode);
  const flat = (value: unknown): string => {
    const node = asNode(value);
    return [node.textContent, ...node.children.map(flat)].filter((part) => part !== '').join(' ');
  };
  const make = (): CapturedNode => ({
    children: [],
    textContent: '',
    classList: { add: () => {}, remove: () => {} },
    append(this: CapturedNode, ...items: unknown[]) {
      this.children.push(...items.map(asNode));
    },
    replaceChildren(this: CapturedNode, ...items: unknown[]) {
      this.children = items.map(asNode);
    },
  });
  const handlers = new Map<string, () => Promise<void>>();
  const ui = {
    // 与宿主 ui.h(tag, cls, text) 同契约：第三个参数是文本，多余参数被忽略。
    // 故意不把节点对象当子节点收集——传错会渲染成 [object Object]，让断言变红。
    h: (_tag: string, _cls?: string | null, text?: unknown) => {
      const node = make();
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    sheet: () => {
      const el = make();
      const body = make();
      el.children.push(body);
      return { el, body, note: make(), desc: null };
    },
    msgline: () => make(),
    rowbar: () => make(),
    pill: () => make(),
    placeholder: () => make(),
    input: () => make(),
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      if (options?.onClick !== undefined) handlers.set(label, options.onClick);
      return make();
    },
    disable: () => ({ dispose: () => {} }),
  };
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const ctx = {
    ui,
    root: make(),
    invoke: async (method: string, args: unknown[] = []) => {
      calls.push({ method, args });
      if (method === 'state') return { error: null, capacity: null };
      if (method === 'packAudit') {
        return [
          {
            at: '2027-01-01T08:00:00.000Z', packId: 'p', packVersion: '0.1.0', moduleId: 'calc',
            toolId: 'ok', outcome: 'succeeded', durationMs: 12, sessionId: 's1', operationId: 'op-9',
          },
        ];
      }
      return [];
    },
  };
  const panel = client.panels['receipts'];
  assert.ok(panel, '客户端必须提供回执面板');
  await panel.mount(ctx);
  await flush();
  const onClick = handlers.get('受审代码审计');
  assert.ok(onClick, '回执面板必须有「受审代码审计」按钮');
  await onClick();
  await flush();
  const auditCall = calls.find((item) => item.method === 'packAudit');
  assert.ok(auditCall, '按钮应调用 packAudit');
  assert.deepEqual(auditCall.args, [50]);
  const text = flat(ctx.root);
  assert.match(text, /p@0\.1\.0 · calc\/ok/);
  assert.match(text, /成功/);
  assert.match(text, /12 ms/);
  assert.match(text, /op-9/);
  assert.match(text, /s1/);
});

test('回执面板：回执台账不可读时，受审代码审计照常显示（不丢结果、不显示容量）', async () => {
  interface CapturedNode {
    children: CapturedNode[];
    textContent: string;
    classList: { add(): void; remove(): void };
    append(...items: unknown[]): void;
    replaceChildren(...items: unknown[]): void;
  }
  const asNode = (value: unknown): CapturedNode =>
    typeof value === 'string'
      ? { children: [], textContent: value, classList: { add: () => {}, remove: () => {} }, append: () => {}, replaceChildren: () => {} }
      : (value as CapturedNode);
  const flat = (value: unknown): string => {
    const node = asNode(value);
    return [node.textContent, ...node.children.map(flat)].filter((part) => part !== '').join(' ');
  };
  const make = (): CapturedNode => ({
    children: [],
    textContent: '',
    classList: { add: () => {}, remove: () => {} },
    append(this: CapturedNode, ...items: unknown[]) {
      this.children.push(...items.map(asNode));
    },
    replaceChildren(this: CapturedNode, ...items: unknown[]) {
      this.children = items.map(asNode);
    },
  });
  const handlers = new Map<string, () => Promise<void>>();
  const ui = {
    h: (_tag: string, _cls?: string | null, text?: unknown) => {
      const node = make();
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    sheet: () => {
      const el = make();
      const body = make();
      el.children.push(body);
      return { el, body, note: make(), desc: null };
    },
    msgline: () => make(),
    rowbar: () => make(),
    pill: () => make(),
    placeholder: () => make(),
    input: () => make(),
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      if (options?.onClick !== undefined) handlers.set(label, options.onClick);
      return make();
    },
    disable: () => ({ dispose: () => {} }),
  };
  const ctx = {
    ui,
    root: make(),
    invoke: async (method: string) => {
      if (method === 'state') {
        return { error: '回执台账损坏：签名不符', capacity: { full: 1, compact: 0, scale: 1, pending: { used: 0, limit: 256, remaining: 256 }, writes: { used: 0, limit: 10000, remaining: 10000 }, fullBytes: { used: 0, limit: 1, remaining: 1 }, compactBytes: { used: 0, limit: 1, remaining: 1 } } };
      }
      if (method === 'packAudit') {
        return [
          {
            at: '2027-01-01T08:00:00.000Z', packId: 'p', packVersion: '0.1.0', moduleId: 'calc',
            toolId: 'ok', outcome: 'refused', durationMs: 0, sessionId: 's1', operationId: 'op-1',
          },
        ];
      }
      return [];
    },
  };
  const panel = client.panels['receipts'];
  assert.ok(panel, '客户端必须提供回执面板');
  await panel.mount(ctx);
  await flush();
  const onClick = handlers.get('受审代码审计');
  assert.ok(onClick, '回执面板必须有「受审代码审计」按钮');
  await onClick();
  await flush();
  const text = flat(ctx.root);
  // 审计结果照常展示：条目、结果码与回执引用都在。
  assert.match(text, /p@0\.1\.0 · calc\/ok/, text);
  assert.match(text, /确定失败/, text);
  assert.match(text, /op-1/, text);
  // 回执台账错误单独提示，容量区不渲染。
  assert.match(text, /回执台账暂不可读/, text);
  assert.match(text, /回执台账损坏：签名不符/, text);
  assert.doesNotMatch(text, /完整终态|容量明细/, text);
});

interface TaggedNode {
  tag: string;
  children: TaggedNode[];
  textContent: string;
  classList: { add(): void; remove(): void };
  append(...items: TaggedNode[]): void;
  replaceChildren(...items: TaggedNode[]): void;
}

const taggedNode = (tag = 'div'): TaggedNode => ({
  tag,
  children: [],
  textContent: '',
  classList: { add: () => {}, remove: () => {} },
  append(this: TaggedNode, ...items: TaggedNode[]) {
    this.children.push(...items);
  },
  replaceChildren(this: TaggedNode, ...items: TaggedNode[]) {
    this.children = items;
  },
});

const containsTag = (node: TaggedNode, tag: string): boolean =>
  node.tag === tag || node.children.some((child) => containsTag(child, tag));

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('场景面板：未确认的预设选择不被刷新重置；选择变化让预览失效', async () => {
  const sections = new Map<string, TaggedNode>();
  const buttons = new Map<string, { onClick?: () => unknown }>();
  const selects: Array<{
    options: { value: string; options: Array<{ value: string }>; onChange?: (value: string) => void };
  }> = [];
  const ui = {
    h: (tag: string) => taggedNode(tag),
    sheet: () => ({ el: taggedNode(), body: taggedNode(), note: taggedNode(), desc: null }),
    section: (title: string) => {
      const node = taggedNode('section');
      sections.set(title, node);
      return node;
    },
    rowbar: () => taggedNode('row'),
    button: (label: string, options?: { onClick?: () => unknown }) => {
      buttons.set(label, options ?? {});
      return taggedNode('button');
    },
    msgline: () => taggedNode('status'),
    pill: () => taggedNode(),
    placeholder: () => taggedNode(),
    input: () => taggedNode(),
    select: (options: { value: string; options: Array<{ value: string }>; onChange?: (value: string) => void }) => {
      selects.push({ options });
      return taggedNode('select');
    },
    field: (_label: string, control: unknown) => control as TaggedNode,
    disable: () => ({ dispose: () => {} }),
  };
  const panelReply: Record<string, unknown> = {
    pack: { id: 'p', version: '1.0.0' },
    preset: 'custom',
    presets: [
      { name: 'custom', title: '自定义' },
      { name: 'daily', title: '日常陪伴' },
      { name: 'roleplay', title: '角色扮演' },
    ],
    presetEditable: true,
    matrix: null,
    settings: {
      preset: 'custom',
      rpBoost: 'use',
      customPrompt: '',
      migrateLegacyData: false,
      compactTools: true,
      costPreview: true,
    },
    rpBoostOptions: [{ value: 'use', label: '使用内置语感' }],
    resetKeys: ['rpBoost'],
    panelDefaults: { rpBoost: 'use' },
    rpBoostEffect: { mode: 'use', usesCustomPrompt: false, text: '只用内置语感。' },
    modules: [],
    effective: [],
    cost: null,
    undoAvailable: false,
  };
  let previewWait: Promise<void> | undefined;
  const ctx = {
    ui,
    root: taggedNode(),
    invoke: async (method: string) => {
      if (method === 'panel') return panelReply;
      if (method === 'applyPreset') {
        const error = new Error('Error: 模块开关改变，请重新预览');
        error.name = 'WebUiInvokeError';
        throw error;
      }
      if (method === 'state') {
        return { pack: { id: 'p', version: '1.0.0' }, enablement: 'e', clock: 'c', ledgerError: null, pendingError: null };
      }
      if (method === 'previewPreset') {
        await previewWait;
        return {
          from: 'custom',
          to: 'daily',
          enabled: [],
          disabled: [],
          toolsAdded: [],
          toolsRemoved: [],
          retention: [],
          network: [],
          background: [],
          preset: 'daily',
          token: 'tok',
          rpBoostEffect: { mode: 'use', usesCustomPrompt: false, text: '只用内置语感。' },
        };
      }
      return [];
    },
  };

  await client.panels['authorization']?.mount(ctx);
  await flush();

  const presetSelect = (): (typeof selects)[number] | undefined =>
    selects.filter((item) => item.options.options.some((option) => option.value === 'daily')).at(-1);

  // 用户选了 daily 但还没确认。
  presetSelect()?.options.onChange?.('daily');
  // 刷新拉到仍是 custom 的当前值：不能把未确认的选择重置掉。
  await buttons.get('刷新')?.onClick?.();
  await flush();
  assert.equal(presetSelect()?.options.value, 'daily', '未确认的选择保留');

  // 预览在选择变化时失效。
  await buttons.get('预览切换')?.onClick?.();
  await flush();
  const scenes = sections.get('场景与面板');
  assert.ok(scenes, '场景段已挂载');
  assert.ok(containsTag(scenes!, 'pre'), '预览行已渲染');
  presetSelect()?.options.onChange?.('roleplay');
  assert.ok(!containsTag(scenes!, 'pre'), '改变选择后旧预览不再显示');

  // 请求发出后切到另一个选项，再让旧请求返回。
  presetSelect()?.options.onChange?.('daily');
  let release!: () => void;
  previewWait = new Promise<void>((resolve) => { release = resolve; });
  const pending = buttons.get('预览切换')?.onClick?.();
  presetSelect()?.options.onChange?.('roleplay');
  release();
  await pending;
  assert.equal(presetSelect()?.options.value, 'roleplay');
  assert.ok(!containsTag(scenes!, 'pre'), '迟到的 daily 预览不能在 roleplay 下重新出现');

  presetSelect()?.options.onChange?.('daily');
  await buttons.get('预览切换')?.onClick?.();
  const statusText = (node: TaggedNode): string =>
    node.tag === 'status' ? node.textContent : node.children.map(statusText).join('');
  assert.match(statusText(scenes), /日常陪伴/);
  await buttons.get('取消')?.onClick?.();
  assert.doesNotMatch(statusText(scenes), /已生成/);
  await buttons.get('预览切换')?.onClick?.();
  await buttons.get('确认切换')?.onClick?.();
  assert.ok(!containsTag(scenes, 'pre'), '失败后不能继续点原来的一次性确认');
  assert.equal(statusText(scenes), '模块开关改变，请重新预览', '场景面板只显示原因与补救办法');
});

test('旧档导入控件：预览 → 带令牌导入 → 回滚，都调已有的 RPC', async () => {
  const sections = new Map<string, TaggedNode>();
  const buttons = new Map<string, { onClick?: () => unknown }>();
  const calls: Array<{ method: string; args: unknown }> = [];
  const ui = {
    h: (tag: string) => taggedNode(tag),
    sheet: () => ({ el: taggedNode(), body: taggedNode(), note: taggedNode(), desc: null }),
    section: (title: string) => {
      const node = taggedNode('section');
      sections.set(title, node);
      return node;
    },
    rowbar: () => taggedNode('row'),
    button: (label: string, options?: { onClick?: () => unknown }) => {
      buttons.set(label, options ?? {});
      return taggedNode('button');
    },
    msgline: () => taggedNode(),
    pill: () => taggedNode(),
    placeholder: () => taggedNode(),
    input: () => taggedNode(),
    select: () => taggedNode(),
    field: (_label: string, control: unknown) => control as TaggedNode,
    disable: () => ({ dispose: () => {} }),
  };
  const preview = {
    ok: true,
    summary: '将导入 1 项面板设置、0 个模块开关、1 个旧档文件。',
    token: 'tok-1',
    expiresAt: '2026-12-18T00:05:00.000Z',
    previousImport: undefined,
    configItems: [
      { key: 'worlds.humanlike.preset', value: 'daily', action: 'import', target: 'panel.preset', mapped: 'daily' },
    ],
    files: [{ name: 'affinity.json', origin: 'C:/old/humanlike', bytes: 2, sha256: 'x', summary: 'people 1 键' }],
    skippedFiles: [],
    overwrites: [],
    conflicts: [],
    notes: ['说明'],
    modules: {
      presetBefore: 'custom',
      presetAfter: 'custom',
      matrix: null,
      explicitBefore: {},
      explicit: {},
      effectiveBefore: {},
      effectiveAfter: { affinity: true },
    },
  };
  const ctx = {
    ui,
    root: taggedNode(),
    invoke: async (method: string, args: unknown) => {
      calls.push({ method, args });
      if (method === 'state') {
        return { pack: null, enablement: null, clock: 'now', ledgerError: null, pendingError: null };
      }
      if (method === 'panel') {
        return {
          pack: null,
          preset: 'custom',
          presets: [],
          rpBoostOptions: [],
          resetKeys: [],
          panelDefaults: {},
          modules: [],
          effective: [],
          cost: null,
          undoAvailable: false,
        };
      }
      if (method === 'previewLegacyImport') return preview;
      if (method === 'importLegacy') return { ok: true, text: '已导入。' };
      if (method === 'rollbackLegacy') return { ok: true, text: '已回滚。' };
      return [];
    },
  };

  await client.panels['authorization']?.mount(ctx);
  await flush();
  assert.ok(sections.has('旧档导入'), '授权面板里有旧档导入段');

  await buttons.get('预览旧档')?.onClick?.();
  await flush();
  assert.ok(calls.some((call) => call.method === 'previewLegacyImport'));
  assert.ok(buttons.has('确认导入'), '预览后出现确认导入');
  assert.ok(buttons.has('取消预览'));

  await buttons.get('确认导入')?.onClick?.();
  await flush();
  const imported = calls.find((call) => call.method === 'importLegacy');
  assert.deepEqual(imported?.args, ['tok-1'], '导入必须带预览令牌');

  await buttons.get('回滚上次导入')?.onClick?.();
  await flush();
  assert.ok(calls.some((call) => call.method === 'rollbackLegacy'));
});

test('记忆维护面板：挂载先读 status，再拉人物/关系/待审核', async () => {
  const calls: string[] = [];
  const ui = {
    h: (tag: string) => taggedNode(tag),
    sheet: () => ({ el: taggedNode(), body: taggedNode(), note: taggedNode(), desc: null }),
    section: () => taggedNode('section'),
    rowbar: () => taggedNode('row'),
    button: () => taggedNode('button'),
    msgline: () => taggedNode(),
    pill: () => taggedNode(),
    placeholder: () => taggedNode(),
    input: () => taggedNode(),
    select: () => taggedNode(),
    field: (_label: string, control: unknown) => control as TaggedNode,
    disable: () => ({ dispose: () => {} }),
  };
  const ctx = {
    ui,
    root: taggedNode(),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'status') {
        return {
          pack: { id: 'humanlike-default', version: '0.1.0', moduleId: 'memory', mounted: true },
          backend: { modelId: 'hash-v2-384', dim: 384, embedding: 'hash', network: false, model: false },
          counts: {
            records: 2,
            images: 1,
            tombstones: 0,
            people: 1,
            edges: 0,
            snapshots: 1,
            review: { pending: 1, approved: 0, rejected: 0 },
          },
          limits: { maxRecords: 20000, retentionDays: 180, halfLifeDays: 30 },
          weeks: ['2026-W51'],
          drift: [],
          derivedAt: 0,
          settings: { module: { enabled: true } },
        };
      }
      return [];
    },
  };

  await client.panels['memory']?.mount(ctx);
  await flush();
  assert.ok(calls.includes('status'), '挂载先读状态');
  assert.ok(calls.includes('people'));
  assert.ok(calls.includes('edges'));
  assert.ok(calls.includes('review'));
});

test('记忆面板：挂载读状态与三段列表，点「刷新」再次走 status', async () => {
  const buttons = new Map<string, { onClick?: () => Promise<void> }>();
  const node = (): StubNode => stubNode();
  const ui = {
    h: () => node(),
    sheet: () => ({ el: node(), body: node(), note: node(), desc: null }),
    section: () => node(),
    rowbar: () => node(),
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      buttons.set(label, options ?? {});
      return node();
    },
    msgline: () => node(),
    placeholder: () => node(),
    input: () => node(),
    select: () => node(),
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const calls: Array<[string, unknown[]]> = [];
  const status = {
    pack: null,
    backend: { modelId: 'hash-v2-384', dim: 384, embedding: 'hash', network: false, model: false },
    counts: {
      records: 0,
      images: 0,
      tombstones: 0,
      people: 0,
      edges: 0,
      snapshots: 0,
      review: { pending: 0, approved: 0, rejected: 0 },
    },
    limits: { maxRecords: 20_000, retentionDays: 180, halfLifeDays: 30 },
    weeks: [],
    drift: [],
    derivedAt: null,
    settings: {},
  };
  const ctx = {
    ui,
    root: node(),
    invoke: async (method: string, args: unknown[] = []) => {
      calls.push([method, args]);
      return method === 'status' ? status : [];
    },
  };
  await client.panels['memory']?.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map(([method]) => method).sort(), ['edges', 'people', 'review', 'status']);

  // 按钮真的落到 RPC：刷新再取一次 status。
  await buttons.get('刷新')!.onClick!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter(([method]) => method === 'status').length, 2);
});

test('情绪面板：挂载读 snapshot，设置保存走 setScene / setRetention / setBudget', async () => {
  const buttons = new Map<string, { onClick?: () => Promise<void> }>();
  const calls: Array<[string, unknown[]]> = [];
  const ui = {
    h: () => stubNode(),
    sheet: () => ({ el: stubNode(), body: stubNode(), note: stubNode(), desc: null }),
    section: () => stubNode(),
    rowbar: () => stubNode(),
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      buttons.set(label, options ?? {});
      return stubNode();
    },
    msgline: () => stubNode(),
    placeholder: () => stubNode(),
    input: () => stubNode(),
    select: () => stubNode(),
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const snapshot = {
    pack: null,
    scene: 'default',
    scenes: ['default', 'group', 'private', 'quiet'],
    retentionDays: 180,
    budgetChars: 320,
    facts: { llm: 'off', network: 'off' },
    counts: { people: 0, memories: 0, tombstones: 0, regulation: 0 },
    people: [],
    memories: [],
  };
  const ctx = {
    ui,
    root: stubNode(),
    invoke: async (method: string, args: unknown[] = []) => {
      calls.push([method, args]);
      if (method === 'snapshot') return snapshot;
      return { text: '已保存', scene: 'default', days: 180, chars: 320 };
    },
  };
  await client.panels['emotion']?.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.some(([method]) => method === 'snapshot'), '挂载先读 snapshot');

  await buttons.get('保存场景')!.onClick!();
  await buttons.get('保存保留期')!.onClick!();
  await buttons.get('保存预算')!.onClick!();
  await new Promise((resolve) => setImmediate(resolve));
  const methods = calls.map(([method]) => method);
  assert.ok(methods.includes('setScene'));
  assert.ok(methods.includes('setRetention'));
  assert.ok(methods.includes('setBudget'));
});

test('口风校准面板：挂载读 snapshot，五项设置、恢复默认与清理都落到 RPC', async () => {
  const buttons = new Map<string, { onClick?: () => Promise<void> }>();
  const calls: Array<[string, unknown[]]> = [];
  const ui = {
    h: () => stubNode(),
    sheet: () => ({ el: stubNode(), body: stubNode(), note: stubNode(), desc: null }),
    section: () => stubNode(),
    rowbar: () => stubNode(),
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      buttons.set(label, options ?? {});
      return stubNode();
    },
    msgline: () => stubNode(),
    placeholder: () => stubNode(),
    input: () => stubNode(),
    select: () => stubNode(),
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const snapshot = {
    pack: null,
    scene: 'default',
    scenes: ['default', 'group', 'private', 'quiet'],
    retentionDays: 180,
    minSamples: 2,
    maxTells: 3,
    promptBudget: 120,
    defaults: { scene: 'default', retentionDays: 180, minSamples: 2, maxTells: 3, promptBudget: 120 },
    facts: { llm: 'off', network: 'off' },
    stateFile: 'profile',
    profiles: [],
    expired: 0,
    unreadable: 0,
    cursor: 0,
  };
  const ctx = {
    ui,
    root: stubNode(),
    invoke: async (method: string, args: unknown[] = []) => {
      calls.push([method, args]);
      if (method === 'snapshot') return snapshot;
      return { text: '已保存', removed: 0 };
    },
  };
  await client.panels['humanizer']?.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.some(([method]) => method === 'snapshot'), '挂载先读 snapshot');

  for (const label of [
    '保存场景',
    '保存保留天数',
    '保存最少样本',
    '保存一行最多几条',
    '保存提示预算（字）',
    '恢复场景默认',
    '恢复保留天数',
    '清理超期档案',
  ]) {
    assert.ok(buttons.has(label), `缺少按钮：${label}`);
    await buttons.get(label)!.onClick!();
  }
  await new Promise((resolve) => setImmediate(resolve));
  const methods = calls.map(([method]) => method);
  for (const method of ['setScene', 'setRetention', 'setMinSamples', 'setMaxTells', 'setBudget', 'prune']) {
    assert.ok(methods.includes(method), `没有调用 ${method}`);
  }
});

test('UI 沙箱助手：iframe 只允许 allow-scripts，CSP 挡网络，消息校验不看 origin', () => {
  const sandbox = client.sandbox;
  assert.equal(sandbox.iframeSandbox, 'allow-scripts');
  for (const token of ['allow-same-origin', 'allow-top-navigation', 'allow-popups']) {
    assert.equal(sandbox.forbiddenTokens.includes(token), true, token);
    assert.equal(sandbox.iframeSandbox.includes(token), false, token);
  }
  const csp = sandbox.csp();
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /script-src 'none'/);
  assert.match(sandbox.csp('n1'), /script-src 'nonce-n1'/);

  const doc = sandbox.document({ html: '<p>hi</p>', script: 'parent.postMessage({}, "*")', nonce: 'n1' });
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<p>hi</p>'));
  assert.match(doc, /<script nonce="n1">/);

  const message = { type: 'humanlike-sandbox', id: 'req-1' };
  assert.equal(sandbox.isMessage(message), true);
  assert.equal(sandbox.isMessage({ ...message, extra: 1 }), false);
  assert.equal(sandbox.acceptMessage(message, { sourceMatches: true, expectedId: 'req-1' }).ok, true);
  assert.equal(sandbox.acceptMessage(message, { sourceMatches: false }).ok, false);
  assert.equal(sandbox.acceptMessage(message, { sourceMatches: true, expectedId: 'req-2' }).ok, false);
});

test('UI 沙箱与共享 sandbox.ts 逐项一致（防两份实现漂移）', () => {
  const sandbox = client.sandbox;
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

test('授权面板：迁移报告逐行原样渲染壳下发的文案，不在浏览器端重拼条数', async () => {
  const placeholders: string[] = [];
  const ui = {
    h: (tag: string) => taggedNode(tag),
    sheet: () => ({ el: taggedNode(), body: taggedNode(), note: taggedNode(), desc: null }),
    section: () => taggedNode('section'),
    rowbar: () => taggedNode('row'),
    button: () => taggedNode('button'),
    msgline: () => taggedNode(),
    pill: () => taggedNode(),
    placeholder: (text?: string) => {
      placeholders.push(text ?? '');
      return taggedNode();
    },
    input: () => taggedNode(),
    select: () => taggedNode(),
    field: (_label: string, control: unknown) => control as TaggedNode,
    disable: () => ({ dispose: () => {} }),
  };
  const lines = ['授权迁移：不迁移（p@0.1.0 → p@0.2.0），旧授权一律作废'];
  const ctx = {
    ui,
    root: taggedNode(),
    invoke: async (method: string) => {
      if (method === 'state') {
        return {
          pack: null,
          enablement: null,
          clock: 'now',
          ledgerError: null,
          pendingError: null,
          migration: { lines },
        };
      }
      return [];
    },
  };

  await client.panels['authorization']?.mount(ctx);
  await flush();
  assert.ok(placeholders.includes(lines[0] as string), '服务端文案原样出现');
  assert.ok(
    !placeholders.some((text) => /保留 0 条|重问 0 条/.test(text)),
    'void 模式不显示 0/0',
  );
});

test('UI 沙箱：真 iframe 只用 allow-scripts + srcdoc，消息按 event.source 与 schema 过滤', (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const frame = client.sandbox.createFrame({ h: (tag: string) => doc.createElement(tag) }, {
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
  // 来源窗口不对：即使 schema 正确也丢弃。
  assert.equal(frame.handle({ source: dom.window, data: message }).ok, false);
  // 来源对但 schema 不对：丢弃。
  assert.equal(
    frame.handle({ source: frame.frame.contentWindow, data: { ...message, extra: 1 } }).ok,
    false,
  );
  frame.dispose();
});

test('动作桥：srcdoc 只内联脚本；confirm 即使进了白名单也不转发；回应按 id 回给帧', async (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const requests: Array<{ action: string; args: readonly unknown[] }> = [];
  const frame = client.sandbox.createActionFrame(
    { h: (tag: string) => doc.createElement(tag) },
    {
      title: '卡片',
      html: '<button id="go">go</button>',
      scripts: ['window.humanlike.action("module.info")'],
      nonce: 'n1',
      // confirm 故意放进白名单：桥仍要硬拒。
      allowedActions: ['module.info', 'confirm'],
      onAction: (request) => {
        requests.push(request);
        return { echoed: request.action };
      },
    },
  ) as unknown as {
    frame: {
      tagName: string;
      getAttribute(name: string): string | null;
      contentWindow: { postMessage(data: unknown, target: string): void };
    };
    handle(event: { source: unknown; data: unknown }): { ok: boolean };
    dispose(): void;
  };
  doc.body.append(frame.frame as unknown as Node);

  const srcdoc = frame.frame.getAttribute('srcdoc') ?? '';
  assert.equal(frame.frame.tagName, 'IFRAME');
  assert.equal(frame.frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.frame.getAttribute('src'), null);
  assert.ok(srcdoc.indexOf('Content-Security-Policy') < srcdoc.indexOf('<button id="go">'));
  assert.match(srcdoc, /script-src 'nonce-n1'/);
  assert.equal((srcdoc.match(/<script nonce="n1">/g) ?? []).length, 2, '桥 + 包脚本各一段');
  assert.match(srcdoc, /Object\.defineProperty\(window, "humanlike"/);
  assert.doesNotMatch(srcdoc, /localStorage|sessionStorage|document\.cookie/);

  const posted: Array<{ id: string; payload: Record<string, unknown> }> = [];
  frame.frame.contentWindow.postMessage = (data: unknown) => {
    posted.push(data as { id: string; payload: Record<string, unknown> });
  };
  const source = frame.frame.contentWindow;

  // 授权确认：硬拒，onAction 不被调用，帧只收到错误。
  assert.equal(
    frame.handle({
      source,
      data: { type: 'humanlike-sandbox', id: 'req-1', payload: { kind: 'action', action: 'confirm', args: [] } },
    }).ok,
    true,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 0);
  assert.equal(posted[0]?.id, 'req-1');
  assert.equal(posted[0]?.payload['ok'], false);
  assert.match(String(posted[0]?.payload['error']), /授权入口/);

  // 白名单内的动作：转发给父页回调，结果按同一个 id 回给帧。
  frame.handle({
    source,
    data: { type: 'humanlike-sandbox', id: 'req-2', payload: { kind: 'action', action: 'module.info', args: ['x'] } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [{ action: 'module.info', args: ['x'] }]);
  assert.equal(posted[1]?.id, 'req-2');
  assert.deepEqual(posted[1]?.payload, { kind: 'reply', ok: true, result: { echoed: 'module.info' } });

  // 来源窗口不对：连信封都不收，不产生回应。
  const before = posted.length;
  frame.handle({
    source: dom.window,
    data: { type: 'humanlike-sandbox', id: 'req-3', payload: { kind: 'action', action: 'module.info' } },
  });
  assert.equal(posted.length, before);
  frame.dispose();
});

test('包界面面板：真的挂 iframe；帧内动作由父页补齐 pack id + 版本 + module id 再 invoke', async (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const invocations: Array<{ method: string; args: unknown[] }> = [];
  const entry = {
    packId: 'demo',
    version: '1.0.0',
    moduleId: 'card',
    packContentHash: 'verified',
    title: 'card',
    enabled: true,
    disabledReason: null,
    actions: [{ name: 'module.info' }],
  };
  const ui = {
    h: (tag: string) => doc.createElement(tag),
    sheet: () => {
      const el = doc.createElement('div');
      const body = doc.createElement('div');
      el.append(body);
      return { el, body, note: doc.createElement('div'), desc: null };
    },
    msgline: () => doc.createElement('div'),
    rowbar: () => doc.createElement('div'),
    button: (label: string, opts: { onClick?: () => unknown } = {}) => {
      const button = doc.createElement('button');
      button.textContent = label;
      if (opts.onClick !== undefined) button.addEventListener('click', opts.onClick);
      return button;
    },
    placeholder: (text?: string) => {
      const node = doc.createElement('div');
      node.textContent = text ?? '';
      return node;
    },
    pill: (text: string) => {
      const node = doc.createElement('span');
      node.textContent = text;
      return node;
    },
    disable: () => ({ dispose: () => {} }),
  };
  const ctx = {
    ui,
    root: doc.createElement('div'),
    invoke: async (method: string, args?: unknown[]) => {
      invocations.push({ method, args: args ?? [] });
      if (method === 'list') return { pack: { id: 'demo', version: '1.0.0' }, entries: [entry] };
      if (method === 'load') {
        return {
          packId: 'demo',
          version: '1.0.0',
          moduleId: 'card',
          packContentHash: 'verified',
          title: 'card',
          html: '<button>go</button>',
          script: 'window.humanlike.action("module.info")',
          actions: [{ name: 'module.info' }],
        };
      }
      if (method === 'action') return { moduleId: 'card' };
      throw new Error(`unexpected ${method}`);
    },
  };

  await client.panels['pack-ui']?.mount(ctx);
  for (let round = 0; round < 6; round += 1) await flush();

  const frame = ctx.root.querySelector('iframe');
  assert.ok(frame, '面板里真的创建了 iframe');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  const srcdoc = frame.getAttribute('srcdoc') ?? '';
  assert.match(srcdoc, /Content-Security-Policy/);
  assert.match(srcdoc, /<button>go<\/button>/);
  assert.match(srcdoc, /script-src 'nonce-[0-9a-f]{32}'/);
  assert.equal(invocations.some((item) => item.method === 'load'), true);

  // 模拟帧内按钮：消息经父页监听进入，动作参数被补齐身份字段。
  const message = new dom.window.MessageEvent('message', {
    data: { type: 'humanlike-sandbox', id: 'req-9', payload: { kind: 'action', action: 'module.info', args: [] } },
  });
  Object.defineProperty(message, 'source', { value: frame.contentWindow });
  dom.window.dispatchEvent(message);
  for (let round = 0; round < 4; round += 1) await flush();

  const action = invocations.find((item) => item.method === 'action');
  assert.ok(action, '动作被转发到壳 invoke');
  assert.deepEqual(action.args[0], {
    packId: 'demo',
    version: '1.0.0',
    moduleId: 'card',
    packContentHash: 'verified',
    action: 'module.info',
    args: [],
  });
});

/* ── 声明式界面渲染（#55） ───────────────────────────────────── */

interface UiStub {
  tag?: string;
  textContent: string;
  children: UiStub[];
  onClick?: () => void;
  onInput?: (value: string) => void;
  onChange?: (value: string) => void;
  classList: { add(): void; remove(): void };
  append(...items: UiStub[]): void;
  replaceChildren(...items: UiStub[]): void;
}

const uiNode = (tag?: string, text = ''): UiStub => ({
  ...(tag === undefined ? {} : { tag }),
  textContent: text,
  children: [],
  classList: { add: () => {}, remove: () => {} },
  append(this: UiStub, ...items: UiStub[]) {
    this.children.push(...items);
  },
  replaceChildren(this: UiStub, ...items: UiStub[]) {
    this.children = items;
  },
});

/** 只实现 client.js 真正用到的 UI 助手：每个都返回可断言的桩节点。 */
const stubUi = () => ({
  h: (tag: string, _props?: unknown, text?: unknown) =>
    uiNode(tag, typeof text === 'string' ? text : ''),
  sheet: (_options?: unknown) => {
    const body = uiNode('sheet-body');
    const el = uiNode('sheet');
    el.append(body);
    return { el, body, note: uiNode('note'), desc: null };
  },
  section: (title: string, desc?: string) =>
    uiNode('section', [String(title), desc ?? ''].filter((part) => part !== '').join(' ')),
  rowbar: () => uiNode('rowbar'),
  button: (label: string, options: { onClick?: () => void } = {}) => {
    const node = uiNode('button', String(label));
    node.onClick = options.onClick;
    return node;
  },
  input: (options: { value?: string; onInput?: (value: string) => void } = {}) => {
    const node = uiNode('input');
    node.onInput = options.onInput;
    return node;
  },
  select: (options: { value?: string; onChange?: (value: string) => void } = {}) => {
    const node = uiNode('select');
    node.onChange = options.onChange;
    return node;
  },
  field: (label: string, control: UiStub) => {
    const node = uiNode('field', String(label));
    node.append(control);
    return node;
  },
  placeholder: (text: string) => uiNode('placeholder', String(text)),
  pill: (text: string) => uiNode('pill', String(text)),
  msgline: () => uiNode('msgline'),
  disable: () => ({ dispose: () => {} }),
});

function findByText(root: UiStub, text: string): UiStub | undefined {
  if (root.textContent === text) return root;
  for (const child of root.children) {
    const found = findByText(child, text);
    if (found !== undefined) return found;
  }
  return undefined;
}

function textOfTree(root: UiStub): string {
  return [root.textContent, ...root.children.map(textOfTree)].filter((part) => part !== '').join(' ');
}

function findControl(root: UiStub, key: 'onInput' | 'onChange'): UiStub | undefined {
  if (root[key] !== undefined) return root;
  for (const child of root.children) {
    const found = findControl(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

test('声明式界面渲染：文本节点、分页、搜索、过滤与动作 RPC', async () => {
  const ui = stubUi();
  const root = uiNode('root');
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const model = {
    title: '卡片',
    root: {
      type: 'page',
      title: '页面',
      children: [
        {
          type: 'table',
          id: 'rows',
          columns: ['名称', '数量'],
          rows: [
            { cells: ['苹果', '3'] },
            { cells: ['香蕉', '5'] },
            { cells: ['橘子', '1'] },
          ],
          page: { pageSize: 2, total: 3, pages: 2, capped: false },
        },
        { type: 'search', target: 'rows', placeholder: '搜索' },
        { type: 'filter', target: 'rows', options: ['苹果', '香蕉'] },
        { type: 'button', text: '执行', action: 'boost' },
        { type: 'confirmDialog', title: '包写的确认', text: '这是包内容', action: 'boost' },
        { type: 'mystery' },
      ],
    },
    notes: [],
  };
  const invoke = async (method: string, args: unknown[] = []) => {
    calls.push({ method, args });
    if (method === 'list') {
      return {
        pack: { id: 'p', version: '1' },
        entries: [
          {
            packId: 'p',
            version: '1',
            moduleId: 'm',
            title: 'm',
            uiPath: null,
            scriptPath: null,
            hasView: true,
            enabled: true,
            disabledReason: null,
            actions: [],
          },
        ],
      };
    }
    if (method === 'view') {
      return { packId: 'p', version: '1', moduleId: 'm', title: 'm', model, actions: ['boost'], limits: {} };
    }
    if (method === 'uiAction') return { status: 'executed', text: '动作已执行' };
    return [];
  };

  await client.panels[PACK_UI_PANEL]?.mount({ ui, root, invoke });
  await new Promise((resolve) => setImmediate(resolve));

  // 第一页 + 包内容确认框的明确标注 + 未知组件降级。
  let text = textOfTree(root);
  assert.match(text, /苹果/);
  assert.doesNotMatch(text, /橘子/);
  assert.match(text, /这不是授权确认/);
  assert.match(text, /未知组件/);
  assert.match(text, /第 1 \/ 2 页/);

  // 下一页：重渲染后只显示第二页。
  findByText(root, '下一页')?.onClick?.();
  text = textOfTree(root);
  assert.match(text, /橘子/);
  assert.doesNotMatch(text, /苹果/);

  // 搜索：输入后按子串过滤，页码回到有效范围。
  findControl(root, 'onInput')?.onInput?.('香蕉');
  text = textOfTree(root);
  assert.match(text, /香蕉/);
  assert.doesNotMatch(text, /苹果/);
  assert.doesNotMatch(text, /橘子/);

  // 清空搜索后再过滤：下拉值匹配整行。
  findControl(root, 'onInput')?.onInput?.('');
  findControl(root, 'onChange')?.onChange?.('苹果');
  text = textOfTree(root);
  assert.match(text, /苹果/);
  assert.doesNotMatch(text, /香蕉/);

  // 按钮动作：身份字段由父页补齐，走 uiAction。
  findByText(root, '执行')?.onClick?.();
  await new Promise((resolve) => setImmediate(resolve));
  const action = calls.find((item) => item.method === 'uiAction');
  assert.deepEqual(action?.args, [
    { packId: 'p', version: '1', moduleId: 'm', ruleId: 'boost' },
  ]);
});

test('声明式渲染器只用文本节点：产物里没有 HTML 注入入口', () => {
  const source = readFileSync(join(PACKAGE_DIR, 'webui', 'client.js'), 'utf8');
  assert.doesNotMatch(source, /\.(innerHTML|outerHTML)\s*=/);
  assert.doesNotMatch(source, /insertAdjacentHTML\s*\(|document\.write\s*\(|createContextualFragment\s*\(/);
  assert.doesNotMatch(source, /\beval\s*\(|new\s+Function\s*\(/);
});

test('包管理面板：挂载先列包，且只经面板 RPC', async () => {
  const ui = {
    h: () => stubNode(),
    sheet: () => ({ el: stubNode(), body: stubNode(), note: stubNode(), desc: null }),
    section: () => stubNode(),
    rowbar: () => stubNode(),
    button: () => stubNode(),
    msgline: () => stubNode(),
    placeholder: () => stubNode(),
    input: () => stubNode(),
    textarea: () => stubNode(),
    select: () => stubNode(),
    checkbox: () => ({ el: stubNode(), checked: false, setChecked: () => {} }),
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const calls: string[] = [];
  const ctx = {
    ui,
    root: stubNode(),
    invoke: async (method: string) => {
      calls.push(method);
      if (method !== 'list') return {};
      return {
        total: 0,
        offset: 0,
        limit: 20,
        packs: [],
        activePack: '', blockedReason: null,
      };
    },
  };
  await client.panels[PACKS_PANEL]?.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['list']);
});


/* ── 客户端不把失败说成成功（审查 M65 / M66 / M73） ─────────────── */

interface PanelStub {
  ctx: Record<string, unknown>;
  texts: string[];
  buttons: Map<string, { onClick?: () => Promise<void>; node?: { disabled?: boolean } }>;
  inputs: ((value: string) => void)[];
  inputByPlaceholder: Map<string, (value: string) => void>;
  checkboxes: { el: unknown; checked: boolean; setChecked(value: boolean): void }[];
  selects: {
    value?: string;
    options?: { value?: string; label?: string }[];
    onChange?: (value: string) => void;
  }[];
  fail: Record<string, string>;
  calls: Array<{ method: string; args: unknown[] }>;
  status: {
    textContent: string;
    classList: { add(): void; remove(): void };
    attributes: Record<string, string>;
  };
}

/** 通用面板桩：记下 placeholder 文本、按钮 onClick、输入 onInput 与每次 RPC。 */
function panelStub(responses: Record<string, unknown> = {}, fail: Record<string, string> = {}): PanelStub {
  const texts: string[] = [];
  const buttons = new Map<string, { onClick?: () => Promise<void>; node?: { disabled?: boolean } }>();
  const inputs: ((value: string) => void)[] = [];
  const inputByPlaceholder = new Map<string, (value: string) => void>();
  const checkboxes: { el: unknown; checked: boolean; setChecked(value: boolean): void }[] = [];
  const selects: {
    value?: string;
    options?: { value?: string; label?: string }[];
    onChange?: (value: string) => void;
  }[] = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const attributes: Record<string, string> = {};
  const status = {
    textContent: '',
    classList: { add: () => {}, remove: () => {} },
    attributes,
    setAttribute: (name: string, value: string) => {
      attributes[name] = String(value);
    },
  };
  const ui = {
    h: () => taggedNode(),
    sheet: () => ({ el: taggedNode(), body: taggedNode(), note: taggedNode(), desc: null }),
    section: () => taggedNode(),
    rowbar: () => taggedNode(),
    button: (label: string, options?: { onClick?: () => Promise<void> }) => {
      const node = taggedNode() as TaggedNode & { disabled?: boolean };
      buttons.set(label, { ...(options ?? {}), node });
      return node;
    },
    msgline: () => status,
    pill: () => taggedNode(),
    placeholder: (text: string) => {
      texts.push(String(text));
      return taggedNode();
    },
    input: (options: { onInput?: (value: string) => void; placeholder?: string }) => {
      if (options.onInput) {
        inputs.push(options.onInput);
        if (options.placeholder !== undefined) inputByPlaceholder.set(options.placeholder, options.onInput);
      }
      return taggedNode();
    },
    textarea: (options: { onInput?: (value: string) => void }) => {
      if (options.onInput) inputs.push(options.onInput);
      return taggedNode();
    },
    select: (options: { value?: string; onChange?: (value: string) => void } = {}) => {
      selects.push(options);
      return taggedNode();
    },
    checkbox: (
      _label?: string,
      options: { checked?: boolean; onChange?: () => void } = {},
    ) => {
      const box = {
        el: taggedNode(),
        checked: options.checked === true,
        setChecked(value: boolean) {
          box.checked = value;
          options.onChange?.();
        },
      };
      checkboxes.push(box);
      return box;
    },
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const ctx = {
    ui,
    root: taggedNode(),
    invoke: async (method: string, args: unknown[] = []) => {
      calls.push({ method, args });
      const refusal = fail[method];
      if (refusal !== undefined) throw new Error(refusal);
      return responses[method] ?? [];
    },
  };
  return { ctx, texts, buttons, inputs, inputByPlaceholder, checkboxes, selects, fail, calls, status };
}

test('状态行给读屏软件播报：成功 polite，报错 alert，恢复后再回 polite（审查 L30）', async () => {
  const stub = panelStub({ recent: [] }, { get: '回执文件坏了' });
  await client.panels['receipts']?.mount(stub.ctx);
  await flush();
  assert.equal(stub.status.attributes['role'], 'status');
  assert.equal(stub.status.attributes['aria-live'], 'polite');

  stub.inputs[0]?.('op-1');
  await stub.buttons.get('查询')?.onClick?.();
  assert.match(stub.status.textContent, /回执文件坏了/);
  assert.equal(stub.status.attributes['role'], 'alert', '报错要立刻播报，不能只换个颜色');
  assert.equal(stub.status.attributes['aria-live'], 'assertive');

  delete stub.fail['get'];
  await stub.buttons.get('查询')?.onClick?.();
  assert.equal(stub.status.attributes['role'], 'status');
  assert.equal(stub.status.attributes['aria-live'], 'polite');
});

test('安全风险读失败时不报「未启用」：状态未知要说清楚（审查 M65）', async () => {
  const stub = panelStub({
    state: { pack: null, enablement: null, clock: 'now', ledgerError: null, pendingError: null },
    panel: { riskError: '宿主配置读不了', risks: [], modules: [], preset: 'daily' },
  });
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  const text = stub.texts.join('\n');
  assert.match(text, /状态未知/, text);
  assert.equal(text.includes('未启用 workspace'), false, '读不出来不能报成一切正常');
});

test('每页条数非法输入退回 20：下一页不再把 offset 变成 NaN（审查 M73）', async () => {
  const page = { total: 0, offset: 0, limit: 20, packs: [], activePack: '', blockedReason: null };
  const stub = panelStub({ list: page });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  stub.inputs[0]?.('abc');
  await stub.buttons.get('下一页')?.onClick?.();
  await flush();
  const last = stub.calls.filter((entry) => entry.method === 'list').at(-1);
  assert.ok(last);
  const args = last.args[0] as { offset: number; limit: number };
  assert.equal(args.limit, 20);
  assert.equal(args.offset, 20, `offset 要是有限数：${JSON.stringify(args)}`);
});

test('预览卸载抛错时旧令牌作废：确认卸载不会删掉上一个包（审查 M66）', async () => {
  const page = { total: 0, offset: 0, limit: 20, packs: [], activePack: '', blockedReason: null };
  const stub = panelStub({
    list: page,
    uninstallPlan: {
      ok: true,
      preview: { token: 'tok-a', lines: [], writable: true, blockedReason: null, readError: null },
    },
  });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  const setId = stub.inputByPlaceholder.get('要卸载的用户包 id');
  assert.ok(setId, '卸载输入框应在');
  setId('pack-a');
  await stub.buttons.get('预览卸载')?.onClick?.();
  await flush();
  assert.ok(stub.calls.some((entry) => entry.method === 'uninstallPlan'));
  // 第二次预览失败（输入清空）：旧令牌必须作废。
  stub.fail['uninstallPlan'] = 'packId 不能为空';
  setId('');
  await stub.buttons.get('预览卸载')?.onClick?.();
  await flush();
  await stub.buttons.get('确认卸载')?.onClick?.();
  await flush();
  assert.equal(
    stub.calls.some((entry) => entry.method === 'uninstallApply'),
    false,
    '预览失败后不该还能拿旧令牌确认卸载',
  );
  assert.match(stub.status.textContent, /先预览卸载/);
});

const memoryStatus = {
  pack: { id: 'humanlike-default', version: '0.1.0', moduleId: 'memory', mounted: true },
  backend: { modelId: 'hash-v2-384', dim: 384, embedding: 'hash', network: false, model: false },
  counts: {
    records: 2,
    images: 0,
    tombstones: 0,
    people: 1,
    edges: 0,
    snapshots: 0,
    review: { pending: 0, approved: 0, rejected: 0 },
  },
  limits: { maxRecords: 20000, retentionDays: 180, halfLifeDays: 30 },
  weeks: [],
  drift: [],
  derivedAt: 0,
  settings: {},
};

test('清空记忆时级联没做完要报错，不能只说「已清空」（审查 M67）', async () => {
  const stub = panelStub({
    status: memoryStatus,
    clear: { cascadeError: '关系边档案写不进去' },
  });
  await client.panels['memory']?.mount(stub.ctx);
  await flush();
  await stub.buttons.get('清空全部')?.onClick?.();
  await flush();
  assert.match(stub.status.textContent, /级联没做完：关系边档案写不进去/, stub.status.textContent);
});

test('没勾同意书就发起配对：不联网，也不清掉待保存的授权（审查 M71）', async () => {
  const stub = panelStub({
    status: { paired: false },
    begin: { code: '1234', url: 'https://hub.invalid/x', expiresAt: 0, notice: '去 Hub 核对' },
    poll: { subject: 'u1', expiresAt: 0, notice: '已授权' },
  });
  await client.panels['ffa-pairing']?.mount(stub.ctx);
  await flush();
  const consent = stub.checkboxes[0];
  assert.ok(consent, '同意书勾选框应在');
  consent.checked = true;
  await stub.buttons.get('开始配对')?.onClick?.();
  await flush();
  consent.checked = true;
  await stub.buttons.get('查询授权')?.onClick?.();
  await flush();
  assert.ok(stub.calls.some((entry) => entry.method === 'poll'));
  // 同意书已复位：再点发起配对必须原地拒绝，待保存授权还在。
  stub.texts.length = 0;
  await stub.buttons.get('开始配对')?.onClick?.();
  await flush();
  assert.equal(stub.calls.filter((entry) => entry.method === 'begin').length, 1, '没同意不能再联网');
  assert.match(stub.status.textContent, /请先勾选同意/);
  assert.equal(stub.texts.includes('还没有可保存的授权。'), false, '待保存授权不该被清掉');
});

test('解除配对调用失败时短码还在：浏览器端不许先清态（审查 M71）', async () => {
  const stub = panelStub(
    {
      status: { paired: false },
      begin: { code: '1234', url: 'https://hub.invalid/x', expiresAt: 0, notice: '去 Hub 核对' },
    },
    { release: '宿主密钥写不进去' },
  );
  await client.panels['ffa-pairing']?.mount(stub.ctx);
  await flush();
  const consent = stub.checkboxes[0];
  assert.ok(consent);
  consent.checked = true;
  await stub.buttons.get('开始配对')?.onClick?.();
  await flush();
  stub.texts.length = 0;
  await stub.buttons.get('解除配对（写墓碑）')?.onClick?.();
  await flush();
  assert.match(stub.status.textContent, /宿主密钥写不进去/);
  assert.equal(stub.texts.includes('没有进行中的配对。'), false, '解除失败不该清掉短码');
});

test('纯数据包的隔离设置无需选择，不显示无效的保存按钮', async () => {
  const stub = panelStub({
    isolation: {
      pack: { id: 'example', version: '1.0.0', hash: 'hash' }, runnable: false,
      choice: { level: 'block', needsPrompt: false, changed: false }, options: ISOLATION_OPTIONS,
    },
  });
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  await stub.buttons.get('读取隔离级别')!.onClick!();
  assert.ok(stub.texts.some((text) => text.includes('没有代码或脚本')));
  assert.ok(!stub.buttons.has('保存隔离级别'));
});

test('隔离级别保存后渲染壳回报的 codeRuns：没跑要说没跑（审查 M74）', async () => {
  const responses: Record<string, unknown> = {
    state: { pack: null, enablement: null, clock: 'now', ledgerError: null, pendingError: null },
    panel: { risks: [], modules: [], preset: 'daily' },
    isolation: {
      pack: { id: 'p', version: '1.0.0', hash: 'a'.repeat(64) },
      choice: { level: 'block', needsPrompt: false, changed: false },
      options: ISOLATION_OPTIONS,
      codeRuns: [{ moduleId: 'm1', ran: false, reason: '这个级别不跑代码' }],
    },
    setIsolation: {
      choice: { level: 'worker', needsPrompt: false, changed: false },
      codeRuns: [{ moduleId: 'm1', ran: true, output: '跑了 1 段' }],
    },
  };
  const stub = panelStub(responses);
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  await stub.buttons.get('读取隔离级别')?.onClick?.();
  await flush();
  assert.match(stub.texts.join('\n'), /未执行（这个级别不跑代码）/);
  stub.texts.length = 0;
  stub.selects.find((select) => select.value === 'block')!.onChange!('worker');
  await stub.buttons.get('保存隔离级别')?.onClick?.();
  await flush();
  assert.deepEqual(stub.calls.find((call) => call.method === 'setIsolation')?.args, [
    { level: 'worker', packId: 'p', hash: 'a'.repeat(64) },
  ]);
  const text = stub.texts.join('\n');
  assert.match(text, /已执行已审代码/, text);
  assert.match(text, /跑了 1 段/, text);
});

test('模型与联网能力：读取声明、壳文案与显式允许/撤销（#124）', async () => {
  const snap = {
    pack: { id: 'cap-pack', version: '1.0.0', hash: 'a'.repeat(64) },
    declarations: [
      {
        moduleId: 'agent',
        network: [{ host: 'api.example.com', purpose: '查询示例数据' }],
        model: true,
      },
    ],
    choice: { network: false, model: false, needsPrompt: true, changed: false },
    notices: { network: '壳固定联网说明', model: '壳固定模型说明' },
    limits: {
      networkTimeoutMs: 10000,
      networkMaxResponseBytes: 65536,
      networkMaxRequestBytes: 8192,
      modelMaxCallsPerRun: 3,
      modelMaxRequestCharsPerRun: 4000,
      modelMaxResponseCharsPerRun: 8000,
    },
    usage: { networkCalls: 0, modelCalls: 0, modelRequestChars: 0, modelResponseChars: 0 },
    modelAvailable: true,
  };
  const stub = panelStub({
    capabilities: snap,
    setCapabilities: {
      ...snap,
      choice: { network: true, model: false, needsPrompt: false, changed: false },
      usage: { networkCalls: 2, modelCalls: 0, modelRequestChars: 0, modelResponseChars: 0 },
      saved: true,
    },
  });
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  assert.equal(stub.calls.some((call) => call.method === 'capabilities'), false, '首屏懒加载，不主动读');
  await stub.buttons.get('读取能力声明')?.onClick?.();
  await flush();
  const text = stub.texts.join('\n');
  assert.match(text, /包 cap-pack@1\.0\.0；内容哈希 aaaaaaaaaaaa…；当前默认阻断/);
  assert.match(text, /壳固定联网说明/);
  assert.match(text, /壳固定模型说明/);
  assert.match(text, /联网数值上限：单次超时 10 秒；响应最多 64 KiB；请求正文最多 8 KiB。/);
  assert.match(text, /模型数值上限：每次运行最多 3 次调用；请求累计最多 4000 字；返回累计最多 8000 字。/);
  assert.match(text, /已累计：尚无调用/);
  assert.ok(stub.buttons.has('允许联网'));
  assert.ok(stub.buttons.has('允许模型代理'));

  await stub.buttons.get('允许联网')?.onClick?.();
  await flush();
  assert.deepEqual(stub.calls.find((call) => call.method === 'setCapabilities')?.args, [
    { packId: 'cap-pack', hash: 'a'.repeat(64), allow: { network: true } },
  ]);
  assert.ok(stub.buttons.has('撤销联网允许'), '保存后按新选择重绘');
  assert.match(stub.texts.join('\n'), /已累计：联网 2 次/);
});

test('表单枚举不改选择也提交默认值：单选枚举不再永远缺字段（审查 M75）', async () => {
  const ui = stubUi();
  const root = uiNode('root');
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const model = {
    title: '卡片',
    root: {
      type: 'form',
      title: '表单',
      action: 'save',
      fields: [{ name: 'mode', type: 'enum', label: '模式', options: ['唯一'] }],
    },
    notes: [],
  };
  const invoke = async (method: string, args: unknown[] = []) => {
    calls.push({ method, args });
    if (method === 'list') {
      return {
        pack: { id: 'p', version: '1' },
        entries: [
          {
            packId: 'p',
            version: '1',
            moduleId: 'm',
            title: 'm',
            uiPath: null,
            scriptPath: null,
            hasView: true,
            enabled: true,
            disabledReason: null,
            actions: [],
          },
        ],
      };
    }
    if (method === 'view') {
      return { packId: 'p', version: '1', moduleId: 'm', title: 'm', model, actions: ['save'], limits: {} };
    }
    if (method === 'uiAction') return { status: 'executed', text: '已提交' };
    return [];
  };
  await client.panels[PACK_UI_PANEL]?.mount({ ui, root, invoke });
  await flush();
  findByText(root, '提交')?.onClick?.();
  await flush();
  const action = calls.find((entry) => entry.method === 'uiAction');
  assert.ok(action, '提交要走 uiAction');
  assert.deepEqual((action.args[0] as { values: unknown }).values, { mode: '唯一' });
});

test('包界面面板：条目消失后旧框摘掉，卸载面板释放帧监听（审查 M76 / M77）', async (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const entry = {
    packId: 'demo',
    version: '1.0.0',
    moduleId: 'card',
    title: 'card',
    enabled: true,
    disabledReason: null,
    uiPath: 'ui.html',
    scriptPath: null,
    hasView: false,
    actions: [{ name: 'module.info' }],
  };
  let entries = [entry];
  const calls: string[] = [];
  const buttons = new Map<string, HTMLElement>();
  const ui = {
    h: (tag: string) => doc.createElement(tag),
    sheet: () => {
      const el = doc.createElement('div');
      const body = doc.createElement('div');
      el.append(body);
      return { el, body, note: doc.createElement('div'), desc: null };
    },
    msgline: () => doc.createElement('div'),
    rowbar: () => doc.createElement('div'),
    button: (label: string, opts: { onClick?: () => unknown } = {}) => {
      const button = doc.createElement('button');
      button.textContent = label;
      if (opts.onClick !== undefined) button.addEventListener('click', opts.onClick);
      buttons.set(label, button);
      return button;
    },
    placeholder: (text?: string) => {
      const node = doc.createElement('div');
      node.textContent = text ?? '';
      return node;
    },
    pill: (text: string) => {
      const node = doc.createElement('span');
      node.textContent = text;
      return node;
    },
    disable: () => ({ dispose: () => {} }),
  };
  const ctx = {
    ui,
    root: doc.createElement('div'),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'list') return { pack: { id: 'demo', version: '1.0.0' }, entries };
      if (method === 'load') {
        return {
          packId: 'demo',
          version: '1.0.0',
          moduleId: 'card',
          title: 'card',
          html: '<button>go</button>',
          actions: [{ name: 'module.info' }],
        };
      }
      if (method === 'action') return { moduleId: 'card' };
      throw new Error(`unexpected ${method}`);
    },
  };
  const owned = (await client.panels['pack-ui']?.mount(ctx)) as { dispose(): void } | undefined;
  for (let round = 0; round < 6; round += 1) await flush();
  assert.equal(ctx.root.querySelectorAll('iframe').length, 1);

  // M76：包/模块没了，刷新后旧框不能留在页面上。
  entries = [];
  buttons.get('刷新')?.click();
  for (let round = 0; round < 4; round += 1) await flush();
  assert.equal(ctx.root.querySelectorAll('iframe').length, 0, '条目消失后旧框要摘掉');

  // M77：卸载面板后帧消息不再转发动作。
  entries = [entry];
  buttons.get('刷新')?.click();
  for (let round = 0; round < 6; round += 1) await flush();
  const frame = ctx.root.querySelector('iframe');
  assert.ok(frame);
  assert.ok(owned, 'mount 要返回可 dispose 的句柄');
  owned.dispose();
  const before = calls.filter((method) => method === 'action').length;
  const message = new dom.window.MessageEvent('message', {
    data: { type: 'humanlike-sandbox', id: 'req-1', payload: { kind: 'action', action: 'module.info', args: [] } },
  });
  Object.defineProperty(message, 'source', { value: frame.contentWindow });
  dom.window.dispatchEvent(message);
  for (let round = 0; round < 4; round += 1) await flush();
  assert.equal(calls.filter((method) => method === 'action').length, before, '卸载后不该再转发动作');
});

test('状态变量空数字不存成 0：报错而不是替用户改值（审查 M81）', async () => {
  const stub = panelStub({
    list: {
      scopeLabel: '包级',
      retentionDays: null,
      states: [
        { module: 'm', name: 'n', type: 'number', value: 1, scope: ['pack'], visible: true, writable: true, entries: [] },
      ],
    },
  });
  await client.panels['state']?.mount(stub.ctx);
  await flush();
  stub.inputByPlaceholder.get('新值（number）')?.('');
  await stub.buttons.get('保存')?.onClick?.();
  await flush();
  assert.equal(stub.calls.some((entry) => entry.method === 'set'), false, '空串不该当成 0 存下去');
  assert.match(stub.status.textContent, /不是数字/);
});

test('状态变量布尔大写 TRUE 存成 true，不是 false（审查 M81）', async () => {
  const stub = panelStub({
    list: {
      scopeLabel: '包级',
      retentionDays: null,
      states: [
        { module: 'm', name: 'b', type: 'boolean', value: false, scope: ['pack'], visible: true, writable: true, entries: [] },
      ],
    },
    set: { value: true },
  });
  await client.panels['state']?.mount(stub.ctx);
  await flush();
  stub.inputByPlaceholder.get('新值（boolean）')?.('TRUE');
  await stub.buttons.get('保存')?.onClick?.();
  await flush();
  const set = stub.calls.find((entry) => entry.method === 'set');
  assert.ok(set, 'TRUE 是合法布尔值，要存');
  assert.equal((set.args[0] as { value: unknown }).value, true);
});

test('集合清除后旧行不留在页面上（审查 M82）', async () => {
  const ui = stubUi();
  const root = uiNode('root');
  let cleared = false;
  const collection = {
    module: 'm',
    name: 'c',
    operations: ['list'],
    fields: [],
    retentionDays: null,
    limits: { maxRows: 10, maxRowBytes: 100, maxTotalBytes: 1000, maxIndexEntries: 10, maxPageSize: 10, maxExportBytes: 1000 },
  };
  const invoke = async (method: string, args: unknown[] = []) => {
    if (method === 'list') {
      const request = args[0] as { collection?: string };
      if (request.collection === undefined) {
        return { collections: [{ ...collection, rows: cleared ? 0 : 1 }] };
      }
      return cleared
        ? { scopeLabel: '包级', rows: [], hasMore: false }
        : { scopeLabel: '包级', rows: [{ id: 'r1', scopeLabel: '包级', at: 0, fields: {} }], hasMore: false };
    }
    if (method === 'clear') {
      cleared = true;
      return { deleted: 1, refused: [] };
    }
    return [];
  };
  await client.panels['collections']?.mount({ ui, root, invoke });
  await flush();
  findByText(root, '浏览 / 搜索')?.onClick?.();
  await flush();
  assert.match(textOfTree(root), /r1/);
  findByText(root, '清除当前范围')?.onClick?.();
  await flush();
  const text = textOfTree(root);
  assert.doesNotMatch(text, /r1/, text);
  assert.match(text, /已存 0 行/, text);
});

test('语感偏好保存失败要上屏，不是未处理的 promise 拒绝（审查 M83）', async () => {
  const stub = panelStub(
    {
      state: { pack: null, enablement: null, clock: 'now', ledgerError: null, pendingError: null },
      panel: {
        pack: { id: 'p', version: '1' },
        settings: { rpBoost: 'off', customPrompt: '' },
        presets: [],
        presetEditable: false,
        cost: null,
        rpBoostOptions: [
          { value: 'off', label: '关' },
          { value: 'on', label: '开' },
        ],
        risks: [],
        modules: [],
      },
    },
    { setPanelValue: '只读世界不能写面板偏好' },
  );
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  const rpSelect = stub.selects.find((select) => select.value === 'off');
  assert.ok(rpSelect?.onChange, '语感偏好下拉应在');
  rpSelect.onChange('on');
  await flush();
  assert.match(stub.status.textContent, /只读世界不能写面板偏好/, stub.status.textContent);
});

test('只改卸载输入就会作废令牌，即使又改回同一个名字', async () => {
  const stub = panelStub({
    uninstallPlan: { ok: true, preview: { token: 'only-alpha', packId: 'alpha', lines: [], writable: true, readError: null } },
  });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  const edit = stub.inputByPlaceholder.get('要卸载的用户包 id')!;
  edit('alpha');
  await stub.buttons.get('预览卸载')!.onClick!();
  edit('bravo');
  edit('alpha');
  await stub.buttons.get('确认卸载')!.onClick!();
  assert.match(stub.status.textContent, /先预览卸载/);
  assert.equal(stub.calls.filter(({ method }) => method === 'uninstallApply').length, 0);
});

test('卸载预览晚于下一次输入返回时不复活旧令牌', async () => {
  let complete!: (value: unknown) => void;
  const delayed = new Promise((resolve) => { complete = resolve; });
  const stub = panelStub({ uninstallPlan: delayed });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  const edit = stub.inputByPlaceholder.get('要卸载的用户包 id')!;
  edit('alpha');
  const inFlight = stub.buttons.get('预览卸载')!.onClick!();
  edit('bravo');
  complete({ ok: true, preview: { token: 'late', packId: 'alpha', lines: [], writable: true, readError: null } });
  await inFlight;
  await stub.buttons.get('确认卸载')!.onClick!();
  assert.match(stub.status.textContent, /先预览卸载/);
  assert.ok(!stub.calls.some(({ method }) => method === 'uninstallApply'));
});

function importPlanFor(token: string, level: IsolationLevel | null) {
  return {
    ok: true,
    preview: {
      id: 'test-pack', token, current: null, meta: null, lines: [],
      permissionDiff: { added: [], removed: [], broadened: [], narrowed: [], toolsAdded: [], toolsRemoved: [] },
      grantMigration: { lines: [] },
      review: {
        codeFiles: level === null ? [] : ['run.mjs'], publicKey: null,
        isolation: level === null ? null : { level, needsPrompt: level === 'block', options: ISOLATION_OPTIONS },
      },
    },
  };
}

test('导入只提交当次预览的隔离选择，取消、旧控件或改包都不能把选择带到下一次', async () => {
  const responses = { importPlan: importPlanFor('a', 'subprocess'), importApply: { ok: true } };
  const stub = panelStub(responses);
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  const click = (label: string) => stub.buttons.get(label)!.onClick!();
  const submitted = () => stub.calls.filter((c) => c.method === 'importApply').map((c) => c.args[0]);
  await click('预览导入');
  const prior = stub.selects.at(-1)!;
  assert.equal(prior.value, 'subprocess', '沿用相同内容已保存的级别');
  prior.onChange!('worker');
  await click('取消预览');
  await click('确认安装');
  assert.deepEqual(submitted(), []);

  responses.importPlan = importPlanFor('b', 'block');
  await click('预览导入');
  assert.equal(stub.selects.at(-1)?.value, 'block');
  prior.onChange!('worker');
  await click('确认安装');
  assert.deepEqual(submitted(), [{ token: 'b', packId: 'test-pack', isolation: 'block' }]);

  responses.importPlan = importPlanFor('c', 'block');
  await click('预览导入');
  stub.selects.at(-1)!.onChange!('worker');
  await click('确认安装');
  assert.deepEqual(submitted()[1], { token: 'c', packId: 'test-pack', isolation: 'worker' });

  responses.importPlan = importPlanFor('d', null);
  const before = stub.selects.length;
  await click('预览导入');
  assert.equal(stub.selects.length, before, '纯数据包不问隔离级别');
  await click('确认安装');
  assert.deepEqual(submitted()[2], { token: 'd', packId: 'test-pack' });
});

test('更换来源、取消和确认安装后都不沿用首次公钥与替换确认', async () => {
  const stub = panelStub({ importPlan: importPlanFor('only', 'block'), importApply: { ok: true } });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  const select = () => stub.checkboxes.forEach((box) => box.setChecked(true));
  const preview = async () => {
    await stub.buttons.get('预览导入')!.onClick!();
    const arg = stub.calls.filter((c) => c.method === 'importPlan').at(-1)!.args[0] as {
      acceptNewKey: boolean; replaceBuiltin: boolean;
    };
    return [arg.acceptNewKey, arg.replaceBuiltin];
  };
  select();
  assert.deepEqual(await preview(), [true, true]);
  stub.selects.find((control) => control.value === 'paste')!.onChange!('local');
  assert.deepEqual(await preview(), [false, false]);
  for (const label of ['取消预览', '确认安装']) {
    select();
    assert.deepEqual(await preview(), [true, true]);
    await stub.buttons.get(label)!.onClick!();
    assert.deepEqual(await preview(), [false, false]);
  }
});

test('取消仍在请求的导入预览，迟到结果只触发取消，不触发安装', async () => {
  let complete!: (value: unknown) => void;
  const delayed = new Promise((resolve) => { complete = resolve; });
  const stub = panelStub({ importPlan: delayed });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  const waiting = stub.buttons.get('预览导入')!.onClick!();
  await stub.buttons.get('取消预览')!.onClick!();
  complete({ ok: true, preview: { token: 'late', id: 'alpha' } });
  await waiting;
  await stub.buttons.get('确认安装')!.onClick!();
  assert.deepEqual(stub.calls.filter(({ method }) => method === 'importCancel').map((c) => c.args), [[{ token: 'late' }]]);
  assert.equal(stub.calls.some(({ method }) => method === 'importApply'), false);
});

test('包管理保留切包，移除组合编辑与扩展操作', async () => {
  const stub = panelStub({list: {total:1,offset:0,packs:[{
    id:'novel-pack', mount:null, shadowed:null, recentError:null, summary:null,
  }]}});
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  for (const label of ['预览组合','保存组合','加入扩展','移出组合']) assert.ok(!stub.buttons.has(label));
  await stub.buttons.get('设为当前包')!.onClick!();
  await flush();
  assert.ok(stub.calls.some(({method}) => method === 'selectPack'));
});

test('切包已保存但未能挂载时，状态行不报无条件成功（135-07）', async () => {
  const stub = panelStub({
    list: { total: 1, offset: 0, limit: 20, activePack: 'legacy-one', blockedReason: null, packs: [{
      id: 'legacy-one', mount: null, shadowed: null, recentError: null, summary: null,
    }] },
    selectPack: { activePack: 'legacy-one', mounted: false, mountReason: '清单格式第 1 版已退役' },
  });
  await client.panels[PACKS_PANEL]?.mount(stub.ctx);
  await flush();
  await stub.buttons.get('设为当前包')!.onClick!();
  await flush();
  assert.match(stub.status.textContent, /没能挂载/);
  assert.match(stub.status.textContent, /第 1 版已退役/);
  assert.doesNotMatch(stub.status.textContent, /^已把 legacy-one 设为当前包。$/);
});

test('保存隔离级别期间重新选档，旧响应不抹掉未保存提示或最新回执', async () => {
  const responses: Record<string, unknown> = {
    isolation: {
      pack: { id: 'p', version: '1.0.0', hash: 'hash' },
      choice: { level: 'block', needsPrompt: false, changed: false }, options: ISOLATION_OPTIONS,
    },
  };
  const stub = panelStub(responses);
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  await stub.buttons.get('读取隔离级别')!.onClick!();
  const choose = (level: IsolationLevel) => stub.selects.at(-1)!.onChange!(level);
  const save = () => stub.buttons.get('保存隔离级别')!.onClick!();
  const reply = (level: IsolationLevel) => ({ choice: { level, needsPrompt: false, changed: false } });
  choose('worker');
  responses.setIsolation = reply('worker');
  const first = save();
  choose('block');
  await first;
  assert.match(stub.status.textContent, /尚未保存/);

  responses.setIsolation = reply('block');
  const second = save();
  choose('worker');
  responses.setIsolation = reply('worker');
  const last = save();
  await Promise.all([second, last]);
  assert.match(stub.status.textContent, /已保存.*worker/);
  assert.equal(stub.selects.at(-1)?.value, 'worker');
});

test('授权面板：工具下拉不过滤仅流程工具，并标注「仅流程」', async () => {
  const pack = { id: 'p', version: '0.1.0' };
  const stub = panelStub({
    state: { pack, enablement: 'e', clock: 'now', ledgerError: null, pendingError: null },
    panel: {
      pack,
      preset: 'custom',
      presets: [],
      presetEditable: false,
      rpBoostOptions: [],
      resetKeys: [],
      panelDefaults: {},
      modules: [],
      effective: [],
      cost: null,
      undoAvailable: false,
    },
    tools: [
      { pack, moduleId: 'm1', toolId: 'pet_both', level: 'A', description: '双调', permissions: ['session.read.m1'], callers: ['model', 'flow'] },
      { pack, moduleId: 'm1', toolId: 'pet_flow', level: 'A', description: '仅流程', permissions: ['session.read.m1'], callers: ['flow'] },
    ],
  });
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  const grantSelect = stub.selects.find((select) =>
    (select.options ?? []).some((option) => String(option.value).includes('pet_flow')),
  );
  assert.ok(grantSelect, '授权下拉应列出仅流程工具');
  const labels = (grantSelect.options ?? []).map((option) => String(option.label));
  assert.ok(
    labels.some((label) => label.includes('pet_flow') && label.includes('（仅流程）')),
    JSON.stringify(labels),
  );
  assert.ok(
    !labels.some((label) => label.includes('pet_both') && label.includes('仅流程')),
    JSON.stringify(labels),
  );
});

test('授权面板：事前明示段由壳下发固定文案，二次确认后才可提交，可撤销', async () => {
  const copy = FLOW_PACK_RUN_CONSENT_COPY;
  const pack = { id: 'p', version: '1.0.0', hash: 'a'.repeat(64), author: '作者甲' };
  const baseSnapshot = {
    pack,
    runnable: true,
    isolation: { level: 'block', needsPrompt: true, changed: false },
    consent: { granted: false, stale: false },
    canGrant: false,
    blockers: ['隔离级别不是子进程档：自动流程只允许「子进程 + Node 权限模型」，请先在「隔离级别」选择并保存。'],
    tools: [
      {
        moduleId: 'calc',
        toolId: 'double',
        callers: ['model', 'flow'],
        flowCallable: true,
        permissions: ['state.write.calc'],
      },
    ],
    copy,
  };
  const responses: Record<string, unknown> = { flowConsent: baseSnapshot };
  const stub = panelStub(responses);
  await client.panels[AUTHORIZATION_PANEL]?.mount(stub.ctx);
  await flush();
  await stub.buttons.get('读取事前明示')?.onClick?.();
  await flush();

  const text = stub.texts.join('\n');
  assert.match(text, /高风险 · 自动运行包代码/);
  assert.ok(text.includes(copy.warning), text);
  assert.ok(text.includes(copy.disclaimer), text);
  assert.match(text, /p@1\.0\.0/);
  assert.match(text, /内容哈希 aaaaaaaaaaaa…/);
  assert.match(text, /前置条件：隔离级别不是子进程档/);
  // 前置条件不满足：勾选后肯定按钮仍禁用，点击不发生写入。
  assert.equal(stub.buttons.get(copy.allowLabel)?.node?.disabled, true);
  stub.checkboxes[0]?.setChecked(true);
  assert.equal(stub.buttons.get(copy.allowLabel)?.node?.disabled, true);
  await stub.buttons.get(copy.allowLabel)?.onClick?.();
  assert.equal(stub.calls.some((call) => call.method === 'setFlowConsent'), false);

  // 前置条件满足：未勾选前禁用，勾选后可用并提交 granted=true。
  const canGrantSnapshot = {
    ...baseSnapshot,
    isolation: { level: 'subprocess', needsPrompt: false, changed: false },
    canGrant: true,
    blockers: [],
  };
  responses.flowConsent = canGrantSnapshot;
  responses.setFlowConsent = {
    ...canGrantSnapshot,
    consent: { granted: true, stale: false, grantedAt: '2027-01-02T00:00:00.000Z' },
    saved: true,
  };
  await stub.buttons.get('读取事前明示')?.onClick?.();
  await flush();
  assert.equal(stub.buttons.get(copy.allowLabel)?.node?.disabled, true, '未勾选前禁用');
  stub.checkboxes.at(-1)?.setChecked(true);
  assert.equal(stub.buttons.get(copy.allowLabel)?.node?.disabled, false, '勾选后可提交');
  await stub.buttons.get(copy.allowLabel)?.onClick?.();
  await flush();
  const grantCall = stub.calls.find((call) => call.method === 'setFlowConsent');
  assert.deepEqual(grantCall?.args, [{ packId: 'p', hash: pack.hash, granted: true }]);
  assert.ok(stub.texts.some((item) => item.includes('已允许此版本在自动流程中运行')));

  // 已允许时可撤销：按钮调 granted=false。
  responses.setFlowConsent = {
    ...canGrantSnapshot,
    consent: { granted: false, stale: false },
    saved: true,
  };
  await stub.buttons.get(copy.revokeLabel)?.onClick?.();
  await flush();
  const revokeCall = stub.calls.filter((call) => call.method === 'setFlowConsent').at(-1);
  assert.deepEqual(revokeCall?.args, [{ packId: 'p', hash: pack.hash, granted: false }]);
  assert.ok(stub.texts.some((item) => item.includes('保持阻断')));

  // 旧记录仍在（stale）或包改成纯数据：撤销入口仍显示，可清掉旧记录。
  const noCodeStale = {
    ...baseSnapshot,
    runnable: false,
    consent: { granted: false, stale: true, grantedAt: '2027-01-01T00:00:00.000Z' },
    canGrant: false,
    blockers: ['这个包没有代码或脚本，不需要事前明示。'],
  };
  responses.flowConsent = noCodeStale;
  responses.setFlowConsent = {
    ...noCodeStale,
    consent: { granted: false, stale: false },
    saved: true,
  };
  await stub.buttons.get('读取事前明示')?.onClick?.();
  await flush();
  assert.ok(stub.texts.some((item) => item.includes('旧的自动运行许可记录仍在')));
  await stub.buttons.get(copy.revokeLabel)?.onClick?.();
  await flush();
  const staleRevoke = stub.calls.filter((call) => call.method === 'setFlowConsent').at(-1);
  assert.deepEqual(staleRevoke?.args, [{ packId: 'p', hash: pack.hash, granted: false }]);
});
