/**
 * 包覆盖与升级策略（#9）：
 * 内置包与用户包分开、同 id 默认拒绝、显式替换/升级先预览权限差异、
 * 拒绝不改文件、成功后旧授权失效且旧待确认请求作废。
 * 全部用临时目录与合成包，不调模型、不出网、不执行包内代码。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { validatePack } from 'humanlike-playbook-schema';
import type { ImplementationInfo } from 'humanlike-playbook-schema';
import {
  AuthorizationLedger,
  PackManager,
  builtinPacksRoot,
  fingerprintFiles,
  loadPack,
  locatePack,
  overridesPath,
  readOverrides,
  readPackDirectory,
  sessionScope,
  writeOverrides,
} from '../src/index.ts';
import type { AuthorizationScope, PackOverrideRecord, PackStamp } from '../src/index.ts';
import { enablementScope } from '../src/authorization/scope.ts';
import { PendingStore } from '../src/pending.ts';
import { IMPLEMENTATION_INFOS } from '../src/registry.ts';
import { ManualClock } from './helpers/clock.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
import type { PackFixture } from './helpers/pack.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

const BUILTIN_ID = 'shared-pack';

interface Harness {
  readonly manager: PackManager;
  readonly dataDir: string;
  readonly packageDir: string;
  readonly userRoot: string;
  readonly sourceRoot: string;
  readonly settingsPath: string;
  readonly pendingPath: string;
  readonly ledger: AuthorizationLedger;
  readonly pending: PendingStore;
  readonly clock: ManualClock;
}

interface HarnessOptions {
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>;
  readonly assertWritable?: () => string | undefined;
  /** 当前启用期 id：B 级范围与 B/C 的单调锚点要靠它才算有效。 */
  readonly enablementId?: string;
}

function harness(t: TestContext, options: HarnessOptions = {}): Harness {
  const dataDir = tempDir('humanlike-packs-');
  const packageDir = tempDir('humanlike-packs-pkg-');
  const sourceRoot = tempDir('humanlike-packs-src-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(packageDir, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  });

  const clock = new ManualClock();
  const userRoot = join(dataDir, 'humanlike-remake', 'packs');
  const settingsPath = join(dataDir, 'humanlike-remake', 'settings.json');
  const pendingPath = join(dataDir, 'humanlike-remake', 'pending.json');
  const ledger = new AuthorizationLedger(settingsPath, () => undefined, {
    clock,
    enablementId: () => options.enablementId,
  });
  const pending = new PendingStore(pendingPath, () => undefined, {
    clock,
    enablementId: () => options.enablementId,
  });
  const manager = new PackManager({
    packageDir,
    dataDir,
    ledger,
    pending,
    clock,
    assertWritable: options.assertWritable ?? (() => undefined),
    ...(options.implementations === undefined ? {} : { implementations: options.implementations }),
  });
  return { manager, dataDir, packageDir, userRoot, sourceRoot, settingsPath, pendingPath, ledger, pending, clock };
}

const builtinRoot = (h: Harness): string => builtinPacksRoot(h.packageDir);

function writeBuiltin(h: Harness, fixture: PackFixture = {}): string {
  return writePack(builtinRoot(h), { id: BUILTIN_ID, ...fixture });
}

function writeUser(h: Harness, fixture: PackFixture): string {
  return writePack(h.userRoot, fixture);
}

/** 目录里真实包的内容戳（版本从清单读，不写死）。 */
function stampOf(dir: string, id: string): PackStamp {
  const files = readPackDirectory(dir);
  const validation = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(
    validation.ok,
    true,
    validation.ok ? '' : validation.issues.map((issue) => `${issue.code} ${issue.message}`).join('\n'),
  );
  if (!validation.ok) throw new Error('夹具包不合法');
  return { id, version: validation.playbook.version, fingerprint: fingerprintFiles(files) };
}

const builtinStamp = (h: Harness, id = BUILTIN_ID): PackStamp =>
  stampOf(join(builtinRoot(h), id), id);

/** 一条形状正确的替换批准：用户包戳 + 当时的内置包戳。 */
function approvedOverride(h: Harness, id: string, userDir: string): PackOverrideRecord {
  const user = stampOf(userDir, id);
  return {
    id,
    packVersion: user.version,
    fingerprint: user.fingerprint,
    approvedAt: '2026-12-18T00:00:00.000Z',
    builtin: builtinStamp(h, id),
  };
}

/** 与任何真实包无关的合法记录（测试「无关台账变化也让提案失效」）。 */
function unrelatedOverride(id = 'other'): PackOverrideRecord {
  return {
    id,
    packVersion: '0.0.1',
    fingerprint: 'a'.repeat(64),
    approvedAt: '2026-12-18T00:00:00.000Z',
    builtin: { id, version: '0.0.1', fingerprint: 'b'.repeat(64) },
  };
}

/** 全目录逐字节快照：相对路径 → 十六进制内容。 */
function snapshotTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!existsSync(root)) return files;
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const full = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (entry.isFile()) files.set(rel, readFileSync(full).toString('hex'));
    }
  };
  walk(root, '');
  return files;
}

interface AskSeed {
  readonly level?: 'A' | 'B' | 'C';
  readonly scope?: AuthorizationScope;
  readonly enablementId?: string;
}

function grantAndAsk(
  h: Harness,
  packId: string,
  version: string,
  seed: AskSeed = {},
): { grantKey: string; pendingId: string } {
  const now = h.clock.wallNow();
  const level = seed.level ?? 'A';
  const scope =
    seed.scope ?? (level === 'B' ? enablementScope(seed.enablementId ?? 'en-1') : sessionScope('sess-1'));
  const tool = { pack: { id: packId, version }, toolId: 'lookup_local' };
  const grant = h.ledger.grant({ tool, scope, level }, now, 60 * 60 * 1000);
  const request = h.pending.create({ tool, scope, level, reason: '测试请求' }, now);
  return { grantKey: grant.key, pendingId: request.id };
}

/* ── 同 id 默认拒绝 ─────────────────────────────────────────────── */

test('同 id 导入内置包：默认拒绝，说明是哪个内置包以及如何显式替换', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0' });
  const source = writePack(h.sourceRoot, { id: BUILTIN_ID, version: '0.2.0' });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.equal(plan.code, 'same-id-builtin');
  assert.match(plan.reason, new RegExp(BUILTIN_ID));
  assert.match(plan.reason, /内置包/);
  assert.match(plan.reason, /replaceBuiltin: true/);
  assert.match(plan.reason, /确认令牌/);
  assert.equal(existsSync(join(h.userRoot, BUILTIN_ID)), false, '拒绝时不复制用户包');
  assert.equal(existsSync(overridesPath(h.dataDir)), false, '拒绝时不写替换台账');
});

/* ── 确认令牌是一次性 nonce ───────────────────────────────────── */

test('确认令牌是一次性 nonce：重算/伪造的令牌被拒，同一令牌不能用第二次', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0' });
  const source = writePack(h.sourceRoot, { id: 'fresh-pack', version: '0.1.0' });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const token = plan.proposal.confirmToken;
  assert.match(token, /^[0-9a-f]{48}$/, '令牌是服务端随机 nonce，不是可重算的哈希');

  // 旧实现那种「动作:id:哈希」形状的令牌不在服务端表里。
  const forged = `${plan.proposal.action}:${plan.proposal.id}:${'0'.repeat(16)}`;
  const rejected = h.manager.apply(plan.proposal, forged);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /确认令牌无效或已使用/);

  const applied = h.manager.apply(plan.proposal, token);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);

  const again = h.manager.apply(plan.proposal, token);
  assert.equal(again.ok, false);
  assert.match(again.reason, /确认令牌无效或已使用/);
});

test('确认令牌过期后必须重新预览', (t) => {
  const h = harness(t);
  const source = writePack(h.sourceRoot, { id: 'expiry-pack', version: '0.1.0' });
  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;

  h.clock.advance(5 * 60 * 1000 + 1);
  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, false);
  assert.match(applied.reason, /已过期/);
});

/* ── 全新导入 / 降级 ───────────────────────────────────────────── */

test('全新导入：install 提案可确认，用户包目录出现且不写替换台账', (t) => {
  const h = harness(t);
  const source = writePack(h.sourceRoot, { id: 'new-pack', version: '0.1.0' });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.action, 'install');
  assert.equal(plan.proposal.current, undefined);
  assert.match(plan.proposal.summary, /安装包 new-pack@0\.1\.0/);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  if (!applied.ok) return;
  assert.equal(applied.action, 'install');
  assert.equal(applied.revokedGrants, 0);
  assert.equal(applied.voidedPending, 0);
  assert.equal(readOverrides(h.dataDir).overrides['new-pack'], undefined, '首次安装没有可绑定的内置包');

  const located = locatePack({
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: 'new-pack',
    builtinPacksRoot: builtinRoot(h),
  });
  assert.equal(located.ok, true);
  if (located.ok) assert.equal(located.location.origin, 'user');
});

test('降级也是显式提案：版本更低时动作是 downgrade，预览写明并确认后生效', (t) => {
  const h = harness(t);
  writeUser(h, { id: 'down-pack', version: '0.2.0' });
  const source = writePack(join(h.sourceRoot, 'old'), {
    id: 'down-pack',
    version: '0.1.0',
    modules: [defaultModule({ prompt: '旧版\n' })],
  });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.action, 'downgrade');
  assert.match(plan.proposal.summary, /降级包 down-pack/);
  assert.match(plan.proposal.summary, /同样需要显式确认/);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
});

/* ── 显式替换：先看差异，再用令牌生效 ─────────────────────────── */

test('显式替换内置包：显示新增/扩大/工具变化，错误令牌不改文件，正确令牌才生效', (t) => {
  const implementations = new Map(IMPLEMENTATION_INFOS);
  implementations.set('test.network', { permissions: ['network.fetch'] });
  const h = harness(t, { implementations });
  writeBuiltin(h, { version: '0.1.0' });

  const source = writePack(h.sourceRoot, {
    id: BUILTIN_ID,
    version: '0.2.0',
    modules: [
      defaultModule({
        prompt: '用户替换版\n',
        tools: [
          {
            id: 'lookup_local',
            implementation: 'test.network',
            permissions: ['dictionary.read_current_session', 'network.fetch'],
          },
          { id: 'net_query', implementation: 'test.network', permissions: ['network.fetch'] },
        ],
      }),
    ],
  });

  const plan = h.manager.plan(source, { replaceBuiltin: true });
  assert.equal(
    plan.ok,
    true,
    plan.ok
      ? ''
      : `${plan.reason}\n${(plan.issues ?? []).map((issue) => `${issue.code} ${issue.message} ${issue.file ?? ''} ${issue.field ?? ''}`).join('\n')}`,
  );
  if (!plan.ok) return;
  const proposal = plan.proposal;
  assert.equal(proposal.action, 'replace-builtin');
  assert.equal(proposal.current?.origin, 'builtin');
  assert.deepEqual(proposal.permissionDiff.added, ['network.fetch']);
  assert.deepEqual(
    proposal.permissionDiff.broadened.map((change) => [change.toolId, change.from, change.to]),
    [['lookup_local', 'A', 'B']],
  );
  assert.deepEqual(proposal.permissionDiff.toolsAdded, ['net_query']);
  assert.deepEqual(
    proposal.permissionDiff.toolsChanged.map((change) => change.toolId),
    ['lookup_local'],
  );
  const lines = proposal.lines.join('\n');
  assert.match(lines, /权限新增：network\.fetch/);
  assert.match(lines, /权限扩大：lookup_local A → B/);
  assert.match(lines, /工具新增：net_query/);
  assert.match(lines, /工具变化：lookup_local/);
  assert.match(lines, /确认令牌：/);

  const rejected = h.manager.apply(proposal, 'not-the-token');
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /确认令牌无效或已使用/);
  assert.equal(existsSync(join(h.userRoot, BUILTIN_ID)), false);
  assert.equal(existsSync(overridesPath(h.dataDir)), false);

  const applied = h.manager.apply(proposal, proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  if (!applied.ok) return;
  assert.equal(applied.action, 'replace-builtin');
  assert.equal(applied.revokedGrants, 0);
  assert.equal(applied.voidedPending, 0);

  const override = readOverrides(h.dataDir).overrides[BUILTIN_ID];
  assert.equal(override?.id, BUILTIN_ID);
  assert.equal(override?.packVersion, proposal.incoming.version);
  assert.equal(override?.fingerprint, proposal.incoming.fingerprint);
  assert.equal(override?.builtin.version, proposal.current?.version, '记录内置包版本');
  assert.equal(override?.builtin.fingerprint, proposal.current?.fingerprint, '记录内置包指纹');

  const located = locatePack({
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: BUILTIN_ID,
    builtinPacksRoot: builtinRoot(h),
  });
  assert.equal(located.ok, true);
  if (located.ok) {
    assert.equal(located.location.origin, 'user');
    const files = readPackDirectory(located.location.dir);
    assert.equal(
      files.find((file) => file.path === 'modules/lookup/prompt.md')?.text,
      '用户替换版\n',
    );
  }
});

/* ── 拒绝 / 取消：逐字节不变 ──────────────────────────────────── */

test('拒绝或取消确认：包目录、设置、待确认队列、替换台账逐字节不变', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0' });
  writeUser(h, { id: 'up-pack', version: '0.1.0' });
  const seeded = grantAndAsk(h, 'up-pack', '0.1.0');
  writeOverrides(h.dataDir, { other: unrelatedOverride() });

  const sameIdSource = writePack(h.sourceRoot, { id: BUILTIN_ID, version: '0.2.0' });
  const upgradeSource = writePack(join(h.sourceRoot, 'upgrade'), {
    id: 'up-pack',
    version: '0.2.0',
    modules: [defaultModule({ prompt: '新版本\n' })],
  });

  const dataBefore = snapshotTree(h.dataDir);
  const packageBefore = snapshotTree(h.packageDir);

  const rejected = h.manager.plan(sameIdSource);
  assert.equal(rejected.ok, false);

  const upgrade = h.manager.plan(upgradeSource);
  assert.equal(upgrade.ok, true, upgrade.ok ? '' : upgrade.reason);
  if (upgrade.ok) {
    const cancelled = h.manager.apply(upgrade.proposal, '');
    assert.equal(cancelled.ok, false);
  }

  assert.deepEqual(snapshotTree(h.dataDir), dataBefore, '数据目录逐字节不变');
  assert.deepEqual(snapshotTree(h.packageDir), packageBefore, '内置包目录逐字节不变');

  // 预置的授权与请求确实还在，快照不是空对空。
  assert.ok(h.ledger.get(seeded.grantKey));
  assert.ok(h.pending.get(seeded.pendingId));
});

/* ── 预览后包 / 台账变化：拒绝 ─────────────────────────────────── */

test('预览后包内容变化：apply 拒绝，逐字节不变', (t) => {
  const h = harness(t);
  writeUser(h, { id: 'stale-pack', version: '0.1.0' });
  const source = writePack(join(h.sourceRoot, 'v2'), {
    id: 'stale-pack',
    version: '0.2.0',
    modules: [defaultModule({ prompt: '第二版\n' })],
  });
  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;

  // 预览之后有人改了当前包（同版本、不同内容）。
  writePack(h.userRoot, {
    id: 'stale-pack',
    version: '0.1.0',
    modules: [defaultModule({ prompt: '被别人改过\n' })],
  });
  const before = snapshotTree(h.dataDir);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, false);
  assert.match(applied.reason, /包在预览后已变化/);
  assert.deepEqual(snapshotTree(h.dataDir), before);
});

test('预览后替换台账变化：apply 拒绝，逐字节不变', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0' });
  writeOverrides(h.dataDir, { other: unrelatedOverride() });
  const source = writePack(h.sourceRoot, { id: BUILTIN_ID, version: '0.2.0' });
  const plan = h.manager.plan(source, { replaceBuiltin: true });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;

  // 无关记录也变：提案绑定的是整份台账快照，必须重新预览。
  writeOverrides(h.dataDir, { other: unrelatedOverride() });
  const record = readOverrides(h.dataDir).overrides['other'] as PackOverrideRecord;
  writeOverrides(h.dataDir, { other: { ...record, approvedAt: '2026-12-18T01:00:00.000Z' } });
  const before = snapshotTree(h.dataDir);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, false);
  assert.match(applied.reason, /提案在预览后已变化/);
  assert.deepEqual(snapshotTree(h.dataDir), before);
});

/* ── 写权与失败回滚 ───────────────────────────────────────────── */

test('写权守卫拒绝：apply 不写任何文件', (t) => {
  const h = harness(t, { assertWritable: () => '旧世界正在运行' });
  const source = writePack(h.sourceRoot, { id: 'blocked-pack', version: '0.1.0' });
  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const before = snapshotTree(h.dataDir);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, false);
  assert.match(applied.reason, /写权不在本世界/);
  assert.deepEqual(snapshotTree(h.dataDir), before);
});

test('staging 之后失败：已写的授权/待确认/台账全部回滚，数据目录逐字节不变', (t) => {
  let calls = 0;
  const h = harness(t, {
    // apply 的写点顺序：安装包 → 写副本 → 旧授权 → 待确认 → 替换台账 → 替换包目录。
    // 在第 6 个写点（rename）拒绝：此时前五个写点已经落盘。
    assertWritable: () => (++calls >= 6 ? '测试写权被拒' : undefined),
  });
  writeBuiltin(h, { version: '0.1.0' });
  writeUser(h, { id: BUILTIN_ID, version: '0.1.0' });
  const seeded = grantAndAsk(h, BUILTIN_ID, '0.1.0');

  const source = writePack(join(h.sourceRoot, 'v2'), {
    id: BUILTIN_ID,
    version: '0.2.0',
    modules: [defaultModule({ prompt: '第二版\n' })],
  });
  const plan = h.manager.plan(source, { replaceBuiltin: true });
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  const before = snapshotTree(h.dataDir);

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, false);
  if (applied.ok) return;
  assert.equal(applied.partial, undefined, JSON.stringify(applied.partial));
  assert.match(applied.reason, /已恢复：未做任何改动/);
  assert.deepEqual(snapshotTree(h.dataDir), before, '授权、待确认、替换台账全部恢复到原字节');

  // 内存也回到文件状态：旧授权与请求仍可用。
  assert.ok(h.ledger.get(seeded.grantKey));
  assert.ok(h.pending.get(seeded.pendingId));
  const leftovers = readdirSync(join(h.dataDir, 'humanlike-remake', 'packs')).filter((name) =>
    name.startsWith('.staging-'),
  );
  assert.deepEqual(leftovers, [], '失败路径清掉 staging');
});

/* ── 升级成功：旧授权失效、旧请求作废 ─────────────────────────── */

test('升级成功：旧版本授权不可用，旧待确认请求作废，不能拿新版内容执行旧确认', (t) => {
  const h = harness(t);
  writeUser(h, { id: 'up-pack', version: '0.1.0' });
  const seeded = grantAndAsk(h, 'up-pack', '0.1.0');
  const source = writePack(join(h.sourceRoot, 'v2'), {
    id: 'up-pack',
    version: '0.2.0',
    modules: [defaultModule({ prompt: '第二版\n' })],
  });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.equal(plan.proposal.action, 'upgrade');

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  if (!applied.ok) return;
  assert.equal(applied.revokedGrants, 1);
  assert.equal(applied.voidedPending, 1);

  assert.equal(h.ledger.get(seeded.grantKey), undefined, '旧授权已从台账删除');
  assert.equal(h.pending.get(seeded.pendingId), undefined, '旧请求已从队列删除');

  const located = locatePack({
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: 'up-pack',
    builtinPacksRoot: builtinRoot(h),
  });
  assert.equal(located.ok, true);
  if (located.ok) {
    assert.equal(located.location.origin, 'user');
    assert.equal(
      readPackDirectory(located.location.dir).find((file) => file.path === 'modules/lookup/prompt.md')?.text,
      '第二版\n',
    );
  }
});

test('升级后 A/B/C 三级旧授权全部失效，三级待确认请求全部作废', (t) => {
  const h = harness(t, { enablementId: 'en-1' });
  writeUser(h, { id: 'all-levels', version: '0.1.0' });
  const a = grantAndAsk(h, 'all-levels', '0.1.0', { level: 'A' });
  const b = grantAndAsk(h, 'all-levels', '0.1.0', { level: 'B', enablementId: 'en-1' });
  const c = grantAndAsk(h, 'all-levels', '0.1.0', { level: 'C' });

  const source = writePack(join(h.sourceRoot, 'v2'), {
    id: 'all-levels',
    version: '0.2.0',
    modules: [defaultModule({ prompt: '第二版\n' })],
  });
  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;

  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  if (!applied.ok) return;
  assert.equal(applied.revokedGrants, 3);
  assert.equal(applied.voidedPending, 3);

  for (const seeded of [a, b, c]) {
    assert.equal(h.ledger.get(seeded.grantKey), undefined);
    assert.equal(h.pending.get(seeded.pendingId), undefined);
  }
  // C 级令牌也不能再消费。
  assert.equal(
    h.ledger.consume({ tool: { pack: { id: 'all-levels', version: '0.1.0' }, toolId: 'lookup_local' }, scope: sessionScope('sess-1'), level: 'C' }),
    undefined,
  );
});

/* ── 权限缩小也要显示 ─────────────────────────────────────────── */

test('权限缩小：B → A 与移除的权限都显示，不只报扩大', (t) => {
  const implementations = new Map(IMPLEMENTATION_INFOS);
  implementations.set('test.network', { permissions: ['network.fetch'] });
  const h = harness(t, { implementations });
  writeUser(h, {
    id: 'narrow-pack',
    version: '0.1.0',
    modules: [
      defaultModule({
        tools: [{ id: 'lookup_local', implementation: 'test.network', permissions: ['network.fetch'] }],
      }),
    ],
  });
  const source = writePack(join(h.sourceRoot, 'narrow'), {
    id: 'narrow-pack',
    version: '0.2.0',
    modules: [
      defaultModule({
        tools: [
          {
            id: 'lookup_local',
            implementation: 'builtin.local_dictionary',
            permissions: ['dictionary.read_current_session'],
          },
        ],
      }),
    ],
  });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.deepEqual(
    plan.proposal.permissionDiff.narrowed.map((change) => [change.toolId, change.from, change.to]),
    [['lookup_local', 'B', 'A']],
  );
  assert.deepEqual(plan.proposal.permissionDiff.removed, ['network.fetch']);
  assert.match(plan.proposal.lines.join('\n'), /权限缩小：lookup_local B → A/);
});

test('工具移除与仅实现变化都写进预览文案', (t) => {
  const implementations = new Map(IMPLEMENTATION_INFOS);
  implementations.set('test.other', { permissions: ['dictionary.read_current_session'] });
  const h = harness(t, { implementations });
  writeUser(h, {
    id: 'tools-pack',
    version: '0.1.0',
    modules: [
      defaultModule({
        tools: [
          { id: 'tool-a', implementation: 'builtin.local_dictionary' },
          { id: 'tool-b', implementation: 'builtin.local_dictionary' },
        ],
      }),
    ],
  });
  const source = writePack(join(h.sourceRoot, 'v2'), {
    id: 'tools-pack',
    version: '0.2.0',
    modules: [
      defaultModule({
        tools: [{ id: 'tool-a', implementation: 'test.other' }],
      }),
    ],
  });

  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, plan.ok ? '' : plan.reason);
  if (!plan.ok) return;
  assert.deepEqual(plan.proposal.permissionDiff.toolsRemoved, ['tool-b']);
  assert.deepEqual(
    plan.proposal.permissionDiff.toolsChanged.map((change) => [
      change.toolId,
      change.implementationFrom,
      change.implementationTo,
    ]),
    [['tool-a', 'builtin.local_dictionary', 'test.other']],
  );
  const lines = plan.proposal.lines.join('\n');
  assert.match(lines, /工具移除：tool-b/);
  assert.match(lines, /工具变化：tool-a（实现 builtin\.local_dictionary → test\.other）/);
});

/* ── 同版本不是升级 ───────────────────────────────────────────── */

test('版本相同不能当升级：内容不同拒绝，内容相同提示无需升级', (t) => {
  const h = harness(t);
  writeUser(h, { id: 'same-pack', version: '0.1.0' });

  const changed = writePack(join(h.sourceRoot, 'changed'), {
    id: 'same-pack',
    version: '0.1.0',
    modules: [defaultModule({ prompt: '同版本新内容\n' })],
  });
  const plan = h.manager.plan(changed);
  assert.equal(plan.ok, false);
  if (!plan.ok) {
    assert.equal(plan.code, 'same-version');
    assert.match(plan.reason, /版本相同/);
    assert.match(plan.reason, /不是升级/);
  }

  const identical = writePack(join(h.sourceRoot, 'identical'), { id: 'same-pack', version: '0.1.0' });
  const same = h.manager.plan(identical);
  assert.equal(same.ok, false);
  if (!same.ok) assert.equal(same.code, 'unchanged');
});

/* ── 工具 id 字符集 ──────────────────────────────────────────── */

test('工具 id 不合法：plan 就拒绝，不生成可确认的提案', (t) => {
  const h = harness(t);
  const source = writePack(h.sourceRoot, {
    id: 'bad-tool',
    version: '0.1.0',
    modules: [defaultModule({ tools: [{ id: 'bad tool/id' }] })],
  });
  const plan = h.manager.plan(source);
  assert.equal(plan.ok, false);
  if (!plan.ok) {
    assert.equal(plan.code, 'invalid-tool-id');
    assert.match(plan.reason, /工具 id 不合法/);
  }
});

/* ── 内置/用户包分离与替换台账 ─────────────────────────────────── */

test('内置包与用户包分开：同 id 默认内置优先并说明原因，只有批准且指纹一致的用户包才替换', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0', always: '内置口风\n' });
  const userDir = writeUser(h, { id: BUILTIN_ID, version: '0.2.0', always: '用户口风\n' });

  const options = {
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: BUILTIN_ID,
    builtinPacksRoot: builtinRoot(h),
  };
  const defaultLoad = loadPack(options);
  assert.equal(defaultLoad.ok, true, defaultLoad.ok ? '' : defaultLoad.reason);
  if (defaultLoad.ok) {
    assert.equal(defaultLoad.pack.origin, 'builtin');
    assert.equal(defaultLoad.pack.files.get('always.md'), '内置口风\n');
    assert.equal(defaultLoad.pack.shadowed?.dir, userDir, '被挡住的用户包要能诊断');
    assert.match(defaultLoad.pack.shadowed?.reason ?? '', /内置包优先/);
    assert.match(defaultLoad.pack.shadowed?.reason ?? '', /替换请走 PackManager/);
  }

  writeOverrides(h.dataDir, { [BUILTIN_ID]: approvedOverride(h, BUILTIN_ID, userDir) });
  const approved = loadPack(options);
  assert.equal(approved.ok, true, approved.ok ? '' : approved.reason);
  if (approved.ok) {
    assert.equal(approved.pack.origin, 'user');
    assert.equal(approved.pack.files.get('always.md'), '用户口风\n');
  }

  const record = readOverrides(h.dataDir).overrides[BUILTIN_ID] as PackOverrideRecord;
  writeOverrides(h.dataDir, { [BUILTIN_ID]: { ...record, fingerprint: 'b'.repeat(64) } });
  const mismatched = loadPack(options);
  assert.equal(mismatched.ok, true);
  if (mismatched.ok) {
    assert.equal(mismatched.pack.origin, 'builtin', '指纹不符就回到内置包');
    assert.match(mismatched.pack.shadowed?.reason ?? '', /指纹不符/);
  }
});

test('内置包变化后旧替换批准失效：回到内置包并要求重新预览', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0', always: '内置一版\n' });
  const userDir = writeUser(h, { id: BUILTIN_ID, version: '0.2.0', always: '用户口风\n' });
  writeOverrides(h.dataDir, { [BUILTIN_ID]: approvedOverride(h, BUILTIN_ID, userDir) });

  const options = {
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: BUILTIN_ID,
    builtinPacksRoot: builtinRoot(h),
  };
  const before = loadPack(options);
  assert.equal(before.ok, true);
  if (before.ok) assert.equal(before.pack.origin, 'user');

  // 壳升级：内置包内容变了，旧批准不再代表用户看过的那一份。
  writeBuiltin(h, { version: '0.1.1', always: '内置二版\n' });
  const after = loadPack(options);
  assert.equal(after.ok, true);
  if (after.ok) {
    assert.equal(after.pack.origin, 'builtin');
    assert.match(after.pack.shadowed?.reason ?? '', /内置包内容已变化/);
    assert.match(after.pack.shadowed?.reason ?? '', /重新预览/);
  }
});

test('替换台账损坏：加载器回退内置包，管理器在真要写台账时拒绝', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0' });
  writeUser(h, { id: BUILTIN_ID, version: '0.2.0' });
  writeFileSync(overridesPath(h.dataDir), '{"overrides": {"broken": 1}}', 'utf8');

  const loaded = loadPack({
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: BUILTIN_ID,
    builtinPacksRoot: builtinRoot(h),
  });
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.pack.origin, 'builtin');
    assert.match(loaded.pack.shadowed?.reason ?? '', /替换台账不可用/);
  }

  const source = writePack(h.sourceRoot, { id: 'clean-pack', version: '0.1.0' });
  const plan = h.manager.plan(source);
  assert.equal(plan.ok, true, '不写台账的安装不受坏台账影响');
  if (!plan.ok) return;
  const overridesBefore = readFileSync(overridesPath(h.dataDir), 'utf8');
  const applied = h.manager.apply(plan.proposal, plan.proposal.confirmToken);
  assert.equal(applied.ok, true, applied.ok ? '' : applied.reason);
  assert.equal(
    readFileSync(overridesPath(h.dataDir), 'utf8'),
    overridesBefore,
    '坏台账原样保留，不被覆盖',
  );

  const replaceSource = writePack(join(h.sourceRoot, 'replace'), { id: BUILTIN_ID, version: '0.2.0' });
  const replacePlan = h.manager.plan(replaceSource, { replaceBuiltin: true });
  assert.equal(replacePlan.ok, true, replacePlan.ok ? '' : replacePlan.reason);
  if (!replacePlan.ok) return;
  const afterInstall = snapshotTree(h.dataDir);
  const replaced = h.manager.apply(replacePlan.proposal, replacePlan.proposal.confirmToken);
  assert.equal(replaced.ok, false);
  if (!replaced.ok) assert.match(replaced.reason, /替换台账不可用/);
  assert.deepEqual(snapshotTree(h.dataDir), afterInstall, '拒绝时逐字节不变');
});

test('已批准的用户包校验失败时不静默回退内置包：报错并给出恢复办法', (t) => {
  const h = harness(t);
  writeBuiltin(h, { version: '0.1.0' });
  const userDir = writeUser(h, { id: BUILTIN_ID, version: '0.2.0' });
  writeOverrides(h.dataDir, { [BUILTIN_ID]: approvedOverride(h, BUILTIN_ID, userDir) });

  // 批准之后用户包被改坏，但指纹也被同步改写，加载器仍会选中它。
  writeFileSync(join(userDir, 'modules', 'lookup', 'module.yaml'), 'id: lookup\nwhen: [no_such_trigger]\n', 'utf8');
  const files = readPackDirectory(userDir);
  const record = readOverrides(h.dataDir).overrides[BUILTIN_ID] as PackOverrideRecord;
  writeOverrides(h.dataDir, {
    [BUILTIN_ID]: { ...record, fingerprint: fingerprintFiles(files) },
  });

  const loaded = loadPack({
    dataDir: h.dataDir,
    packsRoot: '',
    activePack: BUILTIN_ID,
    builtinPacksRoot: builtinRoot(h),
  });
  assert.equal(loaded.ok, false, '不悄悄换回内置包');
  if (!loaded.ok) {
    assert.match(loaded.reason, /校验失败/);
    assert.match(loaded.reason, /删除替换台账里的 shared-pack 记录/);
  }
});
