/**
 * 六个工具的参数声明（四个只读 + 导出 / 导入）。
 *
 * 包输入（files / draft）由 validate、preview 与 export 共用同一形状，但各工具 schema
 * 不能共享同一批嵌套对象引用：`packInputProperties()` 每次调用都新建一份。
 */
import { TEMPLATE_KINDS } from './templates.ts';

/** files / draft 二选一。工厂而不是常量，避免两个工具 schema 互相串改。 */
export function packInputProperties(): Record<string, unknown> {
  return {
    files: {
      type: 'array',
      description: '包文件集合：相对包根的路径与原文。与 draft 二选一。',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对包根的路径，只用 / 分隔。' },
          text: { type: 'string', description: '文件原文。' },
        },
        required: ['path', 'text'],
        additionalProperties: false,
      },
    },
    draft: {
      type: 'string',
      description:
        '草稿目录：相对草稿根的名字，或用户明确给定的绝对目录。与 files 二选一；仅在工坊启用时读取。',
    },
  };
}

/** 可选的字符串数组参数：handler 去重，schema 用 uniqueItems 明说。 */
function stringListProperty(description: string): Record<string, unknown> {
  return {
    type: 'array',
    items: { type: 'string' },
    uniqueItems: true,
    description,
  };
}

export const SCHEMA_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

export const TEMPLATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: [...TEMPLATE_KINDS],
      description: '骨架种类：minimal 最小可校验包；family 家族模块骨架。',
    },
  },
  required: ['kind'],
  additionalProperties: false,
};

export const VALIDATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: packInputProperties(),
  additionalProperties: false,
};

export const PREVIEW_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    triggers: stringListProperty('本轮事件事实的触发词（共享词表里的字符串，重复项只算一次）。省略视为空。'),
    disabled: stringListProperty('被停用的模块 id（重复项只算一次）。'),
    unauthorized: stringListProperty('当前未授权的模块 id（重复项只算一次）。'),
  },
  additionalProperties: false,
};

export const EXPORT_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    out: {
      type: 'string',
      description:
        '目标文件路径：相对路径按工坊导出目录（数据目录下的 humanlike-workshop/exports）解析；绝对路径视为用户明确给定。',
    },
    overwrite: {
      type: 'boolean',
      description: '目标文件已存在时是否覆盖。默认 false：已存在就拒绝。',
    },
  },
  required: ['out'],
  additionalProperties: false,
};

export const IMPORT_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    bundle: {
      type: 'string',
      description:
        '单文件包路径：相对路径按工坊导出目录解析；绝对路径视为用户明确给定。只读这一个文件。',
    },
    name: {
      type: 'string',
      description: '目标草稿名（草稿根下的相对路径）。省略时用包 id。',
    },
    overwrite: {
      type: 'boolean',
      description: '目标草稿已存在时是否覆盖。默认 false：同 id 覆盖必须显式确认。',
    },
  },
  required: ['bundle'],
  additionalProperties: false,
};
