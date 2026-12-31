/**
 * 包根元信息（author / credits / license / homepage）的读写。
 *
 * 字段口径在共享包 humanlike-playbook-schema 的 meta.ts（#29 起）：字段表、长度上限、
 * 去重与摘要文本只有一份，壳的校验器与 bundle 校验都用它。本文件只留工坊自己的两件事：
 * - 读包根清单的 YAML（与共享校验器同一个 `yaml` 解析器）；
 * - 写回 author / credits（逐字节保留其它内容），以及本项目的固定致谢与合并规则。
 *
 * 读取只取根清单顶层的元信息字段：字符串或字符串数组以外的写法（嵌套映射、数字、
 * 布尔、别名解析成非字符串等）一律当作「未声明」，不猜、不编造。
 * `...` 之后的字段属于下一份文档：第一份文档没声明的键会到后续文档里补，让旧版
 * 写入器追加在文档结束符之后的元信息仍能读回。
 *
 * 写入只替换调用方指定的顶层字段（author / credits 或派生记录等），缺就插在第一个
 * 文档结束符之前，或追加到末尾，其余字节原样保留：逐行保留各自的换行符（混合 CRLF / LF
 * 不被统一），也不改变「末尾有没有换行」。写入结果可被本文件的读取器逐字读回（幂等）。
 */
import { isMap, isNode, isScalar, LineCounter, parseAllDocuments } from 'yaml';
import {
  PACK_META_FIELDS,
  applySourceEdits,
  listOf,
  metaValueOf,
  type PackMeta,
} from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';

export { formatPackMeta, samePackMeta } from 'humanlike-playbook-schema';
export type { PackMeta } from 'humanlike-playbook-schema';

/** 包根清单的固定文件名。共享常量 ROOT_FILE 没有从公共入口导出，工坊只在这一点定义。 */
export const ROOT_FILE_PATH = 'playbook.yaml';

/** 工坊产出包的固定致谢：重制者 / 工坊作者在前，原「人味」作者在后。 */
export const FIXED_CREDITS: readonly string[] = ['HorizonCloudy', 'ALonT1'];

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

/* ── 读取 ──────────────────────────────────────────────────────── */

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
  const meta: { -readonly [K in keyof PackMeta]: PackMeta[K] } = {};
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
      const parsed = metaValueOf(field.key, record[field.key]);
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
 * author 为空时留一个带说明的空键（导出前必须填；校验器把空值当未声明），
 * credits 为空时写 `credits: []`。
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

interface FieldSpan {
  readonly start: number;
  readonly end: number;
}

/** 按第一份 YAML 文档的字段位置换行，不能由下一行的键名猜边界。 */
function fieldSpans(lines: readonly TextLine[]): Map<string, FieldSpan> {
  const spans = new Map<string, FieldSpan>();
  const counter = new LineCounter();
  const doc = parseAllDocuments(joinLines(lines), { lineCounter: counter, keepSourceTokens: true })[0];
  if (!isMap(doc?.contents) || doc.contents.flow) return spans;
  for (const { key, value, srcToken } of doc.contents.items) {
    if (!isScalar(key) || typeof key.value !== 'string' || !key.range) continue;
    const start = srcToken?.start.find(token => token.type === 'explicit-key-ind')?.offset ?? key.range[0];
    const end = isNode(value) && value.range ? value.range[1] : key.range[1];
    spans.set(key.value, {
      start: counter.linePos(start).line - 1,
      end: counter.linePos(Math.max(start, end - 1)).line,
    });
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

/** 逐文档展开根清单；读不出来返回 undefined。 */
function expandedDocuments(text: string): unknown[] | undefined {
  try {
    return parseAllDocuments(text).map((doc) => doc.toJS({ maxAliasCount: 100 }));
  } catch {
    return undefined;
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (value instanceof Date || Object.getPrototypeOf(value) === Object.prototype);

function sameExpanded(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((item, index) => sameExpanded(item, b[index]))
    );
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameExpanded(a[key], b[key]));
  }
  return false;
}

/** 第一处展开内容不同的路径；同名锚点被删掉时别名会改指向前一个值，这里能抓到。 */
function firstChanged(before: unknown, after: unknown, label: string): string | undefined {
  if (sameExpanded(before, after)) return undefined;
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let index = 0; index < Math.max(before.length, after.length); index += 1) {
      const hit = firstChanged(before[index], after[index], `${label}[${index}]`);
      if (hit !== undefined) return hit;
    }
    return label;
  }
  if (isPlainRecord(before) && isPlainRecord(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const hit = firstChanged(before[key], after[key], label === '' ? key : `${label}.${key}`);
      if (hit !== undefined) return hit;
    }
    return label;
  }
  return label;
}

/** 写回 author / credits 之后，别名重绑定是否动到了未编辑的内容。 */
function metaWriteDrift(beforeText: string, afterText: string): string | undefined {
  const beforeDocs = expandedDocuments(beforeText);
  const afterDocs = expandedDocuments(afterText);
  if (beforeDocs === undefined) return undefined;
  if (afterDocs === undefined) return '写入后的根清单别名无法解析';
  if (beforeDocs.length !== afterDocs.length) return '写入后的根清单文档数量变了';
  for (const [index, before] of beforeDocs.entries()) {
    const after = afterDocs[index];
    if (!isPlainRecord(before) || !isPlainRecord(after)) {
      const hit = firstChanged(before, after, '');
      if (hit !== undefined) return hit === '' ? '（根）' : hit;
      continue;
    }
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (key === 'author' || key === 'credits') continue;
      const hit = firstChanged(before[key], after[key], key);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/**
 * 把 author / credits 写进包根清单，其它内容逐字节保留。
 * 混合换行与「末尾没有换行」都按原文件保持；写入结果可被 readPackMeta 逐字读回。
 * 替换若移除了锚点、导致别名改指或解析不了，整次写入拒绝，原文件不动。
 */
export function writePackMeta(files: readonly PackFile[], write: PackMetaWrite): PackMetaWriteResult {
  const index = files.findIndex((file) => file.path === ROOT_FILE_PATH);
  if (index === -1) return { ok: false, reason: `包里没有 ${ROOT_FILE_PATH}，无法写作者信息` };
  const root = files[index];

  const map = parseAllDocuments(root.text)[0]?.contents;
  if (isMap(map) && map.flow) {
    // 同行还有其它键，不能按整行替换。共享写回器只修改这两个键并读回核对。
    const edited = applySourceEdits(files, [
      { file: root.path, op: 'set', path: ['author'], value: write.author.trim() },
      { file: root.path, op: 'set', path: ['credits'], value: [...write.credits] },
    ]);
    if (!edited.ok) return { ok: false, reason: edited.problems[0]?.reason ?? '写入作者信息失败' };
    const writtenRoot = edited.files.find((file) => file.path === ROOT_FILE_PATH)?.text ?? '';
    const flowDrift = metaWriteDrift(root.text, writtenRoot);
    return flowDrift === undefined
      ? edited
      : { ok: false, reason: `署名写回会改写未编辑的内容：${flowDrift}。请先去掉共用的 YAML 锚点。` };
  }

  const rendered = renderMetaBlock(write);
  const authorLine = rendered.slice(0, 1);
  const creditsLines = rendered.slice(1);
  let lines = splitLines(root.text);
  lines = setField(lines, 'author', authorLine);
  lines = setField(lines, 'credits', creditsLines);

  const next = [...files];
  next[index] = { path: root.path, text: joinLines(lines) };
  const drift = metaWriteDrift(root.text, next[index]!.text);
  if (drift !== undefined) {
    return { ok: false, reason: `署名写回会改写未编辑的内容：${drift}。请先去掉共用的 YAML 锚点。` };
  }
  return { ok: true, files: next };
}

export type RootFieldWriteResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly reason: string };

/**
 * 把一个顶层字段块写进包根清单：其它字节保留，换行符与文件末尾状态不变。
 * block 为空数组时删除该字段（不存在则原样返回）。
 * 派生记录、包身份字段与元信息共用这一份行处理，不各写一套。
 */
export function writeRootField(
  files: readonly PackFile[],
  key: string,
  block: readonly string[],
): RootFieldWriteResult {
  const index = files.findIndex((file) => file.path === ROOT_FILE_PATH);
  if (index === -1) return { ok: false, reason: `包里没有 ${ROOT_FILE_PATH}，无法写 ${key}` };
  const root = files[index];
  let lines = splitLines(root.text);
  if (block.length === 0) {
    const span = fieldSpans(lines).get(key);
    if (span !== undefined) lines = [...lines.slice(0, span.start), ...lines.slice(span.end)];
  } else {
    lines = setField(lines, key, block);
  }
  const next = [...files];
  next[index] = { path: root.path, text: joinLines(lines) };
  return { ok: true, files: next };
}
