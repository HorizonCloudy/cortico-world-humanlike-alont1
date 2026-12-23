import { execFileSync } from 'node:child_process'

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trimEnd()
}

const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
const sha = git('rev-parse', '--short', 'HEAD')
const subject = git('log', '-1', '--format=%s')
const status = git('status', '--short', '--untracked-files=no')
const statusLines = status ? status.split('\n') : []
const worktrees = git('worktree', 'list')

console.log('## 子代理预检')
console.log(`- 当前分支：${branch}`)
console.log(`- HEAD：${sha} ${subject}`)
console.log(`- 未提交改动（git status --short --untracked-files=no，${statusLines.length} 行）：`)
for (const line of statusLines) console.log(line)
console.log('- worktrees：')
console.log(worktrees)
