/** 合规样例：一个最小查询包。壳、工坊、测试与文档都从这里取，不各写一份。 */
import type { PackFile } from './types.ts'

export function minimalPackFiles(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: idiom-local',
        "version: '0.1.0'",
        'schemaVersion: 1',
        'hostApi: 6',
        'modules: [modules/lookup/module.yaml]',
        'panel: panel/fields.yaml',
        'tests: tests/cases.yaml',
        '',
      ].join('\n'),
    },
    {
      path: 'modules/lookup/module.yaml',
      text: [
        'id: lookup',
        'when: direct_request',
        'unless: [quoted_only]',
        'inject: [turn_event]',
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
      ].join('\n'),
    },
    { path: 'modules/lookup/prompt.md', text: '只查当前会话的本地词典。没查到就直说，不自动联网。\n' },
    {
      path: 'panel/fields.yaml',
      text: [
        'lookup.enabled:',
        '  type: boolean',
        '  default: true',
        '  label: 启用本地查梗',
        '  description: 关闭后不再挂载查梗模块',
        '  storage: 壳的设置命名空间（settings/idiom-local.json）',
        '  privacy: 不读取聊天以外的数据',
        '  recover: 在面板里重新打开即可',
        '',
      ].join('\n'),
    },
    {
      path: 'tests/cases.yaml',
      text: [
        '# 封闭语法：id 必填且唯一；input / fixture / expect / forbid 只允许共享词表里的键。',
        '- id: hit',
        '  input: {facts: [direct_request]}',
        "  expect: {mounted: [lookup], channels: [turn_event], injectedText: ['只查当前会话的本地词典']}",
        '- id: quote',
        '  input: {facts: [direct_request, quoted_only]}',
        '  expect: {mounted: []}',
        '  forbid: {channels: [turn_event]}',
        '',
      ].join('\n'),
    },
  ]
}
