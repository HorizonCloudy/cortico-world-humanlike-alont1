/**
 * 包根元信息（author / credits / license / homepage）的读写。
 *
 * 为什么工坊自己读：共享 Playbook 类型不声明这些字段，校验器也忽略未知根字段；
 * 工坊只在本地读根清单，不改共享类型（#29）。
 *
 * 读取与共享校验器用同一个 `yaml` 解析器（与 humanlike-playbook-schema 声明的同一
 * 依赖与版本范围），不再维护一份手写 YAML 子集：嵌套映射、锚点、别名、多文档的
 * 行为都与共享口径一致。只取根清单顶层的四个字段：字符串或字符串数组以外的写法
 * （嵌套映射、数字、布尔、别名解析成非字符串等）一律当作「未声明」，不猜、不编造。
 * `...` 之后的字段属于下一份文档：第一份文档没声明的键会到后续文档里补，让旧版
 * 写入器追加在文档结束符之后的元信息仍能读回。
 *
 * 写入只替换 author 与 credits 两个键（缺就插在第一个文档结束符之前，或追加到末尾），
 * 其余字节原样保留：逐行保留各自的换行符（混合 CRLF / LF 不被统一），也不改变
 * 「末尾有没有换行」。写入结果可被本文件的读取器逐字读回（幂等）。
 */
import { parseAllDocuments } from 'yaml';
import type { PackFile } from 'humanlike-playbook-schema';

/** 包根清单的固定文件名。共享常量 ROOT_FILE 没有从公共入口导出，工坊只在这一点定义。 */
export const ROOT_FILE_PATH = 'playbook.yaml';

/** 元信息字段：author / credits 允许单个字符串或字符串数组，license / homepage 只认字符串。 */
export type PackMetaField = string | readonly string[];

export interface PackMeta {
  readonly author?: PackMetaField;
  readonly credits?: PackMetaField;
  readonly license?: string;
  readonly homepage?: string;
}

type MutablePackMeta = { -readonly [K in keyof PackMeta]: PackMeta[K] };

/** 字段的取值种类：text 只认非空字符串，text-or-list 还认非空字符串数组。 */
export type PackMetaValueKind = 'text' | 'text-or-list';

export interface PackMetaFieldSpec {
  readonly key: keyof PackMeta;
  readonly kind: PackMetaValueKind;
  /** 回执里显示的中文名。 */
  readonly label: string;
}

/**
 * 元信息字段的唯一描述表：读取、写入、摘要、规范形状与 bundle 校验都从这张表出发，
 * 顺序也是规范键序（author、credits、homepage、license）。
 */
export const PACK_META_FIELDS: readonly PackMetaFieldSpec[] = [
  { key: 'author', kind: 'text-or-list', label: '包作者' },
  { key: 'credits', kind: 'text-or-list', label: '致谢' },
  { key: 'homepage', kind: 'text', label: '主页' },
  { key: 'license', kind: 'text', label: '许可' },
];

/** 由字段表派生的键集合：bundle 校验未知键时用，不再另写一份。 */
export const PACK_META_KEYS: readonly (keyof PackMeta)[] = PACK_META_FIELDS.map(
  (field) => field.key,
);

/** 工坊产出包的固定致谢：重制者 / 工坊作者在前，原「人味」作者在后。 */
export const FIXED_CREDITS: readonly string[] = ['HorizonCloudy', 'ALonT1'];

/* ── 值的归一与展示 ─────────────────────────────────────────────── */

/** 单值或数组统一成去空白、去空串的字符串数组（保留原顺序与重复项）。 */
export function listOf(value: PackMetaField | undefined): string[] {
  if (value === undefined) return [];
  const list = typeof value === 'string' ? [value] : [...value];
  return list.map((item) => item.trim()).filter((item) => item !== '');
}

/** 比较用的归一形状：author / credits 变数组，license / homepage 去空白。 */
export interface NormalizedPackMeta {
  readonly author: string[];
  readonly credits: string[];
  readonly license?: string;
  readonly homepage?: string;
}

export function normalizePackMeta(meta: PackMeta): NormalizedPackMeta {
  const license = meta.license?.trim();
  const homepage = meta.homepage?.trim();
  return {
    author: listOf(meta.author),
    credits: listOf(meta.credits),
    ...(license === undefined || license === '' ? {} : { license }),
    ...(homepage === undefined || homepage === '' ? {} : { homepage }),
  };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
};

/**
 * 两份元信息是否等价。
 * author 按归一后的顺序逐项比较；credits 是按集合比较（致谢的顺序不影响含义）；
 * license / homepage 去空白后比较。
 */
export function samePackMeta(a: PackMeta, b: PackMeta): boolean {
  const left = normalizePackMeta(a);
  const right = normalizePackMeta(b);
  return (
    sameList(left.author, right.author) &&
    sameSet(left.credits, right.credits) &&
    left.license === right.license &&
    left.homepage === right.homepage
  );
}

/** 回执里的一行人话；没有声明的字段直接不出现，不写「未知」。字段顺序来自字段表。 */
export function formatPackMeta(meta: PackMeta): string {
  const parts: string[] = [];
  for (const field of PACK_META_FIELDS) {
    const value = meta[field.key];
    if (value === undefined) continue;
    if (field.kind === 'text') {
      const text = typeof value === 'string' ? value.trim() : '';
      if (text !== '') parts.push(`${field.label}：${text}`);
      continue;
    }
    const list = listOf(Array.isArray(value) ? value : typeof value === 'string' ? value : undefined);
    if (list.length > 0) parts.push(`${field.label}：${list.join('、')}`);
  }
  return parts.join('；');
}

/**
 * 产出包的 credits：固定 [HorizonCloudy, ALonT1] 在前，再按顺序叠加源包的
 * author 与 credits，去重保序。
 *
 * - 源包的 author 与当前制作者相同就不再加一次：author 字段已经写了它，
 *   这样「导出 → 导入 → 再导出」的 credits 保持稳定。
 * - 源包的 credits 只去重、不删除：第三方包明确致谢了当前制作者时也原样保留。
 */
export function mergeCredits(author: string, source: PackMeta): string[] {
  const self = author.trim();
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string, skipSelf: boolean): void => {
    const value = raw.trim();
    if (value === '') return;
    if (skipSelf && value === self) return;
    if (seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const fixed of FIXED_CREDITS) push(fixed, false);
  for (const item of listOf(source.author)) push(item, true);
  for (const item of listOf(source.credits)) push(item, false);
  return out;
}

/* ── 规范形状与摘要文本 ────────────────────────────────────────── */

/** 只在有值时保留键，并按字段表的规范键序重建：写文件与摘要都走这一份。 */
export function canonicalPackMeta(meta: PackMeta): PackMeta {
  const out: MutablePackMeta = {};
  for (const field of PACK_META_FIELDS) {
    const value = meta[field.key];
    if (value !== undefined) Object.assign(out, { [field.key]: value });
  }
  return out;
}

/** packMeta 的固定键序文本：同一份元信息永远同一段序列化结果。 */
export function packMetaDigestText(meta: PackMeta): string {
  const parts: string[] = [];
  for (const field of PACK_META_FIELDS) {
    const value = meta[field.key];
    if (value === undefined) continue;
    parts.push(`${JSON.stringify(field.key)}:${JSON.stringify(value)}`);
  }
  return `{${parts.join(',')}}`;
}

/** bundle 里 packMeta 的逐项校验；合法返回 undefined，否则返回带字段名的原因。 */
export function packMetaProblem(key: keyof PackMeta, value: unknown): string | undefined {
  const spec = PACK_META_FIELDS.find((field) => field.key === key);
  if (spec === undefined) return `packMeta 有未知字段：${String(key)}`;
  if (spec.kind === 'text') {
    return typeof value === 'string' && value.trim() !== ''
      ? undefined
      : `packMeta.${key} 必须是非空字符串`;
  }
  if (typeof value === 'string') {
    return value.trim() === '' ? `packMeta.${key} 不能是空字符串` : undefined;
  }
  if (!Array.isArray(value) || value.length === 0) {
    return `packMeta.${key} 必须是非空字符串数组`;
  }
  return value.every((item) => typeof item === 'string' && item.trim() !== '')
    ? undefined
    : `packMeta.${key} 的每一项都必须是非空字符串`;
}

/* ── 读取 ──────────────────────────────────────────────────────── */

/** 把一个已解析的 YAML 值收敛成元信息字段；读不懂就是 undefined（当作未声明）。 */
function parseMetaValue(key: keyof PackMeta, raw: unknown): PackMetaField | undefined {
  if (raw === undefined || raw === null) return undefined;
  const spec = PACK_META_FIELDS.find((field) => field.key === key);
  if (spec === undefined) return undefined;
  if (spec.kind === 'text') {
    return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
  }
  if (typeof raw === 'string') return raw.trim() === '' ? undefined : raw;
  if (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every((item) => typeof item === 'string' && item.trim() !== '')
  ) {
    return [...raw] as string[];
  }
  return undefined;
}

/**
 * 读包根清单里的元信息；没有根文件或没声明就是空对象。
 * 每一份文档都看：第一份文档已声明的键优先，后续文档只补缺失的键。
 */
export function readPackMeta(files: readonly PackFile[]): PackMeta {
  const root = files.find((file) => file.path === ROOT_FILE_PATH);
  if (root === undefined) return {};
  let documents;
  try {
    documents = parseAllDocuments(root.text);
  } catch {
    return {};
  }
  const meta: MutablePackMeta = {};
  for (const document of documents) {
    let value: unknown;
    try {
      value = document.toJS();
    } catch {
      continue;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    for (const field of PACK_META_FIELDS) {
      if (Object.hasOwn(meta, field.key)) continue;
      const parsed = parseMetaValue(field.key, record[field.key]);
      if (parsed !== undefined) Object.assign(meta, { [field.key]: parsed });
    }
  }
  return meta;
}

/* ── 写入 ──────────────────────────────────────────────────────── */

export interface PackMetaWrite {
  readonly author: string;
  readonly credits: readonly string[];
}

export type PackMetaWriteResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly reason: string };

const RESERVED_SCALAR = /^(true|false|null|yes|no|on|off|y|n|~)$/i;
const PLAIN_SAFE = /^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9 ._@/+\-\u0080-\uFFFF]*$/;

/** 能安全写成普通标量就原样写，否则用双引号（JSON 转义是合法 YAML 双引号转义）。 */
export function yamlScalar(value: string): string {
  const plain =
    PLAIN_SAFE.test(value) &&
    !RESERVED_SCALAR.test(value) &&
    !value.endsWith(' ') &&
    !value.endsWith(':') &&
    !value.includes(': ') &&
    !value.includes(' #');
  return plain ? value : JSON.stringify(value);
}

/**
 * author / credits 的 YAML 块（author 在前）。模板与导出共用：
 * author 为空时留一个带说明的空键（导出前必须填），credits 为空时写 `credits: []`。
 */
export function renderMetaBlock(write: PackMetaWrite): string[] {
  const author = write.author.trim();
  const lines = [
    author === ''
      ? 'author: "" # 你的 GitHub / FFA handle；导出前必须填写'
      : `author: ${yamlScalar(author)}`,
  ];
  if (write.credits.length === 0) {
    lines.push('credits: []');
  } else {
    lines.push('credits:', ...write.credits.map((credit) => `  - ${yamlScalar(credit)}`));
  }
  return lines;
}

interface TextLine {
  readonly text: string;
  readonly eol: string;
}

/** 按 `\n` 切行但保留每一行自己的结尾（`\r\n` 或 `\n`；最后一行可能没有结尾）。 */
function splitLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue;
    const crlf = index > start && text[index - 1] === '\r';
    const end = crlf ? index - 1 : index;
    lines.push({ text: text.slice(start, end), eol: crlf ? '\r\n' : '\n' });
    start = index + 1;
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: '' });
  return lines;
}

const joinLines = (lines: readonly TextLine[]): string =>
  lines.map((line) => line.text + line.eol).join('');

/** 文件里第一个出现的换行符；没有换行时用 `\n`。新增行跟随它。 */
function dominantEol(lines: readonly TextLine[]): string {
  return lines.find((line) => line.eol !== '')?.eol ?? '\n';
}

const TOP_KEY = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]|$)/;

interface FieldSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * 顶层字段的行区间：从键行到下一个顶层键之前，去掉尾部的空行、顶格注释与文档标记。
 * 只读第一份文档：`...` 之后是另一份文档。
 */
function fieldSpans(lines: readonly TextLine[]): Map<string, FieldSpan> {
  const keys: Array<{ key: string; index: number }> = [];
  for (const [index, line] of lines.entries()) {
    const trimmed = line.text.trim();
    const indent = line.text.length - line.text.trimStart().length;
    if (indent === 0 && (trimmed === '---' || trimmed === '...')) {
      if (keys.length > 0) break;
      continue;
    }
    if (indent !== 0) continue;
    const match = TOP_KEY.exec(line.text);
    if (match !== null) keys.push({ key: match[1] ?? '', index });
  }

  const spans = new Map<string, FieldSpan>();
  for (const [position, entry] of keys.entries()) {
    let end = keys[position + 1]?.index ?? lines.length;
    while (end > entry.index + 1) {
      const line = lines[end - 1];
      const trimmed = line.text.trim();
      const indent = line.text.length - line.text.trimStart().length;
      if (
        trimmed === '' ||
        (indent === 0 && trimmed.startsWith('#')) ||
        (indent === 0 && (trimmed === '...' || trimmed === '---'))
      ) {
        end -= 1;
        continue;
      }
      break;
    }
    spans.set(entry.key, { start: entry.index, end });
  }
  return spans;
}

/** 第一份文档的结束标记（顶格 `...`）所在行；没有就是 undefined。 */
function documentEnd(lines: readonly TextLine[]): number | undefined {
  for (const [index, line] of lines.entries()) {
    if (line.text.trim() === '...' && line.text.trimStart().length === line.text.length) {
      return index;
    }
  }
  return undefined;
}

/**
 * 替换一个顶层字段；不存在就插在第一个 `...` 之前，或追加到末尾。
 * 不动其它行的换行符，也不改变文件末尾有没有换行。
 */
function setField(lines: TextLine[], key: string, block: readonly string[]): TextLine[] {
  if (block.length === 0) return lines;
  const span = fieldSpans(lines).get(key);
  if (span !== undefined) {
    const first = lines[span.start];
    const last = lines[span.end - 1];
    const eol = first !== undefined && first.eol !== '' ? first.eol : dominantEol(lines);
    const lastEol = last?.eol ?? '';
    const replacement = block.map((text, index) => ({
      text,
      eol: index === block.length - 1 ? lastEol : eol,
    }));
    return [...lines.slice(0, span.start), ...replacement, ...lines.slice(span.end)];
  }

  const eol = dominantEol(lines);
  const insertion = documentEnd(lines);
  if (insertion !== undefined) {
    // 插在 `...` 之前：块内每一行都要有自己的换行，`...` 才能自占一行。
    const blockEol = lines[insertion]?.eol !== '' ? (lines[insertion]?.eol ?? eol) : eol;
    const added = block.map((text) => ({ text, eol: blockEol }));
    return [...lines.slice(0, insertion), ...added, ...lines.slice(insertion)];
  }

  // 追加到末尾：原文件没有结尾换行时，先给最后一行补分隔符，再让新增块的最后一行保持无换行。
  const result = [...lines];
  const last = result[result.length - 1];
  const endsWithNewline = last !== undefined && last.eol !== '';
  if (last !== undefined && last.eol === '') result[result.length - 1] = { ...last, eol };
  const lastEol = endsWithNewline ? eol : '';
  const added = block.map((text, index) => ({
    text,
    eol: index === block.length - 1 ? lastEol : eol,
  }));
  return [...result, ...added];
}

/**
 * 把 author / credits 写进包根清单，其它内容逐字节保留。
 * 混合换行与「末尾没有换行」都按原文件保持；写入结果可被 readPackMeta 逐字读回。
 */
export function writePackMeta(files: readonly PackFile[], write: PackMetaWrite): PackMetaWriteResult {
  const index = files.findIndex((file) => file.path === ROOT_FILE_PATH);
  if (index === -1) return { ok: false, reason: `包里没有 ${ROOT_FILE_PATH}，无法写作者信息` };
  const root = files[index];

  const rendered = renderMetaBlock(write);
  const authorLine = rendered.slice(0, 1);
  const creditsLines = rendered.slice(1);
  let lines = splitLines(root.text);
  lines = setField(lines, 'author', authorLine);
  lines = setField(lines, 'credits', creditsLines);

  const next = [...files];
  next[index] = { path: root.path, text: joinLines(lines) };
  return { ok: true, files: next };
}
