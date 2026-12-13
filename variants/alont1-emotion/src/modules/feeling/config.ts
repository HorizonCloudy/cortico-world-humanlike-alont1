/**
 * 「内在情绪」模块配置：worlds.humanlike.feeling。
 *
 * 上游 cortico-world-feeling 的 13 个键原样保留；本包另加提示词仲裁与桥接开关。
 * 默认值只改两处提醒参数，理由是与 mind/life 共用 RhythmScheduler 的每日额度。
 */
import type { ConfigGroup, ConfigProperty } from 'cortico/core/types.ts'
import { FEELING_CONFIG_GROUP, FEELING_DEFAULTS, type FeelingConfigSection } from './inner/config.ts'

export type FeelingPromptMode = 'axes' | 'coexist'

export interface FeelingModuleConfig extends Omit<FeelingConfigSection, 'enabled'> {
  /** axes：隐藏 pulse 心情行与 affinity 余波块；coexist：保留 0.5.0 的三段并存。 */
  promptMode: FeelingPromptMode
  /** 把当前语气写进 pulse 单槽，供精力、life 语气与 rhythm 复用。 */
  bridgePulse: boolean
  /** affinity 的明显加减分映射到 joy/trust 或 anger/sadness。 */
  affinityBridge: boolean
  /** 把语气词直接喂给 life 的语气行（不再绕 pulse 单槽）。 */
  lifeBridge: boolean
  /** 按唤醒度与效价修正 pulse 的精力条读数。 */
  energyBridge: boolean
  /** 她此刻的情绪放大或收敛 affinity 的加减分（0.8~1.25 倍）。 */
  affinityBias: boolean
  /** 某人的情绪余波（开心/不快）按强度拨动她的轴，主人权重更高。 */
  personEmotionBridge: boolean
  /** 难过/反刍时让节律闸门少推一点，别在她不想说话时硬戳。 */
  rhythmBridge: boolean
  /** 开启 appraisal：把消息估成五项评价检查并记进情绪记忆。 */
  appraisalOn: boolean
  /** appraisal 的幅度倍率（0.3~2），越大拨得越明显。 */
  appraisalSensitivity: number
  /** 强情绪时自动拨轴；默认关，只更新按人分账。 */
  autoAppraise: boolean
  /** 按 Gross 模型选一个极简调节策略，并写进提示词。 */
  regulationOn: boolean
  /** 按人分账：每人一份「和她相处时的感受」。 */
  personAffectOn: boolean
  /** 心情一致性回忆：把此刻情绪接近的旧记忆带回一行。 */
  memoryCouplingOn: boolean
  /** 按人分账的衰减半衰期（天）。 */
  affectHalfLifeDays: number
}

const { enabled: _upstreamEnabled, ...UPSTREAM_DEFAULTS } = FEELING_DEFAULTS

export const FEELING_MODULE_DEFAULTS: FeelingModuleConfig = {
  ...UPSTREAM_DEFAULTS,
  // 与 mind/life 共用每日推送额度，默认比上游保守。
  nudgeAfterHours: 4,
  nudgeMaxPerDay: 3,
  promptMode: 'axes',
  bridgePulse: true,
  affinityBridge: true,
  lifeBridge: true,
  energyBridge: true,
  affinityBias: false,
  personEmotionBridge: true,
  rhythmBridge: true,
  appraisalOn: true,
  appraisalSensitivity: 1,
  autoAppraise: false,
  regulationOn: true,
  personAffectOn: true,
  memoryCouplingOn: true,
  affectHalfLifeDays: 3,
}

function upstreamProp(key: string): ConfigProperty {
  const prop = FEELING_CONFIG_GROUP.schema.properties[key]
  if (!prop) throw new Error(`上游情绪配置缺少 ${key}`)
  return prop
}

const NUDGE_HOURS: ConfigProperty = {
  ...upstreamProp('worlds.feeling.nudgeAfterHours'),
  description: (upstreamProp('worlds.feeling.nudgeAfterHours').description ?? '')
    + ' 本包默认 4 小时：提醒与 mind/life 共用节律闸门，夜里不会推。填 0 关闭。',
}

const NUDGE_MAX: ConfigProperty = {
  ...upstreamProp('worlds.feeling.nudgeMaxPerDay'),
  description: (upstreamProp('worlds.feeling.nudgeMaxPerDay').description ?? '')
    + ' 本包默认 3 次：mind.dailyPushes 默认 8，是三个模块共享的总额度。',
}

const EXTRA_PROPS: Record<string, ConfigProperty> = {
  'worlds.feeling.promptMode': {
    type: 'string',
    enum: ['axes', 'coexist'],
    title: '心情提示词怎么排',
    'x-hot': true,
    description: 'axes（默认）：只让「内在情绪」这一段说心情，隐藏 pulse 的心情行和 affinity 的情绪余波块；'
      + 'coexist：保留旧版三段并存。数据不会因为隐藏而丢失，affinity_get 仍能查到余波原因。',
  },
  'worlds.feeling.bridgePulse': {
    type: 'boolean',
    title: '把当前情绪同步给心境余韵',
    'x-hot': true,
    description: '开着：情绪变化时写一条到 pulse 的单槽心境，精力条、作息语气和主动搭话的由头会跟着变。'
      + '关掉：两套各写各的，适合只想看八轴、不想影响其他模块的人。',
  },
  'worlds.feeling.affinityBridge': {
    type: 'boolean',
    title: '交情波动时拨一下情绪',
    'x-hot': true,
    description: '开着：affinity 出现明显加减分（|delta| ≥ 1.2）时，按正负拨动喜悦/信任或愤怒/难过。'
      + '只拨轴，不替她写原因，避免系统生成的话混进她的情绪账本。',
  },
  'worlds.feeling.lifeBridge': {
    type: 'boolean',
    title: '语气词直接喂给作息语气',
    'x-hot': true,
    description: '开着：life 的语气行优先用「内在情绪」的此刻语气，映射不到时再退回 pulse 心境。'
      + '关掉：只走 pulse 单槽那条老路。',
  },
  'worlds.feeling.energyBridge': {
    type: 'boolean',
    title: '情绪影响精力条',
    'x-hot': true,
    description: '开着：唤醒度高又偏负面（心慌、生气）时精力掉得更快，最多 -12 个点；'
      + '松快踏实时回一点，最多 +8 个点。只改读数，不改作息数据。',
  },
  'worlds.feeling.affinityBias': {
    type: 'boolean',
    title: '情绪放大/收敛交情加减分',
    'x-hot': true,
    description: '默认关：情绪只该改语气、话量和主动度，不该改关系分数。'
      + '开着：她高兴时别人的好话更入心（最多 ×1.25），她低落时别人的刺更扎（同样放大），平时接近 ×1。关掉：交情分数只按 affinity 自己的规则算。',
  },
  'worlds.feeling.personEmotionBridge': {
    type: 'boolean',
    title: '别人的情绪余波也拨她',
    'x-hot': true,
    description: '开着：affinity 给某人记下「开心/不快」余波时，按强度拨她的喜悦/信任或难过/愤怒；'
      + '对最亲近的人权重更高。关掉：只有交情加减分会拨她。',
  },
  'worlds.feeling.rhythmBridge': {
    type: 'boolean',
    title: '情绪低落时少主动打扰',
    'x-hot': true,
    description: '开着：难过/厌恶明显偏高或正在反刍时，节律闸门把主动推送压低（最多砍到 35%），'
      + '免得她不想说话时还被硬戳。关掉：推送只按精力与作息判断。',
  },
  'worlds.feeling.appraisalOn': {
    type: 'boolean',
    title: '给一句话做情绪归因',
    'x-hot': false,
    description: '开着：新消息会被估成「意外程度 / 愉悦 / 目标意义 / 应对潜力 / 是否越界」，'
      + '记进情绪记忆，并用于按人分账。只是启发式估计，不调模型。',
  },
  'worlds.feeling.appraisalSensitivity': {
    type: 'number',
    minimum: 0.3,
    maximum: 2,
    title: '归因的敏感度',
    'x-hot': true,
    description: '默认 1。调大＝同样的消息拨得更明显；调小＝更含蓄。只影响建议的轴幅度，不影响关系分数。',
  },
  'worlds.feeling.autoAppraise': {
    type: 'boolean',
    title: '强情绪时自动拨轴',
    'x-hot': true,
    description: '默认关：只更新按人分账和情绪记忆。开着：愉悦/不悦超过 ±0.5 且距上次至少 2 分钟时，'
      + '自动走一次她自己的 feel 管线并写下归因原因。',
  },
  'worlds.feeling.regulationOn': {
    type: 'boolean',
    title: '按情境选择调节方式',
    'x-hot': true,
    description: '开着：按此刻状态在「换个角度 / 先压一下 / 先缓一缓 / 自然表达」里选一个，只写进她的暗线，'
      + '不假装调节一定成功。关掉：不显示调节状态。',
  },
  'worlds.feeling.personAffectOn': {
    type: 'boolean',
    title: '按人分账「相处时的感受」',
    'x-hot': false,
    description: '开着：每人对她有一套会自己衰减的暖度/信任/烦躁/放松，跟 affinity 的关系分两码事。'
      + '关掉：只保留全局八轴。',
  },
  'worlds.feeling.memoryCouplingOn': {
    type: 'boolean',
    title: '心情一致时想起旧事',
    'x-hot': true,
    description: '开着：回捞与此刻情绪接近、且和当前对象相关的旧记忆，最多两行。关掉：不回忆。',
  },
  'worlds.feeling.affectHalfLifeDays': {
    type: 'number',
    minimum: 0.5,
    maximum: 30,
    title: '按人感受的半衰期（天）',
    'x-hot': false,
    description: `多久忘掉一半。默认 3 天：一时的不快不会挂一周，真正的暖意也不会两小时就没。重启 World 生效。`,
  },
}

const props: Record<string, ConfigProperty> = {
  ...FEELING_CONFIG_GROUP.schema.properties,
  'worlds.feeling.nudgeAfterHours': NUDGE_HOURS,
  'worlds.feeling.nudgeMaxPerDay': NUDGE_MAX,
  ...EXTRA_PROPS,
}
delete props['worlds.feeling.enabled']

export const FEELING_MODULE_CONFIG_GROUP: ConfigGroup = {
  id: 'world:feeling',
  owner: 'world:feeling',
  schema: {
    type: 'object',
    title: '内在情绪',
    description: '八条会自己淡下去的情绪，分心境与情绪两层。只影响说话调子，不给任何人打分，也不改记忆。'
      + '本包另加三项：提示词仲裁、同步给 pulse 的单槽心境、交情波动时拨情绪。',
    properties: props,
  },
}

/** 转成上游构造器要的配置：去掉本包扩展键，并补回上游类型里的 enabled。 */
export function innerConfigOf(cfg: FeelingModuleConfig): FeelingConfigSection {
  const {
    promptMode: _promptMode,
    bridgePulse: _bridgePulse,
    affinityBridge: _affinityBridge,
    lifeBridge: _lifeBridge,
    energyBridge: _energyBridge,
    affinityBias: _affinityBias,
    personEmotionBridge: _personEmotionBridge,
    rhythmBridge: _rhythmBridge,
    appraisalOn: _appraisalOn,
    appraisalSensitivity: _appraisalSensitivity,
    autoAppraise: _autoAppraise,
    regulationOn: _regulationOn,
    personAffectOn: _personAffectOn,
    memoryCouplingOn: _memoryCouplingOn,
    affectHalfLifeDays: _affectHalfLifeDays,
    ...rest
  } = cfg
  return { ...rest, enabled: false }
}

/** preflight 用：只在模块启用时校验，错误信息带完整配置路径。 */
export function assertFeelingConfig(cfg: FeelingModuleConfig): void {
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  const check = (ok: boolean, key: string, expect: string): void => {
    if (!ok) throw new Error(`worlds.humanlike.feeling.${key} ${expect}`)
  }
  check(num(cfg.halfLifeScale) && cfg.halfLifeScale >= 0.1 && cfg.halfLifeScale <= 5, 'halfLifeScale', '要是 0.1~5 的数字')
  check(num(cfg.promptFloor) && cfg.promptFloor >= 0 && cfg.promptFloor <= 0.5, 'promptFloor', '要是 0~0.5 的数字')
  check(num(cfg.keepNotes) && cfg.keepNotes >= 0, 'keepNotes', '要是 ≥0 的数字')
  check(num(cfg.noteDays) && cfg.noteDays >= 1, 'noteDays', '要是 ≥1 的数字')
  check(num(cfg.keepGoodNotes) && cfg.keepGoodNotes >= 0, 'keepGoodNotes', '要是 ≥0 的数字')
  check(num(cfg.ruminationAfterHours) && cfg.ruminationAfterHours >= 1 && cfg.ruminationAfterHours <= 24, 'ruminationAfterHours', '要是 1~24 的数字')
  check(num(cfg.ruminationSlowdown) && cfg.ruminationSlowdown >= 1 && cfg.ruminationSlowdown <= 12, 'ruminationSlowdown', '要是 1~12 的数字')
  check(num(cfg.cheerAt) && cfg.cheerAt >= 0.05 && cfg.cheerAt <= 1, 'cheerAt', '要是 0.05~1 的数字')
  check(num(cfg.cheerFastest) && cfg.cheerFastest >= 0.2 && cfg.cheerFastest <= 1, 'cheerFastest', '要是 0.2~1 的数字')
  check(num(cfg.nudgeAfterHours) && cfg.nudgeAfterHours >= 0 && cfg.nudgeAfterHours <= 48, 'nudgeAfterHours', '要是 0~48 的数字')
  check(num(cfg.nudgeMaxPerDay) && cfg.nudgeMaxPerDay >= 0 && cfg.nudgeMaxPerDay <= 48, 'nudgeMaxPerDay', '要是 0~48 的数字')
  check(cfg.promptMode === 'axes' || cfg.promptMode === 'coexist', 'promptMode', "只能是 'axes' 或 'coexist'")
  check(num(cfg.appraisalSensitivity) && cfg.appraisalSensitivity >= 0.3 && cfg.appraisalSensitivity <= 2, 'appraisalSensitivity', '要是 0.3~2 的数字')
  check(num(cfg.affectHalfLifeDays) && cfg.affectHalfLifeDays >= 0.5 && cfg.affectHalfLifeDays <= 30, 'affectHalfLifeDays', '要是 0.5~30 的数字')
  for (const key of [
    'bridgePulse', 'affinityBridge', 'lifeBridge', 'energyBridge', 'affinityBias', 'personEmotionBridge', 'rhythmBridge',
    'appraisalOn', 'autoAppraise', 'regulationOn', 'personAffectOn', 'memoryCouplingOn',
  ] as const) {
    check(typeof cfg[key] === 'boolean', key, '只能是 true 或 false')
  }
}
