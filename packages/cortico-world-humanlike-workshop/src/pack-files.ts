/**
 * 工坊内共用的小工具：包文件查找、宽松 JSON 形状与包身份读取。
 *
 * pack.ts、test-runner.ts 与 world.ts 都从这一份取，不各写一遍 findFile / isRecord。
 * 只做纯数据操作，不读磁盘、不执行包内代码。
 */
import { isTestCaseSyntax, normalizePath } from 'humanlike-playbook-schema'
import type { JsonObject, PackFile, TestCaseSyntax } from 'humanlike-playbook-schema'
import { parse } from 'yaml'
import { ROOT_FILE_PATH } from './pack-meta.ts'

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 按归一化路径找文件；路径不合法或不存在返回 undefined。 */
export function findFile(files: readonly PackFile[], path: string): PackFile | undefined {
  const wanted = normalizePath(path)
  if (!wanted.ok) return undefined
  for (const file of files) {
    const got = normalizePath(file.path)
    if (got.ok && got.path === wanted.path) return file
  }
  return undefined
}

/** 从包根清单能读到的东西：失败回执也带上它，不丢包身份。 */
export interface PackIdentity {
  readonly id?: string
  readonly version?: string
  /** 根清单声明的用例方言；缺省或取值不合法时省略。 */
  readonly testsSyntax?: TestCaseSyntax
}

/**
 * 尽力读包根清单的身份字段。包坏了也照样给（id / version 只是字符串读取），
 * 读不到就省略，不猜也不编造。
 */
export function packIdentityOf(files: readonly PackFile[]): PackIdentity {
  const root = findFile(files, ROOT_FILE_PATH)
  if (root === undefined) return {}
  let doc: unknown
  try {
    doc = parse(root.text)
  } catch {
    return {}
  }
  if (!isRecord(doc)) return {}
  const id = typeof doc['id'] === 'string' && doc['id'].trim() !== '' ? doc['id'] : undefined
  const version =
    typeof doc['version'] === 'string' && doc['version'].trim() !== '' ? doc['version'] : undefined
  const testsSyntax = isTestCaseSyntax(doc['testsSyntax']) ? doc['testsSyntax'] : undefined
  return {
    ...(id === undefined ? {} : { id }),
    ...(version === undefined ? {} : { version }),
    ...(testsSyntax === undefined ? {} : { testsSyntax }),
  }
}
