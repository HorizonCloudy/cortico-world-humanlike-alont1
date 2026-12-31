import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rmSync, writeFileSync, readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { SDK_DATA_LIMITS, type ScopeDescriptor } from 'humanlike-playbook-schema';
import { PackDataSpaceStore, dataScopeFileName } from '../src/reviewed/data-space.ts';
import { parseDataOps, parseRunStateProposal, readRunStateSnapshot } from '../src/reviewed/run-state.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { tempDir } from './helpers/pack.ts';
import type { DeclarativeStateStore } from '../src/declarative-state.ts';
import type { StateDeclaration } from 'humanlike-playbook-schema';

const scopeOf = (session: string): ScopeDescriptor => ({
  pack: 'p-unit',
  location: { kind: 'private', id: 'u-1' },
  session,
  subject: 'u-1',
});

function dataFixture(t: TestContext, integrity?: RecordIntegrity) {
  const dir = tempDir('sdk-data-unit-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new PackDataSpaceStore({
    rootDir: dir,
    packId: 'p-unit',
    guard: () => undefined,
    ...(integrity === undefined ? {} : { integrity }),
  });
  return { dir, store };
}

test('PackDataSpaceStore.planOps 独立复核：canWrite / canDelete 关闭时拒绝，值非法与 key 非法拒绝', (t) => {
  const { store } = dataFixture(t);
  const scope = scopeOf('s1');
  const base = store.readScope(scope);

  const noWrite = store.planOps(base, [{ op: 'set', key: 'a', value: 'x' }], {
    moduleId: 'm1', now: 10, canWrite: false, canDelete: true, decide: () => undefined,
  });
  assert.equal(noWrite.ok, false);

  const noDelete = store.planOps(base, [{ op: 'delete', key: 'a' }], {
    moduleId: 'm1', now: 10, canWrite: true, canDelete: false, decide: () => undefined,
  });
  assert.equal(noDelete.ok, false);

  const badKey = store.planOps(base, [{ op: 'set', key: '', value: 'x' }], {
    moduleId: 'm1', now: 10, canWrite: true, canDelete: true, decide: () => undefined,
  });
  assert.equal(badKey.ok, false);

  const protoPollution = store.planOps(base, [{ op: 'set', key: 'bad', value: JSON.parse('{"__proto__":{"polluted":true}}') }], {
    moduleId: 'm1', now: 10, canWrite: true, canDelete: true, decide: () => undefined,
  });
  assert.equal(protoPollution.ok, false, '__proto__ 键拒绝，防原型污染');

  // 作用域判定（工作场景/范围）拒绝：整批不通过。
  const scopeDenied = store.planOps(base, [{ op: 'set', key: 'a', value: 'x' }], {
    moduleId: 'm1', now: 10, canWrite: true, canDelete: true, decide: (action) => (action === 'write' ? '工作场景裁剪' : undefined),
  });
  assert.equal(scopeDenied.ok, false);
});

test('PackDataSpaceStore 签名与上限：落盘记录 writtenBy；篡改文件拒绝读取；上限拒绝', (t) => {
  const { dir, store } = dataFixture(t);
  const scope = scopeOf('s1');
  const ns = store.readScope(scope);
  const plan = store.planOps(ns, [{ op: 'set', key: 'k1', value: { a: 1 } }], {
    moduleId: 'module-alpha', now: 123, canWrite: true, canDelete: true, decide: () => undefined,
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  store.saveScope(scope, plan.nextRecords);

  const reread = store.readScope(scope);
  assert.equal((reread.records.get('k1')?.value as { a: number }).a, 1);
  assert.equal(reread.records.get('k1')?.writtenBy, 'module-alpha');
  assert.equal(store.readScope(scopeOf('s2')).records.size, 0, '不同 session 命名空间隔离');

  // 篡改磁盘文件（改 value 不改结构）→ 无签名时允许裸构造（生产带 integrity），所以这里用带 integrity 的独立 store 验证篡改拒读。
  const dir2 = tempDir('sdk-data-int-');
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const keyDir = tempDir('sdk-key-int-');
  t.after(() => rmSync(keyDir, { recursive: true, force: true }));
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: keyDir }));
  const signedStore = new PackDataSpaceStore({ rootDir: dir2, packId: 'p-unit', guard: () => undefined, integrity });
  const s2 = signedStore.readScope(scope);
  const p2 = signedStore.planOps(s2, [{ op: 'set', key: 'secret', value: 'orig' }], {
    moduleId: 'm', now: 1, canWrite: true, canDelete: true, decide: () => undefined,
  });
  assert.equal(p2.ok, true);
  if (p2.ok) signedStore.saveScope(scope, p2.nextRecords);
  const file = join(dir2, 'p-unit', `${dataScopeFileName(scope)}.json`);
  const tampered = JSON.parse(readFileSync(file, 'utf8')) as { records: Array<{ value: unknown }> };
  tampered.records[0]!.value = 'hacked';
  writeFileSync(file, JSON.stringify(tampered));
  assert.throws(() => signedStore.readScope(scope), /签名|不可用/);

  // 单条字节与条数上限（用缩小后的测试 limits 验证 planOps 逻辑）。
  const smallLimits = { ...SDK_DATA_LIMITS, maxEntriesPerScope: 2, maxValueBytes: 8 };
  const countPlan = store.planOps(store.readScope(scope), [
    { op: 'set', key: 'a', value: '1' },
    { op: 'set', key: 'b', value: '2' },
    { op: 'set', key: 'c', value: '3' },
  ], { moduleId: 'm', now: 1, canWrite: true, canDelete: true, decide: () => undefined, limits: smallLimits });
  assert.equal(countPlan.ok, false);
  const bytePlan = store.planOps(store.readScope(scope), [
    { op: 'set', key: 'big', value: '123456789012345' },
  ], { moduleId: 'm', now: 1, canWrite: true, canDelete: true, decide: () => undefined, limits: smallLimits });
  assert.equal(bytePlan.ok, false);
});

test('parseRunStateProposal 严格形状：拒绝多键/少键/数组/字符串值数字以外的非标量', () => {
  assert.deepEqual(parseRunStateProposal({ op: 'keep' }), { ok: true, kind: 'keep' });
  assert.deepEqual(parseRunStateProposal({ op: 'keep', text: '好' }), { ok: true, kind: 'keep', text: '好' });
  for (const bad of [
    { op: 'keep', value: 1 },
    { op: 'keep', text: 123 },
    { op: 'replace', value: null },
    { op: 'replace', value: [1] },
    { op: 'replace', value: true, text: 'x' },
    { op: 'keep', op2: 1 },
    [],
    null,
    'keep',
  ]) {
    assert.equal(parseRunStateProposal(bad).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(parseRunStateProposal({ op: 'replace', value: false }), { ok: true, kind: 'replace', value: false });
  assert.equal(parseRunStateProposal({ op: 'replace', value: NaN }).ok, false);
});

test('parseDataOps 严格形状与 op 类型上限', () => {
  assert.deepEqual(parseDataOps(undefined), { ok: true, ops: [] });
  assert.equal(parseDataOps([{ op: 'set', key: 'a', value: 1 }]).ok, true);
  assert.equal(parseDataOps([{ op: 'remove', key: 'a' }]).ok, false);
  assert.equal(parseDataOps([{ op: 'set', key: 'a' }]).ok, false);
  assert.equal(parseDataOps('bad').ok, false);
  assert.equal(parseDataOps(Array.from({ length: SDK_DATA_LIMITS.maxOpsPerRun + 1 }, () => ({ op: 'delete', key: 'a' }))).ok, false);
});

test('readRunStateSnapshot：墓碑/不可见/坏档/值类型错/缺轴全部拒绝，绝不拿默认值当初值', () => {
  const decl: StateDeclaration = { name: 'bond', type: 'number', default: 5, min: 0, max: 100, scope: ['private', 'person'], panel: true };
  const stubStore = (overrides: Partial<Record<'derive' | 'readArchive', (...args: never[]) => unknown>>): DeclarativeStateStore =>
    ({
      declarationOf: () => decl,
      derive: overrides['derive'] ?? (() => ({ scope: scopeOf('s1'), packLevel: false, missing: [] })),
      readArchive: overrides['readArchive'] ?? (() => ({ kind: 'missing', scope: scopeOf('s1') })),
    }) as unknown as DeclarativeStateStore;

  const normalDefault = readRunStateSnapshot(stubStore({}), { name: 'bond', access: 'read' });
  assert.equal(normalDefault.ok && normalDefault.value, 5, '合法首次未建档给声明默认值');

  const missingTombstone = readRunStateSnapshot(stubStore({
    readArchive: () => ({ kind: 'missing', scope: scopeOf('s1'), reason: '墓碑压制' }),
  }), { name: 'bond', access: 'read' });
  assert.equal(missingTombstone.ok, false, '墓碑压制的 missing 不能当初值');

  const invisible = readRunStateSnapshot(stubStore({
    readArchive: () => ({ kind: 'stored', scope: scopeOf('s1'), value: 42, at: 1, visible: false, reason: '范围不符' }),
  }), { name: 'bond', access: 'read' });
  assert.equal(invisible.ok, false, '不可见不能退回默认值');

  const badType = readRunStateSnapshot(stubStore({
    readArchive: () => ({ kind: 'stored', scope: scopeOf('s1'), value: '不是数字', at: 1, visible: true }),
  }), { name: 'bond', access: 'read' });
  assert.equal(badType.ok, false, '坏类型不当初值');

  const throwCorrupt = readRunStateSnapshot(stubStore({
    readArchive: () => { throw new Error('签名不符'); },
  }), { name: 'bond', access: 'read' });
  assert.equal(throwCorrupt.ok, false);

  const missingAxis = readRunStateSnapshot(stubStore({
    derive: () => ({ scope: { pack: 'p-unit' }, packLevel: false, missing: ['person'] }),
  }), { name: 'bond', access: 'read' });
  assert.equal(missingAxis.ok, false, '缺轴拒绝');
});
