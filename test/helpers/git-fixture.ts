import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// 固定测试 git 的最小环境。子进程只读这份环境与下方空配置。
const isolatedDir = mkdtempSync(join(tmpdir(), 'humanlike-git-config-'))
export const emptyGitConfig = join(isolatedDir, 'empty.gitconfig').replaceAll('\\', '/')
const isolatedHome = join(isolatedDir, 'home').replaceAll('\\', '/')
// 临时目录可能落在外层 git 仓内。ceiling 让 git 不向上发现外层仓。
const tempCeiling = tmpdir().replaceAll('\\', '/')
mkdirSync(isolatedHome)
writeFileSync(emptyGitConfig, '')

export const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
for (const key of Object.keys(cleanEnv)) {
  const name = key.toUpperCase()
  if (name.startsWith('GIT_') || name === 'LANGUAGE' || name.startsWith('LC_') || name.startsWith('NODE_TEST_')) {
    delete cleanEnv[key]
  }
}
Object.assign(cleanEnv, {
  GIT_CONFIG_GLOBAL: emptyGitConfig,
  GIT_CONFIG_SYSTEM: emptyGitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '0',
  GIT_CEILING_DIRECTORIES: tempCeiling,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  XDG_CONFIG_HOME: isolatedHome,
  LC_ALL: 'C',
  LANG: 'C',
})

after(() => rmSync(isolatedDir, { recursive: true, force: true }))
process.on('exit', () => rmSync(isolatedDir, { recursive: true, force: true }))

export const gitConfig = [
  '-c',
  'user.name=hook-fixture',
  '-c',
  'user.email=fixture@example.invalid',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false',
  // status 与 commit 不接受 --no-color。命令行配置优先于环境配置。
  '-c',
  'color.ui=false',
  '-c',
  'color.status=false',
]

export function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function gitResult(cwd: string, args: string[], extraConfig: string[] = []) {
  return spawnSync('git', [...gitConfig, ...extraConfig, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv,
  })
}

export function git(cwd: string, ...args: string[]): string {
  const result = gitResult(cwd, args)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 退出码 ${result.status}：${result.stderr}`)
  return result.stdout
}

export function write(root: string, file: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

export function hookRepo(t: TestContext): string {
  const dir = tempDir(t, 'humanlike-hook-')
  git(dir, 'init', '-q')
  write(dir, 'tracked.txt', 'before\n')
  git(dir, 'add', 'tracked.txt')
  git(dir, 'commit', '-q', '-m', '初始提交')
  return dir
}
