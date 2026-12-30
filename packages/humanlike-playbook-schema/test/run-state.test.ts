import assert from 'node:assert/strict'
import test from 'node:test'
import { parse, stringify } from 'yaml'
import {
  ERROR_CODES,
  PACK_IMPLEMENTATION,
  SDK_DATA_LIMITS,
  minimalPackFiles,
  reviewedSdk,
  validatePack,
} from '../src/index.ts'
import type { ImplementationInfo, PackFile } from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

interface ToolSpec {
  readonly id?: string
  /** YAML 片段（键值对），会 parse 后合并进工具对象。 */
  readonly extra?: string
  readonly permissions?: readonly string[]
  readonly implementation?: string
}

const BOND_STATE = {
  name: 'bond',
  type: 'number',
  default: 0,
  min: 0,
  max: 100,
  scope: ['private', 'session', 'person'],
}

function packWithTools(tools: readonly ToolSpec[]): PackFile[] {
  const base = minimalPackFiles().map((file) => {
    if (file.path === 'playbook.yaml') {
      const doc = parse(file.text) as Record<string, unknown>
      doc['code'] = ['modules/lookup/run.mjs']
      return { ...file, text: stringify(doc) }
    }
    if (file.path === 'modules/lookup/module.yaml') {
      const doc = parse(file.text) as Record<string, unknown>
      doc['code'] = 'modules/lookup/run.mjs'
      doc['state'] = [BOND_STATE]
      doc['tools'] = tools.map((tool, index) => ({
        id: tool.id ?? `t${index}`,
        implementation: tool.implementation ?? PACK_IMPLEMENTATION,
        permissions: [...(tool.permissions ?? ['session.read.lookup', 'state.write.lookup'])],
        ...(tool.extra !== undefined && tool.extra !== '' ? (parse(tool.extra) as Record<string, unknown>) : {}),
      }))
      return { ...file, text: stringify(doc) }
    }
    return file
  })
  return [...base, { path: 'modules/lookup/run.mjs', text: 'export function run(context) { return context }' }]
}

function resultOf(tools: readonly ToolSpec[]) {
  return validatePack({ files: packWithTools(tools) }, { implementations: registry })
}

function codesOf(tools: readonly ToolSpec[]): string[] {
  const result = resultOf(tools)
  return result.ok ? [] : result.issues.map((issue) => issue.code)
}

test('runState 合法绑定：第 2 版 pack.run 工具声明 {name, access} 与对应权限后通过校验并归一化', () => {
  for (const access of ['read', 'update'] as const) {
    const result = resultOf([{ extra: `runState: { name: bond, access: ${access} }` }])
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
    if (!result.ok) continue
    const tool = result.modules[0]?.tools[0]
    assert.ok(tool !== undefined && 'implementation' in tool)
    if (tool !== undefined && 'implementation' in tool) {
      assert.deepEqual(tool.runState, { name: 'bond', access })
    }
  }
})

test('runState 只允许出现在 pack.run 实现绑定上；声明式工具也不认', () => {
  assert.ok(codesOf([
    { extra: 'runState: { name: bond, access: read }', implementation: 'builtin.local_dictionary', permissions: ['dictionary.read_current_session', 'session.read.lookup'] },
  ]).includes(ERROR_CODES.TOOL_SHAPE))

  const files = packWithTools([]).map((file) => {
    if (file.path !== 'modules/lookup/module.yaml') return file
    const doc = parse(file.text) as Record<string, unknown>
    doc['tools'] = [{ id: 'd1', runState: { name: 'bond', access: 'read' }, actions: [] }]
    return { ...file, text: stringify(doc) }
  })
  const result = validatePack({ files }, { implementations: registry })
  assert.equal(result.ok, false)
})

test('runState 形状封闭：只收 {name, access}，数组/多键/缺键/坏 access 全部 E_TOOL_SHAPE', () => {
  for (const bad of [
    'runState: { name: bond, access: update, extra: 1 }',
    'runState: { name: bond, access: write }',
    'runState: { name: bond }',
    'runState: { access: update }',
    'runState: [bond]',
    'runState: bond',
    'runState: { name: 123, access: update }',
    'runState: { name: bond, access: update, op: delete }',
  ]) {
    const codes = codesOf([{ extra: bad }])
    assert.ok(codes.includes(ERROR_CODES.TOOL_SHAPE), `${bad} 应报 E_TOOL_SHAPE，实际 ${JSON.stringify(codes)}`)
  }
})

test('runState 只能绑本模块已声明的状态（不能换名或跨模块绑），报错带文件与字段', () => {
  const missing = resultOf([{ extra: 'runState: { name: other_state, access: update }' }])
  assert.equal(missing.ok, false)
  if (!missing.ok) {
    assert.ok(missing.issues.some((i) => i.code === ERROR_CODES.STATE_NAME || i.code === ERROR_CODES.TOOL_SHAPE))
    assert.ok(missing.issues.some((i) => i.file !== undefined && i.field !== undefined && i.field.includes('runState')))
  }

  // 另一个模块声明了 secret_bond，但当前模块 lookup 没声明：lookup 的工具也不能绑它。
  const files = packWithTools([{ extra: 'runState: { name: secret_bond, access: update }', permissions: ['session.read.lookup', 'state.write.lookup'] }]).map((file) => {
    if (file.path === 'playbook.yaml') {
      const doc = parse(file.text) as Record<string, unknown>
      doc['modules'] = ['modules/lookup/module.yaml', 'modules/other/module.yaml']
      doc['code'] = ['modules/lookup/run.mjs', 'modules/other/run.mjs']
      return { ...file, text: stringify(doc) }
    }
    return file
  })
  files.push(
    {
      path: 'modules/other/module.yaml',
      text: stringify({
        id: 'other',
        when: ['always'],
        inject: ['turn_event'],
        prompt: 'modules/other/prompt.md',
        code: 'modules/other/run.mjs',
        state: [{ name: 'secret_bond', type: 'number', default: 0, scope: ['private', 'person'] }],
        tools: [],
      }),
    },
    { path: 'modules/other/prompt.md', text: 'other 提示词' },
    { path: 'modules/other/run.mjs', text: 'export function run() { return "ok" }' },
  )
  const cross = validatePack({ files }, { implementations: registry })
  assert.equal(cross.ok, false, '跨模块绑别的模块声明的状态必须拒绝')
  if (!cross.ok) {
    assert.ok(
      cross.issues.some((i) => i.code === ERROR_CODES.STATE_NAME && i.field?.includes('runState')),
      `应包含 runState 的 E_STATE_NAME，实际：${JSON.stringify(cross.issues)}`,
    )
  }
})

test('runState 与 output 互斥：同时声明拒绝', () => {
  const codes = codesOf([
    { extra: 'output: { type: object }\nrunState: { name: bond, access: update }' },
  ])
  assert.ok(codes.includes(ERROR_CODES.TOOL_SHAPE), JSON.stringify(codes))
})

test('runState 权限声明检查：update 需 session.read + state.write，read 至少需 session.read', () => {
  assert.ok(codesOf([
    { extra: 'runState: { name: bond, access: update }', permissions: [] },
  ]).includes(ERROR_CODES.PERMISSION_MISSING))
  assert.ok(codesOf([
    { extra: 'runState: { name: bond, access: update }', permissions: ['session.read.lookup'] },
  ]).includes(ERROR_CODES.PERMISSION_MISSING))
  assert.ok(codesOf([
    { extra: 'runState: { name: bond, access: read }', permissions: ['state.write.lookup'] },
  ]).includes(ERROR_CODES.PERMISSION_MISSING))
  // 前缀覆盖同样认可（permissionCovered 口径）。
  assert.equal(resultOf([
    { extra: 'runState: { name: bond, access: read }', permissions: ['session.read'] },
  ]).ok, true)
})

test('SDK 文档与上限常量如实描述 runState 与 context.data（值与权限等级）', () => {
  const sdk = reviewedSdk()
  assert.ok(Array.isArray(sdk.runStateToolKeys))
  assert.deepEqual(sdk.dataMethods, ['get', 'set', 'list', 'delete'])
  assert.match(sdk.text, /runState/)
  assert.match(sdk.text, /context\.data/)
  assert.match(sdk.text, /data\.delete\./)
  assert.ok(SDK_DATA_LIMITS.maxKeyLength >= 16)
  assert.ok(SDK_DATA_LIMITS.maxValueBytes > 0)
  assert.ok(SDK_DATA_LIMITS.maxEntriesPerScope > 0)
  assert.ok(SDK_DATA_LIMITS.maxBytesPerScope >= SDK_DATA_LIMITS.maxValueBytes)
})
