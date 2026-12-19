/**
 * 内容分发的凭据消费助手（World 侧）：只调配置里登记的服务基址。
 *
 * 本票不发明服务端 API：没有 serviceBaseUrl 时明确「未支持」；总开关关闭时零请求；
 * 有基址时也只接受相对路径，拼出的地址必须仍在基址的 origin 与路径前缀内。
 * 每次请求带 Bearer 安装凭据；响应回显凭据即丢弃。
 * 非 2xx 是返回值（ok=false），不是异常：调用方要能看到服务的拒绝。
 */
import type { FetchPort } from '../registry.ts';
import { guardedRequest, httpsBaseUrl, type ResolveHost } from './net.ts';
import {
  FFA_ISSUER,
  FfaPairingError,
  assertFfaEnabled,
  type FfaInstallationCredential,
  type FfaPairingConfig,
} from './types.ts';

export interface ServicePorts {
  readonly config: () => FfaPairingConfig;
  readonly fetch: FetchPort;
  /** 已保存并核验过的安装凭据；没有或过期时返回 undefined 也行，这里再判一次。 */
  readonly credential: () => FfaInstallationCredential | undefined;
  readonly resolve?: ResolveHost;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface ServiceRequest {
  readonly method?: string;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** 只回状态与正文；不回头、不回请求、不回凭据。ok 按真实状态码算。 */
export interface ServiceReply {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
}

/**
 * 相对路径 → 绝对地址：必须留在配置基址的 origin 与路径前缀内。
 * 基址先规范化（主机小写、默认端口去掉、末尾斜杠去掉）；
 * 再拒绝明显的越界写法，最后由 URL 规范化后的前缀复核兜底（%2e%2e 会被规范化）。
 */
function targetOf(baseRaw: string, path: string): URL {
  if (typeof path !== 'string' || path === '' || !path.startsWith('/')) {
    throw new FfaPairingError('service_path_denied', '路径必须以 / 开头，且只能是相对路径。');
  }
  if (
    path.startsWith('//') ||
    path.includes('\\') ||
    path.includes('..') ||
    path.includes('#') ||
    /[\u0000-\u001f]/.test(path)
  ) {
    throw new FfaPairingError('service_path_denied', '路径含越界或非法字符，已拒绝。');
  }
  const base = httpsBaseUrl(
    baseRaw,
    '内容服务基址（ffaPairing.serviceBaseUrl）',
    (message) => new FfaPairingError('config_invalid', message),
  );
  const baseUrl = new URL(base);
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  let target: URL;
  try {
    target = new URL(base + path);
  } catch {
    throw new FfaPairingError('service_path_denied', '路径无法拼成合法地址，已拒绝。');
  }
  if (target.origin !== baseUrl.origin || target.username !== '' || target.password !== '') {
    throw new FfaPairingError('service_path_denied', '路径试图离开配置的服务基址，已拒绝。');
  }
  if (basePath !== '' && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
    throw new FfaPairingError('service_path_denied', '路径试图离开配置的服务基址，已拒绝。');
  }
  return target;
}

/** 一次受守卫的服务请求：单基址、Bearer 凭据、不重定向、不重试。 */
export async function serviceFetch(
  ports: ServicePorts,
  path: string,
  request: ServiceRequest = {},
): Promise<ServiceReply> {
  const cfg = ports.config();
  // 总开关关闭时零请求：连基址与凭据都不读。
  assertFfaEnabled(cfg);
  if (cfg.serviceBaseUrl === '') {
    throw new FfaPairingError(
      'service_not_supported',
      '本版未支持内容分发：没有配置 ffaPairing.serviceBaseUrl。',
    );
  }
  const credential = ports.credential();
  if (credential === undefined) {
    throw new FfaPairingError('not_paired', '没有可用的安装凭据：先完成 FFA 配对并确认保存。');
  }
  const now = (ports.now ?? Date.now)();
  if (credential.expiresAt <= now) {
    throw new FfaPairingError('credential_expired', '安装凭据已过期：重新配对，不支持静默续期。');
  }
  if (credential.issuer !== FFA_ISSUER) {
    throw new FfaPairingError('credential_invalid', '安装凭据的 issuer 不是 https://ffahub.net，已拒绝。');
  }
  if (cfg.serviceId === '' || credential.audience !== cfg.serviceId) {
    throw new FfaPairingError('credential_invalid', '安装凭据的 audience 与当前服务 id 不一致，已拒绝。');
  }
  const target = targetOf(cfg.serviceBaseUrl, path);
  // 调用方不能覆盖凭据（任意大小写都不行）。
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (key.toLowerCase() === 'authorization') continue;
    extra[key] = value;
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...extra,
    // 最后写入：调用方不能覆盖凭据，也不能把请求引到别的主机。
    authorization: `Bearer ${credential.accessToken}`,
  };
  const reply = await guardedRequest({
    fetch: ports.fetch,
    url: target.toString(),
    allowHosts: [target.hostname],
    ...(ports.resolve === undefined ? {} : { resolve: ports.resolve }),
    ...(request.method === undefined ? {} : { method: request.method }),
    headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(ports.signal === undefined ? {} : { signal: ports.signal }),
    ...(ports.timeoutMs === undefined ? {} : { timeoutMs: ports.timeoutMs }),
    ...(ports.maxBytes === undefined ? {} : { maxBytes: ports.maxBytes }),
    // 非 2xx 交给调用方：ServiceReply.ok 必须反映真实状态。
    failOnHttpError: false,
  });
  // 服务端不得把凭据原样回显；回显即整份响应作废。
  if (reply.text.includes(credential.accessToken)) {
    throw new FfaPairingError('response_invalid', '服务响应回显了安装凭据，已丢弃。');
  }
  return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, text: reply.text };
}
