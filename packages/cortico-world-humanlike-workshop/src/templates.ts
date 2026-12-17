/** workshop_template 的模板：种类是唯一来源，文件集合由穷尽 switch 给出。 */
import { SCHEMA_VERSION, WORLD_API, minimalPackFiles } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';

export const TEMPLATE_KINDS = ['minimal', 'family'] as const;

export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const isTemplateKind = (value: unknown): value is TemplateKind =>
  typeof value === 'string' && (TEMPLATE_KINDS as readonly string[]).includes(value);

/** 家族模块骨架：纯提示词模块（tools: []），只走前缀与当轮附注两条通道。 */
function familyTemplateFiles(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: [
        'id: family-module',
        "version: '0.1.0'",
        `schemaVersion: ${SCHEMA_VERSION}`,
        `hostApi: ${WORLD_API}`,
        'modules: [modules/memory/module.yaml]',
        '',
      ].join('\n'),
    },
    {
      path: 'modules/memory/module.yaml',
      text: [
        'id: memory',
        'when: [always]',
        'unless: []',
        'inject: [static_prefix, turn_event]',
        'priority: 10',
        'prompt: modules/memory/prompt.md',
        'tools: []',
        '',
      ].join('\n'),
    },
    {
      path: 'modules/memory/prompt.md',
      text: '这里写 memory 家族的固定口风与当轮附注。未触发的模块不注入。\n',
    },
  ];
}

/** 模板文件集合；测试与工具共用同一份。 */
export function templateFiles(kind: TemplateKind): PackFile[] {
  switch (kind) {
    case 'minimal':
      return minimalPackFiles();
    case 'family':
      return familyTemplateFiles();
    default: {
      const unreachable: never = kind;
      throw new Error(`未知模板种类：${String(unreachable)}`);
    }
  }
}

export function templateText(kind: TemplateKind): string {
  const files = templateFiles(kind);
  const lines = [`模板 ${kind}：${files.length} 个文件（可原样交给 workshop_validate）。`, ''];
  for (const file of files) {
    lines.push(`===== ${file.path} =====`, file.text.replace(/\n$/, ''), '');
  }
  return lines.join('\n').trimEnd();
}
