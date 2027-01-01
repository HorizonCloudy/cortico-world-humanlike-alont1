/**
 * 跨包往返（Seam 3）：工坊导出 → 工坊导入草稿 → 壳 PackManager.plan/apply。
 *
 * 工坊包在 devDependencies 里以 workspace:* 引用壳，仅测试用；这不是运行时依赖，
 * 也不会让工坊 import 壳的实现（壳在这里是被测的另一端）。
 *
 * 断言：
 * - 往返字节：源草稿、bundle、壳预览、装好的包四处逐字节一致；
 * - 清单哈希：装好后从壳的目录再导出，工坊清单摘要不变；
 * - 两端校验：同一份坏包，工坊导入与壳 plan 给出同一组共享错误码。
 */
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { PackFile, ScopeDescriptor } from 'humanlike-playbook-schema';
import { packContentHash, planTurn, validatePack } from 'humanlike-playbook-schema';
import { parse } from 'yaml';
import {
  TOOL_EXPORT,
  TOOL_IMPORT,
  WORKSHOP_IMPLEMENTATIONS,
  buildBundle,
  templateFiles,
  writePackMeta,
} from '../src/index.ts';
import { simulateEventChain } from '../src/events.ts';
import { call, harness, isFailed, textOf } from './helpers/harness.ts';
import { tempDir, writeDraft } from './helpers/draft.ts';
import { exportsDir, sortFiles } from './helpers/bundle.ts';
import { filesIn, modulesOf, rpc } from './helpers/common.ts';

/* ── 壳的最小类型 ────────────────────────────────────────────────
 * 壳包正在被并行任务修改：这里用非字面量的动态 import，不让工坊的 typecheck
 * 跟着壳的中间状态失败；装载不了就跳过并写明原因。 */

interface ShellProposal {
  readonly incoming: { readonly id: string; readonly files: PackFile[]; readonly fingerprint: string };
  readonly confirmToken: string;
}

type ShellPlan =
  | { readonly ok: true; readonly proposal: ShellProposal }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
      readonly issues?: ReadonlyArray<{ readonly code: string; readonly field?: string }>;
    };

interface ShellManager {
  plan(path: string): ShellPlan;
  apply(proposal: ShellProposal, token: string): { readonly ok: boolean; readonly reason?: string };
}

interface ShellApi {
  readonly PackManager: new (options: Record<string, unknown>) => ShellManager;
  readonly AuthorizationLedger: new (...args: unknown[]) => unknown;
  readonly PendingStore: new (...args: unknown[]) => unknown;
  readonly fingerprintFiles: (files: readonly PackFile[]) => string;
  readonly readPackDirectory: (dir: string) => PackFile[];
}

/** 装载壳的公共入口与 pending 深路径；壳不可装载时跳过测试。 */
async function loadShell(t: TestContext): Promise<ShellApi | undefined> {
  try {
    // 直接指源码入口：包的 main 已指向构建产物 dist/index.js，测试不依赖它是否构建过。
    const entry = 'cortico-world-humanlike-remake/src/index.ts';
    const pending = 'cortico-world-humanlike-remake/src/pending.ts';
    const main = (await import(entry)) as Omit<ShellApi, 'PendingStore'>;
    const pendingModule = (await import(pending)) as { PendingStore: ShellApi['PendingStore'] };
    return { ...main, PendingStore: pendingModule.PendingStore };
  } catch (error) {
    t.skip(`壳包当前不可装载（并行任务在改）：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

interface ShellHarness {
  readonly manager: ShellManager;
  readonly dataDir: string;
  readonly packageDir: string;
  readonly sourceRoot: string;
  readonly userRoot: string;
}

/** 壳的最小装配：真实 PackManager + 真实台账/待确认队列，全部落在临时目录。 */
function shellHarness(t: TestContext, shell: ShellApi): ShellHarness {
  const dataDir = tempDir('workshop-shell-data-');
  const packageDir = tempDir('workshop-shell-pkg-');
  const sourceRoot = tempDir('workshop-shell-src-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(packageDir, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  });

  const ledger = new shell.AuthorizationLedger(
    join(dataDir, 'humanlike-remake', 'settings.json'),
    () => undefined,
  );
  const pending = new shell.PendingStore(
    join(dataDir, 'humanlike-remake', 'pending.json'),
    () => undefined,
  );
  const manager = new shell.PackManager({
    packageDir,
    dataDir,
    ledger,
    pending,
    assertWritable: () => undefined,
    // 两端传入同一张实现表，才谈得上「同一份包同一结果」。
    implementations: WORKSHOP_IMPLEMENTATIONS,
  });
  return { manager, dataDir, packageDir, sourceRoot, userRoot: join(dataDir, 'humanlike-remake', 'packs') };
}

test('跨包往返：工坊导出 → 导入草稿 → 壳 plan/apply，字节与清单哈希一致', async (t) => {
  const shellApi = await loadShell(t);
  if (shellApi === undefined) return;
  const shop = await harness(t);
  const shell = shellHarness(t, shellApi);

  // 0. 源草稿：最小包 + 一条时间规则（#59）。两个包共享同一份 schema，
  //    往返后时间规则必须原样保留，且两端校验都通过。
  const source = templateFiles('minimal').map((file) =>
    file.path === 'modules/lookup/module.yaml'
      ? {
          ...file,
          text:
            `${file.text}` +
            '  - id: nudge\n' +
            '    implementation: builtin.proactive_intent\n' +
            '    permissions: [proactive.contact]\n' +
            'timeRules:\n' +
            '  - id: morning\n' +
            '    every: daily\n' +
            "    at: '09:00'\n" +
            '    text: 早上好\n',
        }
      : file,
  );

  // 1. 工坊导出。
  writeDraft(shop.draftsRoot, 'source', source);
  const exported = await call(shop.world, TOOL_EXPORT, { draft: 'source', out: 'pkg.bundle.json' });
  assert.equal(isFailed(exported), false, textOf(exported));
  const bundlePath = join(exportsDir(shop.dataDir), 'pkg.bundle.json');
  const first = JSON.parse(readFileSync(bundlePath, 'utf8')) as {
    manifest: { digest: string };
    files: PackFile[];
  };

  // 导出只改根清单的 author / credits：其它文件逐字节相同，根清单与 writePackMeta 的结果一致。
  const expectedRoot = writePackMeta(source, {
    author: 'workshop-tester',
    credits: ['HorizonCloudy', 'ALonT1'],
  });
  assert.equal(expectedRoot.ok, true);
  if (expectedRoot.ok) {
    const expectedRootText = expectedRoot.files.find((file) => file.path === 'playbook.yaml')?.text;
    for (const file of sortFiles(source)) {
      const exported = first.files.find((item) => item.path === file.path);
      assert.ok(exported, `导出缺少文件：${file.path}`);
      if (file.path === 'playbook.yaml') {
        assert.equal(exported.text, expectedRootText, '根清单只应有 author / credits 的变化');
      } else {
        assert.equal(exported.text, file.text, `非根文件不能被改写：${file.path}`);
      }
    }
  }

  // 2. 工坊导入草稿（不直接写壳的 packs/）。
  const imported = await call(shop.world, TOOL_IMPORT, { bundle: 'pkg.bundle.json', name: 'handoff' });
  assert.equal(isFailed(imported), false, textOf(imported));

  // 3. 壳预览：看到的字节与源草稿一致。
  const plan = shell.manager.plan(join(shop.draftsRoot, 'handoff'));
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  // 导出会把作者与致谢写进包根，所以基准是 bundle 里的内容（导入的就是这份）。
  const expected = sortFiles(first.files);
  assert.equal(plan.proposal.incoming.id, 'idiom-local');
  assert.deepEqual(sortFiles(plan.proposal.incoming.files), expected);

  // 4. 壳应用：装进用户包目录。
  const applied = shell.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);

  const installed = shellApi.readPackDirectory(join(shell.userRoot, plan.proposal.incoming.id));
  assert.deepEqual(sortFiles(installed), expected, '安装后的字节与源草稿一致');
  assert.equal(shellApi.fingerprintFiles(installed), plan.proposal.incoming.fingerprint);
  // 时间规则跨包往返后仍在（共享 schema 在两个包里是同一份）。
  const installedModule = installed.find((file) => file.path === 'modules/lookup/module.yaml');
  assert.match(installedModule?.text ?? '', /timeRules:/, '时间规则随包往返保留');
  assert.match(installedModule?.text ?? '', /proactive_intent/, '主动联系工具随包往返保留');

  // 5. 清单哈希：从壳装好的目录再导出，摘要必须不变（稳定 JSON）。
  const reExported = await call(shop.world, TOOL_EXPORT, { files: installed, out: 'again.bundle.json' });
  assert.equal(isFailed(reExported), false, textOf(reExported));
  const second = JSON.parse(
    readFileSync(join(exportsDir(shop.dataDir), 'again.bundle.json'), 'utf8'),
  ) as { manifest: { digest: string } };
  assert.equal(second.manifest.digest, first.manifest.digest);
});

/** 包根元信息：坏包改的是文件内容，bundle 头仍按这份声明。 */
const PACK = {
  id: 'idiom-local',
  version: '0.1.0',
  schemaVersion: 2,
  hostApi: 6,
  modules: ['modules/lookup/module.yaml'],
};

test('第 2 版编辑、保存、导出再安装保留扩展数据，不把数据里的 flows 或 callers 当声明', async (t) => {
  const shellApi = await loadShell(t);
  if (shellApi === undefined) return;
  const shop = await harness(t);
  const shell = shellHarness(t, shellApi);
  const file = 'modules/lookup/module.yaml';
  const notes = new Map([
    ['playbook.yaml', '"x-note": {flows: 根, callers: [alice,bob]}    # 包作者的备注'],
    [file, 'x-note: {flows: 模块, callers: [eve]}  # 模块说明'],
  ]);
  const source = templateFiles('minimal').map((item) =>
    notes.has(item.path)
      ? { ...item, text: item.text + notes.get(item.path) + '\n' }
      : item,
  );
  writeDraft(shop.draftsRoot, 'legacy', source);
  const panel = shop.world.webUi();
  assert.ok(panel.invoke);
  const read = await panel.invoke('editor', 'read', [{ name: 'legacy' }]) as { hash: string };
  const saved = await panel.invoke('editor', 'save', [{
    name: 'legacy', expectedHash: read.hash,
    edits: [
      { file: 'playbook.yaml', key: 'version', value: '0.2.0' },
      { file, key: 'priority', value: 15 },
    ],
  }]) as { ok: boolean };
  assert.equal(saved.ok, true, JSON.stringify(saved));

  const exported = await call(shop.world, TOOL_EXPORT, { draft: 'legacy', out: 'legacy.bundle.json' });
  assert.equal(isFailed(exported), false, textOf(exported));
  const imported = await call(shop.world, TOOL_IMPORT, { bundle: 'legacy.bundle.json', name: 'restored' });
  assert.equal(isFailed(imported), false, textOf(imported));
  const plan = shell.manager.plan(join(shop.draftsRoot, 'restored'));
  assert.ok(plan.ok, plan.ok ? '' : plan.reason);
  const result = shell.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.ok(result.ok, result.reason);
  const installed = shellApi.readPackDirectory(join(shell.userRoot, 'idiom-local'));
  for (const [path, rawNote] of notes) {
    const text = installed.find((item) => item.path === path)?.text;
    assert.ok(text, path);
    const doc = parse(text);
    assert.ok(text.includes(rawNote), text);
    assert.deepEqual(doc['x-note'], parse(rawNote)['x-note'], path);
    assert.equal(path === file ? doc.priority : doc.version, path === file ? 15 : '0.2.0');
  }
});

interface BadCase {
  readonly label: string;
  readonly files: PackFile[];
}

/** 多类坏包：每一类都应当同时被工坊导入与壳 plan 拒绝，且共享错误码相同。 */
function badCases(): BadCase[] {
  const minimal = templateFiles('minimal');
  const edit = (path: string, change: (text: string) => string): PackFile[] =>
    minimal.map((file) => (file.path === path ? { ...file, text: change(file.text) } : file));
  return [
    {
      label: 'typo',
      files: edit('playbook.yaml', (text) => text + 'flowz: []\n'),
    },
    {
      label: 'schema-version',
      files: edit('playbook.yaml', (text) => text.replace('schemaVersion: 2', 'schemaVersion: 9')),
    },
    {
      label: 'host-api',
      files: edit('playbook.yaml', (text) => text.replace('hostApi: 6', 'hostApi: 7')),
    },
    {
      label: 'path-escape',
      files: edit('playbook.yaml', (text) =>
        text.replace('modules: [modules/lookup/module.yaml]', 'modules: [../escape.yaml]'),
      ),
    },
    {
      label: 'executable',
      files: [...minimal, { path: 'run.sh', text: 'rm -rf /\n' }],
    },
    {
      label: 'dup-module-id',
      files: [
        ...edit('playbook.yaml', (text) =>
          text.replace(
            'modules: [modules/lookup/module.yaml]',
            'modules: [modules/lookup/module.yaml, modules/lookup/extra.yaml]',
          ),
        ),
        {
          path: 'modules/lookup/extra.yaml',
          text: 'id: lookup\nwhen: [always]\ninject: [turn_event]\nprompt: modules/lookup/prompt.md\ntools: []\n',
        },
      ],
    },
  ];
}

/** 失败文本里的共享错误码（去掉工坊自己的外层 E_BUNDLE_PACK）。 */
function sharedCodes(text: string): string[] {
  return [...text.matchAll(/\[(E_[A-Z_]+)\]/g)]
    .map((match) => match[1] ?? '')
    .filter((code) => code !== 'E_BUNDLE_PACK')
    .sort();
}

test('多类坏包：工坊导入与壳 plan 给出同一组共享错误码', async (t) => {
  const shellApi = await loadShell(t);
  if (shellApi === undefined) return;
  const outside = tempDir('workshop-bad-bundles-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const shop = await harness(t, { allowedRoots: [outside] });
  const shell = shellHarness(t, shellApi);

  for (const badCase of badCases()) {
    const bundle = buildBundle(badCase.files, PACK);
    const bundlePath = join(outside, `${badCase.label}.bundle.json`);
    writeFileSync(bundlePath, JSON.stringify(bundle), 'utf8');

    // 工坊端：导入时由共享校验器拒绝，错误码嵌在 E_BUNDLE_PACK 之后。
    const workshopOutcome = await call(shop.world, TOOL_IMPORT, {
      bundle: bundlePath,
      name: `bad-${badCase.label}`,
    });
    assert.ok(isFailed(workshopOutcome), badCase.label);
    const workshopText = textOf(workshopOutcome);
    assert.match(workshopText, /\[E_BUNDLE_PACK\]/, badCase.label);

    // 壳端：同一组文件写进目录，plan 必须报 invalid-pack 并附同一组共享错误码。
    const plan = shell.manager.plan(
      writeDraft(shell.sourceRoot, `bad-${badCase.label}`, badCase.files),
    );
    assert.equal(plan.ok, false, badCase.label);
    if (plan.ok) continue;
    assert.equal(plan.code, 'invalid-pack', badCase.label);
    const shellCodes = (plan.issues ?? []).map((issue) => issue.code).sort();
    assert.deepEqual(sharedCodes(workshopText), shellCodes, badCase.label);
    if (badCase.label === 'typo') {
      for (const reason of [workshopText, plan.reason]) {
        assert.match(reason, /playbook\.yaml.*flowz.*删除.*x-/);
      }
    }
  }
});

test('第 2 版未开放的 flows 与 callers，工坊导入和壳安装预览都按未知字段拒绝', async (t) => {
  const shellApi = await loadShell(t);
  if (shellApi === undefined) return;
  const outside = tempDir('workshop-v2-extension-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const shop = await harness(t, { allowedRoots: [outside] });
  const shell = shellHarness(t, shellApi);
  const files = templateFiles('minimal').map((file) => {
    if (file.path === 'playbook.yaml') return { ...file, text: `${file.text}flows: []\n` };
    if (file.path === 'modules/lookup/module.yaml') {
      return {
        ...file,
        text: file.text
          .replace('    implementation:', '    callers: [flow]\n    implementation:')
          + 'flows: null\n',
      };
    }
    return file;
  });
  const rootText = files.find((file) => file.path === 'playbook.yaml')?.text ?? '';
  const moduleText = files.find((file) => file.path === 'modules/lookup/module.yaml')?.text ?? '';
  assert.match(rootText, /^flows: \[\]$/m, 'flows 应插进根清单');
  assert.match(moduleText, /^flows: null$/m, 'flows 应插进模块清单');
  assert.match(moduleText, /^    callers: \[flow\]$/m, 'callers 应插进工具条目');
  const bundlePath = join(outside, 'v2-extension.bundle.json');
  writeFileSync(bundlePath, JSON.stringify(buildBundle(files, PACK)), 'utf8');
  const imported = await call(shop.world, TOOL_IMPORT, { bundle: bundlePath, name: 'v2-extension' });
  assert.equal(isFailed(imported), true, textOf(imported));
  assert.deepEqual(sharedCodes(textOf(imported)), Array(3).fill('E_UNKNOWN_FIELD'));
  assert.doesNotMatch(textOf(imported), /第 1 版/);
  const plan = shell.manager.plan(writeDraft(shell.sourceRoot, 'v2-extension', files));
  assert.ok(!plan.ok);
  assert.deepEqual(plan.issues?.map(issue => issue.field), ['flows', 'flows', 'tools[0].callers']);
});

/* ── 跨包往返：带模块事件的包 ───────────────────────────────────── */

/** 一个带 emit / on 的最小包：m1 发，m2 收。 */
function eventPackFiles(): PackFile[] {
  const module = (id: string, body: readonly string[]): PackFile => ({
    path: `modules/${id}/module.yaml`,
    text: [
      `id: ${id}`,
      'when: [always]',
      'unless: []',
      'inject: [tool_receipt]',
      ...body,
      `prompt: modules/${id}/prompt.md`,
      '',
    ].join('\n'),
  });
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: events-local',
        "version: '0.1.0'",
        'schemaVersion: 2',
        'hostApi: 6',
        'modules: [modules/m1/module.yaml, modules/m2/module.yaml]',
        '',
      ].join('\n'),
    },
    module('m1', [
      'state:',
      '  - name: mood',
      '    type: string',
      "    default: calm",
      'events:',
      '  emit:',
      '    - name: m1.ping',
      '      fields:',
      '        note: { type: string, maxLength: 20, required: true }',
      'tools:',
      '  - id: send',
      '    description: 发事件',
      '    permissions: [event.emit.m1]',
      '    actions:',
      '      - { type: emit, event: m1.ping, payload: { note: { state: mood } } }',
    ]),
    module('m2', [
      'state:',
      '  - name: seen',
      '    type: string',
      "    default: ''",
      'events:',
      '  on:',
      '    - event: m1.ping',
      '      rules: [record]',
      'rules:',
      '  - id: record',
      '    actions:',
      "      - { type: set, state: seen, value: got }",
      'tools:',
      '  - id: read',
      '    description: 载体',
      '    permissions: [state.write.m2]',
      '    actions:',
      "      - { type: set, state: seen, value: carrier }",
    ]),
    { path: 'modules/m1/prompt.md', text: '发送方。\n' },
    { path: 'modules/m2/prompt.md', text: '接收方。\n' },
  ];
}

test('跨包往返：带模块事件的包经工坊导出、壳安装后仍能校验并跑通一条链', async (t) => {
  const shellApi = await loadShell(t);
  if (shellApi === undefined) return;
  const shop = await harness(t);
  const shell = shellHarness(t, shellApi);
  writeDraft(shop.draftsRoot, 'events', eventPackFiles());

  // 1. 工坊导出 → 2. 工坊导入草稿。
  const exported = await call(shop.world, TOOL_EXPORT, { draft: 'events', out: 'events.bundle.json' });
  assert.equal(isFailed(exported), false, textOf(exported));
  const imported = await call(shop.world, TOOL_IMPORT, {
    bundle: 'events.bundle.json',
    name: 'events-handoff',
  });
  assert.equal(isFailed(imported), false, textOf(imported));

  // 3. 壳 plan / apply：装进用户包目录。
  const plan = shell.manager.plan(join(shop.draftsRoot, 'events-handoff'));
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const applied = shell.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);

  // 4. 装好的包用共享校验器再校验：事件声明完整穿过往返。
  const installed = shellApi.readPackDirectory(join(shell.userRoot, plan.proposal.incoming.id));
  const validated = validatePack({ files: installed }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.issues));
  if (!validated.ok) return;
  assert.equal(validated.playbook.id, 'events-local');
  const m1 = validated.modules.find((module) => module.id === 'm1');
  assert.equal(m1?.events?.emit[0]?.name, 'm1.ping');

  // 5. 在装好的声明上跑一条事件链：发送方发，接收方处理器写自己的内存状态。
  const request: ScopeDescriptor = {
    pack: 'events-local',
    location: { kind: 'private', id: 'u-a' },
    session: 'sess-a',
    subject: 'u-a',
  };
  const chain = simulateEventChain({
    modules: validated.modules,
    request,
    speakers: ['u-a'],
    seed: [{ moduleId: 'm1', event: 'm1.ping', payload: { note: 'hi' } }],
    callPermissions: ['event.emit.m1', 'state.write.m2'],
  });
  assert.equal(chain.emitted, 1);
  assert.equal(chain.handled, 1, chain.text);
  assert.equal(chain.values['m2']?.['seen'], 'got');
});

test('两份来源整包和模块混搭，移走所有原稿后从无签名分发文件干净回装、挂载', async (t) => {
  const api = await loadShell(t);
  if (!api) return;
  const shop = await harness(t);
  const shell = shellHarness(t, api);
  const desk = rpc(shop.world, 'desk');
  const invoke = async (method: string, payload: object) => {
    const result = await desk('call', ['editor', method, [payload]]) as Record<string, any>;
    assert.ok(result.ok, result.reason);
    return result;
  };
  const target = writeDraft(shop.draftsRoot, 'desk', templateFiles('family'));
  const terms = writeDraft(shop.draftsRoot, 'terms', templateFiles('minimal'));
  const extra = writeDraft(shop.draftsRoot, 'extra', templateFiles('family'));
  const op = {
    name: 'desk',
    expectedHash: packContentHash(filesIn(target)),
    sources: [
      { name: 'terms', hash: packContentHash(filesIn(terms)), kind: 'pack',
        selections: [{ from: 'lookup', to: 'gloss' }], panelNames: { 'lookup.enabled': 'gloss.enabled' } },
      { name: 'extra', hash: packContentHash(filesIn(extra)), kind: 'module',
        selections: [{ from: 'memory', to: 'notes' }] },
    ],
  };
  const preview = await invoke('mixPreview', op);
  assert.deepEqual(preview.blockers, []);
  const saved = await invoke('mixApply', { ...op, previewId: preview.previewId, reviewed: true });
  rmSync(terms, { recursive: true });
  rmSync(extra, { recursive: true });
  const output = await invoke('mixExport', { name: 'desk', expectedHash: saved.digest });
  rmSync(target, { recursive: true });
  const bundle = JSON.parse(readFileSync(output.file, 'utf8'));
  assert.equal(bundle.manifest.signature, undefined);
  const imported = await call(shop.world, TOOL_IMPORT, { bundle: basename(output.file), name: 'clean' });
  assert.equal(isFailed(imported), false, textOf(imported));
  const plan = shell.manager.plan(join(shop.draftsRoot, 'clean'));
  if (!plan.ok) assert.fail(plan.reason);
  const applied = shell.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.ok(applied.ok, applied.reason);
  const installed = api.readPackDirectory(join(shell.userRoot, plan.proposal.incoming.id));
  assert.deepEqual(sortFiles(installed), sortFiles(bundle.files));
  const modules = modulesOf(installed);
  const mounted = planTurn(modules, { triggers: new Set(['always', 'direct_request']) }).mounted;
  assert.deepEqual(mounted.map((m) => m.id).sort(), ['gloss', 'memory', 'notes']);
  assert.equal(modules.find((m) => m.id === 'gloss')?.enabledBy, 'gloss.enabled');
});
