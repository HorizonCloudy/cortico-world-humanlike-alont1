/**
 * 「社交画像」配置段：worlds.humanlike.social.*
 *
 * 默认全本地统计，不调模型、不联网；LLM 释义默认关闭且必须进审核队列。
 */
import type { ConfigGroup } from 'cortico/core/types.ts'

export interface SocialConfigSection {
  syncGapSec: number
  analysis: {
    windowDays: number
    minTermCount: number
    burstWindowDays: number
    useLlm: boolean
    autoApprove: boolean
    maxReview: number
  }
  profile: {
    maxPeople: number
    decayDays: number
    minMessages: number
  }
  lexicon: {
    maxEntries: number
    maxTermsPerScope: number
  }
  sticker: {
    enabled: boolean
    storeThumbnails: boolean
    maxAssets: number
  }
  topic: {
    shiftThreshold: number
    windowSize: number
    tangentMinMessages: number
  }
  prompt: {
    budgetChars: number
    scenes: string
  }
  privacy: {
    retentionDays: number
    optOutPeople: string
  }
}

export const SOCIAL_DEFAULTS: SocialConfigSection = {
  syncGapSec: 30,
  analysis: { windowDays: 30, minTermCount: 3, burstWindowDays: 7, useLlm: false, autoApprove: false, maxReview: 200 },
  profile: { maxPeople: 200, decayDays: 90, minMessages: 3 },
  lexicon: { maxEntries: 500, maxTermsPerScope: 400 },
  sticker: { enabled: true, storeThumbnails: false, maxAssets: 300 },
  topic: { shiftThreshold: 0.35, windowSize: 8, tangentMinMessages: 3 },
  prompt: { budgetChars: 400, scenes: 'default|group' },
  privacy: { retentionDays: 180, optOutPeople: '' },
}

const REBOOT = '重启 World 生效。'

export const SOCIAL_CONFIG_GROUP: ConfigGroup = {
  id: 'world:social',
  owner: 'world:social',
  schema: {
    type: 'object',
    title: '社交画像与语言资产',
    description: '从聊天里统计人物画像、关系、梗/黑话、表情包、话题与表达风格；默认不调模型、不联网。',
    properties: {
      'worlds.social.syncGapSec': {
        type: 'integer', minimum: 5, maximum: 600, title: '分析节流（秒）', 'x-hot': false,
        description: '回合结束后延迟多久再读事件库，默认 30 秒。',
      },
      'worlds.social.analysis.minTermCount': {
        type: 'integer', minimum: 2, maximum: 100, title: '新词候选最低次数', 'x-hot': false,
        description: '一个词至少出现几次才进候选，默认 3。',
      },
      'worlds.social.analysis.burstWindowDays': {
        type: 'integer', minimum: 1, maximum: 60, title: '爆发度窗口（天）', 'x-hot': false,
        description: '近期频率相对长期均值高多少才叫「突然火起来」，默认 7 天。',
      },
      'worlds.social.analysis.useLlm': {
        type: 'boolean', title: '允许用 LLM 补释义', 'x-hot': false,
        description: '默认关闭。开启后只在宿主提供 cognition 或配置了外部模型时，给候选写一句释义；结果仍需审核。',
      },
      'worlds.social.analysis.autoApprove': {
        type: 'boolean', title: '高置信候选自动通过', 'x-hot': false,
        description: '默认关闭；开启也只对置信度 ≥0.85 的候选生效。',
      },
      'worlds.social.analysis.maxReview': {
        type: 'integer', minimum: 20, maximum: 2000, title: '审核队列上限', 'x-hot': false,
        description: '默认 200；超出丢最旧的低置信候选。',
      },
      'worlds.social.profile.maxPeople': {
        type: 'integer', minimum: 10, maximum: 2000, title: '最多画像人数', 'x-hot': false,
        description: '默认 200；超出按最近活跃度淘汰。',
      },
      'worlds.social.profile.decayDays': {
        type: 'integer', minimum: 7, maximum: 3650, title: '画像衰减天数', 'x-hot': false,
        description: '长期不活跃的人按此半衰期降低置信度，默认 90 天。',
      },
      'worlds.social.profile.minMessages': {
        type: 'integer', minimum: 1, maximum: 100, title: '画像最少消息数', 'x-hot': false,
        description: '少于这个数只留统计，不生成摘要，默认 3。',
      },
      'worlds.social.lexicon.maxEntries': {
        type: 'integer', minimum: 50, maximum: 5000, title: '词典条目上限', 'x-hot': false,
        description: '默认 500；超出淘汰最久未出现、最低置信的条目。',
      },
      'worlds.social.lexicon.maxTermsPerScope': {
        type: 'integer', minimum: 50, maximum: 5000, title: '每个范围的词条统计上限', 'x-hot': false,
        description: '默认 400；防止 n-gram 统计把 JSON 撑大。',
      },
      'worlds.social.sticker.enabled': {
        type: 'boolean', title: '记表情包使用', 'x-hot': false,
        description: '默认开启：只记图片哈希、句柄、标签与使用场景，不复制图片本体。',
      },
      'worlds.social.sticker.storeThumbnails': {
        type: 'boolean', title: '保存表情包缩略图', 'x-hot': false,
        description: '默认关闭；开启会把图片复制到数据目录，占磁盘。',
      },
      'worlds.social.sticker.maxAssets': {
        type: 'integer', minimum: 20, maximum: 2000, title: '表情包库上限', 'x-hot': false,
        description: '默认 300。',
      },
      'worlds.social.topic.shiftThreshold': {
        type: 'number', minimum: 0.05, maximum: 0.95, title: '话题切换阈值', 'x-hot': false,
        description: '相邻消息相似度低于它就算换话题，默认 0.35；越高越容易切分。',
      },
      'worlds.social.topic.tangentMinMessages': {
        type: 'integer', minimum: 1, maximum: 50, title: '岔题升格条数', 'x-hot': false,
        description: '一个岔题聊到这么多条就升为主线，默认 3。',
      },
      'worlds.social.prompt.budgetChars': {
        type: 'integer', minimum: 80, maximum: 2000, title: '社交段字符预算', 'x-hot': true,
        description: '硬上限，默认 400 字。',
      },
      'worlds.social.prompt.scenes': {
        type: 'string', title: '注入画像的场合', 'x-hot': false,
        description: '竖线分隔，默认 default|group。',
      },
      'worlds.social.privacy.optOutPeople': {
        type: 'string', title: '不分析的人 / 群（竖线分隔）', 'x-hot': false,
        description: '账号或群号命中就完全跳过。',
      },
      'worlds.social.privacy.retentionDays': {
        type: 'integer', minimum: 7, maximum: 3650, title: '保留天数', 'x-hot': false,
        description: `超期画像与词典条目在下次整理时删除，默认 180 天。${REBOOT}`,
      },
    },
  },
}
