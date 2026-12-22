/**
 * 包管理面板（#67）的壳侧行为：
 * - list：内置/用户包、组合槽位、版本、来源、挂载状态、最近错误、摘要与分页；
 * - select / setExtension：改组合并立即重挂载；
 * - 组合预览 → 令牌 → 保存 → 回退；旧令牌与改过的文档拒绝；
 * - 四源导入（本地、粘贴、FFA、网址）：网址先 B 级授权、再私人原话核对、最后出网；
 * - 同 id 内置包必须显式 replaceBuiltin 才能预览替换；
 * - 卸载只撤出组合并删包目录，state/collections、授权、回执、替换台账都保留；
 * - 只读时所有写方法拒绝并说明；旧令牌/旧包内容拒绝。
 *
 * 全部用临时目录与合成包，不调模型、不执行包内代码；网址用注入的假网络端口与假 DNS。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  buildBundle,
  validatePack,
  type CompositionDocument,
  type PackFile,
} from 'humanlike-playbook-schema';
import { templateRegistryPath } from '../src/packs/templates.ts';
import { PACKS_PANEL, readPackDirectory } from '../src/index.ts';
import { IMPLEMENTATION_INFOS, type FetchPort } from '../src/registry.ts';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writeSettings, type SettingsSeed } from './helpers/grants.ts';
import { defaultModule, tempDir, writePack, type PackFixture } from './helpers/pack.ts';
import { ask, callExec, isFailed, textOf } from './helpers/world.ts';

interface PacksHarness extends PackHarness {
  readonly packageDir: string;
  readonly packsRoot: string;
  readonly compositionPath: string;
  readonly panel: (method: string, args?: unknown[]) => Promise<unknown>;
}

interface HarnessOptions {
  readonly activePack?: string;
  /** 随宿主分发的内置包（写到临时 packageDir/packs）。 */
  readonly builtin?: readonly PackFixture[];
  /** 数据目录里的用户包。 */
  readonly packages?: readonly PackFixture[];
  readonly composition?: CompositionDocument;
  /** 包根配置（相对数据目录）；缺省用默认根。 */
  readonly packsRoot?: string;
  /** false = 旧世界启用，本世界只读。 */
  readonly writable?: boolean;
  readonly fetch?: FetchPort;
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
  readonly settings?: SettingsSeed;
  /** false = 不启动世界（只读用例：start 在写权被拒时会抛错）。 */
  readonly start?: boolean;
}

async function packsHarness(t: TestContext, options: HarnessOptions = {}): Promise<PacksHarness> {
  const packageDir = tempDir('packs-panel-pkg-');
  t.after(() => rmSync(packageDir, { recursive: true, force: true }));
  mkdirSync(join(packageDir, 'packs'), { recursive: true });
  for (const fixture of options.builtin ?? []) writePack(join(packageDir, 'packs'), fixture);

  const h = await packHarness(t, {
    dataDirPrefix: 'packs-panel-',
    botDirPrefix: 'packs-panel-bot-',
    cfg: {
      enabled: true,
      activePack: options.activePack ?? 'main-pack',
      packsRoot: options.packsRoot ?? '',
      compositionFile: '',
    },
    writeSettings: (path, now) => writeSettings(path, options.settings ?? {}, now),
    packageDir,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }),
    start: false,
  });
  if (options.writable === false) {
    writeFileSync(
      join(h.botDir, 'config.json'),
      JSON.stringify({ worlds: { humanlike: { enabled: true } } }),
    );
  }
  const packsRoot = join(h.dataDir, 'humanlike-remake', 'packs');
  for (const fixture of options.packages ?? []) writePack(packsRoot, fixture);

  if (options.start !== false) await h.world.start(h.host);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined, '壳没有面板 RPC');
  const panel = (method: string, args: unknown[] = []): Promise<unknown> =>
    invoke(PACKS_PANEL, method, args);
  if (options.composition !== undefined) {
    // 组合用既有的授权面板入口写入（带 HMAC）；包管理面板的保存另有预览令牌。
    await invoke('authorization', 'saveComposition', [options.composition]);
  }
  return {
    ...h,
    packageDir,
    packsRoot,
    compositionPath: join(h.dataDir, 'humanlike-remake', 'composition.json'),
    panel,
  };
}

const documentOf = (
  primary: string,
  extensions: CompositionDocument['extensions'] = [],
  overrides: CompositionDocument['overrides'] = [],
): CompositionDocument => ({ formatVersion: 1, primary, extensions, overrides });

/** 一份合法 bundle 的文本：用共享构建器，壳与工坊同一份。 */
function bundleTextOf(files: readonly PackFile[]): string {
  const validation = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues));
  if (!validation.ok) throw new Error('夹具不合法');
  return `${JSON.stringify(buildBundle(files, validation.playbook), null, 2)}\n`;
}

/** 临时来源目录里写一个包并读成 bundle 文本。 */
function bundleOf(t: TestContext, fixture: PackFixture): string {
  const root = tempDir('packs-panel-src-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = writePack(root, fixture);
  return bundleTextOf(readPackDirectory(dir));
}

/* ── list ──────────────────────────────────────────────────────── */

test('list：内置与用户包、组合槽位、版本、来源、挂载状态与分页', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    builtin: [{ id: 'builtin-one', version: '1.0.0' }],
    packages: [
      { id: 'alpha', version: '0.1.0', modules: [defaultModule({ id: 'alpha' })] },
      { id: 'beta', version: '0.2.0' },
    ],
  });

  const page = (await h.panel('list', [{ offset: 0, limit: 2 }])) as {
    total: number;
    offset: number;
    limit: number;
    packs: Array<Record<string, unknown>>;
    composition: Record<string, unknown>;
  };
  assert.equal(page.total, 3);
  assert.equal(page.packs.length, 2);

  const alpha = page.packs.find((entry) => entry['id'] === 'alpha');
  assert.ok(alpha !== undefined);
  assert.equal(alpha['effectiveOrigin'], 'user');
  assert.deepEqual(alpha['composition'], { role: 'primary', enabled: true });
  assert.equal((alpha['mount'] as { status: string }).status, 'mounted');
  assert.equal((alpha['summary'] as { modules: number }).modules, 1);
  assert.equal((alpha['summary'] as { tools: number }).tools, 1);

  const second = (await h.panel('list', [{ offset: 2, limit: 2 }])) as {
    packs: Array<Record<string, unknown>>;
  };
  assert.deepEqual(
    second.packs.map((entry) => entry['id']),
    ['builtin-one'],
  );

  // 分页参数有界：limit 必须在 1–100。
  await assert.rejects(h.panel('list', [{ limit: 0 }]), /limit/);
  await assert.rejects(h.panel('list', [{ offset: -1 }]), /offset/);
});

/* ── select / 扩展 ─────────────────────────────────────────────── */

test('select 与 setExtension：改组合并立即重挂载', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0' }, { id: 'beta', version: '0.2.0' }],
  });

  const selected = (await h.panel('select', [{ packId: 'beta', role: 'primary' }])) as {
    document: CompositionDocument;
  };
  assert.equal(selected.document.primary, 'beta');

  const withExtension = (await h.panel('setExtension', [{ packId: 'alpha', enabled: true }])) as {
    document: CompositionDocument;
  };
  assert.deepEqual(withExtension.document.extensions, [{ id: 'alpha', enabled: true }]);

  const list = (await h.panel('list', [])) as {
    packs: Array<{ id: string; composition: { role: string } | null }>;
  };
  assert.equal(list.packs.find((entry) => entry.id === 'beta')?.composition?.role, 'primary');
  assert.equal(list.packs.find((entry) => entry.id === 'alpha')?.composition?.role, 'extension');

  // 不存在或非法的包不写组合。
  await assert.rejects(h.panel('select', [{ packId: 'ghost' }]), /包不可用/);
  await assert.rejects(h.panel('select', [{ packId: 'beta', role: 'other' }]), /role/);
});

/* ── 组合预览 / 保存 / 回退 ────────────────────────────────────── */

test('组合：预览列出受影响的模块与权限，令牌一次性且绑定当前组合；回退单包', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [
      { id: 'alpha', version: '0.1.0', modules: [defaultModule({ id: 'alpha' })] },
      {
        id: 'beta',
        version: '0.2.0',
        modules: [
          defaultModule({
            id: 'beta',
            tools: [
              {
                id: 'beta_read',
                permissions: ['dictionary.read_current_session', 'session.read'],
              },
            ],
          }),
        ],
      },
    ],
  });
  const document = documentOf('alpha', [{ id: 'beta', enabled: true }]);

  const preview = (await h.panel('previewComposition', [document])) as {
    token: string;
    lines: string[];
    impact: {
      packsAdded: string[];
      modulesAdded: Array<{ packId: string; moduleId: string }>;
      toolsAdded: Array<{ packId: string; toolId: string }>;
    };
  };
  assert.deepEqual(preview.impact.packsAdded, ['beta']);
  assert.ok(preview.impact.modulesAdded.some((item) => item.packId === 'beta'));
  assert.ok(preview.impact.toolsAdded.some((item) => item.packId === 'beta'));
  assert.match(preview.lines.join('\n'), /新增包：beta/);
  assert.match(preview.lines.join('\n'), /权限新增：session\.read/);

  // 没有令牌不能保存。
  await assert.rejects(h.panel('saveComposition', [{ document }]), /令牌/);

  await h.panel('saveComposition', [{ document, token: preview.token }]);
  assert.equal(existsSync(h.compositionPath), true);
  // 令牌一次性。
  await assert.rejects(
    h.panel('saveComposition', [{ document, token: preview.token }]),
    /无效或已使用/,
  );

  // 旧令牌 + 已变化的当前组合：拒绝。
  const oldPreview = (await h.panel('previewComposition', [documentOf('alpha')])) as { token: string };
  const otherDocument = documentOf('beta', [{ id: 'alpha', enabled: true }]);
  const otherPreview = (await h.panel('previewComposition', [otherDocument])) as { token: string };
  await h.panel('saveComposition', [{ document: otherDocument, token: otherPreview.token }]);
  await assert.rejects(
    h.panel('saveComposition', [{ document: documentOf('alpha'), token: oldPreview.token }]),
    /预览后已变化/,
  );

  // 回退单包：写回 activePack 的单包组合。
  const reset = (await h.panel('resetComposition', [])) as { document: CompositionDocument };
  assert.equal(reset.document.primary, 'alpha');
  assert.deepEqual(reset.document.extensions, []);
});

/* ── 四源导入 ─────────────────────────────────────────────────── */

test('四源导入：本地目录、粘贴文本、FFA 信封逐源预览并安装', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0' }],
  });

  // 本地目录
  const sourceRoot = tempDir('packs-panel-local-');
  t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const localDir = writePack(sourceRoot, { id: 'from-local', version: '1.0.0' });
  const local = (await h.panel('importPlan', [{ source: { kind: 'local', path: localDir } }])) as {
    ok: boolean;
    reason?: string;
    preview: { token: string; id: string; source: string };
  };
  assert.equal(local.ok, true, local.reason);
  assert.equal(local.preview.source, 'local');
  const localApplied = (await h.panel('importApply', [{ token: local.preview.token }])) as {
    ok: boolean;
    id: string;
  };
  assert.equal(localApplied.ok, true);
  assert.equal(existsSync(join(h.packsRoot, 'from-local', 'playbook.yaml')), true);

  // 粘贴文本
  const pasteText = bundleOf(t, { id: 'from-paste', version: '1.1.0' });
  const paste = (await h.panel('importPlan', [{ source: { kind: 'paste', text: pasteText } }])) as {
    ok: boolean;
    reason?: string;
    preview: { token: string; id: string; source: string };
  };
  assert.equal(paste.ok, true, paste.reason);
  assert.equal(paste.preview.source, 'paste');
  assert.equal(
    ((await h.panel('importApply', [{ token: paste.preview.token }])) as { ok: boolean }).ok,
    true,
  );

  // FFA 信封（对象信封）
  const ffaText = bundleOf(t, { id: 'from-ffa', version: '1.2.0' });
  const ffa = (await h.panel('importPlan', [
    { source: { kind: 'ffa', envelope: { item: 'demo', text: ffaText } } },
  ])) as { ok: boolean; reason?: string; preview: { token: string; source: string } };
  assert.equal(ffa.ok, true, ffa.reason);
  assert.equal(ffa.preview.source, 'ffa');
  assert.equal(
    ((await h.panel('importApply', [{ token: ffa.preview.token }])) as { ok: boolean }).ok,
    true,
  );

  // 坏来源：形状与内容都拒绝，且不建包目录。
  await assert.rejects(h.panel('importPlan', [{ source: { kind: 'paste' } }]), /text/);
  const bad = (await h.panel('importPlan', [
    { source: { kind: 'paste', text: '{"not":"a bundle"}' } },
  ])) as { ok: boolean; code: string };
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid-bundle');
});

test('网址导入：先 B 级授权、再私人原话核对、最后出网；缺一段就零请求', async (t) => {
  const calls: string[] = [];
  const bundle = bundleOf(t, { id: 'from-url', version: '1.3.0' });
  const fetch: FetchPort = async (target) => {
    calls.push(target);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => bundle,
    };
  };
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0' }],
    fetch,
    resolveHost: async () => ['93.184.216.34'],
  });
  const url = 'https://public.example/pack.json';

  // 有当轮上下文，私人原话核对才有可查的边界；这封来信不含在网址里。
  const privateText = '我的私人原话：明天去银行取钱';
  await ask(h.host, privateText, {
    senderKey: 'private:u-1',
    sessionKey: 'sess-1',
    meta: { sender: { openid: 'u-1' } },
  });
  // 再收一封：上一批成为历史，核对窗口才包含那句私人原话。
  await ask(h.host, '收到，接着说。', {
    senderKey: 'private:u-1',
    sessionKey: 'sess-1',
    meta: { sender: { openid: 'u-1' } },
  });

  // 1. 没有 B 级授权：登记请求，零请求。
  const first = (await h.panel('importPlan', [{ source: { kind: 'url', url } }])) as {
    ok: boolean;
    code: string;
    requestId?: string;
    reason: string;
  };
  assert.equal(first.ok, false);
  assert.equal(first.code, 'unauthorized');
  assert.match(first.reason, /B 级授权/);
  assert.ok(first.requestId !== undefined);
  assert.deepEqual(calls, []);

  // 2. 授权面板确认同一条请求（同一套服务与台账）。
  const pending = (await h.world.webUi().invoke?.('authorization', 'pending', [])) as Array<{
    id: string;
    tool: { toolId: string; pack: { id: string } };
  }>;
  const request = pending.find((item) => item.tool.toolId === 'packs.import_url');
  assert.ok(request !== undefined, '待确认里应有网址导入的 B 级请求');
  assert.equal(request.tool.pack.id, 'alpha');
  await h.world.webUi().invoke?.('authorization', 'confirm', [request.id]);

  // 3. 已授权：一次请求，预览成功并可安装。
  const second = (await h.panel('importPlan', [{ source: { kind: 'url', url } }])) as {
    ok: boolean;
    reason?: string;
    preview: { token: string; id: string };
  };
  assert.equal(second.ok, true, second.reason);
  assert.deepEqual(calls, [url]);
  assert.equal(
    ((await h.panel('importApply', [{ token: second.preview.token }])) as { ok: boolean }).ok,
    true,
  );

  // 4. 网址里带着私人原话（URL 编码也一样）：拒绝，零新增请求。
  calls.length = 0;
  const leakUrl = `https://public.example/${encodeURIComponent(privateText)}`;
  const leaked = (await h.panel('importPlan', [{ source: { kind: 'url', url: leakUrl } }])) as {
    ok: boolean;
    code: string;
    reason: string;
  };
  assert.equal(leaked.ok, false);
  assert.equal(leaked.code, 'unauthorized');
  assert.match(leaked.reason, /私人原话/);
  assert.deepEqual(calls, []);
});

/* ── 同 id 替换 ───────────────────────────────────────────────── */

test('同 id 内置包：默认拒绝；显式 replaceBuiltin 预览替换后写替换台账', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'builtin-pack',
    builtin: [{ id: 'builtin-pack', version: '1.0.0' }],
  });
  const text = bundleOf(t, { id: 'builtin-pack', version: '2.0.0' });

  const rejected = (await h.panel('importPlan', [{ source: { kind: 'paste', text } }])) as {
    ok: boolean;
    code: string;
    replaceBuiltinRequired: boolean;
  };
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'same-id-builtin');
  assert.equal(rejected.replaceBuiltinRequired, true);

  const allowed = (await h.panel('importPlan', [
    { source: { kind: 'paste', text }, replaceBuiltin: true },
  ])) as {
    ok: boolean;
    reason?: string;
    preview: { token: string; action: string; current: { origin: string } };
  };
  assert.equal(allowed.ok, true, allowed.reason);
  assert.equal(allowed.preview.action, 'replace-builtin');
  assert.equal(allowed.preview.current.origin, 'builtin');

  const applied = (await h.panel('importApply', [{ token: allowed.preview.token }])) as {
    ok: boolean;
  };
  assert.equal(applied.ok, true);

  const overrides = JSON.parse(
    readFileSync(join(h.dataDir, 'humanlike-remake', 'overrides.json'), 'utf8'),
  ) as { overrides: Record<string, { builtin: { version: string } }> };
  assert.equal(overrides.overrides['builtin-pack']?.builtin.version, '1.0.0');

  const list = (await h.panel('list', [])) as {
    packs: Array<{ id: string; effectiveOrigin: string; replaced: boolean }>;
  };
  const entry = list.packs.find((item) => item.id === 'builtin-pack');
  assert.equal(entry?.effectiveOrigin, 'user');
  assert.equal(entry?.replaced, true);
});

/* ── 卸载 ─────────────────────────────────────────────────────── */

test('卸载：只删用户包目录；state/collections、授权、回执、替换台账保留；内置包不可卸', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'user-pack',
    builtin: [{ id: 'builtin-pack', version: '1.0.0' }],
    packages: [{ id: 'user-pack', version: '0.5.0' }],
    composition: documentOf('user-pack'),
    settings: {
      grants: [{ packId: 'user-pack', packVersion: '0.5.0', toolId: 'lookup_local' }],
    },
  });
  const stateDir = join(h.dataDir, 'humanlike-remake', 'state', 'user-pack', 'lookup');
  const collectionsDir = join(h.dataDir, 'humanlike-remake', 'collections', 'user-pack');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(collectionsDir, { recursive: true });
  writeFileSync(join(stateDir, 'value.json'), '{"keep":true}', 'utf8');
  writeFileSync(join(collectionsDir, 'rows.json'), '{"keep":true}', 'utf8');

  // 先真的执行一次只读工具，留下一条回执：卸载后回执必须还在。
  const executed = await callExec(
    h.world,
    {
      operationId: 'op-uninstall-seed',
      packVersion: '0.5.0',
      moduleId: 'lookup',
      toolId: 'lookup_local',
      args: { term: '蓝灯' },
    },
    'sess-1',
  );
  assert.equal(isFailed(executed), false, textOf(executed));

  // 内置包不可卸。
  const builtin = (await h.panel('uninstallPlan', [{ packId: 'builtin-pack' }])) as {
    ok: boolean;
    code: string;
  };
  assert.equal(builtin.ok, false);
  assert.equal(builtin.code, 'builtin');

  const preview = (await h.panel('uninstallPlan', [{ packId: 'user-pack' }])) as {
    ok: boolean;
    preview: {
      token: string;
      deleteDirectory: boolean;
      keeps: string[];
      composition: { changed: boolean; after: CompositionDocument };
      writable: boolean;
    };
  };
  assert.equal(preview.ok, true);
  assert.equal(preview.preview.deleteDirectory, true);
  assert.ok(preview.preview.keeps.some((line) => line.includes('state/user-pack')));
  assert.ok(preview.preview.keeps.some((line) => line.includes('授权台账')));
  assert.equal(preview.preview.writable, true);
  assert.equal(preview.preview.composition.changed, true);
  assert.equal(preview.preview.composition.after.primary, '');

  const applied = (await h.panel('uninstallApply', [{ token: preview.preview.token }])) as {
    ok: boolean;
    deletedDirectory: boolean;
    kept: string[];
  };
  assert.equal(applied.ok, true);
  assert.equal(applied.deletedDirectory, true);

  assert.equal(existsSync(join(h.packsRoot, 'user-pack')), false, '包目录应删除');
  assert.equal(existsSync(stateDir), true, 'state 不删');
  assert.equal(existsSync(join(collectionsDir, 'rows.json')), true, 'collections 不删');
  const settings = readFileSync(join(h.dataDir, 'humanlike-remake', 'settings.json'), 'utf8');
  assert.match(settings, /user-pack/, '授权记录不删');
  const receipts = readFileSync(join(h.dataDir, 'humanlike-remake', 'receipts.json'), 'utf8');
  assert.match(receipts, /op-uninstall-seed/, '回执不删');

  const composition = JSON.parse(readFileSync(h.compositionPath, 'utf8')) as {
    primary: string;
    extensions: unknown[];
  };
  assert.equal(composition.primary, '');
  assert.deepEqual(composition.extensions, []);
});

/* ── 只读 ─────────────────────────────────────────────────────── */

test('只读：写方法逐个拒绝并说明；只读查询仍可用', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0' }],
    writable: false,
    start: false,
  });

  const list = (await h.panel('list', [])) as {
    composition: { writable: boolean; blockedReason: string | null };
  };
  assert.equal(list.composition.writable, false);
  assert.match(list.composition.blockedReason ?? '', /旧世界|写权/);

  await assert.rejects(h.panel('select', [{ packId: 'alpha' }]), /只读|写权/);
  await assert.rejects(h.panel('setExtension', [{ packId: 'alpha' }]), /只读|写权/);
  await assert.rejects(h.panel('resetComposition', []), /只读|写权/);

  // 组合预览是只读的，但保存拒绝。
  const preview = (await h.panel('previewComposition', [documentOf('alpha')])) as {
    token: string;
    writable: boolean;
    blockedReason: string | null;
  };
  assert.equal(preview.writable, false);
  await assert.rejects(
    h.panel('saveComposition', [{ document: documentOf('alpha'), token: preview.token }]),
    /只读|写权/,
  );

  // 导入预览可读，安装拒绝。
  const sourceRoot = tempDir('packs-panel-ro-');
  t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const dir = writePack(sourceRoot, { id: 'readonly-import', version: '1.0.0' });
  const plan = (await h.panel('importPlan', [{ source: { kind: 'local', path: dir } }])) as {
    ok: boolean;
    preview: { token: string };
  };
  assert.equal(plan.ok, true);
  const applied = (await h.panel('importApply', [{ token: plan.preview.token }])) as {
    ok: boolean;
    reason: string;
  };
  assert.equal(applied.ok, false);
  assert.match(applied.reason, /只读|写权/);
  assert.equal(existsSync(join(h.packsRoot, 'readonly-import')), false);

  // 卸载预览显示只读，确认拒绝且不改组合、不删目录。
  const uninstall = (await h.panel('uninstallPlan', [{ packId: 'alpha' }])) as {
    ok: boolean;
    preview: { token: string; writable: boolean };
  };
  assert.equal(uninstall.ok, true);
  assert.equal(uninstall.preview.writable, false);
  const removed = (await h.panel('uninstallApply', [{ token: uninstall.preview.token }])) as {
    ok: boolean;
    reason: string;
  };
  assert.equal(removed.ok, false);
  assert.match(removed.reason, /只读|写权/);
  assert.equal(existsSync(join(h.packsRoot, 'alpha')), true);

  // 网址导入在只读时不登记 B 级请求。
  const url = (await h.panel('importPlan', [{ source: { kind: 'url', url: 'https://example.com/p.json' } }])) as {
    ok: boolean;
    code: string;
    reason: string;
  };
  assert.equal(url.ok, false);
  assert.equal(url.code, 'unauthorized');
  assert.match(url.reason, /只读/);
});

/* ── 坏组合档 ─────────────────────────────────────────────────── */

test('坏组合档：fail-closed 回退 activePack 单包，列表给出原因与修法', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0' }],
    start: false,
  });
  // 没有 HMAC 的组合档：不部分应用，退回 activePack 单包。
  writeFileSync(join(h.dataDir, 'humanlike-remake', 'composition.json'), '{"nope":true}\n');
  await h.world.start(h.host);

  const list = (await h.panel('list', [])) as {
    composition: {
      source: string;
      error: string | null;
      advice: string | null;
      document: CompositionDocument;
      slots: Array<{ packId: string; status: string }>;
    };
  };
  assert.equal(list.composition.source, 'fallback');
  assert.match(list.composition.error ?? '', /HMAC|签名|组合档/);
  assert.match(list.composition.advice ?? '', /修好或删除/);
  assert.equal(list.composition.document.primary, 'alpha');
  assert.ok(
    list.composition.slots.some((slot) => slot.packId === 'alpha' && slot.status === 'mounted'),
    '回退后仍按 activePack 挂载',
  );
});

/* ── 旧令牌 / 旧包内容 ─────────────────────────────────────────── */

test('旧令牌与旧包内容：一次性令牌不可重放；预览后包内容变了就拒绝', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0' }],
  });

  // 1. 令牌重放：第一次安装成功，第二次同令牌拒绝。
  const sourceRoot = tempDir('packs-panel-old-');
  t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const dir = writePack(sourceRoot, { id: 'replay', version: '1.0.0' });
  const plan = (await h.panel('importPlan', [{ source: { kind: 'local', path: dir } }])) as {
    preview: { token: string };
  };
  assert.equal(
    ((await h.panel('importApply', [{ token: plan.preview.token }])) as { ok: boolean }).ok,
    true,
  );
  const replay = (await h.panel('importApply', [{ token: plan.preview.token }])) as {
    ok: boolean;
    reason: string;
  };
  assert.equal(replay.ok, false);
  assert.match(replay.reason, /无效或已使用/);

  // 2. 预览后当前包内容变了：升级提案的 apply 拒绝（不拿旧预览覆盖新内容）。
  const upgradeRoot = tempDir('packs-panel-upgrade-');
  t.after(() => rmSync(upgradeRoot, { recursive: true, force: true }));
  const upgrade = writePack(upgradeRoot, { id: 'alpha', version: '0.2.0' });
  const upgradePlan = (await h.panel('importPlan', [
    { source: { kind: 'local', path: upgrade } },
  ])) as { ok: boolean; reason?: string; preview: { token: string } };
  assert.equal(upgradePlan.ok, true, upgradePlan.reason);
  // 改掉已安装包的内容（模拟预览后有人动了包目录）。
  writeFileSync(
    join(h.packsRoot, 'alpha', 'modules', 'lookup', 'prompt.md'),
    '预览后改过的正文。\n',
    'utf8',
  );
  const stale = (await h.panel('importApply', [{ token: upgradePlan.preview.token }])) as {
    ok: boolean;
    reason: string;
  };
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /预览后已变化|包在预览后已变化/);

  // 3. 卸载预览后包内容变了：拒绝。
  const uninstallPreview = (await h.panel('uninstallPlan', [{ packId: 'alpha' }])) as {
    ok: boolean;
    preview: { token: string };
  };
  assert.equal(uninstallPreview.ok, true);
  writeFileSync(
    join(h.packsRoot, 'alpha', 'modules', 'lookup', 'prompt.md'),
    '又改了一次。\n',
    'utf8',
  );
  const uninstallStale = (await h.panel('uninstallApply', [
    { token: uninstallPreview.preview.token },
  ])) as { ok: boolean; reason: string };
  assert.equal(uninstallStale.ok, false);
  assert.match(uninstallStale.reason, /预览后已变化/);
  assert.equal(existsSync(join(h.packsRoot, 'alpha')), true);
});


test('包根配歪时卸载拒绝：不拿壳的台账与状态目录当包删（审查 H10）', async (t) => {
  for (const packsRoot of ['.', 'humanlike-remake']) {
    const h = await packsHarness(t, { activePack: 'main-pack', packsRoot, start: false });
    const namespace = join(h.dataDir, 'humanlike-remake');
    for (const packId of ['humanlike-remake', 'settings.json', 'state', 'packs']) {
      const plan = (await h.panel('uninstallPlan', [{ packId }])) as {
        ok: boolean;
        reason?: string;
      };
      assert.equal(plan.ok, false, `包根 ${packsRoot} 下卸载 ${packId} 必须被拒`);
      assert.ok((plan.reason ?? '').length > 0, '拒绝要给原因');
    }
    assert.equal(existsSync(namespace), true, '壳命名空间必须还在');
  }
});


/* ── 主包与扩展不撞 id、包根热改（审查 M13 / M14） ────────────── */

test('主包与扩展不撞同一个 id：升主包摘掉扩展项，反向加扩展给明话（审查 M13）', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [
      { id: 'alpha', version: '0.1.0', modules: [defaultModule({ id: 'alpha' })] },
      { id: 'beta', version: '0.2.0', modules: [defaultModule({ id: 'beta' })] },
    ],
  });
  await h.panel('setExtension', [{ packId: 'beta', enabled: true }]);
  const promoted = (await h.panel('select', [{ packId: 'beta', role: 'primary' }])) as {
    document: CompositionDocument;
  };
  assert.equal(promoted.document.primary, 'beta');
  assert.deepEqual(promoted.document.extensions, [], '升主包时要把它从扩展清单摘掉');
  await assert.rejects(h.panel('setExtension', [{ packId: 'beta', enabled: true }]), /已经是主包/);
  await assert.rejects(h.panel('select', [{ packId: 'beta', role: 'extension' }]), /已经是主包/);
});

test('包根热改后面板与 World 看同一个根：list 与卸载都按新根（审查 M14）', async (t) => {
  const h = await packsHarness(t, {
    activePack: 'alpha',
    packages: [{ id: 'alpha', version: '0.1.0', modules: [defaultModule({ id: 'alpha' })] }],
  });
  const before = (await h.panel('list', [])) as { packs: Array<{ id: string; origin: string }> };
  assert.ok(before.packs.some((entry) => entry.id === 'alpha'));

  // 宿主热改配置段：同一个对象原地改，再刷新。
  const altRoot = join(h.dataDir, 'humanlike-remake', 'alt-packs');
  writePack(altRoot, { id: 'gamma', version: '0.3.0', modules: [defaultModule({ id: 'gamma' })] });
  (h.cfg as { packsRoot: string }).packsRoot = 'humanlike-remake/alt-packs';
  await h.world.refresh();
  const after = (await h.panel('list', [])) as { packs: Array<{ id: string }> };
  assert.ok(after.packs.some((entry) => entry.id === 'gamma'), '面板应列出新根里的包');
  assert.equal(after.packs.some((entry) => entry.id === 'alpha'), false, '旧根的包不再算已安装');
  const plan = (await h.panel('uninstallPlan', [{ packId: 'gamma' }])) as { ok?: boolean; dir?: string };
  assert.ok(JSON.stringify(plan).includes('alt-packs'), `卸载计划应指向新根：${JSON.stringify(plan)}`);
});

test('升级装包后迁移报告不被刷新盖掉：保留的授权仍列在授权面板上（审查 L5）', async (t) => {
  const modules = [defaultModule({ id: 'lookup', tools: [{ id: 'lookup_local' }] })];
  const h = await packsHarness(t, {
    activePack: 'main-pack',
    packages: [{ id: 'main-pack', version: '0.1.0', modules }],
    settings: {
      grants: [{ packId: 'main-pack', packVersion: '0.1.0', toolId: 'lookup_local' }],
    },
  });
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined);
  const authState = async (): Promise<{
    grants: Array<{ tool: { pack: { version: string } } }>;
    migration: { lines: string[] } | null;
  }> => (await invoke('authorization', 'state', [])) as never;

  // 升级前这条 A 级授权真的能用。
  const before = await callExec(
    h.world,
    { operationId: 'op-l5-before', packVersion: '0.1.0', moduleId: 'lookup', toolId: 'lookup_local', args: { term: '蓝灯' } },
    'sess-1',
  );
  assert.equal(isFailed(before), false, textOf(before));

  const text = bundleOf(t, { id: 'main-pack', version: '0.2.0', modules });
  const plan = (await h.panel('importPlan', [{ source: { kind: 'paste', text } }])) as {
    ok: boolean;
    reason?: string;
    preview: { token: string };
  };
  assert.equal(plan.ok, true, plan.reason);
  const applied = (await h.panel('importApply', [{ token: plan.preview.token }])) as {
    ok: boolean;
    reason?: string;
  };
  assert.equal(applied.ok, true, applied.reason);

  // 装包管线自己迁过授权：报告要留着，随后的刷新拿已迁完的台账再算只会得到空计划。
  const report = (await authState()).migration;
  assert.ok(report, '升级后授权面板仍有迁移报告');
  assert.match(report.lines.join('\n'), /授权迁移：保留 1 条；重问 0 条/);
  assert.match(report.lines.join('\n'), /保留：lookup_local/);
  await h.world.refresh();
  const again = (await authState()).migration;
  assert.ok(again, '再刷新一次也不能把报告刷没');
  assert.match(again.lines.join('\n'), /保留：lookup_local/);

  // 授权真的迁到了新版本键：新键下能直接执行。
  const after = await callExec(
    h.world,
    { operationId: 'op-l5-after', packVersion: '0.2.0', moduleId: 'lookup', toolId: 'lookup_local', args: { term: '蓝灯' } },
    'sess-1',
  );
  assert.equal(isFailed(after), false, textOf(after));
  assert.deepEqual((await authState()).grants.map((grant) => grant.tool.pack.version), ['0.2.0']);
});

test('确认目标和旧预览不一致时，安装与卸载都拒绝，令牌即刻失效', async (t) => {
  const h = await packsHarness(t, { activePack: 'alpha', packages: [{ id: 'alpha' }] });
  const source = { kind: 'paste', text: bundleOf(t, { id: 'bravo' }) };
  for (const [method, arg] of [['import', { source }], ['uninstall', { packId: 'alpha' }]] as const) {
    const plan = await h.panel(method + 'Plan', [arg]) as { ok: boolean; preview: { token: string } };
    assert.equal(plan.ok, true);
    const token = plan.preview.token;
    const changed = await h.panel(method + 'Apply', [{ token, packId: 'other' }]) as { ok: boolean; reason: string };
    assert.equal(changed.ok, false);
    assert.match(changed.reason, /与预览不一致/);
    const replay = await h.panel(method + 'Apply', [{ token }]) as { ok: boolean };
    assert.equal(replay.ok, false);
    assert.equal(existsSync(join(h.packsRoot, 'alpha', 'playbook.yaml')), true);
    assert.equal(existsSync(join(h.packsRoot, 'bravo')), false);
  }
});

test('卸载不能把两次读取失败误判为内容相同，仍能卸载可读的坏清单', async (t) => {
  const h = await packsHarness(t, { packages: [{ id: 'alpha' }] });
  const dir = join(h.packsRoot, 'alpha');
  const file = join(dir, 'large.md');
  writeFileSync(file, 'x'.repeat(512 * 1024 + 1));
  const bad = await h.panel('uninstallPlan', [{ packId: 'alpha' }]) as { ok: boolean; code: string };
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'unreadable');
  assert.ok(existsSync(file));
  rmSync(file);
  writeFileSync(join(dir, 'playbook.yaml'), 'broken: [');
  const plan = await h.panel('uninstallPlan', [{ packId: 'alpha' }]) as {
    ok: boolean; preview: { fingerprint: string; readError: string; token: string };
  };
  assert.ok(plan.ok);
  assert.match(plan.preview.fingerprint, /^[a-f0-9]{64}$/);
  assert.match(plan.preview.readError, /校验失败/);
  const result = await h.panel('uninstallApply', [{ token: plan.preview.token, packId: 'alpha' }]) as { ok: boolean };
  assert.equal(result.ok, true);
  assert.equal(existsSync(dir), false);
});

type RegistryView = {
  writable: boolean;
  error: string | null;
  candidates: { ref: string; fingerprint: string; match: string; previewId: string }[];
  versions: { fingerprint: string }[];
  active: { ref: string; version: { fingerprint: string } }[];
  pins: Record<string, string>;
};

async function templateFixture(t: TestContext) {
  const h = await packsHarness(t, { activePack: 'sample', packages: [{ id: 'sample' }] });
  const root = join(h.packsRoot, 'sample');
  const path = join(root, 'playbook.yaml');
  writeFileSync(path, readFileSync(path, 'utf8')
    + '\ntemplates:\n  - name: salutation\n    version: 1.0.0\n    files: [modules/lookup/prompt.md]\n');
  const view = () => h.panel('templates', [{ packId: 'sample' }]) as Promise<RegistryView>;
  const register = (previewId: string, resolve?: 'keep' | 'replace') =>
    h.panel('templateRegister', [{ packId: 'sample', name: 'salutation', previewId, resolve }]) as
      Promise<{ ok: boolean; registered: boolean; code?: string }>;
  return { h, root, path, view, register, prompt: join(root, 'modules', 'lookup', 'prompt.md') };
}

test('版柜以文件内容认版，覆盖要确认，钉版跨重读，撤销不删原包', async (t) => {
  const { h, path, view, register, prompt } = await templateFixture(t);
  const first = (await view()).candidates[0]!;
  assert.equal(first.match, 'fresh');
  assert.equal(first.ref, 'sample:salutation');
  const { ref, fingerprint } = first;
  assert.ok((await register(first.previewId)).registered);
  await assert.rejects(register(first.previewId), /版柜在预览后发生变化/);
  const same = (await view()).candidates[0]!;
  assert.equal(same.match, 'same');
  assert.equal((await register(same.previewId)).registered, false);
  assert.equal((await view()).versions.length, 1);
  await h.panel('templatePin', [{ ref, fingerprint, previousPin: null }]);
  await assert.rejects(register(same.previewId), /版柜在预览后发生变化/);
  writeFileSync(prompt, '版本号一样，但正文已经换了。');
  const newer = (await view()).candidates[0]!;
  assert.equal(newer.match, 'conflict');
  assert.notEqual(newer.fingerprint, fingerprint);
  assert.equal((await register(newer.previewId)).code, 'conflict');
  assert.equal((await register(newer.previewId, 'keep')).registered, false);
  assert.equal((await view()).versions.length, 1);
  assert.ok((await register(newer.previewId, 'replace')).registered);
  assert.equal((await view()).active[0]?.version.fingerprint, fingerprint);
  await assert.rejects(h.panel('templatePin', [{ ref, previousPin: null }]), /发生变化/);
  await h.panel('templatePin', [{ ref, previousPin: fingerprint }]);
  assert.equal((await view()).active[0]?.version.fingerprint, newer.fingerprint);
  await h.panel('templateRevoke', [{ ref, fingerprint: newer.fingerprint }]);
  assert.equal((await view()).active[0]?.version.fingerprint, fingerprint);
  await h.panel('templateRevoke', [{ ref, fingerprint }]);
  assert.deepEqual((await view()).versions, []);
  assert.ok(existsSync(path));
  assert.equal(readFileSync(prompt, 'utf8'), '版本号一样，但正文已经换了。');
  await assert.rejects(h.panel('templateRevoke', [{ ref: 'minimal' }]), /内置/);
});

test('预览后原模板变化要重读，版柜文件损坏时不允许覆盖', async (t) => {
  const { h, view, register, prompt } = await templateFixture(t);
  const candidate = (await view()).candidates[0]!;
  assert.match(candidate.previewId, /^[a-f0-9]{64}$/);
  writeFileSync(prompt, '用户预览后换了内容');
  await assert.rejects(register(candidate.previewId, 'replace'), /预览后发生变化/);
  assert.deepEqual((await view()).versions, []);
  const file = templateRegistryPath(h.dataDir);
  for (const bad of ['{', '{"formatVersion":1,"versions":[],"pins":{"bad":"unknown"}}', '{"formatVersion":2}']) {
    writeFileSync(file, bad);
    const result = await view();
    assert.equal(result.writable, false);
    assert.ok(result.error);
    await assert.rejects(register(result.candidates[0]!.previewId), /登记模板被拒：模板版柜/);
    assert.equal(readFileSync(file, 'utf8'), bad);
  }
});
