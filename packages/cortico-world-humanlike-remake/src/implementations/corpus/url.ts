/**
 * 导入侧的网址守卫与抓取：只走 http/https，拒绝内网与本机地址，逐跳复核重定向。
 *
 * 地址判定按解析后的字节做，不按字符串前缀：IPv4 映射/兼容 IPv6、NAT64、6to4、
 * Teredo 里内嵌的 IPv4 都要拆出来再判；`fec0::/10` 这类已废弃的站点本地段也算私有。
 * URL 规范化会把 `[::ffff:127.0.0.1]` 写成 `[::ffff:7f00:1]`，所以只认文本前缀是漏的。
 *
 * TOCTOU：DNS 解析与真正的连接之间仍可能被换地址（fetch 端口只接受 URL，不能把
 * 连接钉在已解析的 IP 上）。这里做契约字面要求的「解析后再核」：请求前核一次，
 * 拿到响应后再核一次，地址变了就丢弃响应；不声称两者已经完全绑定。
 *
 * 超时、字节上限、不重试；每一跳都过守卫。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FetchPort } from '../../registry.ts';
import {
  FETCH_MAX_BYTES,
  FETCH_TIMEOUT_MS,
  MAX_REDIRECTS,
} from './types.ts';
import { CorpusImportError } from './text.ts';

export type ResolveHost = (host: string) => Promise<readonly string[]>;

/** 生产解析器：DNS 的全部地址。测试用假解析器，不出网。 */
export const defaultResolve: ResolveHost = async (host) => {
  const rows = await lookup(host, { all: true });
  return rows.map((row) => row.address);
};

/** 本机名：这些名字不查 DNS 就拒绝。 */
const LOCAL_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local)$/;

/* ── 地址解析：只按字节判，不按字符串前缀 ───────────────────── */

function parseIpv4(text: string): number[] | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    bytes.push(value);
  }
  return bytes;
}

/**
 * IPv6 → 16 字节。支持 `::` 压缩、末尾内嵌 IPv4 与 zone（%eth0）。
 * 不合法时返回 undefined（宁可按公网处理，也不把坏地址当成安全）。
 */
function parseIpv6(raw: string): number[] | undefined {
  const zone = raw.indexOf('%');
  const text = (zone < 0 ? raw : raw.slice(0, zone)).toLowerCase();
  if (text === '') return undefined;
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parseGroups = (part: string): number[] | undefined => {
    if (part === '') return [];
    const groups: number[] = [];
    const pieces = part.split(':');
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (piece.includes('.')) {
        if (i !== pieces.length - 1) return undefined;
        const v4 = parseIpv4(piece);
        if (v4 === undefined) return undefined;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) return undefined;
        groups.push(Number.parseInt(piece, 16));
      }
    }
    return groups;
  };
  const head = parseGroups(halves[0]!);
  if (head === undefined) return undefined;
  const tail = halves.length === 2 ? parseGroups(halves[1]!) : undefined;
  if (halves.length === 2 && tail === undefined) return undefined;
  const explicit = head.length + (tail?.length ?? 0);
  if (halves.length === 1) {
    return explicit === 8 ? head.flatMap((group) => [group >> 8, group & 0xff]) : undefined;
  }
  if (explicit > 7) return undefined;
  return [...head, ...new Array<number>(8 - explicit).fill(0), ...(tail ?? [])].flatMap((group) => [
    group >> 8,
    group & 0xff,
  ]);
}

/** IPv4 私有/保留/回环/链路本地/组播段（按字节）。 */
function isPrivateIpv4(bytes: readonly number[]): boolean {
  const [a, b, c] = bytes as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** 从 IPv6 字节里拆出所有内嵌的 IPv4（映射、兼容、NAT64、6to4、Teredo 两端）。 */
function embeddedIpv4(bytes: readonly number[]): number[][] {
  const out: number[][] = [];
  const at = (start: number): number[] => bytes.slice(start, start + 4);
  const zero = (from: number, to: number): boolean => bytes.slice(from, to).every((byte) => byte === 0);
  // ::ffff:a.b.c.d（IPv4 映射）与 ::a.b.c.d（IPv4 兼容，已废弃但仍有解析器接受）。
  if (zero(0, 10) && ((bytes[10] === 0xff && bytes[11] === 0xff) || zero(10, 12))) {
    out.push(at(12));
  }
  // 64:ff9b::/96（NAT64）。
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    zero(4, 12)
  ) {
    out.push(at(12));
  }
  // 2002::/16（6to4）：内嵌 IPv4 在 2–5 字节。
  if (bytes[0] === 0x20 && bytes[1] === 0x02) out.push(at(2));
  // 2001:0::/32（Teredo）：4–7 是服务器 IPv4，最后 4 字节是客户端 IPv4 取反。
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) {
    out.push(at(4));
    out.push(at(12).map((byte) => byte ^ 0xff));
  }
  return out;
}

/**
 * 内网/本机地址判定：IPv4 私有、回环、链路本地、保留、组播段，
 * IPv6 回环、未指定、链路本地、站点本地（fec0::/10）、唯一本地与组播，
 * 以及所有内嵌 IPv4 的过渡形态。
 * 判断不出来时按公网处理是错误的，所以 IPv6 里只放行明确的全球单播。
 */
export function isPrivateAddress(raw: string): boolean {
  const clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean === '' || LOCAL_HOSTNAMES.test(clean)) return true;
  const v4 = parseIpv4(clean);
  if (v4 !== undefined) return isPrivateIpv4(v4);
  const v6 = parseIpv6(clean);
  if (v6 === undefined) return false; // 主机名：交给解析结果再判。
  if (v6.every((byte) => byte === 0)) return true;
  if (v6.slice(0, 15).every((byte) => byte === 0) && v6[15] === 1) return true;
  for (const embedded of embeddedIpv4(v6)) {
    if (isPrivateIpv4(embedded)) return true;
  }
  const [first, second] = v6 as [number, number, ...number[]];
  if ((first & 0xfe) === 0xfc) return true; // fc00::/7 唯一本地。
  if (first === 0xfe && (second & 0xc0) === 0x80) return true; // fe80::/10 链路本地。
  if (first === 0xfe && (second & 0xc0) === 0xc0) return true; // fec0::/10 站点本地（已废弃）。
  if (first === 0xff) return true; // ff00::/8 组播。
  return false;
}

/**
 * 网址守卫：协议、凭据、主机字面量与解析结果都要过。
 * 解析失败一律拒绝（fail-closed）：解析不了就不能证明它是公网地址。
 * 每一跳重定向都调用它，不只在第一跳。
 */
export async function assertSafeTarget(raw: string, resolve: ResolveHost = defaultResolve): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CorpusImportError('网址格式不正确。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CorpusImportError('只支持 http/https 地址。');
  }
  if (url.username !== '' || url.password !== '') {
    throw new CorpusImportError('网址不能带用户名或密码：不把凭据发出去。');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === '') throw new CorpusImportError('网址没有主机名。');
  if (isPrivateAddress(host)) {
    throw new CorpusImportError(`拒绝导入内网 / 本机地址：${host}。`);
  }
  if (isIP(host) === 0) {
    let addresses: readonly string[];
    try {
      addresses = await resolve(host);
    } catch {
      throw new CorpusImportError(`无法解析主机名，拒绝导入：${host}。`);
    }
    if (addresses.length === 0) throw new CorpusImportError(`主机名没有解析结果，拒绝导入：${host}。`);
    for (const address of addresses) {
      if (isPrivateAddress(address)) {
        throw new CorpusImportError(`该域名解析到内网 / 本机地址（${address}），已拒绝：${host}。`);
      }
    }
  }
  return url;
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

/** 与中止信号赛跑：端口不遵守 abort 时也不让调用无限挂住。 */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new CorpusImportError('已中止：没有发出请求。');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new CorpusImportError('请求已中止。'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 一次导入抓取：手动跟随重定向，每一跳重新过守卫；超时、不重试、响应有字节上限。
 * 返回最终地址，调用方据此记录脱敏来源。
 * 端口只给 text()，所以正文是先读后量：声明了 content-length 的先核，读到的再按实际字节核。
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
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (options.signal?.aborted) throw new CorpusImportError('已中止：没有发出请求。');
    const url = await assertSafeTarget(current, resolve);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await raceAbort(
        options.port(url.toString(), { signal: controller.signal, redirect: 'manual' }),
        controller.signal,
      );
      // 解析与请求之间地址可能被换掉：拿到响应后再核一次，变了就丢弃。
      await assertSafeTarget(url.toString(), resolve);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get('location') ?? '';
        if (location.trim() === '') {
          throw new CorpusImportError(`HTTP ${response.status} 没有跳转地址，拒绝导入。`);
        }
        current = new URL(location, url).toString();
        continue;
      }
      if (!response.ok) {
        throw new CorpusImportError(`HTTP ${response.status}：只试了一次，没有重试。`);
      }
      const declared = Number(response.headers?.get('content-length') ?? Number.NaN);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new CorpusImportError(`响应声明 ${declared} 字节，超过上限 ${maxBytes}，已丢弃。`);
      }
      const text = await raceAbort(response.text(), controller.signal);
      const bytes = new TextEncoder().encode(text).length;
      if (bytes > maxBytes) {
        throw new CorpusImportError(`响应 ${bytes} 字节，超过上限 ${maxBytes}，已丢弃。`);
      }
      return { text, finalUrl: url.toString(), bytes };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new CorpusImportError(`请求超时或已中止（${timeoutMs} 毫秒）：只试了一次，没有重试。`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
  throw new CorpusImportError(`跳转超过 ${MAX_REDIRECTS} 次，拒绝导入。`);
}
