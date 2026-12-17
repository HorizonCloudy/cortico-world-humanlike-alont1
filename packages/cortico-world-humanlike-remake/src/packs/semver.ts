/**
 * 包版本比较：严格按 semver 2.0.0 的优先级规则，不实现范围语法。
 *
 * 只比较优先级，不比构建元数据（`+build` 不参与）。预发布按规范：
 * - 有预发布 < 无预发布；
 * - 逐段比较：数字段按数值，字母段按 ASCII，数字段 < 字母段；
 * - 前缀相同时段数少的更小。
 *
 * 共享包只导出 SEMVER_PATTERN 之外的校验入口；版本形状已由共享校验器保证，
 * 这里自己也解析一遍，坏输入直接抛错而不是悄悄当成 0（旧的 parseInt||0 会把
 * 「1.x.0」当成「1.0.0」）。
 */

export interface SemverParts {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

/** 与共享校验器的 SEMVER_PATTERN 同形；共享包未从入口导出该常量。 */
export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isSemver(value: unknown): value is string {
  return typeof value === 'string' && SEMVER_PATTERN.test(value);
}

export function parseSemver(value: string): SemverParts | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    value,
  );
  if (match === null) return undefined;
  const [, major, minor, patch, prerelease] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease === undefined ? [] : prerelease.split('.'),
  };
}

const NUMERIC = /^(0|[1-9]\d*)$/;

/** 一段预发布标识的比较：数字段按数值、字母段按 ASCII、数字段 < 字母段。 */
function compareIdentifier(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a);
  const bNumeric = NUMERIC.test(b);
  if (aNumeric && bNumeric) {
    const left = Number(a);
    const right = Number(b);
    return left === right ? 0 : left < right ? -1 : 1;
  }
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** 按 semver 优先级比较：a < b 返回 -1，相等 0，a > b 返回 1。 */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left === undefined) throw new Error(`不是合法 semver：${JSON.stringify(a)}`);
  if (right === undefined) throw new Error(`不是合法 semver：${JSON.stringify(b)}`);

  for (const field of ['major', 'minor', 'patch'] as const) {
    const diff = left[field] - right[field];
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }

  // 有预发布的小于没有预发布的正式版。
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const length = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const diff = compareIdentifier(left.prerelease[index] ?? '', right.prerelease[index] ?? '');
    if (diff !== 0) return diff;
  }
  if (left.prerelease.length === right.prerelease.length) return 0;
  return left.prerelease.length < right.prerelease.length ? -1 : 1;
}
