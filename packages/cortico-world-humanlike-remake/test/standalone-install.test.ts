/**
 * 独立安装与版本拒绝（#40）：
 * - 版本登记在模块加载时写入 globalThis；同一 worldId 覆盖旧记录；
 * - preflight 对版本不一致的另一个 World 给出可读拒绝（两个包版本、schema 与下一步）；
 * - 单包、同版本、不同版本、两种启用顺序、登记缺失与陈旧记录都覆盖。
 * 全部用宿主的 fakeWorldContext，不启动宿主。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { SCHEMA_VERSION } from 'humanlike-playbook-schema';
import { HUMANLIKE_REMAKE } from '../src/index.ts';
import {
  packageVersionOf,
  registerWorldVersion,
  versionConflict,
  worldVersionRegistry,
  type WorldVersionRecord,
} from '../src/version-registry.ts';

const SELF: WorldVersionRecord = {
  worldId: HUMANLIKE_REMAKE.id,
  packageVersion: packageVersionOf(),
  schemaVersion: SCHEMA_VERSION,
};

const OTHER_ID = 'humanlike-workshop';

const other = (packageVersion: string, schemaVersion: number = SELF.schemaVersion): WorldVersionRecord => ({
  worldId: OTHER_ID,
  packageVersion,
  schemaVersion,
});

function seed(...records: WorldVersionRecord[]): void {
  worldVersionRegistry().clear();
  for (const record of records) registerWorldVersion(record);
}

function scratchDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-standalone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('模块加载即登记：worldId、包版本与 schema 版本都在', () => {
  assert.deepEqual(worldVersionRegistry().get(SELF.worldId), SELF);
  assert.match(SELF.packageVersion, /^\d+\.\d+\.\d+/);
});

test('单包安装：只有自己的登记时 preflight 通过', () => {
  seed(SELF);
  assert.equal(versionConflict(SELF), undefined);
});

test('同版本：另一个 World 同版本时不拒绝', () => {
  seed(SELF, other(SELF.packageVersion));
  assert.equal(versionConflict(SELF), undefined);
});

test('不同版本：拒绝，并写清两个包版本、schema 与下一步', () => {
  seed(SELF, other('9.9.9', SELF.schemaVersion + 1));
  const conflict = versionConflict(SELF);
  assert.ok(conflict);
  assert.equal(conflict.others.length, 1);
  for (const text of [
    SELF.packageVersion,
    '9.9.9',
    `schema ${SELF.schemaVersion}`,
    `schema ${SELF.schemaVersion + 1}`,
    '升级',
    '同一版本',
  ]) {
    assert.ok(conflict.message.includes(text), `文案缺少 ${text}：${conflict.message}`);
  }
});

test('两种启用顺序：先登记谁都拒绝，两边都看到对方', () => {
  const older = other('9.9.9');
  for (const records of [
    [SELF, older],
    [older, SELF],
  ] as const) {
    seed(...records);
    const mine = versionConflict(SELF);
    const theirs = versionConflict(older);
    assert.ok(mine, '本包应拒绝');
    assert.ok(theirs, '对方也应拒绝');
    assert.ok(mine.message.includes(older.packageVersion));
    assert.ok(theirs.message.includes(SELF.packageVersion));
  }
});

test('登记缺失：空表时不拒绝（没有证据就不拦）', () => {
  seed();
  assert.equal(versionConflict(SELF), undefined);
});

test('陈旧登记：同一 worldId 的旧记录被新登记覆盖，不再误判', () => {
  seed({ ...SELF, packageVersion: '0.0.1', schemaVersion: 0 });
  registerWorldVersion(SELF);
  assert.equal(worldVersionRegistry().size, 1);
  assert.deepEqual(worldVersionRegistry().get(SELF.worldId), SELF);
  assert.equal(versionConflict(SELF), undefined);
});

test('陈旧的他包登记：仍按版本不一致拒绝（fail-closed）', () => {
  seed(SELF, other('0.0.1'));
  assert.ok(versionConflict(SELF));
});

test('同包版本但 schema 不同：同样拒绝（共享 schema 不是同一份）', () => {
  seed(SELF, other(SELF.packageVersion, SELF.schemaVersion + 1));
  const conflict = versionConflict(SELF);
  assert.ok(conflict);
  assert.ok(conflict.message.includes(`schema ${SELF.schemaVersion + 1}`));
});

test('WorldDefinition.preflight：单包通过，版本冲突时抛出完整文案', (t) => {
  const dir = scratchDir(t);
  const ctx = fakeWorldContext(HUMANLIKE_REMAKE, { scratchDir: dir });
  // 旧世界启用位要读得到：段缺失按未配置，文件缺失按未知拒绝写。
  writeFileSync(join(ctx.botDir, 'config.json'), JSON.stringify({ worlds: {} }), 'utf8');

  seed(SELF);
  assert.doesNotThrow(() => HUMANLIKE_REMAKE.preflight?.(ctx));

  seed(SELF, other('9.9.9'));
  assert.throws(
    () => HUMANLIKE_REMAKE.preflight?.(ctx),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('9.9.9') &&
      error.message.includes(SELF.packageVersion) &&
      error.message.includes('schema'),
  );
});
