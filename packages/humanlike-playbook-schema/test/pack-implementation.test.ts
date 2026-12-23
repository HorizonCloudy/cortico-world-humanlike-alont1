/**
 * 包自带工具实现（implementation: pack.run）的声明面。
 *
 * 只有保留 id 成立，且模块必须声明 code 入口；别的未登记 id 仍然拒绝。
 * SDK 的工具调用上下文键与壳的 reviewedContext 对齐（逐项对照在壳与工坊的测试里）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERROR_CODES,
  PACK_IMPLEMENTATION,
  REVIEWED_TOOL_CONTEXT_KEYS,
  minimalPackFiles,
  reviewedSdk,
  validatePack,
} from '../src/index.ts'
import type { ImplementationInfo, PackFile } from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const CODE = 'export function run(context) { return context.tool }\n'

/** 把最小包改成「模块带 code + 工具绑 given 实现」。 */
function packWith(implementation: string, withCode: boolean): PackFile[] {
  const files = minimalPackFiles().map((file) => {
    if (file.path === 'playbook.yaml' && withCode) {
      return {
        ...file,
        text: file.text.replace(
          'tests: tests/cases.yaml',
          'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs]',
        ),
      }
    }
    if (file.path === 'modules/lookup/module.yaml') {
      const declared = withCode
        ? file.text.replace('enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\ncode: modules/lookup/run.mjs')
        : file.text
      return {
        ...file,
        text: declared.replace('implementation: builtin.local_dictionary', `implementation: ${implementation}`),
      }
    }
    return file
  })
  return withCode ? [...files, { path: 'modules/lookup/run.mjs', text: CODE }] : files
}

const codesOf = (files: readonly PackFile[]): string[] => {
  const result = validatePack({ files }, { implementations: registry })
  return result.ok ? [] : result.issues.map((issue) => issue.code)
}

test('模块声明了 code：工具可以绑 pack.run，校验通过', () => {
  const result = validatePack({ files: packWith(PACK_IMPLEMENTATION, true) }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  const module = result.modules[0]
  assert.equal(module?.code, 'modules/lookup/run.mjs')
  const tool = module?.tools[0]
  assert.equal(tool !== undefined && 'implementation' in tool ? tool.implementation : '', PACK_IMPLEMENTATION)
})

test('没有 code 就绑 pack.run：报 E_UNKNOWN_IMPL，不放行一个跑不起来的工具', () => {
  assert.deepEqual(codesOf(packWith(PACK_IMPLEMENTATION, false)), [ERROR_CODES.UNKNOWN_IMPL])
})

test('只有保留 id 成立：pack.other 仍是未登记实现', () => {
  assert.deepEqual(codesOf(packWith('pack.other', true)), [ERROR_CODES.UNKNOWN_IMPL])
  assert.deepEqual(codesOf(packWith('builtin.not_a_real_tool', true)), [ERROR_CODES.UNKNOWN_IMPL])
})

test('包自带实现不查预审表：绑它的模块不必声明预审权限', () => {
  const files = packWith(PACK_IMPLEMENTATION, true).map((file) =>
    file.path === 'modules/lookup/module.yaml'
      ? { ...file, text: file.text.replace('permissions: [dictionary.read_current_session]', 'permissions: []') }
      : file,
  )
  const result = validatePack({ files }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
})

test('SDK 说清工具调用多 tool 与 args 两个键，仍不承诺密钥与网络', () => {
  const sdk = reviewedSdk()
  assert.deepEqual(REVIEWED_TOOL_CONTEXT_KEYS, ['panel', 'tool', 'args'])
  assert.deepEqual(sdk.toolContextKeys, [...REVIEWED_TOOL_CONTEXT_KEYS])
  // 启用时那一次运行的键不变。
  assert.deepEqual(sdk.contextKeys, ['panel'])
  assert.match(sdk.text, /implementation: pack\.run/)
  assert.match(sdk.text, /- tool：/)
  assert.match(sdk.text, /- args：/)
  assert.match(sdk.text, /判 C 级/)
  assert.doesNotMatch(sdk.text, /ctx\.secret\s*[:：]\s*可用/)
})