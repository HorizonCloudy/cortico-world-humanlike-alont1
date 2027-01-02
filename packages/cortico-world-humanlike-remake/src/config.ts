/**
 * 壳的配置段与面板声明。
 * `enabled` 由宿主管理（worlds.<id>.enabled）；这里声明壳自己的项。
 */
import type { ConfigGroup } from 'cortico/core/types.ts';
import { WORLD_ID, configKey } from './identity.ts';
import {
  PROACTIVE_DEFAULTS,
  PROACTIVE_LIMITS,
  type ProactiveConfig,
} from './proactive/config.ts';
import { FFA_PAIRING_DEFAULTS, type FfaPairingConfig } from './ffa-pairing/types.ts';

export interface HumanlikeRemakeSection {
  enabled: boolean;
  /** 启用的包 id；空 = 不挂载任何包。 */
  activePack: string;
  /** 包根目录；空 = <dataDir>/humanlike-remake/packs。相对路径按数据目录解析，且必须落在数据目录内。 */
  packsRoot: string;
  /** 仅在首次升级时读取旧档。迁移标记与当前包一起持久化。 */
  compositionFile?: string;
  compositionMigrated?: boolean;
  /** 账本容量倍数，重启时读取。完整终态和核对审计窗口各自固定为 500 条。 */
  receiptCapacityScale?: number;
  /**
   * pack.run 受审代码的运行时限（毫秒，用户可调，#124）。
   * 默认 10 秒；实际取它与宿主剩余时间、作者推荐值中的最小值。
   */
  packCodeTimeoutMs?: number;
  /**
   * 联网阻止名单的宿主追加项（#124 / #75 §2）：逗号或空白分隔的主机名（子域一并命中）。
   * 壳内置名单始终生效，这里只能追加、不能移除内置项。
   */
  networkBlocklist?: string;
  /** 主动联系的硬限制；缺省由 defaults() 补齐，运行期每次判定都重读。 */
  proactive?: ProactiveConfig;
  /** FFA 安装配对与内容分发；缺省全关，运行期每次操作都重读。 */
  ffaPairing?: FfaPairingConfig;
}

export const HUMANLIKE_REMAKE_DEFAULTS: HumanlikeRemakeSection = {
  enabled: false,
  // 首次启用直接挂默认包 humanlike-default（随壳分发）；用户可改成别的包或留空不挂。
  activePack: 'humanlike-default',
  packsRoot: '',
  compositionFile: '',
  receiptCapacityScale: 1,
  packCodeTimeoutMs: 10_000,
  networkBlocklist: '',
  proactive: { ...PROACTIVE_DEFAULTS },
  ffaPairing: { ...FFA_PAIRING_DEFAULTS },
};

export const HUMANLIKE_REMAKE_CONFIG_GROUP: ConfigGroup = {
  id: `world:${WORLD_ID}`,
  owner: `world:${WORLD_ID}`,
  schema: {
    type: 'object',
    title: '人味·重制',
    properties: {
      [configKey('activePack')]: {
        type: 'string',
        title: '当前包',
        description:
          'Playbook 包 id。运行时只挂载当前包。留空时不挂载任何包；切换后下一轮重新读取。',
        'x-hot': true,
      },
      [configKey('packsRoot')]: {
        type: 'string',
        title: '包目录',
        description: '留空时用数据目录下的 humanlike-remake/packs；相对路径按数据目录解析，必须位于数据目录内。',
        'x-hot': true,
      },
      [configKey('receiptCapacityScale')]: {
        type: 'integer',
        title: '回执容量倍数',
        description:
          '每倍可保护 10,000 笔写入、保留 256 条未决，精简记录 16 MiB、其余 48 MiB。默认 1 倍，重启生效。' +
          '调小后若原账本超额，将保留原件供查询，暂停新执行。请先在回执面板查看用量。',
        minimum: 1,
        maximum: 4,
        'x-hot': false,
      },
      [configKey('packCodeTimeoutMs')]: {
        type: 'integer',
        title: '包代码运行时限（毫秒）',
        description:
          'pack.run 受审代码每次运行最多多少毫秒。默认 10 秒；实际取它与宿主剩余时间、作者推荐值中的最小值。' +
          '运行时即改即生效。',
        minimum: 100,
        maximum: 60_000,
        'x-suffix': '毫秒',
        'x-hot': true,
      },
      [configKey('networkBlocklist')]: {
        type: 'string',
        title: '联网阻止名单（追加）',
        description:
          '逗号或空白分隔的主机名，命中主机及其子域一律拒绝联网；内置名单始终生效，这里只能追加、不能移除。' +
          '运行时即改即生效。',
        'x-hot': true,
      },
      [configKey('proactive.enabled')]: {
        type: 'boolean',
        title: '主动联系',
        description:
          '总开关。关掉后包仍可登记意图，但调度器不发送。B 级授权仍是每次启用都要确认的前提。',
        'x-hot': true,
      },
      [configKey('proactive.quietStart')]: {
        type: 'string',
        title: '静默开始',
        description:
          'HH:MM（24 小时制），按宿主时区。静默区间左闭右开，支持跨午夜（如 22:00–08:00）；开始与结束相同表示不设静默。',
        'x-hot': true,
      },
      [configKey('proactive.quietEnd')]: {
        type: 'string',
        title: '静默结束',
        description: 'HH:MM（24 小时制），按宿主时区。到点即恢复，不再等待。',
        'x-hot': true,
      },
      [configKey('proactive.minIntervalMinutes')]: {
        type: 'integer',
        title: '最小间隔（分钟）',
        description: '两次主动联系之间的基础间隔；被婉拒后在此基础上叠加退避。',
        minimum: PROACTIVE_LIMITS.minIntervalMinutes.min,
        maximum: PROACTIVE_LIMITS.minIntervalMinutes.max,
        'x-suffix': '分钟',
        'x-hot': true,
      },
      [configKey('proactive.dailyQuota')]: {
        type: 'integer',
        title: '每日额度',
        description: '每个本地自然日最多发送几条；额度按宿主时区的日期清零。',
        minimum: PROACTIVE_LIMITS.dailyQuota.min,
        maximum: PROACTIVE_LIMITS.dailyQuota.max,
        'x-suffix': '条',
        'x-hot': true,
      },
      [configKey('proactive.backoffMinutes')]: {
        type: 'integer',
        title: '婉拒退避（分钟）',
        description: '每被婉拒一次，下一次间隔再加这么多分钟；接受一次就清零。间隔封顶 7 天。',
        minimum: PROACTIVE_LIMITS.backoffMinutes.min,
        maximum: PROACTIVE_LIMITS.backoffMinutes.max,
        'x-suffix': '分钟',
        'x-hot': true,
      },
      [configKey('ffaPairing.enabled')]: {
        type: 'boolean',
        title: 'FFA 配对',
        description:
          '总开关，默认关。打开后仍需在面板里对每次联网显式同意；凭据只在面板确认后写入宿主密钥。',
        'x-hot': true,
      },
      [configKey('ffaPairing.hubBaseUrl')]: {
        type: 'string',
        title: 'FFA Hub 基址',
        description:
          '必须是 https 地址，由部署填写；代码里不写死任何临时入口。issuer 始终按 https://ffahub.net 核验。',
        'x-hot': true,
      },
      [configKey('ffaPairing.serviceId')]: {
        type: 'string',
        title: '服务 id',
        description: '在 FFA Hub 登记的服务 id；配对凭据的 audience 必须与它相等。',
        'x-hot': true,
      },
      [configKey('ffaPairing.label')]: {
        type: 'string',
        title: '安装名称',
        description: '只显示在 Hub 授权页，用来区分这次安装；留空用默认名。',
        'x-hot': true,
      },
      [configKey('ffaPairing.serviceBaseUrl')]: {
        type: 'string',
        title: '内容服务基址',
        description:
          '你自己的内容服务 https 基址。留空表示本版未支持内容分发；填了也只允许请求这个基址下的相对路径。',
        'x-hot': true,
      },
    },
  },
};
