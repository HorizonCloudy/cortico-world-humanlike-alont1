import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts'

/** QQ Better 的 text 是给模型看的完整信封，messageText 才是这位发言人写的内容。 */
export function chatText(event: { text?: unknown; meta?: Record<string, unknown> }): string {
  const text = event.meta?.messageText
  if (typeof text === 'string') return text
  // Final 群聊信封可能附带历史、其他人的引文或投递说明，不能据此判断本人的口气。
  if (typeof event.meta?.conv === 'string' && event.meta.conv.startsWith('group:')
    && (event.meta.channel === 'qq' || event.meta.senderPrivate || event.meta.messages)) return ''
  return typeof event.text === 'string' ? event.text : ''
}

export function chatSpeaker(meta: Record<string, unknown> = {}): string {
  const sender = meta.sender && typeof meta.sender === 'object' ? meta.sender as Record<string, unknown> : {}
  const user = meta.user && typeof meta.user === 'object' ? meta.user as Record<string, unknown> : {}
  for (const id of [sender.openid, meta.senderId, meta.userId, meta.sender_id, meta.user_id, meta.user, user.id]) {
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return String(id)
    if (typeof id === 'string' && id.trim() && id.length <= 128) return id.trim()
  }
  return ''
}

/**
 * 0.2.x 的 World 没有通用入站通知。仅在运行阶段边界安排一次增量观察，
 * 不消费投递队列，不唤醒模型，不把归档位置解释为已读水位。
 */
export class ChatObserver {
  private cursor: number | undefined
  private pending?: NodeJS.Immediate
  private stopped = false
  private warned = false

  constructor(private readonly host: WorldHost, private readonly visit: (event: EventEnvelope) => void) {
    this.setBaseline()
  }

  private setBaseline(): void {
    // 初次读取暂时失败时，下次从新基线开始，避免重放挂载前历史。
    try {
      const cursor = this.host.store?.latestCursor?.()
      if (Number.isSafeInteger(cursor) && cursor >= 0 && typeof this.host.store.range === 'function') this.cursor = cursor
    } catch { this.warn() }
  }

  schedule(): void {
    if (this.stopped || this.pending) return
    if (this.cursor === undefined) { this.setBaseline(); return }
    this.pending = setImmediate(() => {
      this.pending = undefined
      try { this.observe() } catch { this.warn() }
    })
    this.pending.unref()
  }

  private observe(): void {
    if (this.stopped || this.cursor === undefined) return
    const latest = this.host.store.latestCursor()
    if (!Number.isSafeInteger(latest) || latest < 0) return
    if (latest <= this.cursor) {
      this.cursor = latest
      return
    }
    const end = Math.min(latest, this.cursor + 128)
    const events = this.host.store.range({ origin: 'external', fromCursor: this.cursor + 1, toCursor: end })
    for (const e of [...events].sort((a, b) => a.cursor - b.cursor)) {
      if (!Number.isSafeInteger(e.cursor) || e.cursor <= this.cursor || e.cursor > end) continue
      this.cursor = e.cursor
      if (e.origin !== 'external' || e.contextDelivery === 'archive-only' || e.ephemeral) continue
      try { this.visit(e) } catch { this.warn() }
    }
    this.cursor = end
    if (end < latest) this.schedule()
  }

  private warn(): void {
    if (this.warned) return
    this.warned = true
    this.host.log?.warn?.('人味：部分场景事件未能读取，已保留原有聊天流程。')
  }

  stop(): void {
    this.stopped = true
    if (this.pending) clearImmediate(this.pending)
  }
}
