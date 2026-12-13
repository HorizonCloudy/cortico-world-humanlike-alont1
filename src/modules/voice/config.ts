/**
 * 「口风参照 · 自动学话」配置段：worlds.humanlike.voice.*
 *
 * 本包 cfg 是 spread 快照，热改到不了运行中的 VoiceWorld，
 * 所以这组旋钮一律标 x-hot:false，描述明确写「重启 World 生效」。
 */
import type { ConfigGroup } from 'cortico/core/types.ts'

export interface VoiceLearnConfigSection {
  /** 学话总开关；默认关。 */
  enabled: boolean
  /** 来源白名单，竖线分隔；留空=不限来源。 */
  sources: string
  /** 半衰期（天）。 */
  halfLifeDays: number
  /** 日桶保留天数。 */
  keepDays: number
  /** 加权条数门槛。 */
  minMessages: number
  /** 同步节流（秒）。 */
  syncGapSec: number
  /** 单次最多追的游标条数。 */
  maxCatchUp: number
  /** 每人每日封顶（只作用多人场合）。 */
  speakerCap: number
  /** 每个场合的候选原话上限，0 表示只统计。 */
  bufferCap: number
  /** 例句硬门屏蔽词，竖线分隔；force 可豁免。 */
  blockWords: string
}

export interface VoiceConfigSection {
  /** 进前缀的场合，竖线分隔。 */
  promptScenes: string
  learn: VoiceLearnConfigSection
}

export const VOICE_DEFAULTS: VoiceConfigSection = {
  promptScenes: 'default',
  learn: {
    enabled: false,
    sources: '',
    halfLifeDays: 14,
    keepDays: 60,
    minMessages: 30,
    syncGapSec: 60,
    maxCatchUp: 300,
    speakerCap: 50,
    bufferCap: 100,
    blockWords: '',
  },
}

const REBOOT = '重启 World 生效。'

export const VOICE_CONFIG_GROUP: ConfigGroup = {
  id: 'world:voice',
  owner: 'world:voice',
  schema: {
    type: 'object',
    title: '口风参照 · 自动学话',
    description: '自动学话默认关闭。开启后统计节奏与词频，候选原话是否保留由缓冲上限决定。统计过程不调用模型。',
    properties: {
      'worlds.voice.promptScenes': {
        type: 'string',
        title: '进前缀的场合（竖线分隔）',
        'x-hot': false,
        description: `例如 default|group；只渲染这里列出的场合。重启 World 生效。`,
      },
      'worlds.voice.learn.enabled': {
        type: 'boolean',
        title: '启用自动学话',
        'x-hot': false,
        description: `默认关闭。开启后从新增入站消息学习口风，默认会保存待审候选原话。仅需统计时请将候选上限设为 0。${REBOOT}`,
      },
      'worlds.voice.learn.sources': {
        type: 'string',
        title: '采集来源（留空不限，竖线分隔白名单）',
        'x-hot': false,
        description: `留空=不限来源，收所有真人入站聊天消息；填入则用竖线分隔的白名单收窄来源。${REBOOT}`,
      },
      'worlds.voice.learn.halfLifeDays': {
        type: 'integer',
        minimum: 1,
        maximum: 365,
        title: '学话半衰期（天）',
        'x-hot': false,
        description: `默认 14 天；越近的消息权重越高。${REBOOT}`,
      },
      'worlds.voice.learn.keepDays': {
        type: 'integer',
        minimum: 7,
        maximum: 365,
        title: '日桶保留天数',
        'x-hot': false,
        description: `默认 60 天，仅控制按日汇总的统计。候选原话、人工样本及已收录例句另行保存。${REBOOT}`,
      },
      'worlds.voice.learn.minMessages': {
        type: 'integer',
        minimum: 5,
        maximum: 5000,
        title: '学话卡起步门槛（加权条数）',
        'x-hot': false,
        description: `默认 30 条；不够就继续用旧版口风卡。${REBOOT}`,
      },
      'worlds.voice.learn.syncGapSec': {
        type: 'integer',
        minimum: 5,
        maximum: 3600,
        title: '采集节流（秒）',
        'x-hot': false,
        description: `默认 60 秒；同步推迟到回合钩子返回后。${REBOOT}`,
      },
      'worlds.voice.learn.maxCatchUp': {
        type: 'integer',
        minimum: 100,
        maximum: 5000,
        title: '单次最多追条数',
        'x-hot': false,
        description: `默认 300 条；余下留给下次，水位只推进到已处理处。${REBOOT}`,
      },
      'worlds.voice.learn.speakerCap': {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        title: '每人每日封顶（仅群聊）',
        'x-hot': false,
        description: `默认 50 条；防止一个话痨定义群口风，私聊不封顶。${REBOOT}`,
      },
      'worlds.voice.learn.bufferCap': {
        type: 'integer',
        minimum: 0,
        maximum: 500,
        title: '每个场合的候选原话上限（0 仅统计）',
        'x-hot': false,
        description: `默认 100 条。非零时，候选原话写入 voice.json 和备份，工具和面板可查看。设为 0 后启动时清空待审候选，保留统计、去重哈希、人工样本和已收录例句。不修改历史备份或宿主事件库。${REBOOT}`,
      },
      'worlds.voice.learn.blockWords': {
        type: 'string',
        title: '例句屏蔽词（竖线分隔）',
        'x-hot': false,
        description: `默认空；命中则不收录进例句卡，带 force 可豁免软门。${REBOOT}`,
      },
    },
  },
}
