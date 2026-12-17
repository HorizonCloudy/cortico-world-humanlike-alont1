import { withWorldPanel } from './panel-runtime.ts'
import { PANEL_GUIDE } from './panel-guide.ts'
/** 人味 World 的定义：七个模块的默认值、启用前检查与构造。 */
import { describeTools, type WorldDefinition } from 'cortico/world.ts'
import { affinityToolDecls } from './modules/affinity/world.ts'
import { AFFINITY_DEFAULTS } from './modules/affinity/config.ts'
import { CLOCK_TOOL_DECLS } from './modules/clock/world.ts'
import { LEARN_TOOL_DECLS } from './modules/learn/world.ts'
import { LIFE_TOOL_DECLS } from './modules/life/world.ts'
import { MIND_TOOL_DECLS } from './modules/mind/world.ts'
import { REAL_TOOL_DECLS } from './modules/real/world.ts'
import { PULSE_COMPACT_TOOL_DECL, PULSE_TOOL_DECLS } from './modules/pulse/world.ts'
import { togetherToolDecls } from './modules/together/world.ts'
import { VOICE_FREQUENCY_TOOL_DECL, VOICE_TOOL_DECL } from './modules/voice/world.ts'
import { MEMORY_TOOL_DECL } from './modules/memory/world.ts'
import { SOCIAL_TOOL_DECL } from './modules/social/world.ts'
import { TOGETHER_DEFAULTS } from './modules/together/config.ts'
import { HUMANLIKE_DEFAULTS, HUMANLIKE_MODULES_DEFAULTS, resolveEnabledModules, type HumanlikeConfigSection } from './config.ts'
import { HumanlikeWorld, HUMANLIKE_AGENCY_TOOL_DECL, HUMANLIKE_DOCTOR_TOOL_DECL, HUMANLIKE_FEEDBACK_TOOL_DECL, buildCompactModuleToolDecls } from './world.ts'
import { feelingToolDecls } from './modules/feeling/world.ts'
import { assertFeelingConfig } from './modules/feeling/config.ts'

export interface HumanlikeDeps {
  dataDir: string
  timezone: string
  botDir?: string
  consolePort?: number
}

export function createHumanlikeWorld(cfg: HumanlikeConfigSection, deps: HumanlikeDeps): HumanlikeWorld {
  return new HumanlikeWorld({ cfg, ...deps })
}

export const HUMANLIKE: WorldDefinition<HumanlikeConfigSection> = withWorldPanel({
  id: 'humanlike',
  label: '人味',
  defaults: () => ({
    enabled: false,
    preset: 'custom',
    migrateLegacyData: false,
    rpBoost: true,
    compactTools: true,
    customPrompt: '',
    modules: { ...HUMANLIKE_MODULES_DEFAULTS },
    affinity: { ...HUMANLIKE_DEFAULTS.affinity },
    learn: { ...HUMANLIKE_DEFAULTS.learn },
    life: { ...HUMANLIKE_DEFAULTS.life },
    clock: { ...HUMANLIKE_DEFAULTS.clock },
    together: { ...HUMANLIKE_DEFAULTS.together },
    mind: { ...HUMANLIKE_DEFAULTS.mind },
    real: { ...HUMANLIKE_DEFAULTS.real },
    feeling: { ...HUMANLIKE_DEFAULTS.feeling },
    voice: { ...HUMANLIKE_DEFAULTS.voice, learn: { ...HUMANLIKE_DEFAULTS.voice.learn } },
    memory: {
      ...HUMANLIKE_DEFAULTS.memory,
      embedding: { ...HUMANLIKE_DEFAULTS.memory.embedding },
      image: { ...HUMANLIKE_DEFAULTS.memory.image },
      retrieval: { ...HUMANLIKE_DEFAULTS.memory.retrieval },
      prompt: { ...HUMANLIKE_DEFAULTS.memory.prompt },
      privacy: { ...HUMANLIKE_DEFAULTS.memory.privacy },
    },
    social: {
      ...HUMANLIKE_DEFAULTS.social,
      analysis: { ...HUMANLIKE_DEFAULTS.social.analysis },
      profile: { ...HUMANLIKE_DEFAULTS.social.profile },
      lexicon: { ...HUMANLIKE_DEFAULTS.social.lexicon },
      sticker: { ...HUMANLIKE_DEFAULTS.social.sticker },
      topic: { ...HUMANLIKE_DEFAULTS.social.topic },
      prompt: { ...HUMANLIKE_DEFAULTS.social.prompt },
      privacy: { ...HUMANLIKE_DEFAULTS.social.privacy },
    },
  }),
  /**
   * 仅检查已启用模块的配置；未启用的模块不阻塞启动。
   */
  preflight: (ctx) => {
    const cfg = ctx.cfg
    const enabled = resolveEnabledModules(cfg)

    // together
    if (enabled.together) {
      if (!Number.isFinite(cfg.together.keepDays) || cfg.together.keepDays < 1) {
        throw new Error('worlds.humanlike.together.keepDays 要是 ≥1 的天数')
      }
      if (!Number.isFinite(cfg.together.maxMomentsPerDay) || cfg.together.maxMomentsPerDay < 1) {
        throw new Error('worlds.humanlike.together.maxMomentsPerDay 要是 ≥1 的整数')
      }
      if (!Number.isFinite(cfg.together.threadExpireDays) || cfg.together.threadExpireDays < 1) {
        throw new Error('worlds.humanlike.together.threadExpireDays 要是 ≥1 的天数')
      }
    }

    // mind
    if (enabled.mind) {
      if (!Number.isFinite(cfg.mind.tickSec) || cfg.mind.tickSec < 10) {
        throw new Error('worlds.humanlike.mind.tickSec 要是 ≥10 的秒数')
      }
      if (!Number.isFinite(cfg.mind.maxPending) || cfg.mind.maxPending < 1) {
        throw new Error('worlds.humanlike.mind.maxPending 要是 ≥1 的整数')
      }
      if (!Number.isFinite(cfg.mind.expireAfterH) || cfg.mind.expireAfterH < 1) {
        throw new Error('worlds.humanlike.mind.expireAfterH 要是 ≥1 的小时数')
      }
    }

    // real
    if (enabled.real) {
      try {
        JSON.parse(cfg.real.pricingJson)
      } catch {
        throw new Error('worlds.humanlike.real.pricingJson 不是合法 JSON')
      }
      if (!Number.isFinite(cfg.real.deskGapSec) || cfg.real.deskGapSec < 0) {
        throw new Error('worlds.humanlike.real.deskGapSec 要是 ≥0 的秒数')
      }
    }

    // feeling
    if (enabled.feeling) assertFeelingConfig(cfg.feeling)

    // memory
    if (enabled.memory) {
      if (!Number.isFinite(cfg.memory.maxRecords) || cfg.memory.maxRecords < 500) {
        throw new Error('worlds.humanlike.memory.maxRecords 要是 ≥500 的整数')
      }
      if (!Number.isFinite(cfg.memory.embedding.dim) || cfg.memory.embedding.dim < 64) {
        throw new Error('worlds.humanlike.memory.embedding.dim 要是 ≥64 的维度')
      }
      if (cfg.memory.embedding.backend === 'api' && (!cfg.memory.embedding.apiBaseUrl || !cfg.memory.embedding.apiModel)) {
        throw new Error('memory 选 api 后端时必须填 apiBaseUrl 与 apiModel')
      }
      if (cfg.memory.embedding.backend === 'onnx' && !cfg.memory.embedding.onnxModelPath) {
        throw new Error('memory 选 onnx 后端时必须填 onnxModelPath')
      }
      if (!Number.isFinite(cfg.memory.retrieval.topK) || cfg.memory.retrieval.topK < 1) {
        throw new Error('worlds.humanlike.memory.retrieval.topK 要是 ≥1 的整数')
      }
      if (!Number.isFinite(cfg.memory.prompt.budgetChars) || cfg.memory.prompt.budgetChars < 80) {
        throw new Error('worlds.humanlike.memory.prompt.budgetChars 要是 ≥80 的字符数')
      }
    }

    // social
    if (enabled.social) {
      if (!Number.isFinite(cfg.social.analysis.minTermCount) || cfg.social.analysis.minTermCount < 2) {
        throw new Error('worlds.humanlike.social.analysis.minTermCount 要是 ≥2 的整数')
      }
      if (!Number.isFinite(cfg.social.topic.shiftThreshold) || cfg.social.topic.shiftThreshold <= 0 || cfg.social.topic.shiftThreshold >= 1) {
        throw new Error('worlds.humanlike.social.topic.shiftThreshold 要在 0~1 之间')
      }
      if (!Number.isFinite(cfg.social.prompt.budgetChars) || cfg.social.prompt.budgetChars < 80) {
        throw new Error('worlds.humanlike.social.prompt.budgetChars 要是 ≥80 的字符数')
      }
    }
  },
  create: (ctx) => createHumanlikeWorld(ctx.cfg, {
    dataDir: ctx.dataDir,
    timezone: ctx.timezone,
    botDir: ctx.botDir,
    consolePort: (ctx as unknown as { consolePort?: number }).consolePort,
  }),
  describe: {
    tools: (() => {
      const baseTools = [
        ...affinityToolDecls(AFFINITY_DEFAULTS, AFFINITY_DEFAULTS.favoredId),
        ...CLOCK_TOOL_DECLS,
        ...LEARN_TOOL_DECLS,
        ...LIFE_TOOL_DECLS,
        ...MIND_TOOL_DECLS,
        PULSE_COMPACT_TOOL_DECL,
        ...PULSE_TOOL_DECLS,
        ...REAL_TOOL_DECLS,
        ...togetherToolDecls(TOGETHER_DEFAULTS.favoredName, TOGETHER_DEFAULTS.favoredKey),
        ...feelingToolDecls(),
        MEMORY_TOOL_DECL,
        SOCIAL_TOOL_DECL,
      ]
      return describeTools([
        ...baseTools,
        ...buildCompactModuleToolDecls(baseTools),
        HUMANLIKE_DOCTOR_TOOL_DECL,
        HUMANLIKE_AGENCY_TOOL_DECL,
        HUMANLIKE_FEEDBACK_TOOL_DECL,
        VOICE_TOOL_DECL,
        VOICE_FREQUENCY_TOOL_DECL,
      ], {})
    })(),
    events: [
      {
        type: 'clock.period',
        description: { zh: '报出当前时段。', en: 'Announces the current time period.' },
        trigger: 'piggyback',
      },
      {
        type: 'life.reach',
        description: { zh: '她想找某个人说话了。', en: 'It wants to reach out to someone.' },
        trigger: 'flush',
      },
      {
        type: 'together.thread',
        description: { zh: '已登记的未结话头原文，按 external 外部资料投递；是否接话由 Persona 判断。', en: 'Recorded open-thread text delivered as external source material; the Persona decides whether to continue it.' },
        trigger: 'piggyback',
      },
      { type: 'mind.due', description: '自订事项到点的内部调度通知', trigger: 'flush' },
      { type: 'mind.digest', description: '每日回顾的内部调度通知', trigger: 'flush' },
      { type: 'mind.freetime', description: '连续空闲后的内部时间通知', trigger: 'flush' },
      { type: 'mind.material', description: '事项及回顾原始材料，保留来源的外部事件', trigger: 'piggyback' },
      {
        type: 'feeling.nudge',
        description: {
          zh: '情绪账本空了几小时后的内部轻提醒；正文自带「插件自动生成」标注，不能当成用户关心她的证据。',
          en: 'An internal nudge after the feeling ledger has been idle for hours; the text marks itself as extension-generated and must not be read as the user caring about her.',
        },
        trigger: 'flush',
      },
    ],
  },
}, PANEL_GUIDE)
