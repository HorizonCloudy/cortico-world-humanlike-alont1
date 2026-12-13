/** worlds.humanlike 配置。预设选模块，rpBoost 控制内置语感参考。 */
import type { ConfigGroup, ConfigProperty } from 'cortico/core/types.ts'
import { AFFINITY_CONFIG_GROUP, AFFINITY_DEFAULTS, type AffinityConfigSection } from './modules/affinity/config.ts'
import { LEARN_CONFIG_GROUP, LEARN_DEFAULTS, type LearnConfigSection } from './modules/learn/config.ts'
import { LIFE_CONFIG_GROUP, LIFE_DEFAULTS, type LifeConfigSection } from './modules/life/config.ts'
import { CLOCK_CONFIG_GROUP, CLOCK_DEFAULTS, type ClockConfigSection } from './modules/clock/config.ts'
import { TOGETHER_CONFIG_GROUP, TOGETHER_DEFAULTS, type TogetherConfigSection } from './modules/together/config.ts'
import { MIND_CONFIG_GROUP, MIND_DEFAULTS, type MindConfigSection } from './modules/mind/config.ts'
import { REAL_CONFIG_GROUP, REAL_DEFAULTS, type RealConfigSection } from './modules/real/config.ts'
import { FEELING_MODULE_CONFIG_GROUP, FEELING_MODULE_DEFAULTS, type FeelingModuleConfig } from './modules/feeling/config.ts'
import { VOICE_CONFIG_GROUP, VOICE_DEFAULTS, type VoiceConfigSection } from './modules/voice/config.ts'

import { PRESETS, MODULE_NAMES, HUMANLIKE_MODULES_DEFAULTS, selectedModules, guided, type HumanlikePreset, type HumanlikeModulesConfig } from './scenes.ts'
export { MODULE_NAMES, HUMANLIKE_MODULES_DEFAULTS, type HumanlikeModuleName, type HumanlikeModulesConfig, type HumanlikePreset } from './scenes.ts'

export interface HumanlikeConfigSection {
  enabled: boolean
  /** 开箱场景预设；选 custom 时完全按下方独立开关生效。 */
  preset?: HumanlikePreset
  /** 仅从旧版人味升级时，由操作者显式选择复制根目录旧文件。 */
  migrateLegacyData: boolean
  /** 内置语感参考。 */
  rpBoost: boolean
  /** 精简工具模式：把同类脉冲工具合并为 action 家族工具，减少工具表体积。 */
  compactTools: boolean
  /** 老用户可选补充提示词（也可以在「人味养成台」WebUI 里可视化编辑并切换追加/替代模式）。 */
  customPrompt?: string
  /** 各子模块的独立开关；关闭的模块不启定时器、不暴露工具、不占前缀。 */
  modules: HumanlikeModulesConfig

  /** 情绪与交情（好感账、情绪块）。 */
  affinity: AffinityConfigSection
  /** 学过的东西（知识条目 + 上网查的源）。 */
  learn: LearnConfigSection
  /** 作息与存在节律。 */
  life: LifeConfigSection
  /** 时间感。 */
  clock: ClockConfigSection
  /** 一起过的时间（共同经历、悬着的话头）。 */
  together: TogetherConfigSection
  /** 它自己惦记的事（排期、自己的时间、每日回顾）。 */
  mind: MindConfigSection
  /** 看得见的事（桌面、花销、前缀来路、配置；全部只读）。 */
  real: RealConfigSection
  /** 她自己的八轴情绪（复用 cortico-world-feeling 的引擎）。 */
  feeling: FeelingModuleConfig
  /** 口风参照与自动学话（与 modules.voice 开关是两层：这个开关只决定 voice 子模块是否加载）。 */
  voice: VoiceConfigSection
}

export const HUMANLIKE_DEFAULTS: HumanlikeConfigSection = {
  enabled: false,
  preset: 'custom',
  migrateLegacyData: false,
  rpBoost: true,
  compactTools: true,
  customPrompt: '',
  modules: { ...HUMANLIKE_MODULES_DEFAULTS },
  affinity: { ...AFFINITY_DEFAULTS },
  learn: { ...LEARN_DEFAULTS },
  life: { ...LIFE_DEFAULTS },
  clock: { ...CLOCK_DEFAULTS },
  together: { ...TOGETHER_DEFAULTS },
  mind: { ...MIND_DEFAULTS },
  real: { ...REAL_DEFAULTS },
  feeling: { ...FEELING_MODULE_DEFAULTS },
  voice: { ...VOICE_DEFAULTS, learn: { ...VOICE_DEFAULTS.learn } },
}

/** 规范化子模块开关：优先套用非 custom 的场景预设，否则按 modules.* 或默认值。 */
export function resolveEnabledModules(cfg: Partial<HumanlikeConfigSection> | undefined): HumanlikeModulesConfig {
  return selectedModules(cfg?.preset ?? 'custom', cfg?.modules)
}

/** 根据 preset 解析是否启用 rpBoost（strong_model 预设默认关闭，避免与强模型详细人设重复）。 */
export function resolveRpBoost(cfg: Partial<HumanlikeConfigSection> | undefined): boolean {
  if (cfg?.preset === 'strong_model') return false
  if (guided(cfg?.preset) || cfg?.preset === 'companion' || cfg?.preset === 'group') return true
  return cfg?.rpBoost !== false
}

/**
 * 仅供显式迁移旧配置使用；运行中的 World 不调用它，不改写宿主持有的配置。
 * 已有总开关时以总开关为准，不能用遗留子开关覆盖操作者明确保存的 false。
 * @deprecated 新配置请使用 worlds.humanlike.enabled 与 worlds.humanlike.modules.*。
 */
export function hoistEnabled(section: Record<string, unknown>): void {
  const hasRoot = typeof section.enabled === 'boolean'
  let on = hasRoot ? section.enabled : false
  for (const name of MODULE_NAMES) {
    const sub = section[name]
    if (!sub || typeof sub !== 'object') continue
    const cfg = sub as Record<string, unknown>
    if (!hasRoot && cfg.enabled === true) on = true
    delete cfg.enabled
  }
  section.enabled = on
}

/** 总开关由宿主扩展卡片管理；这里声明人味总控与子模块按需开关。 */
const HUMANLIKE_ROOT_GROUP: ConfigGroup = {
  id: 'world:humanlike',
  owner: 'world:humanlike',
  schema: {
    type: 'object',
    title: '人味',
    description: '模块化陪伴与生活感扩展：按需开启子模块，未启用的模块不占系统前缀、不注册工具、不跑后台定时。',
    properties: {
      'worlds.humanlike.preset': {
        type: 'string',
        enum: [...PRESETS],
        title: '开箱场景预设',
        'x-hot': false,
        description: 'light_chat 轻量闲聊，roleplay 角色扮演，daily 日常陪伴，autonomous 自主生活（可能主动唤醒）。custom 使用自己的模块开关。原有 companion、group、strong_model 保留。养成台可预览开销，保存后重新挂载并重载前缀。',
      },
      'worlds.humanlike.rpBoost': {
        type: 'boolean',
        title: '聊天语感参考',
        'x-hot': false,
        description: '在 custom 预设中可开启。用几句话区分闲聊接梗、陪伴和认真提问，具体口吻交给角色。更改后请重启人味 World。',
      },
      'worlds.humanlike.compactTools': {
        type: 'boolean',
        title: '精简工具模式',
        'x-hot': false,
        description: '默认把同类工具合并到一个入口，用 action 选择操作。关闭后使用独立工具名。更改后请重启人味 World。',
      },
      'worlds.humanlike.customPrompt': {
        type: 'string',
        title: '自定义补充提示词',
        'x-hot': false,
        description: '养成台中保存的提示词优先，留空时使用这里的文字。更改此配置后请重启人味 World。',
      },
      'worlds.humanlike.modules.affinity': {
        type: 'boolean',
        title: '启用：情绪与交情（affinity）',
        'x-hot': false,
        description: '按账号记录交情分数与档位。默认开启；修改后需重启人味 World 并重载前缀。',
      },
      'worlds.humanlike.modules.life': {
        type: 'boolean',
        title: '启用：作息与生活状态（life）',
        'x-hot': false,
        description: '角色自己的状态线与小事记录。默认开启；修改后需重启人味 World 并重载前缀。',
      },
      'worlds.humanlike.modules.together': {
        type: 'boolean',
        title: '启用：一起过的时间（together）',
        'x-hot': false,
        description: '共同经历与悬着的话头。默认开启；修改后需重启人味 World 并重载前缀。',
      },
      'worlds.humanlike.modules.mind': {
        type: 'boolean',
        title: '启用：自己惦记的事（mind）',
        'x-hot': false,
        description: '角色自己记下的定时惦记与回顾。默认开启；修改后需重启人味 World 并重载前缀。',
      },
      'worlds.humanlike.modules.pulse': {
        type: 'boolean',
        title: '启用：心境余韵与内心碎碎念（pulse）',
        'x-hot': false,
        description: '心情随时间回落。短期碎碎念会进入模型上下文，24 小时后淡忘。默认开启。',
      },
      'worlds.humanlike.modules.learn': {
        type: 'boolean',
        title: '启用：联网学梗（learn）',
        'x-hot': false,
        description: '查词时将查询词发往 B 站、贴吧和萌娘百科。自定义默认关闭，旧版群聊预设会启用。',
      },
      'worlds.humanlike.modules.clock': {
        type: 'boolean',
        title: '启用：时间感（clock）',
        'x-hot': false,
        description: '报时与时段提醒。默认关闭（Cortico 0.2.x 事件帧与渠道已自带精确时间），需要时开启。',
      },
      'worlds.humanlike.modules.real': {
        type: 'boolean',
        title: '启用：看得见的事（real）',
        'x-hot': false,
        description: '只读桌面窗口、费用、前缀与配置观察。默认关闭（避免与 selfkit/WebUI 重叠），需要时开启。',
      },
      'worlds.humanlike.modules.voice': {
        type: 'boolean',
        title: '启用：口风参照（voice）',
        'x-hot': false,
        description: '口风卡与自动学话默认关闭。开启自动学话后，默认会在本地保存待审原话。将 voice.learn.bufferCap 设为 0 可只统计。',
      },
      'worlds.humanlike.modules.feeling': {
        type: 'boolean',
        title: '启用：内在情绪（feeling）',
        'x-hot': false,
        description: '她自己的八轴情绪，按半衰期自己涨落，带反刍与心情好加速；只影响说话调子，不给任何人打分。默认关闭；开启后与 pulse、affinity 的提示词按「心情提示词怎么排」自动仲裁。',
      },
      'worlds.humanlike.migrateLegacyData': {
        type: 'boolean',
        title: '迁移旧版人味数据',
        'x-hot': false,
        description: '默认关闭。仅在确认根目录文件属于旧版人味并已备份时开启；重启后只复制 humanlike/ 内缺少的文件，不覆盖现有状态。迁移完成后关闭，避免以后误读独立扩展数据。',
      },
    },
  },
}

/** 把模块自己的键（`worlds.<模块>.x`）挪到 `worlds.humanlike.<模块>.x`；已经是新路径的原样留下。 */
function rebasedProperties(group: ConfigGroup, module: string): Record<string, ConfigProperty> {
  const from = `worlds.${module}.`
  const to = `worlds.humanlike.${module}.`
  const out: Record<string, ConfigProperty> = {}
  for (const [path, prop] of Object.entries(group.schema.properties)) {
    if (path.startsWith(to)) out[path] = prop
    else if (path.startsWith(from)) out[to + path.slice(from.length)] = prop
    else throw new Error(`配置组 world:${module} 的「${path}」既不在 ${from} 段也不在 ${to} 段里`)
  }
  return out
}

/** 模块自己的配置组：id、owner 与每条路径改到本 World 上，标题和内容原样。 */
function rebaseGroup(group: ConfigGroup, module: string): ConfigGroup {
  return {
    id: `world:humanlike.${module}`,
    owner: 'world:humanlike',
    schema: {
      type: 'object',
      title: group.schema.title,
      description: group.schema.description,
      properties: rebasedProperties(group, module),
    },
  }
}

/** 控制台按声明顺序渲染：总闸与子模块开关在前，随后是各模块细项。 */
export const HUMANLIKE_CONFIG_GROUPS: readonly ConfigGroup[] = [
  HUMANLIKE_ROOT_GROUP,
  rebaseGroup(AFFINITY_CONFIG_GROUP, 'affinity'),
  rebaseGroup(LIFE_CONFIG_GROUP, 'life'),
  rebaseGroup(TOGETHER_CONFIG_GROUP, 'together'),
  rebaseGroup(MIND_CONFIG_GROUP, 'mind'),
  rebaseGroup(FEELING_MODULE_CONFIG_GROUP, 'feeling'),
  rebaseGroup(LEARN_CONFIG_GROUP, 'learn'),
  rebaseGroup(CLOCK_CONFIG_GROUP, 'clock'),
  rebaseGroup(REAL_CONFIG_GROUP, 'real'),
  rebaseGroup(VOICE_CONFIG_GROUP, 'voice'),
]
