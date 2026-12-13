import type { EventEnvelope, EventStoreReader } from 'cortico/core/types.ts'
import { isInboundChatMessage } from './modules/affinity/world.ts'

interface Attempt {
  cursor: number
  at: number
  pocketId?: string
  accepted?: boolean
}

/**
 * QQ 的收发事件没有 life.reach 调用 ID。只关联同一私聊里紧随邀请的第一条受理回执。
 * 对方先开口、失败或超时都放弃匹配。不会自动推断某条兴趣已经聊过。
 */
export class ReachReceipts {
  private readonly pending = new Map<string, Attempt>()
  constructor(
    private readonly onAccepted: (channel: string, at: number) => void,
    private readonly now: () => number = Date.now,
  ) {}

  private prune(): void {
    const limit = this.now() - 10 * 60_000
    for (const [channel, item] of this.pending) if (item.at < limit) this.pending.delete(channel)
  }

  offer(event: EventEnvelope): void {
    const account = event.meta?.qqRecipient
    const at = Date.parse(event.ts)
    if (event.type !== 'life.reach' || event.origin !== 'internal' || typeof account !== 'string'
      || !/^[1-9]\d{4,11}$/.test(account) || !Number.isFinite(at) || !Number.isSafeInteger(event.cursor)) return
    this.prune()
    if (this.pending.size >= 32) this.pending.delete(this.pending.keys().next().value!)
    this.pending.set('private:' + account, {
      cursor: event.cursor, at, pocketId: typeof event.meta?.pocketId === 'string' ? event.meta.pocketId : undefined,
    })
  }

  observe(event: EventEnvelope): void {
    if (!this.pending.size || event.origin !== 'external' || event.source !== 'qqbot'
      || event.contextDelivery === 'archive-only' || event.ephemeral) return
    this.prune()
    const channel = event.senderKey ?? ''
    const item = this.pending.get(channel)
    if (!item || item.accepted || !Number.isSafeInteger(event.cursor) || event.cursor <= item.cursor) return
    if (isInboundChatMessage(event)) { this.pending.delete(channel); return }
    if (event.type !== 'qq.sent' || event.meta?.direction !== 'outbound') return
    const at = Date.parse(event.ts)
    if (event.meta.delivery !== 'accepted' || (event.meta.segmentIndex ?? 1) !== 1
      || !Number.isFinite(at) || at < item.at || at - item.at > 10 * 60_000) {
      this.pending.delete(channel)
      return
    }
    item.accepted = true
    this.onAccepted(channel, Math.min(this.now(), at))
  }

  /** shared 可能在运行阶段通知之前到达，补看同频道的同期回执。 */
  confirmed(pocketId: string, channel: string, store?: EventStoreReader): boolean {
    this.prune()
    const item = this.pending.get(channel)
    if (!item || item.pocketId !== pocketId) return false
    if (!item.accepted && store) {
      try {
        const events = store.range({ senderKey: channel, source: 'qqbot', origin: 'external', fromCursor: item.cursor + 1 })
        for (const e of events) this.observe(e)
      } catch { return false }
    }
    return item.accepted === true
  }

  clear(): void { this.pending.clear() }
}
