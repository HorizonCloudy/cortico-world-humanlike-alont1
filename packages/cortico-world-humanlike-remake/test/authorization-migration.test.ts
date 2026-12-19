/**
 * 包升级的授权迁移（#32）：判定计划与台账原子迁移。
 *
 * 计划是纯函数：用合成的包摘要（模块清单 + 实现权限的汇总）逐条核对判据；
 * 台账用真实文件，验证一次落盘、原样保留到期时间/级别/范围/单调锚点、写权拒绝与时钟拨回。
 */
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AuthorizationLedger, authorizationKey, sessionScope } from '../src/index.ts';
import type {
  AuthLevel,
  AuthorizationGrant,
  PackSummary,
  PackToolSummary,
} from '../src/index.ts';
import {
  GrantMigrationTracker,
  grantMigrationLines,
  planGrantMigration,
} from '../src/authorization/migration.ts';
import type { GrantMigrationInput } from '../src/authorization/migration.ts';
import { enablementScope } from '../src/authorization/scope.ts';
import type { GrantMigrationRequest } from '../src/ledger.ts';
import { ManualClock } from './helpers/clock.ts';
import { seedGrant, writeSettings } from './helpers/grants.ts';
import { tempDir } from './helpers/pack.ts';

/* ── 合成包摘要 ─────────────────────────────────────────────────── */

const NOW = new Date('2026-12-18T00:00:00Z');

/** 夹具直接用具名类型：字段改名时编译器抓得到，不手抄一份形状。 */
const tool = (
  toolId: string,
  permissions: readonly string[],
  level: AuthLevel = 'A',
  moduleId = 'lookup',
): [string, PackToolSummary] => [
  toolId,
  { toolId, moduleId, implementation: 'test.impl', permissions, level },
];

const summaryOf = (...tools: Array<[string, PackToolSummary]>): PackSummary => ({
  tools: new Map(tools),
});

const CURRENT = { id: 'test-pack', version: '0.1.0' };
const INCOMING = { id: 'test-pack', version: '0.2.0' };

function planOf(
  grants: readonly AuthorizationGrant[],
  before: PackSummary,
  after: PackSummary,
  overrides: Partial<GrantMigrationInput> = {},
) {
  return planGrantMigration({
    grants,
    current: CURRENT,
    incoming: INCOMING,
    before,
    after,
    migrate: true,
    now: NOW,
    ...overrides,
  });
}

const activeGrant = (
  toolId: string,
  overrides: Parameters<typeof seedGrant>[0] = {},
): AuthorizationGrant =>
  seedGrant({ packId: 'test-pack', packVersion: '0.1.0', toolId, ...overrides }, NOW);

/* ── 计划：逐条判据 ─────────────────────────────────────────────── */

test('迁移计划：权限与范围不变 → keep，模块身份取新包声明', () => {
  const before = summaryOf(tool('lookup_local', ['dictionary.read']));
  const after = summaryOf(tool('lookup_local', ['dictionary.read'], 'A', 'renamed-module'));
  const grant = activeGrant('lookup_local');
  const preview = planOf([grant], before, after);
  assert.equal(preview.mode, 'migrate');
  assert.equal(preview.kept.length, 1);
  assert.equal(preview.reask.length, 0);
  const [kept] = preview.kept;
  assert.equal(kept?.reason, 'unchanged');
  assert.equal(kept?.moduleId, 'renamed-module', '旧模块身份不带过去');
  assert.equal(kept?.expiresAt, grant.expiresAt);
});

test('迁移计划：同一工具新增一项权限 → 只有它重问，其它 A 级保留', () => {
  const before = summaryOf(tool('lookup_local', ['dictionary.read']), tool('net_query', ['dictionary.read']));
  const after = summaryOf(
    tool('lookup_local', ['dictionary.read', 'dictionary.extra']),
    tool('net_query', ['dictionary.read']),
  );
  const preview = planOf([activeGrant('lookup_local'), activeGrant('net_query')], before, after);
  assert.deepEqual(preview.kept.map((item) => item.toolId), ['net_query']);
  assert.deepEqual(
    preview.reask.map((item) => [item.toolId, item.reason]),
    [['lookup_local', 'permissions-added']],
  );
  assert.match(preview.reask[0]?.detail ?? '', /dictionary\.extra/);
});

test('迁移计划：所需级别扩大 → 重问；权限缩小 → 保留', () => {
  const before = summaryOf(tool('net_query', ['network.fetch'], 'A'), tool('lookup_local', ['dictionary.a', 'dictionary.b']));
  const after = summaryOf(tool('net_query', ['network.fetch'], 'B'), tool('lookup_local', ['dictionary.a']));
  const preview = planOf([activeGrant('net_query'), activeGrant('lookup_local')], before, after);
  assert.deepEqual(preview.kept.map((item) => item.toolId), ['lookup_local']);
  assert.deepEqual(
    preview.reask.map((item) => [item.toolId, item.reason]),
    [['net_query', 'permissions-broadened']],
  );
});

test('迁移计划：工具消失 → 重问；B/C → 不继承；更旧版本 → 作废', () => {
  const before = summaryOf(tool('lookup_local', ['dictionary.read']));
  const after = summaryOf(tool('lookup_local', ['dictionary.read']));
  const preview = planOf(
    [
      activeGrant('gone_tool'),
      activeGrant('lookup_local', { level: 'B', scope: enablementScope('en-1') }),
      activeGrant('lookup_local', { level: 'C' }),
      activeGrant('lookup_local', { packVersion: '0.0.9' }),
    ],
    before,
    after,
  );
  assert.equal(preview.kept.length, 0);
  assert.deepEqual(
    preview.reask.map((item) => item.reason).sort(),
    ['level-not-inherited', 'level-not-inherited', 'old-version', 'tool-missing'],
  );
});

test('迁移计划：A 级记录的 scope 不是会话范围 → 范围不符', () => {
  const summary = summaryOf(tool('lookup_local', ['dictionary.read']));
  const preview = planOf(
    [activeGrant('lookup_local', { scope: enablementScope('en-1') })],
    summary,
    summary,
  );
  assert.deepEqual(preview.reask.map((item) => item.reason), ['scope-mismatch']);
});

test('迁移计划：目标版本上已有的记录不参与这次判定；安装/降级不迁移', () => {
  const summary = summaryOf(tool('lookup_local', ['dictionary.read']));
  const atTarget = activeGrant('lookup_local', { packVersion: '0.2.0' });
  const preview = planOf([atTarget], summary, summary);
  assert.equal(preview.kept.length, 0);
  assert.equal(preview.reask.length, 0);

  const voided = planOf([activeGrant('lookup_local')], summary, summary, { migrate: false });
  assert.equal(voided.mode, 'void');
  assert.equal(voided.kept.length, 0);
  assert.match(grantMigrationLines(voided)[0] ?? '', /不迁移/);
});

/* ── P0：同版本替换内置包要重新判定，不能整体绕过 ───────────────── */

test('迁移计划：同版本替换内置包也逐条判定（B/C 与扩权的 A 重问，未变的 A 保留）', () => {
  const same = { id: 'test-pack', version: '0.2.0' };
  const before = summaryOf(
    tool('same_tool', ['dictionary.read']),
    tool('wider_tool', ['dictionary.read']),
    tool('b_level', ['network.fetch'], 'B'),
  );
  const after = summaryOf(
    tool('same_tool', ['dictionary.read'], 'A', 'new-module'),
    tool('wider_tool', ['dictionary.read', 'network.fetch']),
    tool('b_level', ['network.fetch'], 'B'),
  );
  const preview = planGrantMigration({
    grants: [
      activeGrant('same_tool', { packVersion: '0.2.0' }),
      activeGrant('wider_tool', { packVersion: '0.2.0' }),
      activeGrant('b_level', { packVersion: '0.2.0', level: 'B', scope: enablementScope('en-1') }),
      activeGrant('c_level', { packVersion: '0.2.0', level: 'C' }),
    ],
    current: same,
    incoming: same,
    before,
    after,
    migrate: true,
    now: NOW,
  });
  assert.equal(preview.mode, 'migrate');
  assert.deepEqual(preview.kept.map((item) => item.toolId), ['same_tool']);
  assert.deepEqual(
    preview.reask.map((item) => [item.toolId, item.reason]).sort(),
    [
      ['b_level', 'level-not-inherited'],
      ['c_level', 'level-not-inherited'],
      ['wider_tool', 'permissions-added'],
    ],
  );
});

/* ── P0：已过期的 A 授权不当 kept ──────────────────────────────── */

test('迁移计划：已过期的 A 级记录重问（边界等于判定时刻也算过期），不迁也不续命', () => {
  const summary = summaryOf(tool('lookup_local', ['dictionary.read']), tool('fresh_tool', ['dictionary.read']));
  const expired = activeGrant('lookup_local', { grantedAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000) });
  const boundary = activeGrant('lookup_local', { expiresAt: NOW });
  const fresh = activeGrant('fresh_tool');
  assert.ok(Date.parse(expired.expiresAt) < NOW.getTime());
  const preview = planOf([expired, boundary, fresh], summary, summary);
  assert.deepEqual(preview.kept.map((item) => item.toolId), ['fresh_tool']);
  assert.deepEqual(
    preview.reask.map((item) => item.reason),
    ['expired', 'expired'],
  );
  assert.match(preview.reask[0]?.detail ?? '', /到期/);
});

/* ── 台账：原子迁移 ─────────────────────────────────────────────── */

const target = { id: 'test-pack', version: '0.2.0' } as const;
const source = { id: 'test-pack', version: '0.1.0' } as const;

const requestOf = (
  moves: GrantMigrationRequest['moves'] = [],
  overrides: Partial<GrantMigrationRequest> = {},
): GrantMigrationRequest => ({ from: source, to: target, moves, ...overrides });

test('台账迁移：保留 expiresAt/级别/范围，换模块身份，别的包原样不动，只写一次', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const clock = new ManualClock();
  let writes = 0;
  writeSettings(path, {
    grants: [
      { packId: 'test-pack', packVersion: '0.1.0', toolId: 'lookup_local', moduleId: 'old-module', ttlMs: 60 * 60 * 1000 },
      { packId: 'other-pack', packVersion: '9.9.9', toolId: 'other_tool' },
    ],
  }, clock.wallNow());
  const ledger = new AuthorizationLedger(path, () => undefined, { clock, onWrite: () => (writes += 1) });
  const [old] = ledger.list();
  assert.ok(old);
  const beforeText = readFileSync(path, 'utf8');

  const result = ledger.migratePackGrants(requestOf([{ oldKey: old.key, newModuleId: 'new-module' }]));

  assert.deepEqual(result, { migrated: 1, revoked: 0, skipped: 0 });
  assert.equal(writes, 1, '整次迁移只有一次原子落盘');
  assert.equal(ledger.list().length, 2);
  const migrated = ledger
    .list()
    .find((grant) => grant.tool.pack.id === 'test-pack' && grant.tool.pack.version === '0.2.0');
  assert.ok(migrated);
  assert.equal(migrated.expiresAt, old.expiresAt);
  assert.equal(migrated.ttlMs, old.ttlMs);
  assert.equal(migrated.level, old.level);
  assert.deepEqual(migrated.scope, old.scope);
  assert.equal(migrated.tool.moduleId, 'new-module');
  assert.ok(ledger.list().some((grant) => grant.tool.pack.id === 'other-pack'), '别的包不动');

  const body = JSON.parse(readFileSync(path, 'utf8')) as { authorizedTools: unknown[] };
  assert.equal(body.authorizedTools.length, 2, '一次提交后文件里正好两条');
  assert.notEqual(readFileSync(path, 'utf8'), beforeText);
});

test('台账迁移：写权被拒时不改文件、不改内存', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-guard-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  writeSettings(path, { grants: [{ packId: 'test-pack', packVersion: '0.1.0', toolId: 'lookup_local' }] });
  const beforeText = readFileSync(path, 'utf8');
  const ledger = new AuthorizationLedger(path, () => '写权不在本世界');
  const [old] = ledger.list();
  assert.ok(old);

  assert.throws(
    () => ledger.migratePackGrants(requestOf([{ oldKey: old.key }])),
    /写授权台账被拒/,
  );
  assert.equal(readFileSync(path, 'utf8'), beforeText, '文件逐字节不变');
  assert.ok(ledger.get(old.key), '内存也还是旧记录');
  assert.equal(ledger.list().filter((grant) => grant.tool.pack.version === '0.2.0').length, 0);
});

test('台账迁移：时钟被拨回时读入上限丢弃记录 → 不迁移（fail-closed，文件不变）', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-clock-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const clock = new ManualClock();
  writeSettings(path, {
    grants: [{ packId: 'test-pack', packVersion: '0.1.0', toolId: 'lookup_local', ttlMs: 60 * 60 * 1000 }],
  }, clock.wallNow());
  const ledger = new AuthorizationLedger(path, () => undefined, { clock });
  const [old] = ledger.list();
  assert.ok(old);
  const beforeText = readFileSync(path, 'utf8');

  // 拨回 25 小时：expiresAt 变成 now + 26h，超过 A 级 24h 的读入上限。
  clock.setWall(new Date(clock.wallNow().getTime() - 25 * 60 * 60 * 1000));
  const result = ledger.migratePackGrants(requestOf([{ oldKey: old.key }]));

  assert.deepEqual(result, { migrated: 0, revoked: 0, skipped: 0 });
  assert.equal(readFileSync(path, 'utf8'), beforeText, '丢弃的记录不会被迁成新键，也不改写文件');
});

test('台账迁移：时钟小幅回拨仍可读时，单调锚点与授予时间原样保留', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-clock-keep-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const clock = new ManualClock();
  writeSettings(path, {
    grants: [
      {
        packId: 'test-pack',
        packVersion: '0.1.0',
        toolId: 'lookup_local',
        ttlMs: 60 * 60 * 1000,
        grantedAtMonoMs: 1234,
      },
    ],
  }, clock.wallNow());
  const ledger = new AuthorizationLedger(path, () => undefined, { clock });
  const [old] = ledger.list();
  assert.ok(old);
  assert.equal(old.grantedAtMonoMs, 1234);

  // 拨回 1 小时：记录仍在读入上限内，迁移照做，但不重写锚点（不给它续期）。
  clock.setWall(new Date(clock.wallNow().getTime() - 60 * 60 * 1000));
  const result = ledger.migratePackGrants(requestOf([{ oldKey: old.key, newModuleId: 'm2' }]));
  assert.equal(result.migrated, 1);
  const migrated = ledger.list().find((grant) => grant.tool.pack.version === '0.2.0');
  assert.ok(migrated);
  assert.equal(migrated.grantedAtMonoMs, old.grantedAtMonoMs);
  assert.equal(migrated.grantedAt, old.grantedAt);
  assert.equal(migrated.expiresAt, old.expiresAt);
});

test('台账迁移：voidAll（安装/降级/来源回退）连目标版本上的记录也作废，同版本替换也清干净', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-void-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  writeSettings(path, {
    grants: [
      { packId: 'test-pack', packVersion: '0.1.0', toolId: 'lookup_local' },
      { packId: 'test-pack', packVersion: '0.2.0', toolId: 'lookup_local' },
      { packId: 'other-pack', packVersion: '9.9.9', toolId: 'other_tool' },
    ],
  });
  const ledger = new AuthorizationLedger(path, () => undefined);

  const result = ledger.migratePackGrants(requestOf([], { voidAll: true }));

  assert.deepEqual(result, { migrated: 0, revoked: 2, skipped: 0 });
  assert.deepEqual(
    ledger.list().map((grant) => grant.tool.pack.id),
    ['other-pack'],
  );
});

test('台账迁移：多版本遗留混合时只迁当前版本键，目标版本原样保留，其余作废', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-mixed-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  writeSettings(path, {
    grants: [
      { packId: 'test-pack', packVersion: '0.0.9', toolId: 'lookup_local' },
      { packId: 'test-pack', packVersion: '0.1.0', toolId: 'lookup_local' },
      { packId: 'test-pack', packVersion: '0.2.0', toolId: 'lookup_local' },
    ],
  });
  const ledger = new AuthorizationLedger(path, () => undefined);
  const current = ledger.list().find((grant) => grant.tool.pack.version === '0.1.0');
  assert.ok(current);
  const targetKey = authorizationKey({
    tool: { pack: target, toolId: 'lookup_local' },
    scope: current.scope,
    level: current.level,
  });
  const targetBefore = ledger.get(targetKey);
  assert.ok(targetBefore);

  const result = ledger.migratePackGrants(requestOf([{ oldKey: current.key }]));

  assert.deepEqual(result, { migrated: 0, revoked: 1, skipped: 1 });
  assert.equal(ledger.get(current.key), undefined, '当前版本旧键已删');
  assert.equal(ledger.list().find((grant) => grant.tool.pack.version === '0.0.9'), undefined, '更旧遗留作废');
  assert.deepEqual(ledger.get(targetKey), targetBefore, '目标版本上已有的记录不被覆盖');
});

test('台账迁移：moves 里的旧键必须是请求声明的当前身份，不能把更旧版本的授权复活', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-identity-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  writeSettings(path, {
    grants: [{ packId: 'test-pack', packVersion: '0.0.9', toolId: 'lookup_local' }],
  });
  const ledger = new AuthorizationLedger(path, () => undefined);
  const [old] = ledger.list();
  assert.ok(old);

  const result = ledger.migratePackGrants(requestOf([{ oldKey: old.key }]));

  assert.deepEqual(result, { migrated: 0, revoked: 1, skipped: 0 }, '旧版本记录被清掉，没有迁到 0.2.0');
  assert.equal(ledger.list().length, 0);
});

test('台账迁移：同版本替换时未被保留的记录（B/C、重问的 A）删除，保留项原地更新模块身份', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-same-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const clock = new ManualClock();
  writeSettings(path, {
    grants: [
      { packId: 'test-pack', packVersion: '0.2.0', toolId: 'kept_tool', moduleId: 'old' },
      { packId: 'test-pack', packVersion: '0.2.0', toolId: 'reask_tool' },
      { packId: 'test-pack', packVersion: '0.2.0', toolId: 'b_tool', level: 'B', scope: enablementScope('en-1'), enablementId: 'en-1' },
    ],
  }, clock.wallNow());
  const ledger = new AuthorizationLedger(path, () => undefined, {
    clock,
    enablementId: () => 'en-1',
  });
  const keptOld = ledger.list().find((grant) => grant.tool.toolId === 'kept_tool');
  assert.ok(keptOld);

  const same = { id: 'test-pack', version: '0.2.0' } as const;
  const result = ledger.migratePackGrants({
    from: same,
    to: same,
    moves: [{ oldKey: keptOld.key, newModuleId: 'new' }],
  });

  assert.deepEqual(result, { migrated: 1, revoked: 2, skipped: 0 });
  assert.deepEqual(
    ledger.list().map((grant) => [grant.tool.toolId, grant.tool.moduleId]),
    [['kept_tool', 'new']],
  );
  assert.equal(ledger.get(keptOld.key)?.expiresAt, keptOld.expiresAt, '同版本保留项不续期也不改键');
});

test('台账迁移：moves 里写了不继承的级别（B/C）也不迁，按作废处理', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-level-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const clock = new ManualClock();
  writeSettings(path, {
    grants: [
      {
        packId: 'test-pack',
        packVersion: '0.2.0',
        toolId: 'b_tool',
        level: 'B',
        scope: enablementScope('en-1'),
        enablementId: 'en-1',
      },
    ],
  }, clock.wallNow());
  const ledger = new AuthorizationLedger(path, () => undefined, {
    clock,
    enablementId: () => 'en-1',
  });
  const [b] = ledger.list();
  assert.ok(b);

  const same = { id: 'test-pack', version: '0.2.0' } as const;
  const result = ledger.migratePackGrants({
    from: same,
    to: same,
    moves: [{ oldKey: b.key, newModuleId: 'm' }],
  });

  assert.deepEqual(result, { migrated: 0, revoked: 1, skipped: 0 });
  assert.equal(ledger.list().length, 0, '调用方写错也不把 B 级留在台账里');
});

test('台账迁移：包 id 不一致的请求直接拒绝', (t: TestContext) => {
  const dir = tempDir('humanlike-migrate-id-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  writeSettings(path, {});
  const ledger = new AuthorizationLedger(path, () => undefined);
  assert.throws(
    () => ledger.migratePackGrants({ from: source, to: { id: 'other', version: '0.2.0' }, moves: [] }),
    /包 id 不一致/,
  );
});

/* ── 运行跟踪：切包清空、失败重试 ─────────────────────────────── */

function fakeLedger(grants: AuthorizationGrant[] = []) {
  const state = { writes: 0, fail: false };
  return {
    state,
    list: (): AuthorizationGrant[] => grants,
    migratePackGrants: (): { migrated: number; revoked: number; skipped: number } => {
      state.writes += 1;
      if (state.fail) throw new Error('写权不在本世界');
      return { migrated: 0, revoked: 0, skipped: 0 };
    },
  };
}

test('运行跟踪：切包清空上次报告；失败撤下报告并在下一次观察重试', () => {
  const ledger = fakeLedger();
  const tracker = new GrantMigrationTracker(ledger, () => NOW);
  const summary = summaryOf(tool('lookup_local', ['dictionary.read']));
  const pack = (id: string, version: string) => ({
    identity: { id, version },
    origin: 'user' as const,
    summary,
  });

  tracker.observe(pack('pack-a', '0.1.0')); // 只记基线
  assert.ok(tracker.observe(pack('pack-a', '0.2.0'))?.preview);
  assert.ok(tracker.report());

  // 切包：上一个包的报告不再显示。
  tracker.observe(pack('pack-b', '0.1.0'));
  assert.equal(tracker.report(), undefined);

  // 失败：不显示没兑现的报告，但保留重试；同一包状态下一次观察再试。
  ledger.state.fail = true;
  const failed = tracker.observe(pack('pack-b', '0.2.0'));
  assert.match(failed?.error ?? '', /写权不在本世界/);
  assert.equal(tracker.report(), undefined);
  ledger.state.fail = false;
  // 期间包又升了一版：重试仍以失败前记录的起点判定，不把更早的授权当遗留作废。
  const retried = tracker.observe(pack('pack-b', '0.3.0'));
  assert.equal(retried?.error, undefined);
  assert.equal(retried?.preview?.from?.version, '0.1.0');
  assert.equal(retried?.preview?.to.version, '0.3.0');
  assert.ok(tracker.report());
  assert.equal(ledger.state.writes, 3, '成功一次 + 失败一次 + 重试一次');
});

/* ── 共享口径 ──────────────────────────────────────────────────── */

test('迁移记录的键由新包身份、原级别与原范围组成，不沿用旧键', () => {
  const old = activeGrant('lookup_local');
  const fresh = authorizationKey({
    tool: { pack: target, toolId: old.tool.toolId, moduleId: 'new-module' },
    scope: old.scope,
    level: old.level,
  });
  assert.notEqual(fresh, old.key);
  assert.deepEqual(JSON.parse(fresh), [
    'test-pack',
    '0.2.0',
    'lookup_local',
    'session',
    'sess-1',
    'A',
  ]);
  assert.ok(sessionScope('sess-1'));
});
