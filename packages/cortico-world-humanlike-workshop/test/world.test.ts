import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ToolOutcome } from 'cortico/core/types.ts';
import {
  BUILTIN_IMPLEMENTATIONS,
  WORLD_API,
  minimalPackFiles,
  validatePack,
} from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  HUMANLIKE_WORKSHOP,
  TEMPLATE_KINDS,
  TOOL_DEBUG,
  TOOL_DERIVE,
  TOOL_DIFF,
  TOOL_EXPAND,
  TOOL_EXPORT,
  TOOL_IMPORT,
  TOOL_PACK,
  TOOL_PREVIEW,
  TOOL_SCHEMA,
  TOOL_SIMULATE,
  TOOL_TEMPLATE,
  TOOL_TEST,
  TOOL_UPDATE,
  TOOL_VALIDATE,
  WORKSHOP_IMPLEMENTATIONS,
  readDraft,
  resolveDraftsRoot,
  templateFiles,
} from '../src/index.ts';
import { DESK_PANEL_ID } from '../src/desk.ts';
import { call, callContext, harness, isFailed, textOf } from './helpers/harness.ts';
import { tempDir, writeDraft } from './helpers/draft.ts';
import { exportsDir } from './helpers/bundle.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 共享夹具：一份同时触发多种错误的包，两条调用路径都用它。 */
function sharedFixture(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: Bad ID',
        "version: 'nope'",
        'schemaVersion: 2',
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

test('定义与 describe.json 一致：十四个工具的声明顺序与标签', () => {
  const raw = readFileSync(join(PACKAGE_DIR, 'describe.json'), 'utf8');
  const onDisk = JSON.parse(raw) as { tools: unknown; events: unknown };
  assert.deepEqual(onDisk.tools, JSON.parse(JSON.stringify(HUMANLIKE_WORKSHOP.describe?.tools)));
  assert.deepEqual(onDisk.events, JSON.parse(JSON.stringify(HUMANLIKE_WORKSHOP.describe?.events)));

  const names = (HUMANLIKE_WORKSHOP.describe?.tools ?? []).map((item) => item.name);
  assert.deepEqual(names, [
    TOOL_SCHEMA,
    TOOL_TEMPLATE,
    TOOL_VALIDATE,
    TOOL_PREVIEW,
    TOOL_TEST,
    TOOL_SIMULATE,
    TOOL_DEBUG,
    TOOL_DERIVE,
    TOOL_DIFF,
    TOOL_UPDATE,
    TOOL_EXPAND,
    TOOL_PACK,
    TOOL_EXPORT,
    TOOL_IMPORT,
  ]);
  assert.equal(HUMANLIKE_WORKSHOP.id, 'humanlike-workshop');
  assert.equal(HUMANLIKE_WORKSHOP.label, '人味工坊');

  // 数量口径：read 八个（schema / template / validate / preview / test / simulate / debug / diff），
  // write 六个（derive / update / expand / pack / export / import）。
  const tags = (HUMANLIKE_WORKSHOP.describe?.tools ?? []).map((item) => item.tags?.[0]);
  assert.deepEqual(tags, [
    'read',
    'read',
    'read',
    'read',
    'read',
    'read',
    'read',
    'write',
    'read',
    'write',
    'write',
    'write',
    'write',
    'write',
  ]);

  // README 的工具表跟着真实工具面走：十四个都要有一行，开头的数量也要对（审查 L34）。
  const readme = readFileSync(join(PACKAGE_DIR, 'README.md'), 'utf8');
  for (const name of names) {
    assert.ok(readme.includes(`| \`${name}\` |`), `README 工具表要有 ${name} 这一行`);
  }
  assert.ok(readme.includes(`共 ${names.length} 个工具`), 'README 开头的工具数量与声明一致');
});

test('十四个工具都能在假宿主上跑', async (t) => {
  // 派生父包放在临时目录，作为显式 allowedRoots（工坊只从显式来源查父包）。
  const parentRoot = tempDir('workshop-parent-');
  t.after(() => rmSync(parentRoot, { recursive: true, force: true }));
  writeDraft(parentRoot, 'idiom-local', templateFiles('minimal'));
  const h = await harness(t, { allowedRoots: [parentRoot] });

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

  const preview = await call(h.world, TOOL_PREVIEW, {
    files: minimalPackFiles(),
    triggers: ['direct_request'],
  });
  assert.equal(isFailed(preview), false, textOf(preview));
  const previewText = textOf(preview);
  // 不能只断言「有静态前缀」这种恒真文案：要看到真正挂载的模块与非零正文。
  assert.match(previewText, /- lookup（通道：turn_event/);
  assert.match(previewText, /turn_event（当轮事件附注）：1 条，[1-9]\d* 字符/);

  const tested = await call(h.world, TOOL_TEST, { files: minimalPackFiles(), counterexamples: true });
  assert.equal(isFailed(tested), false, textOf(tested));
  assert.match(textOf(tested), /结论：通过/);
  assert.match(textOf(tested), /反例集/);

  const simulated = await call(h.world, TOOL_SIMULATE, {
    files: minimalPackFiles(),
    turns: [{ triggers: ['direct_request'] }],
  });
  assert.equal(isFailed(simulated), false, textOf(simulated));
  assert.match(textOf(simulated), /模拟对话（1 轮）/);
  assert.match(textOf(simulated), /挂载 lookup/);
  assert.match(textOf(simulated), /没有命中规则/);

  const packed = await call(h.world, TOOL_PACK, { files: minimalPackFiles() });
  assert.equal(isFailed(packed), false, textOf(packed));
  assert.match(textOf(packed), /打包完成/);
  assert.match(textOf(packed), /未绑定能力/);

  const out = join(h.dataDir, 'smoke.bundle.json');
  const exported = await call(h.world, TOOL_EXPORT, { files: minimalPackFiles(), out });
  assert.equal(isFailed(exported), false, textOf(exported));
  const imported = await call(h.world, TOOL_IMPORT, { bundle: out, name: 'smoke' });
  assert.equal(isFailed(imported), false, textOf(imported));

  // 派生四件套：父包在上面的 allowedRoots 里。
  const derived = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(derived), false, textOf(derived));
  assert.match(textOf(derived), /派生完成/);
  const diffed = await call(h.world, TOOL_DIFF, { draft: 'idiom-local-derived' });
  assert.equal(isFailed(diffed), false, textOf(diffed));
  assert.match(textOf(diffed), /冲突：无/);
  const updated = await call(h.world, TOOL_UPDATE, { draft: 'idiom-local-derived' });
  assert.equal(isFailed(updated), false, textOf(updated));
  assert.match(textOf(updated), /仅报告，未写入/);
  const expanded = await call(h.world, TOOL_EXPAND, { draft: 'idiom-local-derived' });
  assert.equal(isFailed(expanded), false, textOf(expanded));
  assert.match(textOf(expanded), /展开完成/);
});

test('十个基础工具统一返回 ToolOutcome 对象（派生四件套在 derivation.test.ts 覆盖）', async (t) => {
  const h = await harness(t);
  const out = join(h.dataDir, 'outcome.bundle.json');
  await call(h.world, TOOL_EXPORT, { files: minimalPackFiles(), out });
  const cases: Array<[string, Record<string, unknown>]> = [
    [TOOL_SCHEMA, {}],
    [TOOL_TEMPLATE, { kind: 'family' }],
    [TOOL_VALIDATE, { files: minimalPackFiles() }],
    [TOOL_PREVIEW, { files: minimalPackFiles(), triggers: ['direct_request'] }],
    [TOOL_TEST, { files: minimalPackFiles() }],
    [TOOL_SIMULATE, { files: minimalPackFiles(), turns: [{ triggers: ['direct_request'] }] }],
    [TOOL_DEBUG, { files: minimalPackFiles(), triggers: ['direct_request'] }],
    [TOOL_PACK, { files: minimalPackFiles() }],
    [TOOL_EXPORT, { files: minimalPackFiles(), out: join(h.dataDir, 'outcome-2.bundle.json') }],
    [TOOL_IMPORT, { bundle: out, name: 'outcome' }],
  ];
  for (const [name, args] of cases) {
    const outcome = await call(h.world, name, args);
    assert.equal(typeof outcome, 'object', `${name} 应返回 ToolOutcome`);
    assert.equal(typeof (outcome as ToolOutcome).text, 'string', `${name} 应有 text`);
    // 不能只看「有 text」：这些调用在这个夹具里都该成功。
    assert.equal(isFailed(outcome), false, `${name}: ${textOf(outcome)}`);
  }
  assert.match(
    textOf(await call(h.world, TOOL_EXPORT, { files: minimalPackFiles(), out: join(h.dataDir, 'outcome-3.bundle.json') })),
    /导出完成/,
  );
  assert.match(textOf(await call(h.world, TOOL_IMPORT, { bundle: out, name: 'outcome-2' })), /导入完成/);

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

test('composition：与壳同一份校验器；包 id、版本与覆盖绑定一起核对', async (t) => {
  const h = await harness(t);
  const files = minimalPackFiles();
  const composition = {
    formatVersion: 1,
    primary: 'idiom-local',
    extensions: [{ id: 'other-pack', enabled: true }],
    overrides: [],
  };
  const good = await call(h.world, TOOL_VALIDATE, { files, composition });
  assert.equal(isFailed(good), false, textOf(good));
  assert.match(textOf(good), /组合通过/);
  assert.match(textOf(good), /通过：包 idiom-local@0\.1\.0/);

  // 覆盖绑定到确认时的版本：版本对不上时回执明确说陈旧，不悄悄沿用。
  const stale = await call(h.world, TOOL_VALIDATE, {
    files,
    composition: {
      ...composition,
      overrides: [
        { kind: 'module-id', key: 'lookup', packId: 'idiom-local', packVersion: '9.9.9', action: 'keep' },
      ],
    },
  });
  assert.equal(isFailed(stale), false, textOf(stale));
  assert.match(textOf(stale), /stale/);

  // 包不在组合声明里：明确拒绝，不静默忽略。
  const undeclared = await call(h.world, TOOL_VALIDATE, {
    files,
    composition: { formatVersion: 1, primary: 'another-pack', extensions: [], overrides: [] },
  });
  assert.ok(isFailed(undeclared));
  assert.match(textOf(undeclared), /不在组合声明的包里/);

  // 同 id 双槽位：共享校验器一次报出，与壳保存组合时同一条规则。
  const dup = await call(h.world, TOOL_VALIDATE, {
    composition: {
      formatVersion: 1,
      primary: 'pack-a',
      extensions: [{ id: 'pack-a', enabled: true }],
      overrides: [],
    },
  });
  assert.ok(isFailed(dup));
  assert.match(textOf(dup), /C_DUP_PACK/);

  // 只给组合也能校验（不必同时给包）。
  const only = await call(h.world, TOOL_VALIDATE, { composition });
  assert.equal(isFailed(only), false, textOf(only));
  assert.match(textOf(only), /只校验了组合文档本身/);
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

test('同一夹具在共享校验器与工坊工具两处同结果（方言来自包，不来自调用点）', async (t) => {
  const h = await harness(t);
  const typo = '- id: typo\n  expect: {mouted: []}\n';
  const fixture = (rootExtra: string): PackFile[] =>
    minimalPackFiles().map((file) => {
      if (file.path === 'tests/cases.yaml') return { ...file, text: typo };
      if (file.path === 'playbook.yaml') {
        return { ...file, text: file.text.replace('tests: tests/cases.yaml\n', `tests: tests/cases.yaml\n${rootExtra}`) };
      }
      return file;
    });

  for (const [rootExtra, shouldFail] of [['', true], ['testsSyntax: legacy\n', false]] as const) {
    const files = fixture(rootExtra);
    const direct = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
    const outcome = await call(h.world, TOOL_VALIDATE, { files });
    assert.equal(direct.ok, !shouldFail, rootExtra || '(默认 closed)');
    assert.equal(isFailed(outcome), shouldFail, textOf(outcome));
    if (shouldFail) {
      assert.match(textOf(outcome), /E_TESTS_SHAPE/);
    } else {
      assert.match(textOf(outcome), /通过/);
    }
  }
});

test('校验闸：第 1 版包只报版本错误，不按第 2 版形状报错', async (t) => {
  const h = await harness(t);
  const files = minimalPackFiles().map((file) =>
    file.path === 'playbook.yaml'
      ? {
          ...file,
          text: file.text
            .replace('schemaVersion: 2', 'schemaVersion: 1')
            .replace('modules: [modules/lookup/module.yaml]\n', ''),
        }
      : file,
  );

  const outcome = await call(h.world, TOOL_VALIDATE, { files });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /校验失败：1 处/);
  assert.match(text, /\[E_VERSION_SCHEMA\]/);
  assert.match(text, /schemaVersion/);
  assert.match(text, /已退役/);
  assert.match(text, /第 2 版/);
  assert.doesNotMatch(text, /E_ROOT_FIELD|E_VERSION_HOST|E_REF_MISSING/);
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
    assert.equal(unc.code, 'E_DRAFT_PATH');
  }
});

test('草稿原始路径在各平台都拒绝 UNC 与设备路径', async (t) => {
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

  writeDraft(h.draftsRoot, 'mixed', [...templateFiles('minimal'), { path: 'run.exe', text: 'MZ\u0000\u0000rm -rf /\n' }]);
  const mixed = await call(h.world, TOOL_VALIDATE, { draft: 'mixed' });
  assert.ok(isFailed(mixed));
  assert.match(textOf(mixed), /E_FILE_TYPE/);
  assert.match(textOf(mixed), /run\.exe/);
  assert.doesNotMatch(textOf(mixed), /rm -rf/, '二进制/程序的内容绝不能读进来');

  const userDir = tempDir('humanlike-workshop-user-');
  t.after(() => rmSync(userDir, { recursive: true, force: true }));
  writeDraft(userDir, 'pack', templateFiles('minimal'));
  const absolute = await call(h.world, TOOL_VALIDATE, { draft: join(userDir, 'pack') });
  assert.equal(isFailed(absolute), false, textOf(absolute));
});

test('草稿目录读取代码文件：读真实正文，不再按旧的数据扩展名白名单读成空串', async (t) => {
  const h = await harness(t);
  const code = 'export function run() { return 1 }\n';
  const files = templateFiles('minimal').map((file) => {
    if (file.path === 'playbook.yaml') {
      return { ...file, text: file.text.replace('tests: tests/cases.yaml', 'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs]') };
    }
    if (file.path === 'modules/lookup/module.yaml') {
      return { ...file, text: `${file.text}code: modules/lookup/run.mjs\n` };
    }
    return file;
  });
  writeDraft(h.draftsRoot, 'code-pack', [...files, { path: 'modules/lookup/run.mjs', text: code }]);
  const ok = await call(h.world, TOOL_VALIDATE, { draft: 'code-pack' });
  assert.equal(isFailed(ok), false, textOf(ok));

  // 含 NUL 的 .mjs 按二进制拒绝：证明读到的是真实正文（空串会按扩展名当成 code 放行）。
  writeDraft(h.draftsRoot, 'nul-code', [
    ...files.filter((file) => file.path !== 'modules/lookup/run.mjs'),
    { path: 'modules/lookup/run.mjs', text: 'export const x = 1\u0000\n' },
  ]);
  const nul = await call(h.world, TOOL_VALIDATE, { draft: 'nul-code' });
  assert.ok(isFailed(nul));
  assert.match(textOf(nul), /E_FILE_TYPE/);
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
  assert.match(textOf(outcome), /\[E_DRAFT_CANCELLED\]/);
  assert.match(textOf(outcome), /已取消/);
  assert.doesNotMatch(textOf(outcome), /不存在/);
});

test('validate 参数：files 与 draft 只能给一个，三者至少给一个', async (t) => {
  const h = await harness(t);
  const both = await call(h.world, TOOL_VALIDATE, { files: [], draft: 'x' });
  assert.ok(isFailed(both));
  assert.match(textOf(both), /只能给一个/);

  const neither = await call(h.world, TOOL_VALIDATE, {});
  assert.ok(isFailed(neither));
  assert.match(textOf(neither), /必须给 files、draft 或 composition/);
});

test('webUi：配置组用 worlds.humanlike-workshop.* 路径，五个抽屉与转发的状态账户可读', async (t) => {
  const h = await harness(t);
  const decl = h.world.webUi();
  assert.equal(decl.config?.[0]?.id, 'world:humanlike-workshop');
  assert.deepEqual(Object.keys(decl.config?.[0]?.schema.properties ?? {}), [
    'worlds.humanlike-workshop.draftsRoot',
    'worlds.humanlike-workshop.allowedRoots',
    'worlds.humanlike-workshop.author',
    'worlds.humanlike-workshop.login.enabled',
    'worlds.humanlike-workshop.login.provider',
    'worlds.humanlike-workshop.login.clientId',
    'worlds.humanlike-workshop.login.redirectUri',
    'worlds.humanlike-workshop.login.githubClientId',
  ]);
  assert.deepEqual((decl.panels ?? []).map((item) => item.id), [DESK_PANEL_ID]);
  const panel = decl.panels?.find((item) => item.id === DESK_PANEL_ID);
  assert.match(panel?.description ?? '', /状态/);
  assert.match(panel?.description ?? '', /制作者身份/);
  assert.ok(!decl.panels?.some((item) => item.id === 'account'), 'account 不再对宿主声明');
  const identityLamp = decl.lamps?.find((lamp) => lamp.label === '身份');
  assert.match(identityLamp?.hint ?? '', /手填/);
  const state = (await decl.invoke?.('status', 'state', [])) as {
    world: string;
    draftsRoot: string;
    author: string;
    authorSource: string;
    authorSourceLabel: string;
    login: { supported: boolean; enabled: boolean };
  };
  assert.equal(state.world, 'humanlike-workshop');
  assert.equal(state.draftsRoot, h.draftsRoot);
  assert.equal(state.author, 'workshop-tester');
  assert.equal(state.authorSource, 'config');
  assert.equal(state.authorSourceLabel, '手填');
  assert.equal(state.login.enabled, false);
  assert.equal(state.login.supported, false);

  const accountState = (await decl.invoke?.(DESK_PANEL_ID, 'call', ['account', 'state', []])) as {
    login: { supported: boolean };
  };
  assert.equal(accountState.login.supported, false);
});


test('白名单目录里的 junction 不算白名单：按真实路径判定（审查 H32）', async (t) => {
  const allowed = tempDir('workshop-allowed-');
  const secret = tempDir('workshop-secret-');
  t.after(() => {
    rmSync(allowed, { recursive: true, force: true });
    rmSync(secret, { recursive: true, force: true });
  });
  writeDraft(secret, 'leaked', minimalPackFiles());
  const link = join(allowed, 'leak');
  try {
    symlinkSync(secret, link, 'junction');
  } catch {
    t.skip('当前平台/权限不支持创建 junction');
    return;
  }
  const h = await harness(t, { allowedRoots: [allowed] });
  const out = await call(h.world, TOOL_VALIDATE, { draft: link });
  assert.equal(isFailed(out), true, 'junction 指到白名单之外必须被拒');
  assert.match(textOf(out), /不在允许目录内/);
})


test('未启用时连数据目录内的绝对 out 也不写（审查 M50）', async (t) => {
  const h = await harness(t, { enabled: false });
  const inside = join(exportsDir(h.dataDir), 'x.humanlike.json');
  const outcome = await call(h.world, TOOL_EXPORT, {
    files: minimalPackFiles(),
    out: inside,
  });
  assert.ok(isFailed(outcome), textOf(outcome));
  assert.match(textOf(outcome), /未启用/);
  assert.equal(existsSync(inside), false, '未启用时不在数据目录里写文件');
});
