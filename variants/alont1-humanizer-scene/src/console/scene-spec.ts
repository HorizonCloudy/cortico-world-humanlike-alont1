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

const HUM = 'world:humanlike.humanizer'
const ROOT = 'world:humanlike'

export const SCENE_SPEC: SceneSpec = {
  branch: 'humanizer',
  title: '人味校准 · 情景设置',
  intro: '按「启用 / 学习 / 提示」三组调。改动先存草稿，确认后才写入真实配置（写前备份旧值）。',
  cards: [
    {
      id: 'start',
      title: '先跑起来',
      emoji: '🚀',
      description: '打开模块；关闭时面板只读，已有档案仍可查看。',
      items: [
        { key: 'worlds.humanlike.modules.humanizer', group: ROOT, label: '启用按模型优化人味', help: '总开关。', control: { type: 'boolean' } },
      ],
    },
    {
      id: 'learn',
      title: '怎么学',
      emoji: '🧠',
      description: '根据该模型真实输出的指纹更新档案。',
      items: [
        { key: 'worlds.humanlike.humanizer.autoTune', group: HUM, label: '自动更新模型档案', help: '默认开启；每轮只更新 15%，避免一句话就改口。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.humanizer.minTurns', group: HUM, label: '多少轮后才给提示', help: '样本太少时宁可不写。', control: { type: 'number', min: 1, max: 50, unit: '轮' } },
      ],
    },
    {
      id: 'hint',
      title: '怎么提示',
      emoji: '💬',
      description: '只写最关键的几条正向改法。',
      items: [
        { key: 'worlds.humanlike.humanizer.maxTells', group: HUM, label: '最多列几条', help: '越少越聚焦。', control: { type: 'number', min: 1, max: 6, unit: '条' } },
        { key: 'worlds.humanlike.humanizer.promptBudgetChars', group: HUM, label: '提示字符预算', help: '超出直接截断。', control: { type: 'number', min: 40, max: 600, unit: '字' } },
        { key: 'worlds.humanlike.humanizer.scenes', group: HUM, label: '注入场合', help: '竖线分隔；工作语境不注入。', control: { type: 'string', placeholder: 'default|group' } },
      ],
    },
  ],
}
