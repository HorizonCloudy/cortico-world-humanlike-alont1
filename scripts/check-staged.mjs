import { execFileSync, spawnSync } from 'node:child_process'
import { addedLinesOf, decodeText, isCandidate, scanText, stripDataUris } from './check-public-text.mjs'

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const hasHead = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, stdio: 'ignore' }).status === 0
let parsed
try {
  parsed = addedLinesOf(root, hasHead ? 'HEAD' : null, true)
} catch (error) {
  console.log(`引号路径解码失败：${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

const output = []
let errors = 0
let warns = 0

const { byFile, wholeFiles } = parsed
const candidates = new Set()
for (const [file, lines] of byFile) {
  if (isCandidate(file) && (wholeFiles.has(file) || lines.size > 0)) candidates.add(file)
}
for (const file of wholeFiles) if (isCandidate(file)) candidates.add(file)

const countNewlineBytes = (bytes) => {
  let count = 0
  for (const byte of bytes) if (byte === 0x0a) count += 1
  return count
}

for (const file of candidates) {
  // 读暂存区，不读工作区。工作区已还原时仍能拦下会进入提交的新增泄露。
  const bytes = execFileSync('git', ['show', '--no-color', `:${file}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
  const text = decodeText(bytes)
  const added = wholeFiles.has(file) ? null : byFile.get(file)
  // git 按原始字节计行号。UTF-16 的 0x0A 可能落在字符中间，口径不一致时不猜行号。
  if (added) {
    const rawNewlines = countNewlineBytes(bytes)
    const decodedNewlines = (text.match(/\n/g) ?? []).length
    if (rawNewlines !== decodedNewlines) {
      output.push(`${file}: 行号口径不一致（原始字节 ${rawNewlines} 处换行，解码后 ${decodedNewlines} 处），无法判定新增行`)
      errors += 1
      continue
    }
  }
  const scanBody = /\.html?$/i.test(file) ? stripDataUris(text) : text
  for (const hit of scanText(scanBody)) {
    if (added && !added.has(hit.line)) continue
    output.push(`${file}:${hit.line}: ${hit.level} ${hit.rule} ${hit.match}`)
    if (hit.level === 'error') errors++
    else warns++
  }
}

if (errors === 0) process.exit(0)
console.log(output.join('\n'))
console.log(`暂存区扫描 ${candidates.size} 个文件：error ${errors} 条，warn ${warns} 条，未通过`)
process.exit(1)
