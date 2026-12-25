import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export function gitBlobSha1(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  return createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex')
}

export function compareBlobShas(local, upstream) {
  const counts = { identical: 0, differ: 0, missing: 0, extra: 0 }
  const details = []
  for (const [path, upstreamSha] of upstream) {
    const localSha = local.get(path)
    if (localSha === undefined) {
      counts.missing += 1
      details.push(`missing ${path}`)
    } else if (localSha === upstreamSha) {
      counts.identical += 1
    } else {
      counts.differ += 1
      details.push(`differ ${path}`)
    }
  }
  for (const path of local.keys()) {
    if (!upstream.has(path)) {
      counts.extra += 1
      details.push(`extra ${path}`)
    }
  }
  return { counts, details: details.sort() }
}

function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return listFiles(full, base)
    return entry.isFile() ? [relative(base, full).split(sep).join('/')] : []
  })
}

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

export function parseUpstreamTree(raw, label = '上游') {
  let tree
  try {
    tree = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${label} git tree 不是合法 JSON：${error instanceof Error ? error.message : error}`)
  }
  if (tree.truncated) throw new Error(`${label} git tree 被截断，无法完整比对`)
  const blobs = (tree.tree ?? []).filter((entry) => entry.type === 'blob' && entry.path.startsWith('src/'))
  if (blobs.length === 0) throw new Error(`${label} git tree 不含 src/ 文件，无法比对`)
  return new Map(blobs.map((entry) => [entry.path, entry.sha]))
}

export function fetchUpstreamTree(ownerRepo, sha, runGh = defaultGh) {
  const label = `上游 ${ownerRepo}@${sha}`
  let raw
  try {
    raw = runGh(['api', `repos/${ownerRepo}/git/trees/${encodeURIComponent(sha)}?recursive=1`])
  } catch (error) {
    const stderr = error?.stderr?.toString().trim()
    throw new Error(`gh api 取${label} 失败：${stderr || error?.message || error}`)
  }
  return parseUpstreamTree(raw, label)
}

const USAGE = '用法：node scripts/deployment-facts.mjs <部署根目录> [--upstream <owner/repo> <sha>]'
const HELP = `${USAGE}

读取 <部署根目录>/resources/app/package.json 的版本。
读取 <部署根目录>/resources/app/build/cortico/src 的文件清单。

  --upstream <owner/repo> <sha>  用 gh api 取上游该提交的 git tree，与本地 src/ 按 git blob sha1 比对
      identical  字节相同
      differ     字节不同
      missing    上游有、本地没有。应用构建会裁剪上游文件，所以 missing 不表示部署改过
      extra      本地有、上游没有
      只有 differ 表示字节不同

  --help                         显示本帮助

示例：
  node scripts/deployment-facts.mjs <部署根目录>
  node scripts/deployment-facts.mjs <部署根目录> --upstream <owner/repo> <sha>`

export function main(args = process.argv.slice(2), runGh = defaultGh) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP)
    return 0
  }
  const fail = (message) => {
    console.error(`错误：${message}`)
    return 1
  }
  let deployRoot
  let upstream
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--upstream') {
      const ownerRepo = args[(i += 1)]
      const sha = args[(i += 1)]
      if (!ownerRepo || !sha) return fail('--upstream 需要 <owner/repo> <sha>')
      upstream = { ownerRepo, sha }
    } else if (deployRoot === undefined) {
      deployRoot = args[i]
    } else {
      return fail(`未知参数：${args[i]}`)
    }
  }
  if (!deployRoot) return fail(USAGE)

  const root = resolve(deployRoot)
  if (!existsSync(root) || !statSync(root).isDirectory()) return fail(`部署目录不存在：${root}`)
  const manifestPath = join(root, 'resources', 'app', 'package.json')
  if (!existsSync(manifestPath)) return fail(`找不到 ${manifestPath}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return fail(`无法解析 ${manifestPath}：${error instanceof Error ? error.message : error}`)
  }

  const corticoDir = join(root, 'resources', 'app', 'build', 'cortico')
  const corticoExists = existsSync(corticoDir)
  const srcDir = join(corticoDir, 'src')
  const files = listFiles(srcDir)
  console.log(`name: ${manifest.name}`)
  console.log(`version: ${manifest.version}`)
  console.log(`resources/app/build/cortico exists: ${corticoExists}`)
  console.log(`resources/app/build/cortico/src files: ${files.length}`)

  if (!upstream) return 0
  console.log(`upstream: ${upstream.ownerRepo}@${upstream.sha}`)
  let upstreamMap
  try {
    upstreamMap = fetchUpstreamTree(upstream.ownerRepo, upstream.sha, runGh)
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  const localMap = new Map(files.map((file) => [`src/${file}`, gitBlobSha1(readFileSync(join(srcDir, file)))]))
  const { counts, details } = compareBlobShas(localMap, upstreamMap)
  console.log(`identical: ${counts.identical}`)
  console.log(`differ: ${counts.differ}`)
  console.log(`missing: ${counts.missing}`)
  // 应用构建会裁剪上游文件，missing 不表示部署改过。
  if (counts.missing > 0) console.log('missing 说明：应用构建裁剪了这些上游文件，只有 differ 才表示字节不同')
  console.log(`extra: ${counts.extra}`)
  for (const detail of details) console.log(detail)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
