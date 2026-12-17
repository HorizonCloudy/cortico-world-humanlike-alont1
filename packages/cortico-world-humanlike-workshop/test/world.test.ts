import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome } from 'cortico/core/types.ts';
import {
  BUILTIN_IMPLEMENTATIONS,
  WORLD_API,
  minimalPackFiles,
  validatePack,
} from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  HUMANLIKE_WORKSHOP,
  HumanlikeWorkshopWorld,
  TEMPLATE_KINDS,
  TOOL_SCHEMA,
  TOOL_TEMPLATE,
  TOOL_VALIDATE,
  WORKSHOP_IMPLEMENTATIONS,
  readDraft,
  resolveDraftsRoot,
  templateFiles,
} from '../src/index.ts';
import { makeFakeHost, noopLogger } from './helpers/fake-host.ts';
import { tempDir, writeDraft } from './helpers/draft.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Harness {
  readonly world: HumanlikeWorkshopWorld;
  readonly dataDir: string;
  readonly draftsRoot: string;
}

interface HarnessOptions {
  enabled?: boolean;
  draftsRoot?: string;
}

async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const dataDir = tempDir('humanlike-workshop-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const world = new HumanlikeWorkshopWorld({
    cfg: { enabled: options.enabled ?? true, draftsRoot: options.draftsRoot ?? '' },
    dataDir,
  });
  t.after(async () => {
    await world.stop();
  });
  await world.start(makeFakeHost());
  return { world, dataDir, draftsRoot: join(dataDir, 'humanlike-workshop', 'drafts') };
}

const callContext = (overrides: Partial<ToolCallContext> = {}): ToolCallContext => ({
  role: 'sess-1',
  log: noopLogger,
  ...overrides,
});

function tool(world: HumanlikeWorkshopWorld, name: string): ToolDef {
  const found = world.tools().find((item) => item.name === name);
  assert.ok(found, `工具 ${name} 不存在`);
  return found;
}

async function call(
  world: HumanlikeWorkshopWorld,
  name: string,
  args: Record<string, unknown> = {},
  ctx: ToolCallContext = callContext(),
): Promise<string | ToolOutcome> {
  return tool(world, name).handler(args, ctx);
}

const textOf = (outcome: string | ToolOutcome): string =>
  typeof outcome === 'string' ? outcome : outcome.text;
const isFailed = (outcome: string | ToolOutcome): boolean =>
  typeof outcome !== 'string' && outcome.failed === true;

/** 共享夹具：一份同时触发多种错误的包，两条调用路径都用它。 */
function sharedFixture(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: Bad ID',
        "version: 'nope'",
        'schemaVersion: 9',
        'hostApi: 7',
        'modules: [modules/lookup/module.yaml, modules/gone/module.yaml]',
        '',
      ].join('\n'),
    },
    {
      path: 'modules/lookup/module.yaml',
      text: [
        'id: Lookup',
        'when: [not_a_trigger]',
        'inject: []',
        'prompt: modules/lookup/missing.md',
        'tools:',
        '  - id: dup',
        '    implementation: missing.impl',
        '    permissions: []',
        '  - id: dup',
        '    implementation: builtin.local_dictionary',
        '    permissions: []',
        '',
      ].join('\n'),
    },
  ];
}

test('定义与 describe.json 一致：只声明三个工具，不含 preview / export / import', () => {
  const raw = readFileSync(join(PACKAGE_DIR, 'describe.json'), 'utf8');
  const onDisk = JSON.parse(raw) as { tools: unknown; events: unknown };
  assert.deepEqual(onDisk.tools, JSON.parse(JSON.stringify(HUMANLIKE_WORKSHOP.describe?.tools)));
  assert.deepEqual(onDisk.events, JSON.parse(JSON.stringify(HUMANLIKE_WORKSHOP.describe?.events)));

  const names = (HUMANLIKE_WORKSHOP.describe?.tools ?? []).map((item) => item.name);
  assert.deepEqual(names, [TOOL_SCHEMA, TOOL_TEMPLATE, TOOL_VALIDATE]);
  for (const absent of ['workshop_preview', 'workshop_export', 'workshop_import']) {
    assert.doesNotMatch(raw, new RegExp(absent), `${absent} 还没实现，不应出现在 describe`);
  }
  assert.equal(HUMANLIKE_WORKSHOP.id, 'humanlike-workshop');
  assert.equal(HUMANLIKE_WORKSHOP.label, '人味工坊');
});

test('三个工具都能在假宿主上跑', async (t) => {
  const h = await harness(t);

  const schema = textOf(await call(h.world, TOOL_SCHEMA));
  assert.match(schema, new RegExp(`World API：${WORLD_API}`));
  assert.match(schema, /always/);
  assert.match(schema, /static_prefix/);
  assert.match(schema, /E_PATH_ESCAPE/);

  const template = textOf(await call(h.world, TOOL_TEMPLATE, { kind: 'minimal' }));
  assert.match(template, /playbook\.yaml/);

  const outcome = await call(h.world, TOOL_VALIDATE, { files: minimalPackFiles() });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /通过/);
});

test('三个工具统一返回 ToolOutcome 对象', async (t) => {
  const h = await harness(t);
  const cases: Array<[string, Record<string, unknown>]> = [
    [TOOL_SCHEMA, {}],
    [TOOL_TEMPLATE, { kind: 'family' }],
    [TOOL_VALIDATE, { files: minimalPackFiles() }],
  ];
  for (const [name, args] of cases) {
    const outcome = await call(h.world, name, args);
    assert.equal(typeof outcome, 'object', `${name} 应返回 ToolOutcome`);
    assert.equal(typeof (outcome as ToolOutcome).text, 'string', `${name} 应有 text`);
  }

  const badTemplate = await call(h.world, TOOL_TEMPLATE, { kind: 'nope' });
  assert.ok(isFailed(badTemplate));
  assert.equal(typeof (badTemplate as ToolOutcome).text, 'string');
});

test('两种模板都能被共享校验器通过', () => {
  for (const kind of TEMPLATE_KINDS) {
    const result = validatePack({ files: templateFiles(kind) }, { implementations: WORKSHOP_IMPLEMENTATIONS });
    assert.equal(result.ok, true, `${kind}: ${result.ok ? '' : JSON.stringify(result.issues)}`);
  }
});

test('工坊实现表与共享 implementation 表全等', () => {
  assert.deepEqual(
    [...WORKSHOP_IMPLEMENTATIONS.entries()],
    [...BUILTIN_IMPLEMENTATIONS.entries()],
  );
});

test('validate 的错误带文件与字段', async (t) => {
  const h = await harness(t);
  const files = minimalPackFiles().filter((file) => file.path !== 'modules/lookup/prompt.md');

  const outcome = await call(h.world, TOOL_VALIDATE, { files });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /\[E_REF_MISSING\]/);
  assert.match(text, /modules\/lookup\/module\.yaml/);
  assert.match(text, /prompt/);
});

test('validate 包装层不丢 code/file/field：与共享校验器逐条对照', async (t) => {
  const h = await harness(t);
  const files = sharedFixture();

  const direct = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(direct.ok, false);
  if (direct.ok) return;

  const outcome = await call(h.world, TOOL_VALIDATE, { files });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);

  const codes = [...text.matchAll(/\[(E_[A-Z_]+)\]/g)].map((match) => match[1]);
  assert.deepEqual(codes, direct.issues.map((issue) => issue.code));
  for (const issue of direct.issues) {
    if (issue.file !== undefined) assert.ok(text.includes(issue.file), `缺文件：${issue.file}`);
    if (issue.field !== undefined) assert.ok(text.includes(issue.field), `缺字段：${issue.field}`);
  }
});

test('路径守卫拒绝 ../ 与包外引用', async (t) => {
  const h = await harness(t);

  const escape = await call(h.world, TOOL_VALIDATE, { draft: '../outside' });
  assert.ok(isFailed(escape));
  assert.match(textOf(escape), /越出草稿根/);

  const outsideRef = await call(h.world, TOOL_VALIDATE, {
    files: [
      { path: '../escape.yaml', text: 'x: 1\n' },
      { path: '/abs.yaml', text: 'x: 1\n' },
    ],
  });
  assert.ok(isFailed(outsideRef));
  assert.match(textOf(outsideRef), /E_PATH_ESCAPE/);
  assert.match(textOf(outsideRef), /E_PATH_ABSOLUTE/);
});

test('路径守卫拒绝符号链接越界', async (t) => {
  const h = await harness(t);
  const outside = tempDir('humanlike-workshop-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.yaml'), 'id: secret\n');
  mkdirSync(h.draftsRoot, { recursive: true });
  try {
    symlinkSync(outside, join(h.draftsRoot, 'sneaky'), 'junction');
  } catch (error) {
    t.skip(`本机不能创建目录联接：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const outcome = await call(h.world, TOOL_VALIDATE, { draft: 'sneaky' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_DRAFT_PATH\]/);
  assert.match(textOf(outcome), /草稿根之外/);
  assert.doesNotMatch(textOf(outcome), /secret/);
});

test('草稿根配置不能逃出数据目录', async (t) => {
  const h = await harness(t, { draftsRoot: '../outside' });

  const outcome = await call(h.world, TOOL_VALIDATE, { draft: 'whatever' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_DRAFT_ROOT\]/);
  assert.match(textOf(outcome), /越出数据目录/);

  const decl = h.world.webUi();
  const state = (await decl.invoke?.('status', 'state', [])) as {
    draftsRoot: unknown;
    draftsRootError?: { code: string };
  };
  assert.equal(state.draftsRoot, null);
  assert.equal(state.draftsRootError?.code, 'E_DRAFT_ROOT');
});

test('resolveDraftsRoot：相对路径必须落在数据目录内', (t) => {
  const dataDir = tempDir('humanlike-workshop-root-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const inside = resolveDraftsRoot(dataDir, 'drafts');
  assert.deepEqual(inside, { ok: true, path: join(dataDir, 'drafts') });

  const escape = resolveDraftsRoot(dataDir, '../../outside');
  assert.equal(escape.ok, false);
  if (!escape.ok) assert.equal(escape.code, 'E_DRAFT_ROOT');
});

test('草稿不存在时返回结构化错误码，不抛未捕获异常', async (t) => {
  const h = await harness(t);

  const outcome = await call(h.world, TOOL_VALIDATE, { draft: 'missing' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_DRAFT_NOT_FOUND\]/);
  assert.doesNotMatch(textOf(outcome), /ENOENT/);
});

test('readDraft：越界与 UNC 设备路径都带稳定错误码', (t) => {
  const root = tempDir('humanlike-workshop-read-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const escape = readDraft(root, '../outside');
  assert.equal(escape.ok, false);
  if (!escape.ok) assert.equal(escape.code, 'E_DRAFT_PATH');

  const unc = readDraft(root, '\\\\server\\share');
  assert.equal(unc.ok, false);
  if (!unc.ok) {
    assert.equal(unc.code, process.platform === 'win32' ? 'E_DRAFT_PATH' : 'E_DRAFT_NOT_FOUND');
  }
});

test('绝对草稿路径拒绝 UNC 与设备路径', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('UNC 与设备路径只在 Windows 上是绝对路径');
    return;
  }
  const h = await harness(t);
  for (const draft of ['\\\\server\\share', '\\\\?\\C:\\', '\\\\.\\pipe\\x']) {
    const outcome = await call(h.world, TOOL_VALIDATE, { draft });
    assert.ok(isFailed(outcome), draft);
    assert.match(textOf(outcome), /\[E_DRAFT_PATH\]/, draft);
    assert.match(textOf(outcome), /UNC 或设备路径/, draft);
  }
});

test('未知参数显式拒绝（与 additionalProperties:false 一致）', async (t) => {
  const h = await harness(t);

  const schema = await call(h.world, TOOL_SCHEMA, { extra: true });
  assert.ok(isFailed(schema));
  assert.match(textOf(schema), /未知参数：extra/);

  const template = await call(h.world, TOOL_TEMPLATE, { kind: 'minimal', extra: true });
  assert.ok(isFailed(template));
  assert.match(textOf(template), /未知参数：extra/);

  const validate = await call(h.world, TOOL_VALIDATE, { files: [], bogus: 1 });
  assert.ok(isFailed(validate));
  assert.match(textOf(validate), /未知参数：bogus/);
});

test('无启用时工具可用但不读包', async (t) => {
  const h = await harness(t, { enabled: false });

  assert.match(textOf(await call(h.world, TOOL_SCHEMA)), /World API/);
  assert.match(
    textOf(await call(h.world, TOOL_TEMPLATE, { kind: 'family' })),
    /modules\/memory\/module\.yaml/,
  );

  const inline = await call(h.world, TOOL_VALIDATE, { files: minimalPackFiles() });
  assert.equal(isFailed(inline), false, textOf(inline));

  const draft = await call(h.world, TOOL_VALIDATE, { draft: 'whatever' });
  assert.ok(isFailed(draft));
  assert.match(textOf(draft), /未启用/);
  assert.doesNotMatch(textOf(draft), /不存在|ENOENT/);
});

test('草稿目录：通过、非数据文件报 E_FILE_TYPE、用户给定绝对目录可用', async (t) => {
  const h = await harness(t);

  writeDraft(h.draftsRoot, 'good', templateFiles('minimal'));
  const good = await call(h.world, TOOL_VALIDATE, { draft: 'good' });
  assert.equal(isFailed(good), false, textOf(good));

  writeDraft(h.draftsRoot, 'mixed', [...templateFiles('minimal'), { path: 'run.sh', text: 'rm -rf /\n' }]);
  const mixed = await call(h.world, TOOL_VALIDATE, { draft: 'mixed' });
  assert.ok(isFailed(mixed));
  assert.match(textOf(mixed), /E_FILE_TYPE/);
  assert.match(textOf(mixed), /run\.sh/);
  assert.doesNotMatch(textOf(mixed), /rm -rf/, '非数据文件的内容绝不能读进来');

  const userDir = tempDir('humanlike-workshop-user-');
  t.after(() => rmSync(userDir, { recursive: true, force: true }));
  writeDraft(userDir, 'pack', templateFiles('minimal'));
  const absolute = await call(h.world, TOOL_VALIDATE, { draft: join(userDir, 'pack') });
  assert.equal(isFailed(absolute), false, textOf(absolute));
});

test('signal 已中止时不读草稿', async (t) => {
  const h = await harness(t);
  const controller = new AbortController();
  controller.abort();

  const outcome = await call(
    h.world,
    TOOL_VALIDATE,
    { draft: 'whatever' },
    callContext({ signal: controller.signal }),
  );
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /已取消/);
  assert.doesNotMatch(textOf(outcome), /不存在/);
});

test('validate 参数：files 与 draft 只能给一个', async (t) => {
  const h = await harness(t);
  const both = await call(h.world, TOOL_VALIDATE, { files: [], draft: 'x' });
  assert.ok(isFailed(both));
  assert.match(textOf(both), /只能给一个/);

  const neither = await call(h.world, TOOL_VALIDATE, {});
  assert.ok(isFailed(neither));
  assert.match(textOf(neither), /必须给 files 或 draft/);
});

test('webUi：配置组用 worlds.humanlike-workshop.* 路径，状态面板可读', async (t) => {
  const h = await harness(t);
  const decl = h.world.webUi();
  assert.equal(decl.config?.[0]?.id, 'world:humanlike-workshop');
  assert.deepEqual(Object.keys(decl.config?.[0]?.schema.properties ?? {}), [
    'worlds.humanlike-workshop.draftsRoot',
  ]);
  const state = (await decl.invoke?.('status', 'state', [])) as { world: string; draftsRoot: string };
  assert.equal(state.world, 'humanlike-workshop');
  assert.equal(state.draftsRoot, h.draftsRoot);
});
