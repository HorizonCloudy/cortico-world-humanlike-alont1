import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GIT_DIFF_GUARD_ARGS, newlineCaliberError } from './git-diff.mjs'

// 候选范围：跟踪的 *.md（含大写 .MD）、contract-approval*.json 与 *.html/*.htm。
// 跟踪 HTML 纳入扫描（其中可能有真实地址），读入时剥掉 data: URI，
// 避免内联 SVG 路径数字被误当成 IPv4。
//
// 这是启发式扫描器，不是无泄露证明。已知限制见 docs/agents/public-text-gate.md。

const normalizeWidth = (line) =>
  line
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    // 全角句点只在数字之间当小数点，不动中文句末。
    .replace(/(?<=\d)[\u3002\uFF61](?=\d)/g, '.')

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|0?\\d{1,2})'
// 左边界挡住更长的数字串，但放过省略号后的地址（...8.8.8.8）。
const IPV4_RE = new RegExp(
  `(?:(?<![\\d.])|(?<=\\.\\.))(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}(?![\\d]|\\.\\d)`,
  'g',
)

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
  const before = line.slice(0, start)
  const after = line.slice(start + match.length)
  const url = /[a-z][a-z0-9+.-]*:\/\/[^\s]*$/i.exec(before)
  let isUrlHost = false
  if (url) {
    const afterScheme = url[0].replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    isUrlHost = /^(?:[^/@\s]*@)?$/.test(afterScheme)
  }
  const isHostPort = /^\]?:\d{1,5}(?!\d)/.test(after)
  // 地址位置一律按地址判，版本号豁免只用于裸数字。
  if (!isUrlHost && !isHostPort && (isVersionHeadingLine(line) || isVersionForm(line, start, start + match.length, match))) {
    return null
  }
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
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  return (isUrlHost || isHostPort) && !isCidr && !nonPublic ? 'error' : 'warn'
}

// 系统公共目录、服务账号与占位词不是真实账号名。
const PUBLIC_USER_NAMES =
  /^(?:Shared|Public|Default(?: User)?|All Users|defaultuser0|systemprofile|LocalService|NetworkService|Windows|ProgramData)$/i
const PLACEHOLDER_NAMES = /^(?:user|username|name|yourname|your name|example)$/i

const isAccountName = (raw, terminal) => {
  // 段尾标点不算名字的一部分：Public. 与 user。都要认出是公共目录与占位词。
  const strip = (s) => s.trim().replace(/[.,;:!?。、，；：！？]+$/, '')
  const name = strip(raw)
  if (!name) return false
  if (/^[$%<{~*?[(.:]/.test(name)) return false
  const known = (s) => PUBLIC_USER_NAMES.test(s) || PLACEHOLDER_NAMES.test(s)
  if (known(name)) return false
  // 只有开放式结尾才可能是「名字 + 正文」，这时才看首词。
  // 分隔符或收尾符都表示这一段名字完整，Public Smith 就是真账号。
  if (terminal !== 'open') return true
  return !known(strip(name.split(/\s+/)[0]))
}

// 段内字符：非空白、非引号括号、非路径分隔符。
const SEG = String.raw`[^\s\`'"<>|)\\/]`
// 续词另排除冒号，否则「和 C:」会被当成续词，把下一条路径吞进本段。
const CONT = String.raw`[^\s\`'"<>|)\\/:]`
// 收尾符：闭合引号、反引号、括号、尖括号、竖线。段落在这些符号上说明名字已完整。
const CLOSE = String.raw`[\`'"<>|)]`
// 段边界：分隔符、行尾或收尾符。
const AT_BOUNDARY = String.raw`(?=[\\/]|$|${CLOSE})`
// 账号名段：收全部分隔符前的词，词数与词间空格数都不限（Alice  Jane 也是账号）。
const ACCOUNT = String.raw`${SEG}+(?: +${CONT}+)*`
// 账号锚点只写一遍。末尾的分隔符用前瞻判断，不吃掉，否则下一个锚点找不到自己的前置分隔符。
const USER_ANCHOR = String.raw`(?:Users|home)[\\/]+(${ACCOUNT})`

// 锚点后面的第一个字符决定这一段怎么收尾。
const TERMINAL = new RegExp(`^(${String.raw`[\\/]`}|${CLOSE})`)
const terminalOf = (text, end) => {
  const at = TERMINAL.exec(text.slice(end))
  if (at === null) return 'open'
  return at[1] === '\\' || at[1] === '/' ? 'path' : 'quoted'
}

const anchorRe = new RegExp(String.raw`(?:^|[\\/]+)${USER_ANCHOR}`, 'gi')
// 盘符根下紧跟 AppData 时，前面那一段是账号名。共享名与裸 AppData 不算。
const appDataRe = new RegExp(String.raw`^[A-Za-z]:[\\/]+(${ACCOUNT})[\\/]+AppData(?=[\\/]|$)`, 'i')

const hasRealUserSegment = (text) => {
  for (const m of text.matchAll(anchorRe)) {
    if (isAccountName(m[1], terminalOf(text, m.index + m[0].length))) return true
  }
  const appData = appDataRe.exec(text)
  return appData !== null && isAccountName(appData[1], 'path')
}

// 从匹配起点取一段路径，不看到行尾：否则同行后面的真实路径会污染前面的通用路径。
// 续词后面必须落到段边界，所以 `C:\Users\All Users` 这类闭合写法收全。
const PATH_WINDOW = new RegExp(
  String.raw`^[^\s\`'"<>|)]*(?:(?: +${CONT}+)+${AT_BOUNDARY}[^\s\`'"<>|)]*)*`,
)
const pathWindow = (line, start) => {
  const taken = PATH_WINDOW.exec(line.slice(start))?.[0] ?? ''
  // 把紧跟的收尾符带进窗口，否则 terminalOf 看不到它，完整名字会被当成开放式结尾。
  const next = line.charAt(start + taken.length)
  return new RegExp(CLOSE).test(next) ? taken + next : taken
}

// 盘符：大写字母任意位置都认（pathC:\Users 是真路径）；小写只在前面不是字母时认，
// 否则 workspace:/ 与 file:/ 的尾字母会被当成盘符。
const DRIVE = String.raw`(?:(?<![A-Za-z])[A-Za-z]|[A-Z]):[\\/]`

export const RULES = [
  {
    id: 'drive-path',
    path: true,
    re: new RegExp(String.raw`${DRIVE}[^\s\`'"<>|)]*`, 'g'),
    level: (match, line, start) => (hasRealUserSegment(pathWindow(line, start)) ? 'error' : 'warn'),
  },
  {
    id: 'user-dir',
    path: true,
    // 要求账号名段，放过 /home/ 这类目录说明。允许 /mnt/<盘符>/Users。
    re: new RegExp(String.raw`[\\/]+(?:mnt[\\/]+[a-z][\\/]+)?${USER_ANCHOR}`, 'gi'),
    level: (match, line, start) => (hasRealUserSegment(pathWindow(line, start)) ? 'error' : null),
  },
  {
    id: 'unc-path',
    path: true,
    // 排除 \\.\ 设备命名空间与 \\n\\t 这类转义对。
    re: /\\\\(?!\.\\)(?:\?\\UNC\\)?[A-Za-z0-9._$-]+\\(?![\\])[^\s`'"<>|)]*/gi,
    level: (match, line, start) => (hasRealUserSegment(pathWindow(line, start)) ? 'error' : 'warn'),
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
    path: true,
    level: 'warn',
    re: /(?<![A-Za-z0-9])(?:\/(?:etc|srv|opt|var\/lib)\/[A-Za-z0-9._-]+|(?:Program Files|ProgramData)[\\/]|AppData[\\/](?:Local[\\/])?(?:Programs|Temp)[\\/])/g,
  },
]

// 路径类规则跳过 URL 与 HTTP 路由上下文。file: 后面仍是本机路径，不跳过。
// 名单由 RULES 推导，别手抄第二份。
const PATH_RULES = new Set(RULES.filter((rule) => rule.path).map((rule) => rule.id))
const blank = (s) => ' '.repeat(s.length)
const maskUrls = (line) =>
  line
    // 单字母盘符不是 scheme，所以 scheme 至少两个字符。JSON 的 \/ 转义也认。
    .replace(/\b(?!file:)[a-z][a-z0-9+.-]+:(?:\\?\/){2}[^\s`'"<>|]*/gi, blank)
    .replace(/^\s*(?:GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH)\s+\S+/gi, blank)
    .replace(/^\s*(?:location|rewrite|try_files|return|proxy_pass)\b.*/gi, blank)

export function scanLine(line) {
  const normalized = normalizeWidth(line)
  const masked = maskUrls(normalized)
  const hits = []
  for (const rule of RULES) {
    const subject = PATH_RULES.has(rule.id) ? masked : normalized
    for (const match of subject.matchAll(rule.re)) {
      // level 也要看掩过的行，否则 URL 会从回调里绕回来。
      const level = typeof rule.level === 'function' ? rule.level(match[0], subject, match.index) : rule.level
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
  // 但 warn 不得吞掉被它包含的 error。
  return hits
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter(
      (hit, i, all) =>
        !all.some(
          (other, j) =>
            j !== i &&
            other.start <= hit.start &&
            other.end >= hit.end &&
            other.end - other.start > hit.end - hit.start &&
            (other.level === 'error' || hit.level !== 'error'),
        ),
    )
}

export function scanText(text) {
  return text
    .split(/\r?\n/)
    .flatMap((line, i) => scanLine(line).map((hit) => ({ line: i + 1, ...hit })))
}

export const isCandidate = (file) =>
  /\.md$/i.test(file) ||
  /\.html?$/i.test(file) ||
  /(?:^|\/)contract-approval[^/]*\.json$/.test(file)

// 只剥真正的 data: URI。MIME 可以为空，但 data: 后跟空格不是 URI。
const DATA_BODY = '(?:[a-z0-9.+-]+\\/|(?=[,;]))'
export const stripDataUris = (text) =>
  text
    .replace(new RegExp(`url\\(\\s*["']?data:${DATA_BODY}[^\\r\\n)]*["']?\\s*\\)`, 'gi'), 'url()')
    .replace(new RegExp(`(=\\s*")data:${DATA_BODY}[^"\\r\\n]*"`, 'gi'), '$1"')
    .replace(new RegExp(`(=\\s*')data:${DATA_BODY}[^'\\r\\n]*'`, 'gi'), "$1'")
    .replace(new RegExp(`(?<![A-Za-z0-9_-])data:${DATA_BODY}[^\\s"'<>)]*`, 'gi'), '')

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

const GIT_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

// git 给含双引号、制表符等字符的路径加引号并转义。这里把引号路径还原为真实路径。
export function decodeGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw
  const body = raw.slice(1, -1)
  const bytes = []
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch !== '\\') {
      const point = body.codePointAt(i)
      const width = point > 0xffff ? 2 : 1
      bytes.push(...Buffer.from(body.slice(i, i + width), 'utf8'))
      i += width - 1
      continue
    }
    const next = body[i + 1]
    if (next !== undefined && next in GIT_ESCAPES) {
      bytes.push(GIT_ESCAPES[next])
      i += 1
      continue
    }
    if (next !== undefined && next >= '0' && next <= '7') {
      let octal = next
      let j = i + 2
      while (octal.length < 3 && j < body.length && body[j] >= '0' && body[j] <= '7') {
        octal += body[j]
        j += 1
      }
      const value = parseInt(octal, 8)
      if (value > 255) throw new Error(`八进制转义超出字节：${octal}`)
      bytes.push(value)
      i = j - 1
      continue
    }
    throw new Error(`未知转义：\\${next ?? ''}`)
  }
  return Buffer.from(bytes).toString('utf8')
}

// 按 hunk 的新增行数消费内容，只在 hunk 外识别文件头。
// 否则内容里的 +++ 行会被当成文件头，把后续 hunk 归到别的文件。
export function parseAddedByFile(diff) {
  const byFile = new Map()
  const wholeFiles = new Set() // 整份文件都算新增：新增文件，或从非候选范围重命名进来。
  let file = null
  let next = 0
  let remaining = 0
  let renameFrom = null
  let isNewFile = false
  for (const raw of diff.split(/\r?\n/)) {
    if (remaining === 0 && raw.startsWith('diff --git ')) {
      file = null
      renameFrom = null
      isNewFile = false
      continue
    }
    if (remaining === 0 && raw.startsWith('rename from ')) {
      renameFrom = decodeGitPath(raw.slice('rename from '.length))
      continue
    }
    if (remaining === 0 && raw.startsWith('rename to ')) {
      // 纯重命名没有 +++ 头，目标路径只在这里出现。
      file = decodeGitPath(raw.slice('rename to '.length))
      if (!byFile.has(file)) byFile.set(file, new Set())
      if (renameFrom !== null && !isCandidate(renameFrom)) wholeFiles.add(file)
      continue
    }
    if (remaining === 0 && raw.startsWith('new file mode ')) {
      isNewFile = true
      continue
    }
    if (remaining === 0 && raw.startsWith('+++ ')) {
      const path = raw.slice(4).trim()
      file = path === '/dev/null' ? null : decodeGitPath(path).replace(/^b\//, '')
      if (!file) continue
      if (!byFile.has(file)) byFile.set(file, new Set())
      // 新增文件，或从非候选范围重命名进来：整份文件都算新增。
      if (isNewFile || (renameFrom !== null && !isCandidate(renameFrom))) wholeFiles.add(file)
      continue
    }
    if (raw.startsWith('@@ ')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw)
      remaining = hunk && file ? (hunk[2] === undefined ? 1 : Number(hunk[2])) : 0
      if (hunk) next = Number(hunk[1])
      continue
    }
    if (remaining === 0 || !file) continue
    // \ No newline at end of file 是标记行，不消费新增计数，也不能中断 hunk。
    if (raw.startsWith('\\')) continue
    if (raw.startsWith('+')) {
      byFile.get(file).add(next++)
      remaining -= 1
    } else if (raw.startsWith(' ')) {
      next += 1
      remaining -= 1
    } else if (!raw.startsWith('-')) {
      remaining = 0
    }
  }
  return { byFile, wholeFiles }
}

export function addedLinesOf(root, baseRef, cached = false) {
  const args = [
    ...GIT_DIFF_GUARD_ARGS,
    ...(cached ? ['--cached'] : []),
    '-U0',
    '-M20%',
    '--text',
  ]
  if (baseRef) args.push(baseRef)
  return parseAddedByFile(git(root, args))
}

export const decodeText = (bytes) => {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  return bytes.toString('utf8')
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

  // --root 归一到仓库根，ls-files 与 diff 的路径基准才一致。
  opts.root = git(opts.root, ['rev-parse', '--show-toplevel']).trim()
  const added = opts.mode === 'changed' ? addedLinesOf(opts.root, opts.baseRef) : null

  const files = git(opts.root, ['ls-files', '-z']).split('\0').filter((file) => file && isCandidate(file))
  let errors = 0
  let warns = 0
  let failed = false
  for (const file of files) {
    let bytes
    let text
    try {
      bytes = readFileSync(join(opts.root, file))
      text = decodeText(bytes)
    } catch {
      continue // 已删除的跟踪文件
    }
    // 只有部分改动需要逐行映射。整份新增直接按解码后行号扫描。
    const partialAdded = added && !added.wholeFiles.has(file) ? added.byFile.get(file) : null
    if (partialAdded && partialAdded.size > 0) {
      const caliberError = newlineCaliberError(file, bytes, text)
      if (caliberError) {
        console.log(caliberError)
        errors++
        failed = true
        continue
      }
    }
    if (/\.html?$/i.test(file)) text = stripDataUris(text)
    for (const hit of scanText(text)) {
      console.log(`${file}:${hit.line}: ${hit.level} ${hit.rule} ${hit.match}`)
      if (hit.level === 'error') {
        errors++
        if (opts.mode === 'all') failed = true
        if (added && (added.wholeFiles.has(file) || added.byFile.get(file)?.has(hit.line))) failed = true
      } else {
        warns++
      }
    }
  }

  console.log(`扫描 ${files.length} 个文件：error ${errors} 条，warn ${warns} 条${failed ? '，未通过' : ''}`)
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()