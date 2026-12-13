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

const FEEL = 'world:humanlike.feeling'
const ROOT = 'world:humanlike'

export const SCENE_SPEC: SceneSpec = {
  branch: 'emotion',
  title: '内在情绪 · 情景设置',
  intro: '按情绪状态、恢复、归因与关系分账来调，而不是逐条翻 30 多个键。改动先存草稿，确认后才写入真实配置（写前备份旧值）。',
  cards: [
    {
      id: 'base',
      title: '状态底盘',
      emoji: '🌊',
      description: '情绪多快起来、多快退、多明显才让她自己知道。',
      items: [
        { key: 'worlds.humanlike.modules.feeling', group: ROOT, label: '启用内在情绪', help: '总开关；关闭时面板只读。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.halfLifeScale', group: FEEL, label: '情绪淡得快还是慢', help: '1=正常；2=全部慢一倍；0.5=快一倍。', control: { type: 'number', min: 0.1, max: 5, step: 0.1 } },
        { key: 'worlds.humanlike.feeling.promptFloor', group: FEEL, label: '多明显才让她知道', help: '越大越省字、越少干扰。', control: { type: 'number', min: 0, max: 0.5, step: 0.01 } },
        { key: 'worlds.humanlike.feeling.inertiaMix', group: FEEL, label: '一次拨动的力度', help: '实际走目标差的几成；1=直接到位。', control: { type: 'number', min: 0.2, max: 1, step: 0.05 } },
        { key: 'worlds.humanlike.feeling.causeHoldMinutes', group: FEEL, label: '有原因的情绪保持', help: '大动作后多久不衰减；0=关。', control: { type: 'number', min: 0, max: 720, unit: '分钟' } },
        { key: 'worlds.humanlike.feeling.labelHoldMinutes', group: FEEL, label: '心情词最少保持', help: '防止一两轮内来回抖。', control: { type: 'number', min: 0, max: 240, unit: '分钟' } },
      ],
    },
    {
      id: 'recover',
      title: '难受与恢复',
      emoji: '🫧',
      description: '反刍、心情好时加速消散，以及提醒频率。',
      items: [
        { key: 'worlds.humanlike.feeling.ruminationOn', group: FEEL, label: '难受的事会不会一直拖着', help: '挂着没散时衰减慢几倍。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.ruminationAfterHours', group: FEEL, label: '挂了多久才算还在想', help: '默认 3 小时。', control: { type: 'number', min: 1, max: 24, unit: '小时' } },
        { key: 'worlds.humanlike.feeling.ruminationSlowdown', group: FEEL, label: '拖慢几倍', help: '最多只管 24 小时。', control: { type: 'number', min: 1, max: 12, step: 0.5, unit: '倍' } },
        { key: 'worlds.humanlike.feeling.cheerOn', group: FEEL, label: '开心时难受散得快', help: '不是抵消，是散得快。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.cheerAt', group: FEEL, label: '开心到什么程度才算', help: '喜悦+信任高出平常多少开始加速。', control: { type: 'number', min: 0.05, max: 1, step: 0.05 } },
        { key: 'worlds.humanlike.feeling.cheerFastest', group: FEEL, label: '最快能快多少', help: '0.5=快一倍；1=不加速。', control: { type: 'number', min: 0.2, max: 1, step: 0.05 } },
        { key: 'worlds.humanlike.feeling.nudgeAfterHours', group: FEEL, label: '账本空多久提醒', help: '0=不提醒。', control: { type: 'number', min: 0, max: 48, unit: '小时' } },
        { key: 'worlds.humanlike.feeling.nudgeMaxPerDay', group: FEEL, label: '一天最多提醒', help: '与 mind/life 共用每日额度。', control: { type: 'number', min: 0, max: 48, unit: '次' } },
      ],
    },
    {
      id: 'appraise',
      title: '归因与调节',
      emoji: '🧭',
      description: '这条分支新增：先评价、再选择怎么调节。',
      items: [
        { key: 'worlds.humanlike.feeling.appraisalOn', group: FEEL, label: '给消息做情绪归因', help: '五项评价检查 → 情绪标签与建议轴幅度。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.appraisalSensitivity', group: FEEL, label: '归因敏感度', help: '越大同样的消息拨得越明显。', control: { type: 'number', min: 0.3, max: 2, step: 0.1 } },
        { key: 'worlds.humanlike.feeling.autoAppraise', group: FEEL, label: '强情绪时自动拨轴', help: '默认关；开启也限流 2 分钟一次。', control: { type: 'boolean' }, risk: 'high' },
        { key: 'worlds.humanlike.feeling.regulationOn', group: FEEL, label: '按情境选择调节方式', help: '换个角度/先压一下/先缓一缓/自然表达。', control: { type: 'boolean' } },
      ],
    },
    {
      id: 'people',
      title: '按人分账与记忆',
      emoji: '👤',
      description: '与 affinity 的交情分完全分开。',
      items: [
        { key: 'worlds.humanlike.feeling.personAffectOn', group: FEEL, label: '按人分账相处感受', help: '每人一份会衰减的暖度/信任/烦躁/放松。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.affectHalfLifeDays', group: FEEL, label: '按人感受半衰期', help: '默认 3 天。', control: { type: 'number', min: 0.5, max: 30, step: 0.5, unit: '天' }, restart: true },
        { key: 'worlds.humanlike.feeling.memoryCouplingOn', group: FEEL, label: '心情一致时想起旧事', help: '最多两行进前缀。', control: { type: 'boolean' } },
      ],
    },
    {
      id: 'prompt',
      title: '提示词与联动',
      emoji: '🔗',
      description: '与 pulse / affinity / life / 精力 / 节律的软联动，以及笔记保留。',
      items: [
        { key: 'worlds.humanlike.feeling.promptMode', group: FEEL, label: '心情提示词怎么排', help: 'axes=只让内在情绪说心情；coexist=三段并存。', control: { type: 'select', options: [['axes', 'axes（推荐）'], ['coexist', 'coexist']] } },
        { key: 'worlds.humanlike.feeling.bridgePulse', group: FEEL, label: '同步给心境余韵', help: '写 pulse 单槽心情。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.affinityBridge', group: FEEL, label: '交情波动拨情绪', help: '只拨轴，不替你写原因。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.lifeBridge', group: FEEL, label: '语气词喂给作息语气', help: '关掉只走 pulse 老路。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.energyBridge', group: FEEL, label: '情绪影响精力条', help: '最多 -12 / +8 点。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.affinityBias', group: FEEL, label: '情绪放大交情加减分', help: '默认关：情绪不该改关系分数。', control: { type: 'boolean' }, risk: 'high' },
        { key: 'worlds.humanlike.feeling.personEmotionBridge', group: FEEL, label: '别人的情绪余波也拨她', help: '最亲近的人权重更高。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.rhythmBridge', group: FEEL, label: '低落时少主动打扰', help: '最多砍到 35%。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.feeling.keepNotes', group: FEEL, label: '留几条原因', help: '0=完全不存原因。', control: { type: 'number', min: 0, max: 50, unit: '条' } },
        { key: 'worlds.humanlike.feeling.noteDays', group: FEEL, label: '原因留几天', help: '超期自动删除。', control: { type: 'number', min: 1, max: 60, unit: '天' } },
        { key: 'worlds.humanlike.feeling.keepGoodNotes', group: FEEL, label: '开心的原因留几条', help: '不按天数清。', control: { type: 'number', min: 0, max: 500, unit: '条' } },
      ],
    },
  ],
}
