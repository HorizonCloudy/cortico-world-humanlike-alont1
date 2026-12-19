/** workshop_schema 的正文：共享包的版本常量、词表、通道、面板类型与错误码说明。 */
import {
  ERROR_CODES,
  INJECTION_CHANNELS,
  PANEL_FIELD_TYPES,
  SCHEMA_VERSION,
  SUPPORTED_HOST_APIS,
  TRIGGER_VOCABULARY,
  WORLD_API,
} from 'humanlike-playbook-schema';
import type { ErrorCode, InjectionChannel, PanelFieldType } from 'humanlike-playbook-schema';

const CHANNEL_NOTES: Record<InjectionChannel, string> = {
  static_prefix: '静态前缀：同一启用期内逐字节稳定，吃 KV 缓存。',
  turn_event: '当轮事件附注：随本轮来信进入，不写系统前缀。',
  tool_receipt: '工具回执：按需返回的详细内容与数据。',
};

const PANEL_TYPE_NOTES: Record<PanelFieldType, string> = {
  boolean: '开关。',
  string: '文本。',
  number: '数字，可带 min/max。',
  enum: '枚举，default 必须在 values 里。',
};

/** 错误码的人话说明；键与共享包的 ERROR_CODES 一一对应，漏一个会编译期报错。 */
const ERROR_CODE_NOTES: Record<keyof typeof ERROR_CODES, string> = {
  YAML_PARSE: 'YAML 解析失败',
  FILE_TYPE: '文件扩展名不在允许清单',
  FILE_SIZE: '单文件超过字节上限',
  FILE_COUNT: '文件数超过上限',
  DUP_FILE: '同一路径出现两次',
  PATH_BACKSLASH: '路径含反斜杠',
  PATH_ABSOLUTE: '路径是绝对路径',
  PATH_ESCAPE: '路径跳出包根（..）',
  PATH_EMPTY: '路径为空',
  PATH_UNSAFE: '路径段不安全（控制字符、尾点/空格、Windows 设备名）',
  ROOT_MISSING: '缺包根清单 playbook.yaml',
  ROOT_SHAPE: '包根清单不是对象',
  ROOT_FIELD: '包根字段缺失或形状不对',
  ID_PATTERN: 'id 不合命名规则',
  VERSION_PACK: '包版本不是 semver',
  VERSION_SCHEMA: '清单格式版本不兼容',
  VERSION_HOST: 'World API 版本不兼容',
  REF_MISSING: '引用的文件不存在',
  MODULE_SHAPE: '模块声明不是对象',
  MODULE_FIELD: '模块字段形状不对',
  DUP_MODULE_ID: '模块 id 重复',
  TRIGGER_SHAPE: '触发词声明形状不对',
  TRIGGER_UNKNOWN: '触发词不在封闭词表里',
  INJECT_SHAPE: '注入通道声明不对',
  DUP_TOOL_ID: '工具 id 重复',
  TOOL_SHAPE: '工具绑定形状不对',
  UNKNOWN_IMPL: '绑定了未登记的预审实现',
  PERMISSION_MISSING: '缺实现要求的权限声明',
  PANEL_SHAPE: '面板文件不是键值对象',
  PANEL_FIELD: '面板字段声明不合法',
  PANEL_KEY: '面板键不合法或引用不存在',
  TESTS_SHAPE: '测试用例文件形状不对',
  DUP_TEST_ID: '测试用例 id 重复',
  READS_SHAPE: 'reads 不是字符串数组或有重复项',
  READS_KEY: 'reads 指向的面板键不存在，或提示词占位符没有声明',
  REQUIRES_SHAPE: 'requires 不是字符串数组或有重复项',
  REQUIRES_MISSING: 'requires 依赖的模块不存在',
  REQUIRES_CYCLE: '模块依赖成环',
  CODE_DECL: '代码/脚本文件没有在根清单声明',
  UI_DECL: 'UI 文件没有在根清单声明',
};

export function schemaText(): string {
  const codeEntries = Object.entries(ERROR_CODES) as Array<[keyof typeof ERROR_CODES, ErrorCode]>;
  return [
    '人味 Playbook schema（共享包 humanlike-playbook-schema，壳与工坊引用同一份）',
    '',
    '版本常量',
    `- World API：${WORLD_API}`,
    `- 当前支持的 World API：${SUPPORTED_HOST_APIS.join('、')}`,
    `- 清单格式版本 SCHEMA_VERSION：${SCHEMA_VERSION}`,
    '',
    `触发词表（封闭枚举，共 ${TRIGGER_VOCABULARY.length} 个；包只能引用这里列出的词）`,
    ...TRIGGER_VOCABULARY.map((token) => `- ${token}`),
    '',
    '触发表达：when 可以是触发词数组（全部满足），也可以是 {all, any, none} 布尔树（可嵌套，',
    '空数组按数学语义：all 真、any 假、none 真）；unless 仍是数组（任一命中即排除）。',
    '文档与模板推荐先用平铺或一层嵌套。',
    '',
    '模块扩展：reads 声明读取的面板键（值进 {{panel.key}} 与工具只读参数 ctx.panel）；',
    'requires 声明必须先挂载的模块（缺失或成环是校验错误）。',
    '',
    '注入通道（模块至少声明一条；纯提示词模块不能只靠工具回执）',
    ...INJECTION_CHANNELS.map((channel) => `- ${channel}：${CHANNEL_NOTES[channel]}`),
    '',
    '面板字段类型',
    ...PANEL_FIELD_TYPES.map((type) => `- ${type}：${PANEL_TYPE_NOTES[type]}`),
    '',
    '错误码（壳与工坊按码分支，不按 message 分支）',
    ...codeEntries.map(([key, code]) => `- ${code}：${ERROR_CODE_NOTES[key]}`),
  ].join('\n');
}
