import { join } from 'node:path'
import { createDebouncedJsonWriter, readJsonSafe, type DebouncedJsonWriter } from './store-util.ts'

export const TOPIC_REPEAT_MS = 6 * 3600_000
const CLOSURE_IDLE_MS = 20 * 60_000
const TIDY_INTERVAL_MS = 7 * 24 * 3600_000
const CLOSING_RE = /(?:晚安|拜拜|bye+|先这样|回头聊|明天见|睡了|先睡了|下线|溜了|吃饭去了|先忙了)/i

export interface AgencyIdea {
  id: string
  topic: string
  why?: string
  createdAt: number
  expiresAt: number
}

export interface SharePocketItem {
  id: string
  topic: string
  content: string
  target?: string
  createdAt: number
  expiresAt: number
}

export interface ClosureState {
  lastAt: number
  turns: number
  closedAt: number
  reason?: 'explicit-farewell' | 'idle'
}

interface AgencyData {
  version: 1
  ideas: AgencyIdea[]
  pocket: SharePocketItem[]
  recentTopics: Array<{ key: string; topic: string; at: number }>
  topicWeights?: Record<string, number>
  lastSharedTopic?: { topic: string; at: number }
  lastTidyAt?: number
  closure: Record<string, ClosureState>
}

/** 归一化话题键：去空白与标点取前 16 字，用于 6 小时同话题防复读。 */
export function topicKey(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 16)
}

/** 自主性引擎：念头孵化器 + 待分享口袋 + 6 小时防复读 + 对话收尾消化。 */
export class AgencyEngine {
  private readonly file: string
  private readonly writer: DebouncedJsonWriter
  private data: AgencyData = { version: 1, ideas: [], pocket: [], recentTopics: [], topicWeights: {}, closure: {} }
  private nextId = 1
  private lastInboundChannel = ''
  private readonly groupColdStreaks = new Map<string, number>()

  constructor(
    dataDir: string,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.file = join(dataDir, 'agency.json')
    this.writer = createDebouncedJsonWriter(this.file, 300, 1)
    this.load()
    this.prune()
  }

  /** 备份恢复后从磁盘重读；构造与 reload 共用。 */
  private load(): void {
    const raw = readJsonSafe<Partial<AgencyData>>(this.file, () => ({}), 'agency.json')
    this.data = {
      version: 1,
      ideas: Array.isArray(raw.ideas) ? raw.ideas.filter((x): x is AgencyIdea => Boolean(x && typeof x.topic === 'string')) : [],
      pocket: Array.isArray(raw.pocket) ? raw.pocket.filter((x): x is SharePocketItem => Boolean(x && typeof x.content === 'string')) : [],
      recentTopics: Array.isArray(raw.recentTopics) ? raw.recentTopics.filter((x) => Boolean(x && typeof x.key === 'string')) : [],
      topicWeights: raw.topicWeights && typeof raw.topicWeights === 'object' ? raw.topicWeights : {},
      lastSharedTopic: raw.lastSharedTopic && typeof raw.lastSharedTopic.topic === 'string' ? raw.lastSharedTopic : undefined,
      lastTidyAt: Number.isFinite(raw.lastTidyAt) ? Number(raw.lastTidyAt) : undefined,
      closure: raw.closure && typeof raw.closure === 'object' ? raw.closure : {},
    }
  }

  /** 备份导入前调用：把旧状态落盘，避免延迟写覆盖新文件。 */
  flushPending(): void {
    this.writer.flush()
  }

  /** 备份恢复后重读磁盘。 */
  reload(): void {
    this.load()
    this.prune()
  }

  private genId(prefix: string): string {
    return `${prefix}_${this.now().toString(36)}_${this.nextId++}`
  }

  private prune(now = this.now()): boolean {
    const before = this.data.ideas.length + this.data.pocket.length + this.data.recentTopics.length
    this.data.ideas = this.data.ideas.filter((x) => x.expiresAt > now).slice(-20)
    this.data.pocket = this.data.pocket.filter((x) => x.expiresAt > now).slice(-8)
    this.data.recentTopics = this.data.recentTopics.filter((x) => now - x.at < TOPIC_REPEAT_MS).slice(-30)
    return before !== this.data.ideas.length + this.data.pocket.length + this.data.recentTopics.length
  }

  private save(): void {
    this.writer.schedule(this.data)
  }

  flush(): void {
    this.writer.flush()
  }

  isTopicRepeated(topic: string, now = this.now()): boolean {
    this.prune(now)
    const key = topicKey(topic)
    if (!key) return false
    return this.data.recentTopics.some((item) => item.key === key && now - item.at < TOPIC_REPEAT_MS)
  }

  markTopicShared(topic: string, now = this.now()): void {
    const key = topicKey(topic)
    if (!key) return
    this.prune(now)
    this.data.recentTopics = this.data.recentTopics.filter((item) => item.key !== key)
    this.data.recentTopics.push({ key, topic: topic.slice(0, 40), at: now })
    this.data.lastSharedTopic = { topic: topic.slice(0, 40), at: now }
    this.save()
  }

  /** 根据对方后续反应微调话题默契权重（-3 到 +5）。 */
  recordTopicFeedback(topic: string, positive: boolean): number {
    const key = topicKey(topic)
    if (!key) return 0
    this.data.topicWeights ??= {}
    const cur = this.data.topicWeights[key] ?? 0
    const next = Math.max(-3, Math.min(5, cur + (positive ? 1 : -1)))
    this.data.topicWeights[key] = next
    this.save()
    return next
  }

  topicWeight(topic: string): number {
    const key = topicKey(topic)
    return key ? (this.data.topicWeights?.[key] ?? 0) : 0
  }

  addIdea(topic: string, why?: string, ttlHours = 168): AgencyIdea {
    const clean = topic.trim().slice(0, 60)
    if (!clean) throw new Error('topic 不能为空')
    const now = this.now()
    this.prune(now)
    const existing = this.data.ideas.find((x) => topicKey(x.topic) === topicKey(clean))
    if (existing) {
      if (why?.trim()) existing.why = why.trim().slice(0, 100)
      existing.expiresAt = now + Math.max(1, ttlHours) * 3600_000
      this.save()
      return existing
    }
    const item: AgencyIdea = {
      id: this.genId('idea'),
      topic: clean,
      ...(why?.trim() ? { why: why.trim().slice(0, 100) } : {}),
      createdAt: now,
      expiresAt: now + Math.max(1, ttlHours) * 3600_000,
    }
    this.data.ideas.push(item)
    this.prune(now)
    this.save()
    return item
  }

  resolveIdea(id?: string): AgencyIdea | null {
    const now = this.now()
    this.prune(now)
    const idx = id ? this.data.ideas.findIndex((x) => x.id === id) : 0
    if (idx < 0 || idx >= this.data.ideas.length) return null
    const [removed] = this.data.ideas.splice(idx, 1)
    this.save()
    return removed ?? null
  }

  addPocket(topic: string, content: string, target?: string, ttlHours = 24): SharePocketItem {
    const cleanTopic = topic.trim().slice(0, 40)
    const cleanContent = content.trim().slice(0, 160)
    if (!cleanTopic || !cleanContent) throw new Error('topic 与 content 不能为空')
    const now = this.now()
    this.prune(now)
    const item: SharePocketItem = {
      id: this.genId('pkt'),
      topic: cleanTopic,
      content: cleanContent,
      ...(target?.trim() ? { target: target.trim().slice(0, 40) } : {}),
      createdAt: now,
      expiresAt: now + Math.max(1, ttlHours) * 3600_000,
    }
    this.data.pocket.push(item)
    this.prune(now)
    this.save()
    return item
  }

  markPocketShared(id?: string): SharePocketItem | null {
    const now = this.now()
    this.prune(now)
    const idx = id ? this.data.pocket.findIndex((x) => x.id === id) : 0
    if (idx < 0 || idx >= this.data.pocket.length) return null
    const [removed] = this.data.pocket.splice(idx, 1)
    if (removed) this.markTopicShared(removed.topic, now)
    else this.save()
    return removed ?? null
  }

  drop(id: string): boolean {
    const ideasBefore = this.data.ideas.length
    const pocketBefore = this.data.pocket.length
    this.data.ideas = this.data.ideas.filter((x) => x.id !== id)
    this.data.pocket = this.data.pocket.filter((x) => x.id !== id)
    const changed = this.data.ideas.length !== ideasBefore || this.data.pocket.length !== pocketBefore
    if (changed) this.save()
    return changed
  }

  /** 为自由时间挑选一条尚未探索的念头（按默契权重优先）。 */
  pickIdeaForFreeTime(): AgencyIdea | null {
    this.prune()
    if (!this.data.ideas.length) return null
    return [...this.data.ideas].sort((a, b) => this.topicWeight(b.topic) - this.topicWeight(a.topic))[0] ?? null
  }

  /** 为主动搭话挑选一条未过期且 6 小时内未重复的待分享小事（按默契权重优先）。 */
  pickShareable(now = this.now()): SharePocketItem | null {
    this.prune(now)
    const candidates = this.data.pocket.filter((item) => !this.isTopicRepeated(item.topic, now))
    if (!candidates.length) return null
    return [...candidates].sort((a, b) => this.topicWeight(b.topic) - this.topicWeight(a.topic))[0] ?? null
  }

  /** 记录通道消息并判断是否自然收尾，同时顺带更新最近分享话题的互动反馈。 */
  touchChannel(channel: string, text: string, at = this.now()): { closed: boolean; reason?: 'explicit-farewell' | 'idle' } {
    const clean = text.trim()
    const recentShare = this.data.lastSharedTopic
    if (recentShare && at - recentShare.at <= 30 * 60_000 && clean) {
      const cold = /^(?:哦+|嗯+|行吧?|好吧?|忙|知道了|ok)$/i.test(clean)
      const warm = clean.length >= 12 || /[？?！!]/.test(clean)
      if (cold) this.recordTopicFeedback(recentShare.topic, false)
      else if (warm) this.recordTopicFeedback(recentShare.topic, true)
      this.data.lastSharedTopic = undefined
    }
    const key = String(channel || 'default')
    this.lastInboundChannel = key
    if (key.includes('group')) this.groupColdStreaks.set(key, 0)
    const cur = this.data.closure[key] ?? { lastAt: 0, turns: 0, closedAt: 0 }
    if (cur.lastAt > 0 && at - cur.lastAt >= CLOSURE_IDLE_MS) {
      cur.closedAt = cur.lastAt + CLOSURE_IDLE_MS
      cur.turns = 0
      cur.reason = 'idle'
    }
    cur.lastAt = at
    cur.turns += 1
    if (CLOSING_RE.test(text)) {
      cur.closedAt = at
      cur.turns = 0
      cur.reason = 'explicit-farewell'
      this.data.closure[key] = cur
      this.save()
      return { closed: true, reason: 'explicit-farewell' }
    }
    this.data.closure[key] = cur
    this.save()
    return { closed: false }
  }

  /** 检查最近是否有刚自然收尾的对话（用于自由时间轻度消化，30 分钟内有效）。 */
  hasRecentClosure(now = this.now()): boolean {
    return Object.values(this.data.closure).some((c) => c.closedAt > 0 && now - c.closedAt <= 30 * 60_000)
  }

  /** 记录一轮发出状态：若在群聊连续发出而无人接话，递增该群冷场计数。 */
  recordOutboundRound(hasText: boolean): void {
    if (!hasText || !this.lastInboundChannel.includes('group')) return
    const cur = this.groupColdStreaks.get(this.lastInboundChannel) ?? 0
    this.groupColdStreaks.set(this.lastInboundChannel, cur + 1)
  }

  /** 当前活跃群聊是否连续多轮发出后无人接话。 */
  isGroupCold(threshold = 2): boolean {
    if (!this.lastInboundChannel.includes('group')) return false
    return (this.groupColdStreaks.get(this.lastInboundChannel) ?? 0) >= threshold
  }

  /** 检查是否到了每周整理内务的时间（默认 7 天一次）。 */
  isTidyDue(now = this.now()): boolean {
    if (!this.data.lastTidyAt) return true
    return now - this.data.lastTidyAt >= TIDY_INTERVAL_MS
  }

  /** 蒸馏近期正反馈较高的兴趣话题（weight >= 2）。 */
  distillHotTopics(limit = 5): Array<{ topic: string; weight: number }> {
    const weights = this.data.topicWeights ?? {}
    return Object.entries(weights)
      .filter(([, w]) => w >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([topic, weight]) => ({ topic, weight }))
  }

  /** 执行每周自主内务整理：清理过期条目、念头去重、清理 0 权重话题并记录整理时间。 */
  tidy(now = this.now()): { removedExpired: number; dedupedIdeas: number; prunedWeights: number; hotTopics: string[] } {
    const beforeExpired = this.data.ideas.length + this.data.pocket.length + this.data.recentTopics.length
    this.prune(now)
    const removedExpired = Math.max(0, beforeExpired - (this.data.ideas.length + this.data.pocket.length + this.data.recentTopics.length))

    const seenIdeaKeys = new Set<string>()
    const dedupedReversed: AgencyIdea[] = []
    for (let i = this.data.ideas.length - 1; i >= 0; i -= 1) {
      const idea = this.data.ideas[i]!
      const key = topicKey(idea.topic) || idea.id
      if (seenIdeaKeys.has(key)) continue
      seenIdeaKeys.add(key)
      dedupedReversed.push(idea)
    }
    const dedupedIdeas = this.data.ideas.length - dedupedReversed.length
    this.data.ideas = dedupedReversed.reverse()

    let prunedWeights = 0
    const weights = this.data.topicWeights ?? {}
    for (const [k, v] of Object.entries(weights)) {
      if (!Number.isFinite(v) || v === 0) {
        delete weights[k]
        prunedWeights += 1
      }
    }
    this.data.topicWeights = weights
    this.data.lastTidyAt = now
    this.save()
    return {
      removedExpired,
      dedupedIdeas,
      prunedWeights,
      hotTopics: this.distillHotTopics(5).map((x) => x.topic),
    }
  }

  snapshot(): { ideas: AgencyIdea[]; pocket: SharePocketItem[]; recentTopicsCount: number; hotTopics: Array<{ topic: string; weight: number }> } {
    this.prune()
    return {
      ideas: [...this.data.ideas],
      pocket: [...this.data.pocket],
      recentTopicsCount: this.data.recentTopics.length,
      hotTopics: this.distillHotTopics(5),
    }
  }

  /** 前缀注入（仅在真有未探索念头或待分享口袋时才占 1-2 行，平时零占位）。 */
  toPromptSection(now = this.now()): string {
    this.prune(now)
    const shareable = this.pickShareable(now)
    const idea = this.data.ideas[0]
    if (!shareable && !idea) return ''
    const lines: string[] = ['## 念头与待分享口袋（仅供参考，找自然时机再用，不要硬塞）']
    if (shareable) {
      lines.push(`- 攒着想找机会聊的一件事（id=${shareable.id}）：「${shareable.topic}」——${shareable.content}（聊完可调 humanlike_agency action="shared" 划掉）`)
    }
    if (idea) {
      lines.push(`- 心里还留着个想自己翻翻看的问题（id=${idea.id}）：「${idea.topic}」${idea.why ? `（${idea.why}）` : ''}（空闲时有兴趣再去查，查完调 action="resolve_idea"）`)
    }
    return lines.join('\n')
  }
}
