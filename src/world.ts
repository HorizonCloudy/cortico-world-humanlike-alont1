/**
 * 人味 World（v0.3.0）：按子模块开关动态挂载，未启用的模块不启定时器、不注册工具、不占前缀。
 * 持久状态收在 `<dataDir>/humanlike/` 下，避免与独立安装的同名 World 冲突。
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonSafe, sanitizeIntent, writeJsonAtomic } from './store-util.ts'
import type { Language } from 'cortico/core/language.ts'
import type {
  EventEnvelope,
  OutputTap,
  PromptVarDecl,
  ShutdownExternalCheck,
  ToolDef,
  World,
  WorldWebUiDecl,
  WorldHost,
  WorldLamp,
  WorldPanelDecl,
  WorldStreamSocket,
} from 'cortico/core/types.ts'

/** 控制台一个 World 最多画几盏灯；与框架里的上限一致。 */
const LAMP_MAX = 7
/** 前缀字节数换 token 的粗略系数；doctor 统计与预览 breakdown 共用同一口径。 */
const APPROX_BYTES_PER_TOKEN = 2.2
import {
  HUMANLIKE_CONFIG_GROUPS,
  HUMANLIKE_DEFAULTS,
  resolveEnabledModules,
  resolveRpBoost,
  type HumanlikeConfigSection,
  type HumanlikeModuleName,
} from './config.ts'
import { migrateLegacyData, type MigrationResult } from './migrate.ts'
import { CustomStore, type CustomModuleScope, type RpBoostMode } from './custom-store.ts'
import { AffinityWorld, isInboundChatMessage } from './modules/affinity/world.ts'
import { LearnWorld } from './modules/learn/world.ts'
import { LifeWorld } from './modules/life/world.ts'
import { computeUtility } from './modules/life/utility.ts'
import { ClockWorld } from './modules/clock/world.ts'
import { TogetherWorld } from './modules/together/world.ts'
import { MindWorld } from './modules/mind/world.ts'
import { RealWorld } from './modules/real/world.ts'
import { PulseWorld } from './modules/pulse/world.ts'
import { VoiceWorld } from './modules/voice/world.ts'
import { FeelingModule, rewriteFeelingNudge } from './modules/feeling/world.ts'
import { DECLINE_MULTIPLIER_CAP, RhythmScheduler } from './rhythm.ts'
import { CrossWorldAggregator } from './cross-world.ts'
import { AgencyEngine } from './agency.ts'
import { HumanlikeBus } from './bus.ts'

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url))

export const HUMANLIKE_DOCTOR_TEXT = '读取人味子模块启用状态、数据文件健康度、统一节律闸门、跨 World 事件流状态及当前前缀字节/token 统计；不修改数据。'
export const HUMANLIKE_DOCTOR_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_doctor',
  description: HUMANLIKE_DOCTOR_TEXT,
  tags: ['read'],
  parameters: { type: 'object', additionalProperties: false, properties: {} },
}

export const HUMANLIKE_AGENCY_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_agency',
  description:
    '管理自己的念头孵化器与待分享口袋（防 6 小时同话题复读）。'
    + 'action="status" 查看；'
    + 'action="idea" 攒一个平时好奇、留到空闲时自己去查的念头；'
    + 'action="resolve_idea" 标为已探索；'
    + 'action="pocket" 把查到的好玩内容或想找时机说的话放进口袋（不打扰时先攒着，等合适时机再聊）；'
    + 'action="shared" 标为已聊完（自动记入 6 小时防复读）；'
    + 'action="drop" 删掉某条；'
    + 'action="tidy" 整理过期/重复念头并汇总近期热聊话题与记忆堆积情况。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['status', 'idea', 'resolve_idea', 'pocket', 'shared', 'drop', 'tidy'], description: '操作类型。' },
      id: { type: 'string', description: '条目 id（resolve_idea / shared / drop 可选或必填）。' },
      topic: { type: 'string', description: '[idea/pocket] 简短主题（如「新番」「显卡降价」）。' },
      why: { type: 'string', description: '[idea] 为什么好奇。' },
      content: { type: 'string', description: '[pocket] 想分享的一句话或发现。' },
      target: { type: 'string', description: '[pocket] 想分享给谁（可选）。' },
      ttlHours: { type: 'integer', minimum: 1, maximum: 720, description: '有效小时数（idea 默认 168，pocket 默认 24）。' },
    },
    required: ['action'],
  },
}

export const HUMANLIKE_FEEDBACK_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_feedback',
  description:
    '当你对她的主动提醒（搭话、到点提醒、情绪提醒）收到本人当场回应时调用：接受或顺着聊 accepted=true；被婉拒（如"先别吵""等会儿"）accepted=false。用户没有回应这条提醒就不要调用。婉拒会让下次主动提醒的间隔自动拉长，接受即恢复。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      accepted: { type: 'boolean', description: '用户是否接受/顺着聊了这次主动提醒。' },
    },
    required: ['accepted'],
  },
}

/** 面向弱 RP / 轻快模型（如 ds4.1flash）的人设中立聊天语感；吸收 Humanizer 正向化元规则，贴近真实朋友日常打字。 */
const RP_BOOST_TEXT = [
  '## 聊天语感参考（专为轻快模型去 AI 味；具体人设、称呼和记忆完全听 CONSTITUTION 的）',
  '',
  '- **像真人发微信/QQ 一样放松自然**：只发一条单行口语（不敲回车分段，句尾不用书面「。」，不用「；」和「——」，不加括号动作）；自然带着「就、很、了、还、其实」等口语虚词；水群 8~24 字轻快接完，**私聊对亲近的人长短随心情，想多黏两句就放开说，绝不刻意装冷或硬截短**。',
  '- **先给第一反应，再顺嘴说理由**：跳过复述铺垫和客服垫话，直接接当下真实反应或半句吐槽；想列举时最多说两项就停，话落到具体下一句即可，不做大道理升华或总结。',
  '  - ✅ `这也太倒霉了，没淋着吧` / `行，包在我身上` / `先这样啦`',
  '- **直说，不用平衡套路和判词腔**：把「不是 A 而是 B」「不仅…更…」「一方面…另一方面」直接拆成大白话；认同或约定就直接说口语（`行，听你的`、`好嘞记着了`），不写账本也不下判词。',
  '- **私聊情绪陪伴与亲密互动**：对方累、丧或生病时温柔站在他这边陪着，不审讯查岗也不当班主任说教；**对最亲近的人可以放心撒娇、想念、讨夸和黏糊，不用害羞收着**，对方开心或求夸时痛快一起高兴。',
  '- **真实、会接梗、状态只当暗线**：没发生过的事直说不知道或反问，不编细节；遇到明显玩笑/反串顺着接幽默就行；作息困意、心情和印象只在刚好聊到时带一句，更不念任何内部数值。',
].join('\n')

const ENV_PROMPT_VARS: readonly PromptVarDecl[] = [
  { name: 'humanlike.rpBoost', description: '弱 RP 模型人味强化段（开启 rpBoost 时注入；人设中立，去客服腔与日志体）。', multiline: true },
  { name: 'humanlike.sections', description: '当前已启用子模块的状态摘要与工具边界（未启用的模块自动省略）。', multiline: true },
  ...promptVarsOf(AffinityWorld),
  ...promptVarsOf(LearnWorld),
  ...promptVarsOf(LifeWorld),
  ...promptVarsOf(ClockWorld),
  ...promptVarsOf(TogetherWorld),
  ...promptVarsOf(MindWorld),
  ...promptVarsOf(RealWorld),
  ...promptVarsOf(VoiceWorld),
  { name: 'feeling.tone', description: '此刻语气词与一句行为提示；没有明显情绪时为空。' },
  { name: 'feeling.bars', description: '此刻偏离平常的情绪，心境优先，最多再补一条刚起的。', multiline: true },
  { name: 'feeling.mix', description: '相邻两条叠出来的复合感觉；不明显时为空。', multiline: true },
]

interface Module {
  id: HumanlikeModuleName
  world: World
  label: string
}

interface CompactModuleSpec {
  name: string
  description: string
  actions: Record<string, { tool: string; preset?: Record<string, unknown> }>
}

const COMPACT_MODULE_SPECS: Partial<Record<HumanlikeModuleName, CompactModuleSpec>> = {
  affinity: {
    name: 'humanlike_affinity',
    description: '关系与群氛围管理工具（action=get/adjust/list/group_vibe_get/group_vibe_set/group_vibe_list）。',
    actions: {
      get: { tool: 'humanlike_affinity_get' },
      adjust: { tool: 'humanlike_affinity_adjust' },
      list: { tool: 'humanlike_affinity_list' },
      group_vibe_get: { tool: 'humanlike_group_vibe', preset: { action: 'get' } },
      group_vibe_set: { tool: 'humanlike_group_vibe', preset: { action: 'set' } },
      group_vibe_list: { tool: 'humanlike_group_vibe', preset: { action: 'list' } },
    },
  },
  life: {
    name: 'humanlike_life',
    description: '生活作息与状态管理工具（action=now/set/event/tick/reach）。',
    actions: {
      now: { tool: 'humanlike_life_now' },
      set: { tool: 'humanlike_life_set' },
      event: { tool: 'humanlike_life_event' },
      tick: { tool: 'humanlike_life_tick' },
      reach: { tool: 'humanlike_life_reach' },
    },
  },
  together: {
    name: 'humanlike_together',
    description: '共同经历与待续话题管理工具（action=recall/note/thread/resolve）。',
    actions: {
      recall: { tool: 'humanlike_together_recall' },
      note: { tool: 'humanlike_together_note' },
      thread: { tool: 'humanlike_together_thread' },
      resolve: { tool: 'humanlike_together_resolve' },
    },
  },
  mind: {
    name: 'humanlike_mind',
    description: '惦记事项与提醒管理工具（action=want/list/done/drop）。',
    actions: {
      want: { tool: 'humanlike_mind_want' },
      list: { tool: 'humanlike_mind_list' },
      done: { tool: 'humanlike_mind_done' },
      drop: { tool: 'humanlike_mind_drop' },
    },
  },
  learn: {
    name: 'humanlike_learn',
    description: '联网学梗与口语笔记管理工具（action=search/note/recall/forget）。',
    actions: {
      search: { tool: 'humanlike_learn_search' },
      note: { tool: 'humanlike_learn_note' },
      recall: { tool: 'humanlike_learn_recall' },
      forget: { tool: 'humanlike_learn_forget' },
    },
  },
  feeling: {
    name: 'humanlike_feeling',
    description: '她自己的情绪：action="now" 看此刻哪几条还没退，action="feel" 拨一下（changes 对象，可带 why）。',
    actions: {
      now: { tool: 'humanlike_feeling_now' },
      feel: { tool: 'humanlike_feeling_feel' },
    },
  },
}

/** 根据模块原始工具声明构造合并后的多合一工具声明（供运行时与 describe.json 共享）。 */
export function buildCompactModuleToolDecls(rawTools: Array<Omit<ToolDef, 'handler'>>): Array<Omit<ToolDef, 'handler'>> {
  const byName = new Map(rawTools.map((t) => [t.name, t]))
  const out: Array<Omit<ToolDef, 'handler'>> = []
  for (const spec of Object.values(COMPACT_MODULE_SPECS)) {
    if (!spec) continue
    const props: Record<string, unknown> = {
      action: { type: 'string', enum: Object.keys(spec.actions), description: '要执行的操作类型。' },
    }
    let hasWrite = false
    for (const entry of Object.values(spec.actions)) {
      const t = byName.get(entry.tool)
      if (!t) continue
      if (t.tags?.includes('write')) hasWrite = true
      const rawProps = (t.parameters as { properties?: Record<string, unknown> })?.properties ?? {}
      for (const [k, v] of Object.entries(rawProps)) {
        if (k !== 'action' && !(k in props)) props[k] = v
      }
    }
    out.push({
      name: spec.name,
      description: spec.description,
      tags: [hasWrite ? 'write' : 'read'],
      parameters: { type: 'object', additionalProperties: false, properties: props, required: ['action'] } as ToolDef['parameters'],
    })
  }
  return out
}

export interface HumanlikeWorldOptions {
  cfg: HumanlikeConfigSection
  dataDir: string
  timezone: string
  botDir?: string
  consolePort?: number
}

export class HumanlikeWorld implements World {
  readonly id = 'humanlike'
  private readonly cfg: HumanlikeConfigSection
  private readonly modules: Module[]
  private readonly custom: CustomStore
  private readonly moduleDataDir: string
  private readonly dataDir: string
  private readonly rhythm: RhythmScheduler
  private readonly crossWorld: CrossWorldAggregator
  private readonly agency: AgencyEngine
  private readonly bus = new HumanlikeBus()
  private readonly recentReplies: string[] = []
  private roundTextBuf = ''
  private plainTextStreak = 0
  private host: WorldHost | null = null
  private migration: MigrationResult | null = null

  constructor(options: HumanlikeWorldOptions) {
    const raw = options.cfg
    const mergedAffinity = { ...HUMANLIKE_DEFAULTS.affinity, ...raw?.affinity }
    const mergedLife = { ...HUMANLIKE_DEFAULTS.life, ...raw?.life }
    // 若仅在 affinity 配了 favoredId 而 life 未单独配置，自动继承，避免主动搭话漏掉主人
    if ((mergedLife.favoredId === 0 || mergedLife.favoredId === '') && mergedAffinity.favoredId && mergedAffinity.favoredId !== 0) {
      mergedLife.favoredId = mergedAffinity.favoredId
    }
    const cfg: HumanlikeConfigSection = {
      ...HUMANLIKE_DEFAULTS,
      ...raw,
      modules: { ...HUMANLIKE_DEFAULTS.modules, ...raw?.modules },
      affinity: mergedAffinity,
      learn: { ...HUMANLIKE_DEFAULTS.learn, ...raw?.learn },
      life: mergedLife,
      clock: { ...HUMANLIKE_DEFAULTS.clock, ...raw?.clock },
      together: { ...HUMANLIKE_DEFAULTS.together, ...raw?.together },
      mind: { ...HUMANLIKE_DEFAULTS.mind, ...raw?.mind },
      real: { ...HUMANLIKE_DEFAULTS.real, ...raw?.real },
      feeling: { ...HUMANLIKE_DEFAULTS.feeling, ...raw?.feeling },
      voice: {
        ...HUMANLIKE_DEFAULTS.voice,
        ...raw?.voice,
        learn: { ...HUMANLIKE_DEFAULTS.voice.learn, ...raw?.voice?.learn },
      },
    }
    this.cfg = cfg
    const { dataDir, timezone } = options
    this.dataDir = dataDir
    const moduleDataDir = join(dataDir, 'humanlike')
    this.moduleDataDir = moduleDataDir
    if (this.cfg.migrateLegacyData === true) this.migration = migrateLegacyData(dataDir)
    this.custom = new CustomStore(moduleDataDir)
    this.rhythm = new RhythmScheduler({
      dataDir: moduleDataDir,
      timezone,
      config: {
        quietFrom: cfg.mind.quietFrom,
        quietTo: cfg.mind.quietTo,
        dailyPushes: cfg.mind.dailyPushes,
        pushGapSec: cfg.mind.pushGapSec,
      },
    })
    this.crossWorld = new CrossWorldAggregator(timezone)
    this.agency = new AgencyEngine(moduleDataDir)
    const enabled = resolveEnabledModules(cfg)

    const pulseMod = enabled.pulse ? new PulseWorld({ dataDir: moduleDataDir, timezone, compact: cfg.compactTools !== false }) : undefined
    const feelingMod = enabled.feeling
      ? new FeelingModule({ cfg: cfg.feeling, dataDir: moduleDataDir, pulse: pulseMod })
      : undefined
    // 联动日志去重用：同一个读数只在变化时记一行，免得每轮都刷。
    let lastLifeTone: string | null = null
    let lastEnergyPoints = 0
    let lastRhythmFactor = 1
    let lastAffinityWeight = 1
    // 通过内部事件总线解耦跨模块软联动
    if (feelingMod) {
      this.bus.on('affinity:moodImpact', ({ delta, reason }) => {
        void feelingMod.feelFromAffinity(delta, reason).catch((error) => {
          this.host?.log.warn(`人味：交情波动拨情绪失败 ${String(error)}`)
        })
      })
      this.bus.on('affinity:emotionAdded', (input) => {
        void feelingMod.feelFromPersonEmotion(input).catch((error) => {
          this.host?.log.warn(`人味：情绪余波拨轴失败 ${String(error)}`)
        })
      })
      this.bus.on('rhythm:feedback', ({ accepted }) => {
        void feelingMod.feel(
          {
            changes: accepted ? { joy: 0.08 } : { sadness: 0.12 },
            why: accepted ? '主动找人被接住啦' : '刚才找人被嫌吵了，先收敛一点',
          },
          'rhythm→feeling',
        ).catch(() => undefined)
      })
    } else if (pulseMod) {
      this.bus.on('affinity:moodImpact', ({ delta, reason }) => {
        const mood = delta > 0 ? '开心' : (delta <= -2 ? '委屈' : '有点烦')
        pulseMod.shiftMood(mood, reason, Math.abs(delta) >= 2 ? 3 : 2, 60)
      })
      this.bus.on('rhythm:feedback', ({ accepted }) => {
        if (!accepted) pulseMod.shiftMood('有点小失落', '刚才找人被嫌吵了', 1, 30)
      })
    }

    const modules: Module[] = []
    if (enabled.affinity) {
      modules.push({
        id: 'affinity',
        label: '情绪与交情',
        world: new AffinityWorld({
          cfg: cfg.affinity,
          dataDir: moduleDataDir,
          timezone,
          onMoodImpact: (delta, reason, isFavored) => {
            this.bus.emit('affinity:moodImpact', { delta, reason, isFavored })
          },
          scoreWeight: feelingMod
            ? async (delta) => {
                const weight = await feelingMod.affinityWeight(delta)
                if (Math.abs(weight - lastAffinityWeight) >= 0.02) {
                  lastAffinityWeight = weight
                  feelingMod.logLink('feeling→affinity', `此刻情绪让这次${delta > 0 ? '加分' : '扣分'} ×${Math.round(weight * 100) / 100}`)
                }
                return weight
              }
            : undefined,
          onEmotionAdded: (input) => {
            this.bus.emit('affinity:emotionAdded', input)
          },
        }),
      })
    }
    if (enabled.life) {
      modules.push({
        id: 'life',
        label: '作息',
        world: new LifeWorld({
          cfg: cfg.life,
          dataDir: moduleDataDir,
          timezone,
          affinityCfg: cfg.affinity,
          rhythm: this.rhythm,
          crossWorld: this.crossWorld,
          moodOverride: () => {
            const tone = feelingMod?.lifeTone() ?? null
            if (feelingMod && tone !== lastLifeTone) {
              lastLifeTone = tone
              if (tone) feelingMod.logLink('feeling→life', `语气行改用「${tone}」`)
            }
            return tone ?? pulseMod?.currentMoodLabel() ?? null
          },
        }),
      })
    }
    if (enabled.together) modules.push({ id: 'together', label: '一起过的时间', world: new TogetherWorld({ cfg: cfg.together, dataDir: moduleDataDir, timezone }) })
    if (enabled.mind) modules.push({ id: 'mind', label: '它自己惦记的事', world: new MindWorld({ cfg: cfg.mind, dataDir: moduleDataDir, timezone, rhythm: this.rhythm, crossWorld: this.crossWorld }) })
    if (pulseMod) modules.push({ id: 'pulse', label: '心境与精力', world: pulseMod })
    if (feelingMod) modules.push({ id: 'feeling', label: '内在情绪', world: feelingMod })
    if (enabled.learn) modules.push({ id: 'learn', label: '学过的东西', world: new LearnWorld({ cfg: cfg.learn, dataDir: moduleDataDir, timezone }) })
    if (enabled.clock) modules.push({ id: 'clock', label: '时间感', world: new ClockWorld({ cfg: cfg.clock, timezone, rhythm: this.rhythm }) })
    if (enabled.real) modules.push({ id: 'real', label: '看得见的', world: new RealWorld({ cfg: cfg.real, dataDir, timezone, botDir: options.botDir, consolePort: options.consolePort }) })
    if (enabled.voice) modules.push({
      id: 'voice',
      label: '口风参照',
      world: new VoiceWorld({ dataDir: moduleDataDir, timezone, cfg: cfg.voice }),
    })
    this.modules = modules
    if (pulseMod) {
      pulseMod.setEnergyBiasProvider(feelingMod
        ? () => {
            const points = feelingMod.energyPointsCached()
            if (points !== lastEnergyPoints) {
              lastEnergyPoints = points
              if (points !== 0) feelingMod.logLink('feeling→energy', `精力条 ${points > 0 ? '+' : ''}${points} 点`)
            }
            return points
          }
        : null)
    }
    this.rhythm.setPulseStateProvider(pulseMod ? () => {
      const pulse = pulseMod.studioSnapshot()
      const rhythm = feelingMod?.rhythmCached()
      if (feelingMod && rhythm && rhythm.factor !== lastRhythmFactor) {
        lastRhythmFactor = rhythm.factor
        if (rhythm.factor < 1) feelingMod.logLink('feeling→rhythm', `主动推送间隔 ×${Math.round((1 / rhythm.factor) * 100) / 100}`)
      }
      return {
        energyPercent: pulse.energy.percent,
        positiveMood: /开心|兴奋|高兴|来劲|得意|轻松/.test(pulse.mood?.mood ?? ''),
        anniversaryToday: pulse.upcoming.some((item) => item.daysLeft === 0),
        pushFactor: rhythm?.factor ?? 1,
      }
    } : null)
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  tools(): ToolDef[] {
    const out: ToolDef[] = []
    const seen = new Map<string, string>()
    const compact = this.cfg.compactTools === true
    for (const { id, world, label } of this.modules) {
      const modTools = compact ? this.compactModuleTools(id, world.tools()) : world.tools()
      for (const tool of modTools) {
        const owner = seen.get(tool.name)
        if (owner) throw new Error(`工具名「${tool.name}」在「${owner}」和「${label}」里各有一个，合并后重名`)
        seen.set(tool.name, label)
        out.push(tool)
      }
    }
    const doctor = this.doctorTool()
    if (!seen.has(doctor.name)) out.push(doctor)
    const agency = this.agencyTool()
    if (!seen.has(agency.name)) out.push(agency)
    if (!seen.has(HUMANLIKE_FEEDBACK_TOOL_DECL.name)) out.push(this.feedbackTool())
    // 统一 wrap 每个 handler：只在「宿主已发起完整调用且 handler 失败」时落一条脱敏 intent 日志。
    // 本 wrap 位于 panel-runtime 计数器内层（其 wrapper 在 attachPanel 里再包一层），不重复计数。
    return out.map((tool) => {
      const run = tool.handler
      return {
        ...tool,
        handler: async (args, context) => {
          let failed = false
          let result: Awaited<ReturnType<typeof run>>
          try {
            result = await run(args, context)
            if (result && typeof result === 'object'
              && (('failed' in result && result.failed) || ('isError' in result && result.isError))) failed = true
          } catch (error) {
            this.appendIntentFailure(tool.name, args)
            throw error
          }
          if (failed) this.appendIntentFailure(tool.name, args)
          return result
        },
      }
    })
  }

  /** 追加一条脱敏 intent 失败日志；参数一律经 sanitizeIntent，明文密钥绝不落盘。仅供人工核对。 */
  private appendIntentFailure(toolName: string, args: Record<string, unknown>): void {
    try {
      mkdirSync(this.moduleDataDir, { recursive: true })
      const line = JSON.stringify({
        at: new Date().toISOString(),
        tool: toolName,
        args: sanitizeIntent(args),
      }) + '\n'
      appendFileSync(join(this.moduleDataDir, 'humanlike.intent-log.jsonl'), line, 'utf8')
    } catch {
      // 日志写入失败不能影响工具主流程
    }
  }

  /** 婉拒退避记账：只写本机 rhythm.json 的 declines，不外发；非法输入归入婉拒，不抛错。 */
  private feedbackTool(): ToolDef {
    return {
      ...HUMANLIKE_FEEDBACK_TOOL_DECL,
      handler: async (args) => {
        const accepted = args.accepted === true
        this.rhythm.registerFeedback(accepted)
        this.bus.emit('rhythm:feedback', { accepted })
        if (accepted) return '已记下：接受了这次提醒，主动间隔恢复正常。'
        const backoff = Math.round(this.rhythm.status().backoff * 100) / 100
        return `已记下：这次被婉拒，主动提醒间隔拉长到 ×${backoff}（自动封顶 ×${DECLINE_MULTIPLIER_CAP}）。`
      },
    }
  }

  /** compactTools=true 时把同一模块的多工具合并为一个多合一 action 工具，显著减少工具幻觉与 Schema 占用。 */
  private compactModuleTools(modId: HumanlikeModuleName, rawTools: ToolDef[]): ToolDef[] {
    const spec = COMPACT_MODULE_SPECS[modId]
    if (!spec) return rawTools
    const byName = new Map(rawTools.map((t) => [t.name, t]))
    const [decl] = buildCompactModuleToolDecls(rawTools).filter((d) => d.name === spec.name)
    if (!decl) return rawTools
    return [{
      ...decl,
      handler: async (args, context) => {
        const action = String(args.action ?? '')
        const entry = spec.actions[action]
        const target = entry ? byName.get(entry.tool) : undefined
        if (!target) return `不支持的操作 action="${action}"，可用：${Object.keys(spec.actions).join('/')}`
        const forwarded = entry?.preset ? { ...args, ...entry.preset } : args
        return target.handler(forwarded, context)
      },
    }]
  }

  private agencyTool(): ToolDef {
    return {
      ...HUMANLIKE_AGENCY_TOOL_DECL,
      handler: async (args) => {
        const action = String(args.action ?? 'status')
        if (action === 'status') return JSON.stringify(this.agency.snapshot(), null, 2)
        if (action === 'idea') {
          const item = this.agency.addIdea(String(args.topic ?? ''), typeof args.why === 'string' ? args.why : undefined, Number(args.ttlHours || 168))
          return `已放进念头本（id=${item.id}）：「${item.topic}」，空闲时可以自己去翻一翻。`
        }
        if (action === 'resolve_idea') {
          const removed = this.agency.resolveIdea(typeof args.id === 'string' ? args.id : undefined)
          return removed ? `已划掉念头「${removed.topic}」。` : '没找到对应的待探索念头。'
        }
        if (action === 'pocket') {
          const item = this.agency.addPocket(
            String(args.topic ?? ''),
            String(args.content ?? ''),
            typeof args.target === 'string' ? args.target : undefined,
            Number(args.ttlHours || 24),
          )
          return `已先放进待分享口袋（id=${item.id}）：「${item.topic}」，等合适时机再聊。`
        }
        if (action === 'shared') {
          const removed = this.agency.markPocketShared(typeof args.id === 'string' ? args.id : undefined)
          return removed ? `已划掉待分享「${removed.topic}」，6 小时内不会重复提起。` : '口袋里没有对应条目。'
        }
        if (action === 'drop') {
          const ok = this.agency.drop(String(args.id ?? ''))
          return ok ? '已丢掉对应条目。' : '没找到该条目。'
        }
        if (action === 'tidy') {
          return JSON.stringify(this.runWeeklyTidy(), null, 2)
        }
        return `未知 action: ${action}`
      },
    }
  }

  /** 执行每周记忆蒸馏与内务整理，返回摘要统计。 */
  private runWeeklyTidy() {
    const agencyTidy = this.agency.tidy()
    const togetherMod = this.modules.find((m) => m.id === 'together')?.world as TogetherWorld | undefined
    const mindMod = this.modules.find((m) => m.id === 'mind')?.world as MindWorld | undefined
    const togetherStats = togetherMod?.pruneStaleAndStats() ?? { openThreads: 0, staleOpenThreads: 0, archivedPruned: 0 }
    const mindStats = mindMod?.staleStats() ?? { pendingCount: 0, staleCount: 0 }
    return { agencyTidy, togetherStats, mindStats }
  }

  private doctorTool(): ToolDef {
    return {
      ...HUMANLIKE_DOCTOR_TOOL_DECL,
      handler: async () => JSON.stringify(await this.doctorSnapshot(), null, 2),
    }
  }

  private async doctorSnapshot(): Promise<Record<string, unknown>> {
    const moduleIds: HumanlikeModuleName[] = ['affinity', 'life', 'together', 'mind', 'pulse', 'learn', 'clock', 'real', 'voice', 'feeling']
    const enabled = Object.fromEntries(moduleIds.map((id) => [id, this.modules.some((mod) => mod.id === id)]))
    const fileSpecs: Array<{ owner: string; file: string }> = [
      { owner: 'affinity', file: join(this.moduleDataDir, 'affinity.json') },
      { owner: 'life', file: join(this.moduleDataDir, 'life.json') },
      { owner: 'together', file: join(this.moduleDataDir, 'together.json') },
      { owner: 'mind', file: join(this.moduleDataDir, 'mind.json') },
      { owner: 'pulse', file: join(this.moduleDataDir, 'pulse.json') },
      { owner: 'feeling', file: join(this.moduleDataDir, 'feeling.json') },
      { owner: 'learn', file: join(this.moduleDataDir, 'learn.json') },
      { owner: 'voice', file: join(this.moduleDataDir, 'voice.json') },
      { owner: 'custom', file: join(this.moduleDataDir, 'custom.json') },
      { owner: 'rhythm', file: join(this.moduleDataDir, 'rhythm.json') },
      { owner: 'agency', file: join(this.moduleDataDir, 'agency.json') },
      { owner: 'real', file: join(this.dataDir, 'usage.jsonl') },
    ]
    let entries: string[] = []
    try { entries = readdirSync(this.moduleDataDir) } catch { /* first run may not have created the directory */ }
    const corruptBackups = entries.filter((entry) => entry.includes('.corrupt-'))
    const fileHealth = fileSpecs.map(({ owner, file }) => {
      if (!existsSync(file)) return { owner, file: file.split(/[\\/]/).pop(), status: 'missing' }
      try {
        const raw = readFileSync(file, 'utf8')
        if (file.endsWith('.jsonl')) {
          for (const line of raw.split(/\r?\n/).filter(Boolean)) JSON.parse(line)
        } else JSON.parse(raw)
        return { owner, file: file.split(/[\\/]/).pop(), status: 'healthy' }
      } catch {
        return { owner, file: file.split(/[\\/]/).pop(), status: 'invalid' }
      }
    })
    const prefixVars = await this.envPromptVars()
    const segments: Array<{ name: string; bytes: number; approxTokens: number }> = []
    const addSegment = (name: string, text: string) => {
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes) segments.push({ name, bytes, approxTokens: Math.round(bytes / APPROX_BYTES_PER_TOKEN) })
    }
    addSegment('rpBoost', prefixVars['humanlike.rpBoost'] ?? '')
    for (const mod of this.modules) {
      const values = await mod.world.envPromptVars()
      addSegment(mod.id, this.renderModuleSection(mod.id, values ?? {}))
    }
    addSegment('customModules', this.custom.renderEnabledModules().join('\n\n'))
    addSegment('humanlike.sections', prefixVars['humanlike.sections'] ?? '')
    const trace = await this.crossWorld.today(this.host)
    return {
      modules: enabled,
      dataFiles: fileHealth,
      corruptBackups,
      rhythm: this.rhythm.status(),
      agency: this.agency.snapshot(),
      crossWorld: {
        available: trace.available,
        day: trace.day,
        eventCount: trace.timeline.length,
        qqGroupMessages: trace.qq.groupMessages,
        qqPrivateMessages: trace.qq.privateMessages,
      },
      prefix: {
        segments,
        bytes: segments.reduce((total, item) => total + item.bytes, 0),
        approxTokens: segments.reduce((total, item) => total + item.approxTokens, 0),
      },
    }
  }

  /** 按已启用模块动态拼装前缀段，未启用的模块零 token 占用。 */
  async envPromptVars(): Promise<Record<string, string>> {
    const vars: Record<string, string> = {}
    const sections: string[] = []
    // 先让内在情绪刷一次快照：life 的语气行、pulse 的精力条读的都是它的同步缓存。
    const feeling = this.modules.find((m) => m.id === 'feeling')?.world as FeelingModule | undefined
    if (feeling) await feeling.refreshBridge()
    // 缓存友好排序：低频稳定段在前（voice/learn/together/affinity/real/clock），高频实时状态在后（mind/pulse/life/feeling）
    const SECTION_ORDER: Record<HumanlikeModuleName, number> = {
      voice: 1, learn: 2, together: 3, affinity: 4, real: 5, clock: 6, mind: 7, pulse: 8, life: 9, feeling: 10,
    }
    const orderedModules = [...this.modules].sort((a, b) => (SECTION_ORDER[a.id] ?? 99) - (SECTION_ORDER[b.id] ?? 99))
    for (const mod of orderedModules) {
      const part = await mod.world.envPromptVars()
      if (part) Object.assign(vars, part)
      const rendered = this.renderModuleSection(mod.id, part ?? {})
      if (rendered) sections.push(rendered)
    }
    vars['humanlike.rpBoost'] = this.custom.renderRpBoost(
      RP_BOOST_TEXT,
      resolveRpBoost(this.cfg),
      this.cfg.customPrompt,
    )
    const customSections = this.custom.renderEnabledModules()
    const agencySection = this.agency.toPromptSection()
    const fatigueHint = this.styleFatigueHint()
    const allSections = [
      ...sections,
      ...customSections,
      ...(agencySection ? [agencySection] : []),
      ...(fatigueHint ? [fatigueHint] : []),
    ]
    vars['humanlike.sections'] = allSections.length
      ? allSections.join('\n\n')
      : '（当前未启用任何「人味」子模块；可在控制台 worlds.humanlike.modules 中按需开启。）'
    return vars
  }

  /** feeling 开启且不是 coexist 时，心情只由 feeling 段说，其余两段让位。 */
  private get moodAxesMode(): boolean {
    return this.cfg.feeling.promptMode !== 'coexist' && this.modules.some((mod) => mod.id === 'feeling')
  }

  private renderModuleSection(id: HumanlikeModuleName, v: Record<string, string>): string {
    const compact = this.cfg.compactTools === true
    switch (id) {
      case 'affinity': {
        const favored = v['affinity.favoredLine'] ? `${v['affinity.favoredLine']}\n` : ''
        const count = v['affinity.count'] ?? '0'
        const emotions = this.moodAxesMode ? '' : (v['affinity.emotions'] || '当前情绪平稳。')
        const tip = compact
          ? '需要时可用 `humanlike_affinity`（`action=get/adjust/list/group_vibe_get/group_vibe_set`）查或更新关系、称呼、雷点与群画风。'
          : '需要时可用 `humanlike_affinity_get` 查某人关系（附 `groupId` 可顺带查看群氛围）、`humanlike_affinity_adjust` 更新关系或称呼/标签/雷点、`humanlike_group_vibe` 记录群画风（普通聊天自动计分，情绪与档位仅供参考）。'
        return [
          this.moodAxesMode ? '## 人物关系' : '## 人物关系与情绪',
          `${favored}认识的人数：${count}。${emotions ? ` ${emotions}` : ''}`,
          tip,
        ].join('\n')
      }
      case 'life': {
        const block = v['life.block'] || '当前作息空闲。'
        const tip = compact
          ? '日常聊天不用特意查状态；真在忙新事或换状态时可用 `humanlike_life`（`action=set/event/now`）更新。'
          : '日常聊天不用特意查状态；真在忙新事或换状态时可用 `humanlike_life_set` / `humanlike_life_event` / `humanlike_life_tick` 更新。'
        return [
          '## 此刻作息',
          block,
          tip,
        ].join('\n')
      }
      case 'together': {
        const who = v['together.who'] || '对方'
        const block = v['together.block'] || '暂无共同经历条目。'
        const tip = compact
          ? `只记录你与${who}之间的事（调用需填 \`who\`）：用 \`humanlike_together\`（\`action=note/thread/recall/resolve\`）记录或结束话题。`
          : `只记录你与${who}之间的事（调用需填 \`who\`）：用 \`humanlike_together_note\` 记发生过的事，\`humanlike_together_thread\` 记之后还能接的话题，\`humanlike_together_resolve\` 结束不再追问。`
        return [
          `## 和${who}的共同经历`,
          block,
          tip,
        ].join('\n')
      }
      case 'mind': {
        const pending = v['mind.pending'] || '现在心里没挂着什么未办的事。'
        const tip = compact
          ? '真挂心上再调 `humanlike_mind`（`action=want/list/done/drop`）记提醒或划掉；夜里不打扰。'
          : '真挂心上再调 `humanlike_mind_want` 留一句提醒（夜里不打扰）；到点提醒自带 id，办完调 `humanlike_mind_done`，算了不做了直接 `humanlike_mind_drop`。'
        return [
          '## 自己惦记的事',
          pending,
          tip,
        ].join('\n')
      }
      case 'learn': {
        const block = v['learn.block'] || ''
        const count = v['learn.count'] ?? '0'
        const tip = compact
          ? '真遇到不懂的新梗或游戏黑话再调 `humanlike_learn`（`action=search/note/recall/forget`）查与记笔记，没懂就直说不认识。'
          : '真遇到不懂的新梗、缩写或游戏黑话再调 `humanlike_learn_search`，搞懂后用 `humanlike_learn_note` 记「群里怎么用」（不抄百科、不重复记人册已有信息），没懂就直说不认识，学错用 `humanlike_learn_forget` 删。'
        return [
          `## 联网学梗（已记 ${count} 条）`,
          ...(block ? [block] : []),
          tip,
        ].join('\n')
      }
      case 'clock': {
        const now = v['clock.now'] || ''
        return [
          '## 时间感',
          ...(now ? [now] : []),
          '新消息先看消息头时间，需要当前精确钟点时再调 `humanlike_clock_now`；时段仅供参考，是否开口按你自己的性子定。',
        ].join('\n')
      }
      case 'real':
        return [
          '## 只读系统观察',
          '`humanlike_real_desk`（前台窗口标题与进程，无截图别猜画面）、`humanlike_real_cost`（费用估算）、`humanlike_real_prefix`（前缀分段）、`humanlike_real_config`（行为配置）。四项均只读。',
        ].join('\n')
      case 'pulse': {
        const energy = v['pulse.energy'] || ''
        const mood = this.moodAxesMode ? '' : (v['pulse.mood'] || '当前心境平稳（无残留余韵）。')
        const obs = v['pulse.obsessions'] || ''
        const milestones = v['pulse.milestones'] || ''
        const notes = v['pulse.notes'] || '（心里暂无未说出口的碎碎念。）'
        const toolTip = this.cfg.compactTools !== false
          ? '用 `humanlike_pulse` 登记：情绪波动（`action="mood"`）、阶段小执念（`action="obsession"`）、私密小纸条（`action="note"`/`"clear_note"`）、重要日子或纪念日（`action="milestone"`/`"list_milestones"`/`"del_milestone"`）。'
          : '情绪波动用 `humanlike_mood_shift`；阶段小执念用 `humanlike_obsession_set`；私密小纸条用 `humanlike_inner_note`/`humanlike_inner_clear`；重要日子用 `humanlike_milestone`。'
        return [
          this.moodAxesMode ? '## 精力与心里的事' : '## 生物钟精力、心境余韵与内心碎碎念',
          ...(energy ? [energy] : []),
          ...(mood ? [mood] : []),
          ...(milestones ? [milestones] : []),
          ...(obs ? ['这阵子的心头好（聊到相干处顺嘴带一句，不硬塞）：', obs] : []),
          '内心小纸条（别人看不到，别生硬念出来，只在合适时自然影响你的反应）：',
          notes,
          toolTip,
        ].join('\n')
      }
      case 'feeling': {
        const tone = v['feeling.tone'] || ''
        const bars = v['feeling.bars'] || '此刻很平，没什么起伏。'
        const mix = v['feeling.mix'] || ''
        const flat = bars.startsWith('此刻很平')
        const toneLine = tone && !(flat && tone.startsWith('平常'))
          ? `此刻${tone.replace(/[。；]$/, '')}。`
          : ''
        const tip = compact
          ? '真动了心境再调 `humanlike_feeling`（`action="now"` / `"feel"`）；只当说话底色和话量参考，绝不照念情绪词或百分比。'
          : '真动了心境再调 `humanlike_feeling_now` / `humanlike_feeling_feel`；只当说话底色和话量参考，绝不照念情绪词或百分比。'
        return [
          '## 内在情绪（暗线底色，不用念出来）',
          ...(toneLine ? [toneLine] : []),
          bars,
          ...(mix ? [mix] : []),
          '只影响语气和话量，事实、数字、承诺照旧。',
          tip,
        ].join('\n')
      }
      case 'voice':
        return [
          '## 说话口风参照（贴近真实呼吸感，用自己的话现说）',
          v['voice.summary'] || '暂未录入口风参照，可用 `humanlike_voice(action="feed")` 建一张口风卡。',
        ].join('\n')
      default:
        return ''
    }
  }

  async start(host: WorldHost): Promise<void> {
    if (this.migration && this.migration.migrated.length > 0) {
      host.log.info('人味：已从旧版迁移数据', {
        target: this.migration.targetDir,
        files: this.migration.migrated.map((m) => m.file),
      })
    }
    this.host = host
    const started: World[] = []
    try {
      const pulseMod = this.modules.find((m) => m.id === 'pulse')?.world as PulseWorld | undefined
      for (const { id: modId, world } of this.modules) {
        started.push(world)
        const moduleHost = Object.create(host) as WorldHost
        moduleHost.pushEvent = async (event, options) => {
          if (modId === 'feeling' && event.type === 'feeling.nudge') {
            const reservation = this.rhythm.reserve({})
            if (!reservation.allowed) {
              host.log.debug(`人味：情绪提醒被节律闸门跳过（${reservation.reason}）`)
              // 未落库。上游调用方不使用返回值，这里只满足 pushEvent 的返回类型。
              return event as unknown as EventEnvelope
            }
            const nudgeText = typeof event.text === 'string'
              ? rewriteFeelingNudge(event.text, this.cfg.compactTools !== false)
              : event.text
            try {
              const result = await host.pushEvent({
                ...event,
                text: nudgeText,
                source: this.id,
                meta: { ...event.meta, component: world.id },
              }, options)
              reservation.commit()
              return result
            } catch (error) {
              reservation.cancel()
              throw error
            }
          }
          let text = event.text
          // Round 2+5：主动联系（life.reach）优先从待分享口袋或 pulse 由头中挑具体话题，告别“在吗/干嘛呢”
          if (modId === 'life' && event.type === 'life.reach' && typeof text === 'string') {
            const pocket = this.agency.pickShareable()
            if (pocket) {
              text = `${text}\n最近口袋里刚好攒着一件想分享的事（id=${pocket.id}）：「${pocket.topic}」——${pocket.content}，可以顺着这件真事直接开口（聊完可调 humanlike_agency action="shared" 划掉）`
              this.agency.markTopicShared(pocket.topic)
            } else if (pulseMod) {
              const hook = pulseMod.pickReachHook()
              if (hook && !this.agency.isTopicRepeated(hook)) {
                text = `${text}\n建议直接顺着这个具体由头自然开口（严禁问「在吗」「干嘛呢」）：${hook}`
                this.agency.markTopicShared(hook)
              }
            }
            if (pulseMod) {
              const cue = pulseMod.briefSummary()
              if (cue) text = `${text}\n此刻自身状态参考：${cue}（用来顺嘴找个自然由头，不必照念）`
            }
            const silences = this.rhythm.status().silences
            const util = computeUtility({
              source: pocket ? 'memory' : 'contact',
              salience: pocket ? 0.72 : 0.48,
              unanswered: silences,
            })
            if (silences > 0 || util.score < 0.25) {
              text = `${text}\n（分寸参考：最近对方刚忙或沉默过，这次开口尽量轻一点、一句话带过，不追问）`
            }
          }
          if (modId === 'mind' && event.type === 'mind.freetime' && typeof text === 'string') {
            const idea = this.agency.pickIdeaForFreeTime()
            if (idea) {
              text = `${text}\n你念头本里还攒着一个好奇的问题（id=${idea.id}）：「${idea.topic}」${idea.why ? `（${idea.why}）` : ''}，有兴致可以趁现在自己去翻明白，查完记到口袋或划掉`
            }
            if (this.agency.hasRecentClosure()) {
              text = `${text}\n刚才有段聊天刚自然收尾，如果有值得留到明天的事，可以顺手记进 together 或 mind，没有就跳过`
            }
            if (this.agency.isTidyDue()) {
              const { agencyTidy, togetherStats, mindStats } = this.runWeeklyTidy()
              const needsCleanup = mindStats.staleCount > 0 || togetherStats.staleOpenThreads > 0 || togetherStats.openThreads >= 5
              const hasHotTopics = agencyTidy.hotTopics.length > 0
              if (needsCleanup || hasHotTopics) {
                const compact = this.cfg.compactTools === true
                const mindRef = compact ? 'humanlike_mind(action="list")' : 'humanlike_mind_list'
                const togetherRef = compact ? 'humanlike_together(action="recall")' : 'humanlike_together_recall'
                const parts: string[] = []
                if (needsCleanup) {
                  parts.push(`本周顺手整理下内务：目前 mind 有 ${mindStats.staleCount} 条陈旧惦记、together 有 ${togetherStats.openThreads} 个未结话头（${togetherStats.staleOpenThreads} 个偏久），有空可以翻一下 ${mindRef} 和 ${togetherRef} 把过期或重复的划掉`)
                }
                if (hasHotTopics) {
                  parts.push(`最近聊得比较热的话题有「${agencyTidy.hotTopics.join('、')}」，觉得值得长期记住的可以沉淀到常用记忆或笔记里`)
                }
                text = `${text}\n${parts.join('；')}。`
              }
            }
          }
          return host.pushEvent({
            ...event,
            text,
            source: this.id,
            senderKey: event.senderKey === world.id ? `${this.id}.${world.id}` : event.senderKey,
            meta: { ...event.meta, component: world.id },
          }, options)
        }
        moduleHost.pushDeferred = (event, options) => host.pushDeferred({
          ...event,
          senderKey: event.senderKey === world.id ? `${this.id}.${world.id}` : event.senderKey,
          meta: { ...event.meta, component: world.id },
        }, options)
        await world.start(moduleHost)
      }
    } catch (error) {
      for (const world of started.reverse()) {
        try { await world.stop() } catch (stopError) {
          host.log.warn(`人味：启动回滚失败 ${String(stopError)}`)
        }
      }
      this.host = null
      throw error
    }
  }

  async onEvent(event: EventEnvelope): Promise<void> {
    if (isInboundChatMessage(event)) {
      this.agency.touchChannel(String(event.senderKey || 'default'), String(event.text || ''))
    }
    const feeling = this.modules.find((m) => m.id === 'feeling')?.world as FeelingModule | undefined
    if (feeling) await feeling.refreshBridge().catch(() => undefined)
  }

  async stop(): Promise<void> {
    const host = this.host
    this.host = null
    for (const { id, world } of this.modules) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.resolve(world.stop()),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              host?.log?.warn?.(`人味：模块 ${id} 停止超时，已强制跳过以免阻塞停用与卸载`)
              resolve()
            }, 3000)
            timer.unref?.()
          }),
        ])
      } catch (e) {
        host?.log?.warn?.(`人味：模块 ${id} 停止异常（已忽略以免阻塞卸载）: ${String(e)}`)
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    try { this.rhythm.flush() } catch (error) {
      host?.log?.warn?.(`人味：节律状态落盘失败: ${String(error)}`)
    }
    try { this.agency.flush() } catch (error) {
      host?.log?.warn?.(`人味：自主性状态落盘失败: ${String(error)}`)
    }
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const decls = this.modules.map(({ world }) => {
      try {
        return world.webUi?.(language) ?? {}
      } catch {
        return {}
      }
    })

    const panels: WorldPanelDecl[] = [
      {
        id: 'studio',
        title: '人味养成台',
        description: '傻瓜式可视化养成台：管理精力心境、称呼雷点、重要日子、群氛围、自定义提示词与自定义模块。',
        getMethods: ['overview', 'previewPrompt'],
        order: 10,
      } as WorldPanelDecl,
    ]
    const panelIds = new Set<string>(['studio'])
    for (const decl of decls) {
      for (const panel of decl.panels ?? []) {
        if (panelIds.has(panel.id)) continue
        panelIds.add(panel.id)
        panels.push(panel)
      }
    }

    const lamps: WorldLamp[] = []
    const badges: NonNullable<WorldWebUiDecl['badges']> = []
    for (const decl of decls) {
      for (const lamp of decl.lamps ?? []) {
        if (lamps.length >= LAMP_MAX) break
        lamps.push(lamp)
      }
      for (const badge of decl.badges ?? []) {
        if (badges.length >= 8) break
        badges.push(badge)
      }
    }

    const anyInvoke = this.modules.some(({ world }) => typeof world.webUi === 'function')
    const anyStream = decls.some((decl) => typeof decl.stream === 'function')

    const decl: WorldWebUiDecl = {
      label: '人味',
      config: [...HUMANLIKE_CONFIG_GROUPS],
      promptDocs: [
        {
          key: 'worlds.humanlike.envPrompt',
          title: '人味 · 环境提示词',
          description: '动态按已启用子模块拼接状态与规则（未启用的模块零占位），并可选注入弱 RP 模型人味强化段。模板只用 humanlike.sections 与 humanlike.rpBoost；feeling/learn/real 等子模块变量已包含在 sections 内，单独引用会重复，模块关闭时还会留下原样占位符。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [...ENV_PROMPT_VARS],
        },
      ],
    }
    if (lamps.length) decl.lamps = lamps
    if (badges.length) decl.badges = badges
    if (panels.length) decl.panels = panels
    if (anyInvoke) {
      decl.invoke = (panel, method, args) => this.invoke(panel, method, args)
    }
    if (anyStream) {
      decl.stream = (panel, socket) => this.stream(panel, socket)
    }
    return decl
  }

  /** 零成本动态防复读与 AI 腔多维纠偏：平时 0 token，仅当检测到判词腔、豆味、平衡套路、弱信号破折号或连续撞句式时才轻推纠偏。 */
  styleFatigueHint(): string {
    const latest = this.recentReplies[this.recentReplies.length - 1] ?? ''
    const rpOn = resolveRpBoost(this.cfg)
    if (/(?:这句|这条|这话|这波|那句|算)我认|我记住了|记下了|我收下了|翻过去了|你自己掂量|这格|那格|现读|对账|名册/.test(latest)) {
      return '## 腔调纠偏（动态检测）\n上一句滑出了生硬的「判词/账本腔」，下一句直接换成日常口语（比如“行吧算你赢”“懂了”“懒得掰扯”），顺着当下感受说。'
    }
    if (/排面拉满|瞬间破功|画风破功|直接拿捏|狠狠拿捏|属于是|懂的都懂|建议直接|情绪价值拉满/.test(latest)) {
      return '## 腔调纠偏（动态检测）\n上一句带出了刻意玩梗的「网感豆味」，下一句收回到松弛自然的日常口语。'
    }
    if (/(?:这?不是.{1,12}而是|不仅.{1,12}更|一方面.{1,15}另一方面|稳稳(?:地)?接住|赋能|闭环|底层逻辑|希望对你有帮助|如果您想)/.test(latest)) {
      return '## 腔调纠偏（动态检测）\n上一句带出了「对称套路/客服大词腔」，下一句直接用大白话说重点，想到啥说啥。'
    }
    const dashCount = (latest.match(/——/g) ?? []).length
    if (dashCount >= 2 || (rpOn && /(?:[（(][^）)]{2,18}[）)]|\*[^*]{2,18}\*)$/.test(latest))) {
      return '## 腔调纠偏（动态检测）\n上一句用了破折号或括号动作，下一句直接用普通口语表达，不用破折号和括号。'
    }
    if (rpOn && /\n/.test(latest)) {
      return '## 节奏纠偏（动态检测）\n上一句换行拆段了，下一句压回同一行短口语，不敲回车分段。'
    }
    const voiceMod = this.modules.find((m) => m.id === 'voice')?.world as VoiceWorld | undefined
    if (voiceMod?.hasCopiedSample(latest)) {
      return '## 腔调纠偏（动态检测）\n上一句和参考例句太接近了，按那种自然节奏用自己的话重新接，别直接套原句。'
    }
    if (this.agency.isGroupCold(2)) {
      return '## 群聊收敛（动态检测）\n刚才在群里连着接话但没人继续聊，接下来没被 @ 或没特别顺口的梗就先安静看戏，别刷屏。'
    }
    if (this.plainTextStreak >= 6) {
      return '## 节奏微调（表情包节律）\n已经连续几轮纯文字了，如果当前语境合拍且情绪到位，可以顺手丢个贴脸的表情包；不合适就继续纯文字，别硬塞。'
    }
    // 只纠机械同句式换词重复；同一件事反复惦记、情绪性重复属自然冗余，不纠。
    if (this.recentReplies.length >= 3) {
      const last3 = this.recentReplies.slice(-3)
      const allQuestions = last3.every((s) => /[?？]$/.test(s))
      if (allQuestions) {
        return '## 节奏微调（动态防复读）\n刚才连着几句都在用反问句结尾，下一句换个直接陈述、半句吐槽或表态，别再追问。'
      }
      const heads = last3.map((s) => s.slice(0, 2))
      if (heads[0] && heads[0].length === 2 && heads[0] === heads[1] && heads[1] === heads[2]) {
        return `## 节奏微调（动态防复读）\n刚才连着几句都用「${heads[0]}」开头，下一句换个起手词，别卡在同一个句式里。`
      }
    }
    return ''
  }

  outputTap(): OutputTap | undefined {
    let delegate: OutputTap | undefined
    for (const { world } of this.modules) {
      const tap = world.outputTap?.()
      if (tap) { delegate = tap; break }
    }
    let roundUsedSticker = false
    return {
      onEvent: (event) => {
        delegate?.onEvent(event)
        const ev = event as { type?: string; text?: unknown; delta?: unknown; name?: unknown; toolName?: unknown }
        if (ev.type === 'tool_call') {
          const toolName = typeof ev.name === 'string' ? ev.name : typeof ev.toolName === 'string' ? ev.toolName : ''
          if (toolName.toLowerCase().includes('sticker')) roundUsedSticker = true
        }
        if (ev.type === 'text' || ev.type === 'text_delta' || ev.type === 'content') {
          const chunk = typeof ev.text === 'string' ? ev.text : typeof ev.delta === 'string' ? ev.delta : ''
          if (chunk) this.roundTextBuf += chunk
        }
      },
      externalizes: (event) => delegate?.externalizes?.(event) ?? false,
      onRoundEnd: () => {
        delegate?.onRoundEnd?.()
        const raw = this.roundTextBuf.trim()
        const cleaned = raw.replace(/\s+/g, ' ').trim()
        const usedSticker = roundUsedSticker || raw.includes('[表情包:')
        this.roundTextBuf = ''
        roundUsedSticker = false
        if (usedSticker) {
          this.plainTextStreak = 0
        } else if (cleaned.length >= 2) {
          this.plainTextStreak += 1
        }
        if (cleaned.length >= 2) {
          this.agency.recordOutboundRound(true)
          // 若开启 rpBoost 且存在真实换行，保留 1 个换行标记供 styleFatigueHint 下轮纠偏
          const stored = raw.includes('\n') ? raw.slice(0, 80) : cleaned.slice(0, 80)
          this.recentReplies.push(stored)
          if (this.recentReplies.length > 5) this.recentReplies.shift()
        }
      },
      onAbort: (reason) => {
        delegate?.onAbort?.(reason)
        this.roundTextBuf = ''
        roundUsedSticker = false
      },
    }
  }

  onHandoffEnded(): void {
    for (const { world } of this.modules) world.onHandoffEnded?.()
  }

  onTurnEnded(): void {
    this.rhythm.registerUserTurn()
    for (const { world } of this.modules) world.onTurnEnded?.()
  }

  shutdownVerification(language: Language): readonly ShutdownExternalCheck[] {
    const out: ShutdownExternalCheck[] = []
    for (const { world } of this.modules) {
      for (const check of world.shutdownVerification?.(language) ?? []) out.push(check)
    }
    return out
  }

  private async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (panel === 'studio') return this.invokeStudio(method, args)
    for (const { world } of this.modules) {
      const decl = world.webUi?.()
      if (!decl?.panels?.some((p) => p.id === panel)) continue
      if (!decl.invoke) break
      return decl.invoke(panel, method, args)
    }
    throw new Error(`没有哪个模块认领面板「${panel}」`)
  }

  private async invokeStudio(method: string, args: unknown[]): Promise<unknown> {
    const payload = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>
    const affinityMod = this.modules.find((m) => m.id === 'affinity')?.world as AffinityWorld | undefined
    const pulseMod = this.modules.find((m) => m.id === 'pulse')?.world as PulseWorld | undefined
    const lifeMod = this.modules.find((m) => m.id === 'life')?.world as LifeWorld | undefined
    const feelingMod = this.modules.find((m) => m.id === 'feeling')?.world as FeelingModule | undefined
    const learnMod = this.modules.find((m) => m.id === 'learn')?.world as LearnWorld | undefined
    const togetherMod = this.modules.find((m) => m.id === 'together')?.world as TogetherWorld | undefined
    const mindMod = this.modules.find((m) => m.id === 'mind')?.world as MindWorld | undefined
    const voiceMod = this.modules.find((m) => m.id === 'voice')?.world as VoiceWorld | undefined

    if (method === 'overview') {
      const lifeVars = lifeMod ? await lifeMod.envPromptVars() : {}
      return {
        preset: this.cfg.preset ?? 'custom',
        rpBoostBuiltin: resolveRpBoost(this.cfg),
        compactTools: this.cfg.compactTools !== false,
        lifeProfile: this.cfg.life?.profile ?? 'default',
        lifeSummary: lifeVars['life.block'] ?? '',
        enabledModules: this.modules.map((m) => ({ id: m.id, label: m.label })),
        affinity: affinityMod?.studioSnapshot() ?? null,
        pulse: pulseMod?.studioSnapshot() ?? null,
        feeling: feelingMod ? await feelingMod.studioSnapshot() : null,
        voice: voiceMod?.studioSnapshot() ?? null,
        rhythm: { ...this.rhythm.status(), auditTail: this.rhythm.auditTail(12) },
        custom: this.custom.get(),
      }
    }
    if (method === 'previewPrompt') {
      const vars = await this.envPromptVars()
      let tpl = readFileSync(ENV_PROMPT_FILE, 'utf8')
      for (const [k, val] of Object.entries(vars)) tpl = tpl.replaceAll(`{{${k}}}`, val)
      const text = tpl.trim()
      const bytes = Buffer.byteLength(text, 'utf8')
      const breakdown: Array<{ label: string; bytes: number; approxTokens: number }> = []
      const rpBytes = Buffer.byteLength(vars['humanlike.rpBoost'] ?? '', 'utf8')
      if (rpBytes > 0) breakdown.push({ label: 'rpBoost / 自定义提示词', bytes: rpBytes, approxTokens: Math.round(rpBytes / APPROX_BYTES_PER_TOKEN) })
      for (const mod of this.modules) {
        const part = await mod.world.envPromptVars()
        const sec = this.renderModuleSection(mod.id, part ?? {})
        const b = Buffer.byteLength(sec, 'utf8')
        if (b > 0) breakdown.push({ label: mod.label, bytes: b, approxTokens: Math.round(b / APPROX_BYTES_PER_TOKEN) })
      }
      const customSecs = this.custom.renderEnabledModules().join('\n\n')
      const cBytes = Buffer.byteLength(customSecs, 'utf8')
      if (cBytes > 0) breakdown.push({ label: '自定义模块', bytes: cBytes, approxTokens: Math.round(cBytes / APPROX_BYTES_PER_TOKEN) })
      return { text, bytes, approxTokens: Math.round(bytes / APPROX_BYTES_PER_TOKEN), breakdown }
    }
    if (method === 'saveCustomPrompt') {
      return this.custom.setPrompt({
        rpBoostMode: payload.rpBoostMode as RpBoostMode | undefined,
        customPrompt: typeof payload.customPrompt === 'string' ? payload.customPrompt : undefined,
      })
    }
    if (method === 'upsertCustomModule') {
      return this.custom.upsertModule({
        id: typeof payload.id === 'string' ? payload.id : undefined,
        title: String(payload.title ?? ''),
        content: String(payload.content ?? ''),
        enabled: typeof payload.enabled === 'boolean' ? payload.enabled : undefined,
        scope: payload.scope as CustomModuleScope | undefined,
      })
    }
    if (method === 'toggleCustomModule') {
      const ok = this.custom.toggleModule(String(payload.id ?? ''), Boolean(payload.enabled))
      if (!ok) throw new Error('未找到对应的自定义模块')
      return { ok: true }
    }
    if (method === 'deleteCustomModule') {
      const ok = this.custom.deleteModule(String(payload.id ?? ''))
      if (!ok) throw new Error('未找到对应的自定义模块')
      return { ok: true }
    }
    if (method === 'updatePersonProfile') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      const tags = Array.isArray(payload.tags)
        ? payload.tags.map(String)
        : typeof payload.tagsText === 'string'
          ? payload.tagsText.split(/[,，、/\s]+/).filter(Boolean)
          : undefined
      return {
        message: affinityMod.updateProfileDirect({
          account: String(payload.account ?? ''),
          callAs: typeof payload.callAs === 'string' ? payload.callAs : undefined,
          tags,
          avoid: typeof payload.avoid === 'string' ? payload.avoid : undefined,
        }),
      }
    }
    if (method === 'quickAdjustScore') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      return { message: affinityMod.quickAdjustScore(String(payload.account ?? ''), Number(payload.delta)) }
    }
    if (method === 'setPersonScore') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      return { message: affinityMod.setScore(String(payload.account ?? ''), Number(payload.score), typeof payload.reason === 'string' ? payload.reason : '') }
    }
    if (method === 'removePerson') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      return { message: affinityMod.removePerson(String(payload.account ?? '')) }
    }
    if (method === 'addPersonEmotion') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      const kind = payload.kind === 'upset' ? 'upset' : 'happy'
      return { message: affinityMod.addEmotion(String(payload.account ?? ''), kind, Number(payload.intensity ?? 3), String(payload.reason ?? '')) }
    }
    if (method === 'removePersonEmotion') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      return { message: affinityMod.removeEmotion(String(payload.account ?? ''), Number(payload.index ?? 0)) }
    }
    if (method === 'clearPersonEmotions') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      return { message: affinityMod.clearEmotions(String(payload.account ?? '')) }
    }
    if (method === 'removeGroupVibe') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      return { message: affinityMod.removeGroup(String(payload.groupId ?? '')) }
    }
    if (method === 'setHushed') {
      const hushed = payload.hushed === true || payload.on === true
      this.rhythm.setHushed(hushed)
      return { message: hushed ? '已开启「先别吵」：所有主动推送暂停，直到你恢复。' : '已恢复主动提醒。' }
    }
    if (method === 'clearRhythmAudit') {
      this.rhythm.clearAudit()
      return { message: '已清空闸门日志。' }
    }
    if (method === 'clearMood') {
      if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
      return { message: pulseMod.clearMood() }
    }
    if (method === 'editNote') {
      if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
      const ttl = payload.ttlHours === undefined ? undefined : Number(payload.ttlHours)
      return { message: pulseMod.editNote(String(payload.id ?? ''), String(payload.text ?? ''), ttl) }
    }
    if (method === 'deleteNote') {
      if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
      return { message: pulseMod.deleteNote(String(payload.id ?? '')) }
    }
    if (method === 'editObsession') {
      if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
      const days = payload.days === undefined ? undefined : Number(payload.days)
      return { message: pulseMod.editObsession(String(payload.id ?? ''), String(payload.text ?? ''), days) }
    }
    if (method === 'deleteObsession') {
      if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
      return { message: pulseMod.deleteObsession(String(payload.id ?? '')) }
    }
    if (method === 'exportBackup') {
      const readJson = (name: string) => readJsonSafe<unknown>(join(this.moduleDataDir, name), () => null, name)
      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        files: {
          affinity: readJson('affinity.json'),
          pulse: readJson('pulse.json'),
          feeling: readJson('feeling.json'),
          feelingLinks: readJson('feeling-links.json'),
          custom: readJson('custom.json'),
          learn: readJson('learn.json'),
          life: readJson('life.json'),
          together: readJson('together.json'),
          mind: readJson('mind.json'),
          voice: readJson('voice.json'),
          agency: readJson('agency.json'),
          rhythm: readJson('rhythm.json'),
        },
      }
    }
    if (method === 'importBackup') {
      const raw = payload.backup && typeof payload.backup === 'object' ? payload.backup as Record<string, unknown> : null
      const files = raw?.files && typeof raw.files === 'object' ? raw.files as Record<string, unknown> : null
      if (!files) throw new Error('备份格式不正确：缺少 files 字段')
      mkdirSync(this.moduleDataDir, { recursive: true })
      const ts = Date.now()
      const restored: string[] = []
      const reloaded: string[] = []
      if (feelingMod && files.feeling && typeof files.feeling === 'object') {
        await feelingMod.importState(files.feeling)
        restored.push('feeling.json')
        reloaded.push('feeling.json')
      }
      if (feelingMod && files.feelingLinks && typeof files.feelingLinks === 'object') {
        feelingMod.importLinks(files.feelingLinks)
        restored.push('feeling-links.json')
        reloaded.push('feeling-links.json')
      }
      const entries: Array<{ key: string; file: string; enabled?: boolean; flush?: () => void; reload?: () => void }> = [
        { key: 'affinity', file: 'affinity.json', enabled: !!affinityMod, flush: () => affinityMod?.flushPending(), reload: () => affinityMod?.reload() },
        { key: 'pulse', file: 'pulse.json', enabled: !!pulseMod, reload: () => pulseMod?.reload() },
        { key: 'custom', file: 'custom.json', reload: () => this.custom.reload() },
        { key: 'learn', file: 'learn.json', enabled: !!learnMod, reload: () => learnMod?.reload() },
        { key: 'life', file: 'life.json', enabled: !!lifeMod, flush: () => lifeMod?.flushPending(), reload: () => lifeMod?.reload() },
        { key: 'together', file: 'together.json', enabled: !!togetherMod, flush: () => togetherMod?.flushPending(), reload: () => togetherMod?.reload() },
        { key: 'mind', file: 'mind.json', enabled: !!mindMod, flush: () => mindMod?.flushPending(), reload: () => mindMod?.reload() },
        { key: 'voice', file: 'voice.json', enabled: !!voiceMod, reload: () => voiceMod?.reload() },
        { key: 'agency', file: 'agency.json', flush: () => this.agency.flushPending(), reload: () => this.agency.reload() },
        { key: 'rhythm', file: 'rhythm.json', flush: () => this.rhythm.flushPending(), reload: () => this.rhythm.reload() },
      ]
      for (const entry of entries) {
        const content = files[entry.key]
        if (!content || typeof content !== 'object') continue
        if (entry.enabled !== false) entry.flush?.()
        const target = join(this.moduleDataDir, entry.file)
        if (existsSync(target)) {
          copyFileSync(target, `${target}.bak-${ts}`)
        }
        writeJsonAtomic(target, content, 2)
        restored.push(entry.file)
        if (entry.reload && entry.enabled !== false) {
          entry.reload()
          reloaded.push(entry.file)
        }
      }
      if (!restored.length) throw new Error('备份里没有可恢复的数据文件')
      const suffix = reloaded.length < restored.length ? '（未启用的模块文件已落盘，启用后生效）' : ''
      return { message: `已恢复 ${restored.join('、')} 并已即时生效${suffix}。`, restored }
    }
    if (method === 'upsertGroupVibe') {
      if (!affinityMod) throw new Error('交情模块（affinity）未启用')
      const tool = affinityMod.tools().find((t) => t.name === 'humanlike_group_vibe')
      if (!tool) throw new Error('未找到群氛围工具')
      const res = await tool.handler({ action: 'set', ...payload }, {} as never)
      return { message: typeof res === 'string' ? res : JSON.stringify(res) }
    }
    if (method === 'pulseAction') {
      if (!pulseMod) throw new Error('心境脉冲模块（pulse）未启用')
      const compactTool = pulseMod.tools().find((t) => t.name === 'humanlike_pulse')
      if (compactTool) {
        const res = await compactTool.handler(payload, {} as never)
        return { message: typeof res === 'string' ? res : (res as { text?: string })?.text ?? JSON.stringify(res) }
      }
      const action = String(payload.action ?? '')
      const map: Record<string, string> = {
        mood: 'humanlike_mood_shift',
        note: 'humanlike_inner_note',
        clear_note: 'humanlike_inner_clear',
        obsession: 'humanlike_obsession_set',
        milestone: 'humanlike_milestone',
        del_milestone: 'humanlike_milestone',
      }
      const tool = pulseMod.tools().find((t) => t.name === map[action])
      if (!tool) throw new Error(`不支持的 pulse 操作：${action}`)
      const mappedArgs = action === 'milestone' ? { ...payload, action: 'set' } : action === 'del_milestone' ? { ...payload, action: 'del' } : payload
      const res = await tool.handler(mappedArgs, {} as never)
      return { message: typeof res === 'string' ? res : (res as { text?: string })?.text ?? JSON.stringify(res) }
    }
    if (method === 'feelingAction') {
      if (!feelingMod) throw new Error('内在情绪模块（feeling）未启用')
      const action = String(payload.action ?? 'now')
      if (action === 'now') return { message: await feelingMod.readNow() }
      if (action === 'feel') {
        const changes = payload.changes && typeof payload.changes === 'object'
          ? payload.changes as Record<string, unknown>
          : {}
        return { message: await feelingMod.feel({ changes, why: payload.why }) }
      }
      if (action === 'clearLinks') {
        feelingMod.clearLinks()
        return { message: '已清空联动日志。' }
      }
      throw new Error('feelingAction 只支持 now、feel、clearLinks')
    }
    if (method === 'voiceAction') {
      if (!voiceMod) throw new Error('口风（voice）模块未启用')
      const action = String(payload.action ?? '')
      if (action === 'toggleLearn') {
        const enabled = Boolean(payload.enabled)
        voiceMod.setLearnEnabled(enabled)
        return { message: enabled ? '已开启自动学话。' : '已关闭自动学话。' }
      }
      if (action === 'syncNow') {
        const res = await voiceMod.flushLearnSync()
        return { message: res }
      }
      if (action === 'acceptCandidate') {
        const id = String(payload.id ?? '').trim()
        if (!id) throw new Error('请提供候选 ID')
        const scene = typeof payload.scene === 'string' && payload.scene.trim() ? payload.scene.trim() : undefined
        const msg = voiceMod.acceptCandidates([id], true, scene)
        return { message: msg }
      }
      if (action === 'dropCandidate') {
        const id = String(payload.id ?? '').trim()
        if (!id) throw new Error('请提供候选 ID')
        const ok = voiceMod.dropCandidate(id)
        return { message: ok ? '已丢弃该候选句。' : '未找到对应候选句。' }
      }
      throw new Error('voiceAction 只支持 toggleLearn、syncNow、acceptCandidate、dropCandidate')
    }
    if (method === 'listCorrupt') {
      // 只列 <dataDir>/humanlike/ 下解析失败被隔离的 .corrupt- 备份；仅供人工核对，不自动恢复。
      let entries: string[] = []
      try { entries = readdirSync(this.moduleDataDir) } catch { return [] }
      return entries.filter((name) => name.includes('.corrupt-')).map((name) => ({ name }))
    }
    if (method === 'recoverCorrupt') {
      const name = String(payload.name ?? '')
      if (!name.includes('.corrupt-') || name.split(/[\\/]/).pop() !== name || !name) {
        throw new Error('无效的损坏备份名')
      }
      const originalName = name.replace(/\.corrupt-\d+$/, '')
      if (!originalName || originalName === name) throw new Error('无效的损坏备份名')
      mkdirSync(this.moduleDataDir, { recursive: true })
      const backupPath = join(this.moduleDataDir, name)
      const targetPath = join(this.moduleDataDir, originalName)
      if (!existsSync(backupPath)) throw new Error(`找不到损坏备份：${name}`)

      // 先留 before-restore 快照（异名，避开 importBackup 的 .bak-<ts> 命名），内容是恢复前的当前状态。
      // 快照必须先落盘再改目标：后续 rename/reload 失败时绝不静默回退默认，快照保留供人工处理。
      if (existsSync(targetPath)) {
        const snap = join(this.moduleDataDir, `${originalName}.before-restore-${Date.now()}`)
        copyFileSync(targetPath, snap)
      }
      // rename 回原名：Windows 上目标已存在须先移除，否则 renameSync 会失败。
      if (existsSync(targetPath)) unlinkSync(targetPath)
      renameSync(backupPath, targetPath)

      // 尽力即时生效：恢复后的模块文件从磁盘重载；模块可能未启用，失败不影响已落盘的恢复。
      const reloaders: Record<string, () => void> = {
        'affinity.json': () => affinityMod?.reload(),
        'pulse.json': () => pulseMod?.reload(),
        'custom.json': () => this.custom.reload(),
        'learn.json': () => learnMod?.reload(),
        'life.json': () => lifeMod?.reload(),
        'together.json': () => togetherMod?.reload(),
        'mind.json': () => mindMod?.reload(),
        'voice.json': () => voiceMod?.reload(),
        'agency.json': () => this.agency.reload(),
        'rhythm.json': () => this.rhythm.reload(),
      }
      try { reloaders[originalName]?.() } catch { /* 未启用或重载失败时保留磁盘结果 */ }
      return { message: `已从 ${name} 恢复到 ${originalName}（恢复前状态已另存 before-restore 快照，仅供人工核对）。`, name: originalName }
    }
    throw new Error(`人味养成台不支持方法：${method}`)
  }

  private stream(panel: string, socket: WorldStreamSocket): void {
    for (const { world } of this.modules) {
      const decl = world.webUi?.()
      if (!decl?.panels?.some((p) => p.id === panel)) continue
      decl.stream?.(panel, socket)
      return
    }
    throw new Error(`没有哪个模块认领面板「${panel}」`)
  }
}

function promptVarsOf(ctor: abstract new (...args: never[]) => World): readonly PromptVarDecl[] {
  try {
    const probe = Object.create(ctor.prototype) as World
    const doc = probe.webUi?.('zh')?.promptDocs?.find((d) => d.role === 'envPrompt')
    return doc?.vars ?? []
  } catch {
    return []
  }
}
