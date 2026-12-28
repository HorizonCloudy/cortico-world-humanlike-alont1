/**
 * 十四个工具的参数声明（八个只读：schema / template / validate / preview / test / simulate /
 * debug / diff；六个写：pack / export / import / derive / update / expand）。
 *
 * 包输入（files / draft）由 validate、preview、test、debug、pack、export、diff、update 与 expand
 * 共用同一形状，但各工具 schema 不能共享同一批嵌套对象引用：`packInputProperties()` 每次调用
 * 都新建一份。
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

/**
 * out / overwrite 的共用基础声明：pack 与 export 只在 out 的含义上不同，
 * 各自展开后再覆盖 description，不把同一段声明抄两遍。
 */
function bundleTargetProperties(): {
  out: Record<string, unknown>;
  overwrite: Record<string, unknown>;
} {
  return {
    out: { type: 'string' },
    overwrite: {
      type: 'boolean',
      description: '目标已存在时是否覆盖。默认 false：已存在就拒绝。',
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

/**
 * Validate 的参数：包输入（files / draft 二选一）与可选的组合文档。
 * composition 与壳用同一份校验器（shared composition.ts），工坊不另写一套规则。
 */
export const VALIDATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    composition: {
      type: 'object',
      description:
        '可选的 Playbook 组合文档：{formatVersion, primary, extensions:[{id, enabled}], overrides:[...]}。' +
        '与壳共用同一份校验器；同时给包时还核对包 id、版本与覆盖绑定。',
    },
  },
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
    ...bundleTargetProperties(),
    out: {
      type: 'string',
      description:
        '目标文件路径：相对路径按工坊导出目录（数据目录下的 humanlike-workshop/exports）解析；绝对路径视为用户明确给定。',
    },
    verbatim: {
      type: 'boolean',
      description:
        '原样另存：只用于清单格式版本不受支持的包（第 1 版已退役，或版本高于当前支持）。不校验包形状、不写署名、不重签，把输入原文按原字节原样打成一个不能安装的只读备份 bundle；当前第 2 版合法包请用普通导出。默认 false。',
    },
  },
  required: ['out'],
  additionalProperties: false,
};

export const TEST_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    counterexamples: {
      type: 'boolean',
      description:
        '同时跑工坊自维护的坏包反例集（独立于包作者自测）。任何一条不符预期都说明运行器自身有 bug。默认 false。',
    },
  },
  additionalProperties: false,
};

export const PACK_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    ...bundleTargetProperties(),
    out: {
      type: 'string',
      description:
        '目标目录（不是文件名）：分发文件固定命名为 <id>-<version>.humanlike.json。省略 = 工坊导出目录；相对路径按导出目录解析；绝对路径视为用户明确给定（目录必须已存在）。',
    },
  },
  additionalProperties: false,
};

/**
 * 导入来源四选一：bundle（本地文件）、text（粘贴）、ffa（FFA 信封）、url（网址）。
 * url 在共享守卫落地前只返回「尚未支持」，不自己发请求。
 */
export const IMPORT_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    bundle: {
      type: 'string',
      description:
        '本地单文件包路径：相对路径按工坊导出目录解析；绝对路径视为用户明确给定。与 text / ffa / url 四选一。',
    },
    text: {
      type: 'string',
      description: '粘贴的单文件包文本（与 bundle 文件相同的 JSON 内容）。与 bundle / ffa / url 四选一。',
    },
    ffa: {
      type: ['string', 'object'],
      description:
        'FFA 内容包信封（JSON 字符串或对象）：取其文本作为单文件包；信封声明 sha256 时先核对，不符就拒绝。与 bundle / text / url 四选一。',
    },
    url: {
      type: 'string',
      description:
        '网址导入：尚未支持（等共享守卫落地），会明确拒绝且不发任何请求。与 bundle / text / ffa 四选一。',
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
  additionalProperties: false,
};

/** 模拟一段对话：包输入 + 每轮事实 + 初始状态 + 模块权限 + 时间回放。 */
export const SIMULATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    turns: {
      type: 'array',
      description:
        '模拟对话：每轮的触发事实、停用与未授权模块，以及这一轮的时刻（给了 at 才回放时间规则）。省略 = 一轮空事实（只命中 always）。',
      items: {
        type: 'object',
        properties: {
          triggers: stringListProperty('本轮事件事实的触发词（共享词表里的字符串，重复项只算一次）。'),
          disabled: stringListProperty('被停用的模块 id。'),
          unauthorized: stringListProperty('当前未授权的模块 id。'),
          at: {
            type: 'string',
            description: '这一轮的时刻（ISO 8601）：时间规则按它求值，同一输入同一结果。',
          },
        },
        additionalProperties: false,
      },
    },
    state: {
      type: 'object',
      description: '模块 id → 状态名 → 初始值；省略的项按声明的默认值。',
      additionalProperties: { type: 'object', additionalProperties: true },
    },
    permissions: {
      type: 'object',
      description: '模块 id → 该模块工具声明的权限并集；用来显示哪些动作会被授权。',
      additionalProperties: { type: 'array', items: { type: 'string' } },
    },
    timezone: {
      type: 'string',
      description: '回放时间规则用的 IANA 时区（如 Asia/Shanghai）；省略按 UTC。',
    },
  },
  additionalProperties: false,
};

/**
 * 行为调试器（#56）：包输入 + 一轮事实 + 内存状态 + 注入时钟。
 * 只解释共享解释器的判定，不执行包内代码、不读写运行时存档。
 */
export const DEBUG_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    moduleId: {
      type: 'string',
      description: '只看这个模块的细节（作用域、规则、时间）；省略时解释全部模块的挂载与触发树。',
    },
    triggers: stringListProperty('本轮事件事实的触发词（共享词表里的字符串，重复项只算一次）。省略视为空。'),
    disabled: stringListProperty('被停用的模块 id（重复项只算一次）。'),
    unauthorized: stringListProperty('当前未授权的模块 id（重复项只算一次）。'),
    state: {
      type: 'object',
      description: '模块 id → 状态名 → 当前值；只用于规则解释，省略按声明默认值。',
      additionalProperties: { type: 'object', additionalProperties: true },
    },
    at: {
      type: 'string',
      description: '注入时钟（ISO 8601）：时间规则与本地部件按它求值；省略取当前时刻。',
    },
    timezone: {
      type: 'string',
      description: '注入时钟的 IANA 时区（如 Asia/Shanghai）；省略按 UTC。',
    },
    maxChars: {
      type: 'integer',
      description: '本次输出的字符上限；省略用共享默认上限。',
    },
  },
  additionalProperties: false,
};

/* ── 继承与派生（#62） ──────────────────────────────────────────── */

/** 父包来源选择：diff / update 用（父包 id 来自派生记录，不再手填）。 */
function parentSelectorProperties(): Record<string, unknown> {
  return {
    parentVersion: {
      type: 'string',
      description:
        '父包版本：只接受精确 semver（如 1.2.3），不接受区间或标签。同 id 多候选时用它选版本。',
    },
    parentPath: {
      type: 'string',
      description:
        '候选的真实路径（回执里列出的那个，绝对路径）：同 id 同版本有多个来源时用它消歧。',
    },
    parentBundle: {
      type: 'string',
      description:
        '父包单文件包路径：相对路径按工坊导出目录解析；绝对路径视为用户明确给定（必须在数据目录或 allowedRoots 内）。',
    },
    parentDraft: {
      type: 'string',
      description: '已导入的父包草稿名（草稿根下的相对路径）。仅在工坊启用时可读。',
    },
  };
}

export const DERIVE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    parent: {
      type: 'string',
      description:
        '父包 id。只从显式来源查找：allowedRoots、数据目录默认包根（humanlike-remake/packs）、parentBundle 或 parentDraft；不猜、不静默取第一个。',
    },
    ...parentSelectorProperties(),
    id: {
      type: 'string',
      description:
        '派生包自己的包 id；省略 = <父包 id>-derived。必须与父包不同：同 id 会被壳的替换/升级规则接管。',
    },
    version: { type: 'string', description: '派生包版本（semver）；省略 0.1.0。' },
    name: { type: 'string', description: '目标草稿名（草稿根下的相对路径）；省略 = 派生包 id。' },
    overwrite: {
      type: 'boolean',
      description: '目标草稿已存在时是否覆盖。默认 false：已存在就拒绝。',
    },
  },
  required: ['parent'],
  additionalProperties: false,
};

export const DIFF_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    ...parentSelectorProperties(),
  },
  additionalProperties: false,
};

export const UPDATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    ...parentSelectorProperties(),
    apply: {
      type: 'boolean',
      description:
        'false（默认）= 只报告合并计划；true = 没有冲突时把合并结果写回 draft（必须用 draft 输入，不能用 files）。有冲突时整批拒绝。',
    },
  },
  additionalProperties: false,
};

export const EXPAND_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    ...packInputProperties(),
    out: {
      type: 'string',
      description:
        '成品单文件包路径：相对路径按工坊导出目录解析；绝对路径视为用户明确给定。省略 = 导出目录下的 <id>-<version>.humanlike.json。',
    },
    overwrite: {
      type: 'boolean',
      description: '目标已存在时是否覆盖。默认 false：已存在就拒绝。',
    },
  },
  additionalProperties: false,
};
