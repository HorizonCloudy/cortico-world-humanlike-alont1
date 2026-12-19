/** 作者公钥的 TOFU 信任锚：首次固定、变键拒绝、显式重确认、删除。 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import { TrustStore } from '../src/reviewed/trust.ts';
import { tempDir } from './helpers/pack.ts';

const pemOf = (): string =>
  generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
const KEY_A = pemOf();
const KEY_B = pemOf();

test('TrustStore：首次为新键，固定后信任，变键默认拒绝，显式重确认才替换', (t) => {
  const dir = tempDir('trust-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TrustStore(dir);
  assert.deepEqual(store.anchors(), {});
  assert.deepEqual(store.decide('pack-a', KEY_A), { kind: 'new' });

  assert.equal(store.pin('pack-a', KEY_A).ok, true);
  assert.deepEqual(store.decide('pack-a', KEY_A), { kind: 'trusted' });
  assert.deepEqual(store.anchors(), { 'pack-a': KEY_A });

  const refused = store.pin('pack-a', KEY_B);
  assert.equal(refused.ok, false);
  assert.match(refused.reason ?? '', /公钥变了/);
  assert.deepEqual(store.anchors(), { 'pack-a': KEY_A });

  // 畸形 PEM 不当成已固定的锚，也不能被固定。
  assert.equal(store.pin('pack-b', '-----BEGIN PUBLIC KEY-----\n!!!\n-----END PUBLIC KEY-----\n').ok, false);

  assert.equal(store.pin('pack-a', KEY_B, { replace: true }).ok, true);
  assert.deepEqual(store.decide('pack-a', KEY_B), { kind: 'trusted' });

  assert.deepEqual(store.remove('pack-a'), {});
  assert.deepEqual(store.decide('pack-a', KEY_A), { kind: 'new' });
  assert.equal(existsSync(store.path), true);
});

test('TrustStore：坏文件或非法公钥条目当作没有锚，不冒充已信任', (t) => {
  const dir = tempDir('trust-bad-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TrustStore(dir);
  mkdirSync(dirname(store.path), { recursive: true });
  writeFileSync(store.path, '{not json', 'utf8');
  assert.deepEqual(store.anchors(), {});
  writeFileSync(store.path, JSON.stringify({ a: 'plain-string', b: KEY_A }), 'utf8');
  assert.deepEqual(store.anchors(), { b: KEY_A });
});
