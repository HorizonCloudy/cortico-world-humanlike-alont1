/**
 * FFA OIDC 的 ID token 校验：RS256 签名（JWKS）＋ claims。
 *
 * 顺序是硬要求：先验签，再验 claims。签名不过的 token，其 claims 一律不可信，
 * 连「issuer 不对」这样的诊断都不该基于它给出。
 *
 * claims：iss 严格相等、aud、azp、nonce、exp、iat / nbf（带 60 秒时钟容差）、
 * 以及 exp - iat 的最长寿命（FFA 的 ID token 只有五分钟，这里留到十分钟）。
 * 只返回 subject 与显示名；token 本身不出这个函数。
 */
import { createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { isRecord } from 'humanlike-playbook-schema';
import { loginFailure, type LoginResult } from '../login-net.ts';
import { clip } from '../text.ts';

export interface IdTokenIdentity {
  readonly subject: string;
  readonly name: string;
}

export interface VerifyIdTokenOptions {
  readonly jwks: unknown;
  readonly issuer: string;
  readonly audience: string;
  readonly nonce: string;
  readonly now: number;
  /** 缺省 MAX_ID_TOKEN_LIFETIME_SECONDS。 */
  readonly maxLifetimeSeconds?: number;
}

/** FFA 签五分钟的 ID token；十分钟是给慢时钟与实现余量的硬上限。 */
export const MAX_ID_TOKEN_LIFETIME_SECONDS = 600;

/** iat / nbf 允许的时钟偏差。exp 仍按当前时刻严格判断。 */
const CLOCK_SKEW_SECONDS = 60;

const MAX_ACCOUNT_CHARS = 120;

function decodeJsonObject(part: string): LoginResult<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (!isRecord(value)) return loginFailure('E_LOGIN_TOKEN', 'ID token 段不是 JSON 对象');
    return { ok: true, value };
  } catch {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 段不是合法 JSON');
  }
}

function audienceMatches(aud: unknown, clientId: string): boolean {
  if (typeof aud === 'string') return aud === clientId;
  if (Array.isArray(aud)) return aud.some((item) => item === clientId);
  return false;
}

function selectJwks(jwks: unknown, kid: unknown): Array<Record<string, unknown>> {
  if (!isRecord(jwks)) return [];
  const keys = jwks['keys'];
  if (!Array.isArray(keys)) return [];
  return keys.filter((item): item is Record<string, unknown> => {
    if (!isRecord(item)) return false;
    if (item['kty'] !== 'RSA') return false;
    if (typeof item['n'] !== 'string' || typeof item['e'] !== 'string') return false;
    if (item['use'] !== undefined && item['use'] !== 'sig') return false;
    if (item['alg'] !== undefined && item['alg'] !== 'RS256') return false;
    if (typeof kid === 'string' && kid !== '' && item['kid'] !== kid) return false;
    return true;
  });
}

function displayNameOf(claims: Record<string, unknown>, subject: string): string {
  for (const key of ['preferred_username', 'name', 'nickname']) {
    const value = claims[key];
    if (typeof value === 'string' && value.trim() !== '') return clip(value.trim(), MAX_ACCOUNT_CHARS);
  }
  return clip(subject, MAX_ACCOUNT_CHARS);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 验签之后的 claims 校验；任何一条不过都拒绝。 */
function verifyClaims(
  claims: Record<string, unknown>,
  options: VerifyIdTokenOptions,
): LoginResult<{ readonly subject: string; readonly name: string }> {
  // 严格相等：不接受尾斜杠、大小写变体或子域。
  if (claims['iss'] !== options.issuer) {
    return loginFailure('E_LOGIN_TOKEN', `ID token issuer 不是 ${options.issuer}`);
  }
  if (!audienceMatches(claims['aud'], options.audience)) {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 受众不匹配');
  }
  const aud = claims['aud'];
  const azp = claims['azp'];
  if (azp !== undefined) {
    if (typeof azp !== 'string' || azp !== options.audience) {
      return loginFailure('E_LOGIN_TOKEN', 'ID token azp 与客户端不一致');
    }
  } else if (Array.isArray(aud) && aud.length > 1) {
    // OIDC：aud 有多个值时 azp 必填。
    return loginFailure('E_LOGIN_TOKEN', 'ID token 有多个受众但没有 azp');
  }
  if (claims['nonce'] !== options.nonce) {
    return loginFailure('E_LOGIN_TOKEN', 'ID token nonce 不匹配');
  }

  const nowSeconds = options.now / 1000;
  const exp = claims['exp'];
  if (!isFiniteNumber(exp) || exp <= nowSeconds) {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 已过期或没有 exp');
  }
  const iat = claims['iat'];
  if (!isFiniteNumber(iat)) {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 没有 iat');
  }
  if (iat > nowSeconds + CLOCK_SKEW_SECONDS) {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 的 iat 在未来');
  }
  const nbf = claims['nbf'];
  if (nbf !== undefined && (!isFiniteNumber(nbf) || nbf > nowSeconds + CLOCK_SKEW_SECONDS)) {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 的 nbf 在未来');
  }
  const maxLifetime = options.maxLifetimeSeconds ?? MAX_ID_TOKEN_LIFETIME_SECONDS;
  if (exp <= iat || exp - iat > maxLifetime) {
    return loginFailure('E_LOGIN_TOKEN', `ID token 寿命超过 ${maxLifetime} 秒`);
  }

  const subject = claims['sub'];
  if (typeof subject !== 'string' || subject.trim() === '') {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 没有 sub');
  }
  const trimmed = subject.trim();
  return { ok: true, value: { subject: trimmed, name: displayNameOf(claims, trimmed) } };
}

export function verifyIdToken(
  token: string,
  options: VerifyIdTokenOptions,
): LoginResult<IdTokenIdentity> {
  const parts = token.split('.');
  if (parts.length !== 3) return loginFailure('E_LOGIN_TOKEN', 'ID token 形状不对');
  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];

  const header = decodeJsonObject(rawHeader);
  if (!header.ok) return header;
  const payload = decodeJsonObject(rawPayload);
  if (!payload.ok) return payload;

  if (header.value['alg'] !== 'RS256') {
    return loginFailure('E_LOGIN_TOKEN', 'ID token 算法必须是 RS256');
  }

  const candidates = selectJwks(options.jwks, header.value['kid']);
  if (candidates.length === 0) {
    return loginFailure('E_LOGIN_TOKEN', 'JWKS 里没有可用的 RS256 签名密钥');
  }

  const signed = Buffer.from(`${rawHeader}.${rawPayload}`);
  const signature = Buffer.from(rawSignature, 'base64url');
  let signatureOk = false;
  for (const jwk of candidates) {
    try {
      const key: KeyObject = createPublicKey({
        key: { kty: 'RSA', n: jwk['n'] as string, e: jwk['e'] as string },
        format: 'jwk',
      });
      if (verify('RSA-SHA256', signed, key, signature)) {
        signatureOk = true;
        break;
      }
    } catch {
      // 这把密钥坏了就试下一把；全试完仍失败按签名失败处理。
    }
  }
  if (!signatureOk) return loginFailure('E_LOGIN_TOKEN', 'ID token 签名校验失败');

  // 签名已过，claims 才可信。
  return verifyClaims(payload.value, options);
}
