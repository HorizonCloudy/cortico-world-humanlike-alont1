/**
 * 受审代码入口：路径守卫、类型拒绝、哈希复核与模块图守卫。
 *
 * 契约硬约束五：
 * - realpath 前缀守卫只许包目录；
 * - 拒符号链接越界（入口本身也不接受符号链接）；
 * - 拒二进制/程序；
 * - 模块解析不得经 node_modules 逃出包目录：静态 import/export/require 的说明符
 *   只接受 node: 内建与解析后仍在包目录内的相对路径；裸包名、data:/http: 一律拒绝；
 * - 每次运行前复核整张模块图的哈希（不是每次 import）；
 * - 不把 ctx.secret 值或 process.env 传给包代码；
 * - 失败 fail-closed。
 *
 * 这是外层守卫，不是沙箱：真正的隔离级别见 isolation.ts。
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { classifyFile, normalizePath } from 'humanlike-playbook-schema';
import type { FileKind, ReviewedContext, ReviewedToolContext } from 'humanlike-playbook-schema';
import { isInsideRoot, realOrUndefined } from '../loader.ts';

export interface ResolvedEntry {
  /** 真实绝对路径（realpath 后）。 */
  readonly path: string;
  /** 包内相对路径（归一化）。 */
  readonly rel: string;
  readonly sha256: string;
  readonly kind: FileKind;
}

type EntryResult =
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

/** 词法记号：只区分标识符、字符串与标点；字符串的值不含引号。 */
interface SourceToken {
  readonly kind: 'ident' | 'string' | 'punct';
  readonly value: string;
}

/** 正则字面量前的上一个记号：这些情况下 `/` 是正则开头，不是除号。 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'else',
  'do',
  'yield',
  'await',
]);

const REGEX_PRECEDING_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '=>']);

/**
 * 源码词法扫描：先剥注释与字符串，再做 import 匹配。
 * - 行注释、块注释跳过；
 * - '…' 与 "…" 只留内容；模板字面量的文本跳过，`${…}` 里的代码照常扫描；
 * - 正则字面量按前一个记号判定（启发式），整段跳过，避免里面的引号/花括号打乱状态。
 * 这是守卫，不是解析器：认不出的写法宁可少收说明符，也不把注释/字符串里的字样当成 import。
 */
function tokensOf(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const modes: Array<'code' | 'template'> = ['code'];
  let braceDepth = 0;
  let i = 0;
  const n = source.length;
  const lastSignificant = (): SourceToken | undefined => tokens[tokens.length - 1];
  const regexAllowed = (): boolean => {
    const previous = lastSignificant();
    if (previous === undefined) return true;
    if (previous.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(previous.value);
    return previous.kind === 'punct' && REGEX_PRECEDING_PUNCT.has(previous.value);
  };
  while (i < n) {
    const mode = modes[modes.length - 1];
    const ch = source[i] as string;
    if (mode === 'template') {
      if (ch === '\\') i += 2;
      else if (ch === '`') {
        modes.pop();
        i += 1;
      } else if (ch === '$' && source[i + 1] === '{') {
        modes.push('code');
        braceDepth = 0;
        i += 2;
      } else i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let value = '';
      i += 1;
      while (i < n) {
        const current = source[i] as string;
        if (current === '\\') {
          value += source[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (ch === '`') {
      modes.push('template');
      i += 1;
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      // 正则字面量：跳过字符类里的 /，再跳过 flags。
      i += 1;
      let inClass = false;
      while (i < n) {
        const current = source[i] as string;
        if (current === '\\') {
          i += 2;
          continue;
        }
        if (current === '[') inClass = true;
        else if (current === ']') inClass = false;
        else if (current === '/' && !inClass) {
          i += 1;
          break;
        } else if (current === '\n') break;
        i += 1;
      }
      while (i < n && /[a-z]/i.test(source[i] as string)) i += 1;
      tokens.push({ kind: 'punct', value: 'regex' });
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth === 0 && modes.length > 1) {
        modes.pop();
        i += 1;
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let word = '';
      while (i < n && /[A-Za-z0-9_$]/.test(source[i] as string)) {
        word += source[i];
        i += 1;
      }
      tokens.push({ kind: 'ident', value: word });
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

/**
 * 静态模块说明符：from '…'、import('…')、require('…')、副作用 import '…'。
 * 先做词法扫描（剥注释与字符串内容），所以 import 与说明符之间夹着注释也收得到，
 * 而注释或普通字符串里的 from '…' 不会被误当成 import。
 */
export function importSpecifiersOf(source: string): string[] {
  const tokens = tokensOf(source);
  const specs: string[] = [];
  const add = (spec: string): void => {
    if (!specs.includes(spec)) specs.push(spec);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as SourceToken;
    if (token.kind !== 'ident') continue;
    const next = tokens[index + 1];
    if (token.value === 'from') {
      if (next?.kind === 'string') add(next.value);
      continue;
    }
    if (token.value !== 'import' && token.value !== 'require') continue;
    if (next?.kind === 'string' && token.value === 'import') {
      add(next.value); // 副作用 import '…'
      continue;
    }
    if (
      next?.kind === 'punct' &&
      next.value === '(' &&
      tokens[index + 2]?.kind === 'string' &&
      tokens[index + 3]?.kind === 'punct' &&
      tokens[index + 3]?.value === ')'
    ) {
      add((tokens[index + 2] as SourceToken).value);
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
interface ModuleGraphFile {
  readonly real: string;
  readonly rel: string;
}

type ModuleGraphResult =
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

/**
 * 只读上下文：深拷贝并冻结面板值。
 * 启用时那一次运行只有 `panel`；给了 call 就是工具调用，多 `tool` 与 `args`。
 * `credential`（#124）是凭据字段的独立键（另走「凭据」字段，不混进 panel）：
 * 只给声明它的模块，B 级授权由壳在启动前核对，未授权时不传。
 * 任何形状都没有 env、secret、宿主对象、文件或网络端口。
 * 非 JSON 原始值（函数、符号等）一律丢弃，不把宿主对象带进包代码。
 */
export function reviewedContext(
  panel: Readonly<Record<string, unknown>> = {},
  call?: {
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
    /** runState 绑定时的只读当前值；给了才在 context 上带 state 键。 */
    readonly state?: { readonly value: unknown };
    /** 凭据键 → 明文（#124）；只含声明模块的凭据，深冻结后经 context.credential 交付。 */
    readonly credential?: Readonly<Record<string, unknown>>;
  },
): ReviewedContext | ReviewedToolContext | { panel: Readonly<Record<string, unknown>>; tool: string; args: Readonly<Record<string, unknown>>; credential: Readonly<Record<string, unknown>>; state: { readonly value: unknown } } {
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
  const base = Object.freeze({ panel: copy(panel) as Readonly<Record<string, unknown>> });
  if (call === undefined) return base;
  const credential = call.credential === undefined ? {} : (copy(call.credential) as Readonly<Record<string, unknown>>);
  const withCredential = Object.keys(credential).length > 0 ? { credential } : {};
  if (call.state !== undefined) {
    return Object.freeze({
      ...base,
      ...withCredential,
      tool: call.tool,
      args: copy(call.args) as Readonly<Record<string, unknown>>,
      state: Object.freeze({ value: copy(call.state.value) }),
    });
  }
  return Object.freeze({
    ...base,
    ...withCredential,
    tool: call.tool,
    args: copy(call.args) as Readonly<Record<string, unknown>>,
  });
}
