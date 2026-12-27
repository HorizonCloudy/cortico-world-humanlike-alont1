/** 隔离级别：默认项、逐字措辞、按「包 id + 哈希」保存与重问。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BLOCK_ISOLATION_NOTICE,
  DEFAULT_ISOLATION_LEVEL,
  ISOLATION_OPTIONS,
  WORKER_ISOLATION_NOTICE,
  isolationFor,
  isolationNotice,
  parseIsolationBook,
  recordIsolation,
} from '../src/index.ts'
import { ISOLATION_LEVELS, SUBPROCESS_ISOLATION_NOTICE } from '../src/isolation.ts'

test('三级按 b/c/d 排列，默认阻断', () => {
  assert.deepEqual([...ISOLATION_LEVELS], ['worker', 'subprocess', 'block'])
  assert.deepEqual(ISOLATION_OPTIONS.map((option) => option.letter), ['b', 'c', 'd'])
  assert.deepEqual(ISOLATION_OPTIONS.map((option) => option.level), ['worker', 'subprocess', 'block'])
  assert.equal(DEFAULT_ISOLATION_LEVEL, 'block')
  assert.deepEqual(ISOLATION_OPTIONS.filter((option) => option.title.includes('默认')).map((option) => option.level), ['block'])
  assert.deepEqual(
    ISOLATION_OPTIONS.filter((option) => option.recommended).map((option) => option.level),
    ['block'],
  )
})

test('worker 措辞逐字写「不隔离文件、网络、密钥」；子进程不宣称挡网络', () => {
  assert.ok(WORKER_ISOLATION_NOTICE.includes('不隔离文件、网络、密钥'))
  assert.equal(isolationNotice('worker'), WORKER_ISOLATION_NOTICE)
  assert.match(SUBPROCESS_ISOLATION_NOTICE, /不拦截网络/)
  assert.doesNotMatch(SUBPROCESS_ISOLATION_NOTICE, /隔离网络/)
  assert.match(BLOCK_ISOLATION_NOTICE, /不运行包内任何代码/)
  assert.equal(isolationNotice('block'), BLOCK_ISOLATION_NOTICE)
})

test('选择按包 id + 哈希保存：同哈希不再问，换版本重新问', () => {
  const empty = isolationFor({}, 'pack-a', 'h1')
  assert.deepEqual(empty, { level: 'block', needsPrompt: true, changed: false })

  const book = recordIsolation({}, 'pack-a', 'h1', 'subprocess')
  assert.deepEqual(isolationFor(book, 'pack-a', 'h1'), {
    level: 'subprocess',
    needsPrompt: false,
    changed: false,
  })
  assert.deepEqual(isolationFor(book, 'pack-a', 'h2'), {
    level: 'block',
    needsPrompt: true,
    changed: true,
  })
  // 另一个包互不影响。
  assert.deepEqual(isolationFor(book, 'pack-b', 'h1'), {
    level: 'block',
    needsPrompt: true,
    changed: false,
  })
  // 之前主动选过 worker 的同一份包保持原选择。
  const prior = recordIsolation(book, 'pack-b', 'h1', 'worker')
  assert.deepEqual(isolationFor(prior, 'pack-b', 'h1'), {
    level: 'worker',
    needsPrompt: false,
    changed: false,
  })
  assert.equal(Object.keys(book).length, 1)
})

test('落盘选择表的读取：坏条目丢弃，读不懂就重新问', () => {
  assert.deepEqual(parseIsolationBook(null), {})
  assert.deepEqual(parseIsolationBook({ a: { hash: 'h', level: 'block' } }), {
    a: { hash: 'h', level: 'block' },
  })
  assert.deepEqual(
    parseIsolationBook({
      a: { hash: '', level: 'block' },
      b: { hash: 'h', level: 'root' },
      c: 'nope',
      d: { hash: 'h', level: 'worker' },
    }),
    { d: { hash: 'h', level: 'worker' } },
  )
})

test('包 id 叫 constructor：空表仍算首次安装，不报「包内容变了」', () => {
  assert.deepEqual(isolationFor({}, 'constructor', 'hash-1'), {
    level: DEFAULT_ISOLATION_LEVEL,
    needsPrompt: true,
    changed: false,
  })
})
