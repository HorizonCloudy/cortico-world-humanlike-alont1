/** workshop_template 的模板：种类是唯一来源，文件集合由穷尽 switch 给出。 */
import { BUILTIN_TEMPLATE_KINDS, SCHEMA_VERSION, WORLD_API, minimalPackFiles } from 'humanlike-playbook-schema';
import type { PackFile } from 'humanlike-playbook-schema';
import { FIXED_CREDITS, ROOT_FILE_PATH, renderMetaBlock } from './pack-meta.ts';

export const TEMPLATE_KINDS = BUILTIN_TEMPLATE_KINDS;

export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const isTemplateKind = (value: unknown): value is TemplateKind =>
  typeof value === 'string' && (TEMPLATE_KINDS as readonly string[]).includes(value);

/**
 * 把 author / credits 块追加到包根清单末尾：不动其它文件，也不重排原有字段。
 * 块由 pack-meta 的 renderMetaBlock 生成（与导出同一份写法）：
 * author 为空时留一个带说明的空键，credits 默认 [HorizonCloudy, ALonT1]。
 */
function withMeta(files: readonly PackFile[], author: string): PackFile[] {
  const block = [
    ...renderMetaBlock({ author, credits: [...FIXED_CREDITS] }),
    '# 「人味」原作者 ALonT1（MIT）；在这里备注更多来源',
  ];
  return files.map((file) => {
    if (file.path !== ROOT_FILE_PATH) return file;
    const base = file.text.endsWith('\n') ? file.text : `${file.text}\n`;
    return { path: file.path, text: `${base}${block.join('\n')}\n` };
  });
}

/** 家族模块骨架：纯提示词模块（tools: []），只走前缀与当轮附注两条通道。 */
function familyTemplateFiles(author: string): PackFile[] {
  return withMeta(
    [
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
          '# when 也支持 {all, any, none} 布尔树；推荐平铺或一层嵌套：',
          '# when: {all: [direct_request], any: [scene_group], none: [quoted_only]}',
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
    ],
    author,
  );
}

/**
 * 模板文件集合；测试与工具共用同一份。
 * author 只影响包根清单里的作者行：省略时留空键，由导出前检查提示填写。
 */
export function templateFiles(kind: TemplateKind, author = ''): PackFile[] {
  switch (kind) {
    case 'minimal':
      return withMeta(minimalPackFiles(), author);
    case 'family':
      return familyTemplateFiles(author);
    default: {
      const unreachable: never = kind;
      throw new Error(`未知模板种类：${String(unreachable)}`);
    }
  }
}

export function templateText(kind: TemplateKind, author = ''): string {
  const files = templateFiles(kind, author);
  const lines = [`模板 ${kind}：${files.length} 个文件（可原样交给 workshop_validate）。`, ''];
  for (const file of files) {
    lines.push(`===== ${file.path} =====`, file.text.replace(/\n$/, ''), '');
  }
  return lines.join('\n').trimEnd();
}
