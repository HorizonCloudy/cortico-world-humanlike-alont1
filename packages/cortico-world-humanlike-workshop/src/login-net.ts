/**
 * 登录联网的唯一出口：https + 允许清单 + 禁重定向 + 超时 + 响应字节上限。
 *
 * 只给 login/ 用。网络默认关，调用方必须先过「登录已启用 / 方式已配置 / 本次显式同意」
 * 三道闸；这里只负责单次请求本身的边界。任何失败都不重试（尤其 404）：调用方拿到失败就停。
 *
 * 允许清单是主机名精确匹配，不是后缀匹配；IP 字面量、localhost 与私网名字先于清单被拒，
 * 这样错误原因能直接说清是「不允许的地址」而不是笼统的「不在清单」。
 */

/** 允许访问的主机，逐字比较（小写）。 */
export const LOGIN_ALLOWED_HOSTS = ['github.com', 'api.github.com', 'ffahub.net'] as const;

/** 单请求超时。 */
export const LOGIN_TIMEOUT_MS = 10_000;

/** 单响应正文上限。 */
export const LOGIN_MAX_BYTES = 64 * 1024;

/** 稳定错误码：面板只显示码与原因，不回显响应原文。 */
export type LoginErrorCode =
  | 'E_LOGIN_URL'
  | 'E_LOGIN_NETWORK'
  | 'E_LOGIN_HTTP'
  | 'E_LOGIN_TIMEOUT'
  | 'E_LOGIN_LIMIT'
  | 'E_LOGIN_JSON'
  | 'E_LOGIN_CANCELLED'
  | 'E_LOGIN_DISABLED'
  | 'E_LOGIN_CONSENT'
  | 'E_LOGIN_CONFIG'
  | 'E_LOGIN_STATE'
  | 'E_LOGIN_TOKEN';

export interface LoginFailure {
  readonly ok: false;
  readonly code: LoginErrorCode;
  readonly reason: string;
}

export type LoginResult<T> = { readonly ok: true; readonly value: T } | LoginFailure;

export function loginFailure(code: LoginErrorCode, reason: string): LoginFailure {
  return { ok: false, code, reason };
}

/**
 * 已知 OAuth 错误码的中文说明。键是协议里的稳定码，值是本模块自己的话：
 * 上游的 error / error_description 可能是任意文本（含内部细节），一律不转发。
 */
const OAUTH_ERROR_TEXT: Record<string, string> = {
  invalid_request: '授权请求无效',
  invalid_client: '客户端认证失败',
  invalid_grant: '授权码无效、已使用或已过期',
  unauthorized_client: '这个客户端无权使用该授权方式',
  unsupported_grant_type: '不支持这种授权方式',
  access_denied: '用户拒绝了授权',
  expired_token: '设备码已过期',
};

export function oauthErrorText(error: unknown): string {
  return typeof error === 'string' && OAUTH_ERROR_TEXT[error] !== undefined
    ? (OAUTH_ERROR_TEXT[error] as string)
    : '授权服务拒绝了请求';
}

/**
 * 测试注入的 fetch。参数只收字符串 URL（本项目从不请求 Request / URL 对象），
 * 返回值用标准 Response，便于用真实 Response 造假响应。
 */
export type LoginFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchJsonOptions {
  readonly fetch?: LoginFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

function isIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * 只放行 https、默认端口、允许清单里的主机名。
 * 拒绝：带用户名/密码、IP 字面量（v4 与 v6）、localhost / .local 一类本机或私网名字。
 * 不做 DNS 解析（不为了校验去联网）；DNS 重绑定不在本守卫能覆盖的范围内。
 */
export function checkLoginUrl(raw: string): LoginResult<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return loginFailure('E_LOGIN_URL', '不是合法网址');
  }
  if (url.protocol !== 'https:') return loginFailure('E_LOGIN_URL', `只允许 https，现在是 ${url.protocol}`);
  if (url.username !== '' || url.password !== '') {
    return loginFailure('E_LOGIN_URL', '网址不能带用户名或密码');
  }
  const host = url.hostname.toLowerCase();
  if (host.startsWith('[') || host.includes(':') || isIpv4(host)) {
    return loginFailure('E_LOGIN_URL', `不允许 IP 字面量：${host}`);
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return loginFailure('E_LOGIN_URL', `不允许本机或局域网地址：${host}`);
  }
  if (!(LOGIN_ALLOWED_HOSTS as readonly string[]).includes(host)) {
    return loginFailure('E_LOGIN_URL', `不在允许清单：${host}（只允许 ${LOGIN_ALLOWED_HOSTS.join('、')}）`);
  }
  if (url.port !== '' && url.port !== '443') {
    return loginFailure('E_LOGIN_URL', `只允许默认端口，现在是 ${url.port}`);
  }
  return { ok: true, value: url };
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // 只留一行短原因：底层错误可能带很长的栈或请求细节，不回显给面板。
  return text.split(/\r?\n/)[0]?.slice(0, 200) ?? '未知错误';
}

async function readBody(response: Response, maxBytes: number): Promise<LoginResult<string>> {
  const declared = response.headers.get('content-length');
  if (declared !== null && declared.trim() !== '') {
    const size = Number(declared);
    if (Number.isFinite(size) && size > maxBytes) {
      return loginFailure('E_LOGIN_LIMIT', `响应声明 ${size} 字节，超过 ${maxBytes} 字节上限`);
    }
  }
  if (response.body === null) return { ok: true, value: '' };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return loginFailure('E_LOGIN_LIMIT', `响应超过 ${maxBytes} 字节上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: new TextDecoder().decode(merged) };
}

/**
 * 一次 GET / POST，返回解析后的 JSON。
 * - 重定向：`redirect: 'error'`，跟到别的主机在这一层就被拒；
 * - 超时与外部 signal（World 停止、登出）都会中止请求；
 * - 非 2xx 直接失败，绝不重试；404 在原因里明说「不重试」；
 * - 正文超过上限即失败，不把整段读进内存再截断。
 */
export async function fetchJson(
  url: string,
  init: RequestInit,
  options: FetchJsonOptions = {},
): Promise<LoginResult<unknown>> {
  const target = checkLoginUrl(url);
  if (!target.ok) return target;

  const doFetch = options.fetch;
  if (doFetch === undefined) return loginFailure('E_LOGIN_NETWORK', '没有可用的 fetch');
  if (options.signal?.aborted) return loginFailure('E_LOGIN_CANCELLED', '已取消');

  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? LOGIN_MAX_BYTES;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    let response: Response;
    try {
      response = await doFetch(target.value.toString(), {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) return loginFailure('E_LOGIN_TIMEOUT', `请求超过 ${timeoutMs} 毫秒`);
      if (options.signal?.aborted) return loginFailure('E_LOGIN_CANCELLED', '已取消');
      return loginFailure('E_LOGIN_NETWORK', `请求失败：${messageOf(error)}`);
    }

    if (!response.ok) {
      if (response.status === 404) {
        return loginFailure('E_LOGIN_HTTP', 'HTTP 404（不重试）');
      }
      return loginFailure('E_LOGIN_HTTP', `HTTP ${response.status}（不重试）`);
    }

    const body = await readBody(response, maxBytes);
    if (!body.ok) return body;
    try {
      return { ok: true, value: JSON.parse(body.value) as unknown };
    } catch {
      return loginFailure('E_LOGIN_JSON', '响应不是合法 JSON');
    }
  } catch (error) {
    if (timedOut) return loginFailure('E_LOGIN_TIMEOUT', `请求超过 ${timeoutMs} 毫秒`);
    if (options.signal?.aborted) return loginFailure('E_LOGIN_CANCELLED', '已取消');
    return loginFailure('E_LOGIN_NETWORK', `请求失败：${messageOf(error)}`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
