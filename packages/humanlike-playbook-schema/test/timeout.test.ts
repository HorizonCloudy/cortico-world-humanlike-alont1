/**
 * 作者推荐运行时限（#124）：模块清单 recommendedTimeoutMs 的取值校验。
 * 纯文件集合进 validatePack，不读磁盘。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { RUN_TIMEOUT_MS, validatePack } from '../src/index.ts'
import { BUILTIN_IMPLEMENTATIONS } from '../src/implementations.ts'
import { minimalPackFiles } from '../src/samples.ts'
import type { PackFile } from '../src/index.ts'

const registry = BUILTIN_IMPLEMENTATIONS
const run = (files: PackFile[]) => validatePack({ files }, { implementations: registry })

function withRecommended(value: string): PackFile[] {
  return minimalPackFiles().map((file) =>
    file.path === 'modules/lookup/module.yaml'
      ? { ...file, text: file.text.replace('enabledBy: lookup.enabled', `enabledBy: lookup.enabled\nrecommendedTimeoutMs: ${value}`) }
      : file,
  )
}

test('recommendedTimeoutMs：合法值写入模块，未声明时字段缺席', () => {
  const plain = run(minimalPackFiles())
  assert.equal(plain.ok, true, plain.ok ? '' : JSON.stringify(plain.issues))
  if (plain.ok) assert.equal(plain.modules[0]?.recommendedTimeoutMs, undefined)

  const ok = run(withRecommended('250'))
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))
  if (ok.ok) assert.equal(ok.modules[0]?.recommendedTimeoutMs, 250)
})

test('recommendedTimeoutMs：边界值 100 与 10000 均接受', () => {
  for (const value of [RUN_TIMEOUT_MS.minRecommendedMs, RUN_TIMEOUT_MS.maxRecommendedMs]) {
    const result = run(withRecommended(String(value)))
    assert.equal(result.ok, true, `${value}: ${result.ok ? '' : JSON.stringify(result.issues)}`)
    if (result.ok) assert.equal(result.modules[0]?.recommendedTimeoutMs, value)
  }
})

test('recommendedTimeoutMs：越界、非整数、非数字一律拒绝（包只能缩短，不能放宽）', () => {
  for (const bad of ['99', '10001', '200.5', '"200"', 'true']) {
    const result = run(withRecommended(bad))
    assert.equal(result.ok, false, `${bad} 应被拒绝`)
    if (!result.ok) {
      assert.ok(
        result.issues.some((issue) => issue.code === 'E_MODULE_FIELD' && issue.field === 'recommendedTimeoutMs'),
        JSON.stringify(result.issues),
      )
    }
  }
})
