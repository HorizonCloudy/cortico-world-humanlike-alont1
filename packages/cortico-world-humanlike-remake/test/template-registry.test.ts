/**
 * 模板版柜（壳侧）：认版靠指纹、三种认版结果、登记 / 撤销 / 钉版、只读闸与坏文件。
 *
 * 全部用临时目录与合成包：不执行包内任何内容，撤销登记不删包文件。
 * 抽屉转发也走一遍：转发与直调结果逐字相同，判据都在原处。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { createWebUi } from 'cortico/web/client/ui/index.ts';
import { templateFingerprint, type PackFile } from 'humanlike-playbook-schema';
import { PACKS_PANEL } from '../src/index.ts';
import {
  EMPTY_TEMPLATE_REGISTRY,
  activeVersion,
  readTemplateRegistry,
  templateCandidates,
  templateRegistryPath,
  withTemplatePin,
  withTemplateVersion,
  withoutTemplatePin,
  withoutTemplateVersion,
  type TemplateCandidate,
  type TemplateRegistry,
} from '../src/packs/templates.ts';
import { DESK_FORWARD_TABLE } from '../src/desk.ts';
import client from '../webui/client.js';
import { packHarness, type PackHarness } from './helpers/pack-harness.ts';
import { writeSettings, type SettingsSeed } from './helpers/grants.ts';
import { tempDir, writePack, type PackFixture } from './helpers/pack.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

const TEMPLATE_FILES: PackFile[] = [
  { path: 'templates/extra/playbook.yaml', text: 'id: extra\n' },
  { path: 'templates/extra/notes.md', text: '这块版的说明。\n' },
];

/** 在写好的包目录里补一段 templates 声明与它的文件。共享夹具不动。 */
function addTemplate(
  dir: string,
  options: { name?: string; version?: string; files?: readonly PackFile[] } = {},
): void {
  const name = options.name ?? 'extra';
  const files = options.files ?? TEMPLATE_FILES;
  for (const file of files) {
    const full = join(dir, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.text, 'utf8');
  }
  const root = join(dir, 'playbook.yaml');
  const block = [
    'templates:',
    `  - name: ${name}`,
    `    version: '${options.version ?? '0.1.0'}'`,
    `    files: [${files.map((file) => file.path).join(', ')}]`,
    '',
  ].join('\n');
  writeFileSync(root, `${readFileSync(root, 'utf8')}${block}`, 'utf8');
}

interface RegistryHarness extends PackHarness {
  readonly packsRoot: string;
  readonly packDir: string;
  readonly panel: (method: string, args?: unknown[]) => Promise<unknown>;
  readonly desk: (method: string, args?: unknown[]) => Promise<unknown>;
}

async function harness(
  t: TestContext,
  options: { writable?: boolean; settings?: SettingsSeed; template?: boolean } = {},
): Promise<RegistryHarness> {
  const packageDir = tempDir('tpl-reg-pkg-');
  t.after(() => rmSync(packageDir, { recursive: true, force: true }));
  mkdirSync(join(packageDir, 'packs'), { recursive: true });
  const h = await packHarness(t, {
    dataDirPrefix: 'tpl-reg-',
    botDirPrefix: 'tpl-reg-bot-',
    cfg: { enabled: true, activePack: 'main-pack', packsRoot: '', compositionFile: '' },
    writeSettings: (path, now) => writeSettings(path, options.settings ?? {}, now),
    packageDir,
    start: false,
  });
  if (options.writable === false) {
    writeFileSync(
      join(h.botDir, 'config.json'),
      JSON.stringify({ worlds: { humanlike: { enabled: true } } }),
    );
  }
  const packsRoot = join(h.dataDir, 'humanlike-remake', 'packs');
  const fixture: PackFixture = { id: 'main-pack' };
  const packDir = writePack(packsRoot, fixture);
  if (options.template !== false) addTemplate(packDir);
  if (options.writable !== false) await h.world.start(h.host);
  const invoke = h.world.webUi().invoke;
  assert.ok(invoke !== undefined, '壳没有面板 RPC');
  return {
    ...h,
    packsRoot,
    packDir,
    panel: (method, args = []) => invoke(PACKS_PANEL, method, args),
    desk: (method, args = []) => invoke('desk-content', 'call', [PACKS_PANEL, method, args]),
  };
}

interface TemplatesView {
  readonly builtin: readonly string[];
  readonly versions: readonly { ref: string; fingerprint: string; files: readonly string[] }[];
  readonly pins: Readonly<Record<string, string>>;
  readonly candidates: readonly {
    ref: string;
    name: string;
    packId: string;
    match: string;
    fingerprint: string;
    lines: readonly string[];
  }[];
  readonly error: string | null;
  readonly writable: boolean;
  readonly blockedReason: string | null;
}

const viewOf = async (h: RegistryHarness): Promise<TemplatesView> =>
  (await h.panel('templates')) as TemplatesView;

const FINGERPRINT = templateFingerprint(TEMPLATE_FILES);
const REF = 'main-pack:extra';

const candidate = (overrides: Partial<TemplateCandidate> = {}): TemplateCandidate => ({
  ref: REF,
  packId: 'main-pack',
  name: 'extra',
  version: '0.1.0',
  fingerprint: FINGERPRINT,
  files: TEMPLATE_FILES.map((file) => file.path),
  match: 'fresh',
  existing: [],
  lines: [],
  ...overrides,
});

/* ── 认版（纯函数） ─────────────────────────────────────────────── */

test('三种认版结果：同一块版不问，同名不同版摆出来，新的一块版登记', () => {
  const fresh = templateCandidates('main-pack', [{ name: 'extra', version: '0.1.0', files: [], fingerprint: FINGERPRINT }], EMPTY_TEMPLATE_REGISTRY);
  assert.equal(fresh[0]?.match, 'fresh');

  const registered = withTemplateVersion(EMPTY_TEMPLATE_REGISTRY, candidate(), '2026-12-21T08:00:00.000Z');
  const declaration = { name: 'extra', version: '0.1.0', files: [], fingerprint: FINGERPRINT };
  const same = templateCandidates('main-pack', [declaration], registered);
  assert.equal(same[0]?.match, 'same');
  assert.match(same[0]?.lines.join(' ') ?? '', /不问你/);

  const conflict = templateCandidates('main-pack', [{ ...declaration, fingerprint: 'b'.repeat(64) }], registered);
  assert.equal(conflict[0]?.match, 'conflict');
  assert.equal(conflict[0]?.existing.length, 1);
  assert.match(conflict[0]?.lines.join(' ') ?? '', /不替你选/);
})

test('同一块版重复登记不追加；换版把旧版留在版柜里', () => {
  const once = withTemplateVersion(EMPTY_TEMPLATE_REGISTRY, candidate(), '2026-12-21T08:00:00.000Z');
  assert.equal(withTemplateVersion(once, candidate(), '2026-12-21T09:00:00.000Z'), once);
  const twice = withTemplateVersion(
    once,
    candidate({ fingerprint: 'b'.repeat(64), version: '0.2.0', match: 'conflict' }),
    '2026-12-21T09:00:00.000Z',
  );
  assert.equal(twice.versions.length, 2);
  assert.equal(activeVersion(twice, REF)?.fingerprint, 'b'.repeat(64), '默认用最新登记的那块');
  const pinned = withTemplatePin(twice, REF, FINGERPRINT);
  assert.equal(activeVersion(pinned, REF)?.fingerprint, FINGERPRINT, '钉住旧版后换版不静默生效');
  assert.equal(withoutTemplatePin(pinned, REF).pins[REF], undefined);
})

test('钉版只认版柜里有的指纹；撤销只删条目，钉版记录跟着清', () => {
  const once = withTemplateVersion(EMPTY_TEMPLATE_REGISTRY, candidate(), '2026-12-21T08:00:00.000Z');
  assert.equal(withTemplatePin(once, REF, 'c'.repeat(64)), once, '不存在的指纹不写进去');
  const pinned = withTemplatePin(once, REF, FINGERPRINT);
  const revoked = withoutTemplateVersion(pinned, REF, FINGERPRINT);
  assert.deepEqual(revoked.versions, []);
  assert.equal(revoked.pins[REF], undefined);
  // 只撤一块时，别的版与它的钉版记录留着。
  const twice = withTemplateVersion(once, candidate({ fingerprint: 'b'.repeat(64) }), '2026-12-21T09:00:00.000Z');
  const partial = withoutTemplateVersion(withTemplatePin(twice, REF, 'b'.repeat(64)), REF, FINGERPRINT);
  assert.equal(partial.versions.length, 1);
  assert.equal(partial.pins[REF], 'b'.repeat(64));
})

test('版柜文件：缺失按空版柜，坏 JSON / 坏记录 / 悬空钉版都带回原因', () => {
  const dir = tempDir('tpl-reg-file-');
  try {
    assert.deepEqual(readTemplateRegistry(dir), { registry: EMPTY_TEMPLATE_REGISTRY });
    const path = templateRegistryPath(dir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ 坏 JSON', 'utf8');
    assert.match(readTemplateRegistry(dir).error ?? '', /不是合法 JSON/);
    writeFileSync(path, JSON.stringify({ formatVersion: 2, versions: [] }), 'utf8');
    assert.match(readTemplateRegistry(dir).error ?? '', /格式版本不受支持/);
    writeFileSync(path, JSON.stringify({ formatVersion: 1, versions: [{ ref: 'x' }] }), 'utf8');
    assert.match(readTemplateRegistry(dir).error ?? '', /损坏的记录/);
    writeFileSync(
      path,
      JSON.stringify({ formatVersion: 1, versions: [], pins: { [REF]: FINGERPRINT } }),
      'utf8',
    );
    assert.match(readTemplateRegistry(dir).error ?? '', /钉住的版不在版柜里/);
    // 内置版号不许出现在版柜里。
    writeFileSync(
      path,
      JSON.stringify({
        formatVersion: 1,
        versions: [{ ref: 'minimal', packId: 'minimal', name: 'x', version: '0.1.0', fingerprint: FINGERPRINT, files: ['a.md'], registeredAt: 'now' }],
      }),
      'utf8',
    );
    assert.match(readTemplateRegistry(dir).error ?? '', /损坏的记录/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})

/* ── 面板 RPC ───────────────────────────────────────────────────── */

test('templates：给内置版名单、包里的候选与空版柜；没声明模板的包不假造候选', async (t) => {
  const h = await harness(t);
  const view = await viewOf(h);
  assert.deepEqual(view.builtin, ['minimal', 'family']);
  assert.deepEqual(view.versions, []);
  assert.equal(view.error, null);
  assert.equal(view.candidates.length, 1);
  assert.equal(view.candidates[0]?.ref, REF);
  assert.equal(view.candidates[0]?.match, 'fresh');
  assert.equal(view.candidates[0]?.fingerprint, FINGERPRINT);

  const bare = await harness(t, { template: false });
  assert.deepEqual((await viewOf(bare)).candidates, []);
})

test('登记 → 同一块版不再问 → 撤销只删条目不删包文件', async (t) => {
  const h = await harness(t);
  const registered = (await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra' }])) as {
    ok: boolean;
    registered: boolean;
    lines: readonly string[];
  };
  assert.equal(registered.ok, true);
  assert.equal(registered.registered, true);
  assert.match(registered.lines.join(' '), /不删包文件/);
  const afterRegister = await viewOf(h);
  assert.equal(afterRegister.versions.length, 1);
  assert.equal(afterRegister.candidates[0]?.match, 'same');

  const again = (await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra' }])) as { registered: boolean };
  assert.equal(again.registered, false, '同一块版不重复登记');

  const revoked = (await h.panel('templateRevoke', [{ ref: REF, fingerprint: FINGERPRINT }])) as { revoked: number };
  assert.equal(revoked.revoked, 1);
  assert.deepEqual((await viewOf(h)).versions, []);
  for (const file of TEMPLATE_FILES) {
    assert.ok(existsSync(join(h.packDir, file.path)), `包文件必须还在：${file.path}`);
  }
  assert.ok(existsSync(join(h.packDir, 'playbook.yaml')));
})

test('同名不同版：先摆两块版，没明确选就不写；replace 登记新版，keep 一个字不改', async (t) => {
  const h = await harness(t);
  await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra' }]);
  // 改一份模板文件：指纹变了就是换版。
  writeFileSync(join(h.packDir, 'templates/extra/notes.md'), '改了说明。\n', 'utf8');

  const conflict = (await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra' }])) as {
    ok: boolean;
    code: string;
    incoming: { fingerprint: string };
    existing: readonly { fingerprint: string }[];
    lines: readonly string[];
  };
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'conflict');
  assert.equal(conflict.existing[0]?.fingerprint, FINGERPRINT);
  assert.notEqual(conflict.incoming.fingerprint, FINGERPRINT);
  assert.match(conflict.lines.join(' '), /不替你选/);
  assert.equal((await viewOf(h)).versions.length, 1, '没选就不写');

  const keep = (await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra', resolve: 'keep' }])) as { registered: boolean };
  assert.equal(keep.registered, false);
  assert.equal((await viewOf(h)).versions.length, 1);

  const replace = (await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra', resolve: 'replace' }])) as { registered: boolean };
  assert.equal(replace.registered, true);
  const view = await viewOf(h);
  assert.equal(view.versions.length, 2, '旧版留着，不静默覆盖');
  assert.equal(view.candidates[0]?.match, 'same');
})

test('钉版与解除：钉住旧版后换版不静默生效；不存在的指纹被拒', async (t) => {
  const h = await harness(t);
  await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra' }]);
  const pinned = (await h.panel('templatePin', [{ ref: REF, fingerprint: FINGERPRINT }])) as { pinned: string };
  assert.equal(pinned.pinned, FINGERPRINT);
  assert.equal((await viewOf(h)).pins[REF], FINGERPRINT);

  writeFileSync(join(h.packDir, 'templates/extra/notes.md'), '又改了。\n', 'utf8');
  await h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra', resolve: 'replace' }]);
  assert.equal((await viewOf(h)).pins[REF], FINGERPRINT, '换版不动钉版记录');

  await assert.rejects(
    () => h.panel('templatePin', [{ ref: REF, fingerprint: 'c'.repeat(64) }]),
    /版柜里没有这块版/,
  );
  const unpinned = (await h.panel('templatePin', [{ ref: REF }])) as { pinned: string | null };
  assert.equal(unpinned.pinned, null);
  assert.equal((await viewOf(h)).pins[REF], undefined);
})

test('内置版不可覆盖：版号是内置名时登记、撤销、钉版都拒', async (t) => {
  const h = await harness(t);
  for (const method of ['templateRevoke', 'templatePin']) {
    await assert.rejects(() => h.panel(method, [{ ref: 'minimal' }]), /内置版/, method);
    await assert.rejects(() => h.panel(method, [{ ref: 'family' }]), /内置版/, method);
  }
  await assert.rejects(
    () => h.panel('templateRegister', [{ packId: 'main-pack', name: 'minimal' }]),
    /没有声明模板/,
  );
})

test('只读时三个写方法都拒并说明，版柜一个字没改', async (t) => {
  const h = await harness(t, { writable: false });
  const view = await viewOf(h);
  assert.equal(view.writable, false);
  assert.ok(view.blockedReason !== null);
  const writes: ReadonlyArray<readonly [string, readonly unknown[]]> = [
    ['templateRegister', [{ packId: 'main-pack', name: 'extra' }]],
    ['templateRevoke', [{ ref: REF }]],
    ['templatePin', [{ ref: REF, fingerprint: FINGERPRINT }]],
  ];
  for (const [method, args] of writes) {
    await assert.rejects(() => h.panel(method, [...args]), /被拒/, method);
  }
  assert.equal(existsSync(templateRegistryPath(h.dataDir)), false, '只读时不建版柜文件');
})

test('版柜文件读不懂时拒绝写，不覆盖看不懂的旧记录', async (t) => {
  const h = await harness(t);
  const path = templateRegistryPath(h.dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{ 坏 JSON', 'utf8');
  assert.match((await viewOf(h)).error ?? '', /模板版柜不可读/);
  await assert.rejects(
    () => h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra' }]),
    /模板版柜不可读/,
  );
  assert.equal(readFileSync(path, 'utf8'), '{ 坏 JSON', '坏文件原样留着');
})

test('参数校验：多余字段、空串、坏 resolve、未声明的模板名都拒', async (t) => {
  const h = await harness(t);
  await assert.rejects(() => h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra', x: 1 }]), /不接受字段/);
  await assert.rejects(() => h.panel('templateRegister', [{ packId: 'main-pack', name: '' }]), /非空字符串/);
  await assert.rejects(
    () => h.panel('templateRegister', [{ packId: 'main-pack', name: 'extra', resolve: 'whatever' }]),
    /只能是 replace 或 keep/,
  );
  await assert.rejects(() => h.panel('templateRegister', [{ packId: 'main-pack', name: 'nope' }]), /没有声明模板/);
  await assert.rejects(() => h.panel('templateRevoke', [{ ref: REF }]), /版柜里没有这块版/);
  // 读不到的包不抛：只读查询把原因摆在这一项上。
  const missing = (await h.panel('templates', [{ packId: 'no-such-pack' }])) as TemplatesView & {
    packs: readonly { packId: string; error: string | null }[];
  };
  assert.deepEqual(missing.candidates, []);
  assert.match(missing.packs[0]?.error ?? '', /包不可用/);
})

test('抽屉转发与直调逐字相同；四个版柜方法都在转发允许表里', async (t) => {
  const h = await harness(t);
  for (const method of ['templates', 'templateRegister', 'templateRevoke', 'templatePin']) {
    assert.ok(DESK_FORWARD_TABLE[PACKS_PANEL]?.includes(method), `${method} 应在允许表里`);
  }
  assert.deepEqual(await h.desk('templates'), await h.panel('templates'));
  const viaDesk = await h.desk('templateRegister', [{ packId: 'main-pack', name: 'extra' }]);
  assert.equal((viaDesk as { registered: boolean }).registered, true);
  assert.deepEqual(await h.desk('templates'), await h.panel('templates'));
})

/* ── 浏览器端 ───────────────────────────────────────────────────── */

test('「内容」抽屉里的版柜卡真跑一遍：候选、登记按钮与空版柜提示', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  // JSDOM 的 addEventListener 只认它自己的 AbortSignal，不用 Node 全局那个。
  const controller = new dom.window.AbortController();
  const ui = createWebUi({
    memo: { get: (_k, f) => f as never, set: () => {} },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const root = doc.getElementById('root') as HTMLElement;
  const calls: string[] = [];
  const view = {
    builtin: ['minimal', 'family'],
    versions: [],
    pins: {},
    active: [],
    candidates: [
      {
        ref: REF,
        packId: 'main-pack',
        name: 'extra',
        version: '0.1.0',
        fingerprint: FINGERPRINT,
        files: TEMPLATE_FILES.map((file) => file.path),
        match: 'fresh',
        existing: [],
        lines: [`版号 ${REF}：新的一块版。`, '登记只读包内文件，不执行包内任何内容。'],
      },
    ],
    packs: [{ packId: 'main-pack', error: null }],
    error: null,
    writable: true,
    blockedReason: null,
  };
  const ctx = {
    ui,
    root,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      calls.push(method);
      if (method === 'copy') {
        const { deskCopy } = await import('humanlike-playbook-schema');
        return deskCopy();
      }
      if (method === 'snapshot') {
        const { deskSnapshot } = await import('../src/desk.ts');
        return deskSnapshot(
          { extensions: 0, mounting: false, busy: false, locked: false, lastReceiptSucceeded: false, baselineState: 'ok', writable: true, pack: { id: 'main-pack', version: '0.1.0' } },
          { authorization: [], proactive: [], memoryReview: [], socialReview: [] },
        );
      }
      if (method === 'call') {
        const [panel, name] = (args ?? []) as [string, string];
        calls.push(`call:${panel}.${name}`);
        if (panel === PACKS_PANEL && name === 'templates') return view;
        if (name === 'panel') return { cost: null };
        if (name === 'list') return { total: 0, packs: [], composition: { slots: [], lines: [] } };
        if (name === 'composition') return { slots: [], lines: [], document: { primary: '', extensions: [], overrides: [] } };
        return { ok: true, lines: ['已登记。'] };
      }
      return [];
    },
  };
  await client.panels.desk?.mount(ctx as never);
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // 宿主只有一个面板：切到内容抽屉像操作员那样点把手。
  ([...root.querySelectorAll('.bd-handle')].find((el) => el.textContent?.startsWith('内容')) as HTMLElement).click();
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(calls.includes(`call:${PACKS_PANEL}.templates`), '版柜经抽屉转发读一遍');
  const registry = root.querySelector('.bd-registry') as HTMLElement;
  assert.ok(registry, '版柜卡在「内容」抽屉里');
  assert.match(registry.textContent ?? '', /内置起稿版：minimal \/ family/);
  assert.match(registry.textContent ?? '', /A 档 · 一章就够/);
  assert.match(registry.textContent ?? '', /版柜还是空的/);
  assert.equal(registry.querySelectorAll('.bd-stamp.is-primary').length, 1, '一张卡一个主按钮');
  assert.equal(registry.innerHTML.includes('undefined'), false, '版柜卡里没有 undefined 漏出来');
  controller.abort();
  dom.window.close();
})

test('版柜卡：已登记的版给出钉住、看文件与撤销三个动作', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><div id="overlay"></div></body>');
  const doc = dom.window.document;
  const controller = new dom.window.AbortController();
  const ui = createWebUi({
    memo: { get: (_k, f) => f as never, set: () => {} },
    overlayHost: doc.getElementById('overlay') as HTMLElement,
    signal: controller.signal,
    doc,
  });
  const root = doc.getElementById('root') as HTMLElement;
  const registry: TemplateRegistry = withTemplatePin(
    withTemplateVersion(EMPTY_TEMPLATE_REGISTRY, candidate(), '2026-12-21T08:00:00.000Z'),
    REF,
    FINGERPRINT,
  );
  const view = {
    builtin: ['minimal', 'family'],
    versions: registry.versions,
    pins: registry.pins,
    active: [],
    candidates: [],
    packs: [],
    error: null,
    writable: true,
    blockedReason: null,
  };
  const seen: string[] = [];
  const ctx = {
    ui,
    root,
    signal: controller.signal,
    memo: { get: (_k: string, f: unknown) => f, set: () => {} },
    invoke: async (method: string, args?: unknown[]) => {
      if (method === 'copy') {
        const { deskCopy } = await import('humanlike-playbook-schema');
        return deskCopy();
      }
      if (method === 'snapshot') {
        const { deskSnapshot } = await import('../src/desk.ts');
        return deskSnapshot(
          { extensions: 0, mounting: false, busy: false, locked: false, lastReceiptSucceeded: false, baselineState: 'ok', writable: true, pack: { id: 'main-pack', version: '0.1.0' } },
          { authorization: [], proactive: [], memoryReview: [], socialReview: [] },
        );
      }
      if (method === 'call') {
        const [panel, name] = (args ?? []) as [string, string];
        if (panel === PACKS_PANEL) {
          seen.push(name);
          if (name === 'templates') return view;
          if (name === 'templatePin') return { ok: true, lines: ['已解除钉版。'] };
          if (name === 'templateRevoke') return { ok: true, lines: ['撤销 1 块版的登记。'] };
        }
        if (name === 'panel') return { cost: null };
        if (name === 'list') return { total: 0, packs: [], composition: { slots: [], lines: [] } };
        if (name === 'composition') return { slots: [], lines: [], document: { primary: '', extensions: [], overrides: [] } };
        return { ok: true, lines: [] };
      }
      return [];
    },
  };
  await client.panels.desk?.mount(ctx as never);
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // 宿主只有一个面板：切到内容抽屉像操作员那样点把手。
  ([...root.querySelectorAll('.bd-handle')].find((el) => el.textContent?.startsWith('内容')) as HTMLElement).click();
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const row = root.querySelector('.bd-registry-row') as HTMLElement;
  assert.ok(row, '已登记的版有一行');
  assert.match(row.textContent ?? '', /已钉住/);
  assert.match(row.textContent ?? '', /指纹 /);
  const buttons = [...row.querySelectorAll('button')].map((el) => el.textContent);
  assert.deepEqual(buttons, ['解除钉版', '看文件', '撤销登记']);
  (row.querySelectorAll('button')[0] as HTMLElement).click();
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(seen.includes('templatePin'), '钉版经转发');
  controller.abort();
  dom.window.close();
})