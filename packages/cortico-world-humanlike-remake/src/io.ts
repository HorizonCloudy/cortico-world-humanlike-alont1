/**
 * 设置类 JSON 文件的读写：台账与回执共用一份，行为一致。
 * 写入先落同目录临时文件再 rename；临时名带 pid 与随机串，并发写不会互相覆盖。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { messageOf } from './util.ts';

type JsonReadResult =
  | { readonly ok: true; readonly value: unknown; readonly text: string }
  | { readonly ok: false; readonly missing: boolean; readonly reason: string };

export function readJsonFile(path: string): JsonReadResult {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { ok: false, missing, reason: `读不到 ${path}：${messageOf(error)}` };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown, text };
  } catch (error) {
    return { ok: false, missing: false, reason: `${path} 不是合法 JSON：${messageOf(error)}` };
  }
}

/**
 * 读一个 JSON 对象文件：缺失、坏 JSON 或顶层不是对象都返回 undefined。
 * 信任锚与隔离选择共用这一份，不各自再判一次形状。
 */
export function readJsonObject(path: string): Record<string, unknown> | undefined {
  const read = readJsonFile(path)
  if (!read.ok) return undefined;
  const value = read.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** 读原字节；文件不存在返回 null，其它错误照常抛出（备份与回滚共用）。 */
export function readBytesOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function writeJsonFile(path: string, value: unknown): void {
  writeJsonData(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** 已按容量预算编码的 JSON 也走同一条临时文件、原子替换路径。 */
export function writeJsonData(path: string, text: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 清不掉临时文件也不掩盖原始错误。
    }
    throw error;
  }
}
