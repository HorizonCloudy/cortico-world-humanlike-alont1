/**
 * 授权面板产物：客户端自包含、manifest 成对声明，且 mount 真的走面板 RPC。
 * 不启动浏览器：用一个最小的 ctx 桩验证调用面。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AUTHORIZATION_PANEL } from '../src/index.ts';
import client from '../webui/client.js';
import { PACKAGE_DIR } from './helpers/world.ts';

test('授权面板客户端与 manifest 成对：panels 声明、webUiClient 指向真实产物、files 带上它', () => {
  const panel = client.panels[AUTHORIZATION_PANEL];
  assert.ok(panel, '客户端必须提供授权面板');
  assert.equal(typeof panel.mount, 'function');

  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    cortico: { webUiClient?: string };
    files: string[];
  };
  assert.equal(manifest.cortico.webUiClient, 'webui/client.js');
  assert.ok(manifest.files.includes('webui'), 'files 必须带上浏览器端产物');
  const source = readFileSync(join(PACKAGE_DIR, 'webui', 'client.js'), 'utf8');
  assert.ok(source.length > 0);
  assert.doesNotMatch(source, /^\s*import\s/m, '预构建产物必须自包含');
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
  assert.deepEqual(calls.sort(), ['grants', 'modules', 'pending', 'state', 'tools']);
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
  assert.equal(details.length, 2, '结果正文与错误各一个可展开块');
});
