/**
 * 署名与致谢（#29）：
 * - 工坊自己的 LICENSE / NOTICE 保留 MIT 原文与 ALonT1 的原始版权行，并写明 HorizonCloudy；
 * - 导出把制作者身份写进 author，credits 固定 [HorizonCloudy, ALonT1, …源包作者与致谢] 去重；
 * - 导入保留第三方包自己的 author / credits，回执显示，不编造；
 * - 导出 → 导入 → 再导出，credits 与摘要不变；
 * - 模板与导出用同一份身份推导（空配置 + 本机身份 → 推导出的名字）。
 *
 * 这里断言的是工具的外部行为（workshop_export / workshop_import / workshop_template），
 * 不直接调 pack-meta 的内部函数；身份推导至少一条经 World。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { minimalPackFiles, validatePack } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  TOOL_EXPORT,
  TOOL_IMPORT,
  TOOL_TEMPLATE,
  WORKSHOP_IMPLEMENTATIONS,
  buildBundle,
  readPackMeta,
  templateFiles,
} from '../src/index.ts';
import { call, harness, isFailed, textOf } from './helpers/harness.ts';
import { readBundleFile } from './helpers/bundle.ts';
import { tempDir } from './helpers/draft.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 共享最小包 + 追加的根字段：author / credits / license 等由各测试自己声明。 */
function packWith(rootExtra: readonly string[]): PackFile[] {
  return minimalPackFiles().map((file) =>
    file.path === 'playbook.yaml'
      ? { path: file.path, text: `${file.text}${rootExtra.join('\n')}\n` }
      : file,
  );
}

/* ── 工坊自己的致谢文件 ────────────────────────────────────────── */

test('LICENSE 保留 MIT 原文与两行版权声明（ALonT1、HorizonCloudy）', () => {
  const license = readFileSync(join(PACKAGE_DIR, 'LICENSE'), 'utf8');
  assert.match(license, /^MIT License/);
  assert.match(license, /Copyright \(c\) 2026 alont1/);
  assert.match(license, /Copyright \(c\) 2026 HorizonCloudy/);
  assert.match(license, /Permission is hereby granted, free of charge/);
  assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('NOTICE 写明原项目（MIT）、重制者与第三方包的处理方式', () => {
  const notice = readFileSync(join(PACKAGE_DIR, 'NOTICE'), 'utf8');
  assert.match(notice, /ALonT1/);
  assert.match(notice, /HorizonCloudy/);
  assert.match(notice, /alont123\/cortico-world-humanlike-alont1/);
  assert.match(notice, /MIT/);
  assert.match(notice, /导入的 Playbook 包/);
});

/* ── 导出 / 导入的署名 ────────────────────────────────────────── */

test('导出：author 用制作者身份，credits 固定项在前并叠加源包作者', async (t) => {
  const h = await harness(t, { author: 'maker' });
  const source = packWith([
    'author: X',
    'credits: [ALonT1, X, Y]',
    'license: MIT',
    'homepage: https://example.com/x',
  ]);
  const out = join(h.dataDir, 'meta.bundle.json');

  const exported = await call(h.world, TOOL_EXPORT, { files: source, out });
  assert.equal(isFailed(exported), false, textOf(exported));
  assert.match(textOf(exported), /包作者：maker/);
  assert.match(textOf(exported), /致谢：HorizonCloudy、ALonT1、X、Y/);
  assert.match(textOf(exported), /许可：MIT/);

  const bundle = readBundleFile(out);
  assert.equal(bundle.packMeta?.author, 'maker');
  assert.deepEqual(bundle.packMeta?.credits, ['HorizonCloudy', 'ALonT1', 'X', 'Y']);
  assert.equal(bundle.packMeta?.license, 'MIT');
  assert.equal(bundle.packMeta?.homepage, 'https://example.com/x');

  // 落进包根清单的内容与 bundle 头一致。
  const rootMeta = readPackMeta(bundle.files);
  assert.equal(rootMeta.author, 'maker');
  assert.deepEqual(rootMeta.credits, ['HorizonCloudy', 'ALonT1', 'X', 'Y']);
  assert.equal(rootMeta.license, 'MIT');
});

test('导出：author 为空时明确拒绝，不写文件也不编造名字', async (t) => {
  const home = tempDir('workshop-home-');
  const cwd = tempDir('workshop-cwd-');
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const h = await harness(t, { author: '', identity: { homeDir: home, cwd, env: {} } });
  const out = join(h.dataDir, 'no-author.bundle.json');

  const exported = await call(h.world, TOOL_EXPORT, { files: templateFiles('minimal'), out });
  assert.ok(isFailed(exported));
  assert.match(textOf(exported), /\[E_BUNDLE_AUTHOR\]/);
  assert.match(textOf(exported), /作者未填写/);
  assert.equal(existsSync(out), false, '不该留下文件');
});

test('导出 → 导入 → 再导出：credits 与清单摘要不变', async (t) => {
  const h = await harness(t, { author: 'maker' });
  const source = packWith(['author: X', 'credits: [X]']);
  const firstOut = join(h.dataDir, 'first.bundle.json');
  const first = await call(h.world, TOOL_EXPORT, { files: source, out: firstOut });
  assert.equal(isFailed(first), false, textOf(first));
  const firstBundle = readBundleFile(firstOut);

  const imported = await call(h.world, TOOL_IMPORT, { bundle: firstOut, name: 'cycle' });
  assert.equal(isFailed(imported), false, textOf(imported));

  const secondOut = join(h.dataDir, 'second.bundle.json');
  const second = await call(h.world, TOOL_EXPORT, { draft: 'cycle', out: secondOut });
  assert.equal(isFailed(second), false, textOf(second));
  const secondBundle = readBundleFile(secondOut);

  assert.deepEqual(secondBundle.packMeta, firstBundle.packMeta);
  assert.equal(secondBundle.manifest.digest, firstBundle.manifest.digest);
});

/* ── 导入：保留并显示第三方包的元信息 ────────────────────────── */

test('导入：保留第三方包的 author / credits / license，回执显示', async (t) => {
  const h = await harness(t);
  const files = packWith(['author: [X, Y]', 'credits: [Z]', 'license: Apache-2.0']);
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  const bundle = buildBundle(files, validation.playbook, readPackMeta(files));
  const path = join(h.dataDir, 'third-party.bundle.json');
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'third-party' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /包作者：X、Y/);
  assert.match(textOf(outcome), /许可：Apache-2\.0/);
  assert.match(textOf(outcome), /致谢：Z/);
});

test('导入：没有 author 时不编造', async (t) => {
  const h = await harness(t);
  const files = minimalPackFiles();
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  const bundle = buildBundle(files, validation.playbook);
  const path = join(h.dataDir, 'anonymous.bundle.json');
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'anonymous' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.doesNotMatch(textOf(outcome), /包作者：/);
  assert.doesNotMatch(textOf(outcome), /许可：/);
});

test('导入：bundle 元信息与包根清单不一致就拒绝', async (t) => {
  const h = await harness(t);
  const files = packWith(['author: A']);
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  // 头里声明 B，包里写的是 A。
  const bundle = buildBundle(files, validation.playbook, { author: 'B' });
  const path = join(h.dataDir, 'mismatch.bundle.json');
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'mismatch' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(outcome), /包元信息不一致/);
});

test('导入：credits 只是顺序不同（集合相同）不算不一致', async (t) => {
  const h = await harness(t);
  const files = packWith(['author: A', 'credits: [A, B]']);
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  const bundle = buildBundle(files, validation.playbook, { author: 'A', credits: ['B', 'A'] });
  const path = join(h.dataDir, 'credit-order.bundle.json');
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'credit-order' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
});

/* ── 模板与身份推导（经 World） ────────────────────────────────── */

/** 一个只有 gh hosts.yml 的临时家目录：不读真实的家目录与仓库配置。 */
function ghOnlyIdentity(t: Parameters<typeof harness>[0]): {
  homeDir: string;
  cwd: string;
  env: Record<string, string>;
} {
  const homeDir = tempDir('workshop-home-');
  const cwd = tempDir('workshop-cwd-');
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  mkdirSync(join(homeDir, '.config', 'gh'), { recursive: true });
  writeFileSync(join(homeDir, '.config', 'gh', 'hosts.yml'), 'github.com:\n    user: octocat\n');
  return { homeDir, cwd, env: {} };
}

test('模板：配置的 author 与固定 credits 写进骨架', async (t) => {
  const h = await harness(t, { author: 'my-handle' });
  const template = textOf(await call(h.world, TOOL_TEMPLATE, { kind: 'minimal' }));
  assert.match(template, /author: my-handle/);
  assert.match(template, /credits:\n {2}- HorizonCloudy\n {2}- ALonT1/);
  assert.match(template, /# 「人味」原作者 ALonT1（MIT）/);
});

test('模板：配置为空且本机没有身份时留空键', async (t) => {
  const identity = ghOnlyIdentity(t);
  const h = await harness(t, {
    author: '',
    identity: { homeDir: join(identity.homeDir, 'missing'), cwd: identity.cwd, env: {} },
  });
  const template = textOf(await call(h.world, TOOL_TEMPLATE, { kind: 'minimal' }));
  assert.match(template, /author: "" #/);
});

test('配置为空 + 本机有 gh 身份：模板与导出都用推导身份', async (t) => {
  const identity = ghOnlyIdentity(t);
  const h = await harness(t, { author: '', identity });

  const template = textOf(await call(h.world, TOOL_TEMPLATE, { kind: 'minimal' }));
  assert.match(template, /author: octocat/);

  const out = join(h.dataDir, 'derived.bundle.json');
  const exported = await call(h.world, TOOL_EXPORT, { files: templateFiles('minimal'), out });
  assert.equal(isFailed(exported), false, textOf(exported));
  assert.match(textOf(exported), /包作者：octocat/);
  assert.equal(readBundleFile(out).packMeta?.author, 'octocat');
});
