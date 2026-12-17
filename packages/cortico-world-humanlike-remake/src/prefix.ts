/**
 * 静态前缀的 last-known-good 缓存。
 *
 * 一次瞬时读取失败不能把前缀从正文变空、下次再变回：那会打碎 KV 缓存，也让模型
 * 忽然丢掉整段固定口风。activePack 没变时沿用上一份好前缀并标记 stale；换包后失败
 * 不沿用别的包的内容。
 */
import type { LoadedPack, PackLoadResult } from './loader.ts';

export interface PrefixSnapshot {
  readonly text: string;
  readonly status: 'ok' | 'stale' | 'empty';
  readonly reason?: string;
}

export class StaticPrefixCache {
  private lastGood: { readonly activePack: string; readonly text: string } | undefined;
  private snapshot: PrefixSnapshot = { text: '', status: 'empty' };

  refresh(activePack: string, load: PackLoadResult, render: (pack: LoadedPack) => string): void {
    if (load.ok) {
      const text = render(load.pack);
      this.lastGood = { activePack, text };
      this.snapshot = text === '' ? { text, status: 'empty' } : { text, status: 'ok' };
      return;
    }
    if (this.lastGood !== undefined && this.lastGood.activePack === activePack) {
      this.snapshot = { text: this.lastGood.text, status: 'stale', reason: load.reason };
      return;
    }
    this.snapshot = { text: '', status: 'empty', reason: load.reason };
  }

  get(): PrefixSnapshot {
    return this.snapshot;
  }
}
