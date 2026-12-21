/**
 * 受审代码 SDK：上下文只声明壳真正给的东西，隔离文案取共享 isolation.ts 原文。
 *
 * 与壳的 reviewedContext 逐项对照的测试在工坊包里（它能看到两个包）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ISOLATION_OPTIONS,
  REVIEWED_CONTEXT_KEYS,
  REVIEWED_CONTEXT_UNAVAILABLE,
  isolationNotice,
  reviewedSdk,
} from '../src/index.ts'

test('SDK 上下文只有 panel 一个键，且没有 env / secret / 文件 / 网络 / 宿主对象', () => {
  const sdk = reviewedSdk()
  assert.deepEqual(REVIEWED_CONTEXT_KEYS, ['panel'])
  assert.deepEqual(sdk.contextKeys, ['panel'])
  assert.deepEqual(sdk.context.map((item) => item.key), ['panel'])
  const text = REVIEWED_CONTEXT_UNAVAILABLE.join('\n')
  for (const word of ['env', 'secret', '文件', '网络', '宿主对象']) {
    assert.match(text, new RegExp(word))
  }
  assert.equal(sdk.unavailable.length, REVIEWED_CONTEXT_UNAVAILABLE.length)
})

test('SDK 的隔离说明逐字来自共享 isolation.ts', () => {
  const sdk = reviewedSdk()
  assert.equal(sdk.isolation.length, ISOLATION_OPTIONS.length)
  for (const [index, option] of ISOLATION_OPTIONS.entries()) {
    assert.equal(sdk.isolation[index]?.level, option.level)
    assert.equal(sdk.isolation[index]?.notice, isolationNotice(option.level))
  }
  assert.match(sdk.text, /worker 不隔离文件、网络、密钥/)
  assert.match(sdk.text, /不是安全边界/)
})

test('SDK 入口只承诺 run(context)，文档不声称有工具或密钥入口', () => {
  const sdk = reviewedSdk()
  assert.match(sdk.entrypoint, /^export async function run\(context\)/)
  assert.doesNotMatch(sdk.text, /ctx\.secret\s*[:：]\s*可用/)
  assert.match(sdk.text, /context 的键/)
  assert.match(sdk.text, /没有的东西/)
})
