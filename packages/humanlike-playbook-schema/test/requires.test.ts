/** 模块依赖图：缺失、成环与合法链。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { requiresIssues } from '../src/requires.ts'

test('requiresIssues：缺失依赖逐个报', () => {
  const issues = requiresIssues([{ id: 'a', requires: ['b', 'ghost'] }, { id: 'b' }])
  assert.deepEqual(
    issues.map((issue) => [issue.kind, issue.moduleId, issue.detail]),
    [['missing', 'a', ['ghost']]],
  )
})

test('requiresIssues：自依赖与多模块环都报，同一环只报一次', () => {
  const self = requiresIssues([{ id: 'a', requires: ['a'] }])
  assert.deepEqual(self.map((issue) => issue.kind), ['cycle'])
  assert.deepEqual(self[0]?.detail, ['a', 'a'])

  const pair = requiresIssues([{ id: 'a', requires: ['b'] }, { id: 'b', requires: ['a'] }])
  assert.deepEqual(pair.map((issue) => [issue.kind, issue.moduleId]), [
    ['cycle', 'a'],
    ['cycle', 'b'],
  ])

  const three = requiresIssues([
    { id: 'a', requires: ['b'] },
    { id: 'b', requires: ['c'] },
    { id: 'c', requires: ['a'] },
  ])
  assert.equal(three.length, 3)
  assert.deepEqual(three[0]?.detail, ['a', 'b', 'c', 'a'])
})

test('requiresIssues：合法链与无依赖都没有问题', () => {
  assert.deepEqual(requiresIssues([{ id: 'a', requires: ['b'] }, { id: 'b', requires: ['c'] }, { id: 'c' }]), [])
  assert.deepEqual(requiresIssues([{ id: 'a' }, { id: 'b' }]), [])
})
