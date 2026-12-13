/**
 * 内部轻量事件总线：解耦子模块之间的软联动，避免总装层写满嵌套回调。
 */
export interface HumanlikeBusEvents {
  'affinity:moodImpact': { delta: number; reason: string; isFavored: boolean }
  'affinity:emotionAdded': { account: string; kind: 'happy' | 'upset'; intensity: number; favored: boolean }
  'rhythm:feedback': { accepted: boolean }
  'life:reached': { target: string; isFavored: boolean }
  'mind:done': { text: string }
  'voice:learned': { scene: string; count: number }
  'action:footprint': { kind: 'qzone' | 'file' | 'sticker' | 'draw'; summary: string }
}

type BusHandler<T> = (payload: T) => void

export class HumanlikeBus {
  private readonly listeners = new Map<keyof HumanlikeBusEvents, Set<BusHandler<never>>>()

  on<K extends keyof HumanlikeBusEvents>(event: K, handler: BusHandler<HumanlikeBusEvents[K]>): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(handler as BusHandler<never>)
    return () => {
      set?.delete(handler as BusHandler<never>)
    }
  }

  emit<K extends keyof HumanlikeBusEvents>(event: K, payload: HumanlikeBusEvents[K]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const handler of set) {
      try {
        ;(handler as BusHandler<HumanlikeBusEvents[K]>)(payload)
      } catch {
        /* 单条联动失败不阻塞主流程 */
      }
    }
  }

  clear(): void {
    this.listeners.clear()
  }
}
