/**
 * 账户登录的编排：配置归一化、provider 描述表、pending 生命周期与两个流程的入口。
 *
 * 状态机只有一份 pending（同一时刻只允许一个登录流程）。每次尝试带一个 generation：
 * 取消、登出、停止或开始新流程都会递增它并中止在途请求；await 之后 generation 变了，
 * 就不再提交账户名、也不清理别人的 pending。
 *
 * 网络只在 start / complete / poll 里发生；构造、快照与面板渲染零请求。
 */
import { loginFailure, type LoginFetch, type LoginResult } from '../login-net.ts';
import {
  FFA_CLIENT_SECRET_NAME,
  finishFfaLogin,
  openFfaAuthorization,
  type FfaPending,
} from './ffa.ts';
import {
  pollGithubLogin,
  startGithubLogin,
  type GithubPending,
  type GithubPoll,
} from './github.ts';

/** 登录方式。none = 未选择，两个具体方式各自默认关闭。 */
export const LOGIN_PROVIDERS = ['none', 'github', 'ffa'] as const;
export type LoginProvider = (typeof LOGIN_PROVIDERS)[number];

/** worlds.humanlike-workshop.login 段。 */
export interface HumanlikeWorkshopLoginSection {
  enabled: boolean;
  provider: LoginProvider;
  /** FFA OIDC client id（登记在 FFA Hub 维护者那里）。 */
  clientId: string;
  /** FFA 登记的精确 redirect URI；回调地址只与它比较，绝不请求。 */
  redirectUri: string;
  /** GitHub OAuth App 的 client id（device flow 是公开客户端，不需要 secret）。 */
  githubClientId: string;
}

/**
 * 源默认值。冻结：部署侧合并会就地改配置对象，共享引用不能被改。
 * defaults() 每次再摊开成新对象（见 world.ts）。
 */
export const HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS: HumanlikeWorkshopLoginSection = Object.freeze({
  enabled: false,
  provider: 'none',
  clientId: '',
  redirectUri: '',
  githubClientId: '',
});

/** 配置里可能是任意字符串；认不出就当未选择，不猜。 */
export function normalizeProvider(value: unknown): LoginProvider {
  return value === 'github' || value === 'ffa' ? value : 'none';
}

/** 构造时一次算好：全部是 trim 过的字符串，provider 已归一。 */
export interface NormalizedLoginConfig {
  readonly enabled: boolean;
  readonly provider: LoginProvider;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly githubClientId: string;
}

const trimText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** 部分配置、null 或任意脏值都不抛错；缺的字段按默认值。 */
export function normalizeLoginConfig(raw: unknown): NormalizedLoginConfig {
  const record: Record<string, unknown> =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    enabled: record['enabled'] === true,
    provider: normalizeProvider(record['provider']),
    clientId: trimText(record['clientId']),
    redirectUri: trimText(record['redirectUri']),
    githubClientId: trimText(record['githubClientId']),
  };
}

/** 一个登录方式在服务端的全部知识：显示名、密钥名、还缺什么。 */
interface LoginProviderDescriptor {
  readonly id: Exclude<LoginProvider, 'none'>;
  readonly label: string;
  /** 需要从宿主密钥存储读取的密钥名；null = 不需要。 */
  readonly secretName: string | null;
  /** 还缺什么；null = 配齐了。 */
  missing(cfg: NormalizedLoginConfig, hasSecret: boolean): string | null;
}

const LOGIN_PROVIDER_TABLE: Record<Exclude<LoginProvider, 'none'>, LoginProviderDescriptor> = {
  ffa: {
    id: 'ffa',
    label: 'FFA Hub',
    secretName: FFA_CLIENT_SECRET_NAME,
    missing: (cfg, hasSecret) => {
      if (cfg.clientId === '') return 'FFA 未配置 client id';
      if (cfg.redirectUri === '') return 'FFA 未配置 redirect URI';
      if (!hasSecret) return `FFA 缺少 client secret（${FFA_CLIENT_SECRET_NAME}）`;
      return null;
    },
  },
  github: {
    id: 'github',
    label: 'GitHub',
    secretName: null,
    missing: (cfg) => (cfg.githubClientId === '' ? 'GitHub 未配置 client id' : null),
  },
};

/** 浏览器不维护第二张表：显示名由 snapshot 下发。 */
export function loginProviderLabel(provider: LoginProvider): string {
  return provider === 'none' ? '未选择' : LOGIN_PROVIDER_TABLE[provider].label;
}

const ENABLED_HINT = '登录未启用（worlds.humanlike-workshop.login.enabled=false）';

export interface LoginSnapshot {
  readonly enabled: boolean;
  readonly provider: LoginProvider;
  readonly providerLabel: string;
  readonly supported: boolean;
  /** 不可用时的一句话原因（面板显示「未支持：…」）；可用时为 null。 */
  readonly unavailableReason: string | null;
  readonly account: string | null;
}

/** 登录运行时可注入的协作者：测试给假 fetch / 时钟 / secret，生产用全局 fetch 与真实时钟。 */
export interface LoginRuntimeOptions {
  /**
   * 只传读取入口，不在这里调用：FFA client secret 只在兑换那一步读。
   * 来源是 WorldContext.secret（进程环境 > 部署 .env）。
   */
  readonly secret?: (name: string) => string;
  readonly fetch?: LoginFetch;
  readonly now?: () => number;
}

export interface LoginManagerOptions extends LoginRuntimeOptions {
  /** 可能是部分配置、null 或旧数据；构造时归一化，不抛错。 */
  readonly cfg: Partial<HumanlikeWorkshopLoginSection> | null | undefined;
}

type Pending = FfaPending | GithubPending;

interface Attempt {
  readonly gen: number;
  readonly signal: AbortSignal;
}

export class LoginManager {
  /**
   * 原始配置引用：部署侧会就地改它（x-hot 项），所以每次用时都重新归一化，
   * 不在构造时定格。归一化只有 normalizeLoginConfig 一个入口。
   */
  private readonly sourceCfg: unknown;
  private readonly secret?: (name: string) => string;
  private readonly fetchImpl?: LoginFetch;
  private readonly clock: () => number;
  private pending: Pending | undefined;
  private accountName = '';
  private generation = 0;
  private attempt: AbortController | undefined;
  private stopped = false;

  constructor(options: LoginManagerOptions) {
    this.sourceCfg = options.cfg;
    this.secret = options.secret;
    this.fetchImpl = options.fetch;
    this.clock = options.now ?? (() => Date.now());
  }

  private config(): NormalizedLoginConfig {
    return normalizeLoginConfig(this.sourceCfg);
  }

  private now(): number {
    return this.clock();
  }

  /** 已登录的账号名；未登录为空字符串。 */
  account(): string {
    return this.accountName;
  }

  /** 只读本地配置与内存状态；不联网、不读 secret 的值到任何输出里。 */
  snapshot(): LoginSnapshot {
    const cfg = this.config();
    const provider = cfg.provider;
    const reason = this.unavailableReason(cfg);
    return {
      enabled: cfg.enabled,
      provider,
      providerLabel: loginProviderLabel(provider),
      supported: reason === null,
      unavailableReason: reason,
      account: this.accountName === '' ? null : this.accountName,
    };
  }

  private secretValue(name: string): string {
    try {
      return this.secret?.(name)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  private hasSecret(name: string | null): boolean {
    return name === null || this.secretValue(name) !== '';
  }

  private unavailableReason(cfg: NormalizedLoginConfig): string | null {
    if (!cfg.enabled) return ENABLED_HINT;
    if (cfg.provider === 'none') return '未选择登录方式（provider 设为 github 或 ffa）';
    const descriptor = LOGIN_PROVIDER_TABLE[cfg.provider];
    return descriptor.missing(cfg, this.hasSecret(descriptor.secretName));
  }

  /** 开始 / 完成 / 轮询共用的前置：停止、启用、方式一致、配置齐全。成功时带回本次归一化配置。 */
  private prepare(provider: Exclude<LoginProvider, 'none'>): LoginResult<NormalizedLoginConfig> {
    const cfg = this.config();
    if (this.stopped) return loginFailure('E_LOGIN_CANCELLED', '已停止');
    if (!cfg.enabled) return loginFailure('E_LOGIN_DISABLED', ENABLED_HINT);
    if (cfg.provider !== provider) {
      return loginFailure('E_LOGIN_CONFIG', `当前登录方式是 ${cfg.provider}，不是 ${provider}`);
    }
    const descriptor = LOGIN_PROVIDER_TABLE[provider];
    const missing = descriptor.missing(cfg, this.hasSecret(descriptor.secretName));
    if (missing !== null) return loginFailure('E_LOGIN_CONFIG', missing);
    return { ok: true, value: cfg };
  }

  private fetchOptions(signal: AbortSignal) {
    return {
      // 生产不注入 fetch 时用运行环境的全局 fetch；测试可换成假实现。
      fetch: this.fetchImpl ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init)),
      signal,
    };
  }

  /** 开一次新尝试：中止上一次，递增 generation。 */
  private beginAttempt(): Attempt {
    this.attempt?.abort();
    const controller = new AbortController();
    this.attempt = controller;
    this.generation += 1;
    return { gen: this.generation, signal: controller.signal };
  }

  private isCurrent(gen: number): boolean {
    return gen === this.generation;
  }

  /** 让在途尝试失效：递增 generation 并中止请求。 */
  private invalidate(): void {
    this.generation += 1;
    this.attempt?.abort();
    this.attempt = undefined;
  }

  /** 只清自己那一份 pending：并发的另一个流程已经换上新的就不动它。 */
  private dropPending(current: Pending): void {
    if (this.pending === current) this.pending = undefined;
  }

  /** 中止进行中的请求并清空本次运行的全部登录状态；不写任何文件。 */
  stop(): void {
    this.stopped = true;
    this.invalidate();
    this.pending = undefined;
    this.accountName = '';
  }

  /** 用户取消：中止在途轮询，只清进行中的登录，不清已登录账号。 */
  cancel(): void {
    this.invalidate();
    this.pending = undefined;
  }

  /** 登出：中止在途轮询并清内存登录状态；worlds.<id>.author 的手填值原样保留。 */
  logout(): void {
    this.invalidate();
    this.pending = undefined;
    this.accountName = '';
  }

  /**
   * FFA 第一步：discovery → 生成 state / nonce / S256 PKCE → 授权链接。
   * verifier 与 nonce 只留在内存；链接里只有 challenge、state 与 nonce。
   */
  async beginFfa(consent: boolean): Promise<LoginResult<{ readonly url: string }>> {
    // 新流程一开始就作废旧 pending 与旧尝试：失败的开始不能留下旧流程。
    this.pending = undefined;
    this.invalidate();
    const prepared = this.prepare('ffa');
    if (!prepared.ok) return prepared;
    if (consent !== true) return loginFailure('E_LOGIN_CONSENT', '需要显式同意本次登录');

    const attempt = this.beginAttempt();
    const opened = await openFfaAuthorization({
      clientId: prepared.value.clientId,
      redirectUri: prepared.value.redirectUri,
      fetchOptions: this.fetchOptions(attempt.signal),
    });
    if (!this.isCurrent(attempt.gen)) return loginFailure('E_LOGIN_CANCELLED', '已取消');
    if (!opened.ok) return opened;
    this.pending = opened.value.pending;
    return { ok: true, value: { url: opened.value.url } };
  }

  /**
   * FFA 第二步：只解析回调地址里的 code / state（绝不请求它），
   * 用 client_id + client_secret 兑换、验 ID token，再 userinfo 在线核验。
   */
  async completeFfa(
    callbackUrl: string,
  ): Promise<LoginResult<{ readonly account: string; readonly provider: 'ffa' }>> {
    const prepared = this.prepare('ffa');
    if (!prepared.ok) return prepared;
    const pending = this.pending;
    if (pending === undefined || pending.kind !== 'ffa') {
      return loginFailure('E_LOGIN_STATE', '没有进行中的 FFA 登录：先生成授权链接');
    }

    const attempt = this.beginAttempt();
    const completion = await finishFfaLogin({
      pending,
      callbackUrl,
      clientSecret: this.secretValue(FFA_CLIENT_SECRET_NAME),
      fetchOptions: this.fetchOptions(attempt.signal),
      now: this.now(),
      isCurrent: () => this.isCurrent(attempt.gen),
    });
    if (!this.isCurrent(attempt.gen)) return loginFailure('E_LOGIN_CANCELLED', '已取消');
    if (completion.pendingConsumed) this.dropPending(pending);
    if (!completion.result.ok) return completion.result;
    this.accountName = completion.result.value.account;
    return { ok: true, value: { account: this.accountName, provider: 'ffa' } };
  }

  /** GitHub 第一步：POST device/code。device_code 留在 World 内存，只把 user_code 给浏览器。 */
  async beginGithub(consent: boolean): Promise<
    LoginResult<{
      readonly userCode: string;
      readonly verificationUri: string;
      readonly expiresIn: number;
      readonly interval: number;
    }>
  > {
    this.pending = undefined;
    this.invalidate();
    const prepared = this.prepare('github');
    if (!prepared.ok) return prepared;
    if (consent !== true) return loginFailure('E_LOGIN_CONSENT', '需要显式同意本次登录');

    const attempt = this.beginAttempt();
    const started = await startGithubLogin({
      clientId: prepared.value.githubClientId,
      fetchOptions: this.fetchOptions(attempt.signal),
      now: this.now(),
    });
    if (!this.isCurrent(attempt.gen)) return loginFailure('E_LOGIN_CANCELLED', '已取消');
    if (!started.ok) return started;
    this.pending = started.value.pending;
    return {
      ok: true,
      value: {
        userCode: started.value.userCode,
        verificationUri: started.value.verificationUri,
        expiresIn: started.value.expiresIn,
        interval: started.value.interval,
      },
    };
  }

  /**
   * GitHub 第二步：一次轮询。每次调用都复查 enabled / provider（配置中途关掉就停），
   * 并在拿到账户名之前确认这次尝试没被取消。
   */
  async pollGithub(): Promise<GithubPoll> {
    const pending = this.pending;
    if (pending === undefined || pending.kind !== 'github') {
      return { status: 'error', reason: '没有进行中的 GitHub 设备登录' };
    }
    const prepared = this.prepare('github');
    if (!prepared.ok) {
      this.dropPending(pending);
      return { status: 'error', reason: prepared.reason };
    }

    const attempt = this.beginAttempt();
    const result = await pollGithubLogin({
      pending,
      fetchOptions: this.fetchOptions(attempt.signal),
      now: this.now(),
      isCurrent: () => this.isCurrent(attempt.gen),
    });
    if (!this.isCurrent(attempt.gen)) return { status: 'error', reason: '已取消' };
    if (result.status === 'authorized') {
      this.dropPending(pending);
      if (result.account !== undefined) this.accountName = result.account;
    } else if (result.status !== 'pending' && result.status !== 'slow_down') {
      this.dropPending(pending);
    }
    return result;
  }
}
