/**
 * FFA 内容包信封的最小解析（只取文本，不联网、不碰凭据）。
 *
 * 名字里三个 FFA 不要混：本文件是内容包信封（ffa-envelope）；identity.ts 的
 * ffaLocalAccount 读本机凭据文件；login/ffa.ts 才是 FFA Hub 的 OIDC 账户登录。
 *
 * 来源与对应关系（避免与壳漂移）：
 * - 壳的实现：packages/cortico-world-humanlike-remake/src/implementations/corpus/ffa.ts
 *   的 parseFfaBundle / verifyFfaSha（壳包 cortico-world-humanlike-remake 0.1.0，
 *   仓根 cortico-world-humanlike-alont1 0.9.12）。
 * - 本文件不 import 壳：两包之间零运行时 import（壳只在工坊的测试里作 devDependency）。
 *   这里只复制必要的最小解析；壳那边改了认的字段或校验口径，请同步这里。
 *
 * 与壳一致的口径：
 * - 认 content / text / body 与 files[]、entries[] 里的 content / text；
 * - 多段文本以两个换行连接后 trim；没有文本就拒绝；
 * - origin 与 title 按壳的上限截断（SOURCE_ORIGIN_MAX / SOURCE_LABEL_MAX）；
 * - 信封声明 sha256 时，按取出的文本（UTF-8）核对，不符就拒绝。
 * 工坊多做的只有一件：信封可以是已解析的对象，也可以是 JSON 字符串。
 */
import { createHash } from 'node:crypto';
import { clip } from './text.ts';

export type FfaErrorCode = 'json' | 'shape' | 'hash';

/** 可预期的 FFA 信封失败：调用方按码折成 E_BUNDLE_JSON / E_BUNDLE_SHAPE / E_BUNDLE_HASH。 */
export class FfaError extends Error {
  readonly code: FfaErrorCode;

  constructor(code: FfaErrorCode, message: string) {
    super(message);
    this.name = 'FfaError';
    this.code = code;
  }
}

export interface FfaContent {
  readonly text: string;
  readonly origin: string;
  readonly title?: string;
  readonly sha256?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 与壳 corpus/types.ts 的上限一致：origin 120 字符，title 60 字符。 */
const SOURCE_ORIGIN_MAX = 120;
const SOURCE_LABEL_MAX = 60;

/** 只读自有属性：避免原型上的同名键混进结果。 */
function ownString(record: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

/** 解析信封：字符串先 JSON.parse，对象直接用；字段口径与壳一致。 */
export function parseFfaEnvelope(raw: string | Record<string, unknown>): FfaContent {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new FfaError('json', 'FFA 内容包必须是 JSON。');
    }
  }
  if (!isRecord(parsed)) throw new FfaError('shape', 'FFA 内容包必须是 JSON 对象。');

  const texts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '') texts.push(value.trim());
  };
  push(parsed['text']);
  push(parsed['content']);
  push(parsed['body']);
  for (const key of ['files', 'entries'] as const) {
    const list = parsed[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      push(item['content']);
      push(item['text']);
    }
  }
  const text = texts.join('\n\n').trim();
  if (text === '') {
    throw new FfaError('shape', 'FFA 内容包里没有文本（只认 content/text/body/files[].content）。');
  }

  const item = ownString(parsed, 'item');
  const version = ownString(parsed, 'version');
  const title = ownString(parsed, 'title');
  const sha256 = ownString(parsed, 'sha256');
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
 * 信封自带的 SHA-256：有就核，不符就拒绝；按取出的文本（UTF-8）核对。
 * 与壳同口径：不单独校验声明值的十六进制形状——实算摘要总是 64 位小写十六进制，
 * 形状不对的值必然对不上，一样以「与信封声明不符」拒绝。
 */
export function verifyFfaSha(content: string, expected: string | undefined): void {
  if (expected === undefined || expected === '') return;
  const actual = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new FfaError('hash', 'FFA 校验失败：内容的 SHA-256 与信封声明不符，已拒绝。');
  }
}
