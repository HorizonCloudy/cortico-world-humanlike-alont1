/**
 * 受审代码：清单核对、签名/TOFU 判定、入口守卫与只读上下文。
 * 用真实 Ed25519（node:crypto）签名；不执行包内代码。
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  REVIEWED_CONTEXT_KEYS,
  buildBundle,
  bundleDigest,
  bundleManifestText,
  bundleText,
  manifestEntriesOf,
  minimalPackFiles,
  validatePack,
} from 'humanlike-playbook-schema';
import type { Bundle, ImplementationInfo, PackFile } from 'humanlike-playbook-schema';
import {
  REVIEW_ERROR_CODES,
  contentHashOf,
  ed25519Verifier,
  reviewBundle,
} from '../src/reviewed/manifest.ts';
import {
  importSpecifiersOf,
  resolveReviewedEntry,
  reviewedContext,
  walkModuleGraph,
} from '../src/reviewed/entry.ts';
import { reviewedFilesProblem } from '../src/reviewed/isolation.ts';
import { tempDir } from './helpers/pack.ts';

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
]);

const keys = generateKeyPairSync('ed25519');
const publicKeyPem = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();

const CODE = [
  'export function run(context) {',
  "  return { keys: Object.keys(context), panel: context.panel };",
  '}',
  '',
].join('\n');

function codePackFiles(): PackFile[] {
  const files = minimalPackFiles().map((file) => {
    if (file.path === 'playbook.yaml') {
      return {
        ...file,
        text: file.text.replace(
          'tests: tests/cases.yaml',
          'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs]',
        ),
      };
    }
    if (file.path === 'modules/lookup/module.yaml') {
      return {
        ...file,
        text: file.text.replace(
          'enabledBy: lookup.enabled',
          'enabledBy: lookup.enabled\ncode: modules/lookup/run.mjs',
        ),
      };
    }
    return file;
  });
  return [...files, { path: 'modules/lookup/run.mjs', text: CODE }];
}

function signedBundle(): Bundle {
  const files = codePackFiles();
  const result = validatePack({ files }, { implementations: registry });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
  if (!result.ok) throw new Error('夹具不合法');
  const bundle = buildBundle(files, result.playbook);
  return {
    ...bundle,
    manifest: {
      ...bundle.manifest,
      signature: {
        algorithm: 'ed25519',
        publicKey: publicKeyPem,
        signature: sign(null, Buffer.from(bundleManifestText(bundle)), keys.privateKey).toString(
          'base64',
        ),
      },
    },
  };
}

test('reviewBundle：新公钥默认拒绝（TRUST_NEW），显式确认后待固定；纯数据包不需要签名', () => {
  const bundle = signedBundle();
  const text = bundleText(bundle);

  const refused = reviewBundle(text, {}, { verifier: ed25519Verifier, implementations: registry });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.code, REVIEW_ERROR_CODES.TRUST_NEW);
    assert.match(refused.reason, /第一次出现/);
  }

  const fresh = reviewBundle(text, {}, {
    verifier: ed25519Verifier,
    implementations: registry,
    acceptNewKey: true,
  });
  assert.equal(fresh.ok, true, fresh.ok ? '' : fresh.reason);
  if (fresh.ok) {
    assert.equal(fresh.reviewed.trust, 'new');
    assert.equal(fresh.reviewed.signature, 'valid');
    assert.deepEqual(fresh.reviewed.codeFiles.map((file) => file.path), ['modules/lookup/run.mjs']);
  }

  const trusted = reviewBundle(text, { [bundle.pack.id]: publicKeyPem }, {
    verifier: ed25519Verifier,
    implementations: registry,
  });
  assert.equal(trusted.ok, true, trusted.ok ? '' : trusted.reason);
  if (trusted.ok) assert.equal(trusted.reviewed.trust, 'trusted');

  const dataOnly = buildBundle(
    minimalPackFiles(),
    (() => {
      const result = validatePack({ files: minimalPackFiles() }, { implementations: registry });
      assert.equal(result.ok, true);
      if (!result.ok) throw new Error('夹具不合法');
      return result.playbook
    })(),
  );
  const unsigned = reviewBundle(bundleText(dataOnly), {}, { verifier: ed25519Verifier });
  assert.equal(unsigned.ok, true, unsigned.ok ? '' : unsigned.reason);
  if (unsigned.ok) {
    // 纯数据包不是「签名有效」，也不是「已信任」：如实说不需要。
    assert.equal(unsigned.reviewed.signature, 'not_required');
    assert.equal(unsigned.reviewed.trust, 'not_required');
    assert.equal(unsigned.reviewed.publicKey, undefined);
  }
});

test('reviewBundle：未签名代码包拒绝；签名无效拒绝；公钥变了拒绝并给警告', () => {
  const bundle = signedBundle();
  const unsigned = { ...bundle, manifest: { ...bundle.manifest, signature: undefined } };
  const noSignature = reviewBundle(JSON.stringify(unsigned), {}, { verifier: ed25519Verifier });
  assert.equal(noSignature.ok, false);
  if (!noSignature.ok) assert.equal(noSignature.code, REVIEW_ERROR_CODES.UNSIGNED);

  const tampered = {
    ...bundle,
    // 改提示词正文：包仍然合法，只有签名对不上。
    files: bundle.files.map((file) =>
      file.path === 'modules/lookup/prompt.md' ? { ...file, text: `${file.text}改过` } : file,
    ),
  };
  const retampered: Bundle = {
    ...tampered,
    manifest: {
      ...tampered.manifest,
      digest: bundleDigest(tampered),
      // 清单也要按新内容重算，否则先被清单核对拒绝，测不到签名。
      files: manifestEntriesOf(tampered.files),
    },
  };
  const badSignature = reviewBundle(JSON.stringify(retampered), {}, { verifier: ed25519Verifier, implementations: registry });
  assert.equal(badSignature.ok, false);
  if (!badSignature.ok) assert.equal(badSignature.code, REVIEW_ERROR_CODES.SIGNATURE, badSignature.reason);

  const changed = reviewBundle(bundleText(bundle), { [bundle.pack.id]: 'other-pem' }, { verifier: ed25519Verifier, implementations: registry });
  assert.equal(changed.ok, false);
  if (!changed.ok) {
    assert.equal(changed.code, REVIEW_ERROR_CODES.TRUST_CHANGED);
    assert.match(changed.reason, /公钥变了/);
  }
});

test('reviewBundle 与安装同一门禁：根清单未声明的代码文件被 validatePack 拒绝', () => {
  const files = codePackFiles().map((file) =>
    file.path === 'playbook.yaml'
      ? { ...file, text: file.text.replace('\ncode: [modules/lookup/run.mjs]', '') }
      : file,
  );
  const result = validatePack({ files }, { implementations: registry });
  assert.equal(result.ok, false);
  // 独立构造一份摘要正确的 bundle：reviewBundle 不该只看摘要与签名形状。
  const broken = buildBundle(files, {
    id: 'idiom-local',
    version: '0.1.0',
    schemaVersion: 2,
    hostApi: 6,
    modules: ['modules/lookup/module.yaml'],
    panel: 'panel/fields.yaml',
    tests: 'tests/cases.yaml',
  });
  const reviewed = reviewBundle(bundleText(broken), {}, { verifier: ed25519Verifier, implementations: registry });
  assert.equal(reviewed.ok, false);
  if (!reviewed.ok) assert.equal(reviewed.code, REVIEW_ERROR_CODES.PACK);
});

test('reviewedFilesProblem：验证后内容再变就拒绝（TOCTOU）', (t) => {
  const dir = tempDir('reviewed-toctou-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const helper = 'export const x = 1\n';
  const source = "import { x } from './helper.mjs'\nexport const y = x\n";
  writeFileSync(join(dir, 'helper.mjs'), helper, 'utf8');
  writeFileSync(join(dir, 'run.mjs'), source, 'utf8');
  const files = manifestEntriesOf([
    { path: 'run.mjs', text: source },
    { path: 'helper.mjs', text: helper },
  ]);
  const resolved = resolveReviewedEntry(dir, 'run.mjs');
  assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.reason);
  if (!resolved.ok) return;
  const options = {
    level: 'worker' as const,
    entry: resolved.entry,
    packDir: dir,
    files,
    context: reviewedContext({}),
  };
  assert.equal(reviewedFilesProblem(options), undefined);
  writeFileSync(join(dir, 'helper.mjs'), `${helper}// 改过`, 'utf8');
  assert.match(reviewedFilesProblem(options) ?? '', /在审查后被改过/);
  rmSync(join(dir, 'helper.mjs'));
  assert.match(reviewedFilesProblem(options) ?? '', /解析不到|读不到/);
});

test('contentHashOf：只含文件清单，与路径顺序无关', () => {
  const files = [
    { path: 'a.md', text: 'a' },
    { path: 'b.mjs', text: 'b' },
  ];
  assert.equal(contentHashOf(files), contentHashOf([...files].reverse()));
  assert.notEqual(contentHashOf(files), contentHashOf([{ path: 'a.md', text: 'a2' }, files[1] as (typeof files)[number]]));
  assert.match(contentHashOf(files), /^[0-9a-f]{64}$/);
});

test('resolveReviewedEntry：包内普通代码文件通过；越界、符号链接、二进制、哈希不符都拒绝', (t) => {
  const dir = tempDir('reviewed-pack-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'run.mjs');
  writeFileSync(file, CODE, 'utf8');
  const sha256 = createHash('sha256').update(Buffer.from(CODE, 'utf8')).digest('hex');

  const ok = resolveReviewedEntry(dir, 'run.mjs', { sha256, kind: 'code' });
  assert.equal(ok.ok, true, ok.ok ? '' : ok.reason);
  if (ok.ok) {
    assert.equal(ok.entry.rel, 'run.mjs');
    assert.equal(ok.entry.sha256, sha256);
    const files = manifestEntriesOf([{ path: 'run.mjs', text: CODE }]);
    assert.equal(
      reviewedFilesProblem({
        level: 'worker',
        entry: ok.entry,
        packDir: dir,
        files,
        context: reviewedContext({}),
      }),
      undefined,
    );
  }

  assert.equal(resolveReviewedEntry(dir, '../run.mjs').ok, false);
  assert.equal(resolveReviewedEntry(dir, 'missing.mjs').ok, false);
  assert.equal(resolveReviewedEntry(dir, 'run.mjs', { sha256: '0'.repeat(64) }).ok, false);

  writeFileSync(join(dir, 'binary.mjs'), 'MZ\u0000\u0000', 'utf8');
  const binary = resolveReviewedEntry(dir, 'binary.mjs');
  assert.equal(binary.ok, false);
  if (!binary.ok) assert.match(binary.reason, /二进制|程序/);

  // 包外文件：用链接指向外面；环境不允许建链接时跳过这一段。
  const outside = tempDir('reviewed-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideFile = join(outside, 'evil.mjs');
  writeFileSync(outsideFile, CODE, 'utf8');
  try {
    symlinkSync(outsideFile, join(dir, 'link.mjs'), 'file');
  } catch {
    t.diagnostic('当前环境无法创建文件符号链接，跳过链接越界断言');
    return;
  }
  const linked = resolveReviewedEntry(dir, 'link.mjs');
  assert.equal(linked.ok, false);
  if (!linked.ok) assert.match(linked.reason, /符号链接/);
});

test('resolveReviewedEntry：哈希复核能发现解析后被改的文件', (t) => {
  const dir = tempDir('reviewed-recheck-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'run.mjs'), CODE, 'utf8');
  const files = manifestEntriesOf([{ path: 'run.mjs', text: CODE }]);
  const resolved = resolveReviewedEntry(dir, 'run.mjs');
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  const options = {
    level: 'worker' as const,
    entry: resolved.entry,
    packDir: dir,
    files,
    context: reviewedContext({}),
  };
  assert.equal(reviewedFilesProblem(options), undefined);
  writeFileSync(join(dir, 'run.mjs'), `${CODE}// 改过`, 'utf8');
  assert.match(reviewedFilesProblem(options) ?? '', /改过/);
});

test('walkModuleGraph：包内相对导入通过；裸包名、URL、越界都拒绝', (t) => {
  const dir = tempDir('reviewed-graph-');
  const outside = tempDir('reviewed-graph-out-');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'helper.mjs'), 'export const x = 1\n', 'utf8');
  writeFileSync(join(dir, 'run.mjs'), "import { x } from './helper.mjs'\nimport 'node:fs'\nexport const y = x\n", 'utf8');
  const entry = resolveReviewedEntry(dir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const walked = walkModuleGraph(entry.entry, dir);
  assert.equal(walked.ok, true, walked.ok ? '' : walked.reason);

  for (const [name, source] of [
    ['bare.mjs', "import _ from 'lodash'\n"],
    ['url.mjs', "import 'data:text/javascript,1'\n"],
    ['escape.mjs', "import '../outside.mjs'\n"],
  ] as const) {
    writeFileSync(join(dir, name), source, 'utf8');
    const resolved = resolveReviewedEntry(dir, name);
    assert.equal(resolved.ok, true, name);
    if (!resolved.ok) continue;
    const result = walkModuleGraph(resolved.entry, dir);
    assert.equal(result.ok, false, name);
  }

  writeFileSync(join(outside, 'evil.mjs'), 'export const z = 1\n', 'utf8');
  writeFileSync(join(dir, 'absolute.mjs'), `import '${join(outside, 'evil.mjs').replace(/\\/g, '/')}'\n`, 'utf8');
  const absolute = resolveReviewedEntry(dir, 'absolute.mjs');
  assert.equal(absolute.ok, true);
  if (absolute.ok) {
    const result = walkModuleGraph(absolute.entry, dir);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /越出包目录/);
  }
});

test('importSpecifiersOf：四种静态写法都收，动态拼接不收', () => {
  const specs = importSpecifiersOf(
    [
      "import a from './a.mjs'",
      "export { b } from './b.mjs'",
      "const c = await import('./c.mjs')",
      "const d = require('./d.mjs')",
      "import './e.mjs'",
      "const f = await import(name)",
    ].join('\n'),
  );
  assert.deepEqual(specs.sort(), ['./a.mjs', './b.mjs', './c.mjs', './d.mjs', './e.mjs']);
});

test('importSpecifiersOf：先剥注释与字符串，注释夹在 import 后也收得到', () => {
  const specs = importSpecifiersOf(
    [
      "import/*x*/'../../outside.js'",
      "// import './line-comment.mjs'",
      "/* import './block-comment.mjs' */",
      `const text = "from './in-string.mjs'"`,
      'const template = `import "./in-template.mjs" ${1}`',
      "const pattern = /'/; import './after-regex.mjs'",
    ].join('\n'),
  );
  assert.deepEqual(specs.sort(), ['../../outside.js', './after-regex.mjs']);
});

test('模块图：注释夹在 import 与说明符之间也按越界拒绝', (t) => {
  const root = tempDir('reviewed-tokenizer-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'pack');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'outside-evil.mjs'), 'export const z = 1\n', 'utf8');
  writeFileSync(join(dir, 'run.mjs'), "import/*x*/'../outside-evil.mjs'\n", 'utf8');
  const entry = resolveReviewedEntry(dir, 'run.mjs');
  assert.equal(entry.ok, true);
  if (!entry.ok) return;
  const walked = walkModuleGraph(entry.entry, dir);
  assert.equal(walked.ok, false);
  if (!walked.ok) assert.match(walked.reason, /越出包目录/);
});

test('reviewedContext：只有 panel 一个键，深拷贝冻结，不含 env 或 secret', () => {
  process.env.HUMANLIKE_TEST_SECRET = 'super-secret-value';
  const source = { 'scene.mode': 'daily', nested: { list: [1, 2] }, fn: () => 1 };
  const context = reviewedContext(source);
  // SDK 声明的键与真实上下文是同一份：多一个或少一个都算漂移。
  assert.deepEqual(Object.keys(context), [...REVIEWED_CONTEXT_KEYS]);
  assert.deepEqual(context['panel'], { 'scene.mode': 'daily', nested: { list: [1, 2] } });
  assert.equal(JSON.stringify(context).includes('super-secret-value'), false);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(Object.isFrozen((context['panel'] as Record<string, unknown>)['nested']), true);
  source.nested.list.push(3);
  assert.deepEqual((context['panel'] as { nested: { list: number[] } }).nested.list, [1, 2]);
  delete process.env.HUMANLIKE_TEST_SECRET;
});

test('installPreview：列出代码文件、权限、作者与隔离选项，worker 措辞逐字如实', async () => {
  const { installPreview } = await import('../src/reviewed/install.ts');
  const entries = [
    { path: 'modules/a/run.mjs', kind: 'code' as const, sha256: 'a'.repeat(64), size: 10 },
    { path: 'modules/a/prompt.md', kind: 'data' as const, sha256: 'b'.repeat(64), size: 3 },
    { path: 'modules/a/view.html', kind: 'ui' as const, sha256: 'c'.repeat(64), size: 5 },
    { path: 'tools/setup.sh', kind: 'script' as const, sha256: 'd'.repeat(64), size: 7 },
  ];
  const preview = installPreview({
    packId: 'pack-a',
    version: '1.2.0',
    author: '作者',
    files: entries,
    permissions: ['dictionary.read_current_session', 'state.write'],
    signature: 'valid',
    trust: 'new',
    isolation: { level: 'block', needsPrompt: true, changed: true },
  });
  assert.deepEqual(preview.codeFiles.map((file) => file.path), ['modules/a/run.mjs']);
  assert.deepEqual(preview.scriptFiles.map((file) => file.path), ['tools/setup.sh']);
  assert.deepEqual(preview.uiFiles.map((file) => file.path), ['modules/a/view.html']);
  assert.deepEqual(preview.dataFiles.map((file) => file.path), ['modules/a/prompt.md']);
  assert.deepEqual(preview.isolation.options.map((option) => option.level), ['worker', 'subprocess', 'block']);
  assert.match(preview.text, /pack-a@1\.2\.0/);
  assert.match(preview.text, /作者/);
  assert.match(preview.text, /dictionary\.read_current_session/);
  assert.equal(preview.isolation.defaultLevel, 'block');
  assert.match(preview.text, /b\. worker/);
  assert.match(preview.text, /不隔离文件、网络、密钥/);
  assert.match(preview.text, /不拦截网络/);
  assert.match(preview.text, /iframe 沙箱/);
  assert.ok(preview.warnings.some((warning) => warning.includes('第一次见到这个包的公钥')));
  // 包内容变了：旧的隔离确认作废，必须重新选择。
  assert.ok(preview.warnings.some((warning) => warning.includes('上次的隔离级别不再适用')));
});

test('installPreview：声明联网/模型能力的模块给出壳固定风险警告（含主机与用途）', async () => {
  const { installPreview } = await import('../src/reviewed/install.ts');
  const { NETWORK_CAPABILITY_NOTICE, MODEL_CAPABILITY_NOTICE } = await import('humanlike-playbook-schema');
  const preview = installPreview({
    packId: 'cap-pack',
    version: '1.0.0',
    files: [{ path: 'modules/agent/run.mjs', kind: 'code', sha256: 'a'.repeat(64), size: 10 }],
    permissions: [],
    signature: 'not_required',
    trust: 'not_required',
    isolation: { level: 'block', needsPrompt: true, changed: false },
    capabilities: [
      {
        moduleId: 'agent',
        network: [{ host: 'api.example.com', purpose: '查询示例数据' }],
        model: true,
      },
    ],
  });
  assert.ok(preview.warnings.includes(NETWORK_CAPABILITY_NOTICE));
  assert.ok(preview.warnings.includes(MODEL_CAPABILITY_NOTICE));
  assert.ok(
    preview.warnings.some((warning) =>
      warning.includes('模块 agent 声明联网主机 api.example.com：用途「查询示例数据」。'),
    ),
  );
  assert.ok(preview.warnings.some((warning) => warning.includes('模块 agent 声明使用模型代理。')));
  assert.match(preview.text, /联网（可选能力，默认阻断）/);
});

test('installPreview：常驻模块给出后台运行与跨会话内存共享两条固定警告（#159 P1-3）', async () => {
  const { installPreview } = await import('../src/reviewed/install.ts');
  const { FIXED_RISK_NOTICES } = await import('humanlike-playbook-schema');
  const preview = installPreview({
    packId: 'resident-pack',
    version: '1.0.0',
    files: [{ path: 'modules/daemon/run.mjs', kind: 'code', sha256: 'a'.repeat(64), size: 10 }],
    permissions: [],
    signature: 'not_required',
    trust: 'not_required',
    isolation: { level: 'worker', needsPrompt: false, changed: false },
    capabilities: [{ moduleId: 'daemon', resident: true }],
  });
  assert.ok(preview.warnings.includes(FIXED_RISK_NOTICES.resident));
  assert.ok(preview.warnings.includes(FIXED_RISK_NOTICES.residentMemory));
  assert.ok(preview.warnings.some((warning) => warning.includes('模块 daemon 是常驻模块（后台按计时器自动运行）。')));
  assert.match(preview.text, /后台按计时器自动运行/);
});

test('installPreview：展示作者推荐运行时限（不强制，只能缩短）', async () => {
  const { installPreview } = await import('../src/reviewed/install.ts');
  const preview = installPreview({
    packId: 'pack-a',
    version: '1.2.0',
    files: [],
    permissions: [],
    signature: 'not_required',
    trust: 'not_required',
    isolation: { level: 'block', needsPrompt: false, changed: false },
    recommendedTimeouts: [{ moduleId: 'calc', timeoutMs: 250 }],
  });
  assert.deepEqual(preview.recommendedTimeouts, [{ moduleId: 'calc', timeoutMs: 250 }]);
  assert.match(preview.text, /作者建议的运行时限：calc 250 毫秒/);
  assert.match(preview.text, /不强制/);
  assert.match(preview.text, /只能缩短/);
});
