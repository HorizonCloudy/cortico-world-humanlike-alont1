import { isAbsolute, relative, sep } from 'node:path'

// 按路径段判断目标是否在仓库内，避免 ..cache 这类仓内目录被误判为仓外。
export function insideRepo(root, file) {
  const rel = relative(root, file)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel.split(sep)[0] !== '..'
}
