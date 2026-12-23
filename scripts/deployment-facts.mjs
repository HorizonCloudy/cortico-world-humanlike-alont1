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

function fail(message) {
  console.error(`错误：${message}`)
  process.exit(1)
}

function fetchUpstreamTree(ownerRepo, sha) {
  let raw
  try {
    raw = execFileSync('gh', ['api', `repos/${ownerRepo}/git/trees/${encodeURIComponent(sha)}?recursive=1`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (error) {
    fail(`gh api 取上游树失败：${error.stderr?.toString().trim() || error.message}`)
  }
  const tree = JSON.parse(raw)
  if (tree.truncated) fail('上游 git tree 被截断，无法完整比对')
  return new Map(
    (tree.tree ?? [])
      .filter((entry) => entry.type === 'blob' && entry.path.startsWith('src/'))
      .map((entry) => [entry.path, entry.sha]),
  )
}

function main() {
  const args = process.argv.slice(2)
  let deployRoot
  let upstream
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--upstream') {
      const ownerRepo = args[(i += 1)]
      const sha = args[(i += 1)]
      if (!ownerRepo || !sha) fail('--upstream 需要 <owner/repo> <sha>')
      upstream = { ownerRepo, sha }
    } else if (deployRoot === undefined) {
      deployRoot = args[i]
    } else {
      fail(`未知参数：${args[i]}`)
    }
  }
  if (!deployRoot) fail('用法：node scripts/deployment-facts.mjs <部署根目录> [--upstream <owner/repo> <sha>]')

  const root = resolve(deployRoot)
  if (!existsSync(root) || !statSync(root).isDirectory()) fail(`部署目录不存在：${root}`)
  const manifestPath = join(root, 'resources', 'app', 'package.json')
  if (!existsSync(manifestPath)) fail(`找不到 ${manifestPath}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    fail(`无法解析 ${manifestPath}：${error instanceof Error ? error.message : error}`)
  }

  const corticoDir = join(root, 'resources', 'app', 'build', 'cortico')
  const corticoExists = existsSync(corticoDir)
  const srcDir = join(corticoDir, 'src')
  const files = listFiles(srcDir)
  console.log(`name: ${manifest.name}`)
  console.log(`version: ${manifest.version}`)
  console.log(`resources/app/build/cortico exists: ${corticoExists}`)
  console.log(`resources/app/build/cortico/src files: ${files.length}`)

  if (!upstream) return
  const upstreamMap = fetchUpstreamTree(upstream.ownerRepo, upstream.sha)
  const localMap = new Map(files.map((file) => [`src/${file}`, gitBlobSha1(readFileSync(join(srcDir, file)))]))
  const { counts, details } = compareBlobShas(localMap, upstreamMap)
  console.log(`identical: ${counts.identical}`)
  console.log(`differ: ${counts.differ}`)
  console.log(`missing: ${counts.missing}`)
  console.log(`extra: ${counts.extra}`)
  for (const detail of details) console.log(detail)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
