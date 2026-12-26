import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const runGit = (args) =>
  spawnSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const canonical = (p) => {
  try {
    return realpathSync.native(p)
  } catch {
    return resolve(p)
  }
}

const pathKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)

const samePath = (a, b) => pathKey(canonical(a)) === pathKey(canonical(b))

const reasonOf = (result) =>
  (result.stderr || result.stdout || result.error?.message || `git 退出码 ${result.status}`).trim()

const skip = (reason) => {
  console.log(`${reason}，跳过钩子设置。`)
  return 0
}

// 用目录结构判定仓是否存在。不解析 git 的错误文本，错误语言不参与判定。
function hasGitRepository() {
  // 调用者设置 GIT_DIR 时，由 git 判定目标。无效目标由 rev-parse 报出。
  if (process.env.GIT_DIR) return true
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES || '')
    .split(delimiter)
    .filter(Boolean)
    .map((entry) => pathKey(canonical(entry)))
  let dir = canonical(root)
  while (true) {
    if (existsSync(join(dir, '.git'))) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    // 父目录在 ceiling 列表时停止向上查找。
    if (ceilings.includes(pathKey(parent))) return false
    dir = parent
  }
}

function main() {
  // 先做结构判定。损坏的本地或全局配置不影响这一步。
  if (!hasGitRepository()) return skip('不在 git 仓内')
  const top = runGit(['rev-parse', '--show-toplevel'])
  // git 不可用是真实失败。不要吞掉 spawn 错误。
  if (top.error) {
    console.error(`git 不可用：${top.error.message}`)
    return 1
  }
  // 仓存在但 git 失败属于真实故障。打印 git 的原始 stderr。
  if (top.status !== 0) {
    console.error(`读取仓库信息失败：${reasonOf(top)}`)
    return 1
  }
  // 只在本仓根设置钩子。安装副本与 npm pack 解包处不做任何事。
  if (!samePath(top.stdout.trim(), root)) return skip('当前目录不是仓根')
  if (!existsSync(join(root, '.githooks', 'pre-commit'))) return skip('缺少 .githooks/pre-commit')
  // 读生效值并保留 include。本地配置里的值保留，宿主全局值不阻挡本仓启用钩子。
  const current = runGit(['config', '--show-scope', '--get', 'core.hooksPath'])
  if (current.status !== 0 && current.status !== 1) {
    console.error(`读取 core.hooksPath 失败：${reasonOf(current)}`)
    return 1
  }
  if (current.status === 0) {
    const line = current.stdout.replace(/\r?\n$/, '')
    const tab = line.indexOf('\t')
    const scope = tab === -1 ? '' : line.slice(0, tab)
    const value = tab === -1 ? line : line.slice(tab + 1)
    if (scope !== 'global' && scope !== 'system') {
      // 已有自定义钩子路径时保留原值，不覆盖 husky 等用户配置。
      if (!samePath(resolve(root, value), join(root, '.githooks'))) {
        console.log(`core.hooksPath 已有值 ${value || '空值'}，保留原值。`)
      }
      return 0
    }
  }
  const write = runGit(['config', '--local', 'core.hooksPath', '.githooks'])
  if (write.status !== 0) {
    console.error(`写入 core.hooksPath 失败：${reasonOf(write)}`)
    return 1
  }
  return 0
}

process.exitCode = main()
