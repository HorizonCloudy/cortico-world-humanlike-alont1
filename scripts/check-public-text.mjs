import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// 候选范围：跟踪的 *.md（含大写 .MD）、contract-approval*.json 与 *.html/*.htm。
// 跟踪 HTML 纳入扫描（其中可能有真实地址），读入时剥掉 data: URI，
// 避免内联 SVG 路径数字被误当成 IPv4。

const normalizeWidth = (line) =>
  line
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|0?\\d{1,2})'
const IPV4_RE = new RegExp(`(?<![\\d.])(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}(?![\\d]|\\.\\d)`, 'g')

const octets = (ip) => ip.split('.').map(Number)

const isVersionHeadingLine = (line) => {
  const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*$/.exec(line)
  if (!heading) return false
  const token = /^(\[?[vV]?\d+(?:\.\d+){2,}\]?)/.exec(heading[1])
  if (!token) return false
  const raw = token[1]
  const parts = octets(raw.replace(/^\[/, '').replace(/\]$/, '').replace(/^[vV]/, ''))
  const rest = heading[1].slice(raw.length)
  // 带 v、方括号或日期/元信息的标题按版本号处理。
  if (/^\[?[vV]/.test(raw) || /·|[-–—]\s*\d{4}-\d{2}-\d{2}|^[\s(]*\d{4}-\d{2}-\d{2}/.test(rest)) return true
  // 无前后缀的整行标题只放过形如 0.7.9.1 的版本，避免放过 ## 192.0.2.10。
  return parts[0] === 0 && parts.some((n) => n !== 0)
}

const isVersionForm = (line, start, end, match) => {
  const before = line.slice(0, start)
  const after = line.slice(end)
  const parts = octets(match)
  // v 前缀（含 release tag URL 里的 /v1.2.3.4）。
  if (/(?:^|[^A-Za-z])[vV]$/.test(before)) return true
  // 方括号或反引号包裹的版本号；文档里的 [192.168.1.10] 仍按 IP 处理。
  if (
    ((before.endsWith('[') && after.startsWith(']')) ||
      (before.endsWith('`') && after.startsWith('`'))) &&
    parts.every((n) => n <= 9)
  ) {
    return true
  }
  // 版本 / version / tag / release 紧邻上下文。
  if (/(?:^|[^A-Za-z])(?:版本号?|versions?|tags?|releases?)[\s:：/\-*_`|]*[vV]?$/i.test(before)) return true
  // 预发布或构建元数据后缀。
  if (/^-(?:rc|alpha|beta|pre|dev)(?:[.\d-]|$)/i.test(after) || after.startsWith('+')) return true
  return false
}

const classifyIpv4 = (match, line, start) => {
  if (isVersionHeadingLine(line) || isVersionForm(line, start, start + match.length, match)) return null
  const before = line.slice(0, start)
  const after = line.slice(start + match.length)
  const url = /[a-z][a-z0-9+.-]*:\/\/[^\s]*$/i.exec(before)
  let isUrlHost = false
  if (url) {
    const afterScheme = url[0].replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    isUrlHost = /^(?:[^/@\s]*@)?$/.test(afterScheme)
  }
  const isHostPort = !url && /^:\d{1,5}(?!\d)/.test(after)
  const isCidr = !isUrlHost && /^\/\d{1,3}(?!\d)/.test(after)
  const [a, b, c] = octets(match)
  const nonPublic =
    a === 0 ||
    a === 127 ||
    a >= 224 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  return (isUrlHost || isHostPort) && !isCidr && !nonPublic ? 'error' : 'warn'
}

export const RULES = [
  {
    id: 'drive-path',
    // 单个冒号后跟分隔符；只挡 :// 协议，不挡 JSON 里的 C:\\Users。
    re: /[A-Za-z]:(?!\/\/)[\\/][^\s`'"<>|)]*/g,
    level: (match) =>
      /(?:^|[\\/])(?:Users|AppData|home)(?:[\\/]|$)/i.test(match) ? 'error' : 'warn',
  },
  {
    id: 'user-dir',
    re: /(?<![A-Za-z0-9])[\\/](?:Users|home)(?:[\\/]|$)[^\s`'"<>|)]*/gi,
    level: 'error',
  },
  {
    id: 'unc-path',
    re: /\\\\[A-Za-z0-9._-]+\\[^\s`'"<>|)]*/g,
    level: 'error',
  },
  { id: 'ipv4', re: IPV4_RE, level: classifyIpv4 },
  {
    id: 'loopback-port',
    re: /(?:\b(?:localhost|127(?:\.\d{1,3}){3}):\d{1,5}\b|\[::1\](?::\d{1,5})?)/gi,
    level: 'warn',
  },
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
  const normalized = normalizeWidth(line)
  const hits = []
  for (const rule of RULES) {
    for (const match of normalized.matchAll(rule.re)) {
      const level = typeof rule.level === 'function' ? rule.level(match[0], normalized, match.index) : rule.level
      if (!level) continue
      hits.push({
        rule: rule.id,
        level,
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

const isCandidate = (file) =>
  /\.md$/i.test(file) ||
  /\.html?$/i.test(file) ||
  /(?:^|\/)contract-approval[^/]*\.json$/.test(file)

const stripDataUris = (text) =>
  text
    .replace(/url\(\s*["']?data:[^\r\n)]*["']?\s*\)/gi, 'url()')
    .replace(/(=\s*")data:[^"\r\n]*"/gi, '$1"')
    .replace(/(=\s*')data:[^'\r\n]*'/gi, "$1'")
    .replace(/data:[^\s"'<>)]*/gi, '')

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function parseAddedLines(diff) {
  const lines = new Set()
  let next = 0
  let inHunk = false
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith('@@ ')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
      inHunk = Boolean(hunk)
      if (hunk) next = Number(hunk[1])
      continue
    }
    if (!inHunk) continue
    if (raw.startsWith('+')) {
      lines.add(next++)
    } else if (raw.startsWith(' ')) {
      next++
    }
  }
  return lines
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

  const changed =
    opts.mode === 'changed'
      ? new Set(git(opts.root, ['diff', '-z', '--name-only', opts.baseRef]).split('\0').filter(Boolean))
      : null
  const addedByFile = new Map()
  const addedLines = (file) => {
    if (!addedByFile.has(file)) {
      const diff = git(opts.root, [
        '--literal-pathspecs',
        '-c',
        'core.quotePath=false',
        'diff',
        '-U0',
        '--no-color',
        '--no-ext-diff',
        opts.baseRef,
        '--',
        file,
      ])
      addedByFile.set(file, parseAddedLines(diff))
    }
    return addedByFile.get(file)
  }

  const files = git(opts.root, ['ls-files', '-z']).split('\0').filter((file) => file && isCandidate(file))
  let errors = 0
  let warns = 0
  let failed = false
  for (const file of files) {
    let text
    try {
      text = readFileSync(join(opts.root, file), 'utf8')
    } catch {
      continue // 已删除的跟踪文件
    }
    if (/\.html?$/i.test(file)) text = stripDataUris(text)
    for (const hit of scanText(text)) {
      console.log(`${file}:${hit.line}: ${hit.level} ${hit.rule} ${hit.match}`)
      if (hit.level === 'error') {
        errors++
        if (opts.mode === 'all') failed = true
        if (opts.mode === 'changed' && changed?.has(file) && addedLines(file).has(hit.line)) failed = true
      } else {
        warns++
      }
    }
  }

  console.log(`扫描 ${files.length} 个文件：error ${errors} 条，warn ${warns} 条${failed ? '，未通过' : ''}`)
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()