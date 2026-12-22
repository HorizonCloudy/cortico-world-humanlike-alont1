/**
 * 节点编辑面板 RPC 与浏览器端节点画布（#64 / 18b）。
 *
 * 断言只看面板回执、磁盘上的真实文件与挂载后的 DOM 桩：
 * - 条件树 / 状态机 / UI 布局与表单视图共用同一份草稿与保存通道；
 * - 预览不落盘，非法图保存被整批拒绝；
 * - 乐观并发：旧哈希的保存不覆盖；
 * - 视图切换不丢未保存改动；布局状态只进 ctx.memo。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { packContentHash } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import type { HumanlikeWorkshopWorld } from '../src/index.ts';
import bundle from '../webui/client.js';
import { harness } from './helpers/harness.ts';
import type { Harness } from './helpers/harness.ts';
import { writeDraft } from './helpers/draft.ts';
import { flush, makePanelContext } from './helpers/panel-ctx.ts';

type Rpc = (method: string, args?: unknown[]) => Promise<unknown>;

interface RpcFailure {
  ok: false;
  code: string;
  reason: string;
  currentHash?: string;
  issues?: Array<{ code: string; message: string }>;
  problems?: Array<{ code: string; reason: string }>;
}

const rpc = (world: HumanlikeWorkshopWorld): Rpc => {
  const decl = world.webUi();
  const invoke = decl.invoke;
  assert.ok(invoke, 'webUi 必须声明 invoke');
  return (method, args = []) => invoke.call(decl, 'editor', method, args);
};

/** 递归读目录里的全部文件，路径用 / 分隔。 */
function filesIn(dir: string, prefix = ''): PackFile[] {
  const out: PackFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesIn(full, rel));
    else out.push({ path: rel, text: readFileSync(full, 'utf8') });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const MODULE = 'modules/m1/module.yaml';

/** 一份同时含条件树、状态机与 UI 布局的合法草稿。 */
function nodeDraftFiles(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: node-pack',
        "version: '0.1.0'",
        'schemaVersion: 1',
        'hostApi: 6',
        'modules: [modules/m1/module.yaml]',
        '',
      ].join('\n'),
    },
    {
      path: MODULE,
      text: [
        '# 保留的注释',
        'id: m1',
        'when: [always] # 行内注释',
        'unless: []',
        'inject: [turn_event]',
        'prompt: modules/m1/prompt.md',
        'state:',
        '  - name: mood',
        '    type: enum',
        '    default: calm',
        '    values: [calm, tired]',
        'machine:',
        '  id: bond',
        '  initial: a',
        '  states: [a, b]',
        '  transitions:',
        '    - id: ab',
        '      from: a',
        '      to: b',
        '      when: always',
        '      actions:',
        '        - { type: set, state: mood, value: tired }',
        'uiView:',
        '  title: 面板',
        '  root:',
        '    type: page',
        '    title: 首页',
        '    children:',
        '      - { type: text, text: 你好 }',
        'rules:',
        '  - id: r1',
        '    when: { any: [always, { state: mood, op: eq, value: calm }] }',
        '    actions:',
        '      - { type: set, state: mood, value: tired }',
        'tools:',
        '  - id: touch',
        '    implementation: builtin.clock_now',
        '    permissions: [session.read.clock, state.write.m1, prompt.inject.m1]',
        '',
      ].join('\n'),
    },
    { path: 'modules/m1/prompt.md', text: '节点编辑器模块。\n' },
  ];
}

const moduleText = (h: Harness): string => readFileSync(join(h.draftsRoot, 'alpha', MODULE), 'utf8');

async function seeded(t: TestContext): Promise<Harness> {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'alpha', nodeDraftFiles());
  return h;
}

const structure = (
  read: {
    nodeModel: {
      files: Array<{ structures: Array<{ role: string; fields: Array<{ key: string; value?: unknown }> }> }>;
    };
  },
  role: string,
) => {
  const found = read.nodeModel.files[0]?.structures.find((node) => node.role === role);
  assert.ok(found, `应有 role=${role} 的结构`);
  return found;
};

/* ── 读取 ─────────────────────────────────────────────────────── */

test('读草稿：节点模型与表单模型一起返回，三类结构都在', async (t) => {
  const h = await seeded(t);
  const read = (await rpc(h.world)('read', [{ name: 'alpha' }])) as {
    ok: true;
    hash: string;
    issues: unknown[];
    model: { sections: unknown[] };
    nodeModel: { files: Array<{ file: string; structures: Array<{ role: string }> }> };
  };
  assert.equal(read.ok, true);
  assert.deepEqual(read.issues, []);
  assert.ok(read.model.sections.length > 0);
  assert.equal(read.nodeModel.files[0]?.file, MODULE);
  const roles = read.nodeModel.files[0]?.structures.map((node) => node.role) ?? [];
  for (const role of ['all', 'machine', 'view', 'any']) {
    assert.ok(roles.includes(role), `节点结构应含 ${role}，现有：${roles.join(',')}`);
  }

  // model 方法给同一份节点模型。
  const model = (await rpc(h.world)('model', [{ name: 'alpha' }])) as {
    ok: true;
    hash: string;
    nodeModel: unknown;
  };
  assert.equal(model.hash, read.hash);
  assert.deepEqual(model.nodeModel, read.nodeModel);
});

/* ── 单条校验 ─────────────────────────────────────────────────── */

test('validateNode：合法改动通过，坏迁移目标带共享校验码', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);

  const good = await call('validateNode', [
    { name: 'alpha', edit: { file: MODULE, path: ['machine', 'initial'], op: 'set', value: 'b' } },
  ]);
  assert.deepEqual(good, { ok: true });

  const bad = (await call('validateNode', [
    { name: 'alpha', edit: { file: MODULE, path: ['machine', 'transitions', 0, 'to'], op: 'set', value: 'zzz' } },
  ])) as RpcFailure;
  assert.equal(bad.ok, false);
  assert.match(bad.code, /^E_/);
  assert.equal(bad.code === 'E_EDITOR_ARG', false);
});

/* ── 预览不落盘 ───────────────────────────────────────────────── */

test('预览：节点改动只在内存，返回新节点树，磁盘一字不动', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);
  const before = filesIn(h.draftsRoot);

  const preview = (await call('preview', [
    {
      name: 'alpha',
      nodeEdits: [{ file: MODULE, path: ['machine', 'initial'], op: 'set', value: 'b' }],
    },
  ])) as {
    ok: boolean;
    problems: unknown[];
    issues: unknown[];
    changed: PackFile[];
    nodeModel: { files: Array<{ structures: Array<{ role: string; fields: Array<{ key: string; value?: unknown }> }> }> };
  };
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.problems, []);
  assert.deepEqual(preview.issues, []);
  assert.equal(preview.changed.length, 1);
  assert.match(preview.changed[0]?.text ?? '', /initial: b/);
  const machine = structure(preview, 'machine');
  assert.equal(machine.fields.find((field) => field.key === 'initial')?.value, 'b');

  assert.deepEqual(filesIn(h.draftsRoot), before);
});

/* ── 保存 ─────────────────────────────────────────────────────── */

test('保存节点改动：原子写入，注释与未知结构保留，哈希与磁盘一致', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string };

  const saved = (await call('save', [
    {
      name: 'alpha',
      nodeEdits: [
        { file: MODULE, path: ['uiView', 'root', 'children', 0, 'text'], op: 'set', value: '再见' },
      ],
      expectedHash: read.hash,
    },
  ])) as { ok: true; hash: string };
  assert.equal(saved.ok, true);

  const text = moduleText(h);
  assert.match(text, /# 保留的注释/);
  assert.match(text, /# 行内注释/);
  assert.match(text, /再见/);
  assert.equal(saved.hash, packContentHash(filesIn(join(h.draftsRoot, 'alpha'))));
});

test('保存非法图：共享校验器不通过就整批拒绝，磁盘不动', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string };
  const before = filesIn(h.draftsRoot);

  const result = (await call('save', [
    {
      name: 'alpha',
      nodeEdits: [
        { file: MODULE, path: ['machine', 'transitions', 0, 'to'], op: 'set', value: 'zzz' },
      ],
      expectedHash: read.hash,
    },
  ])) as RpcFailure;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_BUNDLE_PACK');
  assert.ok((result.issues ?? []).length > 0);
  assert.deepEqual(filesIn(h.draftsRoot), before);
});

test('并发保存：同一读时哈希提交两次，恰好一次成功，冲突带当前哈希', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string };

  const results = (await Promise.all([
    call('save', [
      {
        name: 'alpha',
        nodeEdits: [{ file: MODULE, path: ['machine', 'initial'], op: 'set', value: 'b' }],
        expectedHash: read.hash,
      },
    ]),
    call('save', [
      {
        name: 'alpha',
        nodeEdits: [{ file: MODULE, path: ['uiView', 'title'], op: 'set', value: '另一个面板' }],
        expectedHash: read.hash,
      },
    ]),
  ])) as Array<{ ok: boolean; code?: string; currentHash?: string }>;

  assert.equal(results.filter((item) => item.ok).length, 1);
  const conflict = results.find((item) => !item.ok);
  assert.ok(conflict);
  assert.equal(conflict.code, 'E_EDITOR_CONFLICT');
  assert.match(conflict.currentHash ?? '', /^[0-9a-f]{64}$/);
});

test('表单与节点同一批：先表单后节点，两种改动都落盘', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string };

  const saved = (await call('save', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', key: 'version', value: '0.2.0' }],
      nodeEdits: [{ file: MODULE, path: ['uiView', 'title'], op: 'set', value: '新面板' }],
      expectedHash: read.hash,
    },
  ])) as { ok: true; hash: string };
  assert.equal(saved.ok, true);
  assert.match(readFileSync(join(h.draftsRoot, 'alpha', 'playbook.yaml'), 'utf8'), /0\.2\.0/);
  assert.match(moduleText(h), /新面板/);
});

/* ── 边界 ─────────────────────────────────────────────────────── */

test('节点改动边界：非模块文件带 E_NODE_PATH，条数与操作形状自设上限', async (t) => {
  const h = await seeded(t);
  const call = rpc(h.world);
  const read = (await call('read', [{ name: 'alpha' }])) as { ok: true; hash: string };

  const wrongFile = (await call('save', [
    {
      name: 'alpha',
      nodeEdits: [{ file: 'playbook.yaml', path: ['id'], op: 'set', value: 'x' }],
      expectedHash: read.hash,
    },
  ])) as RpcFailure;
  assert.equal(wrongFile.code, 'E_NODE_PATH');

  const tooMany = (await call('save', [
    {
      name: 'alpha',
      nodeEdits: Array.from({ length: 201 }, () => ({
        file: MODULE,
        path: ['machine', 'initial'],
        op: 'set',
        value: 'a',
      })),
      expectedHash: read.hash,
    },
  ])) as RpcFailure;
  assert.equal(tooMany.code, 'E_EDITOR_LIMIT');

  const badOp = (await call('save', [
    {
      name: 'alpha',
      nodeEdits: [{ file: MODULE, path: ['machine'], op: 'nope', value: 1 }],
      expectedHash: read.hash,
    },
  ])) as RpcFailure;
  assert.equal(badOp.code, 'E_EDITOR_ARG');
});

/* ── 浏览器端节点画布 ─────────────────────────────────────────── */

const HASH = 'a'.repeat(64);

const FORM_MODEL = {
  sections: [
    {
      file: 'playbook.yaml',
      kind: 'root',
      label: '包根清单（playbook.yaml）',
      description: '包的身份、结构与元信息。',
      groups: [
        {
          id: 'structure',
          label: '结构与引用',
          fields: [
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
      ],
      uncovered: [],
    },
  ],
};

const NODE_MODEL = {
  files: [
    {
      file: 'modules/a/module.yaml',
      structures: [
        {
          id: 'modules/a/module.yaml#["when"]',
          file: 'modules/a/module.yaml',
          kind: 'condition',
          role: 'all',
          label: '全部满足（列表，1 项）',
          path: ['when'],
          fields: [],
          children: [
            {
              id: 'modules/a/module.yaml#["when",0]',
              file: 'modules/a/module.yaml',
              kind: 'condition',
              role: 'token',
              label: '触发词：always',
              path: ['when', 0],
              fields: [{ key: 'token', label: '触发词', path: [], type: 'text', value: 'always' }],
              children: [],
              actions: [
                {
                  id: 'add-token',
                  label: '添加触发词',
                  edit: {
                    file: 'modules/a/module.yaml',
                    path: ['when', 1],
                    op: 'insert',
                    value: 'direct_request',
                  },
                },
              ],
            },
          ],
          actions: [],
        },
      ],
    },
  ],
};

test('节点画布：渲染节点树、字段改动与结构动作都进 nodeEdits，切视图不丢改动', async () => {
  const invocations: Array<{ method: string; args: unknown[] | undefined }> = [];
  const ctx = makePanelContext({
    invoke: (method, args) => {
      invocations.push({ method, args });
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'read') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          files: [{ path: 'playbook.yaml', bytes: 12 }],
          issues: [],
          model: FORM_MODEL,
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'validateNode') return { ok: true };
      if (method === 'preview') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          problems: [],
          issues: [],
          changed: [],
          nodeModel: NODE_MODEL,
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

  // 表单视图：改列表字段。
  const formTextarea = ctx.root.find((element) => element.tag === 'textarea');
  assert.ok(formTextarea, '表单列表字段应有 textarea');
  formTextarea.onInput?.('modules/b/module.yaml');

  // 切到节点视图：节点树渲染出来。
  const nodeTab = ctx.root.find((element) => element.label === '节点视图');
  assert.ok(nodeTab);
  await nodeTab.onClick?.();
  await flush();
  assert.match(ctx.root.text, /全部满足/);
  assert.match(ctx.root.text, /触发词：always/);
  assert.equal(ctx.memoStore.get('editor.view'), 'node');

  // 字段改动：防抖后走 validateNode，并记进 nodeEdits。
  const tokenInput = ctx.root.find((element) => element.tag === 'input');
  assert.ok(tokenInput, '节点字段应有 input');
  tokenInput.onInput?.('quoted_only');
  await new Promise((resolve) => setTimeout(resolve, 220));
  await flush();
  assert.equal(invocations.some((item) => item.method === 'validateNode'), true);

  // 结构动作：直接发一条共享包预先算好的改动，并经预览刷新节点树。
  const addToken = ctx.root.find((element) => element.label === '添加触发词');
  assert.ok(addToken);
  await addToken.onClick?.();
  await flush();
  const previewCall = invocations.find((item) => item.method === 'preview');
  assert.ok(previewCall);
  const nodeEdits = (previewCall.args?.[0] as { nodeEdits?: unknown[] }).nodeEdits ?? [];
  assert.equal(nodeEdits.length, 2, '字段改动与结构动作都在同一份 nodeEdits 里');

  // 折叠状态只进 memo。
  const collapse = ctx.root.find((element) => element.label === '收起');
  assert.ok(collapse);
  await collapse.onClick?.();
  assert.equal(
    [...ctx.memoStore.keys()].some((key) => key.startsWith('editor.collapsed.')),
    true,
  );

  // 切回表单视图：未保存的表单改动还在（不因切换而丢）。
  const formTab = ctx.root.find((element) => element.label === '表单视图');
  assert.ok(formTab);
  await formTab.onClick?.();
  await flush();
  const textareaAgain = ctx.root.find((element) => element.tag === 'textarea');
  assert.ok(textareaAgain);
  assert.equal(textareaAgain.value, 'modules/b/module.yaml');

  // 保存：表单与节点改动走同一条通道，一起提交。
  const save = ctx.root.find((element) => element.label === '保存');
  assert.ok(save);
  await save.onClick?.();
  await flush();
  const saveCall = invocations.find((item) => item.method === 'save');
  assert.ok(saveCall);
  const payload = saveCall.args?.[0] as {
    edits: unknown[];
    nodeEdits: unknown[];
    expectedHash: string;
  };
  assert.equal(payload.edits.length, 1);
  assert.equal(payload.nodeEdits.length, 2);
  assert.equal(payload.expectedHash, HASH);

  // 离开守卫在有未保存改动时给提示。
  assert.match(ctx.guards[0]?.() ?? '', /未保存改动/);
});

test('节点画布：没有节点结构时给说明，不报错', async () => {
  const ctx = makePanelContext({
    invoke: (method) => {
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'read') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          files: [],
          issues: [],
          model: { sections: [] },
          nodeModel: { files: [] },
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const nodeTab = ctx.root.find((element) => element.label === '节点视图');
  assert.ok(nodeTab);
  await nodeTab.onClick?.();
  await flush();
  assert.match(ctx.root.text, /没有节点结构/);
});


/* ── 改动顺序与切草稿拦截（审查 H37 / H38） ──────────────────── */

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 220));
  await flush();
};

function editorCtx(invocations: Array<{ method: string; args: unknown[] | undefined }>, drafts: string[]) {
  return makePanelContext({
    invoke: (method, args) => {
      invocations.push({ method, args });
      if (method === 'drafts') {
        return { ok: true, drafts: drafts.map((name) => ({ name })), skipped: [] };
      }
      if (method === 'read') {
        const name = (args?.[0] as { name: string }).name;
        return {
          ok: true,
          name,
          hash: HASH,
          files: [{ path: 'playbook.yaml', bytes: 12 }],
          issues: [],
          model: FORM_MODEL,
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'validateNode') return { ok: true };
      if (method === 'preview') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          problems: [],
          issues: [],
          changed: [],
          nodeModel: NODE_MODEL,
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
}

test('节点字段输入→清空→再输入：同一字段只留最后一条 set（审查 H37）', async () => {
  const invocations: Array<{ method: string; args: unknown[] | undefined }> = [];
  const ctx = editorCtx(invocations, ['alpha']);
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const nodeTab = ctx.root.find((element) => element.label === '节点视图');
  assert.ok(nodeTab);
  await nodeTab.onClick?.();
  await flush();
  const input = ctx.root.find((element) => element.tag === 'input');
  assert.ok(input);
  input.onInput?.('quoted_only');
  await settle();
  input.onInput?.('');
  await settle();
  input.onInput?.('direct_request');
  await settle();

  const preview = ctx.root.find((element) => element.label === '预览（不落盘）');
  assert.ok(preview);
  await preview.onClick?.();
  await flush();
  const call = [...invocations].reverse().find((item) => item.method === 'preview');
  assert.ok(call);
  const edits = (call.args?.[0] as { nodeEdits?: Array<{ op: string; file: string; path: unknown; value?: unknown }> })
    .nodeEdits ?? [];
  assert.ok(edits.length > 0, '应当有节点改动');
  const last = edits[edits.length - 1];
  assert.equal(last.op, 'set');
  assert.equal(last.value, 'direct_request');
  const samePath = edits.filter(
    (edit) => edit.file === last.file && JSON.stringify(edit.path) === JSON.stringify(last.path),
  );
  assert.equal(samePath.length, 1, `同一字段只该留一条改动：${JSON.stringify(edits)}`);
});

test('切草稿与刷新先问一句：取消不丢未保存改动（审查 H38）', async () => {
  const invocations: Array<{ method: string; args: unknown[] | undefined }> = [];
  const ctx = editorCtx(invocations, ['alpha', 'beta']);
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const textarea = ctx.root.find((element) => element.tag === 'textarea');
  assert.ok(textarea);
  textarea.onInput?.('modules/b/module.yaml');
  const select = ctx.root.find((element) => element.tag === 'select');
  assert.ok(select);
  assert.equal(select.value, 'alpha');

  const globals = globalThis as unknown as { confirm?: (message: string) => boolean };
  const original = globals.confirm;
  try {
    globals.confirm = () => false;
    // 浏览器先改 value 再触发 change：桩也照这个顺序来。
    select.value = 'beta';
    select.onChange?.('beta');
    await flush();
    assert.equal(select.value, 'alpha', '取消后下拉框拨回当前草稿');
    assert.match(ctx.guards[0]?.() ?? '', /未保存改动/, '取消后改动还在');
    const refresh = ctx.root.find((element) => element.label === '刷新草稿');
    assert.ok(refresh);
    await refresh.onClick?.();
    await flush();
    assert.equal(select.value, 'alpha', '刷新取消后仍留在当前草稿');
    assert.match(ctx.guards[0]?.() ?? '', /未保存改动/, '刷新取消后改动还在');

    globals.confirm = () => true;
    select.value = 'beta';
    select.onChange?.('beta');
    await flush();
    assert.equal(select.value, 'beta');
    assert.equal(ctx.guards[0]?.() ?? null, null, '同意后才清改动');
  } finally {
    globals.confirm = original;
  }
});

test('刷新草稿不跳回第一个：当前草稿还在列表里就留在它上面', async () => {
  const invocations: Array<{ method: string; args: unknown[] | undefined }> = [];
  const ctx = editorCtx(invocations, ['alpha', 'beta']);
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const select = ctx.root.find((element) => element.tag === 'select');
  assert.ok(select);
  select.value = 'beta';
  select.onChange?.('beta');
  await flush();
  const refresh = ctx.root.find((element) => element.label === '刷新草稿');
  assert.ok(refresh);
  await refresh.onClick?.();
  await flush();
  assert.equal(select.value, 'beta', '刷新后仍在 beta');
});

/* ── 乐观并发与跨草稿回执（审查 M69 / M70 / M79）───────────────── */

test('节点结构动作不采纳预览回的磁盘哈希：保存仍带读时哈希（审查 M69）', async () => {
  const invocations: Array<{ method: string; args: unknown[] | undefined }> = [];
  const diskHash = 'b'.repeat(64);
  const ctx = makePanelContext({
    invoke: (method, args) => {
      invocations.push({ method, args });
      if (method === 'drafts') return { ok: true, drafts: [{ name: 'alpha' }], skipped: [] };
      if (method === 'read') {
        return {
          ok: true,
          name: 'alpha',
          hash: HASH,
          files: [{ path: 'playbook.yaml', bytes: 12 }],
          issues: [],
          model: FORM_MODEL,
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'validateNode') return { ok: true };
      if (method === 'preview') {
        // 另一个进程已经改过草稿：预览回的是当前磁盘哈希，不是读时哈希。
        return {
          ok: true,
          name: 'alpha',
          hash: diskHash,
          problems: [],
          issues: [],
          changed: [],
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'save') {
        return { ok: false, code: 'E_EDITOR_CONFLICT', reason: '草稿在读取之后被修改', currentHash: diskHash };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const nodeTab = ctx.root.find((element) => element.label === '节点视图');
  assert.ok(nodeTab);
  await nodeTab.onClick?.();
  await flush();
  const addToken = ctx.root.find((element) => element.label === '添加触发词');
  assert.ok(addToken);
  await addToken.onClick?.();
  await flush();
  const save = ctx.root.find((element) => element.label === '保存');
  assert.ok(save);
  await save.onClick?.();
  await flush();
  const saveCall = invocations.find((item) => item.method === 'save');
  assert.ok(saveCall);
  assert.equal(
    (saveCall.args?.[0] as { expectedHash: string }).expectedHash,
    HASH,
    'expectedHash 必须是读时哈希，否则并发冲突检查被抹掉',
  );
});

test('换草稿后旧草稿的预览回执不画到新草稿上（审查 M70）', async () => {
  let releaseAlpha: ((value: unknown) => void) | undefined;
  const ctx = makePanelContext({
    invoke: (method, args) => {
      if (method === 'drafts') {
        return { ok: true, drafts: [{ name: 'alpha' }, { name: 'beta' }], skipped: [] };
      }
      if (method === 'read') {
        const name = (args?.[0] as { name: string }).name;
        return {
          ok: true,
          name,
          hash: HASH,
          files: [{ path: 'playbook.yaml', bytes: 12 }],
          issues: [],
          model: FORM_MODEL,
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'validateNode') return { ok: true };
      if (method === 'preview') {
        const name = (args?.[0] as { name: string }).name;
        if (name === 'alpha') {
          return new Promise((resolve) => {
            releaseAlpha = resolve;
          });
        }
        return { ok: true, name, hash: HASH, problems: [], issues: [], changed: [], nodeModel: NODE_MODEL };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const previewButton = ctx.root.find((element) => element.label === '预览（不落盘）');
  assert.ok(previewButton);
  await previewButton.onClick?.();
  await flush();
  assert.ok(releaseAlpha, 'alpha 的预览应还在途中');
  const select = ctx.root.find((element) => element.tag === 'select');
  assert.ok(select);
  select.value = 'beta';
  select.onChange?.('beta');
  await flush();
  assert.equal(select.value, 'beta');
  releaseAlpha({
    ok: true,
    name: 'alpha',
    hash: HASH,
    problems: [],
    issues: [],
    changed: [{ path: 'playbook.yaml', text: 'ALPHA-PREVIEW' }],
    nodeModel: NODE_MODEL,
  });
  await flush();
  assert.equal(ctx.root.text.includes('ALPHA-PREVIEW'), false, '旧草稿的预览不能画到新草稿上');
});

test('打开草稿失败时下拉拨回当前草稿；目录空了清掉旧改动（审查 M79）', async () => {
  let drafts = ['alpha', 'beta'];
  const invocations: Array<{ method: string; args: unknown[] | undefined }> = [];
  const ctx = makePanelContext({
    invoke: (method, args) => {
      invocations.push({ method, args });
      if (method === 'drafts') {
        return { ok: true, drafts: drafts.map((name) => ({ name })), skipped: [] };
      }
      if (method === 'read') {
        const name = (args?.[0] as { name: string }).name;
        if (name === 'beta') return { ok: false, code: 'E_DRAFT_READ', reason: 'beta 读不出来' };
        return {
          ok: true,
          name,
          hash: HASH,
          files: [{ path: 'playbook.yaml', bytes: 12 }],
          issues: [],
          model: FORM_MODEL,
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'validateNode') return { ok: true };
      if (method === 'save') return { ok: true, hash: HASH };
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const textarea = ctx.root.find((element) => element.tag === 'textarea');
  assert.ok(textarea);
  textarea.onInput?.('modules/b/module.yaml');
  const select = ctx.root.find((element) => element.tag === 'select');
  assert.ok(select);
  select.value = 'beta';
  select.onChange?.('beta');
  await flush();
  assert.equal(select.value, 'alpha', '读失败后下拉要拨回当前草稿');

  drafts = [];
  const refresh = ctx.root.find((element) => element.label === '刷新草稿');
  assert.ok(refresh);
  await refresh.onClick?.();
  await flush();
  assert.equal(select.value, '', '目录空了就不留旧草稿名');
  const before = invocations.filter((item) => item.method === 'save').length;
  const save = ctx.root.find((element) => element.label === '保存');
  assert.ok(save);
  await save.onClick?.();
  await flush();
  assert.equal(invocations.filter((item) => item.method === 'save').length, before, '没有草稿就不该发保存');
  assert.match(ctx.root.text, /先选择一个草稿/);
});

test('预览与节点同步遇到结构化失败要报错，不能说「可保存」（审查 M63 / M64）', async () => {
  const failure = { ok: false, code: 'E_EDITOR_DISABLED', reason: '工坊当前未启用' };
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
          model: FORM_MODEL,
          nodeModel: NODE_MODEL,
        };
      }
      if (method === 'validateNode') return { ok: true };
      if (method === 'preview') return failure;
      throw new Error(`unexpected ${method}`);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const previewButton = ctx.root.find((element) => element.label === '预览（不落盘）');
  assert.ok(previewButton);
  await previewButton.onClick?.();
  await flush();
  assert.match(ctx.root.text, /工坊当前未启用/);
  assert.equal(ctx.root.text.includes('校验通过，可保存'), false, '结构化失败不能报成可保存');

  const nodeTab = ctx.root.find((element) => element.label === '节点视图');
  assert.ok(nodeTab);
  await nodeTab.onClick?.();
  await flush();
  const addToken = ctx.root.find((element) => element.label === '添加触发词');
  assert.ok(addToken);
  await addToken.onClick?.();
  await flush();
  assert.equal(ctx.root.text.includes('节点改动已预览'), false, '节点同步失败不能报成已预览');
});

test('节点字段切页后显示未保存的值；输入有变化立即作废旧预览', async () => {
  const ctx = editorCtx([], ['alpha']);
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const click = async (label: string) => {
    await ctx.root.find((el) => el.label === label)!.onClick?.();
    await flush();
  };
  const token = () => ctx.root.find((el) => el.getAttribute('aria-label') === '触发词')!;
  await click('节点视图');
  await click('预览（不落盘）');
  assert.match(ctx.root.text, /预览：校验通过/);
  token().onInput?.('quoted_only');
  assert.doesNotMatch(ctx.root.text, /预览：校验通过/);
  await click('表单视图');
  await click('节点视图');
  assert.equal(token().value, 'quoted_only');
});

test('读草稿与预览乱序返回：迟到的失败不能改下拉或覆盖新草稿', async () => {
  let failRead!: (error: Error) => void;
  let failPreview!: (error: Error) => void;
  const ctx = makePanelContext({
    invoke: (method, args) => {
      if (method === 'drafts') return { ok: true, drafts: ['a', 'b', 'c'] };
      const name = (args?.[0] as { name: string }).name;
      if (method === 'read' && name === 'b') return new Promise((_, reject) => { failRead = reject; });
      if (method === 'read') return { ok: true, name, hash: HASH, model: FORM_MODEL, nodeModel: NODE_MODEL };
      if (method === 'preview') return new Promise((_, reject) => { failPreview = reject; });
      throw new Error(method);
    },
  });
  await bundle.panels['editor']?.mount(ctx);
  await flush();
  const select = ctx.root.find((el) => el.getAttribute('aria-label') === '选择草稿')!;
  await ctx.root.find((el) => el.label === '预览（不落盘）')!.onClick?.();
  select.onChange?.('b');
  select.onChange?.('c');
  await flush();
  failRead(new Error('过期读取'));
  failPreview(new Error('过期预览'));
  await flush();
  assert.equal(select.value, 'c');
  assert.match(ctx.root.text, /已读取 c/);
  assert.doesNotMatch(ctx.root.text, /过期/);
});
