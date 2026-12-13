/** Browser-safe source of truth. Selected scenes never overwrite the custom switches. */
export const MODULE_NAMES = [
  'affinity',
  'learn',
  'life',
  'clock',
  'together',
  'mind',
  'real',
  'pulse',
  'voice',
  'feeling',
] as const
export type HumanlikeModuleName = (typeof MODULE_NAMES)[number]
export type HumanlikeModulesConfig = Record<HumanlikeModuleName, boolean>
export const SCENES = ['light_chat', 'roleplay', 'daily', 'autonomous', 'custom'] as const
export const LEGACY = ['companion', 'group', 'strong_model'] as const
export const PRESETS = [...SCENES, ...LEGACY] as const
export type HumanlikePreset = (typeof PRESETS)[number]
export const PRESET_TITLE: Record<HumanlikePreset, string> = {
  light_chat: '轻量闲聊',
  roleplay: '角色扮演',
  daily: '日常陪伴',
  autonomous: '自主生活',
  custom: '自定义',
  companion: '私聊陪伴 · 旧版',
  group: '群聊 · 旧版',
  strong_model: '强模型 · 旧版',
}
export const isPreset = (s: unknown): s is HumanlikePreset =>
  typeof s === 'string' && (PRESETS as readonly string[]).includes(s)
export function isWorkRequest(text: string): boolean {
  return /(?:PR\s*#?\d+|typecheck|npm\s+run|单元测试|CI\b|堆栈|diff|commit)/i.test(text)
    || (text.length >= 10 && /(?:源码|报错|issue|重构|架构)/i.test(text))
}
export const minimal = (p?: string) => p === 'light_chat' || p === 'roleplay'
export const quietScene = (p?: string) => minimal(p) || p === 'daily'
export const guided = (p?: string) => quietScene(p) || p === 'autonomous'
export const active = (ids: readonly HumanlikeModuleName[]): HumanlikeModulesConfig =>
  Object.fromEntries(MODULE_NAMES.map((id) => [id, ids.includes(id)])) as HumanlikeModulesConfig
const original = ['affinity', 'life', 'together', 'mind', 'pulse'] as const
const daily = ['affinity', 'life', 'together', 'pulse', 'feeling'] as const
const groups: Record<Exclude<HumanlikePreset, 'custom'>, readonly HumanlikeModuleName[]> = {
  light_chat: [],
  roleplay: ['voice', 'feeling'],
  daily,
  autonomous: [...daily, 'mind', 'clock'],
  companion: original,
  strong_model: original,
  group: ['affinity', 'learn', 'life', 'pulse'],
}
export const HUMANLIKE_MODULES_DEFAULTS = active(original)
export function selectedModules(
  preset: HumanlikePreset,
  custom: Partial<HumanlikeModulesConfig> = {},
): HumanlikeModulesConfig {
  if (isPreset(preset) && preset !== 'custom') return active(groups[preset])
  return active(
    MODULE_NAMES.filter((id) =>
      typeof custom[id] === 'boolean' ? custom[id] : HUMANLIKE_MODULES_DEFAULTS[id],
    ),
  )
}

/** Runtime restrictions apply to a private, merged copy. The saved choices are never mutated. */
export interface Preferences {
  reach: boolean
  nudge: boolean
  collect: boolean
  buffer: number
}
export function effects(preset: HumanlikePreset, raw: Preferences, mods: HumanlikeModulesConfig) {
  const wake: HumanlikeModuleName[] = []
  if (mods.mind) wake.push('mind')
  if (mods.life && raw.reach && !quietScene(preset)) wake.push('life')
  if (mods.feeling && raw.nudge && !quietScene(preset)) wake.push('feeling')
  return { wake, web: mods.learn, local: mods.real, collect: mods.voice && raw.collect && !guided(preset) }
}
export const MODULE_GUIDE: Record<HumanlikeModuleName, { label: string; purpose: string; stored: string }> = {
  affinity: {
    label: '关系与称呼',
    purpose: '记得跟谁熟、怎么称呼、哪些话题要绕开。',
    stored: '账号、群印象、关系和情绪备注',
  },
  together: {
    label: '共同经历',
    purpose: '记下共同经历和还没聊完的话题。',
    stored: '共同回忆、未完话题和日期',
  },
  voice: {
    label: '说话口风',
    purpose: '参考你挑过的说法。自动学话有单独开关。',
    stored: '口风样本和已收录的例句',
  },
  feeling: {
    label: '内在情绪',
    purpose: '让当下的情绪影响表达。闲置提醒可唤醒模型。',
    stored: '情绪变化、原因和联动记录',
  },
  pulse: {
    label: '精力与心境',
    purpose: '记得今天有多累、惦记什么，以及重要日子。',
    stored: '精力、心境、纸条和纪念日',
  },
  life: {
    label: '日常作息',
    purpose: '让聊天贴合她的一天。主动搭话另有开关。',
    stored: '作息、活动和搭话状态',
  },
  clock: {
    label: '时间感',
    purpose: '区分早晚和时段，有变化时随下一轮带上。',
    stored: '不单建档，时段事件由宿主保留',
  },
  mind: {
    label: '惦记的事',
    purpose: '到时间提醒她做想做的事，空闲时可发起新一轮。',
    stored: '待办、到期时间和提醒状态',
  },
  learn: {
    label: '联网学习',
    purpose: '查词工具会把查询词发到 B 站、贴吧和萌娘百科。',
    stored: '学习笔记与来源',
  },
  real: {
    label: '本机观察',
    purpose: '工具可查看本机进程和窗口。读取前缀会访问配置的控制台地址，地址可指向远端。',
    stored: '观察结果可进入宿主的工具记录',
  },
}
export interface Size {
  bytes: number
  approxTokens: number
}
export interface ToolSize extends Size {
  count: number
}
export type CostKey = HumanlikeModuleName | 'base'
export interface Cost {
  prefix: Size
  tools: ToolSize
}
export interface Footprint {
  preset: HumanlikePreset
  custom: HumanlikeModulesConfig
  prefs: Preferences
  live: HumanlikeModulesConfig
  total: Cost
  rows: Record<CostKey, Cost>
  builtin: boolean
}
