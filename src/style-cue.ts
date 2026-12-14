import type { EventEnvelope, RunPhase, WorldHost } from 'cortico/core/types.ts'
import { chatStyleTip, skipChatStyle } from './hygiene.ts'
import { RepeatStyle, type StyleSample } from './repeat-style.ts'
import { isWorkRequest } from './scenes.ts'
import { chatText } from './chat-events.ts'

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

/** 原生 QQ 把消息号、群名和昵称放在正文前。仅对核实过的信封去头，保留正文中的 # 命令。 */
function incomingText(e: EventEnvelope): string {
  const text = chatText(e)
  if (e.source !== 'qq' || typeof e.meta?.messageText === 'string') return text
  const head = /^(?:#(-?\d{1,22}) )?\[(私聊|群「[^\r\n]{1,160}」) \d\d?:\d\d\] ([^\r\n]{1,160}?)\((\d{1,22})\): /u.exec(text.slice(0, 512))
  if (!head) return text
  if ((head[2] === '私聊') !== room(e)?.startsWith('qq/private:')) return ''
  if (e.meta?.message_id != null && head[1] !== String(e.meta.message_id)) return ''
  if (e.meta?.user_id != null && head[4] !== String(e.meta.user_id)) return ''
  if (e.meta?.sender_name != null && head[3] !== e.meta.sender_name) return ''
  const body = text.slice(head[0].length)
  return e.type === 'qq.transcript' ? body.replace(/^\[QQ语音转写\] /u, '') : body
}

/** 会话只有一个，且确实收到了下一轮来信，才检查已受理的上一条。 */
function incoming(events: readonly EventEnvelope[]) {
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
  return { first, fresh, key, chat: JSON.stringify([first.run, key]) }
}

function sample(
  events: readonly EventEnvelope[],
  batch: NonNullable<ReturnType<typeof incoming>>,
  calibrating: boolean,
): StyleSample | null {
  const { first, key, chat } = batch
  const reply = [...events]
    .reverse()
    .find((e) => !e.ephemeral && e.origin === 'external' && sent(e) && e.run === first.run && room(e) === key)
  if (!reply || reply.cursor >= first.cursor) return null
  if (events.some((e) => e.type === 'qq.recall' && e.run === first.run && room(e) === key)) return null
  const age = Date.parse(first.ts) - Date.parse(reply.ts)
  // Better 的 OneBot 消息时间只有整秒，平台受理回执精确到毫秒。
  const sameSecond =
    first.source === 'qqbot' &&
    first.meta?.messageTs === first.ts &&
    Date.parse(first.ts) === Math.floor(Date.parse(reply.ts) / 1000) * 1000
  if (!Number.isFinite(age) || (age < 0 && !sameSecond) || age > MAX_AGE) return null
  let body: string
  if (reply.source === 'qq') {
    const head = /^(?:#(-?\d{1,22}) )?\[(私聊|群「[^\r\n]{1,160}」) \d\d?:\d\d\] 你: /u.exec(reply.text)
    if (!head || (head[2] === '私聊') !== key.startsWith('qq/private:')) return null
    if (reply.meta?.message_id != null && head[1] !== String(reply.meta.message_id)) return null
    body = reply.text.slice(head[0].length)
  } else {
    // Accepted QQ Better receipts carry the delivered body in meta.text.
    // Earlier adapters can use messageText. The event's display text includes the envelope.
    const delivered = reply.meta?.text
    const normalized = reply.meta?.messageText
    if (delivered != null && normalized != null && delivered !== normalized) return null
    const text = delivered ?? normalized
    if (typeof text !== 'string') return null
    body = text
  }
  if (!body.trim()) return null
  const tip = chatStyleTip(body.trim(), calibrating)
  return {
    chat,
    at: Date.parse(reply.ts),
    tip: tip ? '〔本轮语感〕' + tip.replace(/^## 聊天语感\n/, '') : null,
  }
}

/** 默认只提醒明确话术。可选校准按同类重复累计，不留原句。 */
export function nextStyle(events: readonly EventEnvelope[], repeat?: RepeatStyle, model = ''): string | null {
  const batch = incoming(events)
  if (!batch || batch.fresh.some((e) => {
    const text = incomingText(e)
    return isWorkRequest(text) || skipChatStyle(text)
  })) {
    repeat?.disconnect()
    return null
  }
  const previous = sample(events, batch, !!repeat)
  return repeat ? repeat.observe(model, batch.chat, previous) : (previous?.tip ?? null)
}

/** A single waiting renderer rides the next real batch. It never starts a model turn. */
export class StyleCue {
  private cursor = 0
  private epoch = 0
  private pending = false
  private batch?: { end: number; interleaved: boolean }
  private stopped = false
  private warned = false
  private readonly repeat = new RepeatStyle()
  private selectedModel = ''

  constructor(
    private readonly host: WorldHost,
    private readonly enabled: () => boolean,
    private readonly repeatOnly: () => boolean = () => false,
  ) {
    this.reset()
  }

  private warn() {
    if (!this.warned) this.host.log?.warn?.('人味：本轮语感提醒不可用，保留正常聊天。')
    this.warned = true
  }

  clearCalibration() {
    this.repeat.clear()
    this.selectedModel = ''
  }

  private model(): string {
    try {
      const value = this.host.modelFacts?.model()
      return typeof value === 'string' ? value.trim() : ''
    } catch {
      return ''
    }
  }

  reset() {
    this.clearCalibration()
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
      if (phase.state === 'model' && this.repeatOnly()) {
        const model = this.model()
        if (!this.enabled() || model !== this.selectedModel) this.repeat.disconnect()
        this.selectedModel = model
      }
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
    this.clearCalibration()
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
            if (!batch || from < 1 || batch.end < from || batch.interleaved || !this.enabled()) {
              this.repeat.disconnect()
              return null
            }
            const active = this.epoch
            // Another batch may have been archived already. Never consume pending events.
            let high = batch.end
            await this.host.drainPendingEvents((e) => {
              if (e.cursor >= from && e.cursor <= high) high = e.cursor - 1
              return false
            })
            if (active !== this.epoch || this.stopped || !this.enabled()) return null
            this.cursor = high
            if (high < from || high - from >= WINDOW) {
              this.repeat.disconnect()
              return null
            }
            const events = this.host.store.range({ fromCursor: from, toCursor: high, limit: WINDOW })
            if (!this.repeatOnly()) return nextStyle(events)
            this.selectedModel = this.model()
            return nextStyle(events, this.repeat, this.selectedModel)
          } catch {
            this.repeat.disconnect()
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
