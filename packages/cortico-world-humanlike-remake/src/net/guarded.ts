/**
 * 受守卫的文本请求：地址分类、DNS 解析、超时/中止赛跑与响应字节上限。
 *
 * 语料导入与 FFA 配对共用这一份骨架；重定向策略、主机允许清单与错误类型由调用方给。
 *
 * - 只连允许清单里的精确主机（语料导入不设清单，只要求公网地址）；
 * - 生产拒绝私网、回环、链路本地地址；主机名先解析再按解析结果判，拿到响应后再核一次；
 * - 重定向策略由调用方选：`error` 交给端口拒绝跟随，`manual` 把 3xx 交给调用方逐跳处理；
 * - 单次超时、响应字节上限、任何失败都不重试。
 *
 * 字节上限是后置检查，不是流式截断：FetchResponseLike 只给 text()，所以先核
 * content-length，读完正文再按实际 UTF-8 字节核一次（与语料导入的既有口径一致）。
 *
 * TOCTOU：DNS 解析与真正的连接之间仍可能被换地址（端口只接受 URL，不能把连接钉在
 * 已解析的 IP 上）。这里做的是**仅事后核对**：请求前解析一次并记下地址集合，拿到响应后
 * 再解析一次并逐项比较；集合不同就丢弃响应并报错。它不是绑定，也不声称连接一定去往
 * 第一次解析出的地址。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FetchPort } from '../registry.ts';
import { isPrivateAddress, normalizeHost } from './address.ts';

export type ResolveHost = (host: string) => Promise<readonly string[]>;

/** 生产解析器：DNS 的全部地址。测试注入假解析器，不出网。 */
export const defaultResolve: ResolveHost = async (host) => {
  const rows = await lookup(host, { all: true });
  return rows.map((row) => row.address);
};

/** 排序去重后的地址集合：两次解析按集合比较，不受顺序影响。 */
function addressSetOf(addresses: readonly string[]): readonly string[] {
  return [...new Set(addresses.map((address) => normalizeHost(address)))].sort();
}

/** 两个解析结果是否指向同一组地址。 */
export function sameAddresses(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((address, index) => address === right[index]);
}

/** 地址守卫的失败工厂：每个调用方用自己的错误类型与稳定码。 */
export interface GuardFailures {
  readonly address: (message: string) => Error;
  readonly tooLarge: (message: string) => Error;
  readonly aborted: () => Error;
  readonly timeout: (milliseconds: number) => Error;
}

export interface UrlGuardOptions {
  readonly deny: (message: string) => Error;
  /** 精确主机允许清单；undefined 表示不限制主机（只要解析结果是公网）。 */
  readonly allowHosts?: readonly string[];
  readonly resolve?: ResolveHost;
  /** 允许的协议；缺省只允许 https。 */
  readonly protocols?: readonly string[];
}

/** 地址守卫的结果：规范化 URL 与本次解析出的地址集合。 */
export interface AddressCheckedUrl {
  readonly url: URL;
  /** 本次解析出的地址（已排序去重）；IP 字面量就是它自己。 */
  readonly addresses: readonly string[];
}

/**
 * 地址守卫：协议、凭据、主机字面量与解析结果都要过，并返回解析出的地址集合。
 * 解析失败一律拒绝（fail-closed）：解析不了就不能证明它是公网地址。
 */
export async function guardedUrlAddresses(
  raw: string,
  options: UrlGuardOptions,
): Promise<AddressCheckedUrl> {
  const protocols = options.protocols ?? ['https:'];
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw options.deny('地址格式不正确。');
  }
  if (!protocols.includes(url.protocol)) {
    throw options.deny(`只允许 ${protocols.join(' / ')} 地址。`);
  }
  if (url.username !== '' || url.password !== '') {
    throw options.deny('地址不能带用户名或密码：不把凭据发出去。');
  }
  const host = normalizeHost(url.hostname);
  if (host === '') throw options.deny('地址没有主机名。');
  if (options.allowHosts !== undefined && !options.allowHosts.map(normalizeHost).includes(host)) {
    throw options.deny(`主机不在允许清单里：${host}。`);
  }
  if (isPrivateAddress(host)) {
    throw options.deny(`拒绝内网 / 本机 / 链路本地地址：${host}。`);
  }
  if (isIP(host) !== 0) return { url, addresses: [host] };
  const resolve = options.resolve ?? defaultResolve;
  let addresses: readonly string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw options.deny(`无法解析主机名，拒绝连接：${host}。`);
  }
  if (addresses.length === 0) {
    throw options.deny(`主机名没有解析结果，拒绝连接：${host}。`);
  }
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw options.deny(`该域名解析到内网 / 本机地址（${address}），已拒绝：${host}。`);
    }
  }
  return { url, addresses: addressSetOf(addresses) };
}

/**
 * 地址守卫：协议、凭据、主机字面量与解析结果都要过。
 * 解析失败一律拒绝（fail-closed）：解析不了就不能证明它是公网地址。
 */
export async function guardedUrl(raw: string, options: UrlGuardOptions): Promise<URL> {
  return (await guardedUrlAddresses(raw, options)).url;
}

/**
 * 校验并规范化 https 基址：返回 `origin + 去掉末尾斜杠的 pathname`。
 * URL 规范化顺带处理大小写主机、默认端口 :443 与重复斜杠，
 * 调用方据此做请求与身份地址比较。
 */
export function httpsBaseUrl(raw: string, label: string, deny: (message: string) => Error): string {
  if (raw.trim() === '') throw deny(`${label}未配置。`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw deny(`${label}不是合法网址。`);
  }
  if (url.protocol !== 'https:') throw deny(`${label}必须是 https。`);
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw deny(`${label}不能带用户名、密码、查询串或片段。`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** 两个地址的 origin 与（去掉末尾斜杠的）路径是否相同；用于核对授权地址。 */
export function sameBase(left: string, right: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(left);
    b = new URL(right);
  } catch {
    return false;
  }
  const trim = (path: string): string => path.replace(/\/+$/, '');
  return a.origin === b.origin && trim(a.pathname) === trim(b.pathname);
}

/** 赛跑用的中止哨兵：不携带任何调用方的错误类型。 */
class AbortedRace {}

/** 与中止信号赛跑：端口或解析器不遵守 abort 时也不让调用无限挂住。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new AbortedRace());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new AbortedRace());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface GuardedTextRequest {
  readonly fetch: FetchPort;
  readonly url: string;
  readonly failures: GuardFailures;
  readonly allowHosts?: readonly string[];
  readonly resolve?: ResolveHost;
  readonly protocols?: readonly string[];
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  /** 传给端口的重定向策略；3xx 一律原样返回给调用方判。 */
  readonly redirect: 'error' | 'manual';
}

export interface GuardedTextReply {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  /** 3xx 时的 location；没有就是空串。 */
  readonly location: string;
  /** 本次请求的规范化地址。 */
  readonly url: string;
}

/**
 * 一次受守卫请求：不重试，有超时与字节上限。
 * 地址/上限/超时/中止用调用方给的工厂转成它自己的错误；端口抛出的其它错误原样上抛。
 */
export async function guardedText(options: GuardedTextRequest): Promise<GuardedTextReply> {
  const { failures } = options;
  const signal = options.signal;
  if (signal?.aborted) throw failures.aborted();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const guard = (raw: string): Promise<AddressCheckedUrl> =>
    guardedUrlAddresses(raw, {
      deny: failures.address,
      ...(options.allowHosts === undefined ? {} : { allowHosts: options.allowHosts }),
      ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
      ...(options.protocols === undefined ? {} : { protocols: options.protocols }),
    });
  try {
    // DNS 解析也放进同一个 race：解析器不认 signal 时调用也不会无限挂住。
    const checked = await raceAbort(guard(options.url), controller.signal);
    const url = checked.url;
    if (signal?.aborted) throw failures.aborted();
    const response = await raceAbort(
      options.fetch(url.toString(), {
        signal: controller.signal,
        redirect: options.redirect,
        ...(options.method === undefined ? {} : { method: options.method }),
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        ...(options.body === undefined ? {} : { body: options.body }),
      }),
      controller.signal,
    );
    // 仅事后核对：重新解析并与第一次的地址集合比较，不同就丢弃响应。
    // 这挡不住「解析与连接之间被换一次又换回来」，也不声称连接已绑定到某个 IP。
    const rechecked = await raceAbort(guard(url.toString()), controller.signal);
    if (!sameAddresses(checked.addresses, rechecked.addresses)) {
      throw failures.address(
        `请求期间 ${url.hostname} 的解析地址变了（${checked.addresses.join('、') || '无'} → ${rechecked.addresses.join('、') || '无'}），已丢弃响应。`,
      );
    }
    if (response.status >= 300 && response.status < 400) {
      // 3xx 的正文对我们没有用处：不读、不量，交给调用方按策略处理。
      return {
        status: response.status,
        ok: response.ok,
        text: '',
        location: response.headers?.get('location') ?? '',
        url: url.toString(),
      };
    }
    const declared = Number(response.headers?.get('content-length') ?? Number.NaN);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      throw failures.tooLarge(`响应声明 ${declared} 字节，超过上限 ${options.maxBytes}，已丢弃。`);
    }
    const text = await raceAbort(response.text(), controller.signal);
    // 后置检查：端口只给整段正文，没有流式读取，读完再量。
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > options.maxBytes) {
      throw failures.tooLarge(`响应 ${bytes} 字节，超过上限 ${options.maxBytes}，已丢弃。`);
    }
    return { status: response.status, ok: response.ok, text, location: '', url: url.toString() };
  } catch (error) {
    if (error instanceof AbortedRace || controller.signal.aborted) {
      throw signal?.aborted ? failures.aborted() : failures.timeout(options.timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
