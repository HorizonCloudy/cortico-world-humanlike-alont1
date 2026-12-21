/**
 * FFA 安装配对（#33）：假 Hub / 假 fetch，不连真网。
 *
 * 覆盖：
 * - 未同意 0 请求、允许清单、重定向、404 不重试、超时、字节上限；
 * - begin 响应逐项核验、prove 签名可验证、adminKey 不上送；
 * - poll 的 issuer/audience/installationId/令牌形状/过期逐项拒绝，回执不回显令牌；
 * - confirm 前不写 secret、写入的紧凑 JSON 恰好六个字段、release 写墓碑；
 * - serviceFetch 无基址/无凭据拒绝，有基址时只请求该基址并带 Bearer；
 * - describe 与导出声明里没有凭据字段。
 */
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { FfaPairing } from '../src/ffa-pairing/pairing.ts';
import { FFA_PAIRING_PANEL } from '../src/ffa-pairing/types.ts';
import { invokeFfaPairing } from '../src/ffa-pairing/panel.ts';
import { assertAllowedTarget } from '../src/ffa-pairing/net.ts';
import {
  FFA_ISSUER,
  FFA_PAIRING_SECRET,
  FFA_SECRET_TOMBSTONE,
  FfaPairingError,
  type FfaPairingConfig,
} from '../src/ffa-pairing/types.ts';
import type { FetchPort } from '../src/registry.ts';
import { HUMANLIKE_REMAKE } from '../src/index.ts';
import type { HumanlikeRemakeSection } from '../src/index.ts';
import { DESK_PANEL_ID } from '../src/desk.ts';
import client from '../webui/client.js';
import { PACKAGE_DIR } from './helpers/world.ts';

/* ── 固定输入 ───────────────────────────────────────────────────── */

const NOW = 1_000_000;
const HUB = 'https://hub.test';
const SERVICE = 'humanlike-remake';
const INSTALL_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'tok_abcdefgh';
const ADMIN_BYTES = Uint8Array.from({ length: 32 }, (_, index) => index);
const ADMIN_HEX = Buffer.from(ADMIN_BYTES).toString('hex');
// FFA 协议/参考实现按十六进制 adminKey 字符串派生 deviceId，不是对原始字节做 sha256。
const DEVICE_ID = createHash('sha256').update(ADMIN_HEX).digest('hex');
const ENTROPY = {
  uuid: () => INSTALL_ID,
  bytes: (length: number) => ADMIN_BYTES.slice(0, length),
};

/* ── 假网络 ─────────────────────────────────────────────────────── */

interface FakeRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirect?: string;
}

interface FakeReply {
  readonly status?: number;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** 永不返回，直到 signal 中止；用来测超时。 */
  readonly hang?: boolean;
}

type ReplySource =
  | readonly FakeReply[]
  | ((request: FakeRequest, index: number) => FakeReply | Promise<FakeReply>);

function fakeFetch(source: ReplySource): { port: FetchPort; requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const port: FetchPort = async (url, init) => {
    const request: FakeRequest = {
      url,
      method: init.method ?? 'GET',
      headers: { ...(init.headers ?? {}) },
      body: init.body ?? '',
      ...(init.redirect === undefined ? {} : { redirect: init.redirect }),
    };
    requests.push(request);
    const reply = typeof source === 'function' ? await source(request, requests.length - 1) : source[requests.length - 1];
    if (reply === undefined) throw new Error(`没有为第 ${requests.length} 个请求准备响应`);
    if (reply.hang === true) {
      return await new Promise<never>((_, reject) => {
        if (init.signal?.aborted === true) {
          reject(new Error('aborted'));
          return;
        }
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    const status = reply.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => reply.headers?.[name.toLowerCase()] ?? null },
      text: async () => reply.body ?? '',
    };
  };
  return { port, requests };
}

const hubOk = (result: Record<string, unknown>): FakeReply => ({
  body: JSON.stringify({ ok: true, result }),
});

const created = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  pairingId: 'pair-1',
  pollingSecret: 'poll-secret-1',
  challenge: 'challenge-1',
  shortCode: 'ABCD1234',
  verificationUri: `${HUB}/?pair=pair-1`,
  expiresIn: 300,
  interval: 3,
  ...overrides,
});

const beginReplies = (overrides: Record<string, unknown> = {}): FakeReply[] => [
  hubOk(created(overrides)),
  hubOk({ proved: true }),
];

const approved = (overrides: Record<string, unknown> = {}): FakeReply =>
  hubOk({
    status: 'approved',
    issuer: FFA_ISSUER,
    audience: SERVICE,
    subject: 'ffa_bot_1',
    accessToken: TOKEN,
    expiresAt: NOW + 60_000,
    installationId: INSTALL_ID,
    ...overrides,
  });

/* ── 夹具 ───────────────────────────────────────────────────────── */

interface SetupOptions {
  readonly replies?: ReplySource;
  readonly config?: Partial<FfaPairingConfig>;
  /** 每次读取都调用：用来模拟配对期间配置热改。 */
  readonly liveConfig?: () => Partial<FfaPairingConfig>;
  readonly now?: () => number;
  readonly secret?: string;
  readonly storeThrows?: boolean;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly resolve?: (host: string) => Promise<readonly string[]>;
}

function setup(options: SetupOptions = {}) {
  const hub = fakeFetch(options.replies ?? []);
  const saved: Array<{ name: string; value: string }> = [];
  const env = { value: options.secret ?? '' };
  let clock = NOW;
  const now = options.now ?? (() => clock);
  const pairing = new FfaPairing({
    config: () => ({
      enabled: true,
      hubBaseUrl: HUB,
      serviceId: SERVICE,
      label: '测试安装',
      serviceBaseUrl: '',
      ...(options.liveConfig?.() ?? options.config),
    }),
    fetch: hub.port,
    resolve: options.resolve ?? (async () => ['93.184.216.34']),
    secret: () => env.value,
    storeSecret: (name, value) => {
      if (options.storeThrows === true) throw new Error('磁盘只读');
      saved.push({ name, value });
      env.value = value;
    },
    now,
    entropy: ENTROPY,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
  // 首轮 poll 也要等 Hub 的 interval；测试默认时钟按需推进。
  const advance = (milliseconds = 3000): void => {
    clock += milliseconds;
  };
  return { pairing, requests: hub.requests, saved, env, advance };
}

/** 断言抛出带指定稳定码的 FfaPairingError，并返回它。 */
async function rejectsWithCode(run: () => unknown, code: string): Promise<FfaPairingError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof FfaPairingError, `期望 FfaPairingError，得到 ${String(error)}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  assert.fail(`期望失败（${code}），但调用成功了`);
}

const CREDENTIAL = {
  issuer: FFA_ISSUER,
  audience: SERVICE,
  subject: 'ffa_bot_1',
  accessToken: TOKEN,
  expiresAt: NOW + 60_000,
  installationId: INSTALL_ID,
};

/* ── 联网同意与守卫 ─────────────────────────────────────────────── */

test('未显式同意：begin / poll 都是 0 请求，只回稳定码', async () => {
  const { pairing, requests } = setup({ replies: [] });
  await rejectsWithCode(() => invokeFfaPairing(pairing, 'begin', []), 'consent_required');
  await rejectsWithCode(() => invokeFfaPairing(pairing, 'begin', [false]), 'consent_required');
  await rejectsWithCode(() => invokeFfaPairing(pairing, 'poll', []), 'consent_required');
  assert.equal(requests.length, 0);
});

test('总开关关闭：begin / poll / serviceFetch 都是 0 请求', async () => {
  const { pairing, requests } = setup({
    config: { enabled: false, serviceBaseUrl: 'https://service.test/api' },
    secret: JSON.stringify(CREDENTIAL),
  });
  await rejectsWithCode(() => pairing.begin(), 'pairing_disabled');
  await rejectsWithCode(() => pairing.poll(), 'pairing_disabled');
  await rejectsWithCode(() => pairing.fetchService('/v1/items'), 'pairing_disabled');
  assert.equal(requests.length, 0);
});

test('允许清单只收登记主机；内网、回环、明文与非 https 都在发请求前拒绝', async () => {
  await rejectsWithCode(
    () => assertAllowedTarget('https://evil.test/v1/pairings', ['hub.test']),
    'network_denied',
  );
  await rejectsWithCode(
    () => assertAllowedTarget('https://hub.test/v1/pairings', ['hub.test'], async () => ['10.0.0.5']),
    'network_denied',
  );
  await rejectsWithCode(
    () => assertAllowedTarget('https://127.0.0.1/v1/pairings', ['127.0.0.1']),
    'network_denied',
  );
  await rejectsWithCode(
    () => assertAllowedTarget('http://hub.test/v1/pairings', ['hub.test']),
    'network_denied',
  );
  await rejectsWithCode(
    () => assertAllowedTarget('https://hub.test/v1/pairings', ['hub.test'], async () => {
      throw new Error('dns down');
    }),
    'network_denied',
  );
});

test('IPv6 与内嵌 IPv4 的私网地址同样拒绝（按字节，不按文本前缀）', async () => {
  const hostOf = (raw: string): string => new URL(raw).hostname;
  const cases = [
    'https://[::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://[::ffff:10.0.0.1]/x',
    'https://[64:ff9b::7f00:1]/x',
    'https://[2002:7f00:1::]/x',
    'https://[fe80::1]/x',
    'https://[fc00::1]/x',
  ];
  for (const raw of cases) {
    await rejectsWithCode(() => assertAllowedTarget(raw, [hostOf(raw)]), 'network_denied');
  }
  // 公网 IPv6 是字面量：不查 DNS 也应放行。
  const publicUrl = 'https://[2606:4700:4700::1111]/x';
  let calls = 0;
  await assertAllowedTarget(publicUrl, [hostOf(publicUrl)], async () => {
    calls += 1;
    return ['10.0.0.1'];
  });
  assert.equal(calls, 0, 'IP 字面量不查 DNS');
});

test('重定向拒绝：只发一次，不追到别的主机', async () => {
  const { pairing, requests } = setup({
    replies: [{ status: 302, headers: { location: 'https://evil.test/' } }],
  });
  await rejectsWithCode(() => pairing.begin(), 'redirect_rejected');
  assert.equal(requests.length, 1);
  assert.ok(requests.every((request) => request.url.startsWith(HUB)));
  assert.equal(requests[0]!.redirect, 'error', '端口必须收到 redirect: error，不自行跟随');
});

test('404 不重试：请求恰好一次，也不转发 Hub 的错误原文', async () => {
  const { pairing, requests } = setup({
    replies: [{ status: 404, body: JSON.stringify({ ok: false, message: 'HUB 内部细节' }) }],
  });
  const error = await rejectsWithCode(() => pairing.begin(), 'not_found');
  assert.equal(requests.length, 1);
  assert.ok(!error.message.includes('HUB 内部细节'));
});

test('500 也不重试，错误里不带 Hub 原文', async () => {
  const { pairing, requests } = setup({
    replies: [{ status: 500, body: JSON.stringify({ ok: false, message: 'HUB 内部细节' }) }],
  });
  const error = await rejectsWithCode(() => pairing.begin(), 'request_failed');
  assert.equal(requests.length, 1);
  assert.ok(!error.message.includes('HUB 内部细节'));
});

test('超时：10 秒上限可注入缩短；超时即失败，不重试', async () => {
  const { pairing, requests } = setup({ replies: [{ hang: true }], timeoutMs: 20 });
  await rejectsWithCode(() => pairing.begin(), 'request_timeout');
  assert.equal(requests.length, 1);
});

test('DNS 解析也在超时赛跑内：解析挂住就超时，不发请求', async () => {
  const { pairing, requests } = setup({
    replies: [],
    resolve: () => new Promise<readonly string[]>(() => {}),
    timeoutMs: 20,
  });
  await rejectsWithCode(() => pairing.begin(), 'request_timeout');
  assert.equal(requests.length, 0);
});

test('字节上限：超过上限的响应整份丢弃', async () => {
  const { pairing } = setup({ replies: [{ body: 'x'.repeat(100) }], maxBytes: 10 });
  await rejectsWithCode(() => pairing.begin(), 'response_too_large');
});

test('content-length 已超过上限：不读正文就丢弃', async () => {
  const { pairing } = setup({
    replies: [{ body: 'ok', headers: { 'content-length': '100' } }],
    maxBytes: 10,
  });
  await rejectsWithCode(() => pairing.begin(), 'response_too_large');
});

test('响应后二次解析变成私网：已发出的响应也丢弃', async () => {
  let calls = 0;
  const { pairing, requests } = setup({
    replies: [hubOk(created())],
    resolve: async () => {
      calls += 1;
      return calls === 1 ? ['93.184.216.34'] : ['10.0.0.5'];
    },
  });
  await rejectsWithCode(() => pairing.begin(), 'network_denied');
  assert.equal(requests.length, 1, '请求发过一次；第二次解析发现地址变了就丢弃');
});

test('中止信号：已中止时不发请求', async () => {
  const { pairing, requests } = setup({ replies: [] });
  pairing.stop();
  await rejectsWithCode(() => pairing.begin(), 'request_aborted');
  assert.equal(requests.length, 0);
});

/* ── begin ─────────────────────────────────────────────────────── */

test('begin 响应核验：短码、授权地址、有效期、pollingSecret 缺一不可', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['短码形状', { shortCode: 'bad' }],
    ['授权地址', { verificationUri: `${HUB}/?pair=other` }],
    ['有效期为零', { expiresIn: 0 }],
    ['pollingSecret 为空', { pollingSecret: '' }],
    ['challenge 为空', { challenge: '' }],
    ['interval 非法', { interval: 0 }],
  ];
  for (const [name, override] of cases) {
    const { pairing } = setup({ replies: beginReplies(override) });
    await rejectsWithCode(() => pairing.begin(), 'response_invalid').catch((error) => {
      error.message = `${name}：${error.message}`;
      throw error;
    });
  }
});

test('begin：adminKey 只算 deviceId、从不上送；prove 签名可用上传的公钥验证', async () => {
  const { pairing, requests } = setup({ replies: beginReplies() });
  const view = await pairing.begin();
  assert.equal(requests.length, 2);

  const first = JSON.parse(requests[0]!.body) as Record<string, unknown>;
  assert.equal(first.service, SERVICE);
  assert.equal(first.installationId, INSTALL_ID);
  assert.equal(first.deviceId, DEVICE_ID, 'deviceId 必须是 sha256(十六进制 adminKey)');
  assert.notEqual(
    DEVICE_ID,
    createHash('sha256').update(ADMIN_BYTES).digest('hex'),
    '不能对原始字节做 sha256：要与 FFA 协议/参考实现一致',
  );
  assert.equal(first.label, '测试安装');
  assert.ok(first.publicKey, '必须上传公钥 JWK');
  assert.ok(!requests[0]!.body.includes(ADMIN_HEX), 'adminKey 不能出现在请求里');

  const prove = JSON.parse(requests[1]!.body) as { signature: string };
  const [header, payload, signature] = prove.signature.split('.');
  assert.ok(header && payload && signature);
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), { alg: 'EdDSA' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), {
    pairingId: 'pair-1',
    challenge: 'challenge-1',
    installationId: INSTALL_ID,
    service: SERVICE,
  });
  const publicKey = createPublicKey({ key: first.publicKey as Record<string, unknown>, format: 'jwk' });
  assert.equal(
    verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')),
    true,
  );
  assert.ok(requests.every((request) => !request.body.includes(ADMIN_HEX)));

  const receipt = JSON.stringify(view);
  assert.ok(!receipt.includes('poll-secret-1'), 'pollingSecret 不能进回执');
  assert.ok(!receipt.includes(ADMIN_HEX), 'adminKey 不能进回执');
  assert.equal(view.code, 'ABCD1234');
  assert.equal(view.url, `${HUB}/?pair=pair-1`);
});

test('begin 被新的 begin 取代时旧结果丢弃（代次防并发）', async () => {
  let call = 0;
  const { pairing } = setup({
    replies: async () => {
      call += 1;
      if (call === 1) {
        // 第一次 begin 的 /pairings 响应故意慢：让第二次先完成。
        await new Promise((resolve) => setTimeout(resolve, 30));
        return hubOk(created({ pairingId: 'pair-old', verificationUri: `${HUB}/?pair=pair-old` }));
      }
      return call === 2 ? hubOk(created()) : hubOk({ proved: true });
    },
  });
  const older = pairing.begin();
  await new Promise((resolve) => setTimeout(resolve, 1));
  const newer = pairing.begin();
  await newer;
  await rejectsWithCode(() => older, 'pairing_superseded');
});

test('release 中止在途 begin：旧结果不得写回，之后可以重新开始', async () => {
  const { pairing, saved } = setup({
    replies: (_request, index) => {
      if (index === 0) return { hang: true };
      return index === 1 ? hubOk(created()) : hubOk({ proved: true });
    },
  });
  const inflight = pairing.begin();
  await new Promise((resolve) => setTimeout(resolve, 1));
  pairing.release();
  assert.equal(saved.at(-1)!.value, FFA_SECRET_TOMBSTONE);
  await rejectsWithCode(() => inflight, 'request_aborted');
  // release 换上了新的生命周期：重新发起不受旧中止影响。
  const next = await pairing.begin();
  assert.equal(next.status, 'waiting');
});

/* ── poll ──────────────────────────────────────────────────────── */

test('poll 逐项拒绝：issuer、audience、installationId、令牌形状、过期', async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['issuer', { issuer: 'https://evil.test' }, 'response_invalid'],
    ['audience', { audience: 'other-service' }, 'response_invalid'],
    ['installationId', { installationId: 'other-install' }, 'response_invalid'],
    ['令牌形状', { accessToken: 'bad token!' }, 'response_invalid'],
    ['过期', { expiresAt: NOW }, 'credential_expired'],
    ['缺少主体', { subject: '' }, 'response_invalid'],
    ['主体含空白', { subject: 'ffa bot' }, 'response_invalid'],
  ];
  for (const [name, override, code] of cases) {
    const { pairing, advance } = setup({ replies: [...beginReplies(), approved(override)] });
    await pairing.begin();
    advance();
    const error = await rejectsWithCode(() => pairing.poll(), code);
    assert.match(error.message, new RegExp(code), name);
  }
});

test('poll 未批准：pending 可再试；denied 终止', async () => {
  const pending = setup({ replies: [...beginReplies(), hubOk({ status: 'pending' })] });
  await pending.pairing.begin();
  pending.advance();
  await rejectsWithCode(() => pending.pairing.poll(), 'pairing_pending');

  const denied = setup({ replies: [...beginReplies(), hubOk({ status: 'denied' })] });
  await denied.pairing.begin();
  denied.advance();
  await rejectsWithCode(() => denied.pairing.poll(), 'pairing_denied');
  await rejectsWithCode(() => denied.pairing.poll(), 'pairing_not_started');
});

test('轮询遵守 interval 与 slow_down：首轮也要等，太快不发请求，slow_down 拉长间隔', async () => {
  let now = NOW;
  const { pairing, requests } = setup({
    now: () => now,
    replies: [
      ...beginReplies(),
      hubOk({ status: 'pending' }),
      hubOk({ status: 'slow_down' }),
    ],
  });
  await pairing.begin();
  // 首轮也遵守 interval：begin 刚结束时不能立刻打 Hub。
  const afterBegin = requests.length;
  await rejectsWithCode(() => pairing.poll(), 'poll_too_soon');
  assert.equal(requests.length, afterBegin, '首轮间隔未到时不发请求');

  now += 3000;
  await rejectsWithCode(() => pairing.poll(), 'pairing_pending');
  const afterFirst = requests.length;
  await rejectsWithCode(() => pairing.poll(), 'poll_too_soon');
  assert.equal(requests.length, afterFirst, '间隔未到时不发请求');

  now += 3000;
  const slow = await rejectsWithCode(() => pairing.poll(), 'slow_down');
  assert.match(slow.message, /8 秒/, 'slow_down 后间隔应为 3 + 5 秒');
  await rejectsWithCode(() => pairing.poll(), 'poll_too_soon');
});

test('poll 成功回执不含令牌、pollingSecret；确认前不写 secret', async () => {
  const { pairing, saved, advance, requests } = setup({ replies: [...beginReplies(), approved()] });
  await pairing.begin();
  advance();
  const view = await pairing.poll();
  assert.deepEqual(JSON.parse(requests[2]!.body), {
    pairingId: 'pair-1',
    pollingSecret: 'poll-secret-1',
  });
  assert.equal(saved.length, 0, '轮询成功但未确认，不能写 secret');
  const receipt = JSON.stringify(view);
  assert.ok(!receipt.includes(TOKEN));
  assert.ok(!receipt.includes('poll-secret-1'));
  assert.ok(!receipt.includes(ADMIN_HEX));
  assert.equal(view.subject, 'ffa_bot_1');
});

test('poll 用响应后的时间判过期：请求期间过期就丢弃', async () => {
  let now = NOW;
  const { pairing } = setup({
    now: () => now,
    replies: async (_request, index) => {
      if (index === 0) return hubOk(created());
      if (index === 1) return hubOk({ proved: true });
      // 响应回来之前配对已经过期：不能用请求前的快照判。
      now += 300_001;
      return approved();
    },
  });
  await pairing.begin();
  now += 3000;
  await rejectsWithCode(() => pairing.poll(), 'pairing_expired');
});

/* ── confirm / release / status ────────────────────────────────── */

test('confirm：必须显式确认；写入紧凑 JSON 且字段恰好六个（没有 adminKey）', async () => {
  const { pairing, saved, advance } = setup({ replies: [...beginReplies(), approved()] });
  await pairing.begin();
  advance();
  await pairing.poll();
  await rejectsWithCode(() => invokeFfaPairing(pairing, 'confirm', []), 'consent_required');
  assert.equal(saved.length, 0);

  const view = await invokeFfaPairing(pairing, 'confirm', [true]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.name, FFA_PAIRING_SECRET);
  const value = saved[0]!.value;
  assert.ok(!/\s/.test(value), 'storeSecret 的值必须是无空白的紧凑 JSON');
  const parsed = JSON.parse(value) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), [
    'issuer',
    'audience',
    'subject',
    'accessToken',
    'expiresAt',
    'installationId',
  ]);
  assert.deepEqual(parsed, CREDENTIAL);
  assert.ok(!('adminKey' in parsed), 'adminKey 不落盘');
  assert.ok(!JSON.stringify(view).includes(TOKEN));
  assert.deepEqual(pairing.status(), {
    paired: true,
    expired: false,
    subject: 'ffa_bot_1',
    expiresAt: NOW + 60_000,
    audience: SERVICE,
    audienceMatches: true,
  });
});

test('confirm 保存前复核当前 serviceId：配对后改配置就拒绝写入', async () => {
  let serviceId = SERVICE;
  const { pairing, saved, advance } = setup({
    replies: [...beginReplies(), approved()],
    liveConfig: () => ({ serviceId }),
  });
  await pairing.begin();
  advance();
  await pairing.poll();
  serviceId = 'other-service';
  await rejectsWithCode(() => pairing.confirm(true), 'credential_invalid');
  assert.equal(saved.length, 0, '配置不一致时不能写 secret');
});

test('confirm：storeSecret 抛错要如实回执，且不泄露令牌', async () => {
  const { pairing, advance } = setup({ replies: [...beginReplies(), approved()], storeThrows: true });
  await pairing.begin();
  advance();
  await pairing.poll();
  const error = await rejectsWithCode(() => pairing.confirm(true), 'secret_store_failed');
  assert.match(error.message, /磁盘只读/);
  assert.ok(!error.message.includes(TOKEN));
});

test('release：写墓碑值覆盖（不能删键），并作废内存态', async () => {
  const { pairing, saved, env, advance } = setup({ replies: [...beginReplies(), approved()] });
  await pairing.begin();
  advance();
  await pairing.poll();
  pairing.confirm(true);
  const view = pairing.release();
  assert.equal(saved.at(-1)!.name, FFA_PAIRING_SECRET);
  assert.equal(saved.at(-1)!.value, FFA_SECRET_TOMBSTONE);
  assert.equal(env.value, FFA_SECRET_TOMBSTONE);
  assert.deepEqual(pairing.status(), { paired: false, expired: false });
  await rejectsWithCode(() => pairing.poll(), 'pairing_not_started');
  assert.ok(!JSON.stringify(view).includes(TOKEN));
});

test('status：报告主体、服务 id 是否匹配、到期与是否过期，不显示令牌', () => {
  const { pairing } = setup({ secret: JSON.stringify(CREDENTIAL) });
  const status = pairing.status();
  assert.deepEqual(status, {
    paired: true,
    expired: false,
    subject: 'ffa_bot_1',
    expiresAt: NOW + 60_000,
    audience: SERVICE,
    audienceMatches: true,
  });
  assert.ok(!JSON.stringify(status).includes(TOKEN));
  assert.ok(!('accessToken' in status));

  const expired = setup({
    secret: JSON.stringify({ ...CREDENTIAL, expiresAt: NOW - 1 }),
  });
  assert.equal(expired.pairing.status().expired, true);

  // 凭据与当前 serviceId 不一致时要明确标出，而不是只显示「已配对」。
  const mismatch = setup({
    config: { serviceId: 'other-service' },
    secret: JSON.stringify(CREDENTIAL),
  });
  assert.equal(mismatch.pairing.status().audienceMatches, false);
  assert.equal(mismatch.pairing.status().audience, SERVICE);

  // 坏档 / 墓碑都按未配对处理。
  assert.equal(setup({ secret: FFA_SECRET_TOMBSTONE }).pairing.status().paired, false);
  assert.equal(setup({ secret: '{not json' }).pairing.status().paired, false);
});

/* ── serviceFetch ─────────────────────────────────────────────── */

test('serviceFetch：无基址/无凭据/过期都拒绝，且不发请求', async () => {
  const unconfigured = setup({ secret: JSON.stringify(CREDENTIAL) });
  await rejectsWithCode(() => unconfigured.pairing.fetchService('/v1/items'), 'service_not_supported');
  assert.equal(unconfigured.requests.length, 0);

  const unpaired = setup({ config: { serviceBaseUrl: 'https://service.test/api' } });
  await rejectsWithCode(() => unpaired.pairing.fetchService('/v1/items'), 'not_paired');
  assert.equal(unpaired.requests.length, 0);

  const expired = setup({
    config: { serviceBaseUrl: 'https://service.test/api' },
    secret: JSON.stringify({ ...CREDENTIAL, expiresAt: NOW }),
  });
  await rejectsWithCode(() => expired.pairing.fetchService('/v1/items'), 'credential_expired');
  assert.equal(expired.requests.length, 0);

  const wrongAudience = setup({
    config: { serviceBaseUrl: 'https://service.test/api' },
    secret: JSON.stringify({ ...CREDENTIAL, audience: 'other-service' }),
  });
  await rejectsWithCode(() => wrongAudience.pairing.fetchService('/v1/items'), 'credential_invalid');
  assert.equal(wrongAudience.requests.length, 0);
});

test('serviceFetch：只请求配置的基址并带 Bearer；越界路径与凭据回显都拒绝', async () => {
  const configured = setup({
    config: { serviceBaseUrl: 'https://service.test/api' },
    secret: JSON.stringify(CREDENTIAL),
    replies: [{ body: '{"items":[]}' }],
  });
  const reply = await configured.pairing.fetchService('/v1/items', {
    method: 'POST',
    body: '{}',
    headers: { Authorization: 'Bearer evil' },
  });
  assert.equal(reply.status, 200);
  assert.equal(configured.requests.length, 1);
  const request = configured.requests[0]!;
  assert.equal(request.url, 'https://service.test/api/v1/items');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(
    Object.keys(request.headers).filter((key) => key.toLowerCase() === 'authorization').length,
    1,
    '调用方不能另塞一个大小写不同的 authorization',
  );
  assert.equal(request.body, '{}');

  await rejectsWithCode(() => configured.pairing.fetchService('/../secret'), 'service_path_denied');
  await rejectsWithCode(() => configured.pairing.fetchService('https://evil.test/x'), 'service_path_denied');
  await rejectsWithCode(() => configured.pairing.fetchService('//evil.test/x'), 'service_path_denied');
  assert.equal(configured.requests.length, 1, '被拒的路径不发请求');

  const echoing = setup({
    config: { serviceBaseUrl: 'https://service.test/api' },
    secret: JSON.stringify(CREDENTIAL),
    replies: [{ body: `{"token":"${TOKEN}"}` }],
  });
  await rejectsWithCode(() => echoing.pairing.fetchService('/v1/items'), 'response_invalid');
});

test('serviceFetch：非 2xx 是返回值（ok=false），不是异常', async () => {
  const missing = setup({
    config: { serviceBaseUrl: 'https://service.test/api' },
    secret: JSON.stringify(CREDENTIAL),
    replies: [{ status: 404, body: 'missing' }],
  });
  const reply = await missing.pairing.fetchService('/v1/items');
  assert.equal(reply.status, 404);
  assert.equal(reply.ok, false);
  assert.equal(reply.text, 'missing');
});

test('配对结果直接交给 serviceFetch：Bearer 是刚保存的令牌', async () => {
  const { pairing, saved, advance, requests } = setup({
    config: { serviceBaseUrl: 'https://service.test/api' },
    replies: [...beginReplies(), approved(), { body: '{"items":[]}' }],
  });
  await pairing.begin();
  advance();
  await pairing.poll();
  pairing.confirm(true);
  assert.equal(saved.length, 1);
  const reply = await pairing.fetchService('/v1/items');
  assert.equal(reply.ok, true);
  const request = requests.at(-1)!;
  assert.equal(request.url, 'https://service.test/api/v1/items');
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
});

/* ── World 接入与 describe ─────────────────────────────────────── */

test('World 接入：ffa-pairing 面板经 webUi().invoke 分派，配置组带 ffaPairing 键', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-ffa-data-'));
  const botDir = mkdtempSync(join(tmpdir(), 'humanlike-ffa-bot-'));
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });
  const cfg: HumanlikeRemakeSection = {
    enabled: true,
    activePack: '',
    packsRoot: '',
    ffaPairing: {
      enabled: true,
      hubBaseUrl: HUB,
      serviceId: SERVICE,
      label: '',
      serviceBaseUrl: '',
    },
  };
  const saved: Array<{ name: string; value: string }> = [];
  const world = HUMANLIKE_REMAKE.create({
    id: 'humanlike-remake',
    cfg,
    timezone: 'UTC',
    botName: 'test',
    botDir,
    packageDir: PACKAGE_DIR,
    dataDir,
    repoRoot: botDir,
    secret: () => '',
    storeSecret: (name, value) => saved.push({ name, value }),
    persist: () => {},
    restart: async () => {},
  });
  const decl = world.webUi?.();
  // 装订台只声明一个面板；FFA 的 RPC 经抽屉 call 转发，内部 id 直调仍可用。
  assert.ok(decl?.panels?.some((panel) => panel.id === DESK_PANEL_ID), '装订台必须成对声明');
  assert.deepEqual(
    await decl?.invoke?.(DESK_PANEL_ID, 'call', [FFA_PAIRING_PANEL, 'status', []]),
    { paired: false, expired: false },
    '经抽屉转发与直调结果相同',
  );
  const schema = decl?.config?.[0]?.schema as { properties?: Record<string, unknown> } | undefined;
  for (const key of ['enabled', 'hubBaseUrl', 'serviceId', 'label', 'serviceBaseUrl']) {
    assert.ok(
      schema?.properties?.[`worlds.humanlike-remake.ffaPairing.${key}`] !== undefined,
      `配置组缺少 ffaPairing.${key}`,
    );
  }
  assert.deepEqual(await decl?.invoke?.(FFA_PAIRING_PANEL, 'status', []), {
    paired: false,
    expired: false,
  });
  assert.equal(saved.length, 0, '只读状态不写 secret');
});

test('默认值与导出：ffaPairing 默认全关、每次新对象；describe / 导出声明不含凭据字段', () => {  const first = HUMANLIKE_REMAKE.defaults();
  const second = HUMANLIKE_REMAKE.defaults();
  assert.deepEqual(first.ffaPairing, {
    enabled: false,
    hubBaseUrl: '',
    serviceId: '',
    label: '',
    serviceBaseUrl: '',
  });
  assert.notEqual(first.ffaPairing, second.ffaPairing, '嵌套默认段不能共享对象');

  const describe = readFileSync(join(PACKAGE_DIR, 'describe.json'), 'utf8');
  const declaration = JSON.stringify(HUMANLIKE_REMAKE.describe);
  for (const text of [describe, declaration]) {
    for (const needle of [TOKEN, 'poll-secret-1', ADMIN_HEX, 'adminKey', 'pollingSecret', 'accessToken']) {
      assert.ok(!text.includes(needle), `describe / 导出声明不能含 ${needle}`);
    }
  }
});

test('浏览器端 ffa-pairing 面板：首屏只读 status；同意需勾选；失败后清空本地态并复位', async () => {
  const panel = client.panels[FFA_PAIRING_PANEL];
  assert.ok(panel, '客户端必须提供 FFA 配对面板');
  const node = (): Record<string, unknown> => ({
    children: [] as unknown[],
    textContent: '',
    classList: { add: () => {}, remove: () => {} },
    append(this: { children: unknown[] }, ...items: unknown[]) {
      this.children.push(...items);
    },
    replaceChildren(this: { children: unknown[] }, ...items: unknown[]) {
      this.children = items;
    },
  });
  const placeholders: string[] = [];
  const buttons: Array<{ label: string; onClick?: () => unknown }> = [];
  const checkbox = {
    el: node(),
    checked: false,
    setChecked(value: boolean) {
      checkbox.checked = value;
    },
  };
  const ui = {
    h: () => node(),
    sheet: () => ({ el: node(), body: node(), note: node(), desc: null }),
    section: () => node(),
    rowbar: () => node(),
    button: (label: string, opts?: { onClick?: () => unknown }) => {
      buttons.push({ label, ...(opts?.onClick === undefined ? {} : { onClick: opts.onClick }) });
      return node();
    },
    msgline: () => node(),
    pill: () => node(),
    placeholder: (text: string) => {
      placeholders.push(text);
      return node();
    },
    input: () => node(),
    select: () => node(),
    checkbox: () => checkbox,
    field: (_label: string, control: unknown) => control,
    disable: () => ({ dispose: () => {} }),
  };
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let failBegin = false;
  const ctx = {
    ui,
    root: node(),
    invoke: async (method: string, args: unknown[]) => {
      calls.push({ method, args });
      if (method === 'status') return { paired: false, expired: false };
      if (method === 'begin' && failBegin) throw new Error('[request_failed] 假 Hub 失败');
      if (method === 'begin') {
        return {
          status: 'waiting',
          code: 'ABCD1234',
          url: `${HUB}/?pair=p1`,
          expiresAt: NOW + 300_000,
          notice: '',
        };
      }
      return {};
    },
  };
  await panel.mount(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [{ method: 'status', args: [] }], '首屏只读状态，不自动 begin/poll');

  const beginButton = buttons.find((item) => item.label === '开始配对');
  assert.ok(beginButton?.onClick, '面板必须有发起配对的按钮');
  // 没勾选同意：面板自己不联网，也不把 true 硬编码进请求。
  await beginButton.onClick();
  assert.equal(calls.filter((item) => item.method === 'begin').length, 0);
  assert.equal(checkbox.checked, false);

  // 勾选后成功一次：请求带 true，复选框复位。
  checkbox.setChecked(true);
  await beginButton.onClick();
  assert.deepEqual(calls.at(-1), { method: 'begin', args: [true] });
  assert.equal(checkbox.checked, false, '动作后复选框必须复位');

  // 再勾选但这次失败：本地 pending 清空（重新出现占位），复选框复位。
  placeholders.length = 0;
  checkbox.setChecked(true);
  failBegin = true;
  await beginButton.onClick();
  assert.ok(placeholders.includes('没有进行中的配对。'), '失败后不能留着旧短码');
  assert.equal(checkbox.checked, false, '失败后复选框也必须复位');
});

