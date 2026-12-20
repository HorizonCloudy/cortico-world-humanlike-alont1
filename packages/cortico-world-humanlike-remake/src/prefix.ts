/**
 * 静态前缀的按包缓存（#61）。
 *
 * 组合下每个包有自己的 last-known-good：一个包读取失败不能把别的包的前缀清空，
 * 也不能让整体从有内容变空再变回（那会打碎 KV 缓存）。
 *
 * 规则与单包时一致，只是按包分层：
 * - 本包加载成功：替换该包的缓存；
 * - 本包加载失败但该包有上一份好前缀：沿用并标 stale（附原因）；
 * - 本包从未成功过：空并附原因。
 * 包被卸载时由 prune 删掉它的缓存：卸载后不再注入它的内容。
 */

import type { LoadedPack, PackLoadResult } from './loader.ts'

export interface PrefixSnapshot {
  readonly text: string
  readonly status: 'ok' | 'stale' | 'empty'
  readonly reason?: string
}

interface PackEntry {
  readonly lastGood?: string
  readonly snapshot: PrefixSnapshot
}

const EMPTY: PrefixSnapshot = { text: '', status: 'empty' }

export class PackPrefixCache {
  private readonly packs = new Map<string, PackEntry>()

  /** 刷新一个包的前缀；render 只在加载成功时调用。 */
  refresh(packId: string, load: PackLoadResult, render: (pack: LoadedPack) => string): void {
    const current = this.packs.get(packId)
    if (load.ok) {
      const text = render(load.pack)
      this.packs.set(packId, {
        lastGood: text,
        snapshot: text === '' ? { text, status: 'empty' } : { text, status: 'ok' },
      })
      return
    }
    if (current?.lastGood !== undefined) {
      this.packs.set(packId, {
        lastGood: current.lastGood,
        snapshot: { text: current.lastGood, status: 'stale', reason: load.reason },
      })
      return
    }
    this.packs.set(packId, { snapshot: { text: '', status: 'empty', reason: load.reason } })
  }

  /** 卸载的包不再保留缓存：它的内容不能继续注入。 */
  prune(current: ReadonlySet<string>): void {
    for (const packId of [...this.packs.keys()]) {
      if (!current.has(packId)) this.packs.delete(packId)
    }
  }

  snapshot(packId: string): PrefixSnapshot {
    return this.packs.get(packId)?.snapshot ?? EMPTY
  }

  /** 按挂载顺序拼接各包前缀；空段省略，段之间空行。 */
  text(order: readonly string[]): string {
    return order
      .map((packId) => this.snapshot(packId).text)
      .filter((text) => text !== '')
      .join('\n\n')
  }

  /**
   * 汇总状态（状态灯用）：任一段 stale 就是 stale（整体仍在注入旧内容），
   * 否则有 ok 就是 ok，否则 empty 并带上第一个原因。
   */
  combined(order: readonly string[]): PrefixSnapshot {
    const snapshots = order.map((packId) => this.snapshot(packId))
    const text = this.text(order)
    const stale = snapshots.find((item) => item.status === 'stale')
    if (stale !== undefined) {
      return {
        text,
        status: 'stale',
        ...(stale.reason === undefined ? {} : { reason: stale.reason }),
      }
    }
    if (snapshots.some((item) => item.status === 'ok')) return { text, status: 'ok' }
    const reason = snapshots.find((item) => item.reason !== undefined)?.reason
    return { text, status: 'empty', ...(reason === undefined ? {} : { reason }) }
  }
}
