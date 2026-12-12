import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeChannelKey } from './room.ts'
import { createDebouncedJsonWriter, readJsonSafe, type DebouncedJsonWriter } from './store-util.ts'

export interface RhythmConfig {
  quietFrom: number
  quietTo: number
  dailyPushes: number
  pushGapSec: number
}

export interface RhythmPulseState {
  energyPercent?: number
  positiveMood?: boolean
  anniversaryToday?: boolean
  /** 情绪对主动推送的系数（0.35~1）。<1 时最小间隔按 1/factor 拉长；到点提醒不受影响。 */
  pushFactor?: number
}

export interface RhythmStatus {
  day: string
  pushesToday: number
  dailyLimit: number
  minimumGapSec: number
  quietFrom: number
  quietTo: number
  quietNow: boolean
  lastPushAt: number
  energyPercent: number | null
  resumeCooldownUntil: number
  allowed: boolean
  reason: string
  /** 用户是否说了「先别吵」：置真后所有主动推送立即停。 */
  hushed: boolean
  /** 连续几次推送没人回应；到上限停推，任何用户回合复位。 */
  silences: number
  silenceLimit: number
  /** 有一条推送正等着用户回应。 */
  pending: boolean
  /** 审计日志当前行数（滚动上限）。 */
  auditLines: number
  /** 连续被婉拒几次；每次婉拒让非 urgent 主动推送的最小间隔乘一次退避系数，接受即复位。 */
  declines: number
  /** 当前婉拒退避系数（min(cap, multiplier^declines)）。 */
  backoff: number
}

interface ChannelRhythmBucket {
  hushed?: boolean
  silences?: number
  pendingAt?: number
  declines?: number
}

interface RhythmData {
  version: 1
  day: string
  pushesToday: number
  lastPushAt: number
  lastObservedAt: number
  hushed?: boolean
  silences?: number
  pendingAt?: number
  lastUserTurnAt?: number
  declines?: number
  /** 按归一化渠道键分账的 hush / silences / pendingAt / declines（每日额度仍全局）。 */
  channels?: Record<string, ChannelRhythmBucket>
}

const RESUME_GAP_MS = 30 * 60_000
const RESUME_COOLDOWN_MS = 60_000
/** 推出去多久没人理算一次沉默。 */
export const SILENCE_WINDOW_MS = 10 * 60_000
/** 连续沉默几次后停推；任何用户回合复位。 */
export const SILENCE_LIMIT = 3
/** 审计日志滚动上限；超过后保留后半段。 */
export const AUDIT_MAX_LINES = 500
/** 婉拒退避的底数：每被婉拒一次，非 urgent 最小间隔乘一次（口径同 pausecorner，MIT）。 */
export const DECLINE_MULTIPLIER = 2
/** 婉拒退避封顶系数。 */
export const DECLINE_MULTIPLIER_CAP = 8

/**
 * 纯函数：decline 退避系数 = min(cap, multiplier^declines)，下限 1。
 * 防呆同 pausecorner：multiplier 小于 1 视作 1，declines 负数视作 0。
 */
export function backoffMultiplier(declines: number, multiplier = DECLINE_MULTIPLIER, cap = DECLINE_MULTIPLIER_CAP): number {
  return Math.min(cap, Math.max(1, multiplier) ** Math.max(0, declines))
}

function dayAt(now: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date(now))
}

function hourAt(now: number, timezone: string): number {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hour12: false }).format(new Date(now)))
  return hour % 24
}

export function isQuietTime(now: number, timezone: string, quietFrom: number, quietTo: number): boolean {
  const from = Math.max(0, Math.min(23, Math.trunc(quietFrom)))
  const to = Math.max(0, Math.min(23, Math.trunc(quietTo)))
  if (from === to) return false
  const hour = hourAt(now, timezone)
  return from > to ? hour >= from || hour < to : hour >= from && hour < to
}

/**
 * Shared proactive scheduler for mind, life and clock. It limits outbound events across
 * modules, persists counters, and suppresses one recovery window after long pauses.
 */
export class RhythmScheduler {
  private data: RhythmData = { version: 1, day: '', pushesToday: 0, lastPushAt: 0, lastObservedAt: 0 }
  private readonly writer: DebouncedJsonWriter
  private readonly file: string
  private readonly auditFile: string
  private readonly reservations = new Map<number, number>()
  /** 只需覆盖这次挂载期的延迟回执，不把沿途所有群聊写进节律存档。 */
  private readonly lastContactAt = new Map<string, number>()
  private nextReservation = 1
  private resumeCooldownUntil = 0
  private lastObservedAt = 0
  private lastAuditReason = ''
  private pulseProvider: (() => RhythmPulseState) | null = null

  constructor(private readonly options: {
    dataDir: string
    timezone: string
    config: RhythmConfig
    now?: () => number
    deferInitialWrite?: boolean
    resumeGapMs?: number
    resumeCooldownMs?: number
  }) {
    this.file = join(options.dataDir, 'rhythm.json')
    this.auditFile = join(options.dataDir, 'rhythm-audit.jsonl')
    this.load()
    this.writer = createDebouncedJsonWriter(this.file, 250, 1)
    if (!options.deferInitialWrite) this.observe(this.now())
  }

  private load(): void {
    const raw = readJsonSafe<Partial<RhythmData>>(this.file, () => ({}), 'rhythm.json')
    const now = this.now()
    const day = dayAt(now, this.options.timezone)
    this.data = {
      version: 1,
      day: typeof raw.day === 'string' ? raw.day : day,
      pushesToday: Number.isFinite(raw.pushesToday) ? Math.max(0, Number(raw.pushesToday)) : 0,
      lastPushAt: Number.isFinite(raw.lastPushAt) ? Math.max(0, Number(raw.lastPushAt)) : 0,
      lastObservedAt: Number.isFinite(raw.lastObservedAt) ? Math.max(0, Number(raw.lastObservedAt)) : now,
      hushed: raw.hushed === true,
      silences: Number.isFinite(raw.silences) ? Math.max(0, Math.floor(Number(raw.silences))) : 0,
      pendingAt: Number.isFinite(raw.pendingAt) ? Math.max(0, Number(raw.pendingAt)) : undefined,
      lastUserTurnAt: Number.isFinite(raw.lastUserTurnAt) ? Math.max(0, Number(raw.lastUserTurnAt)) : undefined,
      declines: Number.isFinite(raw.declines) ? Math.max(0, Math.floor(Number(raw.declines))) : 0,
      channels: sanitizeChannels(raw.channels),
    }
    this.lastObservedAt = this.data.lastObservedAt
  }

  private bucketOf(channel?: string): ChannelRhythmBucket | null {
    if (!channel) return null
    const key = canonicalRhythmChannel(channel)
    this.data.channels ??= {}
    let b = this.data.channels[key]
    if (!b) {
      b = {}
      this.data.channels[key] = b
    }
    return b
  }

  /** 备份导入前调用：把当日计数落盘，避免 250ms 缓冲覆盖新文件。 */
  flushPending(): void {
    this.flush()
  }

  /** 备份恢复后重读磁盘；内存里的预约与冷却窗口不清。 */
  reload(): void {
    this.load()
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  setPulseStateProvider(provider: (() => RhythmPulseState) | null): void {
    this.pulseProvider = provider
  }

  naturalShareAllowed(): boolean {
    const state = this.pulseProvider?.()
    return state?.positiveMood === true || state?.anniversaryToday === true
  }

  /** 「先别吵」：传 channel 仅静默该渠道；不传则全局停推。 */
  setHushed(on: boolean, channel?: string): void {
    const b = this.bucketOf(channel)
    if (b) b.hushed = on
    else this.data.hushed = on
    this.writer.schedule(this.data)
    this.audit(on ? 'hush-on' : 'hush-off', false)
  }

  private noteContact(key: string, now: number): void {
    if (now <= (this.lastContactAt.get(key) ?? 0)) return
    this.lastContactAt.delete(key)
    this.lastContactAt.set(key, now)
    if (this.lastContactAt.size > 512) this.lastContactAt.delete(this.lastContactAt.keys().next().value!)
  }

  /** 主动邀请已占用额度。对应的发送获受理时，才在这条会话里开始等回复。 */
  registerAcceptedPush(now: number, channel: string): void {
    if (!Number.isFinite(now) || now <= 0 || !channel?.trim()) return
    const key = canonicalRhythmChannel(channel)
    if (now <= (this.lastContactAt.get(key) ?? 0) || now <= (this.data.channels?.[key]?.pendingAt ?? 0)) return
    this.noteContact(key, now)
    this.bucketOf(channel)!.pendingAt = now
    this.writer.schedule(this.data)
  }

  /** 延迟读到的入站只能回应发生在它之前的预约。 */
  registerUserTurn(now = this.now(), channel?: string): void {
    if (!Number.isFinite(now)) return
    let changed = false
    const reset = (bucket: ChannelRhythmBucket) => {
      if (bucket.pendingAt !== undefined && now < bucket.pendingAt) return
      if (bucket.pendingAt === undefined && !bucket.silences) return
      bucket.pendingAt = undefined
      bucket.silences = 0
      changed = true
    }
    reset(this.data)
    if (channel) {
      const key = canonicalRhythmChannel(channel)
      if (now >= (this.lastContactAt.get(key) ?? 0)) {
        this.noteContact(key, now)
        const b = this.data.channels?.[key]
        if (b) reset(b)
      }
    }
    this.data.lastUserTurnAt = Math.max(now, this.data.lastUserTurnAt ?? 0)
    if (changed) this.writer.schedule(this.data)
  }

  feedbackBackoff(channel?: string): number {
    const bucket = channel ? this.data.channels?.[canonicalRhythmChannel(channel)] : this.data
    return backoffMultiplier(bucket?.declines ?? 0)
  }

  /**
   * 模型回报用户对某条主动提醒的当场回应：接受复位 declines；婉拒 declines+1。
   * 传 channel 时仅影响该渠道退避；不传时更新全局退避。
   */
  registerFeedback(accepted: boolean, channel?: string): void {
    const b = this.bucketOf(channel)
    if (accepted) {
      if (b) b.declines = 0
      else this.data.declines = 0
      this.writer.schedule(this.data)
      this.audit('feedback-accept', true)
      return
    }
    if (b) {
      b.declines = (b.declines ?? 0) + 1
      b.pendingAt = undefined
      b.silences = 0
    } else {
      this.data.declines = (this.data.declines ?? 0) + 1
      this.data.pendingAt = undefined
      this.data.silences = 0
    }
    this.writer.schedule(this.data)
    this.audit('feedback-decline', false)
  }

  /** 审计：只在原因变化时写一行，避免每个 tick 都刷屏；滚动上限 500 行。 */
  private audit(reason: string, allowed: boolean): void {
    if (reason === this.lastAuditReason) return
    this.lastAuditReason = reason
    try {
      const lines = existsSync(this.auditFile)
        ? readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean)
        : []
      lines.push(JSON.stringify({ ts: new Date(this.now()).toISOString(), kind: 'gate', reason, allowed }))
      const kept = lines.length > AUDIT_MAX_LINES ? lines.slice(-Math.floor(AUDIT_MAX_LINES / 2)) : lines
      writeFileSync(this.auditFile, `${kept.join('\n')}\n`)
    } catch {
      // 审计是尽力而为；写不进去不影响主流程。
    }
  }

  private auditLineCount(): number {
    try {
      return existsSync(this.auditFile) ? readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean).length : 0
    } catch {
      return 0
    }
  }

  /**
   * 读审计日志尾部 n 行（默认 12），按时间正序返回。只读，无写副作用（与 status() 的 peek 纪律一致）。
   * 坏行跳过；字段缺失给安全缺省（ts 空串、reason 原样、allowed 布尔）。文件不存在返回 []。
   */
  auditTail(n = 12): Array<{ ts: string; reason: string; allowed: boolean }> {
    try {
      if (!existsSync(this.auditFile) || n <= 0) return []
      const lines = readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean)
      const out: Array<{ ts: string; reason: string; allowed: boolean }> = []
      for (const line of lines.slice(-n)) {
        try {
          const raw = JSON.parse(line) as Record<string, unknown> | null
          if (!raw || typeof raw !== 'object') continue
          out.push({
            ts: typeof raw.ts === 'string' ? raw.ts : '',
            reason: typeof raw.reason === 'string' ? raw.reason : '',
            allowed: typeof raw.allowed === 'boolean' ? raw.allowed : false,
          })
        } catch {
          // 坏行（截断/非 JSON）直接跳过，不影响其余读数。
        }
      }
      return out
    } catch {
      return []
    }
  }

  /** 清空闸门日志（面板「清空日志」按钮用）。清后复位去重锚点，下一条闸门决策即记新行。 */
  clearAudit(): void {
    try {
      writeFileSync(this.auditFile, '')
      this.lastAuditReason = ''
    } catch {
      // 尽力而为；清不掉不炸面板。
    }
  }

  /** 预览跨天和休眠只看此刻的结果，不把一次面板查询记作运行。 */
  private projection(now: number) {
    const resumed = this.lastObservedAt > 0 && now - this.lastObservedAt > (this.options.resumeGapMs ?? RESUME_GAP_MS)
    const day = dayAt(now, this.options.timezone)
    return {
      resumed, day,
      pushesToday: day === this.data.day ? this.data.pushesToday : 0,
      lastPushAt: day === this.data.day ? this.data.lastPushAt : 0,
      resumeCooldownUntil: resumed
        ? Math.max(this.resumeCooldownUntil, now + (this.options.resumeCooldownMs ?? RESUME_COOLDOWN_MS))
        : this.resumeCooldownUntil,
    }
  }

  /** Returns true once a long sleep/restart is detected; timestamps are advanced, no event is emitted. */
  observe(now = this.now()): boolean {
    const projected = this.projection(now)
    this.lastObservedAt = now
    this.data.lastObservedAt = now
    this.resumeCooldownUntil = projected.resumeCooldownUntil
    this.data.day = projected.day
    this.data.pushesToday = projected.pushesToday
    this.data.lastPushAt = projected.lastPushAt
    this.writer.schedule(this.data)
    return projected.resumed
  }

  private gate(now: number, urgent: boolean, naturalShare: boolean, peek?: ReturnType<RhythmScheduler['projection']>, channel?: string): { allowed: boolean; reason: string; energyPercent: number | null } {
    const resumed = peek ? peek.resumed : this.observe(now)
    const counters = peek ?? this.data
    const energy = this.pulseProvider?.().energyPercent
    const energyPercent = Number.isFinite(energy) ? Number(energy) : null
    const ch = channel ? this.data.channels?.[canonicalRhythmChannel(channel)] : undefined
    // peek（status 用）只答「现在为什么不推」，不记沉默、不写审计——查询不许有写副作用。
    const block = (reason: string) => {
      if (!peek) this.audit(reason, false)
      return { allowed: false, reason, energyPercent }
    }
    if (this.data.hushed || ch?.hushed) return block('hushed')
    if (resumed || now < this.resumeCooldownUntil) return block('resume-cooldown')
    if (isQuietTime(now, this.options.timezone, this.options.config.quietFrom, this.options.config.quietTo)) {
      return block('quiet-hours')
    }
    const dailyLimit = Math.max(0, this.options.config.dailyPushes)
    if (dailyLimit > 0 && counters.pushesToday + this.reservations.size >= dailyLimit) {
      return block('daily-limit')
    }
    const pendingAt = channel ? ch?.pendingAt : this.data.pendingAt
    const silences = channel ? (ch?.silences ?? 0) : (this.data.silences ?? 0)
    if (!urgent && pendingAt !== undefined) {
      if (now - pendingAt >= SILENCE_WINDOW_MS) {
        if (peek) {
          if (silences + 1 >= SILENCE_LIMIT) return block('silence-decay')
        } else {
          if (channel) {
            const b = this.bucketOf(channel)!
            b.silences = (b.silences ?? 0) + 1
            b.pendingAt = undefined
          } else {
            this.data.silences = (this.data.silences ?? 0) + 1
            this.data.pendingAt = undefined
          }
          this.writer.schedule(this.data)
          this.audit('silence', false)
        }
      } else {
        return block('pending-response')
      }
    }
    const silencesAfter = channel ? (this.data.channels?.[canonicalRhythmChannel(channel)]?.silences ?? 0) : (this.data.silences ?? 0)
    if (!urgent && silencesAfter >= SILENCE_LIMIT) return block('silence-decay')
    const pulse = this.pulseProvider?.() ?? {}
    if (!urgent && energyPercent !== null && energyPercent < 25 && !pulse.positiveMood && !pulse.anniversaryToday) {
      return block('low-energy')
    }
    const baseGap = Math.max(0, this.options.config.pushGapSec) * 1000
    const multiplier = !urgent && !naturalShare && energyPercent !== null && energyPercent < 45 ? 2 : 1
    // 情绪低落时把间隔拉长（factor 0.35 ≈ 间隔 ×2.9），到点提醒不受影响。
    const moodFactor = urgent ? 1 : Math.max(0.35, Math.min(1, Number(pulse.pushFactor ?? 1) || 1))
    // 婉拒退避：连续被婉拒后拉长间隔（×2 封顶 ×8），urgent 直通不受影响；daily-limit 不乘。
    const declines = channel ? (ch?.declines ?? 0) : (this.data.declines ?? 0)
    const declineFactor = urgent ? 1 : backoffMultiplier(declines)
    const minGap = baseGap * multiplier * declineFactor / moodFactor
    const latestReservation = Math.max(0, ...this.reservations.values())
    const previous = Math.max(counters.lastPushAt, latestReservation)
    if (minGap > 0 && previous > 0 && now - previous < minGap) return block('minimum-gap')
    if (!peek) this.audit('allowed', true)
    return { allowed: true, reason: 'allowed', energyPercent }
  }

  reserve(options: { now?: number; urgent?: boolean; naturalShare?: boolean; channel?: string; expectReply?: boolean } = {}): { allowed: boolean; reason: string; commit: () => void; cancel: () => void } {
    const now = options.now ?? this.now()
    const urgent = options.urgent === true
    const naturalShare = options.naturalShare === true
    const channel = options.channel
    const expectReply = options.expectReply !== false
    const result = this.gate(now, urgent, naturalShare, undefined, channel)
    if (!result.allowed) return { ...result, commit() {}, cancel() {} }
    const id = this.nextReservation++
    this.reservations.set(id, now)
    let completed = false
    return {
      ...result,
      commit: () => {
        if (completed) return
        completed = true
        this.reservations.delete(id)
        this.data.pushesToday += 1
        this.data.lastPushAt = Math.max(this.data.lastPushAt, now)
        // 自己的空闲时间也消耗额度和间隔，但没人收到邀请，无需等用户回应。
        if (expectReply) {
          const bucket = this.bucketOf(channel) ?? this.data
          bucket.pendingAt = now
        }
        this.writer.schedule(this.data)
      },
      cancel: () => {
        if (completed) return
        completed = true
        this.reservations.delete(id)
      },
    }
  }

  status(now = this.now()): RhythmStatus {
    const projected = this.projection(now)
    const result = this.gate(now, false, false, projected)
    return {
      day: projected.day,
      pushesToday: projected.pushesToday,
      dailyLimit: Math.max(0, this.options.config.dailyPushes),
      minimumGapSec: Math.max(0, this.options.config.pushGapSec),
      quietFrom: this.options.config.quietFrom,
      quietTo: this.options.config.quietTo,
      quietNow: isQuietTime(now, this.options.timezone, this.options.config.quietFrom, this.options.config.quietTo),
      lastPushAt: projected.lastPushAt,
      energyPercent: result.energyPercent,
      resumeCooldownUntil: projected.resumeCooldownUntil,
      allowed: result.allowed,
      reason: result.reason,
      hushed: this.data.hushed === true,
      silences: this.data.silences ?? 0,
      silenceLimit: SILENCE_LIMIT,
      pending: this.data.pendingAt !== undefined,
      auditLines: this.auditLineCount(),
      declines: this.data.declines ?? 0,
      backoff: backoffMultiplier(this.data.declines ?? 0),
    }
  }

  flush(): void { this.writer.flush() }
}

function sanitizeChannels(raw: unknown): Record<string, ChannelRhythmBucket> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, ChannelRhythmBucket> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const rec = v as Record<string, unknown>
    const key = canonicalRhythmChannel(k)
    const bucket: ChannelRhythmBucket = {}
    if (rec.hushed === true) bucket.hushed = true
    if (Number.isFinite(rec.silences) && Number(rec.silences) > 0) bucket.silences = Math.floor(Number(rec.silences))
    if (Number.isFinite(rec.pendingAt) && Number(rec.pendingAt) > 0) bucket.pendingAt = Number(rec.pendingAt)
    if (Number.isFinite(rec.declines) && Number(rec.declines) > 0) bucket.declines = Math.floor(Number(rec.declines))
    if (Object.keys(bucket).length) out[key] = bucket
  }
  return out
}

/** 统一私聊/群聊渠道键：纯账号与 qq:c2c:<id>/qq:private:<id> 全部归一到 dm:<id>，消除 life.reach 与 onEvent 键错位。 */
export function canonicalRhythmChannel(raw: string): string {
  const norm = normalizeChannelKey(raw)
  if (!norm || norm === 'default') return 'default'
  if (/(?:^|:)(?:group|channel|guild|room):/.test(norm)) return norm
  const dmMatch = norm.match(/(?:^|:)(?:c2c|private|dm|dms|user):([^:]+)$/)
  if (dmMatch?.[1]) return `dm:${dmMatch[1]}`
  if (!norm.includes(':')) return `dm:${norm}`
  return norm
}
