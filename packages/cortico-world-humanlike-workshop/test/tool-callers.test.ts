/**
 * 工具的调用方 callers 与可见性分层（#120）：工坊目录与 list 文本。
 *
 * - catalogText 保留仅流程工具并标注「仅流程」；
 * - listText 同步隐藏仅流程工具（模型视角下等于不存在）；
 * - 只有仅流程工具的模块按纯提示词模块列出。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackFile } from 'humanlike-playbook-schema';
import { previewPack } from '../src/index.ts';

const file = (path: string, text: string): PackFile => ({ path, text });

const files = (): PackFile[] => [
  file(
    'playbook.yaml',
    [
      'id: callers-preview',
      "version: '0.1.0'",
      'schemaVersion: 2',
      'hostApi: 6',
      'modules: [modules/m1/module.yaml, modules/quiet/module.yaml]',
      '',
    ].join('\n'),
  ),
  file(
    'modules/m1/module.yaml',
    [
      'id: m1',
      'when: [always]',
      'unless: []',
      'inject: [tool_receipt]',
      'prompt: modules/m1/prompt.md',
      'state:',
      '  - {name: energy, type: number, default: 50, min: 0, max: 100}',
      'tools:',
      '  - id: lookup_both',
      '    implementation: builtin.local_dictionary',
      '    permissions: [dictionary.read_current_session]',
      '    callers: [model, flow]',
      '  - id: lookup_flow',
      '    implementation: builtin.local_dictionary',
      '    permissions: [dictionary.read_current_session]',
      '    callers: [flow]',
      '  - id: pet_flow',
      '    description: 仅流程加点精力',
      '    permissions: [state.write.m1]',
      '    callers: [flow]',
      '    actions:',
      '      - {type: increase, state: energy, by: 1}',
      "    result: '精力 {{state.energy}}'",
      '',
    ].join('\n'),
  ),
  file('modules/m1/prompt.md', '测试模块。\n'),
  file(
    'modules/quiet/module.yaml',
    [
      'id: quiet',
      'when: [always]',
      'unless: []',
      'inject: [turn_event]',
      'prompt: modules/quiet/prompt.md',
      'state:',
      '  - {name: energy, type: number, default: 50, min: 0, max: 100}',
      'tools:',
      '  - id: flow_secret',
      '    description: 仅流程工具',
      '    permissions: [state.write.quiet]',
      '    callers: [flow]',
      '    actions:',
      '      - {type: set, state: energy, value: 1}',
      '  - id: quiet_energy',
      '    implementation: builtin.local_dictionary',
      '    permissions: [dictionary.read_current_session]',
      '    callers: [flow]',
      '',
    ].join('\n'),
  ),
  file('modules/quiet/prompt.md', '只有仅流程工具的模块提示。\n'),
];

test('工坊：catalogText 保留仅流程工具并标「仅流程」，model 可见工具不标', () => {
  const result = previewPack(files(), { triggers: new Set(['always']) });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
  if (!result.ok) return;

  const catalog = result.baseline.catalog.text;
  assert.match(catalog, /lookup_both\(builtin\.local_dictionary\)/);
  assert.ok(!catalog.includes('lookup_both(builtin.local_dictionary；仅流程)'), catalog);
  assert.match(catalog, /lookup_flow\(builtin\.local_dictionary；仅流程\)/);
  assert.match(catalog, /pet_flow\(声明式；仅流程\)/);
  assert.match(catalog, /flow_secret\(声明式；仅流程\)/);
  assert.match(catalog, /quiet_energy\(builtin\.local_dictionary；仅流程\)/);
});

test('工坊：listText 隐藏仅流程工具；只有仅流程工具的模块按纯提示词模块列出', () => {
  const result = previewPack(files(), { triggers: new Set(['always']) });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
  if (!result.ok) return;

  const list = result.baseline.list.text;
  // model+flow 的工具照常列出。
  assert.match(list, /- m1\/lookup_both（builtin\.local_dictionary）/);
  // 仅流程工具不列。
  assert.ok(!list.includes('lookup_flow'), list);
  assert.ok(!list.includes('pet_flow'), list);
  assert.ok(!list.includes('flow_secret'), list);
  assert.ok(!list.includes('quiet_energy'), list);
  // 模块行仍在：只有仅流程工具的模块按纯提示词模块列出。
  assert.match(list, /- quiet：模块（通道：turn_event）/);
});
