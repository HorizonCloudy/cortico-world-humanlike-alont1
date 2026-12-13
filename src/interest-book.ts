/** 兴趣与分享共用一条生命周期。所有读写均针对传入的状态，不访问文件和宿主。 */
import { brief, chooseIdea, comparable, HOUR, interestHint, loadIdeas, MAX_STEPS, parseStep, type AgencyIdea, type InterestCard } from './interests.ts'

export interface SharePocketItem {
  ideaId?: string
  offeredAt?: number
  id: string
  topic: string
  content: string
  target?: string
  createdAt: number
  expiresAt: number
}

/** 只按完整的 QQ 私聊账号投递，不从群号、昵称或其他平台的账号中猜数字。 */
export function privatePocketAccount(value?: string): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^(?:(?:qq(?:bot)?[.:])?(?:private|c2c|dm|dms|user)[.:])?([1-9]\d{4,11})$/i.exec(value.trim())?.[1]
}

export interface InterestState {
  ideas: AgencyIdea[]
  pocket: SharePocketItem[]
  lastSeedAt?: number
  interestSerial?: number
}

/** 定向项的归属一旦有损，直接跳过该项，不把缺失的字段当成公开授权。 */
export function loadInterestState(raw: Partial<InterestState>): InterestState {
  const ideas = loadIdeas(raw.ideas)
  const pocket = new Map<string, SharePocketItem>()
  const linked = new Set<string>()
  if (Array.isArray(raw.pocket)) for (const entry of [...raw.pocket].reverse()) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || pocket.has(entry.id)
      || !brief(entry.topic, 60) || !brief(entry.content, 320)
      || !Number.isFinite(entry.createdAt) || !Number.isFinite(entry.expiresAt)) continue
    const { id, target, ideaId, offeredAt, createdAt, expiresAt } = entry
    if (target !== undefined && (typeof target !== 'string' || !target.trim() || target.trim().length > 40)) continue
    if (offeredAt !== undefined && !Number.isFinite(offeredAt)) continue
    if (ideaId !== undefined) {
      const idea = ideas.find(i => i.id === ideaId)
      if (!idea?.steps?.length || idea.keepPrivate || !privatePocketAccount(target) || linked.has(ideaId)) continue
      linked.add(ideaId)
    }
    pocket.set(id, {
      id, topic: brief(entry.topic, 60), content: brief(entry.content, 320), createdAt, expiresAt,
      ...(target ? { target: target.trim() } : {}), ...(ideaId ? { ideaId } : {}),
      ...(offeredAt !== undefined ? { offeredAt } : {}),
    })
    if (pocket.size === 8) break
  }
  return {
    ideas, pocket: [...pocket.values()].reverse(),
    lastSeedAt: Number.isFinite(raw.lastSeedAt) ? raw.lastSeedAt : undefined,
    interestSerial: Number.isSafeInteger(raw.interestSerial) ? raw.interestSerial : 0,
  }
}

export class InterestBook {
  constructor(
    private readonly data: InterestState,
    private readonly now: () => number,
    private readonly save: () => void,
  ) {}

  private genId(prefix: string): string {
    const stamp = this.now().toString(36)
    this.data.interestSerial ??= 0
    let id: string
    do { id = `${prefix}_${stamp}_${++this.data.interestSerial}` }
    while (this.data.ideas.some(i => i.id === id) || this.data.pocket.some(p => p.id === id))
    return id
  }

  prune(now = this.now()): void {
    this.data.ideas = this.data.ideas.filter(i => i.expiresAt > now)
    this.data.pocket = this.data.pocket.filter(p => p.expiresAt > now && (!p.ideaId ||
      this.data.ideas.some(i => i.id === p.ideaId && !i.keepPrivate)))
  }

  private blocked(topic: string, now: number): boolean {
    const key = comparable(topic)
    return this.data.ideas.some(i => (i.keepPrivate || (i.pausedUntil ?? 0) > now) && comparable(i.topic) === key)
  }

  isPrivateTopic(topic: string): boolean {
    const key = comparable(topic)
    return this.data.ideas.some(i => (i.keepPrivate || i.steps?.length) && comparable(i.topic) === key)
      || this.data.pocket.some(p => p.target && comparable(p.topic) === key)
  }

  canShare(item: SharePocketItem, now: number, target?: string): boolean {
    if (item.expiresAt <= now || item.offeredAt !== undefined || this.blocked(item.topic, now)) return false
    if (item.target === undefined) return !item.ideaId && !this.isPrivateTopic(item.topic)
    const account = privatePocketAccount(target)
    if (!account || account !== privatePocketAccount(item.target)) return false
    return !item.ideaId || this.data.ideas.some(i => i.id === item.ideaId && !i.keepPrivate && (i.pausedUntil ?? 0) <= now)
  }

  keepPrivate(id: string): void {
    const idea = this.data.ideas.find(i => i.id === id)
    if (!idea) return
    idea.keepPrivate = true
    this.data.pocket = this.data.pocket.filter(p => p.ideaId !== id && comparable(p.topic) !== comparable(idea.topic))
    this.save()
  }

  addIdea(topic: string, why?: string, ttlHours = 168): AgencyIdea {
    const clean = brief(topic, 60)
    if (!comparable(clean)) throw new Error('topic 不能为空')
    const now = this.now()
    this.prune(now)
    if (!Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > 720) throw new Error('有效期为 1 到 720 小时')
    const existing = this.data.ideas.find((x) => comparable(x.topic) === comparable(clean))
    if (existing) {
      if (why?.trim()) existing.why = brief(why, 100)
      existing.expiresAt = now + Math.max(1, ttlHours) * 3600_000
      this.save()
      return existing
    }
    if (this.data.ideas.length >= 20) throw new Error('念头本已满，先结束一个旧问题再记录。')
    const item: AgencyIdea = {
      id: this.genId('idea'),
      topic: clean,
      ...(why?.trim() ? { why: brief(why, 100) } : {}),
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
    if (removed) this.data.pocket = this.data.pocket.filter(p => p.ideaId !== removed.id)
    this.save()
    return removed ?? null
  }

  addPocket(topic: string, content: string, target?: string, ttlHours = 24): SharePocketItem {
    const cleanTopic = brief(topic, 60)
    const cleanContent = brief(content, 160)
    if (!comparable(cleanTopic) || !cleanContent) throw new Error('topic 与 content 不能为空')
    const now = this.now()
    this.prune(now)
    if (!Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > 720) throw new Error('有效期为 1 到 720 小时')
    if (target !== undefined && (!target.trim() || target.trim().length > 40)) throw new Error('请填写完整的分享对象。')
    if (this.blocked(cleanTopic, now) || (!target && this.isPrivateTopic(cleanTopic))) {
      throw new Error('这个话题暂不分享。')
    }
    const address = (input?: string) => privatePocketAccount(input) ?? input?.trim()
    const previous = this.data.pocket.find(p => !p.ideaId && comparable(p.topic) === comparable(cleanTopic)
      && address(p.target) === address(target) && comparable(p.content) === comparable(cleanContent))
    if (previous) return { ...previous }
    if (this.data.pocket.length >= 8) {
      const oldest = this.data.pocket.findIndex(p => !p.ideaId && !p.target)
      if (oldest < 0) throw new Error('口袋已满，先处理一条待分享内容。')
      this.data.pocket.splice(oldest, 1)
    }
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

  drop(id: string): boolean {
    const ideasBefore = this.data.ideas.length
    const pocketBefore = this.data.pocket.length
    this.data.ideas = this.data.ideas.filter((x) => x.id !== id)
    this.data.pocket = this.data.pocket.filter((x) => x.id !== id && x.ideaId !== id)
    const changed = this.data.ideas.length !== ideasBefore || this.data.pocket.length !== pocketBefore
    if (changed) this.save()
    return changed
  }

  /** 空闲事件只有送进模型上下文才开始本次间隔。预览和模型空转都不能冒充进展。 */
  freeTimePlan(seed?: string, now = this.now()): { hint: string; key?: string } {
    this.prune(now)
    const idea = chooseIdea(this.data.ideas, now)
    if (idea) return { hint: interestHint(idea), key: idea.id }
    const nothing = { hint: '' }
    const ongoing = this.data.ideas.some(i => !i.steps?.length || i.steps.at(-1)?.next)
    const latest = Math.max(0, ...this.data.ideas.map(i => i.steps?.at(-1)?.at ?? 0))
    if (ongoing || this.data.ideas.length >= 20 || (latest && now - latest < 24 * HOUR) || (this.data.lastSeedAt && now - this.data.lastSeedAt < 24 * HOUR)) return nothing
    const pref = seed && !this.isPrivateTopic(seed) ? brief(seed, 60) : ''
    const hook = pref ? '最近惦记的「' + pref + '」' : '这几天自己反复想起的某件小事'
    return {
      hint: hook + '，还有哪一点想弄明白？想留到下次，就用 humanlike_agency(action="idea") 记下 topic 和 why。',
      key: 'seed',
    }
  }

  settleFreeTime(key: string, now = this.now()): void {
    if (key === 'seed') this.data.lastSeedAt = Math.max(now, this.data.lastSeedAt ?? 0)
    else {
      const idea = this.data.ideas.find(i => i.id === key)
      if (!idea) return
      idea.lastOfferedAt = Math.max(now, idea.lastOfferedAt ?? 0)
    }
    this.save()
  }

  pickIdeaForFreeTime(): AgencyIdea | null {
    this.prune()
    return chooseIdea(this.data.ideas, this.now()) ?? null
  }

  pauseInterest(id: string, paused: boolean): boolean {
    const now = this.now()
    this.prune(now)
    const item = this.data.ideas.find(i => i.id === id)
    if (!item) return false
    if (paused) item.pausedUntil = now + 24 * HOUR
    else delete item.pausedUntil
    this.save()
    return true
  }

  recordProgress(id: string, input: Record<string, unknown>, target?: string): { changed: boolean; pocketId?: string } {
    const now = this.now()
    this.prune(now)
    const idea = this.data.ideas.find(i => i.id === id)
    if (!idea) throw new Error('找不到这条兴趣，请检查 id。')
    if ((idea.pausedUntil ?? 0) > now) throw new Error('这个话题暂时搁置了。')
    const step = parseStep(input, now)
    if (!comparable(step.finding)) throw new Error('进展需要具体内容。')
    if (idea.steps?.some(s => comparable(s.finding) === comparable(step.finding))) return { changed: false }
    const account = privatePocketAccount(target)
    if (target !== undefined && !account) throw new Error('未确认私聊对象。')
    const keep = this.data.pocket.filter(p => p.ideaId !== id && (p.target || comparable(p.topic) !== comparable(idea.topic)))
    if (account && !idea.keepPrivate && keep.length >= 8) {
      throw new Error('分享口袋已满，可不带 target 只留给自己。')
    }
    idea.steps = [...(idea.steps ?? []), step].slice(-MAX_STEPS)
    // 老发现可能已被新结论推翻。每条兴趣至多留一份新鲜候选，不默认继承收件人。
    this.data.pocket = keep
    let pocketId: string | undefined
    if (account && !idea.keepPrivate) {
      pocketId = this.genId('pkt')
      this.data.pocket.push({
        id: pocketId, ideaId: id, topic: idea.topic,
        content: (step.source ? '读到的' : '自己的想法') + '「' + step.finding + '」，当时觉得「' + step.reaction + '」',
        target: 'private:' + account, createdAt: now, expiresAt: Math.min(idea.expiresAt, now + 36 * HOUR),
      })
    }
    this.save()
    return { changed: true, ...(pocketId ? { pocketId } : {}) }
  }

  /** 同一份未确认的进展只给一次主动开口机会，继续留在面板上供人查看。 */
  markOffered(id: string, now = this.now()): void {
    const item = this.data.pocket.find(p => p.id === id)
    if (!item?.ideaId || item.offeredAt !== undefined) return
    item.offeredAt = now
    this.save()
  }

  pocketById(id: string): SharePocketItem | undefined {
    this.prune()
    const item = this.data.pocket.find(p => p.id === id)
    return item && { ...item }
  }

  interestCards(): InterestCard[] {
    this.prune()
    return this.data.ideas.map(idea => ({
      ...idea, steps: (idea.steps ?? []).map(s => ({ ...s })),
      waiting: this.data.pocket.some(p => p.ideaId === idea.id),
    }))
  }

}
