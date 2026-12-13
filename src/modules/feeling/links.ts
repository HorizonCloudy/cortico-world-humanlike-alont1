/**
 * 联动日志：把「谁在什么时候因为什么拨了谁」按时间记下来，供养成台展示与排查。
 *
 * 只记录、不参与任何决策：任何一条联动失败或被闸门拦掉，这里都照实写一行，
 * 方便你看清「内在情绪」到底跟哪些模块在互相影响。写盘走 300ms 防抖。
 */
import { createDebouncedJsonWriter, readJsonSafe } from '../../store-util.ts'

export type FeelingLinkKind =
  | 'affinity→feeling'
  | 'emotion→feeling'
  | 'appraisal→feeling'
  | 'feeling→pulse'
  | 'feeling→life'
  | 'feeling→energy'
  | 'feeling→affinity'
  | 'feeling→rhythm'
  | 'rhythm→feeling'
  | 'life→feeling'
  | 'mind→feeling'
  | 'voice→feeling'
  | 'studio→feeling'
  | 'model→feeling'

export interface FeelingLinkEntry {
  at: string
  kind: FeelingLinkKind
  detail: string
}

interface LinkFile {
  version: 1
  entries: FeelingLinkEntry[]
}

const MAX_ENTRIES = 120

export class FeelingLinkLog {
  private entries: FeelingLinkEntry[] = []
  private readonly writer: ReturnType<typeof createDebouncedJsonWriter>

  constructor(private readonly file: string) {
    this.writer = createDebouncedJsonWriter(file, 300, 1)
    this.load()
  }

  push(kind: FeelingLinkKind, detail: string): void {
    const text = String(detail ?? '').trim()
    if (!text) return
    this.entries.push({ at: new Date().toISOString(), kind, detail: text.slice(0, 240) })
    if (this.entries.length > MAX_ENTRIES) this.entries = this.entries.slice(-MAX_ENTRIES)
    this.writer.schedule({ version: 1, entries: this.entries } satisfies LinkFile)
  }

  /** 最近的 n 条，按时间正序（旧的在前）。 */
  recent(n = 20): FeelingLinkEntry[] {
    const size = Math.max(0, Math.floor(n))
    return size === 0 ? [] : this.entries.slice(-size)
  }

  get size(): number {
    return this.entries.length
  }

  clear(): void {
    this.entries = []
    this.writer.schedule({ version: 1, entries: [] } satisfies LinkFile)
  }

  flush(): void {
    try { this.writer.flush() } catch { /* 落盘失败不影响运行时联动 */ }
  }

  reload(): void {
    this.load()
  }

  private load(): void {
    const raw = readJsonSafe<LinkFile | null>(this.file, () => null, 'feeling-links.json')
    const list = raw && Array.isArray(raw.entries) ? raw.entries : []
    this.entries = list
      .filter((item): item is FeelingLinkEntry => !!item && typeof item.detail === 'string' && typeof item.kind === 'string')
      .slice(-MAX_ENTRIES)
  }
}
