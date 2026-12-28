import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isInsideRoot, loadPack } from '../src/index.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';

test('合法包加载成功：清单、模块与文件原文都在', (t) => {
  const dataDir = tempDir('humanlike-load-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writePack(join(dataDir, 'humanlike-remake', 'packs'));

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'test-pack' });
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  if (!result.ok) return;
  assert.equal(result.pack.playbook.id, 'test-pack');
  assert.equal(result.pack.playbook.version, '0.1.0');
  assert.deepEqual(result.pack.modules.map((module) => module.id), ['lookup']);
  assert.ok(result.pack.files.has('playbook.yaml'));
  assert.ok(result.pack.files.has('modules/lookup/prompt.md'));
});

test('自定义包根：相对路径按数据目录解析', (t) => {
  const dataDir = tempDir('humanlike-root-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writePack(join(dataDir, 'custom', 'packs'));

  const result = loadPack({ dataDir, packsRoot: 'custom/packs', activePack: 'test-pack' });
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
});

test('未启用包、包不存在、包 id 不合法都不挂载', (t) => {
  const dataDir = tempDir('humanlike-miss-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writePack(join(dataDir, 'humanlike-remake', 'packs'));

  const empty = loadPack({ dataDir, packsRoot: '', activePack: '' });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.reason, /没有启用任何包/);

  const missing = loadPack({ dataDir, packsRoot: '', activePack: 'no-such-pack' });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /包不存在/);

  const illegal = loadPack({ dataDir, packsRoot: '', activePack: '../escape' });
  assert.equal(illegal.ok, false);
  if (!illegal.ok) assert.match(illegal.reason, /包 id 不合法/);
});

test('校验失败不挂载，并带回具体 issue', (t) => {
  const dataDir = tempDir('humanlike-bad-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  const packDir = join(packsRoot, 'bad-pack');
  mkdirSync(join(packDir, 'modules', 'm'), { recursive: true });
  writeFileSync(
    join(packDir, 'playbook.yaml'),
    ['id: bad-pack', "version: '0.1.0'", 'schemaVersion: 2', 'hostApi: 6', 'modules: [modules/m/module.yaml]', ''].join('\n'),
  );
  writeFileSync(
    join(packDir, 'modules', 'm', 'module.yaml'),
    ['id: m', 'when: [always]', 'inject: [turn_event]', 'prompt: modules/m/missing.md', 'tools: []', ''].join('\n'),
  );

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'bad-pack' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /校验失败/);
  assert.ok(result.issues.some((issue) => issue.code === 'E_REF_MISSING'), JSON.stringify(result.issues));
});

test('启用闸：第 1 版包被拒，只报版本错误（版本先于形状）', (t) => {
  const dataDir = tempDir('humanlike-legacy-v1-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  const packDir = writePack(packsRoot);
  // 故意不带 modules：若按第 2 版形状校验会再报形状错误；版本判定必须先于形状。
  writeFileSync(
    join(packDir, 'playbook.yaml'),
    ['id: test-pack', "version: '0.1.0'", 'schemaVersion: 1', 'hostApi: 6', ''].join('\n'),
  );

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'test-pack' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.issues.map((issue) => issue.code), ['E_VERSION_SCHEMA']);
  assert.equal(result.issues[0]?.field, 'schemaVersion');
  assert.match(result.reason, /已退役/);
  assert.match(result.reason, /第 2 版/);
});

test('路径守卫：../ 引用被共享校验器拒绝', (t) => {
  const dataDir = tempDir('humanlike-escape-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  writeFileSync(join(dataDir, 'outside.md'), '包外内容\n');
  writePack(packsRoot, {
    modules: [defaultModule({ prompt: undefined })],
  });
  // 把模块声明改成指向包外的 prompt 引用。
  const modulePath = join(packsRoot, 'test-pack', 'modules', 'lookup', 'module.yaml');
  writeFileSync(
    modulePath,
    [
      'id: lookup',
      'when: [always]',
      'inject: [static_prefix]',
      'prompt: ../../../../outside.md',
      'tools: []',
      '',
    ].join('\n'),
  );

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'test-pack' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some((issue) => issue.code === 'E_PATH_ESCAPE'), JSON.stringify(result.issues));
});

test('路径守卫：真实路径指向包外时 loadPack 拒绝（realpath 前缀守卫）', (t) => {
  const dataDir = tempDir('humanlike-realpath-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  const packDir = writePack(packsRoot);
  const outsideDir = join(dataDir, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.md'), '包外内容\n');

  const link = join(packDir, 'linked');
  try {
    symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('本机没有创建符号链接的权限');
    return;
  }

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'test-pack' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /包外/);
});

test('路径守卫：内置包目录越出包根时拒绝', (t) => {
  const dataDir = tempDir('humanlike-builtinguard-');
  const packageDir = tempDir('humanlike-builtinpkg-');
  const outside = tempDir('humanlike-builtinoutside-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(packageDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  mkdirSync(join(packageDir, 'packs'), { recursive: true });
  writePack(outside, { id: 'escaped' });
  try {
    symlinkSync(
      join(outside, 'escaped'),
      join(packageDir, 'packs', 'escaped'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch {
    t.skip('本机没有创建符号链接/junction 的权限');
    return;
  }

  const result = loadPack({
    dataDir,
    packsRoot: '',
    activePack: 'escaped',
    builtinPacksRoot: join(packageDir, 'packs'),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /内置包目录越出包根/);
});

test('路径守卫：包根不在数据目录内时拒绝', (t) => {
  const dataDir = tempDir('humanlike-rootguard-');
  const outside = tempDir('humanlike-rootoutside-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  writePack(join(outside, 'packs'));

  const result = loadPack({ dataDir, packsRoot: join(outside, 'packs'), activePack: 'test-pack' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /不在数据目录内/);
});

test('isInsideRoot 不把同前缀目录当成子目录', () => {
  const base = process.platform === 'win32' ? 'C:\\a\\b' : '/a/b';
  const child = process.platform === 'win32' ? 'C:\\a\\b\\c' : '/a/b/c';
  const sibling = process.platform === 'win32' ? 'C:\\a\\bc' : '/a/bc';
  assert.equal(isInsideRoot(base, child), true);
  assert.equal(isInsideRoot(base, base), true);
  assert.equal(isInsideRoot(base, sibling), false);
});

test('包目录名与清单 id 不一致时拒绝挂载', (t) => {
  const dataDir = tempDir('humanlike-mismatch-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  const packDir = writePack(packsRoot, { id: 'real-id' });
  renameSync(packDir, join(packsRoot, 'alias'));

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'alias' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /不一致/);
});

test('路径守卫：pack-a 内的 junction 指向 pack-b 时拒绝', (t) => {
  const dataDir = tempDir('humanlike-packjunction-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  const packA = writePack(packsRoot, { id: 'pack-a' });
  const packB = writePack(packsRoot, { id: 'pack-b' });

  try {
    symlinkSync(packB, join(packA, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('本机没有创建符号链接/junction 的权限');
    return;
  }

  const result = loadPack({ dataDir, packsRoot: '', activePack: 'pack-a' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /包外/);
});


test('包根压到壳家目录上时拒绝：数据目录本身、命名空间、命名空间里的别名都不放行', (t) => {
  const dataDir = tempDir('humanlike-rootoverlap-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  // 三个危险根都摆成一个「看起来像包」的目录，确认闸在读目录之前就拦住。
  writePack(dataDir);
  writePack(join(dataDir, 'humanlike-remake'));
  for (const packsRoot of ['.', 'humanlike-remake']) {
    const result = loadPack({ dataDir, packsRoot, activePack: 'test-pack' });
    assert.equal(result.ok, false, `包根 ${packsRoot} 必须被拒`);
    if (!result.ok) assert.match(result.reason, /压到了壳自己的数据目录上/);
  }
  // 默认根与数据目录内的其它子目录仍然可用。
  writePack(join(dataDir, 'humanlike-remake', 'packs'));
  assert.equal(loadPack({ dataDir, packsRoot: '', activePack: 'test-pack' }).ok, true);
  writePack(join(dataDir, 'custom', 'packs'));
  assert.equal(loadPack({ dataDir, packsRoot: 'custom/packs', activePack: 'test-pack' }).ok, true);
});
