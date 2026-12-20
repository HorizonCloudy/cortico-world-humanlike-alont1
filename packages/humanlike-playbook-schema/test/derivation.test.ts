/**
 * 派生记录（#62）的共享 schema 口径：
 * - playbook.yaml 的可选字段 derived 由 schema 显式声明并校验；
 * - 父包 id / 版本 / 摘要 / 元信息快照的形状与上限；
 * - 不改 bundle 固定形状、不往 packMeta 塞字段、不引入旁车文件。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUILTIN_IMPLEMENTATIONS,
  buildBundle,
  minimalPackFiles,
  parseBundle,
  readDerivation,
  undeclaredPackFiles,
  validatePack,
  type PackFile,
} from '../src/index.ts'
import { DERIVATION_LIMITS } from '../src/derivation.ts'

const DIGEST = 'a'.repeat(64)

/** 在最小包根清单末尾追加一段派生记录。 */
function withDerived(block: string): PackFile[] {
  return minimalPackFiles().map((file) =>
    file.path === 'playbook.yaml' ? { ...file, text: `${file.text}${block}` } : file,
  )
}

const validBlock = (): string =>
  [
    'derived:',
    '  formatVersion: 1',
    '  parent:',
    '    id: parent-pack',
    '    version: 1.2.3',
    `    digest: ${DIGEST}`,
    '    author: [Parent Author]',
    '    credits: [HorizonCloudy, ALonT1, Parent Author]',
    '    license: MIT',
    '    homepage: https://example.com/parent',
    '  note: 派生自 parent-pack，仅作来源说明',
    '',
  ].join('\n')

const codesOf = (files: PackFile[]): string[] => {
  const result = validatePack({ files }, { implementations: BUILTIN_IMPLEMENTATIONS })
  assert.equal(result.ok, false)
  return result.ok ? [] : result.issues.map((issue) => issue.code)
}

const messagesOf = (files: PackFile[]): string => {
  const result = validatePack({ files }, { implementations: BUILTIN_IMPLEMENTATIONS })
  assert.equal(result.ok, false)
  return result.ok ? '' : result.issues.map((issue) => issue.message).join('；')
}

test('派生记录：合法的父包身份、摘要与元信息快照原样带回', () => {
  const files = withDerived(validBlock())
  const result = validatePack({ files }, { implementations: BUILTIN_IMPLEMENTATIONS })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  const derived = result.playbook.derived
  assert.ok(derived)
  assert.equal(derived.formatVersion, 1)
  assert.equal(derived.parent.id, 'parent-pack')
  assert.equal(derived.parent.version, '1.2.3')
  assert.equal(derived.parent.digest, DIGEST)
  assert.deepEqual(derived.parent.author, ['Parent Author'])
  assert.deepEqual(derived.parent.credits, ['HorizonCloudy', 'ALonT1', 'Parent Author'])
  assert.equal(derived.parent.license, 'MIT')
  assert.equal(derived.parent.homepage, 'https://example.com/parent')
  assert.match(derived.note ?? '', /来源说明/)
})

test('派生记录：没有 derived 字段时 playbook 里也没有这个键', () => {
  const result = validatePack({ files: minimalPackFiles() }, { implementations: BUILTIN_IMPLEMENTATIONS })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(Object.hasOwn(result.playbook, 'derived'), false)
})

test('派生记录：格式版本、父包 id 与精确 semver 都校验', () => {
  assert.deepEqual(
    codesOf(withDerived(validBlock().replace('formatVersion: 1', 'formatVersion: 2'))),
    ['E_ROOT_FIELD'],
  )
  assert.match(
    messagesOf(withDerived(validBlock().replace('id: parent-pack', 'id: Bad ID'))),
    /parent\.id/,
  )
  // 只接受精确 semver：区间与标签都拒绝。
  assert.match(
    messagesOf(withDerived(validBlock().replace('version: 1.2.3', 'version: ^1.2.3'))),
    /精确 semver/,
  )
  assert.match(
    messagesOf(withDerived(validBlock().replace('version: 1.2.3', 'version: latest'))),
    /精确 semver/,
  )
  assert.match(
    messagesOf(withDerived(validBlock().replace(`digest: ${DIGEST}`, 'digest: abc'))),
    /digest/,
  )
})

test('派生记录：父包 id 不能与包自己的 id 相同（同 id 会被替换/升级规则接管）', () => {
  const files = withDerived(validBlock().replace('id: parent-pack', 'id: idiom-local'))
  assert.deepEqual(codesOf(files), ['E_ROOT_FIELD'])
  assert.match(messagesOf(files), /独立包 id/)
})

test('派生记录：credits 与单项长度撞上限就报错，不截断', () => {
  const tooMany = Array.from({ length: DERIVATION_LIMITS.maxCredits + 1 }, (_, index) => `credit-${index}`)
  const block = validBlock().replace(
    '    credits: [HorizonCloudy, ALonT1, Parent Author]',
    `    credits: [${tooMany.join(', ')}]`,
  )
  assert.match(messagesOf(withDerived(block)), new RegExp(`最多 ${DERIVATION_LIMITS.maxCredits} 项`))

  const tooLong = 'x'.repeat(DERIVATION_LIMITS.maxText + 1)
  const longBlock = validBlock().replace(
    '    credits: [HorizonCloudy, ALonT1, Parent Author]',
    `    credits: [${tooLong}]`,
  )
  assert.match(messagesOf(withDerived(longBlock)), new RegExp(`${DERIVATION_LIMITS.maxText} 字符`))
})

test('派生记录：未知字段与超长 note 都拒绝', () => {
  assert.match(
    messagesOf(withDerived(validBlock().replace('  note:', '  surprise: 1\n  note:'))),
    /未知字段/,
  )
  assert.match(
    messagesOf(withDerived(validBlock().replace('    license: MIT', '    license: MIT\n    extra: 1'))),
    /parent 有未知字段/,
  )
  const longNote = 'n'.repeat(DERIVATION_LIMITS.maxNote + 1)
  assert.match(
    messagesOf(withDerived(validBlock().replace('  note: 派生自 parent-pack，仅作来源说明', `  note: ${longNote}`))),
    new RegExp(`${DERIVATION_LIMITS.maxNote} 字符`),
  )
})

test('readDerivation：author 字符串归一成数组，credits 去重保序', () => {
  const read = readDerivation({
    formatVersion: 1,
    parent: {
      id: 'parent-pack',
      version: '1.0.0',
      author: 'Solo',
      credits: ['B', 'A', 'B', ' A '],
    },
  })
  assert.equal(read.ok, true)
  if (!read.ok) return
  assert.deepEqual(read.record.parent.author, ['Solo'])
  assert.deepEqual(read.record.parent.credits, ['B', 'A'])
})

test('派生记录不引入旁车文件：未引用文件检查仍为空，bundle 固定形状不变', () => {
  const files = withDerived(validBlock())
  const result = validatePack({ files }, { implementations: BUILTIN_IMPLEMENTATIONS })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(undeclaredPackFiles(files, result.playbook, result.modules), [])

  const bundle = buildBundle(files, result.playbook)
  assert.deepEqual(Object.keys(bundle).sort(), [
    'createdWith',
    'files',
    'format',
    'formatVersion',
    'manifest',
    'pack',
  ])
  const parsed = parseBundle(JSON.stringify(bundle))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  // 派生记录只是 playbook.yaml 的一段正文：往返后逐字节保留。
  assert.deepEqual(parsed.bundle.files, bundle.files)
})
