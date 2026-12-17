/** 壳内共用的小判定与排序，不依赖宿主与共享包。 */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 按 Unicode 码点比较字符串：排序结果不随 locale 变化。
 * 路径、工具 id、权限名的排序都用这一份，不用 localeCompare（不同机器可能不同）。
 */
export function compareCodePoints(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/** 排序比较器的便捷包装：`[...values].sort(byCodePoints)`。 */
export const byCodePoints = (a: string, b: string): number => compareCodePoints(a, b);
