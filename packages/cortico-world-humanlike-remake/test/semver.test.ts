/**
 * 包版本比较：严格按 semver 2.0.0 优先级，不比构建元数据。
 * 这些用例钉住旧的「按字典序 / parseInt||0」实现会弄错的几类。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareSemver, isSemver, parseSemver } from '../src/index.ts';

const ordered = (a: string, b: string): void => {
  assert.equal(compareSemver(a, b), -1, `${a} < ${b}`);
  assert.equal(compareSemver(b, a), 1, `${b} > ${a}`);
};

test('主版本：逐段按数值比较', () => {
  ordered('1.0.0', '1.0.1');
  ordered('1.0.0', '1.1.0');
  ordered('1.9.9', '2.0.0');
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
});

test('预发布小于正式版，且按规范逐段比较', () => {
  ordered('1.0.0-alpha', '1.0.0');
  ordered('1.0.0-alpha', '1.0.0-alpha.1');
  ordered('1.0.0-alpha.1', '1.0.0-alpha.beta');
  ordered('1.0.0-alpha.beta', '1.0.0-beta');
  ordered('1.0.0-beta', '1.0.0-beta.2');
  ordered('1.0.0-beta.2', '1.0.0-beta.11');
  ordered('1.0.0-beta.11', '1.0.0-rc.1');
  ordered('1.0.0-rc.1', '1.0.0');
});

test('数字段按数值而不是字典序：2 < 10', () => {
  ordered('1.0.0-2', '1.0.0-10');
});

test('数字段小于字母段', () => {
  ordered('1.0.0-1', '1.0.0-alpha');
  ordered('1.0.0-alpha.1', '1.0.0-alpha.beta');
});

test('构建元数据不参与优先级', () => {
  assert.equal(compareSemver('1.0.0+build.1', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0-rc.1+sha.1', '1.0.0-rc.1'), 0);
});

test('坏输入抛错，而不是悄悄当成 0', () => {
  assert.throws(() => compareSemver('1.x.0', '1.0.0'), /不是合法 semver/);
  assert.throws(() => compareSemver('1.0', '1.0.0'), /不是合法 semver/);
});

test('isSemver 与 parseSemver 只认完整版本', () => {
  assert.equal(isSemver('0.1.0'), true);
  assert.equal(isSemver('1.0.0-rc.1+build'), true);
  assert.equal(isSemver('1.0'), false);
  assert.equal(isSemver('v1.0.0'), false);
  assert.equal(isSemver(1), false);
  assert.deepEqual(parseSemver('1.2.3-rc.4+sha'), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ['rc', '4'],
  });
});
