/**
 * 受审代码入口：路径守卫、类型拒绝、哈希复核与模块图守卫。
 *
 * 契约硬约束五：
 * - realpath 前缀守卫只许包目录；
 * - 拒符号链接越界（入口本身也不接受符号链接）；
 * - 拒二进制/程序；
 * - 模块解析不得经 node_modules 逃出包目录：静态 import/export/require 的说明符
 *   只接受 node: 内建与解析后仍在包目录内的相对路径；裸包名、data:/http: 一律拒绝；
 * - 每次 import 前复核哈希；
 * - 不把 ctx.secret 值或 process.env 传给包代码；
 * - 失败 fail-closed。
 *
 * 这是外层守卫，不是沙箱：真正的隔离级别见 isolation.ts。
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { classifyFile, normalizePath } from 'humanlike-playbook-schema';
import type { FileKind } from 'humanlike-playbook-schema';
import { isInsideRoot, realOrUndefined } from '../loader.ts';

export interface ResolvedEntry {
  /** 真实绝对路径（realpath 后）。 */
  readonly path: string;
  /** 包内相对路径（归一化）。 */
  readonly rel: string;
  readonly sha256: string;
  readonly kind: FileKind;
}

export type EntryResult =
  | { readonly ok: true; readonly entry: ResolvedEntry }
  | { readonly ok: false; readonly reason: string };

const sha256OfBytes = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * 解析一个受审入口：
 * - rel 必须是安全相对路径；
 * - 包目录与目标都 realpath，目标必须落在包目录内；
 * - 入口本身不能是符号链接，必须是普通文件；
 * - 只接受 code（.js/.mjs）或 script；二进制/程序/UI/数据都拒绝；
 * - 期望哈希给了就必须一致。
 */
export function resolveReviewedEntry(
  packDir: string,
  rel: string,
  expected: { readonly sha256?: string; readonly kind?: FileKind } = {},
): EntryResult {
  const normalized = normalizePath(rel);
  if (!normalized.ok) return { ok: false, reason: normalized.message };

  const packReal = realOrUndefined(packDir);
  if (packReal === undefined) return { ok: false, reason: `包目录不存在：${packDir}` };
  if (!statSync(packReal).isDirectory()) return { ok: false, reason: `不是包目录：${packDir}` };

  const target = join(packReal, normalized.path);
  let stats;
  try {
    stats = lstatSync(target);
  } catch {
    return { ok: false, reason: `代码入口不存在：${normalized.path}` };
  }
  if (stats.isSymbolicLink()) {
    return { ok: false, reason: `代码入口不能是符号链接：${normalized.path}` };
  }
  const real = realpathSync(target);
  if (!isInsideRoot(packReal, real)) {
    return { ok: false, reason: `代码入口越出包目录，拒绝：${normalized.path}` };
  }
  if (!statSync(real).isFile()) {
    return { ok: false, reason: `代码入口必须是普通文件：${normalized.path}` };
  }

  const bytes = readFileSync(real);
  const text = bytes.toString('utf8');
  const kind = classifyFile(normalized.path, text);
  if (kind !== 'code' && kind !== 'script') {
    return {
      ok: false,
      reason: `受审入口只能是代码或脚本，${normalized.path} 是 ${kind}${kind === 'binary' ? '（二进制/程序拒绝）' : ''}`,
    };
  }
  if (expected.kind !== undefined && expected.kind !== kind) {
    return { ok: false, reason: `入口类型是 ${kind}，清单声明的是 ${expected.kind}` };
  }
  const sha256 = sha256OfBytes(bytes);
  if (expected.sha256 !== undefined && expected.sha256 !== sha256) {
    return { ok: false, reason: `入口哈希不符：清单 ${expected.sha256}，实际 ${sha256}` };
  }
  return { ok: true, entry: { path: real, rel: normalized.path, sha256, kind } };
}

/**
 * 每次 import 前的哈希复核：读当前字节重算，与解析时的值比较。
 * 返回错误原因即拒绝（不做「先加载再核对」）。
 */
export function recheckEntry(entry: ResolvedEntry): string | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(entry.path);
  } catch (error) {
    return `复核时读不到代码入口：${error instanceof Error ? error.message : String(error)}`;
  }
  const sha256 = sha256OfBytes(bytes);
  if (sha256 !== entry.sha256) {
    return `代码入口在审查后被改过（${entry.rel}）：清单 ${entry.sha256}，现在 ${sha256}。拒绝加载。`;
  }
  return undefined;
}

/** 静态模块说明符：from '…'、import('…')、require('…')、副作用 import '…'。 */
export function importSpecifiersOf(source: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1];
      if (spec !== undefined && !specs.includes(spec)) specs.push(spec);
    }
  }
  return specs;
}

const candidatesOf = (base: string): string[] => [
  base,
  `${base}.mjs`,
  `${base}.js`,
  join(base, 'index.mjs'),
  join(base, 'index.js'),
];

/** 模块图里的一个文件：真实绝对路径 + 包内相对路径（/ 分隔，与清单同形）。 */
export interface ModuleGraphFile {
  readonly real: string;
  readonly rel: string;
}

export type ModuleGraphResult =
  | { readonly ok: true; readonly files: readonly ModuleGraphFile[] }
  | { readonly ok: false; readonly reason: string };

/**
 * 模块图守卫：从入口开始逐个检查静态说明符，并收集整张图的文件。
 * - node: 内建放行（它不是包外文件）；
 * - 相对/绝对说明符：解析后必须在包目录内，递归检查；
 * - 裸包名（会走 node_modules）、data:/http:/file: 等 URL 一律拒绝。
 * 返回第一个问题；没有问题返回图内全部文件（入口在第一个）。
 */
export function walkModuleGraph(entry: ResolvedEntry, packDir: string): ModuleGraphResult {
  const packReal = realOrUndefined(packDir);
  if (packReal === undefined) return { ok: false, reason: `包目录不存在：${packDir}` };
  const visited = new Set<string>();
  const files: ModuleGraphFile[] = [];
  const queue: string[] = [entry.path];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    const real = realOrUndefined(current);
    if (real === undefined || visited.has(real)) continue;
    visited.add(real);
    if (!isInsideRoot(packReal, real)) {
      return { ok: false, reason: `模块解析越出包目录：${current}` };
    }
    files.push({ real, rel: relative(packReal, real).split(sep).join('/') });

    let source: string;
    try {
      source = readFileSync(real, 'utf8');
    } catch {
      return { ok: false, reason: `读不到模块：${current}` };
    }
    for (const spec of importSpecifiersOf(source)) {
      if (spec.startsWith('node:')) continue;
      const isRelative = spec.startsWith('./') || spec.startsWith('../');
      if (!isRelative && !isAbsolute(spec)) {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) {
          return {
            ok: false,
            reason: `模块说明符用了 URL 协议（${spec}）：只允许包内相对路径与 node: 内建`,
          };
        }
        return {
          ok: false,
          reason: `模块说明符 ${spec} 是裸包名：会经 node_modules 解析，可能逃出包目录，拒绝`,
        };
      }
      const base = isAbsolute(spec) ? spec : resolve(dirname(real), spec);
      const found = candidatesOf(base).find((candidate) => realOrUndefined(candidate) !== undefined);
      if (found === undefined) {
        return { ok: false, reason: `模块说明符解析不到文件：${spec}（来自 ${current}）` };
      }
      const foundReal = realpathSync(found);
      if (!isInsideRoot(packReal, foundReal)) {
        return { ok: false, reason: `模块解析越出包目录：${spec} → ${foundReal}` };
      }
      queue.push(foundReal);
    }
  }
  return { ok: true, files };
}

/** 只要结论的旧入口：图守卫的第一个问题，或 undefined。 */
export function moduleGraphProblem(entry: ResolvedEntry, packDir: string): string | undefined {
  const walked = walkModuleGraph(entry, packDir);
  return walked.ok ? undefined : walked.reason;
}

/**
 * 只读上下文：深拷贝并冻结面板值。
 * 只有 `panel` 一个键——没有 env、secret、宿主对象、文件或网络端口。
 * 非 JSON 原始值（函数、符号等）一律丢弃，不把宿主对象带进包代码。
 */
export function reviewedContext(
  panel: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  const copy = (value: unknown): unknown => {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (Array.isArray(value)) return Object.freeze(value.map(copy));
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const copied = copy(item);
        // 函数、符号等宿主对象直接丢弃，不留下值为 undefined 的键。
        if (copied !== undefined) out[key] = copied;
      }
      return Object.freeze(out);
    }
    return undefined;
  };
  return Object.freeze({ panel: copy(panel) });
}
