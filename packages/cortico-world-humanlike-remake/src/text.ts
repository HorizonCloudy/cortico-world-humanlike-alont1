/**
 * 面向模型与人的中文文案：只有这一份。
 * tools() 与 describe（describe.json）引用同一批常量，不各写一份。
 */

export const TEXT = {
  label: '人味·重制',
  envTitle: '环境前缀模板',
  envDesc: '静态前缀只放声明 static_prefix 的模块正文；当轮触发的内容不写进前缀。',
  listDesc: '列出当前可用的能力（模块与工具）。只列可用项：未启用的包、未授权的工具不会出现。',
  execDesc:
    '执行当前包里一个已授权工具。每次调用都重新校验会话、发言人、包版本、实现、参数与授权；任一不满足就不返回数据。同一 operationId 重复调用返回同一回执。',
} as const;

/** 工具名：定义、回执文案与测试共用一份。 */
export const TOOL_LIST = 'humanlike_list';
export const TOOL_EXEC = 'humanlike_exec';

export const LIST_SUMMARY = '列出当前可用能力';
export const EXEC_SUMMARY = '逐次校验后执行一个已授权工具';

/** 工具参数声明；tools() 与 describe 共用同一份。 */
export const LIST_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

/** exec 认得的参数名：与下面声明同一份，运行期按它拒未知键。 */
export const EXEC_ARG_KEYS = [
  'operationId',
  'packId',
  'packVersion',
  'moduleId',
  'toolId',
  'args',
] as const;

export const EXEC_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    operationId: { type: 'string', description: '操作 id；同一 id 重复调用返回同一回执，不重复执行。' },
    packId: {
      type: 'string',
      description:
        '包 id。组合里挂了多个包时必填；只挂一个包时可省略。模块 id 在多个包里重名时必须显式指定。',
    },
    packVersion: { type: 'string', description: '调用方看到的包版本；与该包当前挂载版本不一致时拒绝。' },
    moduleId: { type: 'string', description: '模块 id。' },
    toolId: { type: 'string', description: '工具绑定 id。' },
    args: { type: 'object', description: '工具参数，按实现的输入约定。', additionalProperties: true },
  },
  required: ['operationId', 'packVersion', 'moduleId', 'toolId'],
  additionalProperties: false,
};
