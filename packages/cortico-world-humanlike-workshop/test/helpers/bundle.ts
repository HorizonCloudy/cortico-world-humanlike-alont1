/** 导出 / 导入测试共用夹具：导出目录、bundle JSON 读写、码点排序与目录树。 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Bundle } from '../../src/bundle.ts';
import { compareCodePoints } from '../../src/index.ts';

/** 工坊导出目录：<dataDir>/humanlike-workshop/exports。 */
export const exportsDir = (dataDir: string): string =>
  join(dataDir, 'humanlike-workshop', 'exports');

/** 深可变的 bundle 形状：测试要改字段，而生产类型全是 readonly。 */
type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;

/** format 放宽成 string：坏包测试要把它改成别的值。 */
export type JsonBundle = Omit<Mutable<Bundle>, 'format'> & { format: string };

export function readBundleFile(path: string): JsonBundle {
  return JSON.parse(readFileSync(path, 'utf8')) as JsonBundle;
}

export function writeBundleFile(path: string, bundle: unknown): void {
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
}

/** 测试排序与生产同口径：Unicode 码点，不是 UTF-16 码元。 */
export function sortFiles<T extends { path: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => compareCodePoints(a.path, b.path));
}

export interface Tree {
  readonly files: string[];
  readonly dirs: string[];
}

/** 目录下全部文件与目录的相对路径（/ 分隔），用于断言「只写了哪些东西」。 */
export function walkTree(dir: string, prefix = ''): Tree {
  if (!existsSync(dir)) return { files: [], dirs: [] };
  const files: string[] = [];
  const dirs: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    compareCodePoints(a.name, b.name),
  );
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      dirs.push(rel);
      const nested = walkTree(full, rel);
      files.push(...nested.files);
      dirs.push(...nested.dirs);
    } else {
      files.push(rel);
    }
  }
  return { files, dirs };
}
