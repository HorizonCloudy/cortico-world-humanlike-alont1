/**
 * 墓碑台账（#48）：
 * - 只存分包 HMAC，不存明文 id、正文或范围；
 * - 重启后仍能压制同一条数据；
 * - 换机/丢密钥/被篡改/截断时恢复闸 fail-closed（拒绝导入，而不是放行）。
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { formatScope } from 'humanlike-playbook-schema';
import type { ScopeDescriptor } from 'humanlike-playbook-schema';
import { RecordIntegrity } from '../src/integrity.ts';
import { buildMemoryBundle, importMemoryBundle } from '../src/implementations/memory/bundle.ts';
import { emptyMemoryData, newMemoryRecord } from '../src/implementations/memory/store.ts';
import { LEGACY_FAMILY_PACK_IDS } from '../src/state.ts';
import { stableJson } from '../src/util.ts';
import {
  TombstoneLedger,
  deriveTombstoneKey,
  type TombstoneKey,
} from '../src/tombstones.ts';
import { tempDir } from './helpers/pack.ts';

const PACK = 'humanlike-memory';
const SCOPE = { pack: PACK, location: { kind: 'group' as const, id: 'g1' } };
const SECRET_TEXT = '暗号是紫罗兰';

const keyOf = (seed: number): TombstoneKey =>
  deriveTombstoneKey(Buffer.alloc(32, seed), 'host-secret');

const inDir = (t: { after(fn: () => void): void }, name = 'suppression.json') => {
  const dir = tempDir('humanlike-tombstone-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, name);
};

test('记一条墓碑：只写 HMAC，文件里没有明文 id/正文/范围', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(1) });
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  const raw = readFileSync(path, 'utf8');
  for (const secret of ['m1', SECRET_TEXT, 'g1', 'group:g1']) {
    assert.ok(!raw.includes(secret), `文件不应含明文 ${secret}`);
  }
  assert.equal(ledger.status().count, 1);
  assert.equal(ledger.status().keySource, 'host-secret');
  // 同一个 id 或同一段正文都压制。
  assert.equal(ledger.isSuppressed({ id: 'm1', scope: SCOPE }).suppressed, true);
  assert.equal(ledger.isSuppressed({ id: 'm9', text: SECRET_TEXT, scope: SCOPE }).suppressed, true);
  // 换一个 id、换一段正文：不压制。
  assert.equal(ledger.isSuppressed({ id: 'm9', text: '别的话', scope: SCOPE }).suppressed, false);
  // 范围标签统计只数得出条数。
  assert.equal(ledger.countForScope(SCOPE), 1);
  assert.equal(ledger.countForScope({ pack: PACK, location: { kind: 'group', id: 'g2' } }), 0);
  assert.deepEqual(ledger.restoreGate(), { ok: true });
});

test('重启后仍压制：同一份文件、同一份密钥', (t) => {
  const path = inDir(t);
  new TombstoneLedger({ path, key: keyOf(2) }).record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  const restarted = new TombstoneLedger({ path, key: keyOf(2) });
  assert.equal(restarted.isSuppressed({ id: 'm1', scope: SCOPE }).suppressed, true);
  assert.deepEqual(restarted.restoreGate(), { ok: true });
});

test('换机/丢密钥：不可验证的墓碑让恢复闸拒绝导入', (t) => {
  const path = inDir(t);
  new TombstoneLedger({ path, key: keyOf(3) }).record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  const wrongKey = new TombstoneLedger({ path, key: keyOf(4) });
  // 密钥不对时比对不出任何东西（不谎称已压制）。
  assert.equal(wrongKey.isSuppressed({ id: 'm1', scope: SCOPE }).suppressed, false);
  const gate = wrongKey.restoreGate();
  assert.equal(gate.ok, false);
  if (!gate.ok) assert.match(gate.reason, /无法用当前密钥验证/);
  assert.equal(wrongKey.status().unverifiable, 1);
  assert.deepEqual(wrongKey.restoreLookup(), gate);
});

test('没有密钥：记墓碑抛错，恢复闸拒绝', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: deriveTombstoneKey(undefined, 'host-secret') });
  assert.throws(() => ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE }), /没有主密钥/);
  assert.equal(ledger.restoreGate().ok, false);
  assert.equal(ledger.status().keyAvailable, false);
  assert.equal(ledger.canRecord().ok, false);
});

test('墓碑被篡改：整份拒绝对待，恢复闸拒绝', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(5) });
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  const file = JSON.parse(readFileSync(path, 'utf8')) as { entries: Array<{ idMac: string }> };
  file.entries[0]!.idMac = 'f'.repeat(64);
  writeFileSync(path, JSON.stringify(file));
  const reopened = new TombstoneLedger({ path, key: keyOf(5) });
  assert.equal(reopened.restoreGate().ok, false);
  assert.equal(reopened.status().unverifiable, 1);
});

test('抑制表被截断：恢复闸拒绝', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(6) });
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  const file = JSON.parse(readFileSync(path, 'utf8')) as { truncatedAt?: number };
  writeFileSync(path, JSON.stringify({ ...file, truncatedAt: 1 }));
  const reopened = new TombstoneLedger({ path, key: keyOf(6) });
  const gate = reopened.restoreGate();
  assert.equal(gate.ok, false);
  if (!gate.ok) assert.match(gate.reason, /截断/);
  assert.deepEqual(reopened.restoreLookup(), gate);
});

test('文件级完整性：签名被改过时整份拒绝（不跳过坏条目）', (t) => {
  const path = inDir(t);
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'host-secret' });
  const ledger = new TombstoneLedger({ path, key: keyOf(7), integrity });
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  assert.deepEqual(ledger.restoreGate(), { ok: true });
  const file = JSON.parse(readFileSync(path, 'utf8')) as { entries: unknown[] };
  file.entries.push({ v: 1 });
  writeFileSync(path, JSON.stringify(file));
  const reopened = new TombstoneLedger({ path, key: keyOf(7), integrity });
  assert.notEqual(reopened.status().problem, null);
  assert.equal(reopened.restoreGate().ok, false);
  assert.deepEqual(reopened.restoreLookup(), reopened.restoreGate());
});

test('旧档批量恢复只用本次验证过的删除记录，与逐条查询同口径', (t) => {
  const ledger = new TombstoneLedger({ path: inDir(t), key: keyOf(14) });
  const scope = { ...SCOPE, pack: 'humanlike-default' };
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  ledger.record({ id: 'm2', text: '山雀 落在枝头', scope });
  const lookup = ledger.restoreLookup();
  assert.ok(lookup.ok);
  assert.equal(lookup.count, 2);
  for (const target of [
    { id: 'm1', scope },
    { id: 'm2', scope },
    { id: 'm3', scope, text: SECRET_TEXT },
    { id: 'm3', scope, text: ' 山雀  落在枝头 ' },
    { id: 'm3', scope, text: '新内容' },
    { id: 'm1', scope: { ...scope, subject: 'u-b' }, text: SECRET_TEXT },
    { id: 'm1', scope: { ...scope, pack: 'humanlike-other' }, text: SECRET_TEXT },
  ]) {
    assert.equal(lookup.isSuppressed(target), ledger.isSuppressed(target).suppressed);
  }
  ledger.record({ id: 'm3', scope });
  const again = ledger.restoreLookup();
  assert.ok(again.ok);
  assert.equal(again.isSuppressed({ id: 'm3', scope }), true);
});

/* ── id 墓碑按作用域绑定（审查 H28） ─────────────────────────── */

test('id 墓碑按作用域绑定：别的包/别的群同号数据不受影响', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(11) });
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: SCOPE });
  assert.equal(ledger.isSuppressed({ id: 'm1', scope: SCOPE }).suppressed, true);
  const otherPack = { pack: 'humanlike-other', location: { kind: 'group' as const, id: 'g1' } };
  const otherGroup = { pack: PACK, location: { kind: 'group' as const, id: 'g2' } };
  assert.equal(ledger.isSuppressed({ id: 'm1', scope: otherPack }).suppressed, false);
  assert.equal(ledger.isSuppressed({ id: 'm1', scope: otherGroup }).suppressed, false);
  // 正文比对本来就带范围：换包同正文也不压制。
  assert.equal(
    ledger.isSuppressed({ id: 'm9', text: SECRET_TEXT, scope: otherPack }).suppressed,
    false,
  );
});

test('旧版墓碑（idMac 不带作用域）仍压制：宁可多挡一条也不复活', (t) => {
  const path = inDir(t);
  const key = keyOf(12);
  const secret = key.key;
  assert.ok(secret);
  const mac = (label: string, value: string): string =>
    createHmac('sha256', secret).update(label + String.fromCharCode(0) + value).digest('hex');
  const body = {
    v: 1,
    idMac: mac('id/v1', 'm1'),
    scopeMac: mac('scope/v1', formatScope(SCOPE)),
    at: 1,
  };
  const entry = { ...body, mac: mac('entry/v1', stableJson(body)) };
  writeFileSync(path, JSON.stringify({ version: 1, entries: [entry] }));
  const ledger = new TombstoneLedger({ path, key });
  const verdict = ledger.isSuppressed({
    id: 'm1',
    scope: { pack: 'humanlike-other', location: { kind: 'group', id: 'zz' } },
  });
  assert.equal(verdict.suppressed, true);
  assert.match(verdict.reason ?? '', /旧版墓碑/);
  const lookup = ledger.restoreLookup();
  assert.ok(lookup.ok);
  assert.equal(lookup.isSuppressed({ id: 'm1', scope: { pack: 'humanlike-other' } }), true);
  assert.deepEqual(ledger.restoreGate(), { ok: true });
});

/* ── #117：五个家族包并入默认包后，旧家族包身份下的墓碑继续生效 ── */

test('旧家族包墓碑在并入默认包后仍按同 id 与同正文压制（#117）', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(13) });
  const oldScope: ScopeDescriptor = {
    pack: 'humanlike-memory',
    location: { kind: 'group', id: 'g1' },
  };
  const newScope: ScopeDescriptor = {
    pack: 'humanlike-default',
    location: { kind: 'group', id: 'g1' },
  };
  ledger.record({ id: 'm1', text: SECRET_TEXT, scope: oldScope });

  // 升级后按默认包身份查：同 id 命中。
  const byId = ledger.isSuppressed({ id: 'm1', scope: newScope });
  assert.equal(byId.suppressed, true);
  assert.match(byId.reason ?? '', /已被删除/);
  // 换 id、仅同正文同范围：也命中（正文身份也按旧家族包身份兼容）。
  const byText = ledger.isSuppressed({ id: 'm9', text: SECRET_TEXT, scope: newScope });
  assert.equal(byText.suppressed, true);
  assert.match(byText.reason ?? '', /已被删除/);
  // 换一段正文不命中。
  assert.equal(ledger.isSuppressed({ id: 'm9', text: '别的话', scope: newScope }).suppressed, false);

  // 面板统计口径与 isSuppressed 一致：默认包 scope 覆盖旧家族包变体，同一条 entry 只计一次。
  assert.equal(ledger.countForScope(newScope), 1);
  // 无关包仍不误命中，也不被计入默认包统计。
  const otherScope: ScopeDescriptor = {
    pack: 'humanlike-other',
    location: { kind: 'group', id: 'g1' },
  };
  assert.equal(ledger.isSuppressed({ id: 'm1', scope: otherScope }).suppressed, false);
  assert.equal(ledger.countForScope(otherScope), 0);
  // 旧家族包身份直接查询仍只算自己的；默认包下记的墓碑不会被当旧包命中。
  assert.equal(ledger.countForScope(oldScope), 1);
  const freshPath = inDir(t, 'fresh-suppression.json');
  const fresh = new TombstoneLedger({ path: freshPath, key: keyOf(13) });
  fresh.record({ id: 'm2', text: '默认包删除', scope: newScope });
  assert.equal(fresh.countForScope(newScope), 1);
  assert.equal(fresh.countForScope(oldScope), 0);
  assert.equal(fresh.isSuppressed({ id: 'm2', scope: oldScope }).suppressed, false);
});

test('五个旧家族包身份下的墓碑都能被默认包识别，且不重复计数（#117）', (t) => {
  for (const pack of new Set(Object.values(LEGACY_FAMILY_PACK_IDS))) {
    const path = inDir(t, `suppression-${pack}.json`);
    const ledger = new TombstoneLedger({ path, key: keyOf(15) });
    ledger.record({
      id: 'm1',
      text: SECRET_TEXT,
      scope: { pack, location: { kind: 'private', id: 'u-a' }, subject: 'u-a' },
    });
    const newScope: ScopeDescriptor = {
      pack: 'humanlike-default',
      location: { kind: 'private', id: 'u-a' },
      subject: 'u-a',
    };
    assert.equal(ledger.isSuppressed({ id: 'm1', scope: newScope }).suppressed, true, `${pack} 同 id`);
    assert.equal(
      ledger.isSuppressed({ id: 'm2', text: SECRET_TEXT, scope: newScope }).suppressed,
      true,
      `${pack} 同正文`,
    );
    assert.equal(ledger.countForScope(newScope), 1, `${pack} 统计单条只计一次`);
  }
});

test('旧家族包墓碑阻止默认包导入已删除的记忆（memory/bundle，#117）', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(14) });
  const axes = { location: { kind: 'private' as const, id: 'u-a' }, subject: 'u-a' };
  const source = emptyMemoryData();
  source.records = [
    newMemoryRecord({
      id: 'm1',
      text: SECRET_TEXT,
      at: 1,
      sessionKey: 'private:u-a',
      personId: 'u-a',
      scope: axes,
    }),
  ];
  source.nextId = 2;
  const bundle = buildMemoryBundle(source, { now: 2 });

  // 升级前在旧家族包身份下记的墓碑（同 id、同正文、同范围）。
  ledger.record({
    id: 'm1',
    text: SECRET_TEXT,
    scope: { pack: 'humanlike-memory', ...axes },
  });

  const target = emptyMemoryData();
  const report = importMemoryBundle(target, bundle, 'replace', 3, {
    pack: 'humanlike-default',
    suppression: {
      isSuppressed: (record) => ledger.isSuppressed(record).suppressed,
      restoreGate: () => ledger.restoreGate(),
    },
  });
  assert.equal(report.imported, 0, '已删记录不能借旧备份导回默认包');
  assert.equal(report.suppressed, 1);
  assert.equal(target.records.length, 0);
});

test('corpus 家族的墓碑不阻止默认包导入同文记忆（memory/bundle 按模块匹配）', (t) => {
  const path = inDir(t);
  const ledger = new TombstoneLedger({ path, key: keyOf(16) });
  const axes = { location: { kind: 'private' as const, id: 'u-a' }, subject: 'u-a' };
  const source = emptyMemoryData();
  source.records = [
    newMemoryRecord({
      id: 'm1',
      text: SECRET_TEXT,
      at: 1,
      sessionKey: 'private:u-a',
      personId: 'u-a',
      scope: axes,
    }),
  ];
  source.nextId = 2;
  const bundle = buildMemoryBundle(source, { now: 2 });

  // corpus 家族身份下的删除记录：同文同范围，但与 memory 是不同模块的独立数据。
  ledger.record({
    id: 'p9',
    text: SECRET_TEXT,
    scope: { pack: 'humanlike-corpus', ...axes },
  });

  const target = emptyMemoryData();
  const report = importMemoryBundle(target, bundle, 'replace', 3, {
    pack: 'humanlike-default',
    suppression: {
      isSuppressed: (record) => ledger.isSuppressed(record).suppressed,
      restoreGate: () => ledger.restoreGate(),
    },
  });
  assert.equal(report.imported, 1, 'corpus 的删除记录不压制同文的记忆导入');
  assert.equal(report.suppressed, 0);
  assert.equal(target.records.length, 1);
});
