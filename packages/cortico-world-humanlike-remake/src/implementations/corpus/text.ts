/**
 * 导入侧的文本纯函数：解码、归一化与段落切分。
 *
 * 切段不重叠：统计与召回都以段落为单位，重叠会让同一句被数两次。
 */
import { MAX_PARAGRAPH_CHARS } from './types.ts';

/** 导入侧的可预期失败（参数之外的）：工具把它转成失败回执，不按「结果未知」处理。 */
export class CorpusImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorpusImportError';
  }
}

/**
 * 字节 → 文本：先 UTF-8（严格），失败再试 GB18030。
 * 含 NUL 或替换字符过多时判定为二进制，拒绝导入而不是塞进语料库。
 */
export function decodeText(bytes: Uint8Array): string {
  let data = bytes;
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    data = data.subarray(3);
  }
  if (data.includes(0)) throw new CorpusImportError('像是二进制文件（含 NUL 字节）：只导入文本。');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    try {
      text = new TextDecoder('gb18030').decode(data);
    } catch {
      throw new CorpusImportError('不是可识别的文本编码（试过 UTF-8 与 GB18030）。');
    }
  }
  const replacements = (text.match(/\uFFFD/g) ?? []).length;
  if (replacements > 0 && replacements / Math.max(1, text.length) > 0.05) {
    throw new CorpusImportError('解码后替换字符过多：像是二进制或未知编码，只导入文本。');
  }
  return text;
}

/** 统一换行、去掉控制字符、压掉多余空行；首尾空白去掉。 */
export function normalizeCorpusText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 不切开代理对：硬切时退一格到完整码点。 */
function safeEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** 长块按句末/换行优先断开，实在没有断点才硬切。 */
function splitBlock(block: string, max: number): string[] {
  if (block.length <= max) return [block];
  const out: string[] = [];
  let rest = block;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = Math.max(
      window.lastIndexOf('。'),
      window.lastIndexOf('！'),
      window.lastIndexOf('？'),
      window.lastIndexOf('!'),
      window.lastIndexOf('?'),
      window.lastIndexOf('…'),
      window.lastIndexOf('；'),
      window.lastIndexOf(';'),
      window.lastIndexOf('\n'),
    );
    const raw = cut > max * 0.4 ? cut + 1 : max;
    const at = safeEnd(rest, raw);
    const piece = rest.slice(0, at).trim();
    if (piece !== '') out.push(piece);
    rest = rest.slice(at).trim();
  }
  if (rest !== '') out.push(rest);
  return out;
}

/**
 * 段落切分：先按空行分段，过长的一段再按句末断开。
 * 不重叠：统计与召回都以段落为单位，重叠会让同一句被数两次。
 */
export function splitParagraphs(text: string, max: number = MAX_PARAGRAPH_CHARS): string[] {
  const clean = normalizeCorpusText(text);
  if (clean === '') return [];
  const out: string[] = [];
  for (const block of clean.split(/\n{2,}/)) {
    const trimmed = block.trim();
    if (trimmed === '') continue;
    out.push(...splitBlock(trimmed, max));
  }
  return out;
}
