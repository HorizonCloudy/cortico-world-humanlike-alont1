/**
 * 制作者账户登录（#30）的边界测试：全部用假 fetch，不联网。
 *
 * 覆盖：
 * - 未同意 / 未启用 / 配置不全 / 部分配置：0 请求，面板显示「未支持」；
 * - 不传 fetch 时退回全局 fetch；允许清单、IP 字面量、非 https、禁重定向、404 不重试、
 *   超时、64 KiB 上限；
 * - GitHub device flow 的 interval / slow_down / 过期 / 取消，token 即弃；
 * - FFA OIDC：issuer 强制、PKCE（S256）、basic 与 post 两种客户端认证、ID token 的
 *   iss / aud / azp / nonce / exp / iat / nbf / 寿命 / RS256 签名、userinfo 在线核验；
 * - 回调地址只解析不请求；state 与完整 redirect URI 不匹配时不兑换；
 * - 上游 error_description 不回显；登录名只作 author 默认值，登出回落到本机推导；
 * - token 不进快照、日志与导出。
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { minimalPackFiles } from 'humanlike-playbook-schema';
import { HumanlikeWorkshopWorld, TOOL_EXPORT } from '../src/index.ts';
import { effectiveAuthor } from '../src/identity.ts';
import {
  FFA_DISCOVERY_URL,
  FFA_ISSUER,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
  HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
  LoginManager,
  type HumanlikeWorkshopLoginSection,
  type LoginFetch,
} from '../src/login/index.ts';
import { DESK_PANEL_ID } from '../src/desk.ts';
import { matchesRedirect } from '../src/login/ffa.ts';
import { checkLoginUrl, fetchJson } from '../src/login-net.ts';
import { call, harness, isFailed, textOf } from './helpers/harness.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import { tempDir } from './helpers/draft.ts';

const REDIRECT = 'http://127.0.0.1:4321/callback';

interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function recorder(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { fetch: LoginFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: LoginFetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetch, calls };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function manager(
  fetchImpl: LoginFetch | undefined,
  overrides: {
    cfg?: Partial<HumanlikeWorkshopLoginSection>;
    /** undefined = 默认测试 secret；null = 没有 secret 读取入口；'' = 入口在但值为空。 */
    secret?: string | null;
    now?: () => number;
  } = {},
): LoginManager {
  const secret = overrides.secret === undefined ? 'ffa-secret' : overrides.secret;
  return new LoginManager({
    cfg: {
      ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
      enabled: true,
      provider: 'ffa',
      clientId: 'client-1',
      redirectUri: REDIRECT,
      githubClientId: 'gh-client',
      ...overrides.cfg,
    },
    ...(secret === null
      ? {}
      : { secret: (name: string) => (name === 'FFA_CLIENT_SECRET' ? secret : '') }),
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    now: overrides.now ?? (() => Date.now()),
  });
}

test('未显式同意时不发任何请求', async () => {
  const { fetch: fetchImpl, calls } = recorder(() => {
    throw new Error('不该请求');
  });
  const ffa = manager(fetchImpl);
  const ffaResult = await ffa.beginFfa(false);
  assert.equal(ffaResult.ok, false);
  if (!ffaResult.ok) assert.equal(ffaResult.code, 'E_LOGIN_CONSENT');

  const github = manager(fetchImpl, { cfg: { provider: 'github' } });
  const ghResult = await github.beginGithub(false);
  assert.equal(ghResult.ok, false);
  if (!ghResult.ok) assert.equal(ghResult.code, 'E_LOGIN_CONSENT');

  assert.equal(calls.length, 0);
});

test('登录默认关闭；配置不全时显示未支持且不请求', async () => {
  const { fetch: fetchImpl, calls } = recorder(() => json({}));

  const off = manager(fetchImpl, { cfg: { enabled: false } });
  assert.equal(off.snapshot().supported, false);
  assert.match(off.snapshot().unavailableReason ?? '', /未启用/);
  assert.equal((await off.beginFfa(true)).ok, false);

  for (const cfg of [{ clientId: '' }, { redirectUri: '' }]) {
    const incomplete = manager(fetchImpl, { cfg });
    assert.equal(incomplete.snapshot().supported, false);
    assert.match(incomplete.snapshot().unavailableReason ?? '', /未配置/);
    assert.equal((await incomplete.beginFfa(true)).ok, false);
  }

  for (const secret of ['', null]) {
    const noSecret = manager(fetchImpl, { secret });
    assert.equal(noSecret.snapshot().supported, false);
    assert.match(noSecret.snapshot().unavailableReason ?? '', /FFA_CLIENT_SECRET/);
    assert.equal((await noSecret.beginFfa(true)).ok, false);
  }

  const noGithub = manager(fetchImpl, { cfg: { provider: 'github', githubClientId: '' } });
  assert.equal(noGithub.snapshot().supported, false);
  assert.match(noGithub.snapshot().unavailableReason ?? '', /GitHub/);
  assert.equal((await noGithub.beginGithub(true)).ok, false);

  assert.equal(calls.length, 0);
});

test('部分或脏登录配置不抛 TypeError', () => {
  const partial = new LoginManager({ cfg: { enabled: true } });
  assert.equal(partial.snapshot().enabled, true);
  assert.equal(partial.snapshot().provider, 'none');
  assert.equal(partial.snapshot().supported, false);

  const dirty = new LoginManager({
    cfg: { enabled: 'yes', provider: 42, clientId: 7 } as unknown as HumanlikeWorkshopLoginSection,
  });
  assert.equal(dirty.snapshot().enabled, false);
  assert.equal(dirty.snapshot().provider, 'none');
  assert.equal(dirty.snapshot().providerLabel, '未选择');
  assert.equal(dirty.account(), '');
});

test('不传 fetch 时用全局 fetch', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return json({
      device_code: 'd',
      user_code: 'U',
      verification_uri: 'https://github.com/login/device',
      expires_in: 60,
      interval: 5,
    });
  }) as typeof fetch;
  try {
    const m = manager(undefined, { cfg: { provider: 'github' } });
    const started = await m.beginGithub(true);
    assert.equal(started.ok, true);
    assert.deepEqual(calls, [GITHUB_DEVICE_CODE_URL]);
  } finally {
    globalThis.fetch = original;
  }
});

test('允许清单、IP 字面量、非 https 与带凭据的网址一律拒绝', async () => {
  const { fetch: fetchImpl, calls } = recorder(() => json({}));
  const rejected = [
    'https://evil.example/x',
    'https://127.0.0.1/x',
    'https://10.0.0.8/x',
    'https://[::1]/x',
    'https://localhost/x',
    'http://github.com/x',
    'https://github.com:8443/x',
    'https://user:pass@github.com/x',
  ];
  for (const url of rejected) {
    const result = await fetchJson(url, {}, { fetch: fetchImpl });
    assert.equal(result.ok, false, url);
  }
  assert.equal(calls.length, 0);
  assert.equal(checkLoginUrl('https://github.com/login/device/code').ok, true);
  assert.equal(checkLoginUrl('https://api.github.com/user').ok, true);
  assert.equal(checkLoginUrl('https://ffahub.net/token').ok, true);
});

test('请求带 redirect:error；3xx 与 404 都只发一次', async () => {
  const seen: Array<RequestInit | undefined> = [];
  const redirects = recorder((_url, init) => {
    seen.push(init);
    return new Response('', { status: 302, headers: { location: 'https://evil.example/' } });
  });
  const redirected = await fetchJson(GITHUB_DEVICE_CODE_URL, {}, { fetch: redirects.fetch });
  assert.equal(redirected.ok, false);
  assert.equal(seen[0]?.redirect, 'error');
  assert.equal(redirects.calls.length, 1);

  const notFound = recorder(() => new Response('missing', { status: 404 }));
  const missing = await fetchJson(GITHUB_USER_URL, {}, { fetch: notFound.fetch });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /404/);
  assert.equal(notFound.calls.length, 1);
});

test('超时中止请求', async () => {
  const hanging: LoginFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  const started = Date.now();
  const result = await fetchJson(GITHUB_DEVICE_CODE_URL, {}, { fetch: hanging, timeoutMs: 20 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'E_LOGIN_TIMEOUT');
  assert.ok(Date.now() - started < 2000);
});

test('响应字节上限', async () => {
  const big = recorder(() => new Response('x'.repeat(65)));
  const over = await fetchJson('https://github.com/x', {}, { fetch: big.fetch, maxBytes: 64 });
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.code, 'E_LOGIN_LIMIT');

  const fits = recorder(() => json({ ok: true }));
  const small = await fetchJson('https://github.com/x', {}, { fetch: fits.fetch, maxBytes: 64 });
  assert.equal(small.ok, true);
});

test('GitHub 设备码：按 interval 轮询，slow_down 加 5 秒，token 即弃', async () => {
  let clock = 1_000_000;
  let polls = 0;
  const { fetch: fetchImpl, calls } = recorder((url) => {
    if (url === GITHUB_DEVICE_CODE_URL) {
      return json({
        device_code: 'device-secret',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_TOKEN_URL) {
      polls += 1;
      if (polls === 1) return json({ error: 'authorization_pending' });
      if (polls === 2) return json({ error: 'slow_down' });
      return json({ access_token: 'gho_token_secret', token_type: 'bearer' });
    }
    if (url === GITHUB_USER_URL) return json({ login: 'octocat' });
    throw new Error(`unexpected ${url}`);
  });
  const m = manager(fetchImpl, { cfg: { provider: 'github' }, now: () => clock });

  const started = await m.beginGithub(true);
  assert.equal(started.ok, true);
  if (!started.ok) return;
  assert.equal(started.value.userCode, 'ABCD-1234');
  assert.equal(started.value.verificationUri, 'https://github.com/login/device');
  assert.equal(JSON.stringify(started.value).includes('device-secret'), false);
  assert.equal(JSON.stringify(started.value).includes('device_code'), false);

  // 未到 interval 不发请求。
  const early = await m.pollGithub();
  assert.equal(early.status, 'pending');
  assert.equal(polls, 0);

  clock += 5000;
  assert.equal((await m.pollGithub()).status, 'pending');
  assert.equal(polls, 1);

  clock += 5000;
  const slowed = await m.pollGithub();
  assert.equal(slowed.status, 'slow_down');
  assert.equal(slowed.interval, 10);

  clock += 10_000;
  const done = await m.pollGithub();
  assert.equal(done.status, 'authorized');
  assert.equal(done.account, 'octocat');
  assert.equal(m.account(), 'octocat');

  const tokenCall = calls.find((item) => item.url === GITHUB_TOKEN_URL);
  const userCall = calls.find((item) => item.url === GITHUB_USER_URL);
  assert.match(String(tokenCall?.init?.body), /device_code=device-secret/);
  assert.equal(String(tokenCall?.init?.body).includes('gho_token_secret'), false);
  assert.equal(userCall?.url.includes('gho_token_secret'), false);
  const headers = userCall?.init?.headers as Record<string, string> | undefined;
  assert.equal(headers?.authorization, 'Bearer gho_token_secret');
  assert.equal(JSON.stringify(m.snapshot()).includes('gho_token_secret'), false);
});

test('GitHub 设备码过期后停止，不再请求', async () => {
  let clock = 0;
  const { fetch: fetchImpl, calls } = recorder((url) =>
    url === GITHUB_DEVICE_CODE_URL
      ? json({
          device_code: 'd',
          user_code: 'U',
          verification_uri: 'https://github.com/login/device',
          expires_in: 10,
          interval: 5,
        })
      : json({ error: 'authorization_pending' }),
  );
  const m = manager(fetchImpl, { cfg: { provider: 'github' }, now: () => clock });
  await m.beginGithub(true);
  clock = 11_000;
  const result = await m.pollGithub();
  assert.equal(result.status, 'expired');
  assert.equal(calls.length, 1);
});

test('开始新流程失败不会留下旧 pending', async () => {
  let clock = 0;
  const { fetch: fetchImpl } = recorder((url) => {
    if (url === GITHUB_DEVICE_CODE_URL) {
      return json({
        device_code: 'd',
        user_code: 'U',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    return json({ error: 'authorization_pending' });
  });
  const m = manager(fetchImpl, { cfg: { provider: 'github' }, now: () => clock });
  assert.equal((await m.beginGithub(true)).ok, true);

  // 方式不匹配的 begin 也会作废旧流程：失败的开始不能留下旧 pending。
  const failed = await m.beginFfa(true);
  assert.equal(failed.ok, false);

  clock = 5000;
  const polled = await m.pollGithub();
  assert.equal(polled.status, 'error');
  assert.match(polled.reason ?? '', /没有进行中的 GitHub/);
});

test('取消在途轮询后不提交账户名', async () => {
  let clock = 0;
  let releaseToken: (response: Response) => void = () => {};
  const tokenGate = new Promise<Response>((resolve) => {
    releaseToken = resolve;
  });
  const { fetch: fetchImpl } = recorder((url) => {
    if (url === GITHUB_DEVICE_CODE_URL) {
      return json({
        device_code: 'd',
        user_code: 'U',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_TOKEN_URL) return tokenGate;
    if (url === GITHUB_USER_URL) return json({ login: 'late-user' });
    throw new Error(`unexpected ${url}`);
  });
  const m = manager(fetchImpl, { cfg: { provider: 'github' }, now: () => clock });
  await m.beginGithub(true);
  clock = 5000;
  const polling = m.pollGithub();
  await new Promise((resolve) => setImmediate(resolve));
  m.cancel();
  releaseToken(json({ access_token: 'late-token', token_type: 'bearer' }));
  const result = await polling;
  assert.equal(result.status, 'error');
  assert.equal(m.account(), '');
});

test('轮询中途关掉登录：复查 enabled / provider 后停止', async () => {
  let clock = 0;
  const { fetch: fetchImpl } = recorder((url) => {
    if (url === GITHUB_DEVICE_CODE_URL) {
      return json({
        device_code: 'd',
        user_code: 'U',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    return json({ error: 'authorization_pending' });
  });
  const cfg: HumanlikeWorkshopLoginSection = {
    ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
    enabled: true,
    provider: 'github',
    githubClientId: 'gh-client',
  };
  const m = new LoginManager({ cfg, fetch: fetchImpl, now: () => clock });
  await m.beginGithub(true);
  cfg.enabled = false;
  clock = 5000;
  const result = await m.pollGithub();
  assert.equal(result.status, 'error');
  assert.match(result.reason ?? '', /未启用/);
});

/* ── FFA OIDC ──────────────────────────────────────────────────── */

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { publicKey: otherPublicKey, privateKey: otherPrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const publicJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
const otherJwk = otherPublicKey.export({ format: 'jwk' }) as Record<string, unknown>;

const BASE_DISCOVERY: Record<string, unknown> = {
  issuer: FFA_ISSUER,
  authorization_endpoint: 'https://ffahub.net/authorize',
  token_endpoint: 'https://ffahub.net/token',
  jwks_uri: 'https://ffahub.net/jwks',
  userinfo_endpoint: 'https://ffahub.net/userinfo',
};

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function signIdToken(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = 'k1'): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payload = b64url(JSON.stringify(claims));
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${b64url(signature)}`;
}

interface FfaBoxes {
  nonce: string;
  challenge: string;
}

interface FfaResponderOptions {
  readonly discovery?: Record<string, unknown>;
  readonly claims?: (nonce: string, now: number) => Record<string, unknown>;
  readonly signer?: KeyObject;
  readonly jwks?: unknown;
  readonly tokenResponse?: (idToken: string) => Record<string, unknown>;
  readonly userinfo?: Record<string, unknown>;
  readonly onTokenRequest?: (body: URLSearchParams, init: RequestInit | undefined) => void;
}

function defaultClaims(nonce: string, now: number): Record<string, unknown> {
  const seconds = Math.floor(now / 1000);
  return {
    iss: FFA_ISSUER,
    aud: 'client-1',
    nonce,
    iat: seconds,
    exp: seconds + 300,
    sub: 'ffa_sub_1',
    preferred_username: 'alont',
  };
}

/** 一套假 FFA Hub：discovery / token / JWKS / userinfo，行为由 options 改。 */
function ffaResponder(boxes: FfaBoxes, now: number, options: FfaResponderOptions = {}) {
  let idToken = '';
  const fetchImpl: LoginFetch = async (url, init) => {
    if (url === FFA_DISCOVERY_URL) return json(options.discovery ?? BASE_DISCOVERY);
    if (url === 'https://ffahub.net/token') {
      const body = new URLSearchParams(String(init?.body));
      options.onTokenRequest?.(body, init);
      idToken = signIdToken(
        options.claims?.(boxes.nonce, now) ?? defaultClaims(boxes.nonce, now),
        options.signer ?? privateKey,
      );
      return json(
        options.tokenResponse?.(idToken) ?? {
          access_token: 'ffa_access_secret',
          id_token: idToken,
          token_type: 'Bearer',
          expires_in: 300,
        },
      );
    }
    if (url === 'https://ffahub.net/jwks') {
      return json(options.jwks ?? { keys: [{ ...publicJwk, kid: 'k1', use: 'sig', alg: 'RS256' }] });
    }
    if (url === 'https://ffahub.net/userinfo') {
      const headers = init?.headers as Record<string, string> | undefined;
      assert.equal(headers?.authorization, 'Bearer ffa_access_secret');
      return json(options.userinfo ?? { sub: 'ffa_sub_1', preferred_username: 'alont' });
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetch: fetchImpl, idToken: () => idToken };
}

interface FfaFlowOptions extends FfaResponderOptions {
  readonly callback?: (state: string) => string;
}

async function ffaFlow(options: FfaFlowOptions = {}) {
  const clock = 1_700_000_000_000;
  const boxes: FfaBoxes = { nonce: '', challenge: '' };
  const { callback: callbackOf, ...responderOptions } = options;
  const responder = ffaResponder(boxes, clock, responderOptions);
  const { fetch: fetchImpl, calls } = recorder(responder.fetch);
  const m = manager(fetchImpl, { now: () => clock });
  const started = await m.beginFfa(true);
  if (!started.ok) throw new Error(`beginFfa 失败：${started.reason}`);
  const authUrl = new URL(started.value.url);
  boxes.nonce = authUrl.searchParams.get('nonce') ?? '';
  boxes.challenge = authUrl.searchParams.get('code_challenge') ?? '';
  const state = authUrl.searchParams.get('state') ?? '';
  const callback =
    callbackOf?.(state) ?? `${REDIRECT}?code=the-code&state=${encodeURIComponent(state)}`;
  const result = await m.completeFfa(callback);
  return { result, calls, manager: m, authUrl, idToken: responder.idToken() };
}

test('FFA：S256 PKCE、basic 认证、userinfo 在线核验，token 不落快照', async () => {
  let tokenBody: URLSearchParams | undefined;
  let tokenInit: RequestInit | undefined;
  const flow = await ffaFlow({
    onTokenRequest: (body, init) => {
      tokenBody = body;
      tokenInit = init;
    },
  });
  assert.equal(flow.result.ok, true, flow.result.ok ? '' : flow.result.reason);
  assert.equal(flow.manager.account(), 'alont');

  assert.equal(flow.authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(flow.authUrl.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(flow.authUrl.searchParams.get('response_type'), 'code');
  assert.equal(flow.authUrl.toString().includes('ffa-secret'), false);
  assert.equal(flow.authUrl.searchParams.has('code_verifier'), false);

  // 缺省认证方式是 client_secret_basic：secret 在 Authorization 头，不在表单里。
  assert.equal(tokenBody?.get('client_secret'), null);
  assert.equal(tokenBody?.get('client_id'), 'client-1');
  assert.equal(tokenBody?.get('redirect_uri'), REDIRECT);
  const auth = (tokenInit?.headers as Record<string, string> | undefined)?.authorization ?? '';
  assert.equal(auth, `Basic ${Buffer.from('client-1:ffa-secret').toString('base64')}`);
  assert.equal(
    createHash('sha256').update(tokenBody?.get('code_verifier') ?? '').digest('base64url'),
    flow.authUrl.searchParams.get('code_challenge'),
  );

  // 回调地址只解析，绝不请求；userinfo 真的被请求过。
  assert.equal(flow.calls.some((item) => item.url.startsWith(REDIRECT)), false);
  assert.equal(flow.calls.some((item) => item.url === 'https://ffahub.net/userinfo'), true);

  const snapshot = JSON.stringify(flow.manager.snapshot());
  assert.equal(snapshot.includes('ffa_access_secret'), false);
  assert.equal(snapshot.includes(flow.idToken), false);
  assert.equal(snapshot.includes('ffa-secret'), false);
});

test('FFA：discovery 声明 client_secret_post 时用表单认证', async () => {
  let seen = false;
  const flow = await ffaFlow({
    discovery: { ...BASE_DISCOVERY, token_endpoint_auth_methods_supported: ['client_secret_post'] },
    onTokenRequest: (body, init) => {
      seen = true;
      assert.equal(body.get('client_secret'), 'ffa-secret');
      assert.equal(body.get('client_id'), 'client-1');
      assert.equal((init?.headers as Record<string, string>).authorization, undefined);
    },
  });
  assert.equal(seen, true);
  assert.equal(flow.result.ok, true);
});

test('FFA：discovery 的 issuer 必须存在且严格等于 https://ffahub.net', async () => {
  for (const issuer of [undefined, 'https://ffahub.net/', 'https://sub.ffahub.net']) {
    const discovery = { ...BASE_DISCOVERY };
    delete discovery.issuer;
    if (issuer !== undefined) discovery.issuer = issuer;
    const { fetch: fetchImpl, calls } = recorder(() => json(discovery));
    const m = manager(fetchImpl);
    const result = await m.beginFfa(true);
    assert.equal(result.ok, false, String(issuer));
    if (!result.ok) assert.equal(result.code, 'E_LOGIN_CONFIG', String(issuer));
    assert.equal(calls.length, 1);
  }
});

test('FFA：token 错误的 error_description 不回显', async () => {
  const flow = await ffaFlow({
    tokenResponse: () => ({ error: 'invalid_grant', error_description: 'upstream secret detail' }),
  });
  assert.equal(flow.result.ok, false);
  if (!flow.result.ok) {
    assert.equal(flow.result.code, 'E_LOGIN_TOKEN');
    assert.doesNotMatch(flow.result.reason, /upstream secret detail/);
    assert.match(flow.result.reason, /授权码无效/);
  }
  assert.equal(flow.manager.account(), '');
});

test('FFA：userinfo 的 sub 与 ID token 不一致时拒绝', async () => {
  const flow = await ffaFlow({ userinfo: { sub: 'someone-else' } });
  assert.equal(flow.result.ok, false);
  if (!flow.result.ok) {
    assert.equal(flow.result.code, 'E_LOGIN_TOKEN');
    assert.match(flow.result.reason, /sub 与 ID token 不一致/);
  }
  assert.equal(flow.manager.account(), '');
});

test('FFA：issuer / audience / azp / nonce / exp / iat / nbf / 寿命 / 签名错误都拒绝', async () => {
  const seconds = Math.floor(1_700_000_000_000 / 1000);
  const base = (nonce: string): Record<string, unknown> => ({
    iss: FFA_ISSUER,
    aud: 'client-1',
    nonce,
    iat: seconds,
    exp: seconds + 300,
    sub: 's',
  });
  const cases: Array<[string, FfaFlowOptions]> = [
    ['issuer 带尾斜杠', { claims: (nonce) => ({ ...base(nonce), iss: `${FFA_ISSUER}/` }) }],
    ['issuer 是子域', { claims: (nonce) => ({ ...base(nonce), iss: 'https://sub.ffahub.net' }) }],
    ['audience 不对', { claims: (nonce) => ({ ...base(nonce), aud: 'other-client' }) }],
    ['azp 不对', { claims: (nonce) => ({ ...base(nonce), azp: 'other-client' }) }],
    [
      'aud 多个值但没有 azp',
      { claims: (nonce) => ({ ...base(nonce), aud: ['client-1', 'second-client'] }) },
    ],
    ['nonce 不对', { claims: (nonce) => ({ ...base(nonce), nonce: `${nonce}-wrong` }) }],
    ['已过期', { claims: (nonce) => ({ ...base(nonce), exp: seconds - 10 }) }],
    ['iat 在未来', { claims: (nonce) => ({ ...base(nonce), iat: seconds + 3600 }) }],
    ['nbf 在未来', { claims: (nonce) => ({ ...base(nonce), nbf: seconds + 3600 }) }],
    ['寿命过长', { claims: (nonce) => ({ ...base(nonce), exp: seconds + 3600 }) }],
    ['缺 iat', { claims: (nonce) => { const c = base(nonce); delete c.iat; return c; } }],
    ['签名密钥不对', { signer: otherPrivateKey }],
    ['JWKS 是另一把钥匙', { jwks: { keys: [{ ...otherJwk, kid: 'k1', use: 'sig', alg: 'RS256' }] } }],
  ];
  for (const [name, options] of cases) {
    const flow = await ffaFlow(options);
    assert.equal(flow.result.ok, false, name);
    if (!flow.result.ok) assert.equal(flow.result.code, 'E_LOGIN_TOKEN', name);
    assert.equal(flow.manager.account(), '', name);
  }
});

test('FFA：state 与回调来源不匹配时不兑换', async () => {
  const wrongState = await ffaFlow({ callback: () => `${REDIRECT}?code=the-code&state=wrong` });
  assert.equal(wrongState.result.ok, false);
  if (!wrongState.result.ok) assert.equal(wrongState.result.code, 'E_LOGIN_STATE');
  assert.equal(wrongState.calls.length, 1, '只有 discovery，没有 token 请求');

  const wrongOrigin = await ffaFlow({
    callback: (state) =>
      `http://localhost:9999/callback?code=the-code&state=${encodeURIComponent(state)}`,
  });
  assert.equal(wrongOrigin.result.ok, false);
  if (!wrongOrigin.result.ok) assert.equal(wrongOrigin.result.code, 'E_LOGIN_STATE');
  assert.equal(wrongOrigin.calls.length, 1);
});

test('redirect URI 按完整 URI 比较，不只比 origin + pathname', () => {
  const expected = new URL('https://ffahub.net/cb?tenant=a');
  assert.equal(matchesRedirect(new URL('https://ffahub.net/cb?tenant=a&code=x'), expected), true);
  assert.equal(matchesRedirect(new URL('https://ffahub.net/cb?tenant=b&code=x'), expected), false);
  assert.equal(matchesRedirect(new URL('https://ffahub.net/cb?code=x'), expected), false);
  assert.equal(matchesRedirect(new URL('https://ffahub.net/other?tenant=a'), expected), false);
  assert.equal(matchesRedirect(new URL('https://ffahub.net:8443/cb?tenant=a'), expected), false);
  assert.equal(matchesRedirect(new URL('https://ffahub.net/cb?tenant=a#frag'), expected), false);
});

test('FFA：discovery 里清单外的端点被拒绝', async () => {
  const { fetch: fetchImpl, calls } = recorder(() =>
    json({
      ...BASE_DISCOVERY,
      authorization_endpoint: 'https://evil.example/authorize',
    }),
  );
  const m = manager(fetchImpl);
  const result = await m.beginFfa(true);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'E_LOGIN_URL');
  assert.equal(calls.length, 1);
});

test('FFA：discovery 端点必须钉在 issuer 主机，允许清单只作第二道', async () => {
  // github.com 在允许清单里，但它不是 issuer 主机：origin 检查必须先拒绝。
  const { fetch: fetchImpl, calls } = recorder(() =>
    json({
      ...BASE_DISCOVERY,
      authorization_endpoint: 'https://github.com/authorize',
    }),
  );
  const m = manager(fetchImpl);
  const result = await m.beginFfa(true);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'E_LOGIN_CONFIG');
    assert.match(result.reason, /ffahub\.net/);
  }
  assert.equal(calls.length, 1);
});

test('author：登录名只作默认值，不覆盖手填；登出不消手填值', () => {
  assert.deepEqual(effectiveAuthor('', { loginAccount: 'octocat' }), {
    author: 'octocat',
    source: 'login',
  });
  assert.deepEqual(effectiveAuthor('hand', { loginAccount: 'octocat' }), {
    author: 'hand',
    source: 'config',
  });
  // 登出 = loginAccount 消失；手填值一直保留。
  assert.deepEqual(effectiveAuthor('hand', {}), { author: 'hand', source: 'config' });
});

test('World：create/start/webUi/state 零请求，account 经抽屉可达', async (t) => {
  const { fetch: fetchImpl, calls } = recorder(() => {
    throw new Error('不该请求');
  });
  const dataDir = tempDir('humanlike-workshop-login-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const world = new HumanlikeWorkshopWorld({
    cfg: {
      enabled: true,
      draftsRoot: '',
      allowedRoots: '',
      author: '',
      login: { ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS },
    },
    dataDir,
    identity: { homeDir: dataDir, cwd: dataDir, env: {} },
    login: { fetch: fetchImpl },
  });
  await world.start(makeFakeHost());
  t.after(async () => {
    await world.stop();
  });

  const decl = world.webUi();
  assert.ok(decl.panels?.some((panel) => panel.id === DESK_PANEL_ID));
  assert.ok(!decl.panels?.some((panel) => panel.id === 'account'), 'account 不再对宿主声明');
  const state = (await decl.invoke?.('status', 'state', [])) as {
    author: string;
    authorSource: string;
    login: { supported: boolean; unavailableReason: string | null };
  };
  assert.equal(state.author, '');
  assert.equal(state.authorSource, 'none');
  assert.equal(state.login.supported, false);
  assert.match(state.login.unavailableReason ?? '', /未启用/);

  const accountState = (await decl.invoke?.(DESK_PANEL_ID, 'call', ['account', 'state', []])) as {
    login: { supported: boolean };
  };
  assert.equal(accountState.login.supported, false);
  assert.equal(calls.length, 0);
});

test('World：FFA 登录走 invoke，登录名成为 author 默认值', async (t) => {
  const clock = 1_700_000_000_000;
  const boxes: FfaBoxes = { nonce: '', challenge: '' };
  const responder = ffaResponder(boxes, clock);
  const home = tempDir('humanlike-workshop-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const h = await harness(t, {
    author: '',
    identity: { homeDir: home, cwd: home, env: {} },
    login: {
      enabled: true,
      provider: 'ffa',
      clientId: 'client-1',
      redirectUri: REDIRECT,
    },
    loginRuntime: {
      fetch: responder.fetch,
      secret: (name) => (name === 'FFA_CLIENT_SECRET' ? 'ffa-secret' : ''),
      now: () => clock,
    },
  });

  const decl = h.world.webUi();
  const started = (await decl.invoke?.('account', 'ffaStart', [true])) as {
    ok: boolean;
    url: string;
  };
  assert.equal(started.ok, true);
  const authUrl = new URL(started.url);
  boxes.nonce = authUrl.searchParams.get('nonce') ?? '';
  boxes.challenge = authUrl.searchParams.get('code_challenge') ?? '';
  const state = authUrl.searchParams.get('state') ?? '';
  const callback = `${REDIRECT}?code=the-code&state=${encodeURIComponent(state)}`;

  const completed = (await decl.invoke?.('account', 'ffaComplete', [callback])) as {
    ok: boolean;
    account: string;
    provider: string;
  };
  assert.equal(completed.ok, true);
  assert.equal(completed.account, 'alont');
  assert.equal(completed.provider, 'ffa');

  const worldState = (await decl.invoke?.('status', 'state', [])) as {
    author: string;
    authorSource: string;
  };
  assert.equal(worldState.author, 'alont');
  assert.equal(worldState.authorSource, 'login');
});

test('World：登出真的清登录状态，author 回落到本机推导', async (t) => {
  let clock = 1_000_000;
  const { fetch: fetchImpl } = recorder((url) => {
    if (url === GITHUB_DEVICE_CODE_URL) {
      return json({
        device_code: 'device-secret',
        user_code: 'CODE-1',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_TOKEN_URL) return json({ access_token: 'gho_logout_secret' });
    if (url === GITHUB_USER_URL) return json({ login: 'octocat' });
    throw new Error(`unexpected ${url}`);
  });
  const home = tempDir('humanlike-workshop-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const h = await harness(t, {
    author: '',
    identity: { homeDir: home, cwd: home, env: {} },
    login: { enabled: true, provider: 'github', githubClientId: 'gh-client' },
    loginRuntime: { fetch: fetchImpl, now: () => clock },
  });

  const decl = h.world.webUi();
  await decl.invoke?.('account', 'githubStart', [true]);
  clock += 5000;
  const polled = (await decl.invoke?.('account', 'githubPoll', [])) as { status: string };
  assert.equal(polled.status, 'authorized');

  let state = (await decl.invoke?.('status', 'state', [])) as {
    author: string;
    authorSource: string;
  };
  assert.equal(state.author, 'octocat');
  assert.equal(state.authorSource, 'login');

  await decl.invoke?.('account', 'logout', []);
  state = (await decl.invoke?.('status', 'state', [])) as {
    author: string;
    authorSource: string;
  };
  assert.equal(state.author, '');
  assert.equal(state.authorSource, 'none');
});

test('登录后导出只带账号名，不带 token', async (t) => {
  let clock = 1_000_000;
  const { fetch: fetchImpl } = recorder((url) => {
    if (url === GITHUB_DEVICE_CODE_URL) {
      return json({
        device_code: 'device-secret',
        user_code: 'CODE-1',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_TOKEN_URL) return json({ access_token: 'gho_export_secret', token_type: 'bearer' });
    if (url === GITHUB_USER_URL) return json({ login: 'octocat' });
    throw new Error(`unexpected ${url}`);
  });
  const h = await harness(t, {
    author: '',
    login: { enabled: true, provider: 'github', githubClientId: 'gh-client' },
    loginRuntime: { fetch: fetchImpl, now: () => clock },
  });

  const decl = h.world.webUi();
  const started = (await decl.invoke?.('account', 'githubStart', [true])) as { ok: boolean };
  assert.equal(started.ok, true);
  clock += 5000;
  const polled = (await decl.invoke?.('account', 'githubPoll', [])) as { status: string };
  assert.equal(polled.status, 'authorized');

  const out = join(h.dataDir, 'login.bundle.json');
  const exported = await call(h.world, TOOL_EXPORT, { files: minimalPackFiles(), out });
  assert.equal(isFailed(exported), false, textOf(exported));
  const text = readFileSync(out, 'utf8');
  assert.equal(text.includes('gho_export_secret'), false);
  assert.match(text, /octocat/);
});
