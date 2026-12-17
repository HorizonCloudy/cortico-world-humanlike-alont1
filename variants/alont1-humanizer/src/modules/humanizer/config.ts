/**
 * 「按模型自动优化人味」配置段：worlds.humanlike.humanizer.*
 *
 * 只做本地统计：观察输出里的 AI 腔指纹，按模型家族累积权重，生成一行正向提示。
 * 不调模型、不联网。
 */
import type { ConfigGroup } from 'cortico/core/types.ts'

export interface HumanizerConfigSection {
  /** 是否根据实际输出自动更新模型档案。 */
  autoTune: boolean
  /** 至少观察多少轮才把提示写进前缀。 */
  minTurns: number
  /** 一行提示最多列几条毛病。 */
  maxTells: number
  /** 提示的字符预算。 */
  promptBudgetChars: number
  /** 注入场合（竖线分隔）。 */
  scenes: string
}

export const HUMANIZER_DEFAULTS: HumanizerConfigSection = {
  autoTune: true,
  minTurns: 3,
  maxTells: 3,
  promptBudgetChars: 160,
  scenes: 'default|group',
}

export const HUMANIZER_CONFIG_GROUP: ConfigGroup = {
  id: 'world:humanizer',
  owner: 'world:humanizer',
  schema: {
    type: 'object',
    title: '按模型自动优化人味',
    description: '观察每个模型实际输出的 AI 腔指纹，按家族累积画像，只把最关键的几条写回提示词。',
    properties: {
      'worlds.humanizer.autoTune': {
        type: 'boolean',
        title: '自动更新模型档案',
        'x-hot': true,
        description: '默认开启：每轮结束后统计输出里的破折号、对称句、总结升华等指纹。关闭后只保留已有档案。',
      },
      'worlds.humanizer.minTurns': {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        title: '多少轮后才给提示',
        'x-hot': true,
        description: '默认 3 轮；样本太少时宁可不写，避免一条误判影响语气。',
      },
      'worlds.humanizer.maxTells': {
        type: 'integer',
        minimum: 1,
        maximum: 6,
        title: '提示最多列几条',
        'x-hot': true,
        description: '默认 3 条；越少越聚焦，越多越像检查清单。',
      },
      'worlds.humanizer.promptBudgetChars': {
        type: 'integer',
        minimum: 40,
        maximum: 600,
        title: '提示字符预算',
        'x-hot': true,
        description: '默认 160 字；超出直接截断。',
      },
      'worlds.humanizer.scenes': {
        type: 'string',
        title: '注入场合',
        'x-hot': false,
        description: '竖线分隔，默认 default|group；工作语境不注入。',
      },
    },
  },
}
