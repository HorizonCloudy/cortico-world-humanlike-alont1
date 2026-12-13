/**
 * 情景面板的规格类型：把配置项按「使用情景」重新分组。
 *
 * 每个分支只写自己的 SCENE_SPEC；渲染器 scene-panel.ts 与后端 sceneAction 完全通用。
 * key 是宿主的完整配置路径，group 是它所属的配置组 id（应用时按组批量写入）。
 */

export type SceneControl =
  | { type: 'boolean' }
  | { type: 'select'; options: Array<[value: string, label: string]> }
  | { type: 'number'; min?: number; max?: number; step?: number; unit?: string }
  | { type: 'string'; placeholder?: string; multiline?: boolean }

export interface SceneItem {
  key: string
  group: string
  label: string
  help: string
  control: SceneControl
  /** 需要重启 World 才生效的项会显示标记。 */
  restart?: boolean
  /** high 会在应用前单独确认一次。 */
  risk?: 'low' | 'medium' | 'high'
}

export interface SceneCard {
  id: string
  title: string
  emoji?: string
  description: string
  items: SceneItem[]
}

export interface SceneSpec {
  branch: string
  title: string
  intro: string
  cards: SceneCard[]
}

const SOC = 'world:humanlike.social'
const ROOT = 'world:humanlike'

export const SCENE_SPEC: SceneSpec = {
  branch: 'social',
  title: '社交画像 · 情景设置',
  intro: '按使用情景调整分析范围、语言资产与注入预算。改动先存草稿，确认后才写入真实配置（写前备份旧值）。',
  cards: [
    {
      id: 'start',
      title: '先跑起来',
      emoji: '🚀',
      description: '打开模块，决定分析节奏与是否让模型参与。',
      items: [
        { key: 'worlds.humanlike.modules.social', group: ROOT, label: '启用社交画像', help: '总开关；关闭时面板只读。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.social.syncGapSec', group: SOC, label: '分析节流', help: '回合结束后延迟多久再读事件库。', control: { type: 'number', min: 5, max: 600, unit: '秒' } },
        { key: 'worlds.humanlike.social.analysis.useLlm', group: SOC, label: '允许 LLM 补释义', help: '默认关闭；开启后也只给候选写建议，仍需人工审核。', control: { type: 'boolean' }, risk: 'medium' },
        { key: 'worlds.humanlike.social.analysis.autoApprove', group: SOC, label: '高置信自动通过', help: '默认关闭；开启也只对置信度 ≥0.85 的候选生效。', control: { type: 'boolean' }, risk: 'medium' },
      ],
    },
    {
      id: 'analyze',
      title: '分析什么',
      emoji: '🔎',
      description: '控制新词门槛、话题切分与画像规模。',
      items: [
        { key: 'worlds.humanlike.social.analysis.minTermCount', group: SOC, label: '新词最低次数', help: '一个词出现几次才进候选。', control: { type: 'number', min: 2, max: 100 } },
        { key: 'worlds.humanlike.social.analysis.burstWindowDays', group: SOC, label: '爆发度窗口', help: '近期频率相对长期均值的观察窗。', control: { type: 'number', min: 1, max: 60, unit: '天' } },
        { key: 'worlds.humanlike.social.analysis.maxReview', group: SOC, label: '审核队列上限', help: '超出丢最旧的低置信候选。', control: { type: 'number', min: 20, max: 2000 } },
        { key: 'worlds.humanlike.social.topic.shiftThreshold', group: SOC, label: '话题切换阈值', help: '越高越容易切分；默认 0.35。', control: { type: 'number', min: 0.05, max: 0.95, step: 0.05 } },
        { key: 'worlds.humanlike.social.topic.tangentMinMessages', group: SOC, label: '岔题升格条数', help: '岔题聊到这么多条就升为主线。', control: { type: 'number', min: 1, max: 50, unit: '条' } },
        { key: 'worlds.humanlike.social.profile.minMessages', group: SOC, label: '画像最少消息', help: '少于这个数只留统计，不出摘要。', control: { type: 'number', min: 1, max: 100 } },
        { key: 'worlds.humanlike.social.profile.decayDays', group: SOC, label: '画像衰减天数', help: '长期不活跃的人按此半衰期降置信度。', control: { type: 'number', min: 7, max: 3650, unit: '天' } },
        { key: 'worlds.humanlike.social.profile.maxPeople', group: SOC, label: '最多画像人数', help: '超出按最近活跃度淘汰。', control: { type: 'number', min: 10, max: 2000, unit: '人' } },
      ],
    },
    {
      id: 'assets',
      title: '语言资产',
      emoji: '💬',
      description: '词典与表情包的容量和隐私。',
      items: [
        { key: 'worlds.humanlike.social.lexicon.maxEntries', group: SOC, label: '词典条目上限', help: '超出淘汰最久未出现、最低置信的条目。', control: { type: 'number', min: 50, max: 5000 } },
        { key: 'worlds.humanlike.social.lexicon.maxTermsPerScope', group: SOC, label: '每范围词条上限', help: '防止 n-gram 统计把 JSON 撑大。', control: { type: 'number', min: 50, max: 5000 } },
        { key: 'worlds.humanlike.social.sticker.enabled', group: SOC, label: '记表情包使用', help: '只记哈希、句柄、标签与场景。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.social.sticker.storeThumbnails', group: SOC, label: '保存缩略图', help: '默认关闭；开启会复制图片到数据目录。', control: { type: 'boolean' }, risk: 'medium' },
        { key: 'worlds.humanlike.social.sticker.maxAssets', group: SOC, label: '表情包库上限', help: '超出按最近使用淘汰。', control: { type: 'number', min: 20, max: 2000 } },
      ],
    },
    {
      id: 'prompt',
      title: '注入与隐私',
      emoji: '🛡️',
      description: '进多少字、在哪些场合、留多久。',
      items: [
        { key: 'worlds.humanlike.social.prompt.budgetChars', group: SOC, label: '社交段预算', help: '硬上限，超出按顺序截断。', control: { type: 'number', min: 80, max: 2000, unit: '字' } },
        { key: 'worlds.humanlike.social.prompt.scenes', group: SOC, label: '注入场合', help: '竖线分隔，默认 default|group。', control: { type: 'string', placeholder: 'default|group' } },
        { key: 'worlds.humanlike.social.privacy.optOutPeople', group: SOC, label: '不分析的人/群', help: '竖线分隔的账号或群号。', control: { type: 'string', placeholder: '12345|67890' } },
        { key: 'worlds.humanlike.social.privacy.retentionDays', group: SOC, label: '保留天数', help: '超期画像与词条在下次整理时删除。', control: { type: 'number', min: 7, max: 3650, unit: '天' }, restart: true },
      ],
    },
  ],
}
