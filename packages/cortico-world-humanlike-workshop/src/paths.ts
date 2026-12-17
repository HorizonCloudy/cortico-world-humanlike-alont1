/**
 * 草稿路径守卫：词法前缀 + realpath 前缀，两段都过才放行。
 * 与壳的 loader.ts 同一判据，但两包独立，不互相 import。
 */
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

/** 工坊自己的稳定错误码：调用方按码分支，不按 reason 文案分支。 */
export const DRAFT_ERROR_CODES = {
  /** 配置的草稿根越出数据目录。 */
  ROOT: 'E_DRAFT_ROOT',
  /** 草稿路径越界、是 UNC/设备路径、不是目录或含非普通文件。 */
  PATH: 'E_DRAFT_PATH',
  /** 草稿目录或草稿不存在、不可读。 */
  NOT_FOUND: 'E_DRAFT_NOT_FOUND',
  /** 目标存在但不是目录。 */
  NOT_DIRECTORY: 'E_DRAFT_NOT_DIRECTORY',
  /** 条目数或单文件字节超过读取上限。 */
  LIMIT: 'E_DRAFT_LIMIT',
  /** 其他读取失败（权限、坏链接、IO）。 */
  READ: 'E_DRAFT_READ',
  /** 宿主放弃了本次调用。 */
  CANCELLED: 'E_DRAFT_CANCELLED',
} as const;

export type DraftErrorCode = (typeof DRAFT_ERROR_CODES)[keyof typeof DRAFT_ERROR_CODES];

export interface DraftFailure {
  readonly code: DraftErrorCode;
  readonly reason: string;
}

export const draftFailure = (code: DraftErrorCode, reason: string): DraftFailure => ({ code, reason });

/** realpath 的结果；路径不存在或不可读时为 undefined。 */
export function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** target 的真实路径是否在 root 的真实路径之下（含相等）。Windows 上按不区分大小写比较。 */
export function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const fold = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  const root = fold(resolve(rootReal));
  const target = fold(resolve(targetReal));
  if (root === target) return true;
  return target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * UNC 与设备路径：`\\server\share`、`\\?\C:\…`、`\\.\pipe\…`。
 * realpath 这类调用会去碰网络共享或设备命名空间，必须在解析前拒绝。
 * Windows 同时接受 / 与 \ 作分隔符，所以先把 / 折成 \ 再判。
 */
export function isUncOrDevicePath(path: string): boolean {
  return path.trim().replace(/\//g, '\\').startsWith('\\\\');
}
