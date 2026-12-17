/**
 * 路径护栏：把来自外部输入（备份名、导入文件、配置）的路径钉在允许的根目录内。
 *
 * 思路参考 dsh-purge 的 lib/redteam/validate.js（MIT，上游 YuJunZhiXue），
 * 独立 TypeScript 实现。防的是「不可信字符串拼进 join 之后读到根目录外」，
 * 例如备份名里塞 `..\..\secrets.json`。
 */
import { resolve, sep } from 'node:path'

/** 目标解析成绝对路径后，是否等于某个根或在根之下。 */
export function isPathWithin(target: string, allowedRoots: readonly string[]): boolean {
  const abs = resolve(String(target || ''))
  const roots = allowedRoots.filter((r) => typeof r === 'string' && r !== '').map((r) => resolve(r))
  return roots.some((root) => abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep))
}

/** 越界抛错并写明允许的根；返回规范化后的绝对路径。 */
export function assertPathWithin(target: string, allowedRoots: readonly string[]): string {
  const abs = resolve(String(target || ''))
  if (!isPathWithin(abs, allowedRoots)) {
    const roots = allowedRoots.filter((r) => typeof r === 'string' && r !== '').map((r) => resolve(r))
    throw new Error(`路径越界：${abs}（允许的根：${roots.join('、')}）`)
  }
  return abs
}
