/**
 * 单文件 bundle：纯 TS sha256、固定形状摘要、版本兼容与 packMeta。
 * 哈希与 node:crypto 独立对照；不读磁盘、不执行包内代码。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  BUNDLE_ERROR_CODES,
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  buildBundle,
  bundleDigest,
  bundleText,
  compareCodePoints,
  minimalPackFiles,
  normalizeBundleFiles,
  parseBundle,
  sortBundleFiles,
  validatePack,
  verifyBundle,
} from '../src/index.ts'
import { MIN_BUNDLE_FORMAT_VERSION, bundleContentOf } from '../src/bundle.ts'
import { sha256Hex } from '../src/hash.ts'
import type { BundleContent, ImplementationInfo, PackFile } from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const validPack = (): PackFile[] => minimalPackFiles()

function playbookOf(files: PackFile[]) {
  const result = validatePack({ files }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) throw new Error('夹具不合法')
  return result.playbook
}

const code = (value: { ok: boolean; code?: string }): string => (value.ok ? 'OK' : (value.code ?? ''))

test('sha256Hex：与 node:crypto 逐项一致（含中文、emoji、落单代理）', () => {
  const cases = ['', 'abc', '中文', '😀', 'a中😀b', '\u{10ffff}', 'x\uD800y', '\uDC00', 'a'.repeat(1000)]
  for (const text of cases) {
    const expected = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
    assert.equal(sha256Hex(text), expected, JSON.stringify(text))
  }
  // 分组边界：55/56/63/64/65 字节附近是补位的经典错点，逐长度对照。
  for (let length = 0; length <= 130; length += 1) {
    const text = 'a'.repeat(length)
    const expected = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
    assert.equal(sha256Hex(text), expected, `length ${length}`)
  }
})

test('build → text → parse：往返得到同一内容与摘要', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  const bundle = buildBundle(files, playbook)
  const parsed = parseBundle(bundleText(bundle))
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason)
  if (!parsed.ok) return
  assert.equal(parsed.bundle.formatVersion, BUNDLE_FORMAT_VERSION)
  assert.equal(parsed.bundle.manifest.digest, bundle.manifest.digest)
  assert.deepEqual(parsed.bundle.files, sortBundleFiles(files))
})

test('文件顺序不影响摘要：先排序再算', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  const shuffled = [...files].reverse()
  assert.equal(buildBundle(files, playbook).manifest.digest, buildBundle(shuffled, playbook).manifest.digest)
})

test('v1 旧 bundle 仍可解析，摘要按它自己的版本重算', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  const content: BundleContent = {
    format: BUNDLE_FORMAT,
    formatVersion: MIN_BUNDLE_FORMAT_VERSION,
    createdWith: { workshop: 'cortico-world-humanlike-workshop', schemaVersion: 1, worldApi: 6 },
    pack: {
      id: playbook.id,
      version: playbook.version,
      schemaVersion: playbook.schemaVersion,
      hostApi: playbook.hostApi,
    },
    files: sortBundleFiles(files),
  }
  const text = JSON.stringify({ ...content, manifest: { algorithm: 'sha256', digest: bundleDigest(content) } })
  const parsed = parseBundle(text)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason)
  if (parsed.ok) assert.equal(parsed.bundle.formatVersion, 1)
})

test('packMeta 进摘要：改元信息就改摘要；v1 带 packMeta 明确拒绝', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  const plain = buildBundle(files, playbook)
  const withMeta = buildBundle(files, playbook, { author: 'A', credits: ['A', 'B'] })
  assert.notEqual(plain.manifest.digest, withMeta.manifest.digest)
  assert.deepEqual(withMeta.packMeta, { author: 'A', credits: ['A', 'B'] })

  const parsed = parseBundle(bundleText(withMeta))
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason)
  if (parsed.ok) assert.deepEqual(parsed.bundle.packMeta, { author: 'A', credits: ['A', 'B'] })

  const v1 = JSON.parse(bundleText(plain)) as Record<string, unknown>
  v1['formatVersion'] = 1
  v1['packMeta'] = { author: 'A' }
  const rejected = verifyBundle(v1)
  assert.equal(rejected.ok, false)
  if (!rejected.ok) {
    assert.equal(rejected.code, BUNDLE_ERROR_CODES.SHAPE)
    assert.match(rejected.reason, /没有 packMeta/)
  }
})

test('packMeta 形状：空数组、超长项与未知字段都拒绝', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  for (const packMeta of [
    { author: [] },
    { author: 'a'.repeat(501) },
    { author: ['A', ''] },
    { author: 'A', surprise: 'x' },
  ]) {
    const bundle = { ...buildBundle(files, playbook, { author: 'A' }), packMeta }
    const parsed = verifyBundle(bundle)
    assert.equal(parsed.ok, false, JSON.stringify(packMeta))
  }
})

test('格式不变量：重复路径与未排序都拒绝', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  const bundle = buildBundle(files, playbook)
  const duplicated = { ...bundle, files: [bundle.files[0], bundle.files[0]] }
  const unsorted = { ...bundle, files: [...bundle.files].reverse() }
  const dup = verifyBundle(duplicated)
  const order = verifyBundle(unsorted)
  assert.equal(dup.ok, false)
  if (!dup.ok) assert.match(dup.reason, /重复路径/)
  assert.equal(order.ok, false)
  if (!order.ok) assert.match(order.reason, /排序/)
})

test('版本先于形状：未知格式版本报版本错误', () => {
  const files = validPack()
  const bundle = { ...buildBundle(files, playbookOf(files)), formatVersion: BUNDLE_FORMAT_VERSION + 1, future: 1 }
  const parsed = verifyBundle(bundle)
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.equal(parsed.code, BUNDLE_ERROR_CODES.VERSION)
})

test('normalizeBundleFiles：不合法路径与重复路径分别带码', () => {
  assert.equal(code(normalizeBundleFiles([{ path: '../x.md', text: '' }])), BUNDLE_ERROR_CODES.PATH)
  assert.equal(
    code(normalizeBundleFiles([
      { path: 'a.md', text: '1' },
      { path: './a.md', text: '2' },
    ])),
    BUNDLE_ERROR_CODES.SHAPE,
  )
  const ok = normalizeBundleFiles([{ path: './a//b.md', text: 'x' }])
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual(ok.files, [{ path: 'a/b.md', text: 'x' }])
})

test('compareCodePoints：按码点，不按 UTF-16 代码单元', () => {
  assert.ok(compareCodePoints('a', 'b') < 0)
  assert.equal(compareCodePoints('x', 'x'), 0)
  assert.ok(compareCodePoints('😀', '\uFFFF') > 0)
})

test('bundleContentOf：createdWith 不进摘要', () => {
  const files = validPack()
  const playbook = playbookOf(files)
  const content = bundleContentOf(files, {
    id: playbook.id,
    version: playbook.version,
    schemaVersion: playbook.schemaVersion,
    hostApi: playbook.hostApi,
  })
  const other = { ...content, createdWith: { workshop: 'other', schemaVersion: 9, worldApi: 99 } }
  assert.equal(bundleDigest(content), bundleDigest(other))
})
