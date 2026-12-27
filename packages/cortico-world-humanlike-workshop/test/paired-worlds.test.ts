/**
 * 发布配对检查（#83）。在干净的测试进程加载两个真实入口，不手填另一端的版本，
 * 也不依赖本地是否已构建 dist。单独安装与模拟冲突仍由 standalone-install 覆盖。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { HUMANLIKE_REMAKE } from 'cortico-world-humanlike-remake/src/index.ts';
import { SCHEMA_VERSION } from 'humanlike-playbook-schema';
import { HUMANLIKE_WORKSHOP } from '../src/index.ts';
import { packageVersionOf, worldVersionRegistry } from '../src/version-registry.ts';

test('发布配对：壳与工坊都登记实际包版本与共享 schema，且能一起启用', async (t) => {
  const versions = worldVersionRegistry();
  const shell = versions.get(HUMANLIKE_REMAKE.id);
  const workshop = versions.get(HUMANLIKE_WORKSHOP.id);
  assert.ok(shell, '同一份版本登记表里没有壳');
  assert.ok(workshop, '同一份版本登记表里没有工坊');
  assert.notEqual(shell.worldId, workshop.worldId);
  const entry = import.meta.resolve('cortico-world-humanlike-remake/src/index.ts');
  assert.equal(shell.packageVersion, packageVersionOf(entry));
  assert.equal(workshop.packageVersion, packageVersionOf());

  const scratchDir = mkdtempSync(join(tmpdir(), 'humanlike-pair-'));
  t.after(() => rmSync(scratchDir, { recursive: true, force: true }));
  assert.ok(HUMANLIKE_REMAKE.preflight);
  assert.ok(HUMANLIKE_WORKSHOP.preflight);
  const ctx = fakeWorldContext(HUMANLIKE_REMAKE, { scratchDir });
  // 壳须先确认旧世界未启用，才能检查另一端的版本。
  writeFileSync(join(ctx.botDir, 'config.json'), JSON.stringify({ worlds: {} }));
  await HUMANLIKE_REMAKE.preflight(ctx);
  await HUMANLIKE_WORKSHOP.preflight(fakeWorldContext(HUMANLIKE_WORKSHOP, { scratchDir }));

  assert.equal(shell.packageVersion, workshop.packageVersion, '两个 World 的包版本必须一致');
  assert.equal(shell.schemaVersion, SCHEMA_VERSION);
  assert.equal(workshop.schemaVersion, SCHEMA_VERSION);
});
