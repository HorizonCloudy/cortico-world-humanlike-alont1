/**
 * Playbook 导入四源（#29，壳侧）：
 * - local（目录 / 单文件）、paste、url、ffa 走同一条管线：parseBundle → validatePack →
 *   身份一致 → 同 id 覆盖策略 → 预览 → 确认 → 安装；
 * - 网址复用 corpus 的守卫：未授权 0 请求、授权 1 次、重定向到内网拒绝；
 * - 元信息往返、credits 去重、第三方 author 原样保留；
 * - 共享 bundle 在壳与共享包同结果；
 * - 拒绝路径零改动（不建包目录、不写台账 / 待确认 / 替换台账）。
 * 全部用临时目录与合成包，不调模型、不执行包内代码。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION,
  buildBundle,
  parseBundle,
  validatePack,
} from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  AuthorizationLedger,
  PackManager,
  loadPack,
  readPackDirectory,
  readPackImportSource,
  sessionScope,
  type PackImportAuthorization,
} from '../src/index.ts';
import { PendingStore } from '../src/pending.ts';
import { IMPLEMENTATION_INFOS, type FetchPort } from '../src/registry.ts';
import { IsolationStore } from '../src/reviewed/isolation.ts';
import { contentHashOf } from '../src/reviewed/manifest.ts';
import { signedCodePack } from './helpers/signed-pack.ts';
import { TrustStore } from '../src/reviewed/trust.ts';
import { ManualClock } from './helpers/clock.ts';
import { tempDir, writePack } from './helpers/pack.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

interface Harness {
  readonly manager: PackManager;
  readonly dataDir: string;
  readonly userRoot: string;
  readonly settingsPath: string;
  readonly pendingPath: string;
  readonly ledger: AuthorizationLedger;
  readonly pending: PendingStore;
  readonly clock: ManualClock;
}

interface HarnessOptions {
  readonly isolation?: IsolationStore;
  readonly trust?: TrustStore;
  readonly fetch?: FetchPort;
  readonly authorizeImport?: (request: { kind: 'url'; url: string }) => PackImportAuthorization;
  readonly privateLeakCheck?: (text: string) => string | undefined;
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
}

const managerWith = (base: Harness, options: HarnessOptions): PackManager =>
  new PackManager({
    packageDir: join(base.dataDir, 'package'),
    dataDir: base.dataDir,
    ledger: base.ledger,
    pending: base.pending,
    clock: base.clock,
    assertWritable: () => undefined,
    ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
    ...(options.trust === undefined ? {} : { trust: options.trust }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.authorizeImport === undefined ? {} : { authorizeImport: options.authorizeImport }),
    ...(options.privateLeakCheck === undefined
      ? {}
      : { privateLeakCheck: options.privateLeakCheck }),
    ...(options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }),
  });

function harness(t: TestContext, options: HarnessOptions = {}): Harness {
  const dataDir = tempDir('humanlike-import-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const clock = new ManualClock();
  const userRoot = join(dataDir, 'humanlike-remake', 'packs');
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  const pendingPath = join(dataDir, 'humanlike-remake', 'pending.json');
  const ledger = new AuthorizationLedger(settingsPath, () => undefined, {
    clock,
    enablementId: () => 'enablement-1',
  });
  const pending = new PendingStore(pendingPath, () => undefined, {
    clock,
    enablementId: () => 'enablement-1',
  });
  const base: Harness = {
    manager: undefined as unknown as PackManager,
    dataDir,
    userRoot,
    settingsPath,
    pendingPath,
    ledger,
    pending,
    clock,
  };
  return { ...base, manager: managerWith(base, options) };
}

/** 合成一个能过校验的包目录；调用方负责清理。 */
function sourceDir(t: TestContext, id: string): string {
  const root = tempDir('humanlike-import-src-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return writePack(root, { id });
}

const sourceFiles = (t: TestContext, id: string): PackFile[] =>
  readPackDirectory(sourceDir(t, id));

/** 改包根清单：追加元信息行。 */
function withMeta(files: readonly PackFile[], lines: readonly string[]): PackFile[] {
  return files.map((file) =>
    file.path === 'playbook.yaml'
      ? { path: file.path, text: `${file.text}${lines.join('\n')}\n` }
      : file,
  );
}

const TEST_IMPLEMENTATIONS = new Map([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
]);

/** 一份合法 bundle 的文本：packMeta 与包根清单的元信息一致。 */
function bundleTextOf(files: readonly PackFile[]): string {
  const validation = validatePack({ files }, { implementations: TEST_IMPLEMENTATIONS });
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues));
  if (!validation.ok) throw new Error('夹具不合法');
  const { author, credits, license, homepage } = validation.playbook;
  const meta = {
    ...(author === undefined ? {} : { author }),
    ...(credits === undefined ? {} : { credits }),
    ...(license === undefined ? {} : { license }),
    ...(homepage === undefined ? {} : { homepage }),
  };
  return `${JSON.stringify(buildBundle(files, validation.playbook, meta), null, 2)}\n`;
}

/* ── 四源 ──────────────────────────────────────────────────────── */

test('local：目录走原有的同步 plan，单文件 bundle 走 planImport', async (t) => {
  const h = harness(t);
  const dir = sourceDir(t, 'from-dir');

  const syncPlan = h.manager.plan(dir);
  assert.equal(syncPlan.ok, true, syncPlan.ok ? '' : syncPlan.reason);
  if (!syncPlan.ok) return;
  assert.equal(syncPlan.proposal.source, 'local');
  assert.equal(h.manager.apply(syncPlan.proposal, syncPlan.proposal.confirmToken).ok, true);

  const path = join(h.dataDir, 'one.bundle.json');
  writeFileSync(path, bundleTextOf(sourceFiles(t, 'from-file')), 'utf8');
  const fromFile = await h.manager.planImport({ kind: 'local', path });
  assert.equal(fromFile.ok, true, fromFile.ok ? '' : fromFile.reason);
  if (!fromFile.ok) return;
  assert.equal(h.manager.apply(fromFile.proposal, fromFile.proposal.confirmToken).ok, true);
  assert.equal(existsSync(join(h.userRoot, 'from-file', 'playbook.yaml')), true);

  const missing = await h.manager.planImport({ kind: 'local', path: join(h.dataDir, 'nope') });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'no-source');
});

test('paste：粘贴文本预览 → 确认 → 安装；同版本再次导入被拒', async (t) => {
  const h = harness(t);
  const text = bundleTextOf(sourceFiles(t, 'pasted-pack'));
  const plan = await h.manager.planImport({ kind: 'paste', text });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.source, 'paste');
  assert.equal(plan.proposal.id, 'pasted-pack');
  assert.equal(h.manager.apply(plan.proposal, plan.proposal.confirmToken).ok, true);
  assert.equal(existsSync(join(h.userRoot, 'pasted-pack', 'playbook.yaml')), true);

  const again = await h.manager.planImport({ kind: 'paste', text });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, 'unchanged');
});

test('ffa：信封里取 bundle，sha256 不符就拒绝', async (t) => {
  const h = harness(t);
  const text = bundleTextOf(sourceFiles(t, 'ffa-pack'));
  const plan = await h.manager.planImport({ kind: 'ffa', envelope: { item: 'demo', text } });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.source, 'ffa');
  assert.equal(h.manager.apply(plan.proposal, plan.proposal.confirmToken).ok, true);

  const bad = await h.manager.planImport({
    kind: 'ffa',
    envelope: { text, sha256: '0'.repeat(64) },
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.code, 'invalid-bundle');
});

test('url：未授权 0 请求；授权后 1 次；重定向到内网第二跳拒绝', async (t) => {
  const h = harness(t);
  const text = bundleTextOf(sourceFiles(t, 'url-pack'));
  const url = 'https://public.example/pack.json';
  const calls: string[] = [];
  const okFetch: FetchPort = async (target) => {
    calls.push(target);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => text,
    };
  };
  const resolveHost = async () => ['93.184.216.34'];
  const leakCheck = () => undefined;

  // 没有网络端口：明确失败，不可能发请求。
  const noPort = await h.manager.planImport({ kind: 'url', url });
  assert.equal(noPort.ok, false);
  if (!noPort.ok) assert.equal(noPort.code, 'network-unavailable');
  assert.deepEqual([...calls], []);

  // 有端口但没有授权：0 请求。
  const noAuth = await managerWith(h, { fetch: okFetch, resolveHost, privateLeakCheck: leakCheck })
    .planImport({ kind: 'url', url });
  assert.equal(noAuth.ok, false);
  if (!noAuth.ok) assert.equal(noAuth.code, 'unauthorized');
  assert.deepEqual([...calls], []);

  // 授权被拒：0 请求。
  const denied = await managerWith(h, {
    fetch: okFetch,
    resolveHost,
    privateLeakCheck: leakCheck,
    authorizeImport: () => ({ ok: false, reason: '用户拒绝' }),
  }).planImport({ kind: 'url', url });
  assert.equal(denied.ok, false);
  assert.deepEqual([...calls], []);

  // 私人原话命中：0 请求。
  const leaked = await managerWith(h, {
    fetch: okFetch,
    resolveHost,
    privateLeakCheck: () => '像带着私人原话',
    authorizeImport: () => ({ ok: true }),
  }).planImport({ kind: 'url', url });
  assert.equal(leaked.ok, false);
  assert.deepEqual([...calls], []);

  // 授权通过：1 次请求，预览成功。
  const allowed = await managerWith(h, {
    fetch: okFetch,
    resolveHost,
    privateLeakCheck: leakCheck,
    authorizeImport: () => ({ ok: true }),
  }).planImport({ kind: 'url', url });
  assert.equal(allowed.ok, true, allowed.ok ? '' : allowed.reason);
  assert.deepEqual([...calls], [url]);

  // 第二跳跳到内网：第一跳一次请求，第二跳在守卫处拒绝，不再请求。
  calls.length = 0;
  const redirecting: FetchPort = async (target) => {
    calls.push(target);
    return {
      ok: false,
      status: 302,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location' ? 'http://127.0.0.1:9999/secret' : null,
      },
      text: async () => '',
    };
  };
  const redirected = await managerWith(h, {
    fetch: redirecting,
    resolveHost,
    privateLeakCheck: leakCheck,
    authorizeImport: () => ({ ok: true }),
  }).planImport({ kind: 'url', url });
  assert.equal(redirected.ok, false);
  if (!redirected.ok) {
    assert.equal(redirected.code, 'fetch-failed');
    assert.match(redirected.reason, /内网|本机|拒绝/);
  }
  assert.equal(calls.length, 1);
});

/* ── 元信息 ────────────────────────────────────────────────────── */

test('元信息往返：第三方 author 原样保留，credits 去重', async (t) => {
  const h = harness(t);
  const files = withMeta(sourceFiles(t, 'third-party'), [
    'author: 第三方作者',
    'credits: [A, B, A]',
    'license: MIT',
    'homepage: https://example.com/third',
  ]);
  const plan = await h.manager.planImport({ kind: 'paste', text: bundleTextOf(files) });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.deepEqual(plan.proposal.meta, {
    author: '第三方作者',
    credits: ['A', 'B'],
    homepage: 'https://example.com/third',
    license: 'MIT',
  });
  const lines = plan.proposal.lines.join('\n');
  assert.match(lines, /包作者：第三方作者/);
  assert.match(lines, /致谢：A、B/);

  assert.equal(h.manager.apply(plan.proposal, plan.proposal.confirmToken).ok, true);
  const installed = readPackDirectory(join(h.userRoot, 'third-party'));
  const validation = validatePack({ files: installed }, { implementations: TEST_IMPLEMENTATIONS });
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues));
  if (!validation.ok) return;
  assert.equal(validation.playbook.author, '第三方作者');
  assert.deepEqual(validation.playbook.credits, ['A', 'B']);
  assert.equal(validation.playbook.license, 'MIT');
});

test('随壳分发的包都声明了作者与致谢，且能被校验器读回', () => {
  const packsRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'packs');
  const ids = readdirSync(packsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  // #117：五个家族包并入默认包后，随壳分发的包只剩默认包与 idiom-session。
  assert.ok(ids.includes('humanlike-default'), `应读到默认包，实际 ${ids.join('、')}`);
  assert.ok(ids.length >= 2, `应至少读到两个包，实际 ${ids.join('、')}`);
  for (const id of ids) {
    const files = readPackDirectory(join(packsRoot, id));
    const validation = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
    assert.equal(validation.ok, true, `${id}: ${validation.ok ? '' : JSON.stringify(validation.issues)}`);
    if (!validation.ok) continue;
    assert.equal(validation.playbook.schemaVersion, SCHEMA_VERSION, id);
    assert.equal(validation.playbook.author, 'HorizonCloudy', id);
    assert.deepEqual(validation.playbook.credits, ['HorizonCloudy', 'ALonT1'], id);
  }
});

/* ── 共享 bundle：壳与共享包同结果 ─────────────────────────────── */

test('共享 bundle：壳取来源的结果与共享 parseBundle 相同', async (t) => {
  const text = bundleTextOf(sourceFiles(t, 'shared-result'));
  const viaShell = await readPackImportSource({ kind: 'paste', text });
  const viaShared = parseBundle(text);
  assert.equal(viaShell.ok, viaShared.ok);
  if (viaShell.ok && viaShared.ok) {
    assert.deepEqual(viaShell.bundle, viaShared.bundle);
    assert.deepEqual(viaShell.files, viaShared.bundle.files);
  }
});

/* ── 拒绝路径零改动 ────────────────────────────────────────────── */

test('拒绝路径零改动：坏哈希不建包目录、不写台账 / 待确认 / 替换台账', async (t) => {
  const h = harness(t);
  const parsed = JSON.parse(bundleTextOf(sourceFiles(t, 'rejected'))) as {
    files: Array<{ path: string; text: string }>;
  };
  parsed.files[0]!.text += '\n偷偷改一行\n';
  const plan = await h.manager.planImport({ kind: 'paste', text: JSON.stringify(parsed) });
  assert.equal(plan.ok, false);
  if (!plan.ok) assert.equal(plan.code, 'invalid-bundle');
  assert.equal(existsSync(h.userRoot), false);
  assert.equal(existsSync(h.settingsPath), false);
  assert.equal(existsSync(h.pendingPath), false);
  assert.equal(existsSync(join(h.dataDir, 'humanlike-remake', 'overrides.json')), false);
});

test('身份不一致：bundle 头与包根清单不同就拒绝', async (t) => {
  const h = harness(t);
  const files = sourceFiles(t, 'identity-pack');
  const validation = validatePack({ files }, { implementations: TEST_IMPLEMENTATIONS });
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  // 摘要按改后的头重算，确保拒绝原因是身份核对而不是哈希。
  const renamed = buildBundle(files, { ...validation.playbook, version: '9.9.9' });
  const plan = await h.manager.planImport({ kind: 'paste', text: JSON.stringify(renamed) });
  assert.equal(plan.ok, false);
  if (!plan.ok) {
    assert.equal(plan.code, 'invalid-bundle');
    assert.match(plan.reason, /包身份不一致/);
  }
  assert.equal(existsSync(h.userRoot), false);
});

test('安装闸：第 1 版包被拒，原因与 issue 是版本错误而不是形状错', async (t) => {
  const h = harness(t);
  const files = sourceFiles(t, 'legacy-v1').map((file) =>
    file.path === 'playbook.yaml'
      ? {
          ...file,
          text: file.text
            .replace('schemaVersion: 2', 'schemaVersion: 1')
            .replace('modules: [modules/lookup/module.yaml]\n', ''),
        }
      : file,
  );
  const bundle = buildBundle(files, {
    id: 'legacy-v1',
    version: '0.1.0',
    schemaVersion: 1,
    hostApi: 6,
    modules: [],
  });
  const plan = await h.manager.planImport({ kind: 'paste', text: JSON.stringify(bundle) });
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.equal(plan.code, 'invalid-pack');
  assert.deepEqual((plan.issues ?? []).map((issue) => issue.code), ['E_VERSION_SCHEMA']);
  assert.equal(plan.issues?.[0]?.field, 'schemaVersion');
  assert.match(plan.reason, /已退役/);
  assert.match(plan.reason, /第 2 版/);
  assert.equal(existsSync(h.userRoot), false);
});

test('元信息不一致：bundle 的 packMeta 与包根清单不同就拒绝', async (t) => {
  const h = harness(t);
  const files = sourceFiles(t, 'meta-mismatch');
  const validation = validatePack({ files }, { implementations: TEST_IMPLEMENTATIONS });
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  // 摘要按改后的 packMeta 重算，确保拒绝原因是元信息核对而不是哈希。
  const rebuilt = buildBundle(files, validation.playbook, { author: '另一个人' });
  const plan = await h.manager.planImport({ kind: 'paste', text: JSON.stringify(rebuilt) });
  assert.equal(plan.ok, false);
  if (!plan.ok) {
    assert.equal(plan.code, 'invalid-bundle');
    assert.match(plan.reason, /包元信息不一致/);
  }
});

/* ── 受审代码门禁 ─────────────────────────────────────────────── */

test('代码包：未签名拒绝；新键默认拒绝；显式确认后安装并固定信任、保存隔离级别', async (t) => {
  const h = harness(t);
  const id = 'code-pack';
  const { text, unsigned, publicKey: publicKeyPem } = signedCodePack(t, id);

  // 1. 未签名代码包：默认拒绝。
  const noSignature = await h.manager.planImport({ kind: 'paste', text: unsigned });
  assert.equal(noSignature.ok, false);
  if (!noSignature.ok) assert.equal(noSignature.code, 'unsigned-code');

  // 2. 有签名但公钥第一次出现：默认拒绝（TOFU 需要用户确认）。
  const newKey = await h.manager.planImport({ kind: 'paste', text });
  assert.equal(newKey.ok, false);
  if (!newKey.ok) {
    assert.equal(newKey.code, 'untrusted-key');
    assert.match(newKey.reason, /第一次出现/);
  }

  // 3. 用户确认后可以预览；预览列出代码文件、签名/信任与隔离选项。
  const confirmed = await h.manager.planImport({ kind: 'paste', text }, { acceptNewKey: true });
  assert.equal(confirmed.ok, true, confirmed.ok ? '' : confirmed.reason);
  if (!confirmed.ok) return;
  assert.equal(confirmed.proposal.review?.signature, 'valid');
  assert.equal(confirmed.proposal.review?.trust, 'new');
  assert.deepEqual(confirmed.proposal.review?.codeFiles, ['modules/lookup/run.mjs']);
  assert.deepEqual(confirmed.proposal.review?.isolation, { level: 'block', needsPrompt: true, changed: false });
  assert.ok(confirmed.proposal.lines.some((line) => line.includes('默认阻断')));
  assert.ok(confirmed.proposal.review?.previewText.includes('阻断代码（默认）'));
  assert.match(confirmed.proposal.review?.previewText ?? '', /b\. worker/);
  assert.match(confirmed.proposal.review?.previewText ?? '', /modules\/lookup\/run\.mjs/);

  // 4. 不额外选档安装：固定公钥、按内容哈希保存阻断。
  const applied = h.manager.apply(confirmed.proposal, confirmed.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  assert.deepEqual(new TrustStore(h.dataDir).anchors(), { [id]: publicKeyPem });
  const installed = readPackDirectory(join(h.userRoot, id));
  const hash = contentHashOf(installed);
  assert.deepEqual(new IsolationStore(h.dataDir).lookup(id, hash), {
    level: 'block',
    needsPrompt: false,
    changed: false,
  });

  // 5. 已固定的键再导入：不再需要确认。
  const again = await h.manager.planImport({ kind: 'paste', text });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, 'unchanged');
});


test('代码包预览：联网与模型声明列进固定风险警告（主机 + 用途，作者无法隐藏）', async (t) => {
  const h = harness(t);
  const { text } = signedCodePack(t, 'cap-code', '0.1.0', {
    network: [{ host: 'api.example.com', purpose: '查询示例数据' }],
    model: true,
  });
  const plan = await h.manager.planImport({ kind: 'paste', text }, { acceptNewKey: true });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const previewText = plan.proposal.review?.previewText ?? '';
  assert.match(previewText, /联网（可选能力，默认阻断）/);
  assert.match(previewText, /模块 lookup 声明联网主机 api\.example\.com：用途「查询示例数据」。/);
  assert.match(previewText, /模型代理（可选能力，默认阻断）/);
  assert.match(previewText, /模块 lookup 声明使用模型代理。/);
  // 可见摘要（proposal.lines，不折叠）同样列出能力警告：不只藏在折叠的预览全文里。
  const visible = plan.proposal.lines.join('\n');
  assert.match(visible, /注意：.*联网（可选能力，默认阻断）/);
  assert.match(visible, /注意：.*模块 lookup 声明联网主机 api\.example\.com：用途「查询示例数据」。/);
  assert.match(visible, /注意：.*模型代理（可选能力，默认阻断）/);
  assert.match(visible, /注意：.*模块 lookup 声明使用模型代理。/);
});

test('代码包预览：常驻模块列进固定风险警告（后台运行 + 跨会话内存，#159 P1-3）', async (t) => {
  const h = harness(t);
  const { text } = signedCodePack(t, 'resident-code', '0.1.0', { run: 'resident' });
  const plan = await h.manager.planImport({ kind: 'paste', text }, { acceptNewKey: true });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const previewText = plan.proposal.review?.previewText ?? '';
  assert.match(previewText, /常驻后台运行（#159）/);
  assert.match(previewText, /常驻内存共享（#159）/);
  assert.match(previewText, /模块 lookup 是常驻模块（后台按计时器自动运行）。/);
  // 可见摘要同样列出：不只藏在折叠的预览全文里。
  const visible = plan.proposal.lines.join('\n');
  assert.match(visible, /注意：.*常驻后台运行（#159）/);
  assert.match(visible, /注意：.*模块 lookup 是常驻模块（后台按计时器自动运行）。/);
  assert.match(visible, /注意：.*常驻内存共享（#159）/);
});

test('代码包预览：未声明 run 但入口源码提到 timers 的模块也按常驻警告（与壳侧判定同源，#159 P1-3）', async (t) => {
  const h = harness(t);
  const { text } = signedCodePack(
    t,
    'auto-resident',
    '0.1.0',
    {},
    'export function run(context) { context.timers.set({ id: "t", everyMs: 60000 }); return 1 }\n',
  );
  const plan = await h.manager.planImport({ kind: 'paste', text }, { acceptNewKey: true });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const previewText = plan.proposal.review?.previewText ?? '';
  assert.match(previewText, /模块 lookup 是常驻模块（后台按计时器自动运行）。/);
  assert.match(previewText, /常驻后台运行（#159）/);
});

test('本地目录也查未被清单引用的文件：多一个 settings.json 就拒（审查 L8）', (t) => {
  const h = harness(t);
  const dir = sourceDir(t, 'extra-file');
  writeFileSync(join(dir, 'settings.json'), '{}');
  const plan = h.manager.plan(dir);
  assert.equal(plan.ok, false, '目录来源不能给未引用文件开后门');
  if (!plan.ok) {
    assert.equal(plan.code, 'invalid-pack');
    assert.match(plan.reason, /未被清单引用的文件/);
  }
  assert.equal(existsSync(join(h.userRoot, 'extra-file')), false, '拒绝路径零改动');
});

test('bundle 里的非规范路径在预览就拒：不等到安装复核才对不上（审查 L7）', async (t) => {
  const h = harness(t);
  const files = sourceFiles(t, 'dot-path').map((file) =>
    file.path.startsWith('modules/') ? { path: `./${file.path}`, text: file.text } : file,
  );
  const text = bundleTextOf(files);
  const plan = await h.manager.planImport({ kind: 'paste', text });
  assert.equal(plan.ok, false, '非规范路径应当预览就拒');
  if (!plan.ok) {
    assert.equal(plan.code, 'invalid-bundle');
    assert.match(plan.reason, /不是规范形式/);
  }
});

for (const failure of ['公钥', '隔离'] as const) {
  test('代码包：' + failure + '写入失败时撤回安装、首次信任与隔离选择', async (t) => {
    const h = harness(t);
    const id = 'code-pack';
    const { text, files } = signedCodePack(t, id);
    const hash = contentHashOf(files);
    const previous = new IsolationStore(h.dataDir);
    previous.choose(id, hash, 'worker');
    const diskError = { onWrite: () => { throw new Error('模拟写入失败'); } };
    const manager = managerWith(h, failure === '隔离'
      ? { isolation: new IsolationStore(h.dataDir, diskError) }
      : { trust: new TrustStore(h.dataDir, diskError) });
    const plan = await manager.planImport(
      { kind: 'paste', text },
      { acceptNewKey: true },
    );
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.proposal.review?.isolation?.level, 'worker');
    const result = manager.apply(plan.proposal, plan.proposal.confirmToken, { isolation: 'block' });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.ok(result.reason.includes(failure));
    assert.match(result.reason, /模拟写入失败.*已恢复/);
    assert.equal(existsSync(join(h.userRoot, id)), false);
    assert.deepEqual(new TrustStore(h.dataDir).anchors(), {});
    assert.equal(previous.lookup(id, hash).level, 'worker');
  });
}

test('代码包：预览后改成阻断，旧预览不能重新放开代码', async (t) => {
  const h = harness(t);
  const id = 'code-pack';
  const { text, files } = signedCodePack(t, id);
  const hash = contentHashOf(files);
  const choices = new IsolationStore(h.dataDir);
  choices.choose(id, hash, 'worker');
  const plan = await h.manager.planImport(
    { kind: 'paste', text },
    { acceptNewKey: true },
  );
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  choices.choose(id, hash, 'block');
  const result = h.manager.apply(plan.proposal, plan.proposal.confirmToken, { isolation: 'worker' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /隔离.*重新预览/);
  assert.equal(existsSync(join(h.userRoot, id)), false);
  assert.equal(choices.lookup(id, hash).level, 'block');
});

test('代码包：预览后固定的公钥变化，不能沿用旧信任安装', async (t) => {
  const h = harness(t);
  const id = 'code-pack';
  const { text, publicKey: pem } = signedCodePack(t, id);
  const trust = new TrustStore(h.dataDir);
  assert.equal(trust.pin(id, pem).ok, true);
  const plan = await h.manager.planImport({ kind: 'paste', text });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  const next = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
  assert.equal(trust.pin(id, next, { replace: true }).ok, true);
  const result = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /公钥.*重新预览/);
  assert.equal(existsSync(join(h.userRoot, id)), false);
  assert.deepEqual(trust.anchors(), { [id]: next });
});

/* ── 已安装第 1 版包的升级路径 ─────────────────────────────────── */

/** 把用户包目录里的 v2 夹具改成已安装的第 1 版包（根清单只改 schemaVersion）。 */
function installLegacyV1(h: Harness, id: string, version: string): string {
  const dir = writePack(h.userRoot, { id, version });
  const rootPath = join(dir, 'playbook.yaml');
  const text = readFileSync(rootPath, 'utf8');
  assert.ok(text.includes('schemaVersion: 2'), '夹具根清单应是第 2 版');
  writeFileSync(rootPath, text.replace('schemaVersion: 2', 'schemaVersion: 1'), 'utf8');
  return dir;
}

/** 一份合法的第 2 版来源包文件。 */
function incomingV2(t: TestContext, id: string, version: string): PackFile[] {
  const root = tempDir('humanlike-import-v2-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return readPackDirectory(writePack(join(root, 'packs'), { id, version }));
}

test('已安装的第 1 版用户包可被同 id 更高版本的 v2 包升级', async (t) => {
  const h = harness(t);
  installLegacyV1(h, 'legacy-upgrade', '0.1.0');
  const files = incomingV2(t, 'legacy-upgrade', '0.2.0');

  const plan = await h.manager.planImport({ kind: 'paste', text: bundleTextOf(files) });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.action, 'upgrade');
  assert.equal(plan.proposal.current?.id, 'legacy-upgrade');
  assert.equal(plan.proposal.current?.version, '0.1.0');
  assert.equal(plan.proposal.current?.origin, 'user');

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);

  const installed = readPackDirectory(join(h.userRoot, 'legacy-upgrade'));
  const validation = validatePack({ files: installed }, { implementations: TEST_IMPLEMENTATIONS });
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues));
  if (validation.ok) {
    assert.equal(validation.playbook.version, '0.2.0');
    assert.equal(validation.playbook.schemaVersion, SCHEMA_VERSION);
  }
  const loaded = loadPack({ dataDir: h.dataDir, packsRoot: '', activePack: 'legacy-upgrade' });
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.reason);
});

test('已安装的第 1 版包升级：A 级授权按兼容摘要保留迁移', async (t) => {
  const h = harness(t);
  installLegacyV1(h, 'legacy-grant', '0.1.0');
  const grantKey = h.ledger.grant(
    {
      tool: { pack: { id: 'legacy-grant', version: '0.1.0' }, toolId: 'lookup_local' },
      scope: sessionScope('sess-1'),
      level: 'A',
    },
    h.clock.wallNow(),
    60 * 60 * 1000,
  ).key;
  const files = incomingV2(t, 'legacy-grant', '0.2.0');

  const plan = await h.manager.planImport({ kind: 'paste', text: bundleTextOf(files) });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.action, 'upgrade');
  assert.equal(plan.proposal.grantMigration.mode, 'migrate');
  assert.deepEqual(plan.proposal.grantMigration.kept.map((item) => item.toolId), ['lookup_local']);
  assert.deepEqual(plan.proposal.grantMigration.reask, []);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  if (applied.ok) assert.equal(applied.migratedGrants, 1);
  assert.equal(h.ledger.get(grantKey), undefined);
  const migrated = h.ledger
    .list()
    .find((grant) => grant.tool.pack.id === 'legacy-grant' && grant.tool.pack.version === '0.2.0');
  assert.ok(migrated, 'A 级授权应迁到新版本键');
  assert.equal(migrated?.tool.toolId, 'lookup_local');
});

test('已安装包有形状错误（非版本错）时仍报 current-unreadable', async (t) => {
  const h = harness(t);
  const dir = writePack(h.userRoot, { id: 'broken-installed', version: '0.1.0' });
  writeFileSync(
    join(dir, 'playbook.yaml'),
    ['id: broken-installed', "version: '0.1.0'", 'schemaVersion: 2', 'hostApi: 6', ''].join('\n'),
    'utf8',
  );
  const files = incomingV2(t, 'broken-installed', '0.2.0');

  const plan = await h.manager.planImport({ kind: 'paste', text: bundleTextOf(files) });
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.equal(plan.code, 'current-unreadable');
  assert.match(plan.reason, /校验失败/);
  assert.match(plan.reason, /先修好再谈升级/);
});
