/**
 * 模块运行模式（#124 / #75 §3）：清单字段 run: once | resident 的形状与常量。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ERROR_CODES, MODULE_RUN_MODES, RESIDENT_TIMER_LIMITS, minimalPackFiles, validatePack, type PackFile } from '../src/index.ts'
import { BUILTIN_IMPLEMENTATIONS } from '../src/implementations.ts'

const run = (files: PackFile[]) => validatePack({ files }, { implementations: BUILTIN_IMPLEMENTATIONS })

function withModuleFields(extra: string, options: { code?: boolean } = {}): PackFile[] {
  const withCode = options.code !== false
  return [
    ...minimalPackFiles().map((file) => {
      if (file.path === 'playbook.yaml' && withCode) {
        return {
          ...file,
          text: file.text.replace('tests: tests/cases.yaml', 'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs]'),
        }
      }
      if (file.path === 'modules/lookup/module.yaml') {
        const codeLine = withCode ? '\ncode: modules/lookup/run.mjs' : ''
        return { ...file, text: file.text.replace('enabledBy: lookup.enabled', `enabledBy: lookup.enabled${codeLine}\n${extra}`) }
      }
      return file
    }),
    ...(withCode ? [{ path: 'modules/lookup/run.mjs', text: 'export async function run() {}\n' }] : []),
  ]
}

test('运行模式：once / resident 合法并写入模块清单', () => {
  assert.deepEqual([...MODULE_RUN_MODES], ['once', 'resident'])
  for (const mode of MODULE_RUN_MODES) {
    const result = run(withModuleFields(`run: ${mode}`))
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
    const lookup = result.modules.find((module) => module.id === 'lookup')
    assert.equal(lookup?.run, mode)
  }
  // 不写 run 时模块没有这个键（壳按是否使用常驻能力自动判定）。
  const plain = run(withModuleFields(''))
  assert.equal(plain.ok, true)
  assert.equal(plain.modules.find((module) => module.id === 'lookup')?.run, undefined)
})

test('运行模式：非法值与非代码模块被拒', () => {
  const bad = run(withModuleFields('run: always'))
  assert.equal(bad.ok, false)
  assert.ok(bad.issues.some((issue) => issue.code === ERROR_CODES.MODULE_FIELD && issue.field === 'run'))

  const noCode = run(withModuleFields('run: resident', { code: false }))
  assert.equal(noCode.ok, false)
  assert.ok(noCode.issues.some((issue) => issue.code === ERROR_CODES.MODULE_FIELD && issue.field === 'run'))
})

test('常驻计时器上限是壳硬约束', () => {
  assert.ok(RESIDENT_TIMER_LIMITS.minIntervalMs >= 1000)
  assert.ok(RESIDENT_TIMER_LIMITS.maxIntervalMs > RESIDENT_TIMER_LIMITS.minIntervalMs)
  assert.ok(RESIDENT_TIMER_LIMITS.maxTimersPerModule >= 1)
  assert.ok(RESIDENT_TIMER_LIMITS.maxIdLength >= 8)
})
