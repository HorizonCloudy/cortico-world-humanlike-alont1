/**
 * 包内文件分类与清单（ADR 0006）。
 *
 * 分类是封闭的：只有 data / code / script / ui 四类内容能进包；二进制、程序和
 * 未知扩展名一律拒绝。内容里出现 NUL 字节也按二进制处理，不靠扩展名猜。
 *
 * 清单记录每个文件的类型、sha256 与字节数：bundle 的 manifest.files 与安装预览
 * 都用它，壳和工坊不各算一份。
 */
import {
  BINARY_FILE_EXTENSIONS,
  CODE_FILE_EXTENSIONS,
  DATA_FILE_EXTENSIONS,
  SCRIPT_FILE_EXTENSIONS,
  UI_FILE_EXTENSIONS,
} from './constants.ts'
import type { FileKind } from './constants.ts'
import { sha256Hex, sortBundleFiles } from './hash.ts'
import { utf8Length } from './measure.ts'

/** 清单里的一个文件：类型、哈希与大小（bundle manifest.files 与安装预览共用）。 */
export interface FileManifestEntry {
  readonly path: string
  readonly kind: FileKind
  /** 小写十六进制 sha256（对 UTF-8 原文）。 */
  readonly sha256: string
  /** UTF-8 字节数。 */
  readonly size: number
}

const extensionOf = (path: string): string => {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const dot = path.lastIndexOf('.')
  return dot > slash ? path.slice(dot).toLowerCase() : ''
}

/**
 * 一个文件的类别。给了原文时先看内容：含 NUL 的哪怕扩展名是 .js 也按二进制拒绝。
 * 扩展名清单只此一份，校验器、加载器、bundle 与工坊共用。
 */
export function classifyFile(path: string, text?: string): FileKind {
  if (text !== undefined && text.includes('\u0000')) return 'binary'
  const ext = extensionOf(path)
  if (DATA_FILE_EXTENSIONS.includes(ext)) return 'data'
  if (CODE_FILE_EXTENSIONS.includes(ext)) return 'code'
  if (SCRIPT_FILE_EXTENSIONS.includes(ext)) return 'script'
  if (UI_FILE_EXTENSIONS.includes(ext)) return 'ui'
  if (BINARY_FILE_EXTENSIONS.includes(ext)) return 'binary'
  return 'unknown'
}

/** 能在包内存在的内容类别；binary / unknown 不在其中。 */
export const PACK_FILE_KINDS: readonly FileKind[] = ['data', 'code', 'script', 'ui']

/** 分类是否允许进包。 */
export function isPackFileKind(kind: FileKind): boolean {
  return PACK_FILE_KINDS.includes(kind)
}

/** 需要隔离级别弹窗的内容（代码、脚本；UI 走 iframe 沙箱另算）。 */
export function needsIsolationPrompt(kind: FileKind): boolean {
  return kind === 'code' || kind === 'script'
}

/**
 * 文件清单：按路径码点排序，每项记类型、sha256 与 UTF-8 字节数。
 * 输入与 bundle 的文件形状一致，导出 / 导入 / 安装预览共用。
 */
export function fileManifest(
  files: readonly { readonly path: string; readonly text: string }[],
): FileManifestEntry[] {
  return sortBundleFiles(files).map((file) => ({
    path: file.path,
    kind: classifyFile(file.path, file.text),
    sha256: sha256Hex(file.text),
    size: utf8Length(file.text),
  }))
}

/** 清单的规范化签名文本：路径、类型、哈希、大小逐行固定顺序（用于签名与诊断）。 */
export function fileManifestText(entries: readonly FileManifestEntry[]): string {
  return [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => `${entry.path}\t${entry.kind}\t${entry.sha256}\t${entry.size}`)
    .join('\n')
}
