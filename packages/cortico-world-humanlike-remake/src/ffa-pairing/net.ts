/**
 * 配对与内容分发共用的联网守卫：
 *
 * - 只走 https，只连允许清单里的精确主机（配置的 Hub / 服务主机 + 固定的 ffahub.net）；
 * - 生产拒绝私网、回环、链路本地地址；主机名先解析再按解析结果判，拿到响应后再核一次；
 * - 不跟随重定向（端口报错 + 状态码兜底）；
 * - 单次超时、响应字节上限、任何失败都不重试；
 * - 只返回状态与正文，不暴露响应头、流或全局对象。
 *
 * 地址分类、解析与请求骨架在 `src/net/`（与语料导入共用）。IP 字面量的口径：
 * 公网 IP 只有在显式配置进允许清单时才可用（Hub 曾提供临时 IP 入口），
 * 私网/回环/链路本地 IP 一律拒绝；主机名则连解析结果都必须是公网。
 *
 * 字节上限是后置检查：端口只给 text()，先核 content-length，读完再按实际字节核。
 * TOCTOU：只做请求前后各一次解析核对，不声称解析结果与实际连接已经完全绑定；
 * 地址变了就丢弃响应。
 */
import type { FetchPort } from '../registry.ts';
import {
  defaultResolve,
  guardedText,
  guardedUrl,
  type ResolveHost,
} from '../net/guarded.ts';
import { FFA_PAIRING_LIMITS, FfaPairingError } from './types.ts';

export { defaultResolve, httpsBaseUrl, sameBase } from '../net/guarded.ts';
export type { ResolveHost };

/** 允许清单 + 地址守卫。解析失败一律拒绝（fail-closed）。 */
export async function assertAllowedTarget(
  raw: string,
  allowHosts: readonly string[],
  resolve: ResolveHost = defaultResolve,
): Promise<URL> {
  return guardedUrl(raw, {
    allowHosts,
    resolve,
    deny: (message) => new FfaPairingError('network_denied', message),
  });
}

export interface GuardedRequestOptions {
  readonly fetch: FetchPort;
  readonly url: string;
  /** 精确主机允许清单；调用方只放配置里登记的主机与 issuer 身份主机。 */
  readonly allowHosts: readonly string[];
  readonly resolve?: ResolveHost;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  /** 测试可缩短；生产用 FFA_PAIRING_LIMITS.timeoutMs。 */
  readonly timeoutMs?: number;
  /** 响应字节上限；生产用 FFA_PAIRING_LIMITS.maxBytes。 */
  readonly maxBytes?: number;
  /**
   * 非 2xx 是否当错误；缺省 true（配对请求把失败当错误）。
   * false 时把状态交给调用方，ServiceReply.ok 才有意义。
   */
  readonly failOnHttpError?: boolean;
}

export interface GuardedReply {
  readonly status: number;
  readonly text: string;
}

/**
 * 一次受守卫请求：不重试、不跟随重定向、有超时与字节上限。
 * 失败只抛带稳定码的错误，不携带 Hub / 服务的错误原文。
 */
export async function guardedRequest(options: GuardedRequestOptions): Promise<GuardedReply> {
  const timeoutMs = options.timeoutMs ?? FFA_PAIRING_LIMITS.timeoutMs;
  const maxBytes = options.maxBytes ?? FFA_PAIRING_LIMITS.maxBytes;
  let reply: Awaited<ReturnType<typeof guardedText>>;
  try {
    reply = await guardedText({
      fetch: options.fetch,
      url: options.url,
      allowHosts: options.allowHosts,
      ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
      ...(options.method === undefined ? {} : { method: options.method }),
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      timeoutMs,
      maxBytes,
      redirect: 'error',
      failures: {
        address: (message) => new FfaPairingError('network_denied', message),
        tooLarge: (message) => new FfaPairingError('response_too_large', message),
        aborted: () => new FfaPairingError('request_aborted', '请求已中止。'),
        timeout: (milliseconds) =>
          new FfaPairingError(
            'request_timeout',
            `请求超时（${milliseconds} 毫秒）：只试了一次，没有重试。`,
          ),
      },
    });
  } catch (error) {
    if (error instanceof FfaPairingError) throw error;
    throw new FfaPairingError('request_failed', '未能取得响应：只试了一次，没有重试。');
  }
  if (reply.status >= 300 && reply.status < 400) {
    throw new FfaPairingError('redirect_rejected', '收到重定向；本版不跟随重定向。');
  }
  if (options.failOnHttpError !== false) {
    if (reply.status === 404) {
      throw new FfaPairingError('not_found', '端点不存在（HTTP 404）：只试了一次，没有重试。');
    }
    if (!reply.ok) {
      throw new FfaPairingError(
        'request_failed',
        `请求失败（HTTP ${reply.status}）：只试了一次，没有重试。`,
      );
    }
  }
  return { status: reply.status, text: reply.text };
}

/** 响应正文 → JSON 对象；失败只说自己的话，不回显正文。 */
export function jsonObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FfaPairingError('response_invalid', '响应不是合法的 JSON。');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FfaPairingError('response_invalid', '响应不是 JSON 对象。');
  }
  return value as Record<string, unknown>;
}

/**
 * Hub 成功信封：{ ok: true, result: {...} }。
 * 业务字段只在 result 里；错误信息不转发。
 */
export function hubResult(payload: Record<string, unknown>): Record<string, unknown> {
  const result = payload['result'];
  if (
    payload['ok'] !== true ||
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result)
  ) {
    throw new FfaPairingError('response_invalid', 'Hub 响应格式不符合协议。');
  }
  return result as Record<string, unknown>;
}

/** 非空字符串或 undefined。 */
export function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
