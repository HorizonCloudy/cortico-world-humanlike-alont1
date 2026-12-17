import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts'

export const CROSS_WORLD_TEXT = {
  title: '今日跨 World 轨迹',
  unavailable: '今日跨 World 事件流暂不可用。',
  empty: '今日暂无可汇总的跨 World 归档事件。',
  privateActivity: '私聊仅统计数量，不包含正文或主题。',
} as const

const SOURCE_VERBS: Record<string, string> = {
  qzone: '发过空间动态',
  diary: '记过日记',
  learn: '学过新词',
  ritual: '完成过日常仪式',
  works: '收过作品',
}
const KNOWN_SOURCES = new Set([...Object.keys(SOURCE_VERBS), 'qqbot'])
const TOPIC_STOP_WORDS = new Set(['今天', '明天', '昨天', '一个', '这个', '那个', '怎么', '什么', '然后', '还是', '可以', '就是', '因为', '所以', '不是', '没有', '我们', '你们', '他们', '哈哈', '哈哈哈'])

export interface CrossWorldTrace {
  available: boolean
  day: string
  counts: Record<string, number>
  qq: { groupMessages: number; privateMessages: number; groupTopics: string[] }
  timeline: Array<{ at: string; source: string; type: string }>
  summary: string
  lifeSummary: string
}

function dayString(now: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date(now))
}

function localMidnightIso(day: string, timezone: string): string {
  const [year, month, date] = day.split('-').map(Number)
  const target = Date.UTC(year!, month! - 1, date!)
  let guess = target
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  for (let i = 0; i < 4; i++) {
    const parts = fmt.formatToParts(new Date(guess))
    const get = (key: string) => Number(parts.find(part => part.type === key)?.value ?? 0)
    const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    const delta = target - shown
    if (!delta) break
    guess += delta
  }
  return new Date(guess).toISOString()
}

function cleanTopic(value: unknown): string[] {
  const text = String(value ?? '')
    .replace(/【[^】]{1,80}】/g, ' ')
    .replace(/（你记的：[^）]{0,200}）/g, ' ')
    .replace(/（这群：[^）]{0,200}）/g, ' ')
    .replace(/「引用[^」]{0,200}」/g, ' ')
    .replace(/\[(?:reply|图片|表情包|动画表情)[^\]]*\]/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Z]{2,}\b/gi, ' ')
    .replace(/\b\d{5,}\b/g, ' ')
    .replace(/@[\w\u4e00-\u9fff-]+/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 500)
  const fragments = text.split(/[，。！？!?；;、|/\s：:]+/).flatMap(part => part.match(/[\u4e00-\u9fff]{2,6}|[A-Za-z][A-Za-z0-9_-]{2,20}/g) ?? [])
  return fragments.map(token => token.toLowerCase()).filter(token => !TOPIC_STOP_WORDS.has(token) && token.length >= 2)
}

function targetKindOf(event: EventEnvelope): string {
  const target = event.meta?.target
  if (target && typeof target === 'object') {
    const kind = (target as Record<string, unknown>).kind
    if (typeof kind === 'string') return kind.trim().toLowerCase()
  }
  const conv = event.meta?.conv
  if (conv && typeof conv === 'object') {
    const kind = (conv as Record<string, unknown>).kind
    if (typeof kind === 'string') return kind.trim().toLowerCase()
  }
  return ''
}

function isGroup(event: EventEnvelope): boolean {
  const kind = targetKindOf(event)
  if (kind === 'group' || kind === 'channel') return true
  return /(?:^|[.:])(?:group|channel)[.:]/.test(String(event.senderKey ?? ''))
}

function isPrivate(event: EventEnvelope): boolean {
  const kind = targetKindOf(event)
  if (kind === 'private' || kind === 'c2c' || kind === 'dms') return true
  return /(?:^|[.:])(?:private|c2c|dms)[.:]/.test(String(event.senderKey ?? ''))
}

function typeLabel(type: string): string {
  const leaf = type.split('.').slice(1).join('.') || 'event'
  return leaf.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'event'
}

/** Pure, privacy-filtered aggregation. Private QQ event text and metadata never enter output. */
export function aggregateTodayEvents(events: readonly EventEnvelope[], timezone: string, now = Date.now()): CrossWorldTrace {
  const day = dayString(now, timezone)
  const todayEvents = events.filter(event => {
    if (!event || event.origin !== 'external' || !KNOWN_SOURCES.has(event.source)) return false
    const at = Date.parse(event.ts)
    return Number.isFinite(at) && dayString(at, timezone) === day
  }).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))

  const counts: Record<string, number> = {}
  const topics = new Map<string, number>()
  let groupMessages = 0
  let privateMessages = 0
  const timeline: CrossWorldTrace['timeline'] = []
  for (const event of todayEvents) {
    const source = event.source
    counts[source] = (counts[source] ?? 0) + 1
    const at = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(event.ts))
    timeline.push({ at, source, type: typeLabel(event.type) })

    if (event.source === 'qqbot' && event.type === 'qq.message') {
      if (isPrivate(event)) {
        privateMessages += 1
      } else if (isGroup(event)) {
        groupMessages += 1
        // Group text is already public to the group; only short, de-identified topic tokens are retained.
        const metadataTopic = event.meta?.topicSummary
        const rawTopics = metadataTopic !== undefined ? cleanTopic(metadataTopic) : cleanTopic(event.text)
        for (const topic of rawTopics) topics.set(topic, (topics.get(topic) ?? 0) + 1)
      }
    }
  }
  const topTopics = [...topics.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([topic]) => topic)
  const nonQqParts = Object.entries(counts)
    .filter(([source]) => source !== 'qqbot')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, count]) => `${SOURCE_VERBS[source] ?? source} ${count} 次`)
  const qqPart = groupMessages || privateMessages
    ? `收到 QQ 群消息 ${groupMessages} 条${topTopics.length ? `（聊过：${topTopics.join('、')}）` : ''}、私聊 ${privateMessages} 条（仅记次数，正文不进公共上下文）`
    : ''
  const bodyParts = [...nonQqParts, qqPart].filter(Boolean)
  // 每轮前缀保持极简：只展示今日主动创作/学习足迹；无主动足迹时不额外占位
  const lifeSummary = nonQqParts.length
    ? `- 今日足迹：${nonQqParts.join('；')}。`
    : ''

  return {
    available: true,
    day,
    counts,
    qq: { groupMessages, privateMessages, groupTopics: topTopics },
    timeline,
    summary: todayEvents.length ? `${CROSS_WORLD_TEXT.title}（${day}）：${bodyParts.join('；')}` : CROSS_WORLD_TEXT.empty,
    lifeSummary,
  }
}

export class CrossWorldAggregator {
  constructor(private readonly timezone: string) {}

  async today(host: WorldHost | null, now = Date.now()): Promise<CrossWorldTrace> {
    if (!host?.store?.range) {
      return {
        available: false,
        day: dayString(now, this.timezone),
        counts: {},
        qq: { groupMessages: 0, privateMessages: 0, groupTopics: [] },
        timeline: [],
        summary: CROSS_WORLD_TEXT.unavailable,
        lifeSummary: CROSS_WORLD_TEXT.unavailable,
      }
    }
    try {
      const fromTs = localMidnightIso(dayString(now, this.timezone), this.timezone)
      const events = await host.store.range({ origin: 'external', fromTs, limit: 1500 })
      return aggregateTodayEvents(events, this.timezone, now)
    } catch {
      return {
        available: false,
        day: dayString(now, this.timezone),
        counts: {},
        qq: { groupMessages: 0, privateMessages: 0, groupTopics: [] },
        timeline: [],
        summary: CROSS_WORLD_TEXT.unavailable,
        lifeSummary: CROSS_WORLD_TEXT.unavailable,
      }
    }
  }
}
