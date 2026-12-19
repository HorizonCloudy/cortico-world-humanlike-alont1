/**
 * 地址分类：只按解析后的字节判，不按字符串前缀。
 *
 * IPv4 映射/兼容 IPv6、NAT64、6to4、Teredo 里内嵌的 IPv4 都要拆出来再判；
 * `fec0::/10` 这类已废弃的站点本地段也算私有。URL 规范化会把
 * `[::ffff:127.0.0.1]` 写成 `[::ffff:7f00:1]`，所以只认文本前缀是漏的。
 *
 * 判断不出来时按公网处理是错误的，所以 IPv6 里只放行明确的全球单播。
 */

/** 本机名：这些名字不查 DNS 就拒绝。 */
const LOCAL_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local)$/;

/** URL 主机名归一化：去 IPv6 方括号与末尾点，小写。 */
export function normalizeHost(host: string): string {
  return host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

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

/**
 * 从 IPv6 字节里拆出所有内嵌的 IPv4（映射、兼容、NAT64、6to4、Teredo 两端）。
 * NAT64 两个前缀都认：64:ff9b::/96（RFC 6052 知名前缀）与
 * 64:ff9b:1::/48（RFC 8215 本地使用前缀）。
 */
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
  // 64:ff9b:1::/48（本地 NAT64）：最后 32 位按本实现的地址形态取内嵌 IPv4。
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes[4] === 0x00 &&
    bytes[5] === 0x01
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
 * 2000::/3 里不是可路由公网地址的文档与保留段：
 * 2001:db8::/32、3fff::/20（文档），2001:2::/48（基准测试），
 * 2001:10::/28 与 2001:20::/28（ORCHID）。
 */
function isReservedIpv6(bytes: readonly number[]): boolean {
  const [a, b, c, d] = bytes as [number, number, number, number];
  if (a === 0x20 && b === 0x01 && c === 0x0d && d === 0xb8) return true; // 2001:db8::/32
  if (a === 0x3f && b === 0xff && (c & 0xf0) === 0x00) return true; // 3fff::/20
  if (a === 0x20 && b === 0x01 && c === 0x00 && d === 0x02) return true; // 2001:2::/48
  if (a === 0x20 && b === 0x01 && c === 0x00 && (d & 0xf0) === 0x10) return true; // 2001:10::/28
  if (a === 0x20 && b === 0x01 && c === 0x00 && (d & 0xf0) === 0x20) return true; // 2001:20::/28
  return false;
}

/**
 * 内网/本机地址判定：IPv4 私有、回环、链路本地、保留、组播段，
 * IPv6 回环、未指定、链路本地、唯一本地、组播，
 * 以及所有内嵌 IPv4 的过渡形态（映射、兼容、NAT64、6to4、Teredo）。
 * 原生 IPv6 只放行 2000::/3 全球单播，并排除其中的文档/保留段。
 * 主机名交给解析结果再判；本机名直接拒绝。
 */
export function isPrivateAddress(raw: string): boolean {
  const clean = normalizeHost(raw.trim());
  if (clean === '' || LOCAL_HOSTNAMES.test(clean)) return true;
  const v4 = parseIpv4(clean);
  if (v4 !== undefined) return isPrivateIpv4(v4);
  const v6 = parseIpv6(clean);
  if (v6 === undefined) return false; // 主机名：交给解析结果再判。
  if (v6.every((byte) => byte === 0)) return true;
  if (v6.slice(0, 15).every((byte) => byte === 0) && v6[15] === 1) return true;

  // 过渡/映射形态：以内嵌 IPv4 为准（任一段私有就拒绝），不看 IPv6 前缀。
  const embedded = embeddedIpv4(v6);
  if (embedded.length > 0) {
    return embedded.some((address) => isPrivateIpv4(address));
  }

  // 原生 IPv6：白名单，只放行 2000::/3（IANA 全球单播），再排除文档/保留段。
  const first = v6[0] as number;
  if (first < 0x20 || first > 0x3f) return true;
  if (isReservedIpv6(v6)) return true;
  return false;
}
