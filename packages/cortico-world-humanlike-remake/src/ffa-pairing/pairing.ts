/**
 * FFA 安装配对客户端（World 侧）：
 *
 *   begin   → 本地生成 installationId / adminKey / deviceId / 一次性 Ed25519 密钥对，
 *             向 Hub 申请配对，核验短码、授权地址与有效期，签名证明，私钥用完即弃；
 *   poll    → 轮询授权结果，逐项核验 issuer / audience / installationId / 令牌形状 / 到期；
 *   confirm → 用户显式确认后，把六个字段的紧凑 JSON 经 ctx.storeSecret 写入宿主密钥；
 *   release → 用墓碑值覆盖（storeSecret 不能删键），并中止在途请求、作废内存态；
 *   status  → 只报告主体、服务 id 是否匹配、到期时间与是否过期，永不返回令牌。
 *
 * 内存里的 pollingSecret 不落盘、不进日志、不进回执；adminKey 不保留：
 * 本版没有重启后的本地管理操作，deviceId = sha256(十六进制 adminKey) 之后即丢弃。
 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { FetchPort } from '../registry.ts';
import { messageOf } from '../util.ts';
import {
  guardedRequest,
  hubResult,
  httpsBaseUrl,
  jsonObject,
  nonEmpty,
  sameBase,
  type ResolveHost,
} from './net.ts';
import { serviceFetch, type ServiceReply, type ServiceRequest } from './service.ts';
import {
  ACCESS_TOKEN_PATTERN,
  FFA_ISSUER,
  FFA_PAIRING_LIMITS,
  FFA_PAIRING_SECRET,
  FFA_SECRET_NOTICE,
  FFA_SECRET_TOMBSTONE,
  FfaPairingError,
  SHORT_CODE_PATTERN,
  assertFfaEnabled,
  normalizeFfaPairingConfig,
  type FfaInstallationCredential,
  type FfaPairingConfig,
} from './types.ts';

/** 随机来源；测试注入固定值，生产用 node:crypto。 */
export interface PairingEntropy {
  uuid(): string;
  bytes(length: number): Uint8Array;
}

const SYSTEM_ENTROPY: PairingEntropy = {
  uuid: () => randomUUID(),
  bytes: (length) => new Uint8Array(randomBytes(length)),
};

export interface FfaPairingOptions {
  /** 活配置：每次操作重新读取，热改立即生效。 */
  readonly config: () => Partial<FfaPairingConfig> | undefined;
  readonly fetch: FetchPort;
  readonly resolve?: ResolveHost;
  readonly secret?: (name: string) => string;
  readonly storeSecret?: (name: string, value: string) => void;
  readonly now?: () => number;
  /** 测试可缩短；生产用 FFA_PAIRING_LIMITS。 */
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly entropy?: PairingEntropy;
}

/** 一次进行中的配对：pollingSecret 只在内存里。 */
interface PendingPairing {
  readonly generation: number;
  readonly pairingId: string;
  readonly pollingSecret: string;
  readonly installationId: string;
  readonly serviceId: string;
  readonly expiresAt: number;
  intervalMs: number;
  /** 上一次轮询（或 begin）的时刻：首轮也要遵守 Hub 的 interval。 */
  lastPollAt: number;
}

/** 已核验、等待用户确认的授权；accessToken 只在内存里。 */
interface ConfirmedCandidate {
  readonly generation: number;
  readonly credential: FfaInstallationCredential;
}

export interface PairingBeginView {
  readonly status: 'waiting';
  readonly code: string;
  readonly url: string;
  readonly expiresAt: number;
  readonly notice: string;
}

export interface PairingApprovedView {
  readonly status: 'approved';
  readonly subject: string;
  readonly expiresAt: number;
  readonly installationId: string;
  readonly notice: string;
}

export interface PairingSavedView {
  readonly status: 'saved';
  readonly subject: string;
  readonly expiresAt: number;
  readonly installationId: string;
  readonly notice: string;
}

export interface PairingStatusView {
  readonly paired: boolean;
  readonly expired: boolean;
  readonly subject?: string;
  readonly expiresAt?: number;
  /** 已保存凭据登记的服务 id；面板据此提示与当前配置是否一致。 */
  readonly audience?: string;
  /** 当前配置的 serviceId 是否与凭据相等；未配对时省略。 */
  readonly audienceMatches?: boolean;
}

export interface PairingReleaseView {
  readonly status: 'released';
  readonly notice: string;
}

/** 只读端口：serviceFetch 用它，不接触 pollingSecret 或待确认的令牌。 */
export interface CredentialPort {
  readonly credential: () => FfaInstallationCredential | undefined;
  readonly config: () => FfaPairingConfig;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * 授权地址核对：与 Hub 基址同 origin、同路径前缀，且只有一个 pair 查询参数。
 * 先规范化再比，末尾斜杠、主机大小写与默认端口 :443 都不影响结果。
 */
function isPairingUrl(raw: string, hub: string, pairingId: string): boolean {
  if (!sameBase(raw, hub)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  const keys = [...url.searchParams.keys()];
  return keys.length === 1 && keys[0] === 'pair' && url.searchParams.get('pair') === pairingId;
}

export class FfaPairing implements CredentialPort {
  private readonly opts: FfaPairingOptions;
  private readonly entropy: PairingEntropy;
  private lifetime = new AbortController();
  private pending: PendingPairing | undefined;
  private candidate: ConfirmedCandidate | undefined;
  /** 代次：每次 begin / release 递增；旧的异步结果不得覆盖新的状态。 */
  private generation = 0;

  constructor(options: FfaPairingOptions) {
    this.opts = options;
    this.entropy = options.entropy ?? SYSTEM_ENTROPY;
  }

  /** 新的启用期：中止过的生命周期换成新的。 */
  start(): void {
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
  }

  /** 停用：中止在途请求，作废内存里的配对与待确认授权。 */
  stop(): void {
    this.lifetime.abort();
    this.pending = undefined;
    this.candidate = undefined;
  }

  readonly config = (): FfaPairingConfig => normalizeFfaPairingConfig(this.opts.config());

  /* ── 对外动作 ───────────────────────────────────────────────── */

  async begin(): Promise<PairingBeginView> {
    const cfg = this.config();
    assertFfaEnabled(cfg);
    const hub = this.hubBase(cfg);
    const serviceId = this.serviceId(cfg);
    const signal = this.lifetime.signal;
    if (signal.aborted) throw new FfaPairingError('request_aborted', '已中止：没有发出请求。');

    // 新的发起立刻作废旧配对；旧的异步结果在返回时按代次丢弃。
    const generation = (this.generation += 1);
    this.pending = undefined;
    this.candidate = undefined;

    const installationId = this.entropy.uuid();
    // FFA 协议与参考实现按十六进制 adminKey 字符串派生 deviceId（服务端也按同样的
    // 字符串复核），不是对原始 32 字节做 sha256；这里对齐，避免两套实现算出不同的
    // 设备指纹。adminKey 只用来算 deviceId：本版没有重启后的本地管理操作，不保留、不上送。
    const adminKey = Buffer.from(this.entropy.bytes(32)).toString('hex');
    const deviceId = createHash('sha256').update(adminKey).digest('hex');
    const label = cfg.label === '' ? 'Cortico 人味·重制' : cfg.label;

    let created: Record<string, unknown>;
    let signature: string;
    {
      // 密钥对只在内存；这个块结束后私钥离开作用域，不落盘、不进字段。
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      created = await this.post(
        hub,
        'pairings',
        {
          service: serviceId,
          installationId,
          deviceId,
          label,
          publicKey: publicKey.export({ format: 'jwk' }),
        },
        signal,
      );
      const pairingId = nonEmpty(created['pairingId']);
      const challenge = nonEmpty(created['challenge']);
      const shortCode = nonEmpty(created['shortCode']);
      const verificationUri = nonEmpty(created['verificationUri']);
      if (
        pairingId === undefined ||
        nonEmpty(created['pollingSecret']) === undefined ||
        challenge === undefined ||
        shortCode === undefined ||
        !SHORT_CODE_PATTERN.test(shortCode) ||
        verificationUri === undefined ||
        !isPairingUrl(verificationUri, hub, pairingId) ||
        !isPositiveInteger(created['expiresIn']) ||
        (created['interval'] !== undefined && !isPositiveInteger(created['interval']))
      ) {
        throw new FfaPairingError(
          'response_invalid',
          'Hub 配对响应无效：短码、授权地址或有效期不符合协议。',
        );
      }
      if (
        ((created['interval'] as number | undefined) ?? 0) > FFA_PAIRING_LIMITS.maxIntervalSeconds
      ) {
        throw new FfaPairingError('response_invalid', 'Hub 要求的轮询间隔超出上限。');
      }
      const encoded = [
        { alg: 'EdDSA' },
        { pairingId, challenge, installationId, service: serviceId },
      ]
        .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
        .join('.');
      signature = `${encoded}.${sign(null, Buffer.from(encoded), privateKey).toString('base64url')}`;
    }

    // 代次被更新的 begin / release 取代：本次结果作废，不写内存态。
    if (this.generation !== generation) {
      throw new FfaPairingError('pairing_superseded', '这次配对已被新的配对取代，请重新开始。');
    }

    const pairingId = created['pairingId'] as string;
    const pollingSecret = created['pollingSecret'] as string;
    const proved = await this.post(
      hub,
      'pairings/prove',
      { pairingId, pollingSecret, signature },
      signal,
    );
    if (proved['proved'] !== true) {
      throw new FfaPairingError('response_invalid', 'Hub 未确认配对签名。');
    }
    if (this.generation !== generation) {
      throw new FfaPairingError('pairing_superseded', '这次配对已被新的配对取代，请重新开始。');
    }

    // 协议上限五分钟：Hub 给更大的值也按 300 秒算（与参考实现一致），
    // 且乘 1000 之前确认结果仍是安全整数。
    const expiresSeconds = Math.min(
      FFA_PAIRING_LIMITS.protocolExpiresSeconds,
      created['expiresIn'] as number,
    );
    const now = this.now();
    const expiresAt = now + expiresSeconds * 1000;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new FfaPairingError('response_invalid', 'Hub 配对有效期超出可表示范围。');
    }
    const interval =
      (created['interval'] as number | undefined) ?? FFA_PAIRING_LIMITS.defaultIntervalSeconds;
    this.pending = {
      generation,
      pairingId,
      pollingSecret,
      installationId,
      serviceId,
      expiresAt,
      intervalMs: interval * 1000,
      // 首轮也遵守 interval：从发起时刻开始计时，而不是立刻打 Hub。
      lastPollAt: now,
    };
    return {
      status: 'waiting',
      code: created['shortCode'] as string,
      url: created['verificationUri'] as string,
      expiresAt,
      notice: FFA_SECRET_NOTICE,
    };
  }

  async poll(): Promise<PairingApprovedView> {
    const cfg = this.config();
    assertFfaEnabled(cfg);
    const pending = this.pending;
    if (pending === undefined) {
      throw new FfaPairingError('pairing_not_started', '没有进行中的配对：先发起配对。');
    }
    const now = this.now();
    if (pending.expiresAt <= now) {
      this.pending = undefined;
      throw new FfaPairingError('pairing_expired', '配对已过期：重新发起配对。');
    }
    // 轮询遵守 Hub 的 interval / slow_down：宁可让人多等，也不打 Hub。
    const waited = now - pending.lastPollAt;
    if (waited < pending.intervalMs) {
      const retryAfterMs = pending.intervalMs - waited;
      throw new FfaPairingError(
        'poll_too_soon',
        `轮询太快：请等 ${Math.ceil(retryAfterMs / 1000)} 秒再试。`,
      );
    }
    pending.lastPollAt = now;
    const hub = this.hubBase(cfg);
    const result = await this.post(
      hub,
      'pairings/poll',
      { pairingId: pending.pairingId, pollingSecret: pending.pollingSecret },
      this.lifetime.signal,
    );

    // 异步期间可能有人重新发起或解除：旧代次的结果一律丢弃。
    if (this.pending !== pending || this.generation !== pending.generation) {
      throw new FfaPairingError('pairing_superseded', '这次配对已被新的配对取代，请重新开始。');
    }

    // 请求期间可能已经过期：用响应后的时间重判，不用请求前的快照。
    const after = this.now();
    if (pending.expiresAt <= after) {
      this.pending = undefined;
      throw new FfaPairingError('pairing_expired', '配对已过期：重新发起配对。');
    }

    if (isPositiveInteger(result['interval'])) {
      pending.intervalMs = Math.min(
        result['interval'] * 1000,
        FFA_PAIRING_LIMITS.maxIntervalSeconds * 1000,
      );
    }
    if (result['status'] === 'slow_down' || result['slow_down'] === true) {
      pending.intervalMs = Math.min(
        pending.intervalMs + FFA_PAIRING_LIMITS.slowDownSeconds * 1000,
        FFA_PAIRING_LIMITS.maxIntervalSeconds * 1000,
      );
      throw new FfaPairingError(
        'slow_down',
        `Hub 要求放慢轮询：请等 ${Math.ceil(pending.intervalMs / 1000)} 秒再试。`,
      );
    }
    const status = result['status'];
    if (status !== 'approved') {
      if (status === 'pending' || status === 'authorization_pending') {
        throw new FfaPairingError(
          'pairing_pending',
          `Hub 还没收到授权：请等 ${Math.ceil(pending.intervalMs / 1000)} 秒后再查。`,
        );
      }
      if (status === 'denied' || status === 'rejected') {
        this.pending = undefined;
        throw new FfaPairingError('pairing_denied', 'Hub 授权被拒绝：可以重新发起配对。');
      }
      if (status === 'expired') {
        this.pending = undefined;
        throw new FfaPairingError('pairing_expired', 'Hub 上的配对已过期：重新发起配对。');
      }
      throw new FfaPairingError('response_invalid', 'Hub 轮询响应缺少有效的 status。');
    }

    const issuer = result['issuer'];
    const audience = typeof result['audience'] === 'string' ? result['audience'].trim() : '';
    const subject = typeof result['subject'] === 'string' ? result['subject'].trim() : '';
    const accessToken = result['accessToken'];
    const expiresAt = result['expiresAt'];
    const installationId =
      typeof result['installationId'] === 'string' ? result['installationId'].trim() : '';
    if (typeof issuer !== 'string' || issuer !== FFA_ISSUER) {
      throw new FfaPairingError('response_invalid', 'Hub 签发的 issuer 不是 https://ffahub.net，已拒绝。');
    }
    if (audience === '' || audience !== cfg.serviceId || pending.serviceId !== cfg.serviceId) {
      throw new FfaPairingError('response_invalid', '凭据的 audience 与登记的服务 id 不一致，已拒绝。');
    }
    if (installationId === '' || installationId !== pending.installationId) {
      throw new FfaPairingError('response_invalid', '凭据的 installationId 与本次安装不一致，已拒绝。');
    }
    if (subject === '') {
      throw new FfaPairingError('response_invalid', '凭据缺少主体，已拒绝。');
    }
    // 主体会原样进宿主 .env：含空白就写不进去，提前拒绝而不是等 storeSecret 报错。
    if (/\s/.test(subject)) {
      throw new FfaPairingError('response_invalid', '凭据主体含空白，已拒绝。');
    }
    if (typeof accessToken !== 'string' || !ACCESS_TOKEN_PATTERN.test(accessToken)) {
      throw new FfaPairingError('response_invalid', '凭据的令牌形状不合法，已拒绝。');
    }
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) {
      throw new FfaPairingError('response_invalid', '凭据缺少有效的到期时间，已拒绝。');
    }
    if (expiresAt <= after) {
      throw new FfaPairingError('credential_expired', '凭据已过期：重新配对，不支持静默续期。');
    }

    this.candidate = {
      generation: pending.generation,
      credential: { issuer, audience, subject, accessToken, expiresAt, installationId },
    };
    this.pending = undefined;
    // 只回执身份与到期；accessToken 不离开这个类。
    return {
      status: 'approved',
      subject,
      expiresAt,
      installationId,
      notice: FFA_SECRET_NOTICE,
    };
  }

  /** 用户显式确认后才写宿主密钥；写的是恰好六个字段的紧凑 JSON。 */
  confirm(confirmed: boolean): PairingSavedView {
    if (confirmed !== true) {
      throw new FfaPairingError('consent_required', '保存凭据需要显式确认。');
    }
    const candidate = this.candidate;
    if (candidate === undefined) {
      throw new FfaPairingError('not_confirmed', '没有待确认的授权：先轮询到 approved。');
    }
    const credential = candidate.credential;
    if (credential.expiresAt <= this.now()) {
      this.candidate = undefined;
      throw new FfaPairingError('credential_expired', '授权已过期：重新配对。');
    }
    // 保存前复核当前配置：配对期间服务 id 可能被改掉，旧授权不能再写进去。
    const cfg = this.config();
    if (cfg.serviceId === '' || credential.audience !== cfg.serviceId) {
      throw new FfaPairingError(
        'credential_invalid',
        '凭据的 audience 与当前服务 id 不一致：改回配置或重新配对。',
      );
    }
    const store = this.opts.storeSecret;
    if (store === undefined) {
      throw new FfaPairingError('secret_store_unavailable', '宿主没有提供密钥存储，无法保存凭据。');
    }
    const value = JSON.stringify(credential satisfies FfaInstallationCredential);
    // storeSecret 写的是逐行 .env：值里有一个空白字符就会被截断或拒绝。
    if (/\s/.test(value)) {
      throw new FfaPairingError('credential_invalid', '凭据字段含空白：拒绝写入宿主密钥。');
    }
    try {
      store(FFA_PAIRING_SECRET, value);
    } catch (error) {
      // 如实回执失败，但先隐去令牌，避免宿主错误文本把它带出去。
      const reason = messageOf(error).split(credential.accessToken).join('[已隐去]');
      throw new FfaPairingError('secret_store_failed', `宿主未能保存凭据：${reason}`);
    }
    this.candidate = undefined;
    return {
      status: 'saved',
      subject: credential.subject,
      expiresAt: credential.expiresAt,
      installationId: credential.installationId,
      notice: FFA_SECRET_NOTICE,
    };
  }

  /**
   * 解除配对：先递增代次并中止在途请求（旧结果不得再写回），再用墓碑值覆盖
   * （storeSecret 不能删键）；内存态一并作废。
   */
  release(): PairingReleaseView {
    this.generation += 1;
    this.lifetime.abort();
    // 换一个新的生命周期，解除之后仍可重新 begin；旧请求拿的是旧 signal。
    this.lifetime = new AbortController();
    this.pending = undefined;
    this.candidate = undefined;
    const store = this.opts.storeSecret;
    if (store === undefined) {
      throw new FfaPairingError('secret_store_unavailable', '宿主没有提供密钥存储，无法解除配对。');
    }
    try {
      store(FFA_PAIRING_SECRET, FFA_SECRET_TOMBSTONE);
    } catch (error) {
      throw new FfaPairingError('secret_store_failed', `宿主未能解除配对：${messageOf(error)}`);
    }
    return {
      status: 'released',
      notice: '已写入墓碑值（storeSecret 不能删键）；本进程内的配对状态已作废。',
    };
  }

  /**
   * 只报告主体、服务 id 是否匹配、到期时间与是否过期；永不返回令牌。
   * 凭据与当前 serviceId 不一致时 audienceMatches=false，面板据此明确提示。
   */
  status(): PairingStatusView {
    const credential = this.credential();
    if (credential === undefined) return { paired: false, expired: false };
    const serviceId = this.config().serviceId;
    return {
      paired: true,
      expired: credential.expiresAt <= this.now(),
      subject: credential.subject,
      expiresAt: credential.expiresAt,
      audience: credential.audience,
      audienceMatches: serviceId !== '' && credential.audience === serviceId,
    };
  }

  /**
   * 内容分发：只调配置的服务基址。没有基址时明确「未支持」；
   * 总开关关闭、没有凭据或凭据过期时拒绝，不静默退回匿名请求。
   */
  fetchService(
    path: string,
    request: ServiceRequest = {},
    signal?: AbortSignal,
  ): Promise<ServiceReply> {
    // 既服从配对的生命周期（stop/release），也服从调用方（工具调用）的中止。
    const lifetime = this.lifetime.signal;
    return serviceFetch(
      {
        config: () => this.config(),
        fetch: this.opts.fetch,
        credential: () => this.credential(),
        ...(this.opts.resolve === undefined ? {} : { resolve: this.opts.resolve }),
        now: () => this.now(),
        ...(this.opts.timeoutMs === undefined ? {} : { timeoutMs: this.opts.timeoutMs }),
        ...(this.opts.maxBytes === undefined ? {} : { maxBytes: this.opts.maxBytes }),
        signal: signal === undefined ? lifetime : AbortSignal.any([lifetime, signal]),
      },
      path,
      request,
    );
  }

  /** 读取并核验已保存的凭据形状；坏档按未配对处理。 */
  readonly credential = (): FfaInstallationCredential | undefined => {
    let raw: string;
    try {
      raw = this.opts.secret?.(FFA_PAIRING_SECRET) ?? '';
    } catch {
      return undefined;
    }
    if (raw.trim() === '' || raw === FFA_SECRET_TOMBSTONE) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (!isRecord(value)) return undefined;
    const { issuer, audience, subject, accessToken, expiresAt, installationId } = value;
    if (
      issuer !== FFA_ISSUER ||
      typeof audience !== 'string' ||
      audience === '' ||
      typeof subject !== 'string' ||
      subject === '' ||
      typeof accessToken !== 'string' ||
      !ACCESS_TOKEN_PATTERN.test(accessToken) ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      typeof installationId !== 'string' ||
      installationId === ''
    ) {
      return undefined;
    }
    return { issuer, audience, subject, accessToken, expiresAt, installationId };
  };

  /* ── 内部 ───────────────────────────────────────────────────── */

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private serviceId(cfg: FfaPairingConfig): string {
    if (cfg.serviceId === '') {
      throw new FfaPairingError('config_invalid', '没有配置服务 id（ffaPairing.serviceId）。');
    }
    return cfg.serviceId;
  }

  /** 规范化 Hub 基址：https、无凭据/查询/片段；主机小写、默认端口去掉、末尾斜杠去掉。 */
  private hubBase(cfg: FfaPairingConfig): string {
    return httpsBaseUrl(
      cfg.hubBaseUrl,
      'FFA Hub 基址（ffaPairing.hubBaseUrl）',
      (message) => new FfaPairingError('config_invalid', message),
    );
  }

  /** 允许清单：只有配置的 Hub 主机与 issuer 身份主机。 */
  private allowHosts(hub: string): readonly string[] {
    return [new URL(hub).hostname, new URL(FFA_ISSUER).hostname];
  }

  private async post(
    hub: string,
    route: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const reply = await guardedRequest({
      fetch: this.opts.fetch,
      url: `${hub}/v1/${route}`,
      allowHosts: this.allowHosts(hub),
      ...(this.opts.resolve === undefined ? {} : { resolve: this.opts.resolve }),
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
      ...(this.opts.timeoutMs === undefined ? {} : { timeoutMs: this.opts.timeoutMs }),
      ...(this.opts.maxBytes === undefined ? {} : { maxBytes: this.opts.maxBytes }),
    });
    return hubResult(jsonObject(reply.text));
  }
}
