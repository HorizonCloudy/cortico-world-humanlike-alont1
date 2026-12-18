import { measureFootprint, preferences } from './footprint.ts'
import { minimal, quietScene, guided, type Preferences, type CostKey } from './scenes.ts'
import { composePrompt, measurePrompt } from './prompt.ts'
import { RoomSense } from './room.ts'
import { ChatObserver, chatSpeaker, chatText } from './chat-events.ts'
import { qqMessages } from './qq-messages.ts'
/**
 * 人味 World：按子模块开关动态挂载，未启用的模块不启定时器、不注册工具、不占前缀。
 * 持久状态收在 `<dataDir>/humanlike/` 下，避免与独立安装的同名 World 冲突。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StyleCue } from './style-cue.ts'
import { OutputHygiene } from './hygiene.ts'
import { dispatchStudioRpc } from './studio.ts'
import { sanitizeIntent } from './store-util.ts'
import type { Language } from 'cortico/core/language.ts'
import type {
  EventEnvelope,
  OutputTap,
  PromptVarDecl,
  RunPhase,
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
import {
  HUMANLIKE_CONFIG_GROUPS,
  HUMANLIKE_DEFAULTS,
  resolveEnabledModules,
  resolveRpBoost,
  type HumanlikeConfigSection,
  type HumanlikeModuleName,
} from './config.ts'
import { migrateLegacyData, type MigrationResult } from './migrate.ts'
import { CustomStore } from './custom-store.ts'
import { AffinityWorld, isInboundChatMessage } from './modules/affinity/world.ts'
import { LearnWorld } from './modules/learn/world.ts'
import { LifeWorld } from './modules/life/world.ts'
import { ClockWorld } from './modules/clock/world.ts'
import { TogetherWorld } from './modules/together/world.ts'
import { MindWorld } from './modules/mind/world.ts'
import { RealWorld } from './modules/real/world.ts'
import { PulseWorld } from './modules/pulse/world.ts'
import { VoiceWorld } from './modules/voice/world.ts'
import { FeelingModule, rewriteFeelingNudge } from './modules/feeling/world.ts'
import { DECLINE_MULTIPLIER_CAP, RhythmScheduler } from './rhythm.ts'
import { CrossWorldAggregator } from './cross-world.ts'
import { AgencyEngine, privatePocketAccount } from './agency.ts'
import { ReachReceipts } from './reach-receipts.ts'
import { buildCompactModuleToolDecls, compactModuleTools, rewriteCompactToolRefs } from './compact-tools.ts'
import { buildDoctorSnapshot } from './doctor.ts'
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
    + 'action="status" 查看；action="room" 配合 target="group:群号" 按需看群聊气氛；'
    + 'action="idea" 攒一个平时好奇、留到空闲时自己去查的念头；'
    + 'action="progress" 用 id、content、reaction 记下新进展和自己的看法，可留 next。只记有根据的经历，未核实的内容只作想法。'
    + 'action="resolve_idea" 结束兴趣并清掉关联待分享项；'
    + 'action="pocket" 把查到的好玩内容或想找时机说的话放进口袋（不打扰时先攒着，等合适时机再聊）；'
    + 'action="shared" 仅在确实聊到后带 id 标为已聊完（自动记入 6 小时防复读）；'
    + 'action="drop" 删掉某条；'
    + 'action="tidy" 整理过期/重复念头并汇总近期热聊话题与记忆堆积情况。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['status', 'room', 'idea', 'progress', 'resolve_idea', 'pocket', 'shared', 'drop', 'tidy'], description: '操作类型。' },
      id: { type: 'string', description: 'progress / resolve_idea / shared / drop 使用对应的条目 id。' },
      topic: { type: 'string', description: '[idea/pocket] 简短主题（如「新番」「显卡降价」）。' },
      why: { type: 'string', description: '[idea] 为什么好奇。' },
      content: { type: 'string', description: '[progress/pocket] 这次的新发现或想法。' },
      reaction: { type: 'string', description: '[progress] 自己具体喜欢、介意或改观的地方。' },
      next: { type: 'string', description: '[progress] 还想琢磨的下一个问题，不填就自然告一段落。' },
      source: { type: 'string', description: '[progress] 外部事实附亲自读过的公开网页链接，不附则只当个人想法。' },
      target: { type: 'string', description: '[progress] 留给自己就省略，真想分享才填 favored，仅留给已配置的偏爱私聊对象。[pocket] 定向填写完整 QQ 号或 private:QQ号，昵称只保留、不自动匹配。[room] 填当前群的完整会话键，如 group:12345。' },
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
      target: { type: 'string', description: '回应所在完整会话键，照抄对应消息的 senderKey，如 private:账号 或 group:群号。' },
    },
    required: ['accepted', 'target'],
  },
}

const ENV_PROMPT_VARS: readonly PromptVarDecl[] = [
  { name: 'humanlike.rpBoost', description: '内置聊天语感参考与自定义提示词。', multiline: true },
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

export { buildCompactModuleToolDecls }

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
  private readonly receipts = new ReachReceipts((channel, at) => {
    this.rhythm.registerAcceptedPush(at, channel)
    const account = channel.slice('private:'.length)
    this.bus.emit('life:reached', { target: account, isFavored: account === privatePocketAccount(String(this.cfg.life.favoredId)) })
  })
  private readonly hygiene: OutputHygiene
  private readonly preferences: Preferences
  private host: WorldHost | null = null
  private migration: MigrationResult | null = null
  private readonly room = new RoomSense()
  private observer: ChatObserver | null = null
  private styleCue?: StyleCue

  private get builtinActive(): boolean {
    return this.custom.builtinActive(resolveRpBoost(this.cfg), this.cfg.customPrompt)
  }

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
    this.preferences = preferences(cfg)
    // Guard only this instance. Restoring custom restores the user's exact preferences.
    if (quietScene(cfg.preset)) {
      cfg.life.reachOut = false
      cfg.feeling.nudgeAfterHours = 0
    }
    if (guided(cfg.preset)) cfg.voice.learn.enabled = false
    this.cfg = cfg
    const { dataDir, timezone } = options
    this.dataDir = dataDir
    const moduleDataDir = join(dataDir, 'humanlike')
    this.moduleDataDir = moduleDataDir
    if (this.cfg.migrateLegacyData === true) this.migration = migrateLegacyData(dataDir)
    this.custom = new CustomStore(moduleDataDir)
    this.rhythm = new RhythmScheduler({
      deferInitialWrite: true,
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
    this.agency = new AgencyEngine(moduleDataDir, () => Date.now(), timezone)
    this.bus.on('action:footprint', ({ kind, summary }) => {
      this.agency.recordFootprint(kind, summary)
    })
    this.bus.on('affinity:moodImpact', ({ delta, reason }) => {
      if (Math.abs(delta) >= 2 && reason) {
        this.agency.recordOvernightEcho((delta > 0 ? '挺开心：' : '有点在意：') + reason)
      }
    })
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
      this.bus.on('life:reached', ({ isFavored }) => {
        void feelingMod.feel(
          {
            changes: { trust: 0.04, joy: 0.03 },
            why: isFavored ? '主动找喜欢的人聊了一句' : '主动跟朋友搭了句话',
          },
          'life→feeling',
        ).catch(() => undefined)
      })
      this.bus.on('mind:done', ({ text }) => {
        void feelingMod.feel(
          {
            changes: { joy: 0.06, calmness: 0.04 },
            why: `了结了一件惦记的事：${text.slice(0, 20)}`,
          },
          'mind→feeling',
        ).catch(() => undefined)
      })
      this.bus.on('voice:learned', ({ scene, count }) => {
        void feelingMod.feel(
          {
            changes: { joy: 0.04 },
            why: `在「${scene}」口风里新收录 ${count} 句参照`,
          },
          'voice→feeling',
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
    let affinityMod: AffinityWorld | undefined
    if (enabled.affinity) {
      affinityMod = new AffinityWorld({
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
      })
      modules.push({ id: 'affinity', label: '情绪与交情', world: affinityMod })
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
          // life.reach 只选择私聊对象，别让旁边某个群的热闹压掉私聊。
          desireProvider: (target) => this.agency.desireToSpeak(undefined, target),
        }),
      })
    }
    if (enabled.together) modules.push({ id: 'together', label: '一起过的时间', world: new TogetherWorld({ cfg: cfg.together, dataDir: moduleDataDir, timezone }) })
    if (enabled.mind) modules.push({
      id: 'mind',
      label: '它自己惦记的事',
      world: new MindWorld({
        cfg: cfg.mind,
        dataDir: moduleDataDir,
        timezone,
        rhythm: this.rhythm,
        crossWorld: this.crossWorld,
        onDone: (text) => {
          this.bus.emit('mind:done', { text })
        },
      }),
    })
    if (pulseMod) modules.push({ id: 'pulse', label: '心境与精力', world: pulseMod })
    if (feelingMod) modules.push({ id: 'feeling', label: '内在情绪', world: feelingMod })
    if (enabled.learn) modules.push({
      id: 'learn',
      label: '学过的东西',
      world: new LearnWorld({
        cfg: cfg.learn,
        dataDir: moduleDataDir,
        timezone,
        // 同包内的真实正本：只读窄接口，learn 不直接依赖 AffinityWorld。
        personProfile: (id) => affinityMod?.personProfile(id) ?? null,
      }),
    })
    if (enabled.clock) modules.push({ id: 'clock', label: '时间感', world: new ClockWorld({ cfg: cfg.clock, timezone, rhythm: this.rhythm }) })
    if (enabled.real) modules.push({ id: 'real', label: '看得见的', world: new RealWorld({ cfg: cfg.real, dataDir, timezone, botDir: options.botDir, consolePort: options.consolePort }) })
    if (enabled.voice) modules.push({
      id: 'voice',
      label: '口风参照',
      world: new VoiceWorld({ dataDir: moduleDataDir, timezone, cfg: cfg.voice, activeChannel: () => this.observer ? '' : this.agency.currentChannel() }),
    })
    this.modules = modules
    const voiceModRef = modules.find((m) => m.id === 'voice')?.world as VoiceWorld | undefined
    this.hygiene = new OutputHygiene({
      isRpBoostOn: () => this.builtinActive,
      sceneMode: () => minimal(this.cfg.preset) ? 'private' : this.agency.activeSceneMode(),
      isGroupCold: (threshold) => !minimal(this.cfg.preset) && this.agency.isGroupCold(threshold),
      hasCopiedSample: (reply) => voiceModRef?.hasCopiedSample(reply) ?? false,
      recordOutboundRound: (hasText) => {
        if (minimal(this.cfg.preset)) return
        // QQ 工具调用可能失败、被禁言或发往另一群，等对应会话的受理事件再计数。
        const channel = this.agency.currentChannel()
        if (!hasText || !channel || (this.observer && /^(?:group|private):[0-9]+$/.test(channel))) return
        this.agency.recordOutboundRound(true, channel)
        this.room.record({ channel, isBot: true })
      },
      onFootprint: (kind, summary) => { if (!minimal(this.cfg.preset)) this.bus.emit('action:footprint', { kind, summary }) },
    })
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
    return this.toolset()
  }

  private toolset(owners?: Map<string, CostKey>): ToolDef[] {
    const out: ToolDef[] = []
    const seen = new Map<string, string>()
    const compact = this.cfg.compactTools !== false
    for (const { id, world, label } of this.modules) {
      const modTools = compact ? compactModuleTools(id, world.tools()) : world.tools()
      for (const tool of modTools) {
        const owner = seen.get(tool.name)
        if (owner) throw new Error(`工具名「${tool.name}」在「${owner}」和「${label}」里各有一个，合并后重名`)
        owners?.set(tool.name, id)
        seen.set(tool.name, label)
        out.push(tool)
      }
    }
    if (!minimal(this.cfg.preset)) {
      const doctor = this.doctorTool()
      if (!seen.has(doctor.name)) out.push(doctor)
      const agency = this.agencyTool()
      if (!seen.has(agency.name)) out.push(agency)
      if (!seen.has(HUMANLIKE_FEEDBACK_TOOL_DECL.name)) out.push(this.feedbackTool())
    }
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

  /** 共享会话中不猜测反馈对象，防止混入的下一条群消息抢走私聊反馈。 */
  private feedbackTool(): ToolDef {
    return {
      ...HUMANLIKE_FEEDBACK_TOOL_DECL,
      handler: async (args) => {
        const target = typeof args.target === 'string' ? args.target.trim() : ''
        if (typeof args.accepted !== 'boolean') return '请明确填写 accepted，未记反馈。'
        if ((!target && this.observer) || (target && !/^[A-Za-z0-9_-][A-Za-z0-9_.:@/-]{0,127}$/.test(target))) {
          return '请填回应所在的完整会话键 target，未记反馈。'
        }
        const channel = target || this.agency.currentChannel() || undefined
        const accepted = args.accepted
        this.rhythm.registerFeedback(accepted, channel)
        this.bus.emit('rhythm:feedback', { accepted })
        if (accepted) return '已记下：接受了这次提醒，主动间隔恢复正常。'
        const backoff = Math.round(this.rhythm.feedbackBackoff(channel) * 100) / 100
        return `已记下：这次被婉拒，主动提醒间隔拉长到 ×${backoff}（自动封顶 ×${DECLINE_MULTIPLIER_CAP}）。`
      },
    }
  }

  private agencyTool(): ToolDef {
    return {
      ...HUMANLIKE_AGENCY_TOOL_DECL,
      handler: async (args) => {
        const action = String(args.action ?? 'status')
        if (action === 'status') return JSON.stringify(this.agency.modelStatus(), null, 2)
        if (action === 'room') {
          const channel = String(args.target ?? '').trim()
          if (!/(?:^|[.:])(?:group|channel)[.:][A-Za-z0-9_-]+$/.test(channel)) return '请填当前群的完整会话键。'
          const cue = this.room.renderGroupCue(channel)
          return cue || (this.agency.isGroupCold(2, channel) ? '上两次开口后还没人接话。' : '暂时看不出明显的群聊节奏。')
        }
        if (action === 'idea') {
          try {
            const item = this.agency.addIdea(String(args.topic ?? ''), typeof args.why === 'string' ? args.why : undefined, Number(args.ttlHours ?? 168))
            return `已放进念头本（id=${item.id}）：「${item.topic}」，空闲时可以自己去翻一翻。`
          } catch (error) { return error instanceof Error ? error.message : '没能记下这个念头。' }
        }
        if (action === 'progress') {
          const target = typeof args.target === 'string' ? args.target.trim() : ''
          const account = privatePocketAccount(String(this.cfg.life.favoredId))
          if (target && (target !== 'favored' || !account || !this.cfg.life.reachFavored || !this.cfg.life.reachOut
            || !this.modules.some(m => m.id === 'life'))) {
            return '没有启用对应的偏爱私聊，未写入。可以省去 target 只留给自己。'
          }
          try {
            const result = this.agency.recordProgress(String(args.id ?? ''), args, target ? account : undefined)
            if (!result.changed) return '这件事之前记过了，没有另建分享。'
            return result.pocketId
              ? '进展已记下，留给偏爱私聊的口袋条目 id=' + result.pocketId + '。现在不用发送。'
              : '记下了自己的想法，没有安排分享。'
          } catch (error) { return error instanceof Error ? error.message : '这次没记下。' }
        }
        if (action === 'resolve_idea') {
          if (typeof args.id !== 'string' || !args.id.trim()) return '请带上要结束的兴趣 id。'
          const removed = this.agency.resolveIdea(args.id.trim())
          return removed ? `已划掉念头「${removed.topic}」。` : '没找到对应的待探索念头。'
        }
        if (action === 'pocket') {
          try {
            if (args.target !== undefined && typeof args.target !== 'string') return '请使用完整的会话键。'
            const item = this.agency.addPocket(String(args.topic ?? ''), String(args.content ?? ''), args.target, Number(args.ttlHours ?? 24))
            return `留在口袋里了（id=${item.id}），等聊到「${item.topic}」再说。`
          } catch (error) { return error instanceof Error ? error.message : '没能存进口袋。' }
        }
        if (action === 'shared') {
          if (typeof args.id !== 'string' || !args.id.trim()) return '请带上确实聊过的口袋条目 id，暂未划掉。'
          const item = this.agency.pocketById(args.id.trim())
          if (item?.ideaId && (!item.target || !this.receipts.confirmed(item.id, item.target, this.host?.store))) {
            return '还没找到对应私聊的受理回执，先保留这条进展。'
          }
          const removed = this.agency.markPocketShared(args.id.trim())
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
    return buildDoctorSnapshot({
      dataDir: this.dataDir,
      moduleDataDir: this.moduleDataDir,
      host: this.host,
      modules: this.modules,
      rhythm: this.rhythm,
      agency: this.agency,
      crossWorld: this.crossWorld,
      promptReport: () => this.promptReport(),
    })
  }

  async envPromptVars(): Promise<Record<string, string>> {
    return (await this.promptSnapshot()).vars
  }

  private async promptReport() {
    const snapshot = await this.promptSnapshot(true)
    return measurePrompt(readFileSync(ENV_PROMPT_FILE, 'utf8'), snapshot)
  }

  private async promptSnapshot(preview = false) {
    // 精力和作息依赖情绪桥的同一次快照。挂载后所有频道共享前缀，直到交接才刷新。
    const feeling = this.modules.find(m => m.id === 'feeling')?.world as FeelingModule | undefined
    if (feeling) await feeling.refreshBridge()
    const channel = this.observer || minimal(this.cfg.preset) ? '' : this.agency.currentChannel()
    const scene = channel ? this.agency.activeSceneMode() : 'shared'
    return composePrompt({
      modules: this.modules, cfg: this.cfg, custom: this.custom, scene, preview,
      context: () => ({
        agency: scene === 'group' || minimal(this.cfg.preset) ? '' : this.agency.toPromptSection(undefined, !this.observer && !preview),
        style: !this.observer && !this.styleCue && this.builtinActive ? this.styleFatigueHint() : '',
        relationships: this.relationshipContext(channel, scene === 'group'),
        room: scene === 'group' ? this.room.renderGroupCue(channel) : '',
      }),
    })
  }

  private relationshipContext(channel: string, group: boolean): string {
    if (!channel) return ''
    const affinity = this.modules.find(m => m.id === 'affinity')?.world as AffinityWorld | undefined
    if (!affinity) return ''
    const speaker = this.room.lastSpeakerOf(channel)
    const brief = speaker && affinity.speakerBrief(speaker)
    if (!group) return brief ? '## 当前对象提醒\n' + brief : ''
    const id = channel.match(/(?:^|[.:])(?:group|channel)[.:]([^.:]+)/)?.[1]
    const lines = [
      id && affinity.groupRolesHint(id), id && affinity.groupMoodHint(id), brief,
      speaker && affinity.socialWarmthHint(speaker),
    ].filter(Boolean)
    return lines.length ? '## 群内角色印象\n' + lines.join('\n') : ''
  }

  private configureStyleCue(): void {
    const host = this.host
    const enabled = guided(this.cfg.preset) || (this.custom.repeatStyle && this.builtinActive)
    if (!host || !enabled || typeof host.pushDeferred !== 'function' || typeof host.drainPendingEvents !== 'function') {
      this.styleCue?.stop()
      this.styleCue = undefined
      return
    }
    if (this.styleCue) {
      this.styleCue.clearCalibration()
      return
    }
    this.styleCue = new StyleCue(
      host,
      () => this.builtinActive && (minimal(this.cfg.preset) || this.agency.activeSceneMode() !== 'work'),
      () => this.custom.repeatStyle,
    )
  }

  async start(host: WorldHost): Promise<void> {
    if (this.migration && this.migration.migrated.length > 0) {
      host.log.info('人味：已从旧版迁移数据', {
        target: this.migration.targetDir,
        files: this.migration.migrated.map((m) => m.file),
      })
    }
    this.host = host
    if (!minimal(this.cfg.preset)) this.rhythm.observe()
    this.receipts.clear()
    this.observer = minimal(this.cfg.preset) ? null : new ChatObserver(host, (event) => this.observeChat(event))
    this.configureStyleCue()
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
          let text = (this.cfg.compactTools !== false && typeof event.text === 'string') ? rewriteCompactToolRefs(event.text) : event.text
          let freePlan: ReturnType<AgencyEngine['freeTimePlan']> | undefined
          if (modId === 'life' && event.type === 'life.reach' && typeof text === 'string') {
            // 开口的节律由 life 和 rhythm 判断，避免把全局沉默误写成眼前这个人的态度。
            const mood = pulseMod?.currentMoodLabel()
            if (mood) text += '\n此刻的心情是「' + mood + '」。'
          }
          if (modId === 'mind' && event.type === 'mind.freetime' && typeof text === 'string') {
            freePlan = this.agency.freeTimePlan(pulseMod?.activeObsessions().at(-1)?.text)
            if (freePlan.hint) text += '\n' + freePlan.hint
            else if (this.agency.hasRecentClosure()) text += '\n有段聊天刚结束，想留到明天的事可以顺手记下。'
            text += '\n这段时间留给自己，想找人聊的先存进口袋。'
            if (this.agency.isTidyDue()) {
              const { agencyTidy, togetherStats, mindStats } = this.runWeeklyTidy()
              if (mindStats.staleCount || togetherStats.staleOpenThreads) {
                text += '\n有几件搁了挺久的事，得闲可以理一理。'
              }
              if (!freePlan.hint && agencyTidy.hotTopics.length) {
                text += '\n最近常聊起「' + agencyTidy.hotTopics.slice(0, 2).join('、') + '」。'
              }
            }
          }
          return host.pushEvent({
            ...event,
            text,
            source: this.id,
            senderKey: event.senderKey === world.id ? `${this.id}.${world.id}` : event.senderKey,
            meta: { ...event.meta, component: world.id, ...(freePlan?.key ? { interestKey: freePlan.key } : {}) },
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
      this.styleCue?.stop()
      this.styleCue = undefined
      this.observer?.stop()
      this.observer = null
      this.host = null
      throw error
    }
  }

  /** 入队后有可能只归档，或被撤回。只为宿主实际交给模型的提议记账。 */
  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    if (!this.host || outcome !== 'delivered') return
    for (const event of events) {
      if (event.source !== this.id || event.origin !== 'internal' || event.contextDelivery === 'archive-only' || event.ephemeral) continue
      const meta = event.meta ?? {}
      if (event.type === 'mind.freetime' && meta.component === 'mind' && typeof meta.interestKey === 'string') {
        this.agency.settleFreeTime(meta.interestKey)
      }
      if (event.type === 'life.reach' && meta.component === 'life' && meta.qqRecipient) {
        this.receipts.offer(event)
        if (typeof meta.pocketId === 'string') this.agency.markOffered(meta.pocketId)
      }
    }
  }

  onRunPhase(phase: RunPhase): void {
    this.styleCue?.phase(phase)
    if (phase.state === 'model' || phase.state === 'idle') this.observer?.schedule()
  }

  private observeChat(event: EventEnvelope): void {
    if (minimal(this.cfg.preset)) return
    this.receipts.observe(event)
    const meta = event.meta ?? {}
    const route = String(event.senderKey ?? '').trim()
    if (!route || ['__proto__', 'constructor', 'prototype'].includes(route)) return
    const at = Date.parse(event.ts)
    const time = Number.isFinite(at) ? Math.min(Date.now(), at) : Date.now()
    if (event.source === 'qqbot' && event.type === 'qq.sent') {
      if (event.origin === 'external' && meta.direction === 'outbound' && meta.delivery === 'accepted'
        && (meta.segmentIndex ?? 1) === 1 && /^group:[0-9]+$/.test(route)) {
        this.agency.recordOutboundRound(true, route)
        this.room.record({ channel: route, isBot: true, at: time })
      }
      return
    }
    if (!isInboundChatMessage(event)) return
    const messages = qqMessages(event)
    if (messages && !messages.length && Array.isArray(meta.messages)) return
    // 内置 QQ 的群聊 senderKey 仍是发言人账号。房间状态须跟随群会话。
    const room = messages?.[0]?.room
    const channel = room?.startsWith('group:') && /^\d+$/.test(route) ? room : route
    const text = chatText(event)
    this.agency.touchChannel(channel, text, time)
    const mentionedBot = meta.atMe === true || meta.mentioned === true || (meta.atMe == null && /@你/.test(text))
    if (messages?.length) {
      const affinity = this.modules.find(m => m.id === 'affinity')?.world as AffinityWorld | undefined
      affinity?.observePeople(messages.map(message => message.account))
      for (const message of messages) {
        this.room.record({ channel, senderId: message.account, isBot: false,
          mentionedBot: message.atMe || mentionedBot, at: time })
      }
    } else {
      this.room.record({ channel, senderId: messages ? '' : chatSpeaker(meta), isBot: false, mentionedBot, at: time })
    }
    this.rhythm.registerUserTurn(time, channel)
  }

  /** 显式单场景预览入口，挂载后的事件只从宿主读一次。 */
  async onEvent(event: EventEnvelope): Promise<void> {
    if (!this.observer) this.observeChat(event)
    const feeling = this.modules.find((m) => m.id === 'feeling')?.world as FeelingModule | undefined
    if (feeling) await feeling.refreshBridge().catch(() => undefined)
  }

  async stop(): Promise<void> {
    const host = this.host
    this.styleCue?.stop()
    this.styleCue = undefined
    this.observer?.stop()
    this.receipts.clear()
    this.observer = null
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
        description: '选择聊天场景，核对每项开销，也可以管理关系、口风和共同经历。',
        getMethods: ['overview', 'previewPrompt', 'footprint'],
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

    const anyStream = decls.some((decl) => typeof decl.stream === 'function')

    const decl: WorldWebUiDecl = {
      label: '人味',
      config: [...HUMANLIKE_CONFIG_GROUPS],
      promptDocs: [
        {
          key: 'worlds.humanlike.envPrompt',
          title: '人味 · 环境提示词',
          description: '按启用的模块拼接状态、语感参考与自定义规则。模板使用 humanlike.sections 和 humanlike.rpBoost。重复引用子模块变量会增加篇幅。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [...ENV_PROMPT_VARS],
        },
      ],
    }
    if (lamps.length) decl.lamps = lamps
    if (badges.length) decl.badges = badges
    if (panels.length) decl.panels = panels
    // Studio still owns its settings, previews and backup actions with zero modules.
    decl.invoke = (panel, method, args) => this.invoke(panel, method, args)
    if (anyStream) {
      decl.stream = (panel, socket) => this.stream(panel, socket)
    }
    return decl
  }

  /** 零成本动态防复读与 AI 腔多维纠偏（由 OutputHygiene 独立承担）。 */
  styleFatigueHint(): string {
    return this.hygiene.styleFatigueHint(guided(this.cfg.preset))
  }

  outputTap(): OutputTap | undefined {
    let delegate: OutputTap | undefined
    for (const { world } of this.modules) {
      const tap = world.outputTap?.()
      if (tap) { delegate = tap; break }
    }
    return this.hygiene.createOutputTap(delegate)
  }

  onHandoffEnded(): void {
    this.styleCue?.reset()
    for (const { world } of this.modules) world.onHandoffEnded?.()
  }

  onTurnEnded(): void {
    // 模型转完一轮可能只是在等工具或处理定时事件，不能当成真人回复。
    this.observer?.schedule()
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

  /** A host adapter can account for the exact tool declarations it registers. */
  async footprint(declarations?: readonly Pick<ToolDef, 'name' | 'description' | 'parameters'>[]) {
    const owners = new Map<string, CostKey>()
    const tools = this.toolset(owners)
    const report = await this.promptReport()
    const prefs = { ...this.preferences }
    const voice = this.modules.find(m => m.id === 'voice')?.world as VoiceWorld | undefined
    if (voice && !guided(this.cfg.preset)) prefs.collect = voice.studioSnapshot().learnEnabled
    return measureFootprint(this.cfg, prefs, this.builtinActive, report, declarations ?? tools, owners)
  }

  private async invokeStudio(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'footprint') return this.footprint()
    const result = await dispatchStudioRpc({
      cfg: this.cfg,
      moduleDataDir: this.moduleDataDir,
      modules: this.modules,
      custom: this.custom,
      rhythm: this.rhythm,
      agency: this.agency,
      bus: this.bus,
      aiClicheHits: () => this.hygiene.aiClicheHits,
      recentClicheHits: () => this.hygiene.recentHits(),
      clearRecentClicheHits: () => this.hygiene.clearRecentHits(),
      promptReport: () => this.promptReport(),
    }, method, args)
    if (method === 'saveCustomPrompt' || method === 'importBackup') this.configureStyleCue()
    return result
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
