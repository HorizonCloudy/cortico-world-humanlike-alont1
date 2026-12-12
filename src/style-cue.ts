import type { EventEnvelope, RunPhase, WorldHost } from 'cortico/core/types.ts'
import { detectAiCliche } from './hygiene.ts'

const WINDOW = 96
const MAX_AGE = 30 * 60_000

function room(e: EventEnvelope) {
  const conv = e.meta?.conv as { kind?: unknown; id?: unknown } | undefined
  if (conv && (conv.kind === 'group' || conv.kind === 'private') && /^[1-9]\d{0,21}$/.test(String(conv.id))) {
    const key = conv.kind + ':' + String(conv.id)
    if (e.source === 'qqbot' && key !== e.senderKey) return
    return e.source + '/' + key
  }
  if (!conv && e.source === 'qqbot' && /^(?:group|private):[1-9]\d{0,21}$/.test(e.senderKey ?? ''))
    return e.source + '/' + e.senderKey
  return
}
function sent(e: EventEnvelope) {
  // The native QQ World deliberately archives a confirmed send without delivering it.
  return (
    (e.source === 'qq' && e.type === 'qq.self') ||
    (e.source === 'qqbot' &&
      e.type === 'qq.sent' &&
      e.meta?.direction === 'outbound' &&
      e.meta?.delivery === 'accepted')
  )
}

/** Only a fixed style tip leaves this inspection. Never quote the conversation or a nickname. */
export function nextStyle(events: readonly EventEnvelope[]): string | null {
  const fresh = events.filter(
    (e) => e.origin === 'external' && !e.ephemeral && e.contextDelivery !== 'archive-only' && !sent(e),
  )
  const first = fresh[0]
  if (!first) return null
  const key = room(first)
  if (
    !key ||
    fresh.some(
      (e) =>
        (e.source !== 'qq' && e.source !== 'qqbot') ||
        e.run !== first.run ||
        room(e) !== key ||
        (e.type !== 'qq.message' && e.type !== 'qq.transcript') ||
        (e.source === 'qqbot' && e.meta?.direction !== 'inbound'),
    )
  )
    return null
  const reply = [...events]
    .reverse()
    .find((e) => !e.ephemeral && e.origin === 'external' && sent(e) && e.run === first.run && room(e) === key)
  if (!reply || reply.cursor >= first.cursor) return null
  if (events.some((e) => e.type === 'qq.recall' && e.run === first.run && room(e) === key)) return null
  const age = Date.parse(first.ts) - Date.parse(reply.ts)
  if (!Number.isFinite(age) || age < 0 || age > MAX_AGE) return null
  let body: string
  if (reply.source === 'qq') {
    const head = /^(?:#(-?\d{1,22}) )?\[(私聊|群「[^\r\n]{1,160}」) \d\d?:\d\d\] 你: /u.exec(reply.text)
    if (!head || (head[2] === '私聊') !== key.startsWith('qq/private:')) return null
    if (reply.meta?.message_id != null && head[1] !== String(reply.meta.message_id)) return null
    body = reply.text.slice(head[0].length)
  } else {
    if (typeof reply.meta?.messageText !== 'string') return null
    body = reply.meta.messageText
  }
  const tip = detectAiCliche(body.trim().slice(0, 80), { rpOn: true, workMode: false })
  return tip ? '〔本轮语感〕' + tip.replace(/^## 聊天语感\n/, '') : null
}

/** A single waiting renderer rides the next real batch. It never starts a model turn. */
export class StyleCue {
  private cursor = 0
  private epoch = 0
  private pending = false
  private batch?: { end: number; interleaved: boolean }
  private stopped = false
  private warned = false

  constructor(
    private readonly host: WorldHost,
    private readonly enabled: () => boolean,
  ) {
    this.reset()
  }

  private warn() {
    if (!this.warned) this.host.log?.warn?.('人味：本轮语感提醒不可用，保留正常聊天。')
    this.warned = true
  }

  reset() {
    this.epoch++
    this.pending = false
    this.batch = undefined
    this.cursor = -1
    try {
      this.cursor = this.host.store.latestCursor()
      this.arm()
    } catch {
      this.warn()
    }
  }

  phase(phase: RunPhase) {
    if (this.stopped) return
    try {
      if (phase.state === 'delivering') {
        this.batch = { end: this.host.store.latestCursor(), interleaved: phase.round !== undefined }
      } else {
        if (this.batch && !this.batch.interleaved) {
          this.cursor = this.batch.end
          this.pending = false
        }
        this.batch = undefined
        this.arm()
      }
    } catch {
      this.cursor = -1
      this.batch = undefined
      this.warn()
    }
  }

  stop() {
    this.stopped = true
    this.epoch++
    this.batch = undefined
  }

  private arm() {
    if (this.stopped || this.pending) return
    const ticket = ++this.epoch
    this.host.pushDeferred(
      {
        type: 'humanlike.style',
        origin: 'internal',
        tags: ['snapshot'],
        render: async () => {
          if (ticket !== this.epoch || this.stopped) return null
          this.pending = false
          const batch = this.batch
          this.batch = undefined
          const from = this.cursor + 1
          this.cursor = batch?.end ?? -1
          try {
            this.arm()
            if (!batch || from < 1 || batch.end < from || batch.interleaved || !this.enabled()) return null
            const active = this.epoch
            // Another batch may have been archived already. Never consume pending events.
            let high = batch.end
            await this.host.drainPendingEvents((e) => {
              if (e.cursor >= from && e.cursor <= high) high = e.cursor - 1
              return false
            })
            if (active !== this.epoch || this.stopped || !this.enabled()) return null
            this.cursor = high
            if (high < from || high - from >= WINDOW) return null
            return nextStyle(this.host.store.range({ fromCursor: from, toCursor: high, limit: WINDOW }))
          } catch {
            this.warn()
            return null
          }
        },
      },
      { trigger: 'piggyback' },
    )
    this.pending = true
  }
}
