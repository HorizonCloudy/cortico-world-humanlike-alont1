/**
 * GitHub OAuth Device Flow（公开客户端：只有 client id，没有 secret，也没有回调地址）。
 *
 * - device/code 换一次性代码；浏览器只拿到 user_code 与验证页。
 * - 轮询按服务端给的 interval；slow_down 把间隔加 5 秒；过期 / 拒绝 / 任何错误都停。
 * - 拿到 access token 后立刻 GET /user 取 login，token 只出现在 Authorization 头里，
 *   不存字段、不进返回值、不写日志。
 * - 上游 error 原文不回显：只给稳定码对应的自有说明。
 * - pending 由 LoginManager 持有；本模块只读它、更新 nextPollAt / intervalMs，不负责清理。
 */
import { isRecord } from 'humanlike-playbook-schema';
import {
  checkLoginUrl,
  fetchJson,
  loginFailure,
  oauthErrorText,
  type FetchJsonOptions,
  type LoginResult,
} from '../login-net.ts';
import { clip } from '../text.ts';

export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_URL = 'https://api.github.com/user';
export const GITHUB_VERIFICATION_URL = 'https://github.com/login/device';

export const GITHUB_USER_AGENT = 'cortico-world-humanlike-workshop';

const MAX_ACCOUNT_CHARS = 120;
const DEFAULT_EXPIRES_SECONDS = 900;
const DEFAULT_INTERVAL_SECONDS = 5;
const SLOW_DOWN_STEP_MS = 5000;

export interface GithubPending {
  readonly kind: 'github';
  readonly deviceCode: string;
  /** 配置里的 githubClientId，开始时定格。 */
  readonly clientId: string;
  intervalMs: number;
  readonly expiresAt: number;
  nextPollAt: number;
}

export interface GithubPoll {
  readonly status: 'pending' | 'slow_down' | 'authorized' | 'expired' | 'denied' | 'error';
  readonly account?: string;
  readonly interval?: number;
  readonly waitSeconds?: number;
  readonly reason?: string;
}

export interface GithubStart {
  readonly pending: GithubPending;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 验证页只展示，不请求；不在 github.com 时退回固定常量，避免显示上游给的任意网址。 */
function displayVerificationUri(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') return GITHUB_VERIFICATION_URL;
  const checked = checkLoginUrl(raw.trim());
  if (!checked.ok || checked.value.hostname !== 'github.com') return GITHUB_VERIFICATION_URL;
  return checked.value.toString();
}

export interface StartGithubOptions {
  readonly clientId: string;
  readonly fetchOptions: FetchJsonOptions;
  readonly now: number;
}

/** 第一步：POST device/code。device_code 只进 pending，不进返回值。 */
export async function startGithubLogin(
  options: StartGithubOptions,
): Promise<LoginResult<GithubStart>> {
  const form = new URLSearchParams({ client_id: options.clientId });
  const posted = await fetchJson(
    GITHUB_DEVICE_CODE_URL,
    {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    },
    options.fetchOptions,
  );
  if (!posted.ok) return posted;
  if (!isRecord(posted.value)) return loginFailure('E_LOGIN_JSON', '设备码响应不是 JSON 对象');

  const record = posted.value;
  const error = record['error'];
  if (typeof error === 'string' && error !== '') {
    return loginFailure('E_LOGIN_TOKEN', `GitHub 拒绝设备码：${oauthErrorText(error)}`);
  }
  const deviceCode = record['device_code'];
  const userCode = record['user_code'];
  if (typeof deviceCode !== 'string' || deviceCode === '') {
    return loginFailure('E_LOGIN_JSON', '设备码响应缺少 device_code');
  }
  if (typeof userCode !== 'string' || userCode === '') {
    return loginFailure('E_LOGIN_JSON', '设备码响应缺少 user_code');
  }
  const expiresIn = positiveNumber(record['expires_in'], DEFAULT_EXPIRES_SECONDS);
  const interval = positiveNumber(record['interval'], DEFAULT_INTERVAL_SECONDS);

  return {
    ok: true,
    value: {
      pending: {
        kind: 'github',
        deviceCode,
        clientId: options.clientId,
        intervalMs: interval * 1000,
        expiresAt: options.now + expiresIn * 1000,
        nextPollAt: options.now + interval * 1000,
      },
      userCode,
      verificationUri: displayVerificationUri(record['verification_uri']),
      expiresIn,
      interval,
    },
  };
}

export interface PollGithubOptions {
  readonly pending: GithubPending;
  readonly fetchOptions: FetchJsonOptions;
  readonly now: number;
  /** 这次尝试是否仍是当前那次（未被取消或取代）。 */
  readonly isCurrent: () => boolean;
}

const cancelledPoll = (): GithubPoll => ({ status: 'error', reason: '已取消' });

/**
 * 第二步：一次轮询。未到 interval 不发请求；终态由调用方清理 pending。
 * 拿到 token 后取 /user，但在返回账户名之前必须确认没被取消。
 */
export async function pollGithubLogin(options: PollGithubOptions): Promise<GithubPoll> {
  const { pending } = options;
  if (!options.isCurrent()) return cancelledPoll();
  const now = options.now;
  if (now >= pending.expiresAt) {
    return { status: 'expired', reason: '设备码已过期，请重新开始' };
  }
  if (now < pending.nextPollAt) {
    return { status: 'pending', waitSeconds: Math.ceil((pending.nextPollAt - now) / 1000) };
  }

  const form = new URLSearchParams({
    client_id: pending.clientId,
    device_code: pending.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  const posted = await fetchJson(
    GITHUB_TOKEN_URL,
    {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    },
    options.fetchOptions,
  );
  if (!options.isCurrent()) return cancelledPoll();
  if (!posted.ok) return { status: 'error', reason: `${posted.code}：${posted.reason}` };
  if (!isRecord(posted.value)) {
    return { status: 'error', reason: 'token 响应不是 JSON 对象' };
  }

  const record = posted.value;
  const token = record['access_token'];
  if (typeof token === 'string' && token !== '') {
    const user = await fetchJson(
      GITHUB_USER_URL,
      {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': GITHUB_USER_AGENT,
        },
      },
      options.fetchOptions,
    );
    // token 到此为止：不赋给字段、不进返回值、不写日志。
    if (!options.isCurrent()) return cancelledPoll();
    if (!user.ok) return { status: 'error', reason: `取账号失败：${user.reason}` };
    const login = isRecord(user.value) ? user.value['login'] : undefined;
    if (typeof login !== 'string' || login.trim() === '') {
      return { status: 'error', reason: 'GitHub 用户信息没有 login' };
    }
    return { status: 'authorized', account: clip(login.trim(), MAX_ACCOUNT_CHARS) };
  }

  const error = typeof record['error'] === 'string' ? record['error'] : '';
  if (error === 'authorization_pending') {
    pending.nextPollAt = options.now + pending.intervalMs;
    return { status: 'pending', waitSeconds: Math.ceil(pending.intervalMs / 1000) };
  }
  if (error === 'slow_down') {
    pending.intervalMs += SLOW_DOWN_STEP_MS;
    pending.nextPollAt = options.now + pending.intervalMs;
    return { status: 'slow_down', interval: pending.intervalMs / 1000 };
  }
  if (error === 'expired_token') {
    return { status: 'expired', reason: '设备码已过期' };
  }
  if (error === 'access_denied') {
    return { status: 'denied', reason: '用户拒绝了授权' };
  }
  return {
    status: 'error',
    reason:
      error === '' ? 'GitHub 响应既没有 access_token 也没有 error' : `GitHub 返回：${oauthErrorText(error)}`,
  };
}
