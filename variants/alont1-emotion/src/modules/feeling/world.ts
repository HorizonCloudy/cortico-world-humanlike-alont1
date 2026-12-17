/**
 * 「内在情绪」子模块适配器。
 *
 * 八轴引擎以副本内置在 ./inner/（来源 cortico-world-feeling@0.3.12，作者 szhiyu，MIT License）。
 * 这一层做六件事：工具改名、提示词词化、pulse 单槽桥接、跨模块联动、联动日志、backup 导入重建。
 *
 * 联动全部是「只读情绪 → 改别人一小点」的软影响，且每条都能单独关掉；
 * 任何一次拨动都会写进联动日志，养成台里能直接看到谁在什么时候影响了谁。
 */
import { join } from 'node:path'
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts'
import type { Language } from 'cortico/core/language.ts'
import { FeelingWorld, feelingToolSpecs } from './inner/world.ts'
import { writeJsonAtomic } from '../../store-util.ts'
import { assertFeelingConfig, innerConfigOf, type FeelingModuleConfig } from './config.ts'
import { FeelingLinkLog, type FeelingLinkEntry } from './links.ts'
import { AffectBook, appraise, regulate, type Appraisal, type Regulation } from './affect.ts'
import { stripChatNoise } from '../voice/learn.ts'

const TOOL_NAMES: Readonly<Record<string, string>> = {
  feeling_now: 'humanlike_feeling_now',
  feeling_feel: 'humanlike_feeling_feel',
}

/** 上游提醒正文写死了 feeling_feel；注册名要跟 compactTools 走。 */
export function rewriteFeelingNudge(text: string, compact: boolean): string {
  const nowRef = compact ? 'humanlike_feeling(action="now")' : 'humanlike_feeling_now'
  const feelRef = compact ? 'humanlike_feeling(action="feel")' : 'humanlike_feeling_feel'
  return text.replace(/feeling_now/g, nowRef).replace(/feeling_feel/g, feelRef)
}

/** 快照不可用时的降级读数只保留轴名，不把百分比塞回提示词。 */
export function stripPercent(text: string): string {
  return text.replace(/\s*\d+%/g, '')
}

/** describe 与运行时共用同一份改名规则，避免两处漂。 */
export function feelingToolDecls(): Array<Omit<ToolDef, 'handler'>> {
  return feelingToolSpecs().map((spec) => ({
    ...spec,
    name: TOOL_NAMES[spec.name] ?? `humanlike_${spec.name}`,
  })) as Array<Omit<ToolDef, 'handler'>>
}

export interface FeelingPulseBridge {
  shiftMood(mood: string, reason: string, intensity?: number, decayMinutes?: number): void
}

interface AxisSnapshot {
  k: string
  n: string
  v: number
  base: number
  dev: number
  word: string
  layer: 'emotion' | 'mood'
  half: number
  negative: boolean
}

interface PanelSnapshot {
  t: number
  tone: { word: string; hint: string }
  axes: AxisSnapshot[]
  pad: { valence: number; arousal: number; dominance: number }
  mix: string
  notes?: Array<{ at: string; why: string }>
  note?: { ago: number; why: string } | null
  rum?: { on: boolean; why: string }
  hist?: Array<[number, number, number]>
}

/** 语气词 → pulse 单槽。词汇全部落在 life TONE_OF 已有的键上。 */
export const TONE_TO_PULSE: Readonly<Record<string, string>> = {
  开心: '开心',
  舒服: '开心',
  轻松: '开心',
  有点来劲: '有点来劲',
  烦躁: '有点烦',
  烦闷: '有点烦',
  心慌: '有点焦虑',
  郁闷: '莫名有点丧',
  有点烦闷: '莫名有点丧',
  懒散: '懒洋洋的',
}

/** 语气词 → life 语气行的心情词（life 按前缀匹配 TONE_OF，匹配不到会走兜底）。 */
export const TONE_TO_LIFE: Readonly<Record<string, string>> = {
  开心: '开心',
  舒服: '心情不错',
  轻松: '挺放松的',
  有点来劲: '有点来劲',
  懒散: '懒洋洋的',
  烦躁: '有点烦',
  烦闷: '有点烦',
  心慌: '有点焦虑',
  郁闷: '莫名有点丧',
  有点烦闷: '懒洋洋的',
}

const POSITIVE_WORDS = new Set(['开心', '舒服', '轻松', '有点来劲'])
const NEGATIVE_WORDS = new Set(['烦躁', '烦闷', '心慌', '郁闷', '有点烦闷'])
const LIFE_TONE_THROTTLE_MS = 5 * 60_000
const REFRESH_INTERVAL_MS = 60_000

function tonePolarity(word: string | null): 'pos' | 'neg' | 'neu' {
  if (!word) return 'neu'
  if (POSITIVE_WORDS.has(word)) return 'pos'
  if (NEGATIVE_WORDS.has(word)) return 'neg'
  return 'neu'
}

const NEGATIVE_AXES = new Set(['fear', 'sadness', 'disgust', 'anger'])
const SNAPSHOT_TTL_MS = 5_000

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export interface FeelingModuleOptions {
  cfg: FeelingModuleConfig
  dataDir: string
  pulse?: FeelingPulseBridge
  /** 账号 → 称呼；由父 World 从 affinity 取，取不到就显示账号。 */
  personName?: (id: string) => string
}

export interface FeelingBridgeStatus {
  promptMode: string
  tone: string
  pulseLabel: string | null
  lifeTone: string | null
  energyPoints: number
  affinityWeight: number
  rhythmFactor: number
  lowMood: boolean
  rumination: boolean
  enabled: Record<string, boolean>
}

export class FeelingModule implements World {
  readonly id = 'feeling'
  private inner: FeelingWorld
  private host: WorldHost | null = null
  private readonly cfg: FeelingModuleConfig
  private readonly dataDir: string
  private readonly file: string
  private readonly affectFile: string
  private readonly personName?: (id: string) => string
  private readonly pulse?: FeelingPulseBridge
  private readonly links: FeelingLinkLog
  private affect: AffectBook
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private syncTail: Promise<void> = Promise.resolve()
  private lastInboundText = ''
  private lastAppraisal: Appraisal | null = null
  private lastRegulation: Regulation | null = null
  private lastRegulationKey = ''
  private lastAutoAppraiseAt = 0
  private lastTone = ''
  private lastLifeToneOut: string | null = null
  private lastLifeToneSourceWord = ''
  private lastLifeToneAt = 0
  private lastBridgeAt = 0
  private lastBridgeLabel = ''
  private snapCache: { at: number; snap: PanelSnapshot | null } | null = null
  private refreshTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: FeelingModuleOptions) {
    this.cfg = options.cfg
    this.dataDir = options.dataDir
    this.file = join(options.dataDir, 'feeling.json')
    this.affectFile = join(options.dataDir, 'feeling-affect.json')
    this.personName = options.personName
    this.pulse = options.pulse
    assertFeelingConfig(options.cfg)
    this.links = new FeelingLinkLog(join(options.dataDir, 'feeling-links.json'))
    this.affect = new AffectBook(this.affectFile, { halfLifeDays: options.cfg.affectHalfLifeDays })
    this.inner = this.createInner()
  }

  private createInner(): FeelingWorld {
    return new FeelingWorld({ cfg: innerConfigOf(this.cfg), dataDir: this.dataDir })
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  tools(): ToolDef[] {
    return this.inner.tools().map((tool) => {
      const name = TOOL_NAMES[tool.name] ?? `humanlike_${tool.name}`
      if (tool.name !== 'feeling_feel') return { ...tool, name }
      // 模型直接调工具时也要走桥接，否则只有 studio / affinity 两条路会同步 pulse。
      return {
        ...tool,
        name,
        handler: async (args, context) => {
          const result = await tool.handler(args, context)
          this.links.push('model→feeling', this.describeChanges(args, '她自己拨的'))
          await this.bridgeToPulse()
          return result
        },
      }
    })
  }

  async envPromptVars(): Promise<Record<string, string>> {
    const snap = await this.snapshot()
    if (snap?.tone?.word) this.lastTone = snap.tone.word
    const bars = snap
      ? this.barsOf(snap)
      : stripPercent(String(this.inner.envPromptVars()['feeling.bars'] ?? ''))

    const pad = snap?.pad ?? { valence: 0, arousal: 0, dominance: 0 }
    const top = snap?.axes?.length ? [...snap.axes].sort((a, b) => b.dev - a.dev)[0] : null
    let regulationLine = ''
    if (this.cfg.regulationOn) {
      const regulation = regulate({
        pad,
        rumination: !!snap?.rum?.on,
        top: top ? { key: top.k, label: top.n, dev: top.dev } : null,
      })
      this.lastRegulation = regulation
      if (regulation.strategy !== 'none') {
        regulationLine = regulation.promptLine
        const key = `${regulation.strategy}:${Math.round(regulation.intensity * 10)}`
        if (key !== this.lastRegulationKey) {
          this.lastRegulationKey = key
          this.affect.logRegulation(regulation)
          this.affect.save()
        }
      }
    }

    const personId = this.affect.lastPersonId()
    const personLine = this.cfg.personAffectOn && personId
      ? this.affect.renderPerson(personId, this.personName?.(personId) || personId)
      : ''
    const recallLine = this.cfg.memoryCouplingOn
      ? this.affect.renderRecall(this.affect.recall({
          valence: pad.valence,
          arousal: pad.arousal,
          ...(personId ? { personId } : {}),
          query: this.lastInboundText,
          k: 2,
        }))
      : ''

    return {
      'feeling.tone': snap?.tone ? `${snap.tone.word}${snap.tone.hint ? `：${snap.tone.hint}` : ''}` : '',
      'feeling.bars': bars,
      'feeling.mix': snap?.mix ?? '',
      'feeling.regulation': regulationLine,
      'feeling.person': personLine,
      'feeling.recall': recallLine,
    }
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    // 独立面板留给 M3；v1 的数据走 studio 的 overview。
    return {}
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host
    await this.inner.start(host)
    if (!this.affect.cursor()) {
      try {
        const latest = await Promise.resolve(host.store.latestCursor())
        if (Number.isSafeInteger(latest) && latest > 0) {
          this.affect.setCursor(latest)
          this.affect.save()
        }
      } catch { /* 事件库暂不可用就从 0 起 */ }
    }
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        void this.refreshBridge().catch(() => undefined)
      }, REFRESH_INTERVAL_MS)
      this.refreshTimer.unref?.()
    }
  }

  /** 每轮结束顺手看一眼新消息：只做本地情绪统计，不调模型。 */
  onTurnEnded(): void {
    if (this.syncTimer) return
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      void this.syncInbound()
    }, 10_000)
    this.syncTimer.unref?.()
  }

  /** 读事件库里的真人入站消息，更新按人分账与情绪记忆；可被面板/测试直接调用。 */
  async syncInbound(): Promise<{ processed: number; people: number }> {
    const run = this.syncTail.then(() => this.doSyncInbound())
    this.syncTail = run.then(() => undefined, () => undefined)
    return run
  }

  private async doSyncInbound(): Promise<{ processed: number; people: number }> {
    const host = this.host
    if (!host || !this.cfg.personAffectOn) return { processed: 0, people: 0 }
    let latest = 0
    try { latest = await Promise.resolve(host.store.latestCursor()) } catch { return { processed: 0, people: 0 } }
    const from = this.affect.cursor() + 1
    if (!Number.isSafeInteger(latest) || latest < from) return { processed: 0, people: 0 }
    const events = await Promise.resolve(host.store.range({ fromCursor: from, toCursor: latest }))
    let processed = 0
    for (const event of [...events].sort((a, b) => a.cursor - b.cursor).slice(0, 2000)) {
      processed += 1
      try { await this.observeEvent(event as unknown as Record<string, unknown>) } catch { /* 单条失败不挡游标 */ }
    }
    this.affect.setCursor(latest)
    this.affect.save()
    return { processed, people: this.affect.people().length }
  }

  private async observeEvent(event: Record<string, unknown>): Promise<void> {
    const type = String(event.type ?? '')
    if (type !== 'message' && !type.endsWith('.message')) return
    if (event.origin !== 'external' || event.ephemeral === true) return
    if (event.contextDelivery !== undefined && event.contextDelivery !== 'deliver') return
    const at = Date.parse(String(event.ts ?? ''))
    if (!Number.isFinite(at)) return
    const meta = event.meta && typeof event.meta === 'object' ? event.meta as Record<string, unknown> : {}
    const sender = meta.sender && typeof meta.sender === 'object' ? meta.sender as Record<string, unknown> : {}
    const personId = String(sender.openid ?? meta.sender_id ?? meta.user_id ?? event.senderKey ?? '').slice(0, 80)
    if (!personId) return
    const text = stripChatNoise(String(event.text ?? ''))
    if (!text) return
    this.lastInboundText = text
    const name = this.personName?.(personId) || personId
    const appraisal = this.cfg.appraisalOn
      ? appraise({ text, about: personId, personName: name, sensitivity: this.cfg.appraisalSensitivity })
      : null
    if (appraisal) {
      this.lastAppraisal = appraisal
      this.affect.addMemory({ text, appraisal, personId })
    }
    const sentiment = appraisal?.pleasantness ?? 0
    this.affect.observe({ personId, sentiment, intensity: Math.abs(sentiment), why: text.slice(0, 60) })

    // 自动拨轴默认关：强情绪、且距上次至少 2 分钟，才走一次自己的 feel 管线。
    if (this.cfg.autoAppraise && appraisal && Math.abs(appraisal.pleasantness) >= 0.5
      && Object.keys(appraisal.axes).length && Date.now() - this.lastAutoAppraiseAt >= 120_000) {
      this.lastAutoAppraiseAt = Date.now()
      this.links.push('appraisal→feeling', `${name}：${appraisal.label} → ${this.describeChanges({ changes: appraisal.axes }, '')}`)
      await this.feel({ changes: appraisal.axes, why: `${appraisal.label}：${text.slice(0, 40)}` }, 'appraisal→feeling')
    }
  }

  async stop(): Promise<void> {
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null }
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
    try {
      await this.syncTail
      await this.inner.stop()
    } finally {
      this.affect.save()
      this.links.flush()
      this.host = null
    }
  }

  // ── 供父 World 使用 ──────────────────────────────────────────────────────

  /** 最近一次读到的语气词，供同步场景（life.moodOverride 等）使用。 */
  currentTone(): string {
    return this.lastTone
  }

  /** 强制刷新一次快照（父 World 在拼前缀前调用，保证同步读数是新的）。 */
  async refreshBridge(): Promise<void> {
    const snap = await this.snapshot(true)
    if (snap?.tone?.word) this.lastTone = snap.tone.word
  }

  /** 给外部写联动日志（world.ts 在各注入点发现读数变化时调用）。 */
  logLink(kind: FeelingLinkKind, detail: string): void {
    this.links.push(kind, detail)
  }

  /** 给 life 语气行用：此刻语气能映射到 life 的心情词就给（同极性 5 分钟内节流，减少前缀缓存失效），平常/映射不到就交回 pulse。 */
  lifeTone(): string | null {
    if (!this.cfg.lifeBridge) return null
    const word = this.cachedSnap()?.tone?.word ?? this.lastTone
    if (!word || word === '平常') {
      this.lastLifeToneOut = null
      this.lastLifeToneSourceWord = word || ''
      return null
    }
    const next = TONE_TO_LIFE[word] ?? null
    if (!next) return null
    const now = Date.now()
    if (
      this.lastLifeToneOut
      && next !== this.lastLifeToneOut
      && tonePolarity(word) === tonePolarity(this.lastLifeToneSourceWord)
      && now - this.lastLifeToneAt < LIFE_TONE_THROTTLE_MS
    ) {
      return this.lastLifeToneOut
    }
    this.lastLifeToneOut = next
    this.lastLifeToneSourceWord = word
    this.lastLifeToneAt = now
    return next
  }

  /** 情绪对精力条的修正点数（同步读缓存；缓存太旧就当没影响）。 */
  energyPointsCached(): number {
    if (!this.cfg.energyBridge) return 0
    const snap = this.cachedSnap()
    return snap ? this.energyPointsOf(snap) : 0
  }

  /** 情绪对交情加减分的倍率（同步读缓存）。 */
  affinityWeightCached(delta: number): number {
    if (!this.cfg.affinityBias) return 1
    const snap = this.cachedSnap()
    return snap ? this.weightOf(snap, delta) : 1
  }

  /** 节律闸门系数（同步读缓存）。 */
  rhythmCached(): { factor: number; lowMood: boolean; rumination: boolean } {
    const snap = this.cachedSnap()
    const state = this.rhythmOf(snap)
    return { factor: this.cfg.rhythmBridge ? state.factor : 1, lowMood: state.lowMood, rumination: state.rumination }
  }

  /** 情绪对精力条的修正点数：心慌/生气这类高唤醒负面掉电，松快踏实回电。 */
  async energyBias(): Promise<{ points: number; reason: string }> {
    if (!this.cfg.energyBridge) return { points: 0, reason: '' }
    const snap = await this.snapshot()
    if (!snap) return { points: 0, reason: '' }
    const points = this.energyPointsOf(snap)
    const reason = points === 0
      ? ''
      : points < 0
        ? `${snap.tone.word}${snap.rum?.on ? '＋还在反刍' : ''}：精力 ${points} 点`
        : `${snap.tone.word}：精力 +${points} 点`
    return { points, reason }
  }

  /** 情绪对交情加减分的倍率：同向放大（高兴时好话更入心、低落时刺更扎），反向收敛。 */
  async affinityWeight(delta: number): Promise<number> {
    if (!this.cfg.affinityBias) return 1
    const snap = await this.snapshot()
    return snap ? this.weightOf(snap, delta) : 1
  }

  /** 节律闸门系数：难过/厌恶明显偏高或正在反刍时，把主动推送压低。 */
  async rhythmFactor(): Promise<{ factor: number; lowMood: boolean; rumination: boolean; why: string }> {
    const snap = await this.snapshot()
    const state = this.rhythmOf(snap)
    if (!this.cfg.rhythmBridge) return { ...state, factor: 1, why: '' }
    const why = state.factor >= 1 || !snap
      ? ''
      : `${snap.tone.word}${state.rumination ? '＋还在反刍' : ''}：主动推送 ×${round2(state.factor)}`
    return { ...state, why }
  }

  /** 汇总当前联动状态，养成台直接展示。 */
  async bridgeStatus(): Promise<FeelingBridgeStatus> {
    const snap = await this.snapshot()
    const word = snap?.tone?.word ?? this.lastTone
    const energy = await this.energyBias()
    const rhythm = await this.rhythmFactor()
    return {
      promptMode: this.cfg.promptMode,
      tone: word,
      pulseLabel: word ? (TONE_TO_PULSE[word] ?? null) : null,
      lifeTone: this.lifeTone(),
      energyPoints: energy.points,
      affinityWeight: round2(await this.affinityWeight(1)),
      rhythmFactor: round2(rhythm.factor),
      lowMood: rhythm.lowMood,
      rumination: rhythm.rumination,
      enabled: {
        bridgePulse: this.cfg.bridgePulse,
        affinityBridge: this.cfg.affinityBridge,
        lifeBridge: this.cfg.lifeBridge,
        energyBridge: this.cfg.energyBridge,
        affinityBias: this.cfg.affinityBias,
        personEmotionBridge: this.cfg.personEmotionBridge,
        rhythmBridge: this.cfg.rhythmBridge,
      },
    }
  }

  /** 把 affinity 的明显加减分拨到两条轴上；不写 why，避免系统生成的原因污染她的账本。 */
  async feelFromAffinity(delta: number, _reason: string): Promise<void> {
    if (!this.cfg.affinityBridge || !Number.isFinite(delta) || delta === 0) return
    const magnitude = Math.min(0.5, Math.max(0.2, Math.abs(delta) / 6))
    const changes = delta > 0
      ? { joy: magnitude, trust: Math.round((magnitude / 2) * 100) / 100 }
      : { anger: magnitude, sadness: Math.round((magnitude / 2) * 100) / 100 }
    this.links.push('affinity→feeling', `交情 ${delta > 0 ? '+' : ''}${round2(delta)} → ${this.describeChanges({ changes }, '')}`)
    await this.feel({ changes }, 'affinity→feeling')
  }

  /** 某人的情绪余波（开心/不快）也拨她一下；最亲近的人权重更高。 */
  async feelFromPersonEmotion(input: { kind: 'happy' | 'upset'; intensity: number; favored: boolean; who?: string }): Promise<void> {
    if (!this.cfg.personEmotionBridge) return
    const level = clamp(Number(input.intensity) || 1, 1, 5)
    const base = clamp(0.1 + 0.08 * level, 0.12, 0.5)
    const magnitude = clamp(base * (input.favored ? 1.5 : 1), 0.12, 0.6)
    const changes = input.kind === 'happy'
      ? { joy: magnitude, trust: round2(magnitude / 2) }
      : { sadness: magnitude, anger: round2(magnitude / 2) }
    const who = input.who ? `${input.who}${input.favored ? '（最亲近）' : ''}` : (input.favored ? '最亲近的人' : '某人')
    this.links.push('emotion→feeling', `${who}${input.kind === 'happy' ? '让她开心' : '让她不快'}（强度 ${level}）→ ${this.describeChanges({ changes }, '')}`)
    await this.feel({ changes }, 'emotion→feeling')
  }

  async studioSnapshot(): Promise<Record<string, unknown> | null> {
    const snap = await this.snapshot(true)
    if (!snap) return null
    return {
      tone: snap.tone,
      axes: snap.axes.map((axis) => ({
        k: axis.k,
        n: axis.n,
        v: axis.v,
        base: axis.base,
        dev: axis.dev,
        word: axis.word,
        layer: axis.layer,
        negative: axis.negative,
      })),
      pad: snap.pad,
      mix: snap.mix,
      notes: (snap.notes ?? []).slice(-5),
      rum: snap.rum ?? null,
      hist: (snap.hist ?? []).slice(-96).map((row) => [row[0], round2(row[1]), round2(row[2])]),
      links: this.links.recent(20),
      bridge: await this.bridgeStatus(),
      appraisal: this.lastAppraisal
        ? {
            label: this.lastAppraisal.label,
            agency: this.lastAppraisal.agency,
            pleasantness: this.lastAppraisal.pleasantness,
            novelty: this.lastAppraisal.novelty,
            coping: this.lastAppraisal.coping,
            norm: this.lastAppraisal.norm,
            confidence: this.lastAppraisal.confidence,
          }
        : null,
      regulation: this.lastRegulation && this.lastRegulation.strategy !== 'none'
        ? { strategy: this.lastRegulation.strategy, label: this.lastRegulation.label, intensity: this.lastRegulation.intensity, line: this.lastRegulation.promptLine }
        : null,
      people: this.affect.people().slice(0, 12).map((person) => ({
        id: person.id,
        name: this.personName?.(person.id) || person.id,
        valence: round2(person.valence),
        trust: round2(person.trust),
        irritation: round2(person.irritation),
        comfort: round2(person.comfort),
        samples: person.samples,
        why: person.lastWhy,
      })),
      recall: this.affect.recall({
        valence: snap.pad.valence,
        arousal: snap.pad.arousal,
        personId: this.affect.lastPersonId() || undefined,
        query: this.lastInboundText,
        k: 3,
      }).map((note) => ({ at: note.at, label: note.label, text: note.text })),
    }
  }

  /** 养成台用：最近联动日志。 */
  recentLinks(n = 20): FeelingLinkEntry[] {
    return this.links.recent(n)
  }

  clearLinks(): void {
    this.links.clear()
  }

  async readNow(): Promise<string> {
    return this.callTool('feeling_now', {})
  }

  async feel(args: Record<string, unknown>, source: FeelingLinkKind = 'studio→feeling'): Promise<string> {
    const text = await this.callTool('feeling_feel', args)
    if (source !== 'model→feeling' && source !== 'affinity→feeling' && source !== 'emotion→feeling') {
      this.links.push(source, this.describeChanges(args, typeof args.why === 'string' ? args.why : ''))
    }
    await this.bridgeToPulse()
    return text
  }

  /** 备份导入：先让旧实例把 300ms 防抖缓冲落盘，再写新文件并重建，避免旧写覆盖新数据。 */
  async importState(content: unknown): Promise<void> {
    await this.inner.stop()
    try {
      writeJsonAtomic(this.file, content, 1)
    } finally {
      this.inner = this.createInner()
      if (this.host) await this.inner.start(this.host)
      this.snapCache = null
    }
  }

  /** 联动日志单独导入（备份里带的话）。 */
  importLinks(content: unknown): void {
    if (!content || typeof content !== 'object') return
    writeJsonAtomic(join(this.dataDir, 'feeling-links.json'), content, 1)
    this.links.reload()
  }

  /** 备份导出前把 affect 的缓冲落盘。 */
  flushPending(): void {
    this.affect.save()
  }

  /** 备份恢复后重读 affect 文件。 */
  reload(): void {
    this.affect.reload()
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  /** 缓存里的快照；超过 5 分钟就当没有（宁可不给影响，也不给过期读数）。 */
  private cachedSnap(): PanelSnapshot | null {
    const cache = this.snapCache
    if (!cache?.snap) return null
    return Date.now() - cache.at <= 5 * 60_000 ? cache.snap : null
  }

  /** 精力修正：高唤醒负面掉电，低唤醒正面回电，反刍再扣一点。 */
  private energyPointsOf(snap: PanelSnapshot): number {
    const { valence, arousal } = snap.pad
    const drain = Math.max(0, arousal) * Math.max(0, -valence)
    const charge = Math.max(0, -arousal) * Math.max(0, valence)
    let points = Math.round(-12 * drain + 8 * charge)
    if (snap.rum?.on) points -= 4
    return clamp(points, -12, 8)
  }

  /** 交情倍率：情绪与事件同向放大、反向收敛。 */
  private weightOf(snap: PanelSnapshot, delta: number): number {
    const valence = clamp(snap.pad.valence, -1, 1)
    const same = delta >= 0 ? Math.max(0, valence) : Math.max(0, -valence)
    const opposite = delta >= 0 ? Math.max(0, -valence) : Math.max(0, valence)
    return clamp(1 + 0.25 * same - 0.2 * opposite, 0.8, 1.25)
  }

  /** 节律系数：负面轴偏得越多压得越狠，反刍至少按一半算。 */
  private rhythmOf(snap: PanelSnapshot | null): { factor: number; lowMood: boolean; rumination: boolean } {
    if (!snap) return { factor: 1, lowMood: false, rumination: false }
    const worst = snap.axes
      .filter((axis) => NEGATIVE_AXES.has(axis.k))
      .reduce((max, axis) => Math.max(max, axis.dev), 0)
    const rumination = !!snap.rum?.on
    const lowMood = worst >= 0.25
    const intensity = Math.max(clamp(worst / 0.6, 0, 1), rumination ? 0.5 : 0)
    return { factor: clamp(1 - 0.65 * intensity, 0.35, 1), lowMood, rumination }
  }

  private describeChanges(args: Record<string, unknown>, why: string): string {
    const raw = args?.changes
    const parts: string[] = []
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const num = Number(value)
        if (!Number.isFinite(num) || num === 0) continue
        parts.push(`${key} ${num > 0 ? '+' : ''}${round2(num)}`)
      }
    }
    const tail = why ? `（${why.slice(0, 40)}）` : ''
    return parts.length ? `${parts.join('、')}${tail}` : `没有轴被动到${tail}`
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const tool = this.inner.tools().find((item) => item.name === name)
    if (!tool) return `[unavailable] 找不到工具 ${name}`
    const result = await tool.handler(args, {} as never)
    this.snapCache = null
    return typeof result === 'string' ? result : JSON.stringify(result)
  }

  private async snapshot(force = false): Promise<PanelSnapshot | null> {
    if (!force && this.snapCache && Date.now() - this.snapCache.at < SNAPSHOT_TTL_MS) return this.snapCache.snap
    let snap: PanelSnapshot | null = null
    try {
      const decl = this.inner.webUi('zh')
      if (decl.invoke) {
        const raw = await decl.invoke('live', 'snapshot', [])
        if (raw && typeof raw === 'object' && Array.isArray((raw as PanelSnapshot).axes)) {
          snap = raw as PanelSnapshot
        }
      }
    } catch (error) {
      this.host?.log.warn(`内在情绪快照读取失败，回退文本读数: ${String(error)}`)
    }
    this.snapCache = { at: Date.now(), snap }
    return snap
  }

  /** 提示词只用等级词，不把百分比塞进模型上下文。 */
  private barsOf(snap: PanelSnapshot): string {
    const floor = Math.max(0.01, Number(this.cfg.promptFloor) || 0.03)
    const active = snap.axes
      .filter((axis) => axis.dev >= floor)
      .sort((a, b) => b.dev - a.dev)
    if (!active.length) return '此刻很平，没什么起伏。'
    const mood = active.filter((axis) => axis.layer === 'mood').slice(0, 2)
    const acute = active.filter((axis) => axis.layer === 'emotion').slice(0, 1)
    return [...mood, ...acute].map((axis) => `${axis.n}${axis.word}`).join('、') + '。'
  }

  /** 语气词 → pulse 单槽。词汇全部落在 life TONE_OF 已有的键上。 */
  private async bridgeToPulse(): Promise<void> {
    if (!this.cfg.bridgePulse || !this.pulse) return
    const snap = await this.snapshot(true)
    if (!snap) return
    if (snap.tone?.word) this.lastTone = snap.tone.word
    const label = TONE_TO_PULSE[snap.tone.word]
    if (!label) return
    const now = Date.now()
    if (label === this.lastBridgeLabel && now - this.lastBridgeAt < 5 * 60_000) return
    const top = [...snap.axes].sort((a, b) => b.dev - a.dev)[0]
    const intensity = Math.max(1, Math.min(5, Math.round(1 + (top?.dev ?? 0) * 4)))
    const decay = Math.max(10, Math.min(720, Math.round((top?.half ?? 90) * 2)))
    this.pulse.shiftMood(label, top ? `${top.n}还没散` : '情绪还没散', intensity, decay)
    this.links.push('feeling→pulse', `语气「${snap.tone.word}」→ 心境「${label}」（强度 ${intensity}，约 ${decay} 分钟）`)
    this.lastBridgeAt = now
    this.lastBridgeLabel = label
  }
}

type FeelingLinkKind = FeelingLinkEntry['kind']
