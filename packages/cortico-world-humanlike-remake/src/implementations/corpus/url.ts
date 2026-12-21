/**
 * 导入侧的网址守卫与抓取：只走 http/https，拒绝内网与本机地址，逐跳复核重定向。
 *
 * 地址分类与受守卫请求的骨架在 `src/net/`（与 FFA 配对共用）；这里只保留
 * 语料导入自己的策略：允许 http/https、不设主机允许清单、手动跟随重定向。
 *
 * TOCTOU：DNS 解析与真正的连接之间仍可能被换地址（fetch 端口只接受 URL，不能把
 * 连接钉在已解析的 IP 上）。这里做契约字面要求的「解析后再核」：请求前核一次，
 * 拿到响应后再核一次，地址变了就丢弃响应；不声称两者已经完全绑定。
 *
 * 超时、字节上限、不重试；每一跳都过守卫。端口只给 text()，所以正文是先读后量：
 * 声明了 content-length 的先核，读到的再按实际字节核（后置检查，不是流式截断）。
 */
import type { FetchPort } from '../../registry.ts';
import {
  defaultResolve,
  guardedText,
  guardedUrl,
  type ResolveHost,
} from '../../net/guarded.ts';
import { FETCH_MAX_BYTES, FETCH_TIMEOUT_MS, MAX_REDIRECTS } from './types.ts';
import { CorpusImportError } from './text.ts';

// 地址分类已移入共享网络模块；这里继续导出，旧的导入路径不变。
export { defaultResolve };
export type { ResolveHost };

/** 网址守卫：协议、凭据、主机字面量与解析结果都要过。每一跳重定向都调用它。 */
export async function assertSafeTarget(raw: string, resolve: ResolveHost = defaultResolve): Promise<URL> {
  return guardedUrl(raw, {
    protocols: ['http:', 'https:'],
    resolve,
    deny: (message) => new CorpusImportError(message),
  });
}

/** 展示用来源：只留协议、主机与路径；查询串与凭据不进状态。 */
export function maskedUrl(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

export interface FetchedText {
  readonly text: string;
  readonly finalUrl: string;
  readonly bytes: number;
}

export interface FetchCorpusOptions {
  readonly port: FetchPort;
  readonly signal?: AbortSignal;
  readonly resolve?: ResolveHost;
  /** 测试可以缩短；生产用 FETCH_TIMEOUT_MS。 */
  readonly timeoutMs?: number;
  /** 响应字节上限；缺省 FETCH_MAX_BYTES。导入 Playbook bundle 时用更大的 bundle 上限。 */
  readonly maxBytes?: number;
}

const timeoutError = (milliseconds: number): CorpusImportError =>
  new CorpusImportError(`请求超时或已中止（${milliseconds} 毫秒）：只试了一次，没有重试。`);

/**
 * 一次导入抓取：手动跟随重定向，每一跳重新过守卫；超时、不重试、响应有字节上限。
 * 返回最终地址，调用方据此记录脱敏来源。
 */
export async function fetchCorpusUrl(
  raw: string,
  options: FetchCorpusOptions,
): Promise<FetchedText> {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? FETCH_MAX_BYTES;
  const resolve = options.resolve ?? defaultResolve;
  if (options.signal?.aborted) throw new CorpusImportError('已中止：没有发出请求。');
  let current = raw;
  // 一次调用一个总预算：每跳只分到剩下的时间，重定向不能把 8 秒变成 32 秒。
  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (options.signal?.aborted) throw new CorpusImportError('已中止：没有发出请求。');
    const left = deadline - Date.now();
    if (left <= 0) throw timeoutError(timeoutMs);
    const reply = await guardedText({
      fetch: options.port,
      url: current,
      resolve,
      protocols: ['http:', 'https:'],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      timeoutMs: left,
      maxBytes,
      redirect: 'manual',
      failures: {
        address: (message) => new CorpusImportError(message),
        tooLarge: (message) => new CorpusImportError(message),
        aborted: () => timeoutError(timeoutMs),
        timeout: () => timeoutError(timeoutMs),
      },
    });
    if (reply.status >= 300 && reply.status < 400) {
      if (reply.location.trim() === '') {
        throw new CorpusImportError(`HTTP ${reply.status} 没有跳转地址，拒绝导入。`);
      }
      current = new URL(reply.location, reply.url).toString();
      continue;
    }
    if (!reply.ok) {
      throw new CorpusImportError(`HTTP ${reply.status}：只试了一次，没有重试。`);
    }
    return {
      text: reply.text,
      finalUrl: reply.url,
      bytes: new TextEncoder().encode(reply.text).length,
    };
  }
  throw new CorpusImportError(`跳转超过 ${MAX_REDIRECTS} 次，拒绝导入。`);
}
