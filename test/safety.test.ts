import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { JsonLossError, projectJson, safeProject } from '../src/safety/json-safe.ts'
import { assertPathWithin, isPathWithin } from '../src/safety/path-guard.ts'
import { classifyRetry } from '../src/safety/retry-policy.ts'

test('json-safe: 普通对象原样无损', () => {
  const value = { a: 1, b: 'x', c: [true, null, { d: 2.5 }] }
  assert.deepEqual(projectJson(value), value)
})

test('json-safe: 对象里的 undefined 省略、null 保留', () => {
  assert.deepEqual(projectJson({ a: undefined, b: null }), { b: null })
})

test('json-safe: 非有限数报错，-0 静默归一化为 0', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => projectJson({ bad }), JsonLossError)
  }
  const normalized = projectJson({ z: -0 }) as { z: number }
  assert.equal(Object.is(normalized.z, 0), true)
})

test('json-safe: 循环引用报错', () => {
  const a: Record<string, unknown> = {}
  a.self = a
  assert.throws(() => projectJson(a), JsonLossError)
})

test('json-safe: 非普通对象（Date）报错', () => {
  assert.throws(() => projectJson({ at: new Date() }), JsonLossError)
})

test('json-safe: 数组空洞与额外属性报错', () => {
  const hole = new Array(3)
  hole[0] = 1
  assert.throws(() => projectJson(hole), JsonLossError)
  const extra = [1, 2] as number[] & { tag?: string }
  extra.tag = 'x'
  assert.throws(() => projectJson(extra), JsonLossError)
})

test('json-safe: accessor 不触发取值且报错', () => {
  let touched = false
  const obj = {}
  Object.defineProperty(obj, 'danger', { enumerable: true, get() { touched = true; return 1 } })
  assert.throws(() => projectJson(obj), JsonLossError)
  assert.equal(touched, false)
})

test('json-safe: 深度上限', () => {
  let deep: unknown = 1
  for (let i = 0; i < 10; i++) deep = { next: deep }
  assert.throws(() => projectJson(deep, { maxDepth: 3 }), JsonLossError)
})

test('json-safe: safeProject 永不抛', () => {
  const result = safeProject({ bad: Infinity })
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /non-lossless number/)
})

test('path-guard: 根内为真、越界为假', () => {
  const root = join('C:', 'data', 'humanlike')
  assert.equal(isPathWithin(join(root, 'voice.json'), [root]), true)
  assert.equal(isPathWithin(join(root, '..', 'secrets.json'), [root]), false)
  assert.equal(isPathWithin(root, [root]), true)
})

test('path-guard: 越界抛错并写出允许的根', () => {
  const root = join('C:', 'data', 'humanlike')
  assert.throws(() => assertPathWithin(join(root, '..', 'x.json'), [root]), /路径越界/)
  assert.equal(assertPathWithin(join(root, 'a.json'), [root]).endsWith('a.json'), true)
})

test('retry-policy: 永久错误不重试', () => {
  assert.equal(classifyRetry(Object.assign(new Error('boom'), { code: 'QUOTA' })), 'stop')
  assert.equal(classifyRetry(new Error('401 Unauthorized')), 'stop')
  assert.equal(classifyRetry(new Error('context length exceeded')), 'stop')
})

test('retry-policy: 未知与瞬时错误重试', () => {
  assert.equal(classifyRetry(new Error('ECONNRESET')), 'retry')
  assert.equal(classifyRetry(Object.assign(new Error('busy'), { code: 'EBUSY' })), 'retry')
  assert.equal(classifyRetry(undefined), 'retry')
})
