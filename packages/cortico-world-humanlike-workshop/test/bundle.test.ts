/**
 * 导出 / 导入（#24）：
 * - 往返字节与清单哈希一致；
 * - 哈希不符、格式版本不兼容、包外引用、坏 YAML 都被拒绝；
 * - 同 id 覆盖草稿必须显式确认；
 * - 导出不写运行时数据，导入只写草稿目录；
 * - 路径守卫（../、绝对路径、符号链接越界、UNC）不放松。
 * 全部用临时目录与合成包，不调模型、不出网、不执行包内代码。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { minimalPackFiles } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  TOOL_EXPAND,
  TOOL_EXPORT,
  TOOL_IMPORT,
  TOOL_PACK,
  TOOL_PREVIEW,
  buildBundle,
  parseBundle,
  readDraft,
  resolveBundleTarget,
  templateFiles,
} from '../src/index.ts';
import { bundleDigest, type BundleContent } from '../src/bundle.ts';
import { resolveBundleReadPath } from '../src/bundle-files.ts';
import { call, callContext, harness, isFailed, textOf } from './helpers/harness.ts';
import { tempDir, writeDraft } from './helpers/draft.ts';
import {
  exportsDir,
  readBundleFile,
  sortFiles,
  walkTree,
  writeBundleFile,
  type JsonBundle,
} from './helpers/bundle.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

const firstPack = (): PackFile[] => templateFiles('minimal');

/** 第 1 版原样另存夹具：根清单故意用 CRLF 换行，且没有 author / credits 行。 */
const legacyV1Pack = (): PackFile[] => {
  const root = [
    '# 第 1 版原样注释：不应被改写或补写署名',
    'id: idiom-local',
    "version: '0.1.0'",
    'schemaVersion: 1',
    'hostApi: 6',
    'modules: [modules/lookup/module.yaml]',
    'panel: panel/fields.yaml',
    'tests: tests/cases.yaml',
    '',
  ].join('\r\n');
  return minimalPackFiles().map((file) =>
    file.path === 'playbook.yaml' ? { path: file.path, text: root } : file,
  );
};

/** 一份能通过校验的包根元信息，配 buildBundle 构造坏包用。 */
const samplePlaybook = {
  id: 'idiom-local',
  version: '0.1.0',
  schemaVersion: 2,
  hostApi: 6,
  modules: ['modules/lookup/module.yaml'],
};

const outsideDir = (t: TestContext, prefix = 'humanlike-workshop-bundle-'): string => {
  const dir = tempDir(prefix);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/* ── 往返 ───────────────────────────────────────────────────────── */

test('导出 → 导入：文件逐字节一致，再导出清单哈希不变', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());

  const exported = await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });
  assert.equal(isFailed(exported), false, textOf(exported));
  assert.match(textOf(exported), /清单 sha256：[0-9a-f]{64}/);

  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');
  const first = readBundleFile(bundlePath);
  assert.equal(first.format, BUNDLE_FORMAT);
  assert.equal(first.formatVersion, BUNDLE_FORMAT_VERSION);
  assert.equal(first.manifest.algorithm, 'sha256');
  assert.deepEqual(
    first.files.map((file) => file.path),
    sortFiles(firstPack()).map((file) => file.path),
    'bundle 内的文件按路径排序',
  );

  const imported = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'restored' });
  assert.equal(isFailed(imported), false, textOf(imported));
  assert.match(textOf(imported), /导入完成：包 idiom-local@0\.1\.0/);
  assert.match(textOf(imported), /清单 sha256：[0-9a-f]{64}/);

  const restored = readDraft(h.draftsRoot, 'restored');
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  // 逐字节：路径与原文都相等，不是只比字段数。导出会把作者与致谢写进包根，
  // 所以基准是 bundle 里的内容（也就是导入前的同一份），不是未改写的源草稿。
  assert.deepEqual(sortFiles(restored.files), sortFiles(first.files));

  const again = await call(h.world, TOOL_EXPORT, { draft: 'restored', out: 'again.bundle.json' });
  assert.equal(isFailed(again), false, textOf(again));
  const againPath = join(exportsDir(h.dataDir), 'again.bundle.json');
  const second = readBundleFile(againPath);
  assert.equal(second.manifest.digest, first.manifest.digest, '同一内容的稳定 JSON 摘要必须相同');
  assert.equal(
    readFileSync(againPath, 'utf8'),
    readFileSync(bundlePath, 'utf8'),
    '同一内容再导出必须逐字节一致',
  );
});

test('文件集合 + 绝对目标路径也能导出（不需要草稿与启用）', async (t) => {
  const h = await harness(t, { enabled: false });
  const outside = outsideDir(t);
  const out = join(outside, 'inline.bundle.json');

  const exported = await call(h.world, TOOL_EXPORT, { files: firstPack(), out });
  assert.equal(isFailed(exported), false, textOf(exported));
  assert.equal(existsSync(out), true);
  assert.equal(readBundleFile(out).pack['id'], 'idiom-local');

  // 没有草稿根，也不该写任何数据目录内容（文件与目录都不留）。
  assert.deepEqual(walkTree(h.dataDir), { files: [], dirs: [] });
});

/* ── 原样另存（verbatim） ──────────────────────────────────────── */

test('verbatim：第 1 版包按原字节另存，不写署名、不重签', async (t) => {
  const h = await harness(t);
  const input = legacyV1Pack();
  const outcome = await call(h.world, TOOL_EXPORT, {
    files: input,
    out: 'legacy.bundle.json',
    verbatim: true,
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const receipt = textOf(outcome);
  assert.match(receipt, /原样另存完成：包 idiom-local@0\.1\.0（清单格式第 1 版，已退役）/);
  assert.ok(receipt.includes(`文件 ${input.length} 个 →`), receipt);
  assert.match(receipt, /文件逐字节未改写、未写署名、未签名/);
  assert.match(receipt, /格式版本：2/);
  assert.match(receipt, /清单 sha256：[0-9a-f]{64}/);

  const outPath = join(exportsDir(h.dataDir), 'legacy.bundle.json');
  assert.equal(existsSync(outPath), true);
  const raw = readFileSync(outPath, 'utf8');
  assert.doesNotMatch(raw, /"signature"/);
  const parsed = parseBundle(raw);
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason);
  if (!parsed.ok) return;
  assert.equal(parsed.bundle.pack.id, 'idiom-local');
  assert.equal(parsed.bundle.pack.version, '0.1.0');
  assert.equal(parsed.bundle.pack.schemaVersion, 1);
  assert.equal(parsed.bundle.pack.hostApi, 6);
  assert.equal('signature' in parsed.bundle.manifest, false);
  assert.deepEqual(sortFiles(parsed.bundle.files), sortFiles(input));
  const rootOut = parsed.bundle.files.find((file) => file.path === 'playbook.yaml')?.text ?? '';
  assert.equal(rootOut, input.find((file) => file.path === 'playbook.yaml')?.text);
  assert.doesNotMatch(rootOut, /^author:/m);
  assert.doesNotMatch(rootOut, /^credits:/m);
  assert.ok(rootOut.includes('\r\n'), 'CRLF 换行应原样保留');
  assert.ok(receipt.includes(parsed.bundle.manifest.digest));

  // 目标已存在时同样遵守 overwrite 语义。
  const again = await call(h.world, TOOL_EXPORT, {
    files: input,
    out: 'legacy.bundle.json',
    verbatim: true,
  });
  assert.ok(isFailed(again));
  assert.match(textOf(again), /\[E_BUNDLE_TARGET\]/);

  // 它只是备份：交给 workshop_import 仍会被共享校验器按第 1 版拒绝。
  const imported = await call(h.world, TOOL_IMPORT, { bundle: 'legacy.bundle.json', name: 'legacy' });
  assert.ok(isFailed(imported));
  assert.match(textOf(imported), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(imported), /E_VERSION_SCHEMA/);
  assert.match(textOf(imported), /已退役/);
  assert.equal(existsSync(join(h.draftsRoot, 'legacy')), false);
});

test('verbatim：更高版本包也按原字节另存，并标明版本高于当前支持', async (t) => {
  const h = await harness(t);
  const input = minimalPackFiles().map((file) =>
    file.path === 'playbook.yaml'
      ? { ...file, text: file.text.replace('schemaVersion: 2', 'schemaVersion: 9') }
      : file,
  );
  const outcome = await call(h.world, TOOL_EXPORT, {
    files: input,
    out: 'newer.bundle.json',
    verbatim: true,
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /（清单格式第 9 版，版本高于当前支持）/);
  const parsed = parseBundle(readFileSync(join(exportsDir(h.dataDir), 'newer.bundle.json'), 'utf8'));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.bundle.pack.schemaVersion, 9);
  assert.deepEqual(sortFiles(parsed.bundle.files), sortFiles(input));
});

test('verbatim：草稿目录里的第 1 版包也能原样另存', async (t) => {
  const h = await harness(t);
  const input = legacyV1Pack();
  writeDraft(h.draftsRoot, 'legacy-draft', input);
  const outcome = await call(h.world, TOOL_EXPORT, {
    draft: 'legacy-draft',
    out: 'legacy-draft.bundle.json',
    verbatim: true,
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const parsed = parseBundle(
    readFileSync(join(exportsDir(h.dataDir), 'legacy-draft.bundle.json'), 'utf8'),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(sortFiles(parsed.bundle.files), sortFiles(input));
});

test('verbatim：当前第 2 版合法包被拒，提示用普通导出', async (t) => {
  const h = await harness(t);
  const outcome = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: 'current.bundle.json',
    verbatim: true,
  });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /\[E_BUNDLE_PACK\]/);
  assert.match(text, /原样另存只用于清单格式版本不受支持的包/);
  assert.match(text, /当前版本的包请用普通导出/);
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'current.bundle.json')), false);
});

test('verbatim：第 2 版包还有形状错误时被拒，并指向 workshop_validate', async (t) => {
  const h = await harness(t);
  const broken = firstPack().filter((file) => file.path !== 'modules/lookup/prompt.md');
  const outcome = await call(h.world, TOOL_EXPORT, {
    files: broken,
    out: 'broken.bundle.json',
    verbatim: true,
  });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /原样另存只用于清单格式版本不受支持的包/);
  assert.match(text, /这个包还有别的问题，先用 workshop_validate 查看并修复/);
  assert.match(text, /E_REF_MISSING/);
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'broken.bundle.json')), false);
});

test('verbatim：根清单读不到可用的身份字段时明确拒绝', async (t) => {
  const h = await harness(t);
  const files = legacyV1Pack().map((file) =>
    file.path === 'playbook.yaml'
      ? { ...file, text: file.text.replace('hostApi: 6\r\n', '') }
      : file,
  );
  const outcome = await call(h.world, TOOL_EXPORT, {
    files,
    out: 'missing-fields.bundle.json',
    verbatim: true,
  });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /原样另存需要根清单 playbook\.yaml 顶层可用的 id、version、schemaVersion、hostApi/);
  assert.match(text, /hostApi/);
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'missing-fields.bundle.json')), false);
});

test('verbatim: false 仍走普通导出（写入署名并重校验）', async (t) => {
  const h = await harness(t);
  const outcome = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: 'plain.bundle.json',
    verbatim: false,
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /^导出完成：包 idiom-local@0\.1\.0/);
  const parsed = parseBundle(readFileSync(join(exportsDir(h.dataDir), 'plain.bundle.json'), 'utf8'));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.bundle.pack.schemaVersion, 2);
  const root = parsed.bundle.files.find((file) => file.path === 'playbook.yaml')?.text ?? '';
  assert.match(root, /^author: workshop-tester$/m);
  assert.match(root, /^credits:/m);
});

test('verbatim 只属于 workshop_export：pack / expand 不接受，导出拒绝非布尔值', async (t) => {
  const h = await harness(t);

  const packed = await call(h.world, TOOL_PACK, { files: firstPack(), verbatim: true });
  assert.ok(isFailed(packed));
  assert.match(textOf(packed), /未知参数：verbatim/);
  assert.match(textOf(packed), new RegExp(`${TOOL_PACK} 只接受 files、draft、out、overwrite`));

  const expanded = await call(h.world, TOOL_EXPAND, { files: firstPack(), verbatim: true });
  assert.ok(isFailed(expanded));
  assert.match(textOf(expanded), /未知参数：verbatim/);

  const bad = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: 'x.json',
    verbatim: 'yes',
  });
  assert.ok(isFailed(bad));
  assert.match(textOf(bad), /verbatim 必须是布尔值/);
});

/* ── 拒绝：哈希、版本、形状 ──────────────────────────────────────── */

test('清单哈希不符：拒绝导入，不写草稿也不留 staging', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });

  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');
  const bundle = readBundleFile(bundlePath);
  bundle.files[0].text += '\n偷偷改一行\n';
  writeBundleFile(bundlePath, bundle);

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'tampered' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_HASH\]/);
  // 新 bundle 带逐文件清单：先报出被改的文件，再谈整份摘要。
  assert.match(textOf(outcome), /清单哈希不符|sha256 与内容不符/);
  assert.equal(existsSync(join(h.draftsRoot, 'tampered')), false);
  assert.equal(
    readdirSync(h.draftsRoot).some((name) => name.startsWith('.import-')),
    false,
    '失败后不留 staging',
  );
});

test('格式版本不兼容：先报版本，不动包内容', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });
  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');

  // 更新的 bundle 还会带新字段：版本检查必须先于形状检查，报版本而不是「未知字段」。
  const newer = readBundleFile(bundlePath) as JsonBundle & { futureField?: string };
  newer.formatVersion = BUNDLE_FORMAT_VERSION + 1;
  newer.futureField = 'x';
  writeBundleFile(bundlePath, newer);
  const newerOutcome = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'x' });
  assert.ok(isFailed(newerOutcome));
  assert.match(textOf(newerOutcome), /\[E_BUNDLE_VERSION\]/);
  assert.match(textOf(newerOutcome), /本工坊支持/);
  assert.doesNotMatch(textOf(newerOutcome), /E_BUNDLE_SHAPE/);

  const otherFormat = readBundleFile(bundlePath);
  otherFormat.format = 'something-else';
  otherFormat.formatVersion = BUNDLE_FORMAT_VERSION;
  writeBundleFile(bundlePath, otherFormat);
  const formatOutcome = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'x' });
  assert.ok(isFailed(formatOutcome));
  assert.match(textOf(formatOutcome), /\[E_BUNDLE_FORMAT\]/);

  assert.equal(existsSync(join(h.draftsRoot, 'x')), false);
});

/* ── 形状不对：未知顶层字段、坏 manifest 都拒绝 ────────────────── */

/** 手造一份 v1 旧 bundle（没有 packMeta），摘要按 v1 的固定形状算。 */
function v1BundleText(): string {
  const content: BundleContent = {
    format: BUNDLE_FORMAT,
    formatVersion: 1,
    createdWith: { workshop: 'cortico-world-humanlike-workshop', schemaVersion: 1, worldApi: 6 },
    pack: {
      id: samplePlaybook.id,
      version: samplePlaybook.version,
      schemaVersion: samplePlaybook.schemaVersion,
      hostApi: samplePlaybook.hostApi,
    },
    files: sortFiles(firstPack()),
  };
  const digest = bundleDigest(content);
  return `${JSON.stringify({ ...content, manifest: { algorithm: 'sha256', digest } }, null, 2)}\n`;
}

test('v1 旧 bundle 仍可导入，摘要按它自己的版本不变', async (t) => {
  const h = await harness(t);
  const text = v1BundleText();
  const path = join(outsideDir(t), 'v1.bundle.json');
  writeFileSync(path, text, 'utf8');
  const declared = (JSON.parse(text) as { manifest: { digest: string } }).manifest.digest;

  const parsed = parseBundle(text);
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason);
  if (parsed.ok) {
    assert.equal(parsed.bundle.formatVersion, 1);
    assert.equal(parsed.bundle.manifest.digest, declared, 'v1 摘要不能被 v2 的算法改写');
  }

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'v1' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /格式版本：1/);
  assert.match(textOf(outcome), new RegExp(declared));
});

test('v1 声明带 packMeta：明确拒绝，不按 v2 猜', async (t) => {
  const h = await harness(t);
  const content = JSON.parse(v1BundleText()) as Record<string, unknown>;
  const withMeta = { ...content, packMeta: { author: 'A' } };
  const path = join(outsideDir(t), 'v1-meta.bundle.json');
  writeFileSync(path, `${JSON.stringify(withMeta, null, 2)}\n`, 'utf8');

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'v1-meta' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(outcome), /没有 packMeta/);
});

test('packMeta 形状：空数组与未知字段都拒绝', async (t) => {
  const h = await harness(t);
  const dir = outsideDir(t);

  const empty = { ...buildBundle(firstPack(), samplePlaybook), packMeta: { author: [] } };
  const emptyPath = join(dir, 'empty.bundle.json');
  writeBundleFile(emptyPath, empty);
  const emptyOutcome = await call(h.world, TOOL_IMPORT, { bundle: emptyPath, name: 'empty' });
  assert.ok(isFailed(emptyOutcome));
  assert.match(textOf(emptyOutcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(emptyOutcome), /非空字符串数组/);

  const unknown = {
    ...buildBundle(firstPack(), samplePlaybook),
    packMeta: { author: 'A', surprise: 'x' },
  };
  const unknownPath = join(dir, 'unknown.bundle.json');
  writeBundleFile(unknownPath, unknown);
  const unknownOutcome = await call(h.world, TOOL_IMPORT, { bundle: unknownPath, name: 'unknown' });
  assert.ok(isFailed(unknownOutcome));
  assert.match(textOf(unknownOutcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(unknownOutcome), /未知字段：surprise/);
});

test('形状不对：未知顶层字段、坏 manifest 都拒绝', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });
  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');

  const extra = readBundleFile(bundlePath) as JsonBundle & { surprise?: string };
  extra.surprise = 'x';
  writeBundleFile(bundlePath, extra);
  const extraOutcome = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'x' });
  assert.ok(isFailed(extraOutcome));
  assert.match(textOf(extraOutcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(extraOutcome), /未知字段：surprise/);

  // 先造一份干净 bundle，再只改 digest：否则上一步的 surprise 字段会让断言因错误原因通过。
  writeBundleFile(bundlePath, buildBundle(firstPack(), samplePlaybook));
  const badManifest = readBundleFile(bundlePath);
  badManifest.manifest.digest = 'not-a-digest';
  writeBundleFile(bundlePath, badManifest);
  const manifestOutcome = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'x' });
  assert.ok(isFailed(manifestOutcome));
  assert.match(textOf(manifestOutcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(manifestOutcome), /manifest\.digest/);
});

/* ── 拒绝：包内容 ───────────────────────────────────────────────── */

test('包外引用：共享校验器报 E_PATH_ESCAPE，导入不落盘', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const bundle = buildBundle([{ path: '../escape.yaml', text: 'x: 1\n' }], samplePlaybook);
  const path = join(outside, 'escape.bundle.json');
  writeBundleFile(path, bundle);

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'bad' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(outcome), /E_PATH_ESCAPE/);
  assert.equal(existsSync(join(h.draftsRoot, 'bad')), false);
});

test('坏 YAML：导入拒绝；导出也不写目标文件', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const bundle = buildBundle([{ path: 'playbook.yaml', text: 'id: [unclosed\n' }], samplePlaybook);
  const path = join(outside, 'broken.bundle.json');
  writeBundleFile(path, bundle);

  const imported = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'bad' });
  assert.ok(isFailed(imported));
  assert.match(textOf(imported), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(imported), /E_YAML_PARSE/);

  const out = join(outside, 'never-written.json');
  const exported = await call(h.world, TOOL_EXPORT, {
    files: [{ path: 'playbook.yaml', text: 'id: [unclosed\n' }],
    out,
  });
  assert.ok(isFailed(exported));
  assert.match(textOf(exported), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(exported), /E_YAML_PARSE/);
  assert.equal(existsSync(out), false, '校验失败时不能留下半份导出文件');
});

test('身份不一致：bundle 声明的包 id/版本与包根清单不符就拒绝', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const bundle = buildBundle(firstPack(), { ...samplePlaybook, id: 'other-pack' });
  const path = join(outside, 'mismatch.bundle.json');
  writeBundleFile(path, bundle);

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'bad' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(outcome), /包身份不一致/);
});

/* ── 覆盖确认 ──────────────────────────────────────────────────── */

test('同 id 覆盖草稿必须显式确认，确认后内容真的换新', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'v1.bundle.json' });

  const first = await call(h.world, TOOL_IMPORT, { bundle: 'v1.bundle.json', name: 'copy' });
  assert.equal(isFailed(first), false, textOf(first));

  const refused = await call(h.world, TOOL_IMPORT, { bundle: 'v1.bundle.json', name: 'copy' });
  assert.ok(isFailed(refused));
  assert.match(textOf(refused), /\[E_BUNDLE_TARGET\]/);
  assert.match(textOf(refused), /idiom-local@0\.1\.0/);
  assert.match(textOf(refused), /overwrite: true/);

  // 改一份内容再导出：覆盖后必须是新字节。
  const changed = firstPack().map((file) =>
    file.path === 'modules/lookup/prompt.md' ? { ...file, text: '改过的提示词。\n' } : file,
  );
  const changedBundle = buildBundle(changed, samplePlaybook);
  writeBundleFile(join(exportsDir(h.dataDir), 'v2.bundle.json'), changedBundle);

  const overwritten = await call(h.world, TOOL_IMPORT, {
    bundle: 'v2.bundle.json',
    name: 'copy',
    overwrite: true,
  });
  assert.equal(isFailed(overwritten), false, textOf(overwritten));
  assert.match(textOf(overwritten), /已覆盖同路径草稿/);
  assert.equal(
    readFileSync(join(h.draftsRoot, 'copy', 'modules', 'lookup', 'prompt.md'), 'utf8'),
    '改过的提示词。\n',
  );
});

test('嵌套草稿名：父目录在草稿根内建好', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const out = join(outside, 'pkg.bundle.json');
  await call(h.world, TOOL_EXPORT, { files: firstPack(), out });

  const imported = await call(h.world, TOOL_IMPORT, { bundle: out, name: 'nested/deep' });
  assert.equal(isFailed(imported), false, textOf(imported));
  const restored = readDraft(h.draftsRoot, 'nested/deep');
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.deepEqual(sortFiles(restored.files), sortFiles(readBundleFile(out).files));
});

test('导出目标已存在：默认拒绝，overwrite=true 才覆盖', async (t) => {
  const h = await harness(t);
  const first = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: 'same.bundle.json' });
  assert.equal(isFailed(first), false, textOf(first));

  const refused = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: 'same.bundle.json' });
  assert.ok(isFailed(refused));
  assert.match(textOf(refused), /\[E_BUNDLE_TARGET\]/);
  assert.match(textOf(refused), /overwrite: true/);

  const allowed = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: 'same.bundle.json',
    overwrite: true,
  });
  assert.equal(isFailed(allowed), false, textOf(allowed));
});

/* ── 写入范围 ──────────────────────────────────────────────────── */

test('导出只写目标文件：不写运行时数据与密钥', async (t) => {
  const h = await harness(t);
  const exported = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: 'inline.bundle.json' });
  assert.equal(isFailed(exported), false, textOf(exported));

  assert.deepEqual(walkTree(h.dataDir), {
    files: ['humanlike-workshop/exports/inline.bundle.json'],
    dirs: ['humanlike-workshop', 'humanlike-workshop/exports'],
  });
  const text = readFileSync(join(exportsDir(h.dataDir), 'inline.bundle.json'), 'utf8');
  assert.doesNotMatch(text, /apiKey|api_key|secret|password/i);
  // 包里只有那组数据文件，没有 settings / pending / 台账。
  const bundle = readBundleFile(join(exportsDir(h.dataDir), 'inline.bundle.json'));
  assert.deepEqual(
    bundle.files.map((file) => file.path).sort(),
    firstPack().map((file) => file.path).sort(),
  );
});

test('导入只写草稿目录：不写壳的 packs/ 与任何运行时文件', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const out = join(outside, 'pkg.bundle.json');
  await call(h.world, TOOL_EXPORT, { files: firstPack(), out });

  const imported = await call(h.world, TOOL_IMPORT, { bundle: out, name: 'only-draft' });
  assert.equal(isFailed(imported), false, textOf(imported));

  const written = walkTree(h.dataDir);
  assert.ok(written.files.length > 0);
  const draftPrefix = 'humanlike-workshop/drafts/only-draft';
  for (const file of written.files) {
    assert.ok(file.startsWith(`${draftPrefix}/`), `只允许写草稿目录，实际写了文件：${file}`);
  }
  for (const dir of written.dirs) {
    assert.ok(
      dir === 'humanlike-workshop' ||
        dir === 'humanlike-workshop/drafts' ||
        dir === draftPrefix ||
        dir.startsWith(`${draftPrefix}/`),
      `只允许写草稿目录，实际写了目录：${dir}`,
    );
  }
  assert.equal(existsSync(join(h.dataDir, 'humanlike-remake')), false, '不能碰壳的包目录');
});

/* ── 路径守卫 ──────────────────────────────────────────────────── */

test('导入路径守卫：相对路径越界、绝对路径、UNC 都拒绝', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const out = join(outside, 'pkg.bundle.json');
  await call(h.world, TOOL_EXPORT, { files: firstPack(), out });

  const escape = await call(h.world, TOOL_IMPORT, { bundle: '../outside.bundle.json', name: 'x' });
  assert.ok(isFailed(escape));
  assert.match(textOf(escape), /\[E_BUNDLE_PATH\]/);
  assert.match(textOf(escape), /越出导出目录/);

  const absoluteName = await call(h.world, TOOL_IMPORT, { bundle: out, name: join(outside, 'draft') });
  assert.ok(isFailed(absoluteName));
  assert.match(textOf(absoluteName), /\[E_BUNDLE_PATH\]/);
  assert.match(textOf(absoluteName), /不接受绝对路径/);

  const parentEscape = await call(h.world, TOOL_IMPORT, { bundle: out, name: '../escape' });
  assert.ok(isFailed(parentEscape));
  assert.match(textOf(parentEscape), /\[E_BUNDLE_PATH\]/);

  const rootItself = await call(h.world, TOOL_IMPORT, { bundle: out, name: '.' });
  assert.ok(isFailed(rootItself));
  assert.match(textOf(rootItself), /不能是草稿根本身/);

  const unc = await call(h.world, TOOL_IMPORT, { bundle: '\\\\server\\share\\x.json' });
  assert.ok(isFailed(unc));
  assert.match(textOf(unc), /\[E_BUNDLE_PATH\]/);
  assert.match(textOf(unc), /UNC 或设备路径/);

  // 拒绝路径不留空目录：草稿根是这些调用建的就回收。
  assert.equal(existsSync(h.draftsRoot), false);
});

test('导入目标符号链接越界：拒绝且不写', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const out = join(outside, 'pkg.bundle.json');
  await call(h.world, TOOL_EXPORT, { files: firstPack(), out });

  mkdirSync(h.draftsRoot, { recursive: true });
  try {
    symlinkSync(outside, join(h.draftsRoot, 'sneaky'), 'junction');
  } catch (error) {
    t.skip(`本机不能创建目录联接：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: out, name: 'sneaky' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_PATH\]/);
  assert.match(textOf(outcome), /草稿根之外/);
});

test('导出的相对目标越界：拒绝写，也不留空的导出目录', async (t) => {
  const h = await harness(t);
  const outcome = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: '../escape.json' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_PATH\]/);
  assert.equal(existsSync(join(h.dataDir, 'humanlike-workshop', 'escape.json')), false);
  assert.equal(existsSync(join(h.dataDir, 'humanlike-workshop')), false);
});

/* ── 启用位与参数 ──────────────────────────────────────────────── */

test('未启用：相对导出与导入都拒绝，白名单内的绝对导出仍可用', async (t) => {
  const outside = outsideDir(t);
  const h = await harness(t, { enabled: false, allowedRoots: [outside] });

  const relative = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: 'x.json' });
  assert.ok(isFailed(relative));
  assert.match(textOf(relative), /未启用/);

  const absolute = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: join(outside, 'x.json') });
  assert.equal(isFailed(absolute), false, textOf(absolute));

  const imported = await call(h.world, TOOL_IMPORT, { bundle: join(outside, 'x.json') });
  assert.ok(isFailed(imported));
  assert.match(textOf(imported), /未启用/);
});

test('绝对路径只允许在数据目录或用户显式配置的白名单目录内', async (t) => {
  const outside = outsideDir(t);
  const h = await harness(t, { allowedRoots: [] });

  // out：白名单为空时，数据目录之外一律拒绝。
  const rejectedOut = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: join(outside, 'x.json'),
  });
  assert.ok(isFailed(rejectedOut));
  assert.match(textOf(rejectedOut), /绝对路径不在允许目录内/);

  // 数据目录内的绝对路径不受影响。
  const inside = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: join(h.dataDir, 'inside.json'),
  });
  assert.equal(isFailed(inside), false, textOf(inside));

  // bundle：同样的门禁在导入读路径上。
  const rejectedBundle = await call(h.world, TOOL_IMPORT, {
    bundle: join(outside, 'x.json'),
    name: 'x',
  });
  assert.ok(isFailed(rejectedBundle));
  assert.match(textOf(rejectedBundle), /绝对路径不在允许目录内/);

  // draft：preview / validate 读草稿目录也走同一门禁。
  const rejectedDraft = await call(h.world, TOOL_PREVIEW, {
    draft: join(outside, 'draft'),
  });
  assert.ok(isFailed(rejectedDraft));
  assert.match(textOf(rejectedDraft), /绝对路径不在允许目录内/);

  // 用户显式配置白名单后放行。
  const allowed = await harness(t, { allowedRoots: [outside] });
  const okOutcome = await call(allowed.world, TOOL_EXPORT, {
    files: firstPack(),
    out: join(outside, 'y.json'),
  });
  assert.equal(isFailed(okOutcome), false, textOf(okOutcome));
});

test('未知参数与错误类型显式拒绝', async (t) => {
  const h = await harness(t);

  const exportExtra = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: 'x.json', extra: 1 });
  assert.ok(isFailed(exportExtra));
  assert.match(textOf(exportExtra), /未知参数：extra/);

  const importExtra = await call(h.world, TOOL_IMPORT, { bundle: 'x.json', extra: 1 });
  assert.ok(isFailed(importExtra));
  assert.match(textOf(importExtra), /未知参数：extra/);

  const noOut = await call(h.world, TOOL_EXPORT, { files: firstPack() });
  assert.ok(isFailed(noOut));
  assert.match(textOf(noOut), /out 必须是非空字符串/);

  const badOverwrite = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: 'x.json',
    overwrite: 'yes',
  });
  assert.ok(isFailed(badOverwrite));
  assert.match(textOf(badOverwrite), /overwrite 必须是布尔值/);

  const both = await call(h.world, TOOL_EXPORT, { files: firstPack(), draft: 'x', out: 'x.json' });
  assert.ok(isFailed(both));
  assert.match(textOf(both), /只能给一个/);
});

test('signal 已中止：导出与导入都不动磁盘', async (t) => {
  const h = await harness(t);
  const controller = new AbortController();
  controller.abort();
  const ctx = callContext({ signal: controller.signal });

  const exported = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: 'x.json' }, ctx);
  assert.ok(isFailed(exported));
  assert.match(textOf(exported), /\[E_BUNDLE_CANCELLED\]/);
  assert.match(textOf(exported), /已取消/);
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'x.json')), false);

  const imported = await call(h.world, TOOL_IMPORT, { bundle: 'x.json' }, ctx);
  assert.ok(isFailed(imported));
  assert.match(textOf(imported), /\[E_BUNDLE_CANCELLED\]/);
  assert.match(textOf(imported), /已取消/);
});

/* ── 格式不变量与摘要 ──────────────────────────────────────────── */

test('files 未按码点排序或路径重复：格式不变量拒绝', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const path = join(outside, 'invariant.bundle.json');
  const clean = buildBundle(firstPack(), samplePlaybook);

  writeBundleFile(path, { ...clean, files: [...clean.files].reverse() });
  const unsorted = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'x' });
  assert.ok(isFailed(unsorted));
  assert.match(textOf(unsorted), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(unsorted), /按路径码点排序/);

  const first = clean.files[0];
  assert.ok(first);
  writeBundleFile(path, { ...clean, files: [first, { ...first }] });
  const duplicate = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'x' });
  assert.ok(isFailed(duplicate));
  assert.match(textOf(duplicate), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(duplicate), /重复路径/);
});

test('清单哈希覆盖路径：只改路径也拒绝', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });
  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');

  const bundle = readBundleFile(bundlePath);
  const first = bundle.files[0];
  assert.ok(first);
  first.path = `renamed/${first.path}`;
  bundle.files = sortFiles(bundle.files);
  writeBundleFile(bundlePath, bundle);

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'x' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_HASH\]/);
});

test('键序重排不影响清单摘要：同一份包仍能导入', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });
  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');
  const bundle = readBundleFile(bundlePath);

  writeBundleFile(bundlePath, {
    manifest: { digest: bundle.manifest.digest, algorithm: bundle.manifest.algorithm },
    files: bundle.files.map((file) => ({ text: file.text, path: file.path })),
    ...(bundle.packMeta === undefined ? {} : { packMeta: bundle.packMeta }),
    pack: {
      hostApi: bundle.pack.hostApi,
      schemaVersion: bundle.pack.schemaVersion,
      version: bundle.pack.version,
      id: bundle.pack.id,
    },
    createdWith: {
      worldApi: bundle.createdWith.worldApi,
      schemaVersion: bundle.createdWith.schemaVersion,
      workshop: bundle.createdWith.workshop,
    },
    formatVersion: bundle.formatVersion,
    format: bundle.format,
  });

  const imported = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'reordered' });
  assert.equal(isFailed(imported), false, textOf(imported));
});

test('createdWith 只是元信息：改它不影响摘要', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'demo', firstPack());
  await call(h.world, TOOL_EXPORT, { draft: 'demo', out: 'demo.bundle.json' });
  const bundlePath = join(exportsDir(h.dataDir), 'demo.bundle.json');

  const bundle = readBundleFile(bundlePath);
  bundle.createdWith.workshop = 'older-workshop';
  bundle.createdWith.schemaVersion = 0;
  writeBundleFile(bundlePath, bundle);

  const imported = await call(h.world, TOOL_IMPORT, { bundle: 'demo.bundle.json', name: 'older' });
  assert.equal(isFailed(imported), false, textOf(imported));
});

/* ── 运行时数据混入 ────────────────────────────────────────────── */

test('草稿混入运行数据：导出拒绝，不把 settings.json 打进包', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'mixed', [
    ...firstPack(),
    { path: 'settings.json', text: '{"apiKey":"sk-secret"}\n' },
  ]);

  const outcome = await call(h.world, TOOL_EXPORT, { draft: 'mixed', out: 'mixed.bundle.json' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(outcome), /settings\.json/);
  assert.equal(existsSync(join(exportsDir(h.dataDir), 'mixed.bundle.json')), false);
});

test('bundle 混入运行数据：导入拒绝，不落草稿', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const path = join(outside, 'runtime.bundle.json');
  writeBundleFile(
    path,
    buildBundle(
      [...firstPack(), { path: 'pending.json', text: '{"queue":[]}\n' }],
      samplePlaybook,
    ),
  );

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'runtime' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(outcome), /pending\.json/);
  assert.equal(existsSync(join(h.draftsRoot, 'runtime')), false);
});

/* ── 符号链接与 UNC ────────────────────────────────────────────── */

test('导出目标：符号链接与 UNC 都拒绝', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  const link = join(h.dataDir, 'linked');
  try {
    symlinkSync(outside, link, 'junction');
  } catch (error) {
    t.skip(`本机不能创建目录联接：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const linked = await call(h.world, TOOL_EXPORT, { files: firstPack(), out: link });
  assert.ok(isFailed(linked));
  assert.match(textOf(linked), /\[E_BUNDLE_PATH\]/);
  assert.equal(existsSync(join(outside, 'x.json')), false);

  const unc = await call(h.world, TOOL_EXPORT, {
    files: firstPack(),
    out: '\\\\server\\share\\x.json',
  });
  assert.ok(isFailed(unc));
  assert.match(textOf(unc), /\[E_BUNDLE_PATH\]/);
  assert.match(textOf(unc), /UNC 或设备路径/);
});

test('读取 bundle 的路径经符号链接越界：拒绝', async (t) => {
  const h = await harness(t);
  const outside = outsideDir(t);
  writeBundleFile(join(outside, 'pkg.bundle.json'), buildBundle(firstPack(), samplePlaybook));

  const exports = exportsDir(h.dataDir);
  mkdirSync(exports, { recursive: true });
  try {
    symlinkSync(outside, join(exports, 'evil'), 'junction');
  } catch (error) {
    t.skip(`本机不能创建目录联接：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: 'evil/pkg.bundle.json', name: 'x' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_PATH\]/);
  assert.match(textOf(outcome), /允许目录之外/);
});


test('导出根自己是 junction 时相对 bundle 路径也拒读（审查 M49）', (t) => {
  const dataDir = tempDir('workshop-bundle-link-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const outside = tempDir('workshop-bundle-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'pkg.json'), '{}', 'utf8');
  mkdirSync(join(dataDir, 'humanlike-workshop'), { recursive: true });
  try {
    symlinkSync(outside, exportsDir(dataDir), 'junction');
  } catch {
    t.skip('本机不允许建 junction');
    return;
  }
  const guarded = resolveBundleReadPath(dataDir, 'pkg.json');
  assert.equal(guarded.ok, false, '导出根指到数据目录外时不能读');
});

test('文件与目录输出都先检查原始 UNC / 设备路径，不创建目录', (t) => {
  const dataDir = tempDir('humanlike-export-unc-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  for (const mode of ['file', 'directory'] as const) {
    for (const out of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\', '\\\\.\\pipe\\x']) {
      const result = resolveBundleTarget({ dataDir, out, mode, fileName: 'sample.json', overwrite: false, label: '导出文件' });
      assert.equal(result.ok, false, out);
      if (!result.ok) assert.equal(result.code, 'E_BUNDLE_PATH', out);
    }
  }
  assert.deepEqual(walkTree(dataDir), { files: [], dirs: [] });
});

test('导出：含界面文件的草稿拒绝无签名导出；verbatim 只读备份不走这道闸', async (t) => {
  const h = await harness(t);
  const uiOnly = templateFiles('family').map((file) => file.path === 'playbook.yaml'
    ? { ...file, text: `${file.text}ui: [card.html]\n` } : file);
  writeDraft(h.draftsRoot, 'ui-only', [...uiOnly, { path: 'card.html', text: '<p>card</p>\n' }]);
  const out = join(h.dataDir, 'ui-only.json');
  const refused = await call(h.world, TOOL_EXPORT, { draft: 'ui-only', out });
  assert.ok(isFailed(refused));
  assert.match(textOf(refused), /\[E_BUNDLE_UNSUPPORTED\]/);
  assert.match(textOf(refused), /签名并打包/);
  assert.equal(existsSync(out), false);

  // verbatim 是豁免的只读出口：拒绝原因走它自己的版本检查，不是无签名导出的闸。
  const verbatim = await call(h.world, TOOL_EXPORT, { draft: 'ui-only', out, verbatim: true, overwrite: true });
  assert.ok(isFailed(verbatim));
  assert.doesNotMatch(textOf(verbatim), /签名并打包/);
  assert.equal(existsSync(out), false);
});
