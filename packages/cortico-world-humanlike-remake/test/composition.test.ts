import assert from 'node:assert/strict';
import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { RecordIntegrity } from '../src/integrity.ts';
import { readLegacyChoice } from '../src/packs/composition.ts';
import { tempDir } from './helpers/pack.ts';

test('兼容读档仍然拒绝通过目录链接读取数据目录外的文件', t => {
  const dataDir = tempDir('legacy-data-');
  const outside = tempDir('legacy-outside-');
  t.after(() => rmSync(dataDir, {recursive:true, force:true}));
  t.after(() => rmSync(outside, {recursive:true, force:true}));
  symlinkSync(outside, join(dataDir, 'linked'), 'junction');
  const integrity = new RecordIntegrity({key:Buffer.alloc(32, 7), source:'host-secret'});
  const result = readLegacyChoice({dataDir, compositionFile:'linked/legacy.json', integrity});
  assert.ok(result && 'error' in result);
  assert.match(result.error, /数据目录内/);
});
