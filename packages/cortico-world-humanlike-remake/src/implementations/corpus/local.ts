/**
 * 导入侧的本地文件：路径守卫与读取。
 *
 * 安全边界：只读用户显式给出的绝对路径；相对路径一律拒绝
 * （不按进程工作目录解析，那里是安装目录）。只读普通文件，先核大小再读。
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { ImplementationArgError, argText } from '../shared.ts';
import { MAX_IMPORT_BYTES } from './types.ts';
import { CorpusImportError, decodeText } from './text.ts';

export interface LocalRead {
  readonly text: string;
  readonly bytes: number;
  readonly name: string;
}

/**
 * 路径守卫：只接受绝对路径，且不含控制字符。
 * 相对路径不按进程工作目录解析：那里是安装目录，`../` 能读到包内文件。
 * 不限制具体目录（用户显式给出的路径由 C 级授权逐次确认），但只读普通文件。
 */
export function guardLocalPath(raw: unknown): string {
  const path = argText(raw);
  if (path === '') throw new ImplementationArgError('path 不能为空');
  if (/[\u0000-\u001f]/.test(path)) throw new ImplementationArgError('path 不能含控制字符');
  if (!isAbsolute(path)) {
    throw new ImplementationArgError('path 必须是绝对路径：相对路径会按进程工作目录解析，可能读到安装目录里的文件');
  }
  return path;
}

/** 读本地文本：先守路径，再核普通文件与大小，最后解码。 */
export async function readLocalText(raw: unknown): Promise<LocalRead> {
  const path = guardLocalPath(raw);
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new CorpusImportError('只能导入普通文件：目录、设备与管道都不行。');
    size = info.size;
  } catch (error) {
    if (error instanceof CorpusImportError) throw error;
    throw new CorpusImportError(`读不到文件：${error instanceof Error ? error.message : String(error)}`);
  }
  if (size > MAX_IMPORT_BYTES) {
    throw new CorpusImportError(`文件 ${size} 字节，超过单次导入上限 ${MAX_IMPORT_BYTES} 字节。`);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw new CorpusImportError(`读不到文件：${error instanceof Error ? error.message : String(error)}`);
  }
  if (bytes.length > MAX_IMPORT_BYTES) {
    throw new CorpusImportError(`文件 ${bytes.length} 字节，超过单次导入上限 ${MAX_IMPORT_BYTES} 字节。`);
  }
  return { text: decodeText(bytes), bytes: bytes.length, name: basename(path) };
}
