/**
 * FFA Hub 的 OIDC 授权码登录（S256 PKCE + state + nonce）。
 *
 * 边界：
 * - discovery 的每个端点（授权、token、JWKS、userinfo）必须先与 issuer 同 origin
 *   （https://ffahub.net），再过多 login-net 的同一张允许清单；issuer 必须存在且严格相等。
 * - /token 的客户端认证方式读 discovery 的 token_endpoint_auth_methods_supported，
 *   只支持 client_secret_basic（OIDC 缺省）与 client_secret_post。
 * - 回调地址只解析、绝不请求；redirect URI 按登记值逐项比较，不只比 origin + pathname。
 * - ID token 先验签再验 claims；拿到 access token 后还要向 userinfo 在线核一次，
 *   它的 sub 必须等于 ID token 的 sub。
 * - 上游的 error / error_description 原文不回显：只给本模块自己的说明。
 * - 每个 await 之后都用 isCurrent() 确认这次尝试没被取消/取代，再继续。
 */
import { createHash, randomBytes } from 'node:crypto';
import { isRecord } from 'humanlike-playbook-schema';
import {
  checkLoginUrl,
  fetchJson,
  loginFailure,
  oauthErrorText,
  type FetchJsonOptions,
  type LoginResult,
} from '../login-net.ts';
import { verifyIdToken } from './id-token.ts';

export const FFA_ISSUER = 'https://ffahub.net';
export const FFA_DISCOVERY_URL = `${FFA_ISSUER}/.well-known/openid-configuration`;
export const FFA_CLIENT_SECRET_NAME = 'FFA_CLIENT_SECRET';

/** /token 客户端认证方式；只收 discovery 明确列出（或缺省）的这两种。 */
export type TokenAuthMethod = 'client_secret_basic' | 'client_secret_post';

export interface FfaEndpoints {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly userinfoEndpoint: string;
  readonly tokenAuthMethod: TokenAuthMethod;
}

/** 一次 FFA 登录在内存里的全部状态；配置值在这里定格，之后改配置不影响本次流程。 */
export interface FfaPending {
  readonly kind: 'ffa';
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly userinfoEndpoint: string;
  readonly tokenAuthMethod: TokenAuthMethod;
}

export interface FfaCompletion {
  readonly result: LoginResult<{ readonly account: string }>;
  /** 授权码已经兑换或确定不可再用：调用方应丢弃这份 pending。 */
  readonly pendingConsumed: boolean;
}

const cancelled = (): LoginResult<never> => loginFailure('E_LOGIN_CANCELLED', '已取消');

function randomToken(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

/** OAuth 的 Basic 凭据按 application/x-www-form-urlencoded 先编码再拼接。 */
function formEncode(value: string): string {
  return new URLSearchParams({ value }).toString().slice('value='.length);
}

function basicAuth(clientId: string, clientSecret: string): string {
  const pair = `${formEncode(clientId)}:${formEncode(clientSecret)}`;
  return `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
}

function readTokenAuthMethod(value: unknown): LoginResult<TokenAuthMethod> {
  // OIDC 的缺省是 client_secret_basic。
  if (value === undefined) return { ok: true, value: 'client_secret_basic' };
  if (!Array.isArray(value)) {
    return loginFailure('E_LOGIN_CONFIG', 'discovery 的 token_endpoint_auth_methods_supported 不是数组');
  }
  const methods = value.filter((item): item is string => typeof item === 'string');
  if (methods.includes('client_secret_basic')) return { ok: true, value: 'client_secret_basic' };
  if (methods.includes('client_secret_post')) return { ok: true, value: 'client_secret_post' };
  return loginFailure(
    'E_LOGIN_CONFIG',
    'FFA 只支持 client_secret_basic 或 client_secret_post 认证',
  );
}

/**
 * discovery 的每个端点都必须与 issuer 同 origin（https://ffahub.net）；
 * 允许清单只是第二道，不替 issuer 主机背书。
 */
export function readDiscovery(value: unknown): LoginResult<FfaEndpoints> {
  if (!isRecord(value)) return loginFailure('E_LOGIN_JSON', 'discovery 不是 JSON 对象');
  if (value['issuer'] !== FFA_ISSUER) {
    return loginFailure('E_LOGIN_CONFIG', `discovery issuer 必须是 ${FFA_ISSUER}`);
  }
  const endpoint = (key: string): LoginResult<string> => {
    const raw = value[key];
    if (typeof raw !== 'string' || raw.trim() === '') {
      return loginFailure('E_LOGIN_CONFIG', `discovery 缺少 ${key}`);
    }
    const checked = checkLoginUrl(raw.trim());
    if (!checked.ok) return checked;
    // 第一道：端点必须钉在 issuer 主机上。允许清单（checkLoginUrl）只管「能不能连」，
    // 不能把 github.com 之类的其它允许主机变成 FFA 的端点。
    if (checked.value.origin !== FFA_ISSUER) {
      return loginFailure(
        'E_LOGIN_CONFIG',
        `discovery 的 ${key} 必须是 ${FFA_ISSUER} 的地址（origin 是 ${checked.value.origin}）`,
      );
    }
    return { ok: true, value: checked.value.toString() };
  };
  const authorization = endpoint('authorization_endpoint');
  if (!authorization.ok) return authorization;
  const token = endpoint('token_endpoint');
  if (!token.ok) return token;
  const jwks = endpoint('jwks_uri');
  if (!jwks.ok) return jwks;
  const userinfo = endpoint('userinfo_endpoint');
  if (!userinfo.ok) return userinfo;
  const authMethod = readTokenAuthMethod(value['token_endpoint_auth_methods_supported']);
  if (!authMethod.ok) return authMethod;
  return {
    ok: true,
    value: {
      authorizationEndpoint: authorization.value,
      tokenEndpoint: token.value,
      jwksUri: jwks.value,
      userinfoEndpoint: userinfo.value,
      tokenAuthMethod: authMethod.value,
    },
  };
}

/**
 * 回调地址是否落在登记的 redirect URI 上。
 * 比较 scheme / host / port / pathname，并要求登记 URI 的每个查询参数（含重复键）都在回调里；
 * 登记 URI 带 fragment 一律视为配置错误（OAuth 回调不带 fragment）。
 */
export function matchesRedirect(callback: URL, expected: URL): boolean {
  if (expected.username !== '' || expected.password !== '' || expected.hash !== '') return false;
  if (callback.hash !== '') return false;
  if (callback.origin !== expected.origin || callback.pathname !== expected.pathname) return false;
  for (const [key, value] of expected.searchParams) {
    if (!callback.searchParams.getAll(key).includes(value)) return false;
  }
  return true;
}

export interface OpenFfaOptions {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly fetchOptions: FetchJsonOptions;
}

/** 第一步：discovery → 生成 state / nonce / S256 PKCE → 授权链接。 */
export async function openFfaAuthorization(
  options: OpenFfaOptions,
): Promise<LoginResult<{ readonly pending: FfaPending; readonly url: string }>> {
  try {
    new URL(options.redirectUri);
  } catch {
    return loginFailure('E_LOGIN_CONFIG', 'redirect URI 不是合法网址');
  }

  const discovery = await fetchJson(
    FFA_DISCOVERY_URL,
    { method: 'GET', headers: { accept: 'application/json' } },
    options.fetchOptions,
  );
  if (!discovery.ok) return discovery;
  const endpoints = readDiscovery(discovery.value);
  if (!endpoints.ok) return endpoints;

  const state = randomToken(32);
  const nonce = randomToken(32);
  const verifier = randomToken(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const url = new URL(endpoints.value.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('scope', 'openid profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');

  return {
    ok: true,
    value: {
      pending: {
        kind: 'ffa',
        state,
        nonce,
        verifier,
        clientId: options.clientId,
        redirectUri: options.redirectUri,
        tokenEndpoint: endpoints.value.tokenEndpoint,
        jwksUri: endpoints.value.jwksUri,
        userinfoEndpoint: endpoints.value.userinfoEndpoint,
        tokenAuthMethod: endpoints.value.tokenAuthMethod,
      },
      url: url.toString(),
    },
  };
}

export interface FinishFfaOptions {
  readonly pending: FfaPending;
  readonly callbackUrl: string;
  readonly clientSecret: string;
  readonly fetchOptions: FetchJsonOptions;
  readonly now: number;
  /** 这次尝试是否仍是当前那次（未被取消或取代）。 */
  readonly isCurrent: () => boolean;
}

/**
 * 第二步：解析回调 → 兑换 token → 验 ID token → userinfo 在线核验。
 * 只有成功才返回 account；pendingConsumed 告诉调用方这份 pending 是否该丢。
 */
export async function finishFfaLogin(options: FinishFfaOptions): Promise<FfaCompletion> {
  const { pending } = options;

  let callback: URL;
  try {
    callback = new URL(options.callbackUrl);
  } catch {
    return { result: loginFailure('E_LOGIN_STATE', '回调地址不是合法网址'), pendingConsumed: false };
  }
  let expected: URL;
  try {
    expected = new URL(pending.redirectUri);
  } catch {
    return { result: loginFailure('E_LOGIN_CONFIG', 'redirect URI 不是合法网址'), pendingConsumed: false };
  }
  if (!matchesRedirect(callback, expected)) {
    return {
      result: loginFailure('E_LOGIN_STATE', '回调地址与登记的 redirect URI 不一致'),
      pendingConsumed: false,
    };
  }

  const errorCode = callback.searchParams.get('error');
  if (errorCode !== null && errorCode !== '') {
    return {
      result: loginFailure('E_LOGIN_TOKEN', `授权被拒绝：${oauthErrorText(errorCode)}`),
      pendingConsumed: true,
    };
  }
  const code = callback.searchParams.get('code') ?? '';
  const state = callback.searchParams.get('state') ?? '';
  if (code === '' || state === '') {
    return { result: loginFailure('E_LOGIN_STATE', '回调地址缺少 code 或 state'), pendingConsumed: false };
  }
  if (state !== pending.state) {
    return { result: loginFailure('E_LOGIN_STATE', 'state 不匹配，已忽略这次回调'), pendingConsumed: false };
  }

  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/x-www-form-urlencoded',
  };
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.verifier,
  });
  if (pending.tokenAuthMethod === 'client_secret_post') {
    form.set('client_secret', options.clientSecret);
  } else {
    headers['authorization'] = basicAuth(pending.clientId, options.clientSecret);
  }

  const exchanged = await fetchJson(
    pending.tokenEndpoint,
    { method: 'POST', headers, body: form.toString() },
    options.fetchOptions,
  );
  if (!options.isCurrent()) return { result: cancelled(), pendingConsumed: false };
  // 网络失败时保留 pending：授权码还没被消费，用户可手工重试。
  if (!exchanged.ok) return { result: exchanged, pendingConsumed: false };
  if (!isRecord(exchanged.value)) {
    return { result: loginFailure('E_LOGIN_JSON', 'token 响应不是 JSON 对象'), pendingConsumed: true };
  }
  const tokenError = exchanged.value['error'];
  if (tokenError !== undefined) {
    return {
      result: loginFailure('E_LOGIN_TOKEN', `FFA 拒绝兑换：${oauthErrorText(tokenError)}`),
      pendingConsumed: true,
    };
  }
  const idToken = exchanged.value['id_token'];
  if (typeof idToken !== 'string' || idToken === '') {
    return { result: loginFailure('E_LOGIN_TOKEN', 'token 响应没有 id_token'), pendingConsumed: true };
  }
  const accessToken = exchanged.value['access_token'];
  if (typeof accessToken !== 'string' || accessToken === '') {
    return {
      result: loginFailure('E_LOGIN_TOKEN', 'token 响应没有 access_token，无法在线核验'),
      pendingConsumed: true,
    };
  }

  const jwks = await fetchJson(
    pending.jwksUri,
    { method: 'GET', headers: { accept: 'application/json' } },
    options.fetchOptions,
  );
  if (!options.isCurrent()) return { result: cancelled(), pendingConsumed: false };
  if (!jwks.ok) {
    // 授权码已经兑换，重试只会得到「重复兑换」；这份 pending 不能再留。
    return { result: jwks, pendingConsumed: true };
  }

  const verified = verifyIdToken(idToken, {
    jwks: jwks.value,
    issuer: FFA_ISSUER,
    audience: pending.clientId,
    nonce: pending.nonce,
    now: options.now,
  });
  if (!verified.ok) return { result: verified, pendingConsumed: true };

  // 在线核验授权状态：userinfo 的 sub 必须就是 ID token 的 sub。
  const userinfo = await fetchJson(
    pending.userinfoEndpoint,
    {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
    },
    options.fetchOptions,
  );
  if (!options.isCurrent()) return { result: cancelled(), pendingConsumed: false };
  if (!userinfo.ok) {
    return { result: loginFailure(userinfo.code, `在线核验失败：${userinfo.reason}`), pendingConsumed: true };
  }
  if (!isRecord(userinfo.value)) {
    return { result: loginFailure('E_LOGIN_JSON', 'userinfo 不是 JSON 对象'), pendingConsumed: true };
  }
  const userinfoSub = userinfo.value['sub'];
  if (typeof userinfoSub !== 'string' || userinfoSub.trim() !== verified.value.subject) {
    return {
      result: loginFailure('E_LOGIN_TOKEN', '在线核验失败：userinfo 的 sub 与 ID token 不一致'),
      pendingConsumed: true,
    };
  }

  return { result: { ok: true, value: { account: verified.value.name } }, pendingConsumed: true };
}
