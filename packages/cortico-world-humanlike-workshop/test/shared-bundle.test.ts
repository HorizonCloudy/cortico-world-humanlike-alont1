/**
 * 共享 bundle（#29）：工坊的 `src/bundle.ts` 只是共享包的转出。
 * 同一个函数、同一份输入，壳与工坊得到同一结果；两边不会各有一份实现。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as shared from 'humanlike-playbook-schema';
import * as workshop from '../src/bundle.ts';
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts';
import { templateFiles } from '../src/templates.ts';

test('工坊 bundle 入口与共享包是同一批函数', () => {
  for (const name of [
    'buildBundle',
    'parseBundle',
    'verifyBundle',
    'bundleDigest',
    'bundleText',
    'normalizeBundleFiles',
  ] as const) {
    assert.equal(workshop[name], shared[name], name);
  }
});

test('同一份 bundle：工坊与共享包解析结果完全相同，坏包错误码也相同', () => {
  const files = templateFiles('minimal', 'tester');
  const validation = shared.validatePack(
    { files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  );
  assert.equal(validation.ok, true);
  if (!validation.ok) return;

  const bundle = workshop.buildBundle(files, validation.playbook, {
    author: 'tester',
    credits: ['HorizonCloudy', 'ALonT1', 'tester'],
  });
  const text = workshop.bundleText(bundle);

  const left = workshop.parseBundle(text);
  const right = shared.parseBundle(text);
  assert.deepEqual(left, right);
  assert.equal(left.ok, true);

  const tampered = text.replace('tester', 'someone-else');
  const leftBad = workshop.parseBundle(tampered);
  const rightBad = shared.parseBundle(tampered);
  assert.deepEqual(leftBad, rightBad);
  assert.equal(leftBad.ok, false);
  if (!leftBad.ok) assert.equal(leftBad.code, shared.BUNDLE_ERROR_CODES.HASH);
});
