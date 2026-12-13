/**
 * 「心境脉冲（Pulse）」模块（Round 1 升级版）：
 * 1. 生物钟精力条（Energy）：纯按本地时区时刻计算 0~100% 精力值与说话节奏提示，零定时器。
 * 2. 心境余韵（Mood Inertia）：情绪不会下一句瞬间清零，按时间线性自然衰减。
 * 3. 阶段性心头好（Obsessions）：最多 2 条、3~14 天自动淡忘的「这阵子惦记的小事」，让角色有时间流动感。
 * 4. 内心碎碎念（Inner Notes）：最多 5 条、24h 自动淡忘的私密短期小念头。
 */
import { join } from 'node:path'
import type { ToolDef, World, WorldWebUiDecl } from 'cortico/core/types.ts'
import type { Language } from 'cortico/core/language.ts'
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'

export interface MoodState {
  mood: string
  intensity: number
  reason: string
  setAt: number
  decayMinutes: number
}

export interface InnerNote {
  id: string
  text: string
  at: number
  expiresAt: number
}

export interface ObsessionItem {
  id: string
  text: string
  setAt: number
  expiresAt: number
}

export interface MilestoneItem {
  id: string
  title: string
  /** YYYY-MM-DD（一次性）或 MM-DD（每年循环） */
  date: string
  repeat: 'yearly' | 'none'
  note?: string
}

interface PulseStoreData {
  version: 2
  mood: MoodState | null
  notes: InnerNote[]
  obsessions: ObsessionItem[]
  milestones?: MilestoneItem[]
}

export interface EnergyReading {
  percent: number
  label: string
  cue: string
  localHour: number
}

const MAX_NOTES = 5
const MAX_OBSESSIONS = 2
const MAX_MILESTONES = 20
const DEFAULT_DECAY_MIN = 90
const DEFAULT_NOTE_TTL_HOURS = 24
const DEFAULT_OBSESSION_DAYS = 5

export const PULSE_COMPACT_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_pulse',
  tags: ['write'],
  description:
    '管理心境余韵、内心碎碎念、阶段性心头好与重要日子本（多合一精简工具）。'
    + 'action="mood" 记明显情绪波动；'
    + 'action="note" / "clear_note" 记或划掉私密内心碎碎念（24h 淡忘）；'
    + 'action="obsession" 记这阵子的心头好（几天淡忘）；'
    + 'action="milestone" / "list_milestones" / "del_milestone" 记、查、删重要日子或纪念日（平时不占前缀，临近 3 天自动提醒）。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['mood', 'note', 'clear_note', 'obsession', 'milestone', 'list_milestones', 'del_milestone'], description: '要执行的操作类型。' },
      mood: { type: 'string', description: '[mood] 简短情绪词（最多 12 字）。' },
      intensity: { type: 'integer', minimum: 1, maximum: 5, description: '[mood] 初始强度 1~5。' },
      reason: { type: 'string', description: '[mood] 原因（最多 40 字）。' },
      decayMinutes: { type: 'integer', minimum: 10, maximum: 720, description: '[mood] 散去分钟数，默认 90。' },
      text: { type: 'string', description: '[note/obsession] 内容（note 最多 80 字，obsession 最多 50 字）。' },
      ttlHours: { type: 'integer', minimum: 1, maximum: 72, description: '[note] 保留小时数，默认 24。' },
      id: { type: 'string', description: '[clear_note/del_milestone] 条目 id；clear_note 省略则清空全部碎碎念。' },
      days: { type: 'integer', minimum: 1, maximum: 14, description: '[obsession] 持续天数，默认 5。' },
      title: { type: 'string', description: '[milestone] 日子名称（如：主人生日、高数考试、认识纪念日，最多 24 字）。' },
      date: { type: 'string', description: '[milestone] 日期：一次性填 YYYY-MM-DD，每年循环填 MM-DD。' },
      repeat: { type: 'string', enum: ['yearly', 'none'], description: '[milestone] 是否每年循环；填 MM-DD 时自动为 yearly。' },
      note: { type: 'string', description: '[milestone] 可选补充备注（最多 40 字）。' },
    },
    required: ['action'],
  },
}

export const PULSE_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'humanlike_mood_shift',
    tags: ['write'],
    description:
      '登记一次明显的情绪波动（心境余韵）。情绪会按时间自然衰减，不会下一句瞬间清零。'
      + '普通平淡对话不用调；真被夸开心、被怼烦了、连跪郁闷或犯困时再记一笔。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mood: { type: 'string', description: '简短情绪词（如：开心、有点烦、委屈、犯困、得意、心虚），最多 12 字。' },
        intensity: { type: 'integer', minimum: 1, maximum: 5, description: '初始强度 1~5（1=轻微，5=很强烈）。' },
        reason: { type: 'string', description: '为什么这样（一句话，最多 40 字）。' },
        decayMinutes: { type: 'integer', minimum: 10, maximum: 720, description: '完全散去的大致分钟数，默认 90。' },
      },
      required: ['mood', 'intensity', 'reason'],
    },
  },
  {
    name: 'humanlike_inner_note',
    tags: ['write'],
    description:
      '记一条没说出口的「内心碎碎念」（最多保留最近 5 条，默认 24 小时自然淡忘）。'
      + '适合装短暂的主观小念头（如「他刚刚好像挺累的，晚点别吵他」「这人爱钓鱼，下次别上当」），别人看不到，绝不直接念出来。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '心里闪过的一句念头（最多 80 字）。' },
        ttlHours: { type: 'integer', minimum: 1, maximum: 72, description: '保留小时数，默认 24。' },
      },
      required: ['text'],
    },
  },
  {
    name: 'humanlike_inner_clear',
    tags: ['write'],
    description: '划掉一条已经过时或想翻篇的内心碎碎念（不填 id 则清空全部碎碎念）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要划掉的碎碎念 id；省略则清空全部。' },
      },
    },
  },
  {
    name: 'humanlike_obsession_set',
    tags: ['write'],
    description:
      '记一条「这阵子的心头好 / 阶段性小执念」（最多 2 条，默认 5 天自动淡忘）。'
      + '例如「这周突然很想喝热奶茶」「最近老刷到某款游戏」。不是永久设定，过几天自然散掉，聊到相干处顺嘴带一句即可。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '这阵子惦记的小事或兴趣（最多 50 字）。' },
        days: { type: 'integer', minimum: 1, maximum: 14, description: '持续天数，默认 5。' },
      },
      required: ['text'],
    },
  },
  {
    name: 'humanlike_milestone',
    tags: ['write'],
    description:
      '管理重要日子本（生日、纪念日、考试、约会等，平时不占前缀，临近 3 天内自动浮现）。'
      + 'action="set" 记一条日子；action="list" 列出全部；action="del" 按 id 删除。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['set', 'list', 'del'], description: '操作类型。' },
        title: { type: 'string', description: '[set] 日子名称（最多 24 字）。' },
        date: { type: 'string', description: '[set] 日期：YYYY-MM-DD（一次性）或 MM-DD（每年循环）。' },
        repeat: { type: 'string', enum: ['yearly', 'none'], description: '[set] 是否每年循环。' },
        note: { type: 'string', description: '[set] 可选补充备注（最多 40 字）。' },
        id: { type: 'string', description: '[del] 要删除的条目 id。' },
      },
      required: ['action'],
    },
  },
]

/** 取指定时区的本地日期与星期（0=周日 .. 6=周六）。 */
export function localCalendarOf(now: number, timezone: string): { year: number; month: number; day: number; weekday: number; hour: number } {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    })
    const parts = fmt.formatToParts(new Date(now))
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
    const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
    const hh = Number(get('hour')) % 24
    const mm = Number(get('minute'))
    return {
      year: Number(get('year')) || new Date(now).getFullYear(),
      month: Number(get('month')) || (new Date(now).getMonth() + 1),
      day: Number(get('day')) || new Date(now).getDate(),
      weekday: wdMap[get('weekday')] ?? new Date(now).getDay(),
      hour: hh + mm / 60,
    }
  } catch {
    const d = new Date(now)
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), weekday: d.getDay(), hour: d.getHours() + d.getMinutes() / 60 }
  }
}

/** 周五晚 / 周末松弛节律暗线；普通工作日返回空串（零 token 占用）。 */
export function weekRhythmOf(now: number, timezone: string): string {
  const { weekday, hour } = localCalendarOf(now, timezone)
  if (weekday === 5 && hour >= 17) return '周五晚上快解放了，语气可以更松快点'
  if (weekday === 6 || (weekday === 0 && hour < 20)) return '周末松弛日，聊天更随意散漫'
  if (weekday === 0 && hour >= 20) return '周日晚上了，隐约带点明天要开工/上学的懒劲'
  return ''
}

/** 校验公历年月日是否真实存在（不发生月份进位）。 */
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const d = new Date(Date.UTC(year, month - 1, day))
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

/** 解析 yearly 纪念日在指定年份的 UTC 时间戳；02-29 平年回退到 02-28，其他非法月日返回 null。 */
function resolveYearlyUtc(year: number, month: number, day: number): number | null {
  if (isValidCalendarDate(year, month, day)) return Date.UTC(year, month - 1, day)
  if (month === 2 && day === 29) return Date.UTC(year, 1, 28)
  return null
}

/** 计算临近 windowDays 天内（含今天）的重要日子；平时返回空数组。 */
export function upcomingMilestones(
  items: readonly MilestoneItem[],
  now: number,
  timezone: string,
  windowDays = 3,
): Array<{ item: MilestoneItem; daysLeft: number }> {
  const cal = localCalendarOf(now, timezone)
  const todayUtc = Date.UTC(cal.year, cal.month - 1, cal.day)
  const out: Array<{ item: MilestoneItem; daysLeft: number }> = []
  for (const item of items) {
    let targetUtc: number | null = null
    const mFull = item.date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
    const mShort = item.date.match(/^(\d{2})-(\d{2})$/)
    if (item.repeat === 'yearly' || mShort) {
      const mm = Number(mShort ? mShort[1] : mFull?.[2])
      const dd = Number(mShort ? mShort[2] : mFull?.[3])
      if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
        let cand = resolveYearlyUtc(cal.year, mm, dd)
        if (cand !== null && cand < todayUtc) {
          cand = resolveYearlyUtc(cal.year + 1, mm, dd)
        }
        targetUtc = cand
      }
    } else if (mFull) {
      const yy = Number(mFull[1]), mm = Number(mFull[2]), dd = Number(mFull[3])
      if (isValidCalendarDate(yy, mm, dd)) {
        targetUtc = Date.UTC(yy, mm - 1, dd)
      }
    }
    if (targetUtc === null) continue
    const daysLeft = Math.round((targetUtc - todayUtc) / 86_400_000)
    if (daysLeft >= 0 && daysLeft <= windowDays) out.push({ item, daysLeft })
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft)
}

/** 取指定时区的当前小数小时（0 <= h < 24）。 */
export function localHourOf(now: number, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(now))
    const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? '12') % 24
    const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
    return hh + mm / 60
  } catch {
    const d = new Date(now)
    return d.getHours() + d.getMinutes() / 60
  }
}

/** 根据本地时间与当前心境余韵计算生物钟精力条（0~100%）。points 是外部情绪修正（可正可负）。 */
export function computeEnergy(now: number, timezone: string, mood?: { mood: string; level: number } | null, points = 0): EnergyReading {
  const h = localHourOf(now, timezone)
  let base: number
  if (h >= 9 && h < 11) base = 68 + ((h - 9) / 2) * 18            // 68 -> 86 刚醒回电
  else if (h >= 11 && h < 14) base = 86 - ((h - 11) / 3) * 10     // 86 -> 76 午后微困
  else if (h >= 14 && h < 18) base = 76 + ((h - 14) / 4) * 14     // 76 -> 90 下午满电
  else if (h >= 18 && h < 22.5) base = 88 - ((h - 18) / 4.5) * 18 // 88 -> 70 晚间放松
  else if (h >= 22.5) base = 70 - ((h - 22.5) / 1.5) * 20         // 70 -> 50 深夜掉电
  else if (h < 1) base = 50 - h * 12                              // 50 -> 38 过零点
  else if (h < 3.5) base = 38 - ((h - 1) / 2.5) * 22              // 38 -> 16 后半夜低电
  else base = 14                                                  // 03:30 ~ 09:00 熬过头/迷糊

  if (mood) {
    if (/困|累|乏|没劲|倦/.test(mood.mood)) base -= mood.level * 4
    else if (/开心|兴奋|爽|得意|来劲/.test(mood.mood)) base += mood.level * 3
  }
  if (Number.isFinite(points) && points !== 0) base += points
  const percent = Math.max(5, Math.min(100, Math.round(base)))
  if (percent >= 70) return { percent, label: '精神不错', cue: '正常节奏接话', localHour: h }
  if (percent >= 45) return { percent, label: '略松散', cue: '语速放慢，不用写太满', localHour: h }
  if (percent >= 25) return { percent, label: '有点犯困', cue: '回话偏短偏懒，懒得展开解释', localHour: h }
  return { percent, label: '后半夜迷糊', cue: '能几个字说完绝不多打', localHour: h }
}

export class PulseWorld implements World {
  readonly id = 'pulse'
  private readonly file: string
  private readonly timezone: string
  private readonly compact: boolean
  private data: PulseStoreData = { version: 2, mood: null, notes: [], obsessions: [] }
  private energyBias: (() => number) | null = null

  constructor(options: { dataDir: string; timezone?: string; compact?: boolean }) {
    this.file = join(options.dataDir, 'pulse.json')
    this.timezone = options.timezone || 'Asia/Shanghai'
    this.compact = options.compact === true
    this.load()
  }

  /** 计算当前有效心境余韵（按时间线性衰减，降到 0 则自然散去）。 */
  currentMood(now = Date.now()): { mood: string; level: number; max: number; reason: string; leftMinutes: number } | null {
    const m = this.data.mood
    if (!m) return null
    const elapsedMin = Math.max(0, (now - m.setAt) / 60_000)
    if (elapsedMin >= m.decayMinutes) return null
    const ratio = 1 - elapsedMin / m.decayMinutes
    const level = Math.max(1, Math.round(m.intensity * ratio))
    const leftMinutes = Math.max(1, Math.round(m.decayMinutes - elapsedMin))
    return { mood: m.mood, level, max: 5, reason: m.reason, leftMinutes }
  }

  /** 返回当前未消退的情绪标签（供 life 等模块优先对齐真实心境）。 */
  currentMoodLabel(now = Date.now()): string | null {
    return this.currentMood(now)?.mood ?? null
  }

  /** 记录一次心境余韵（供工具与跨模块情绪联动复用）。 */
  shiftMood(mood: string, reason: string, intensity = 2, decayMinutes = DEFAULT_DECAY_MIN): void {
    const cleanMood = mood.replace(/\s+/g, ' ').trim().slice(0, 12)
    const cleanReason = reason.replace(/\s+/g, ' ').trim().slice(0, 40)
    if (!cleanMood || !cleanReason) return
    const safeIntensity = Math.max(1, Math.min(5, Math.round(intensity)))
    const safeDecay = Math.max(10, Math.min(720, Math.round(decayMinutes)))
    this.data.mood = { mood: cleanMood, intensity: safeIntensity, reason: cleanReason, setAt: Date.now(), decayMinutes: safeDecay }
    this.save()
  }

  /** 清掉当前心境余韵（面板用；不影响精力条）。 */
  clearMood(): string {
    if (!this.data.mood) return '当前没有心境余韵。'
    this.data.mood = null
    this.save()
    return '已清除当前心境余韵。'
  }

  /** 改一条还没过期的碎碎念；不传 ttl 就保留原过期时间。 */
  editNote(id: string, text: string, ttlHours?: number): string {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!clean) return 'text 不能为空。'
    const list = this.data.notes
    const idx = list.findIndex((n) => n.id === id)
    if (idx < 0) return `没找到纸条 ${id}。`
    const note = list[idx]!
    if (note.expiresAt <= Date.now()) return `纸条 ${id} 已经过期了。`
    note.text = clean
    if (ttlHours !== undefined) {
      const ttl = Math.max(1, Math.min(72, Math.round(Number(ttlHours) || DEFAULT_NOTE_TTL_HOURS)))
      note.expiresAt = Date.now() + ttl * 3_600_000
    }
    this.data.notes = list.filter((n) => n.expiresAt > Date.now()).slice(-MAX_NOTES)
    this.save()
    return `已改纸条 ${id}。`
  }

  deleteNote(id: string): string {
    const before = this.data.notes.length
    this.data.notes = this.data.notes.filter((n) => n.id !== id)
    if (this.data.notes.length === before) return `没找到纸条 ${id}。`
    this.save()
    return `已划掉纸条 ${id}。`
  }

  /** 改一条还没过期的心头好；不传 days 就保留原过期时间。 */
  editObsession(id: string, text: string, days?: number): string {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 50)
    if (!clean) return 'text 不能为空。'
    const list = this.data.obsessions
    const idx = list.findIndex((o) => o.id === id)
    if (idx < 0) return `没找到心头好 ${id}。`
    const item = list[idx]!
    if (item.expiresAt <= Date.now()) return `心头好 ${id} 已经淡掉了。`
    item.text = clean
    if (days !== undefined) {
      const d = Math.max(1, Math.min(14, Math.round(Number(days) || DEFAULT_OBSESSION_DAYS)))
      item.expiresAt = Date.now() + d * 86_400_000
    }
    this.data.obsessions = list.filter((o) => o.expiresAt > Date.now()).slice(-MAX_OBSESSIONS)
    this.save()
    return `已改心头好 ${id}。`
  }

  deleteObsession(id: string): string {
    const before = this.data.obsessions.length
    this.data.obsessions = this.data.obsessions.filter((o) => o.id !== id)
    if (this.data.obsessions.length === before) return `没找到心头好 ${id}。`
    this.save()
    return `已删除心头好 ${id}。`
  }

  /** 当前生物钟精力条读数。 */
  currentEnergy(now = Date.now()): EnergyReading {
    let points = 0
    try {
      points = Number(this.energyBias?.()) || 0
    } catch {
      points = 0
    }
    return computeEnergy(now, this.timezone, this.currentMood(now), points)
  }

  /** 外部情绪修正：返回精力条点数（正回电、负掉电）。传 null 解绑。 */
  setEnergyBiasProvider(provider: (() => number) | null): void {
    this.energyBias = provider
  }

  /** 当前未过期的内心碎碎念。 */
  activeNotes(now = Date.now()): InnerNote[] {
    return this.data.notes.filter((n) => n.expiresAt > now)
  }

  /** 当前未过期的阶段性心头好。 */
  activeObsessions(now = Date.now()): ObsessionItem[] {
    return this.data.obsessions.filter((o) => o.expiresAt > now)
  }

  /** 供 life.reach 等跨模块读取的极简心境摘要（不暴露数值，零外部污染）。 */
  briefSummary(now = Date.now()): string {
    const energy = this.currentEnergy(now)
    const parts: string[] = [`状态：${energy.label}`]
    const m = this.currentMood(now)
    if (m) parts.push(`心境：${m.mood}（${m.reason}）`)
    const obs = this.activeObsessions(now)
    if (obs.length) parts.push(`这阵子惦记：${obs[obs.length - 1].text}`)
    const notes = this.activeNotes(now)
    if (notes.length) parts.push(`心里刚闪过：${notes[notes.length - 1].text}`)
    return parts.join('；')
  }

  /** 为主动搭话按优先级挑 1 个具体自然由头（临近日子 → 小执念 → 碎碎念），告别“在吗/干嘛呢”。 */
  pickReachHook(now = Date.now()): string | null {
    const soon = upcomingMilestones(this.data.milestones ?? [], now, this.timezone, 3)
    if (soon.length) {
      const { item, daysLeft } = soon[0]!
      const when = daysLeft === 0 ? '就是今天' : daysLeft === 1 ? '就在明天' : `还有 ${daysLeft} 天`
      return `「${item.title}」${when}${item.note ? `（${item.note}）` : ''}`
    }
    const obs = this.activeObsessions(now)
    if (obs.length) return `你这阵子老惦记着「${obs[obs.length - 1]!.text}」`
    const notes = this.activeNotes(now)
    if (notes.length) return `你心里刚闪过「${notes[notes.length - 1]!.text}」`
    return null
  }

  tools(): ToolDef[] {
    const [moodDecl, noteDecl, clearDecl, obsessionDecl, milestoneDecl] = PULSE_TOOL_DECLS
    const handleMilestone = async (action: string, args: Record<string, unknown>) => {
      const list = (this.data.milestones ??= [])
      if (action === 'list') {
        if (!list.length) return '重要日子本还是空的。'
        return list.map((m) => `- [${m.id}] ${m.date}${m.repeat === 'yearly' ? '（每年）' : ''} ${m.title}${m.note ? ` — ${m.note}` : ''}`).join('\n')
      }
      if (action === 'del') {
        const id = String(args.id ?? '').trim()
        if (!id) return { text: '请提供要删除的日子 id。', failed: true as const }
        const before = list.length
        this.data.milestones = list.filter((m) => m.id !== id)
        if (this.data.milestones.length === before) return `没找到编号 ${id} 的日子。`
        this.save()
        return `已删除日子 ${id}。`
      }
      const title = String(args.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
      const dateRaw = String(args.date ?? '').trim()
      const note = typeof args.note === 'string' ? args.note.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
      if (!title) return { text: 'title 不能为空。', failed: true as const }
      const isShort = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(dateRaw)
      const isFull = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(dateRaw)
      if (!isShort && !isFull) return { text: 'date 格式应为 YYYY-MM-DD（一次性）或 MM-DD（每年循环）。', failed: true as const }
      if (isFull) {
        const [yy, mm, dd] = dateRaw.split('-').map(Number)
        if (!isValidCalendarDate(yy, mm, dd)) {
          return { text: `日期 ${dateRaw} 不是合法的公历日期，请检查月日（例如 2 月没有 30 日、4 月没有 31 日）。`, failed: true as const }
        }
      } else {
        // MM-DD 允许 02-29 作为闰日纪念日（用闰年 2024 校验月日合法性）
        const [mm, dd] = dateRaw.split('-').map(Number)
        if (!isValidCalendarDate(2024, mm, dd)) {
          return { text: `日期 ${dateRaw} 不是合法的公历月日，请检查（例如 02-30、04-31 不存在；闰日可填 02-29）。`, failed: true as const }
        }
      }
      const repeat: 'yearly' | 'none' = isShort || args.repeat === 'yearly' ? 'yearly' : 'none'
      const normalizedDate = repeat === 'yearly' && isFull ? dateRaw.slice(5) : dateRaw
      const existingIdx = list.findIndex((m) => m.title === title)
      const id = existingIdx >= 0 ? list[existingIdx].id : `m${Date.now().toString(36).slice(-5)}`
      const entry: MilestoneItem = { id, title, date: normalizedDate, repeat, ...(note ? { note } : {}) }
      if (existingIdx >= 0) list[existingIdx] = entry
      else list.push(entry)
      this.data.milestones = list.slice(-MAX_MILESTONES)
      this.save()
      return `已记入重要日子本（${id}）：${normalizedDate}${repeat === 'yearly' ? '（每年循环）' : ''} · ${title}。平时不占前缀，临近 3 天会自动浮现。`
    }
    const individual: ToolDef[] = [
      {
        ...moodDecl,
        handler: async (args) => {
          const mood = String(args.mood ?? '').replace(/\s+/g, ' ').trim().slice(0, 12)
          const reason = String(args.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
          const intensityRaw = Number(args.intensity)
          const intensity = Number.isFinite(intensityRaw) ? Math.max(1, Math.min(5, Math.round(intensityRaw))) : 3
          const decayRaw = Number(args.decayMinutes)
          const decayMinutes = Number.isFinite(decayRaw) ? Math.max(10, Math.min(720, Math.round(decayRaw))) : DEFAULT_DECAY_MIN
          if (!mood || !reason) return { text: 'mood 和 reason 都不能为空。', failed: true }
          this.shiftMood(mood, reason, intensity, decayMinutes)
          return `已记下心境余韵：${mood}（${intensity}/5，约 ${decayMinutes} 分钟后自然散去）——${reason}。`
        },
      },
      {
        ...noteDecl,
        handler: async (args) => {
          const text = String(args.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
          if (!text) return { text: 'text 不能为空。', failed: true }
          const ttlRaw = Number(args.ttlHours)
          const ttlHours = Number.isFinite(ttlRaw) ? Math.max(1, Math.min(72, Math.round(ttlRaw))) : DEFAULT_NOTE_TTL_HOURS
          const now = Date.now()
          const id = `n${now.toString(36).slice(-5)}`
          const active = this.activeNotes(now)
          active.push({ id, text, at: now, expiresAt: now + ttlHours * 3_600_000 })
          this.data.notes = active.slice(-MAX_NOTES)
          this.save()
          return `记在心里了（${id}，约 ${ttlHours} 小时后自动淡忘）：${text}`
        },
      },
      {
        ...clearDecl,
        handler: async (args) => {
          const id = typeof args.id === 'string' ? args.id.trim() : ''
          const now = Date.now()
          if (!id) {
            const count = this.activeNotes(now).length
            this.data.notes = []
            this.save()
            return count ? `已清空心里这 ${count} 条碎碎念。` : '心里本来就没留碎碎念。'
          }
          const before = this.activeNotes(now)
          const after = before.filter((n) => n.id !== id)
          if (after.length === before.length) return `没找到编号 ${id} 的碎碎念。`
          this.data.notes = after
          this.save()
          return `已划掉碎碎念 ${id}。`
        },
      },
      {
        ...obsessionDecl,
        handler: async (args) => {
          const text = String(args.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 50)
          if (!text) return { text: 'text 不能为空。', failed: true }
          const daysRaw = Number(args.days)
          const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(14, Math.round(daysRaw))) : DEFAULT_OBSESSION_DAYS
          const now = Date.now()
          const id = `o${now.toString(36).slice(-5)}`
          const active = this.activeObsessions(now)
          active.push({ id, text, setAt: now, expiresAt: now + days * 86_400_000 })
          this.data.obsessions = active.slice(-MAX_OBSESSIONS)
          this.save()
          return `记下这阵子的心头好（${id}，约 ${days} 天后自然淡忘）：${text}`
        },
      },
      {
        ...milestoneDecl,
        handler: async (args) => {
          const action = String(args.action ?? '').trim()
          if (action === 'set' || action === 'list' || action === 'del') return handleMilestone(action, args)
          return { text: 'action 只支持 set、list、del。', failed: true }
        },
      },
    ]
    if (!this.compact) return individual
    const [moodTool, noteTool, clearTool, obsTool] = individual
    return [
      {
        ...PULSE_COMPACT_TOOL_DECL,
        handler: async (args, ctx) => {
          const action = String(args.action ?? '').trim()
          if (action === 'mood') return moodTool.handler(args, ctx)
          if (action === 'note') return noteTool.handler(args, ctx)
          if (action === 'clear_note') return clearTool.handler(args, ctx)
          if (action === 'obsession') return obsTool.handler(args, ctx)
          if (action === 'milestone') return handleMilestone('set', args)
          if (action === 'list_milestones') return handleMilestone('list', args)
          if (action === 'del_milestone') return handleMilestone('del', args)
          return { text: 'action 只支持 mood、note、clear_note、obsession、milestone、list_milestones、del_milestone。', failed: true }
        },
      },
    ]
  }

  async envPromptVars(): Promise<Record<string, string>> {
    const now = Date.now()
    const energy = this.currentEnergy(now)
    const weekCue = weekRhythmOf(now, this.timezone)
    const m = this.currentMood(now)
    const notes = this.activeNotes(now)
    const obsessions = this.activeObsessions(now)
    const soon = upcomingMilestones(this.data.milestones ?? [], now, this.timezone, 3)
    const energyLine = `此刻状态节奏：${energy.label}（${energy.cue}${weekCue ? `；${weekCue}` : ''}；作为背景感受即可，不用每句话嘴上说自己困）。`
    const levelWord = m ? (m.level >= 4 ? '很' : m.level >= 2 ? '有点' : '微微') : ''
    const moodLine = m
      ? `此刻心情：${levelWord}${m.mood}（因为：${m.reason}）——说话自然带一点这种心情，别生硬切换，也别念出原因注释。`
      : '此刻心情平稳。'
    const obsBlock = obsessions.length
      ? obsessions.map((o) => {
          const leftDays = Math.max(1, Math.ceil((o.expiresAt - now) / 86_400_000))
          return `- ${o.text}（约剩 ${leftDays} 天）`
        }).join('\n')
      : ''
    const milestoneLine = soon.length
      ? `近期重要日子：${soon.map(({ item, daysLeft }) => {
          const when = daysLeft === 0 ? '就是今天' : daysLeft === 1 ? '明天' : `${daysLeft} 天后`
          return `${when}是「${item.title}」${item.note ? `（${item.note}）` : ''}`
        }).join('；')}（聊天合适时自然提一句，别生硬播报）。`
      : ''
    const notesBlock = notes.length
      ? notes.map((n) => `- [${n.id}] ${n.text}`).join('\n')
      : '（心里暂无未说出口的碎碎念。）'
    return {
      'pulse.energy': energyLine,
      'pulse.mood': moodLine,
      'pulse.obsessions': obsBlock,
      'pulse.milestones': milestoneLine,
      'pulse.notes': notesBlock,
    }
  }

  /** 供 WebUI 养成台读取的结构化心境/精力/执念/日子快照。 */
  studioSnapshot(now = Date.now()) {
    const energy = this.currentEnergy(now)
    const mood = this.currentMood(now)
    const notes = this.activeNotes(now).map((n) => ({ ...n, remainingMs: Math.max(0, n.expiresAt - now) }))
    const obsessions = this.activeObsessions(now).map((o) => ({ ...o, remainingMs: Math.max(0, o.expiresAt - now) }))
    const milestones = this.data.milestones ?? []
    const upcoming = upcomingMilestones(milestones, now, this.timezone, 3)
    const weekRhythm = weekRhythmOf(now, this.timezone)
    return { energy, mood, notes, obsessions, milestones, upcoming, weekRhythm }
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    const now = Date.now()
    const energy = this.currentEnergy(now)
    const m = this.currentMood(now)
    const obs = this.activeObsessions(now)
    const soon = upcomingMilestones(this.data.milestones ?? [], now, this.timezone, 3)
    const totalMilestones = (this.data.milestones ?? []).length
    return {
      label: '心境与精力',
      lamps: [
        {
          label: '精力与心境',
          state: 'online',
          hint: `精力 ${energy.percent}%${m ? ` · ${m.mood}(${m.level}/5)` : ''}${soon.length ? ` · 临近日子 ${soon[0].item.title}` : ''}`,
        },
      ],
      badges: [
        ...(obs.length ? [{ label: '心头好', value: obs[obs.length - 1].text.slice(0, 14), tone: 'on' as const }] : []),
        ...(totalMilestones > 0 ? [{ label: '日子本', value: soon.length ? `临近:${soon[0].item.title.slice(0, 10)}` : `${totalMilestones} 条`, tone: soon.length ? ('on' as const) : ('plain' as const) }] : []),
      ],
    }
  }

  /** 从磁盘重新加载心境脉冲数据（用于备份恢复后即时生效）。 */
  reload(): void {
    this.load()
  }

  /** 损坏或旧版字段不齐的 mood 直接丢弃，避免 currentMood() 算出 NaN 精力。 */
  private safeMood(value: unknown): MoodState | null {
    if (!value || typeof value !== 'object') return null
    const m = value as Partial<MoodState>
    if (typeof m.mood !== 'string' || !m.mood.trim()) return null
    if (!Number.isFinite(m.intensity) || !Number.isFinite(m.decayMinutes) || !Number.isFinite(m.setAt)) return null
    return {
      mood: m.mood.trim().slice(0, 12),
      intensity: Math.max(1, Math.min(5, Math.round(Number(m.intensity)))),
      reason: typeof m.reason === 'string' ? m.reason.slice(0, 40) : '',
      setAt: Number(m.setAt),
      decayMinutes: Math.max(10, Math.min(720, Math.round(Number(m.decayMinutes)))),
    }
  }

  private load(): void {
    const raw = readJsonSafe<unknown>(this.file, () => null, 'pulse.json')
    if (!raw || typeof raw !== 'object') {
      this.data = { version: 2, mood: null, notes: [], obsessions: [], milestones: [] }
      return
    }
    const parsed = raw as Partial<PulseStoreData>
    this.data = {
      version: 2,
      mood: this.safeMood(parsed.mood),
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      obsessions: Array.isArray(parsed.obsessions) ? parsed.obsessions : [],
      milestones: Array.isArray(parsed.milestones) ? parsed.milestones : [],
    }
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, this.data, 2)
    } catch {
      /* ignore write errors */
    }
  }
}
