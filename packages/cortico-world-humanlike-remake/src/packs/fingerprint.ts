/**
 * 包内容指纹：路径（排序）+ UTF-8 字节长度 + 原文，逐步喂给 sha256。
 * 指纹只用于「这份包还是不是被批准的那一份」：版本号可以不变，内容不能偷换。
 * 非数据文件在读取时已是空文本，指纹与加载器看到的内容一致。
 *
 * 字节数与共享包的度量口径一致（utf8Length），不在这里另写一份；
 * 路径排序用壳内统一的码点比较器，跨平台稳定。
 */
import { createHash } from 'node:crypto';
import { utf8Length } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import { byCodePoints } from '../util.ts';

/** 指纹的文本格式：小写十六进制 sha256。产出与读入校验共用这一份。 */
export const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

export function isFingerprint(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT_PATTERN.test(value);
}

/**
 * 一个包在某一刻的内容戳：身份、版本与内容指纹。
 * 提案、替换台账与诊断共用这一份形状，不各传三个散参数。
 */
export interface PackStamp {
  readonly id: string;
  readonly version: string;
  readonly fingerprint: string;
}

export function sameStamp(a: PackStamp | undefined, b: PackStamp | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.id === b.id && a.version === b.version && a.fingerprint === b.fingerprint;
}


export function fingerprintFiles(files: readonly PackFile[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => byCodePoints(a.path, b.path));
  for (const file of sorted) {
    hash.update(`${file.path}\u0000${utf8Length(file.text)}\u0000`, 'utf8');
    hash.update(file.text, 'utf8');
    hash.update('\u0000');
  }
  return hash.digest('hex');
}
