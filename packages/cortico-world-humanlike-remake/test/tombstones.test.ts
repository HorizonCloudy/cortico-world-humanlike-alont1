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
import { RecordIntegrity } from '../src/integrity.ts';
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
  assert.deepEqual(ledger.restoreGate(), { ok: true });
});
