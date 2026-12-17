import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ImplementationInfo, PackFile } from '../src/types.ts'
import { validatePack } from '../src/validate.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { id: 'builtin.local_dictionary', permissions: ['dictionary.read_current_session'] }],
])

function basePack(): Map<string, string> {
  return new Map([
    ['playbook.yaml', [
      'id: idiom-local',
      "version: '0.1.0'",
      'schemaVersion: 1',
      'hostApi: 6',
      'modules: [modules/lookup/module.yaml]',
      'panel: panel/fields.yaml',
      'tests: tests/cases.yaml',
      '',
    ].join('\n')],
    ['modules/lookup/module.yaml', [
      'id: lookup',
      'when: direct_request',
      'unless: [quoted_only]',
      'priority: 10',
      'conflictGroup: term_lookup',
      'prompt: modules/lookup/prompt.md',
      'enabledBy: lookup.enabled',
      'tools:',
      '  - id: lookup_local',
      '    implementation: builtin.local_dictionary',
      '    permissions: [dictionary.read_current_session]',
      '    input: {term: string}',
      "    output: {found: boolean, meaning: 'string|null'}",
      '',
    ].join('\n')],
    ['modules/lookup/prompt.md', '只查当前会话的本地词典。\n'],
    ['panel/fields.yaml', [
      'lookup.enabled:',
      '  type: boolean',
      '  default: true',
      '  label: 启用本地查梗',
      '  description: 关闭后不再挂载查梗模块',
      '  storage: worlds.humanlike-remake.lookup.enabled',
      '  privacy: 不读取聊天以外的数据',
      '  recover: 在面板里重新打开即可',
      '',
    ].join('\n')],
    ['tests/cases.yaml', [
      '- id: hit',
      "  input: {text: '蓝灯是什么意思？'}",
      '  expect: {found: true}',
      '- id: quote',
      "  input: {text: '他刚才这么问的', quote: '蓝灯是什么意思？'}",
      '  expect: {mounts: []}',
      '',
    ].join('\n')],
  ])
}

const toFiles = (files: Map<string, string>): PackFile[] =>
  [...files].map(([path, text]) => ({ path, text }))

const run = (files: Map<string, string>) =>
  validatePack({ files: toFiles(files) }, { implementations: registry })

test('合法的最小包通过', () => {
  const result = run(basePack())
  assert.equal(result.ok, true, JSON.stringify(result.issues))
  assert.equal(result.playbook?.id, 'idiom-local')
  assert.equal(result.modules?.length, 1)
})

test('表驱动：每一类坏包都被拒绝', () => {
  const cases: Array<{ name: string; code: string; mutate: (files: Map<string, string>) => void }> = [
    {
      name: '删权限字段',
      code: 'E_PERMISSION_MISSING',
      mutate: (files) => files.set(
        'modules/lookup/module.yaml',
        files.get('modules/lookup/module.yaml')!.replace('    permissions: [dictionary.read_current_session]\n', ''),
      ),
    },
    {
      name: '缺提示词文件',
      code: 'E_REF_MISSING',
      mutate: (files) => files.delete('modules/lookup/prompt.md'),
    },
    {
      name: '未知实现',
      code: 'E_UNKNOWN_IMPL',
      mutate: (files) => files.set(
        'modules/lookup/module.yaml',
        files.get('modules/lookup/module.yaml')!.replace('builtin.local_dictionary', 'builtin.ghost'),
      ),
    },
    {
      name: '清单版本不兼容',
      code: 'E_VERSION_SCHEMA',
      mutate: (files) => files.set('playbook.yaml', files.get('playbook.yaml')!.replace('schemaVersion: 1', 'schemaVersion: 9')),
    },
    {
      name: 'World API 不兼容',
      code: 'E_VERSION_HOST',
      mutate: (files) => files.set('playbook.yaml', files.get('playbook.yaml')!.replace('hostApi: 6', 'hostApi: 3')),
    },
    {
      name: '包外引用',
      code: 'E_PATH_ESCAPE',
      mutate: (files) => files.set('playbook.yaml', files.get('playbook.yaml')!.replace('modules/lookup/module.yaml', '../outside.yaml')),
    },
    {
      name: '可执行文件',
      code: 'E_EXECUTABLE_FILE',
      mutate: (files) => files.set('modules/lookup/run.sh', 'echo hi\n'),
    },
    {
      name: '重复模块 ID',
      code: 'E_DUP_MODULE_ID',
      mutate: (files) => {
        files.set('modules/other/module.yaml', files.get('modules/lookup/module.yaml')!)
        files.set(
          'playbook.yaml',
          files.get('playbook.yaml')!.replace(
            'modules: [modules/lookup/module.yaml]',
            'modules: [modules/lookup/module.yaml, modules/other/module.yaml]',
          ),
        )
      },
    },
    {
      name: '面板键缺失',
      code: 'E_PANEL_KEY',
      mutate: (files) => files.set(
        'modules/lookup/module.yaml',
        files.get('modules/lookup/module.yaml')!.replace('enabledBy: lookup.enabled', 'enabledBy: lookup.missing'),
      ),
    },
    {
      name: '重复测试 ID',
      code: 'E_DUP_TEST_ID',
      mutate: (files) => files.set('tests/cases.yaml', '- id: hit\n- id: hit\n'),
    },
    {
      name: 'YAML 解析失败',
      code: 'E_YAML_PARSE',
      mutate: (files) => files.set('playbook.yaml', 'id: [unclosed\n'),
    },
    {
      name: '未知触发词',
      code: 'E_TRIGGER_UNKNOWN',
      mutate: (files) => files.set(
        'modules/lookup/module.yaml',
        files.get('modules/lookup/module.yaml')!.replace('when: direct_request', 'when: invented_trigger'),
      ),
    },
  ]

  for (const item of cases) {
    const files = basePack()
    item.mutate(files)
    const result = run(files)
    assert.equal(result.ok, false, `${item.name} 应该被拒绝`)
    assert.ok(
      result.issues.some((issue) => issue.code === item.code),
      `${item.name}: 期望 ${item.code}，实际 ${result.issues.map((issue) => issue.code).join(',')}`,
    )
  }
})

test('src 不 import 任何 node: 内建（浏览器安全）', () => {
  const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
      } else if (full.endsWith('.ts') && /(?:from\s*|import\s*\(\s*)['"]node:/.test(readFileSync(full, 'utf8'))) {
        offenders.push(full)
      }
    }
  }
  walk(srcDir)
  assert.deepEqual(offenders, [])
})
