/**
 * 草稿目录读取：按共享分类表读取能进包的文件，路径逐项守卫，
 * 绝不 import/eval/vm 包内文件。
 * 失败一律返回 { code, reason }，让调用方按稳定错误码分支。
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { MAX_FILE_BYTES, classifyFile, isPackFileKind } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import { CANCELLED_MESSAGE } from './errors.ts';
import {
  DRAFT_ERROR_CODES,
  draftFailure,
  isInsideRoot,
  isUncOrDevicePath,
  realOrUndefined,
  type DraftErrorCode,
  type DraftFailure,
} from './paths.ts';

/** 单文件读取上限与共享校验器完全一致；条目数上限是工坊自己的防爆闸。 */
const MAX_WALK_ENTRIES = 1000;

export type DraftRead =
  | { readonly ok: true; readonly files: PackFile[] }
  | ({ readonly ok: false } & DraftFailure);

/** 读取过程中带错误码的失败；readDraft 统一折成 DraftRead。 */
class DraftReadError extends Error {
  readonly code: DraftErrorCode;

  constructor(code: DraftErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const cancelledError = (): DraftReadError =>
  new DraftReadError(DRAFT_ERROR_CODES.CANCELLED, CANCELLED_MESSAGE);

/**
 * 递归读草稿目录。每一项都先取真实路径，确认真实路径仍在边界之内再读；
 * 目录项按名字排序，保证同一份草稿每次得到同一顺序。
 */
function readDraftFiles(boundaryReal: string, signal?: AbortSignal): PackFile[] {
  const files: PackFile[] = [];
  let visited = 0;

  const walk = (dir: string, prefix: string): void => {
    if (signal?.aborted) throw cancelledError();
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (signal?.aborted) throw cancelledError();
      if (++visited > MAX_WALK_ENTRIES) {
        throw new DraftReadError(
          DRAFT_ERROR_CODES.LIMIT,
          `草稿条目超过读取上限 ${MAX_WALK_ENTRIES}，拒绝继续读取`,
        );
      }
      const full = join(dir, entry.name);
      const real = realpathSync(full);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (!isInsideRoot(boundaryReal, real)) {
        throw new DraftReadError(
          DRAFT_ERROR_CODES.PATH,
          `草稿内路径指向草稿根之外，拒绝读取：${rel}`,
        );
      }
      const stats = statSync(real);
      if (stats.isDirectory()) {
        walk(real, rel);
        continue;
      }
      if (!stats.isFile()) {
        throw new DraftReadError(DRAFT_ERROR_CODES.PATH, `草稿里只允许普通文件：${rel}`);
      }
      // 与校验器、壳的加载器同一份分类表：数据、代码、脚本与沙箱 UI 都读真实正文；
      // 二进制/未知类型以空文本入列，交给共享校验器报 E_FILE_TYPE，而不是在这里悄悄跳过。
      const kind = classifyFile(entry.name)
      if (!isPackFileKind(kind)) {
        files.push({ path: rel, text: '' });
        continue;
      }
      if (stats.size > MAX_FILE_BYTES) {
        throw new DraftReadError(
          DRAFT_ERROR_CODES.LIMIT,
          `文件超过 ${MAX_FILE_BYTES} 字节读取上限：${rel}`,
        );
      }
      files.push({ path: rel, text: readFileSync(real, 'utf8') });
    }
  };

  walk(boundaryReal, '');
  return files;
}

/**
 * 读一个草稿目录。
 * - 相对名：按草稿根解析，先做词法前缀检查（拒 ../），再做 realpath 前缀检查（拒符号链接越界）。
 * - 绝对路径：视为用户明确给定的目录，以它自己的真实路径为边界；内部条目仍逐个守卫。
 *   但 UNC 与设备路径在解析前就拒绝，避免 realpath 触发网络访问。
 */
export function readDraft(draftsRoot: string, draft: string, signal?: AbortSignal): DraftRead {
  if (signal?.aborted) {
    return { ok: false, ...draftFailure(DRAFT_ERROR_CODES.CANCELLED, CANCELLED_MESSAGE) };
  }

  const name = draft.trim();
  if (name === '') return { ok: false, ...draftFailure(DRAFT_ERROR_CODES.PATH, '草稿路径不能为空') };

  const absolute = isAbsolute(name);
  if (absolute && isUncOrDevicePath(name)) {
    return {
      ok: false,
      ...draftFailure(DRAFT_ERROR_CODES.PATH, `不支持 UNC 或设备路径：${name}`),
    };
  }

  // 相对名以草稿根为边界；绝对目录以自身为边界（用户明确给定，不再要求落在草稿根内）。
  const boundary = absolute ? resolve(name) : resolve(draftsRoot);
  const target = absolute ? boundary : resolve(boundary, name);

  if (!absolute && !isInsideRoot(boundary, target)) {
    return {
      ok: false,
      ...draftFailure(DRAFT_ERROR_CODES.PATH, `草稿路径越出草稿根，拒绝读取：${name}`),
    };
  }

  const boundaryReal = realOrUndefined(boundary);
  if (boundaryReal === undefined) {
    return {
      ok: false,
      ...draftFailure(DRAFT_ERROR_CODES.NOT_FOUND, `草稿目录不存在或不可读：${boundary}`),
    };
  }
  const targetReal = realOrUndefined(target);
  if (targetReal === undefined) {
    return { ok: false, ...draftFailure(DRAFT_ERROR_CODES.NOT_FOUND, `草稿不存在或不可读：${target}`) };
  }
  // 绝对路径下 boundary 就是 target，这一步恒真；内部每个条目仍由 readDraftFiles 逐个守卫。
  if (!absolute && !isInsideRoot(boundaryReal, targetReal)) {
    return {
      ok: false,
      ...draftFailure(
        DRAFT_ERROR_CODES.PATH,
        `草稿目录指向草稿根之外（符号链接越界？），拒绝读取：${target}`,
      ),
    };
  }

  try {
    if (!statSync(targetReal).isDirectory()) {
      return { ok: false, ...draftFailure(DRAFT_ERROR_CODES.NOT_DIRECTORY, `草稿不是目录：${target}`) };
    }
    return { ok: true, files: readDraftFiles(targetReal, signal) };
  } catch (error) {
    if (error instanceof DraftReadError) {
      return { ok: false, code: error.code, reason: error.message };
    }
    return {
      ok: false,
      ...draftFailure(DRAFT_ERROR_CODES.READ, error instanceof Error ? error.message : String(error)),
    };
  }
}
