/**
 * 工坊对声明式工具（#54）的校验与预览：
 *
 * - 预览只读声明：id、说明、参数字段、动作与模板引用，不执行包内代码；
 * - 校验器与壳共用同一份共享实现（validatePack / checkToolArgs / renderToolResult），
 *   同一份声明在工坊与壳得到同一个判定与同一段渲染文本。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkToolArgs,
  renderToolResult,
  readStateDeclaration,
  type PackFile,
  type StateDeclaration,
} from 'humanlike-playbook-schema';
import { previewPack, renderPreview } from '../src/index.ts';

const file = (path: string, text: string): PackFile => ({ path, text });

const packFiles = (toolLines: readonly string[]): PackFile[] => [
  file(
    'playbook.yaml',
    ['id: tools-preview', "version: '0.1.0'", 'schemaVersion: 1', 'hostApi: 6', 'modules: [modules/m1/module.yaml]', ''].join(
      '\n',
    ),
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
      ...toolLines.map((line) => `  ${line}`),
      '',
    ].join('\n'),
  ),
  file('modules/m1/prompt.md', '测试模块。\n'),
];

const TOOL_LINES = [
  '- id: pet',
  '  description: 摸摸头：加精力',
  '  permissions: [state.write.m1]',
  '  input:',
  '    type: object',
  '    properties:',
  '      amount: {type: number, description: 幅度}',
  '    required: [amount]',
  '    additionalProperties: false',
  '  actions:',
  '    - {type: increase, state: energy, by: 1}',
  "  result: '精力 {{state.energy}}，幅度 {{input.amount}}'",
];

const declaration = (): StateDeclaration => {
  const result = readStateDeclaration(
    { name: 'energy', type: 'number', default: 50, min: 0, max: 100 },
    new Set(),
    'state[0]',
  );
  assert.equal(result.problems.length, 0);
  return result.declaration!;
};

test('预览声明式工具：参数、动作、权限与模板引用都列出，不执行动作', () => {
  const result = previewPack(packFiles(TOOL_LINES), { triggers: new Set(['always']) });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
  if (!result.ok) return;

  assert.equal(result.tools.length, 1);
  const tool = result.tools[0]!;
  assert.equal(tool.moduleId, 'm1');
  assert.equal(tool.id, 'pet');
  assert.equal(tool.description, '摸摸头：加精力');
  assert.deepEqual(tool.permissions, ['state.write.m1']);
  assert.deepEqual(tool.parameters, [
    { name: 'amount', type: 'number', required: true, description: '幅度' },
  ]);
  assert.deepEqual(tool.actions, [
    { type: 'increase', state: 'energy', permission: 'state.write.m1' },
  ]);
  assert.equal(tool.result, '精力 {{state.energy}}，幅度 {{input.amount}}');
  assert.deepEqual(tool.resultRefs, { states: ['energy'], inputs: ['amount'] });

  // 目录与 list 都标出「声明式」，不冒充实现绑定。
  assert.match(result.baseline.catalog.text, /pet\(声明式\)/);
  assert.match(result.baseline.list.text, /m1\/pet（声明式）/);

  const rendered = renderPreview(result);
  assert.ok(rendered.includes('声明式工具（1 个'), rendered);
  assert.ok(rendered.includes('参数：amount: number（必填）'), rendered);
  assert.ok(rendered.includes('模板引用：state.energy、input.amount'), rendered);
});

test('子集外关键字与未知 type：与壳同一份校验器拒绝', () => {
  const cases: Array<[string, readonly string[]]> = [
    ['属性 enum', TOOL_LINES.map((line) => line.replace('{type: number, description: 幅度}', '{type: number, enum: [1, 2]}'))],
    ['未知 type', TOOL_LINES.map((line) => line.replace('{type: number, description: 幅度}', '{type: decimal}'))],
  ];
  for (const [name, lines] of cases) {
    const result = previewPack(packFiles(lines), { triggers: new Set(['always']) });
    assert.equal(result.ok, false, name);
    if (result.ok) continue;
    assert.ok(
      result.issues.some((issue) => issue.code === 'E_TOOL_INPUT'),
      `${name}：${result.issues.map((issue) => issue.code).join(',')}`,
    );
  }
});

test('工坊与壳同结果：同一份声明用同一套运行时函数判定与渲染', () => {
  const result = previewPack(packFiles(TOOL_LINES), { triggers: new Set(['always']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const tool = result.tools[0]!;
  const declarations = new Map([[declaration().name, declaration()] as const]);

  // 参数检查：壳的 exec 入口调用的就是这一个函数。
  assert.equal(checkToolArgs({ type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false }, { amount: 3 }), undefined);
  assert.match(
    checkToolArgs({ type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false }, {}) ?? '',
    /缺少必填字段：amount/,
  );

  // 模板渲染：壳的动作执行完之后调用的也是这一个函数。
  assert.equal(
    renderToolResult(tool.result!, declarations, { energy: 55 }, { amount: 3 }),
    '精力 55，幅度 3',
  );
});
