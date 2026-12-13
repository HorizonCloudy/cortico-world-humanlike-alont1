/**
 * 情景规格自检：每个配置键必须真实存在于本分支的默认配置里，分组 id 必须已注册。
 * 这样改了配置结构却忘了改情景面板时，测试会先炸。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { HUMANLIKE_CONFIG_GROUPS, HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { SCENE_SPEC } from '../src/console/scene-spec.ts'

function readPath(source: unknown, key: string): unknown {
  let node: unknown = source
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[part]
  }
  return node
}

test('情景规格：键存在、分组已注册、无重复', () => {
  const groups = new Set(HUMANLIKE_CONFIG_GROUPS.map((group) => group.id))
  const seen = new Set<string>()
  for (const card of SCENE_SPEC.cards) {
    assert.ok(card.items.length > 0, `${card.id} 不能是空卡片`)
    for (const item of card.items) {
      assert.equal(seen.has(item.key), false, `重复的配置键：${item.key}`)
      seen.add(item.key)
      const relative = item.key.replace(/^worlds\.humanlike\./, '')
      assert.notEqual(readPath(HUMANLIKE_DEFAULTS, relative), undefined, `默认配置里没有：${item.key}`)
      assert.ok(groups.has(item.group), `未注册的配置组：${item.group}`)
    }
  }
  assert.ok(SCENE_SPEC.cards.length >= 3)
})
