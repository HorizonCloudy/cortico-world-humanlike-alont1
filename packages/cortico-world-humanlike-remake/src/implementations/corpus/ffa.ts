/**
 * 导入侧的 FFA 内容包：只取文本，不联网、不碰凭据。
 *
 * 信封里的 title / item / version 都是外部输入，会被复制进每个段落的标题与来源，
 * 所以解析时就按来源/标题上限截断，使用处（store.importText）再截一次。
 * FFA Hub 的票据/列表/下载/用量流程没有移植：不把凭据放进包里（见 README）。
 */
import { createHash } from 'node:crypto';
import { recordOf, stringField } from '../shared.ts';
import { SOURCE_LABEL_MAX, SOURCE_ORIGIN_MAX } from './types.ts';
import { CorpusImportError } from './text.ts';

export interface FfaContent {
  readonly text: string;
  readonly origin: string;
  readonly title?: string;
  readonly sha256?: string;
}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : value.slice(0, max);

/**
 * FFA 内容包（JSON 信封）：只取文本内容，不联网、不碰凭据。
 * 认 content / text / body 与 files[]、entries[] 里的 content / text。
 */
export function parseFfaBundle(raw: string): FfaContent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CorpusImportError('FFA 内容包必须是 JSON。');
  }
  const record = recordOf(parsed);
  if (record === undefined) throw new CorpusImportError('FFA 内容包必须是 JSON 对象。');
  const texts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '') texts.push(value.trim());
  };
  push(record['text']);
  push(record['content']);
  push(record['body']);
  for (const key of ['files', 'entries'] as const) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const entry = recordOf(item);
      if (entry === undefined) continue;
      push(entry['content']);
      push(entry['text']);
    }
  }
  const text = texts.join('\n\n').trim();
  if (text === '') {
    throw new CorpusImportError('FFA 内容包里没有文本（只认 content/text/body/files[].content）。');
  }
  const item = stringField(record, 'item');
  const version = stringField(record, 'version');
  const title = stringField(record, 'title');
  const sha256 = stringField(record, 'sha256');
  const origin = clip(
    item === undefined ? 'FFA 内容包' : `FFA ${item}${version === undefined ? '' : `@${version}`}`,
    SOURCE_ORIGIN_MAX,
  );
  return {
    text,
    origin,
    ...(title === undefined ? {} : { title: clip(title, SOURCE_LABEL_MAX) }),
    ...(sha256 === undefined ? {} : { sha256 }),
  };
}

/**
 * FFA 信封自带的 SHA-256 校验：有就核，不符就拒绝。
 * 按取出的文本内容（UTF-8）核对：信封只声明内容本身的摘要，不依赖 JSON 的序列化写法。
 */
export function verifyFfaSha(content: string, expected: string | undefined): void {
  if (expected === undefined || expected === '') return;
  const actual = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new CorpusImportError('FFA 校验失败：内容的 SHA-256 与信封声明不符，已拒绝。');
  }
}
