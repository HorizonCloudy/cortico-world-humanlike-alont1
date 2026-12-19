/**
 * 网络守卫：地址分类（IPv6 白名单与内嵌 IPv4）与 DNS 重绑定的仅事后核对。
 *
 * 全部用假解析器与假端口；不出网、不连真 DNS。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isPrivateAddress } from '../src/net/address.ts';
import { guardedText } from '../src/net/guarded.ts';
import type { FetchPort } from '../src/registry.ts';

/* ── 地址分类 ───────────────────────────────────────────────────── */

const hostOf = (url: string): string => new URL(url).hostname;

test('地址分类：URL 规范化后的 IPv4 映射与本地 NAT64 内嵌地址都拒绝', () => {
  // URL 会把 [::ffff:127.0.0.1] 规范化成 [::ffff:7f00:1]：不能只认文本前缀。
  assert.equal(hostOf('http://[::ffff:127.0.0.1]/'), '[::ffff:7f00:1]');
  assert.equal(isPrivateAddress(hostOf('http://[::ffff:127.0.0.1]/')), true);
  // 64:ff9b:1::/48 里内嵌 169.254.169.254（云元数据地址）。
  assert.equal(isPrivateAddress(hostOf('http://[64:ff9b:1::a9fe:a9fe]/')), true);
  assert.equal(isPrivateAddress('[64:ff9b:1::a9fe:a9fe]'), true);
});

test('地址分类：原生 IPv6 只放行 2000::/3，文档与保留段拒绝', () => {
  for (const [address, expected] of [
    // 全球单播：放行。
    ['2606:4700:4700::1111', false],
    ['2001:4860:4860::8888', false],
    // 2000::/3 之外的保留段。
    ['::1', true],
    ['fd00::1', true],
    ['fe80::1', true],
    ['fec0::1', true],
    ['ff02::1', true],
    ['64:ff9b::808:808', false], // NAT64 公网内嵌：按内嵌 IPv4 判。
    ['64:ff9b::7f00:1', true],
    // 2000::/3 里的文档/保留段。
    ['2001:db8::1', true],
    ['3fff::1', true],
    ['2001:2::1', true],
    ['2001:10::1', true],
    ['2001:20::1', true],
    // 6to4 按内嵌 IPv4 判。
    ['2002:7f00:1::', true],
    ['2002:5db8:d822::', false],
  ] as const) {
    assert.equal(isPrivateAddress(address), expected, address);
  }
});

/* ── DNS 重绑定：仅事后核对 ─────────────────────────────────────── */

const response = (body = 'ok'): Awaited<ReturnType<FetchPort>> => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => body,
});

const failures = {
  address: (message: string) => new Error(`address:${message}`),
  tooLarge: (message: string) => new Error(`tooLarge:${message}`),
  aborted: () => new Error('aborted'),
  timeout: (milliseconds: number) => new Error(`timeout:${milliseconds}`),
};

test('DNS 重绑定：两次解析地址不同 → 丢弃响应并报错', async () => {
  const answers = [['93.184.216.34'], ['1.1.1.1']];
  let calls = 0;
  const resolve = async (): Promise<readonly string[]> => answers[calls++] ?? ['1.1.1.1'];
  let fetched = 0;
  const fetch: FetchPort = async () => {
    fetched += 1;
    return response();
  };
  await assert.rejects(
    guardedText({
      fetch,
      url: 'https://example.test/x',
      failures,
      resolve,
      timeoutMs: 1000,
      maxBytes: 100,
      redirect: 'error',
    }),
    /address:.*解析地址变了/,
  );
  assert.equal(fetched, 1, '请求发出过一次，但响应被丢弃');
  assert.equal(calls, 2, '请求前后各解析一次');
});

test('DNS 重绑定：第二次解析到私网 → 同样丢弃响应', async () => {
  const answers = [['93.184.216.34'], ['127.0.0.1']];
  let calls = 0;
  const resolve = async (): Promise<readonly string[]> => answers[calls++] ?? ['127.0.0.1'];
  await assert.rejects(
    guardedText({
      fetch: async () => response(),
      url: 'https://example.test/x',
      failures,
      resolve,
      timeoutMs: 1000,
      maxBytes: 100,
      redirect: 'error',
    }),
    /address:.*内网/,
  );
});

test('DNS 稳定时正常返回正文', async () => {
  const resolve = async (): Promise<readonly string[]> => ['93.184.216.34'];
  const reply = await guardedText({
    fetch: async () => response('hello'),
    url: 'https://example.test/x',
    failures,
    resolve,
    timeoutMs: 1000,
    maxBytes: 100,
    redirect: 'error',
  });
  assert.equal(reply.text, 'hello');
  assert.equal(reply.status, 200);
});
