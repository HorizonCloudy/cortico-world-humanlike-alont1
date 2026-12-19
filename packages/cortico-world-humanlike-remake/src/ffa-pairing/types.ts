/**
 * FFA 安装配对的共享形状：配置、稳定错误码、密钥名与存储提示。
 * 这里不放请求/响应实现，也不存任何令牌。
 *
 * 身份规则（来自 FFA Hub 协议）：
 * - issuer 永远是 https://ffahub.net，不用 Hub 基址替换它；
 * - Hub 基址必须可配（临时 IP 入口不得写死）；
 * - 安装凭据只含 issuer/audience/subject/accessToken/expiresAt/installationId，
 *   不含 adminKey（本版没有重启后的本地管理操作）。
 */

/** 固定的 Hub 身份命名空间；与连接入口无关。 */
export const FFA_ISSUER = 'https://ffahub.net';

/**
 * 面板 id。浏览器端产物与壳各有一份同值常量（webui/client.js 不能 import TS 模块），
 * 由测试对齐两边的取值，不是运行时共用同一份。
 */
export const FFA_PAIRING_PANEL = 'ffa-pairing';

/** 安装凭据的宿主密钥名：带 World id 前缀，全大写环境变量名。 */
export const FFA_PAIRING_SECRET = 'HUMANLIKE_REMAKE_FFA_INSTALLATION';

/**
 * 解除配对用的墓碑值：storeSecret 不能删键，只能覆盖。
 * 必须是紧凑 JSON（storeSecret 拒绝含空白的值）。
 */
export const FFA_SECRET_TOMBSTONE = '{"revoked":true}';

/** 网络与轮询的硬限制。 */
export const FFA_PAIRING_LIMITS = {
  /** 单次请求超时。 */
  timeoutMs: 10_000,
  /** 单次响应字节上限。 */
  maxBytes: 64 * 1024,
  /** Hub 没有下发 interval 时的轮询间隔。 */
  defaultIntervalSeconds: 3,
  /** interval 的上限，避免被响应拖到无限等待。 */
  maxIntervalSeconds: 60,
  /** slow_down 时每次增加的秒数。 */
  slowDownSeconds: 5,
  /**
   * 配对有效期的协议上限（五分钟）。Hub 给的 expiresIn 超过它就按它算，
   * 与参考实现 `Math.min(300, expiresIn)` 一致；乘 1000 前另行校验安全整数。
   */
  protocolExpiresSeconds: 300,
} as const;

/** 把凭据写进宿主密钥前必须给人看的说明；面板不另抄一份。 */
export const FFA_SECRET_NOTICE =
  '确认后写入明文 .env（权限 0600）并进入 process.env；同一进程里的其它 World 也能读到。';

export interface FfaPairingConfig {
  readonly enabled: boolean;
  /** Hub 基址（https）；必须由部署配置，代码里不写死任何临时入口。 */
  readonly hubBaseUrl: string;
  /** 在 Hub 登记的服务 id；配对凭据的 audience 必须与它相等。 */
  readonly serviceId: string;
  /** 安装显示名，只用于 Hub 授权页；空时用默认名。 */
  readonly label: string;
  /** 内容分发服务基址；留空表示本版未支持内容分发。 */
  readonly serviceBaseUrl: string;
}

export const FFA_PAIRING_DEFAULTS: FfaPairingConfig = {
  enabled: false,
  hubBaseUrl: '',
  serviceId: '',
  label: '',
  serviceBaseUrl: '',
};

/** 配置是活对象：每次读取都补齐缺省值，不用构造时的快照。 */
export function normalizeFfaPairingConfig(
  raw: Partial<FfaPairingConfig> | undefined,
): FfaPairingConfig {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  return {
    enabled: raw?.enabled === true,
    hubBaseUrl: text(raw?.hubBaseUrl),
    serviceId: text(raw?.serviceId),
    label: text(raw?.label),
    serviceBaseUrl: text(raw?.serviceBaseUrl),
  };
}

/** 总开关：联网与内容分发都先过它；关闭时零请求。 */
export function assertFfaEnabled(cfg: FfaPairingConfig): void {
  if (!cfg.enabled) {
    throw new FfaPairingError(
      'pairing_disabled',
      'FFA 配对未启用：先在 worlds.humanlike-remake.ffaPairing.enabled 打开。',
    );
  }
}

/**
 * 稳定错误码：回执只给人看这些码与自己的说明，不转发 Hub 的错误原文。
 * 码是面板与测试的契约，改码等于改行为。
 */
export type FfaPairingErrorCode =
  | 'pairing_disabled'
  | 'consent_required'
  | 'config_invalid'
  | 'network_denied'
  | 'redirect_rejected'
  | 'request_timeout'
  | 'request_aborted'
  | 'request_failed'
  | 'not_found'
  | 'response_too_large'
  | 'response_invalid'
  | 'pairing_not_started'
  | 'pairing_expired'
  | 'pairing_superseded'
  | 'poll_too_soon'
  | 'slow_down'
  | 'pairing_pending'
  | 'pairing_denied'
  | 'credential_invalid'
  | 'credential_expired'
  | 'secret_store_unavailable'
  | 'secret_store_failed'
  | 'not_confirmed'
  | 'service_not_supported'
  | 'service_path_denied'
  | 'not_paired'
  | 'unknown_method';

/** 带稳定码的错误；message 以 [code] 开头，方便面板原样显示。 */
export class FfaPairingError extends Error {
  readonly code: FfaPairingErrorCode;

  constructor(code: FfaPairingErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'FfaPairingError';
    this.code = code;
  }
}

/** 落盘的安装凭据形状：恰好六个字段，没有 adminKey。 */
export interface FfaInstallationCredential {
  readonly issuer: string;
  readonly audience: string;
  readonly subject: string;
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly installationId: string;
}

/** 令牌形状：URL 安全字符，长度有界。只用来判形状，不表示已授权。 */
export const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,2048}$/;

/** 配对短码形状（Hub 协议：8 位大写字母、数字、下划线或连字符）。 */
export const SHORT_CODE_PATTERN = /^[A-Z0-9_-]{8}$/;
