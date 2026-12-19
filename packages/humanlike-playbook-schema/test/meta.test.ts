/**
 * 包元信息的共享口径：类型收敛、长度上限、去重与规范形状。
 * 这里不测工坊的固定致谢与 YAML 写入（那在工坊自己的测试里）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatPackMeta,
  listOf,
  samePackMeta,
} from '../src/index.ts'
import {
  PACK_META_ITEM_MAX,
  PACK_META_LIST_MAX,
  canonicalPackMeta,
  dedupeStrings,
  normalizePackMeta,
  packMetaDigestText,
  packMetaProblem,
} from '../src/meta.ts'

test('listOf：去空白、去空串、去重保序；字符串与数组同一口径', () => {
  assert.deepEqual(listOf(undefined), [])
  assert.deepEqual(listOf(' A '), ['A'])
  assert.deepEqual(listOf(['B', ' A ', 'B', '', '  ']), ['B', 'A'])
})

test('dedupeStrings：只去重，不排序', () => {
  assert.deepEqual(dedupeStrings(['b', 'a', 'b']), ['b', 'a'])
})

test('packMetaProblem：字符串或非空数组都合法，空值与未知字段拒绝', () => {
  assert.equal(packMetaProblem('author', 'A'), undefined)
  assert.equal(packMetaProblem('author', ['A', 'B']), undefined)
  assert.equal(packMetaProblem('license', 'MIT'), undefined)
  assert.match(packMetaProblem('author', '') ?? '', /不能是空字符串/)
  assert.match(packMetaProblem('author', []) ?? '', /非空字符串数组/)
  assert.match(packMetaProblem('author', ['A', ''] ) ?? '', /每一项/)
  assert.match(packMetaProblem('license', ['MIT']) ?? '', /非空字符串/)
  assert.match(packMetaProblem('surprise' as never, 'x') ?? '', /未知字段/)
})

test('packMetaProblem：每项与数组长度都有上限', () => {
  assert.equal(packMetaProblem('author', 'a'.repeat(PACK_META_ITEM_MAX)), undefined)
  assert.match(
    packMetaProblem('author', 'a'.repeat(PACK_META_ITEM_MAX + 1)) ?? '',
    new RegExp(String(PACK_META_ITEM_MAX)),
  )
  const full = Array.from({ length: PACK_META_LIST_MAX }, (_, index) => `n${index}`)
  assert.equal(packMetaProblem('credits', full), undefined)
  assert.match(packMetaProblem('credits', [...full, 'one-more']) ?? '', /最多/)
})

test('canonicalPackMeta：固定键序、数组去重；没有的字段不出现', () => {
  const canonical = canonicalPackMeta({
    license: 'MIT',
    credits: ['B', 'A', 'B'],
    homepage: 'https://example.com',
    author: 'X',
  })
  assert.deepEqual(Object.keys(canonical), ['author', 'credits', 'homepage', 'license'])
  assert.deepEqual(canonical.credits, ['B', 'A'])
  assert.deepEqual(canonicalPackMeta({}), {})
})

test('packMetaDigestText：同一份元信息永远同一段文本，键序固定', () => {
  const a = packMetaDigestText({ license: 'MIT', author: 'X' })
  const b = packMetaDigestText({ author: 'X', license: 'MIT' })
  assert.equal(a, b)
  assert.equal(a, '{"author":"X","license":"MIT"}')
})

test('normalizePackMeta / samePackMeta：credits 按集合，author 按顺序', () => {
  assert.deepEqual(normalizePackMeta({ author: ['A', 'A'], credits: ' B ', license: ' MIT ' }), {
    author: ['A'],
    credits: ['B'],
    license: 'MIT',
  })
  assert.equal(samePackMeta({ credits: ['A', 'B'] }, { credits: ['B', 'A'] }), true)
  assert.equal(samePackMeta({ credits: ['A', 'A', 'B'] }, { credits: ['B', 'A'] }), true)
  assert.equal(samePackMeta({ author: ['A', 'B'] }, { author: ['B', 'A'] }), false)
  assert.equal(samePackMeta({ license: 'MIT ' }, { license: 'MIT' }), true)
})

test('formatPackMeta：没有声明的字段不出现；顺序来自字段表', () => {
  assert.equal(formatPackMeta({}), '')
  assert.equal(
    formatPackMeta({ license: 'MIT', author: 'X', credits: ['A', 'B'] }),
    '包作者：X；致谢：A、B；许可：MIT',
  )
})
