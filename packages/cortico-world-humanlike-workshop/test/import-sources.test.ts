/**
 * 导入来源（#29）：
 * - 本地文件、粘贴文本、FFA 信封各一条成功路径；
 * - 网址导入明确「尚未支持」，不发请求、不写文件；
 * - 坏来源（坏哈希、坏版本、坏 YAML、坏 FFA）一律拒绝，拒绝路径不写任何文件。
 * 全部用临时目录与合成包，不调模型、不出网、不执行包内代码。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { validatePack } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import {
  TOOL_IMPORT,
  WORKSHOP_IMPLEMENTATIONS,
  buildBundle,
  readDraft,
  readPackMeta,
  templateFiles,
} from '../src/index.ts';
import { bundleText } from '../src/bundle.ts';
import { call, harness, isFailed, textOf } from './helpers/harness.ts';
import { sortFiles } from './helpers/bundle.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

const PACK = {
  id: 'idiom-local',
  version: '0.1.0',
  schemaVersion: 2,
  hostApi: 6,
  modules: [],
};

function sourceFiles(author = 'source-author'): PackFile[] {
  return templateFiles('minimal', author);
}

/** 一份合法 bundle 的文本：包根带 author / credits，bundle 头带同一份元信息。 */
function validBundleText(files: PackFile[] = sourceFiles()): string {
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues));
  if (!validation.ok) throw new Error('夹具不合法');
  return bundleText(buildBundle(files, validation.playbook, readPackMeta(files)));
}

interface RawBundle {
  formatVersion: number;
  files: Array<{ path: string; text: string }>;
}

const parseRaw = (text: string): RawBundle => JSON.parse(text) as RawBundle;

/* ── 三种来源 ──────────────────────────────────────────────────── */

test('本地文件导入：成功并显示来源与包元信息', async (t) => {
  const h = await harness(t);
  const text = validBundleText();
  const path = join(h.dataDir, 'local.bundle.json');
  writeFileSync(path, text, 'utf8');

  const outcome = await call(h.world, TOOL_IMPORT, { bundle: path, name: 'local' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /导入完成：包 idiom-local@0\.1\.0/);
  assert.match(textOf(outcome), /来源：本地文件/);
  assert.match(textOf(outcome), /包作者：source-author/);
  assert.match(textOf(outcome), /致谢：HorizonCloudy、ALonT1/);

  const draft = readDraft(h.draftsRoot, 'local');
  assert.equal(draft.ok, true);
  if (draft.ok) assert.deepEqual(sortFiles(draft.files), sortFiles(parseRaw(text).files));
});

test('粘贴文本导入：与本地文件同一套核验与落盘', async (t) => {
  const h = await harness(t);
  const text = validBundleText();

  const outcome = await call(h.world, TOOL_IMPORT, { text, name: 'pasted' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /来源：粘贴文本/);
  assert.match(textOf(outcome), /清单 sha256：[0-9a-f]{64}/);

  const draft = readDraft(h.draftsRoot, 'pasted');
  assert.equal(draft.ok, true);
  if (draft.ok) assert.deepEqual(sortFiles(draft.files), sortFiles(parseRaw(text).files));
});

test('FFA 信封导入：取文本、核 sha256、保留信封来源；对象形式也接受', async (t) => {
  const h = await harness(t);
  const content = validBundleText();
  // 壳的口径：多段文本连接后 trim。sha256 只声明内容本身，所以按 trim 后的文本算。
  const ffaText = content.trim();
  const sha256 = createHash('sha256').update(ffaText, 'utf8').digest('hex');
  const envelope = {
    item: 'demo-pack',
    version: '1.0.0',
    title: '演示包',
    sha256,
    files: [{ content: ffaText }],
  };

  const fromText = await call(h.world, TOOL_IMPORT, { ffa: JSON.stringify(envelope), name: 'ffa-text' });
  assert.equal(isFailed(fromText), false, textOf(fromText));
  assert.match(textOf(fromText), /来源：FFA 信封（FFA demo-pack@1\.0\.0）/);

  // 已解析的对象也接受；没有 sha256 时不额外编造校验。
  const fromObject = await call(h.world, TOOL_IMPORT, {
    ffa: { item: 'demo-pack', version: '1.0.0', text: content },
    name: 'ffa-object',
  });
  assert.equal(isFailed(fromObject), false, textOf(fromObject));

  for (const name of ['ffa-text', 'ffa-object']) {
    const draft = readDraft(h.draftsRoot, name);
    assert.equal(draft.ok, true);
    if (draft.ok) assert.deepEqual(sortFiles(draft.files), sortFiles(parseRaw(content).files));
  }
});

/* ── 网址：明确尚未支持 ────────────────────────────────────────── */

test('网址导入：明确「尚未支持」，不发请求也不写任何文件', async (t) => {
  const h = await harness(t);
  const outcome = await call(h.world, TOOL_IMPORT, {
    url: 'https://example.com/pack.bundle.json',
    name: 'from-url',
  });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_UNSUPPORTED\]/);
  assert.match(textOf(outcome), /尚未支持：等共享守卫落地/);
  assert.equal(existsSync(h.draftsRoot), false, '网址导入不该碰草稿目录');
});

/* ── 坏来源：拒绝且不落盘 ──────────────────────────────────────── */

test('坏来源一律拒绝，拒绝路径不写任何文件', async (t) => {
  const h = await harness(t);
  const good = validBundleText();

  const tampered = parseRaw(good);
  tampered.files[0]!.text += '\n偷偷改一行\n';
  const badHash = await call(h.world, TOOL_IMPORT, {
    text: JSON.stringify(tampered),
    name: 'bad-hash',
  });
  assert.ok(isFailed(badHash));
  assert.match(textOf(badHash), /\[E_BUNDLE_HASH\]/);

  const newer = parseRaw(good);
  newer.formatVersion += 1;
  const badVersion = await call(h.world, TOOL_IMPORT, {
    text: JSON.stringify(newer),
    name: 'bad-version',
  });
  assert.ok(isFailed(badVersion));
  assert.match(textOf(badVersion), /\[E_BUNDLE_VERSION\]/);

  const badYamlText = bundleText(
    buildBundle([{ path: 'playbook.yaml', text: 'id: [unclosed\n' }], PACK),
  );
  const badYaml = await call(h.world, TOOL_IMPORT, { text: badYamlText, name: 'bad-yaml' });
  assert.ok(isFailed(badYaml));
  assert.match(textOf(badYaml), /\[E_BUNDLE_PACK\]/);
  assert.match(textOf(badYaml), /E_YAML_PARSE/);

  const badSha = await call(h.world, TOOL_IMPORT, {
    ffa: { text: good, sha256: '0'.repeat(64) },
    name: 'bad-sha',
  });
  assert.ok(isFailed(badSha));
  assert.match(textOf(badSha), /\[E_BUNDLE_HASH\]/);
  assert.match(textOf(badSha), /FFA 校验失败/);

  const notJson = await call(h.world, TOOL_IMPORT, { ffa: 'not json', name: 'not-json' });
  assert.ok(isFailed(notJson));
  assert.match(textOf(notJson), /\[E_BUNDLE_JSON\]/);

  const noText = await call(h.world, TOOL_IMPORT, {
    ffa: JSON.stringify({ item: 'empty' }),
    name: 'no-text',
  });
  assert.ok(isFailed(noText));
  assert.match(textOf(noText), /\[E_BUNDLE_SHAPE\]/);
  assert.match(textOf(noText), /没有文本/);

  // 一次都没写进草稿根：不留草稿，也不留 staging。
  const entries = existsSync(h.draftsRoot) ? readdirSync(h.draftsRoot) : [];
  assert.deepEqual(entries, []);
});

/* ── 参数形状 ──────────────────────────────────────────────────── */

test('导入闸：第 1 版包被拒，报版本错误而不是形状错', async (t) => {
  const h = await harness(t);
  const files = templateFiles('minimal').map((file) =>
    file.path === 'playbook.yaml'
      ? {
          ...file,
          text: file.text
            .replace('schemaVersion: 2', 'schemaVersion: 1')
            .replace('modules: [modules/lookup/module.yaml]\n', ''),
        }
      : file,
  );
  const bundle = bundleText(buildBundle(files, { ...PACK, schemaVersion: 1 }));
  const outcome = await call(h.world, TOOL_IMPORT, { text: bundle, name: 'legacy-v1' });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /\[E_BUNDLE_PACK\]/);
  assert.match(text, /包校验失败（1 处）/);
  assert.match(text, /E_VERSION_SCHEMA/);
  assert.match(text, /已退役/);
  assert.match(text, /第 2 版/);
  assert.doesNotMatch(text, /E_ROOT_FIELD|E_VERSION_HOST|E_REF_MISSING/);
  assert.equal(existsSync(join(h.draftsRoot, 'legacy-v1')), false);
});

test('来源四选一：不给或给两个都拒绝', async (t) => {
  const h = await harness(t);
  const none = await call(h.world, TOOL_IMPORT, {});
  assert.ok(isFailed(none));
  assert.match(textOf(none), /必须给且只给一个/);

  const two = await call(h.world, TOOL_IMPORT, { text: '{}', bundle: 'x.json' });
  assert.ok(isFailed(two));
  assert.match(textOf(two), /必须给且只给一个/);
});

test('未知参数与错误类型显式拒绝', async (t) => {
  const h = await harness(t);
  const extra = await call(h.world, TOOL_IMPORT, { text: '{}', extra: 1 });
  assert.ok(isFailed(extra));
  assert.match(textOf(extra), /未知参数：extra/);

  const badFfa = await call(h.world, TOOL_IMPORT, { ffa: 42 });
  assert.ok(isFailed(badFfa));
  assert.match(textOf(badFfa), /ffa 必须是 FFA 信封 JSON 字符串或对象/);

  const badName = await call(h.world, TOOL_IMPORT, { text: '{}', name: '  ' });
  assert.ok(isFailed(badName));
  assert.match(textOf(badName), /name 必须是非空字符串/);
});

test('粘贴来源不是包文本：明确报 JSON 解析失败，不落盘', async (t) => {
  const h = await harness(t);
  const outcome = await call(h.world, TOOL_IMPORT, { text: 'x'.repeat(1024), name: 'not-a-bundle' });
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /\[E_BUNDLE_JSON\]/);
  assert.equal(existsSync(join(h.draftsRoot, 'not-a-bundle')), false);
});
