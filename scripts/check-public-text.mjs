import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const RULES = [
  // 盘符前不能紧邻字母数字，避免 workspace:、https:// 这类协议前缀命中。
  { id: 'drive-path', level: 'error', re: /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s`'"<>|)]*/g },
  // 排除 Markdown 版本标题（如 `## 0.7.9.1`），避免把四段版本号当 IP。
  {
    id: 'ipv4',
    level: 'error',
    re: /(?<!#\s)(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g,
  },
  { id: 'loopback-port', level: 'error', re: /\b(?:localhost|127\.0\.0\.1):\d{1,5}\b/g },
  { id: 'credential-mode', level: 'warn', re: /(?<![\d])0600(?![\d])/g },
  { id: 'credential-plaintext-env', level: 'warn', re: /(?:明文[^\n]{0,24}?\.env|\.env[^\n]{0,24}?明文)/g },
  {
    id: 'credential-env-readable',
    level: 'warn',
    re: /(?:process\.env[^\n]{0,40}?(?:可读|能读|读到|读取)|(?:可读|能读|读取)[^\n]{0,40}?process\.env)/g,
  },
  { id: 'credential-adminkey', level: 'warn', re: /\badminKey\b/g },
  {
    id: 'deploy-dir',
    level: 'warn',
    re: /(?<![A-Za-z0-9])(?:\/(?:etc|srv|opt|var\/lib)\/[A-Za-z0-9._-]+|(?:Program Files|ProgramData)[\\/]|AppData[\\/](?:Local[\\/])?Programs[\\/])/g,
  },
]

export function scanLine(line) {
  const hits = []
  for (const rule of RULES) {
    for (const match of line.matchAll(rule.re)) {
      hits.push({
        rule: rule.id,
        level: rule.level,
        start: match.index,
        end: match.index + match[0].length,
        match: match[0],
      })
    }
  }
  // 同一段文本只留最具体的一条，127.0.0.1:port 不重复报 ipv4。
  return hits
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter(
      (hit, i, all) =>
        !all.some(
          (other, j) =>
            j !== i &&
            other.start <= hit.start &&
            other.end >= hit.end &&
            other.end - other.start > hit.end - hit.start,
        ),
    )
}

export function scanText(text) {
  return text
    .split(/\r?\n/)
    .flatMap((line, i) => scanLine(line).map((hit) => ({ line: i + 1, ...hit })))
}

const isCandidate = (file) => file.endsWith('.md') || /(?:^|\/)contract-approval[^/]*\.json$/.test(file)

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

function parseArgs(argv) {
  const opts = { mode: 'default', baseRef: '', root: process.cwd() }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--all') {
      opts.mode = 'all'
    } else if (arg === '--changed') {
      const ref = argv[++i]
      if (!ref || ref.startsWith('--')) throw new Error('--changed 需要 baseRef')
      opts.mode = 'changed'
      opts.baseRef = ref
    } else if (arg === '--root') {
      const dir = argv[++i]
      if (!dir) throw new Error('--root 需要目录')
      opts.root = resolve(dir)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return opts
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('用法：node scripts/check-public-text.mjs [--all | --changed <baseRef>] [--root <dir>]')
    console.error(error.message)
    process.exit(2)
  }

  const files = git(opts.root, ['ls-files', '-z']).split('\0').filter((file) => file && isCandidate(file))
  let errors = 0
  let warns = 0
  const errorFiles = new Set()
  for (const file of files) {
    let text
    try {
      text = readFileSync(join(opts.root, file), 'utf8')
    } catch {
      continue // 已删除的跟踪文件
    }
    for (const hit of scanText(text)) {
      console.log(`${file}:${hit.line}: ${hit.level} ${hit.rule} ${hit.match}`)
      if (hit.level === 'error') {
        errors++
        errorFiles.add(file)
      } else {
        warns++
      }
    }
  }

  let failed = false
  if (opts.mode === 'all') {
    failed = errors > 0
  } else if (opts.mode === 'changed') {
    const changed = new Set(
      git(opts.root, ['diff', '--name-only', opts.baseRef]).split(/\r?\n/).filter(Boolean),
    )
    failed = [...errorFiles].some((file) => changed.has(file))
  }
  console.log(`扫描 ${files.length} 个文件：error ${errors} 条，warn ${warns} 条${failed ? '，未通过' : ''}`)
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
