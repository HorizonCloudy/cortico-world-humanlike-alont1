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

export interface HumanlikeRemakeSection {
  enabled: boolean;
  /** 启用的包 id；空 = 不挂载任何包。 */
  activePack: string;
  /** 包根目录；空 = <dataDir>/humanlike-remake/packs。相对路径按数据目录解析，且必须落在数据目录内。 */
  packsRoot: string;
  /** 主动联系的硬限制；缺省由 defaults() 补齐，运行期每次判定都重读。 */
  proactive?: ProactiveConfig;
}

export const HUMANLIKE_REMAKE_DEFAULTS: HumanlikeRemakeSection = {
  enabled: false,
  // 首次启用直接挂默认包 humanlike-default（随壳分发）；用户可改成别的包或留空不挂。
  activePack: 'humanlike-default',
  packsRoot: '',
  proactive: { ...PROACTIVE_DEFAULTS },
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
        title: '启用的包',
        description: 'Playbook 包 id。留空时不挂载任何包；切换后下一轮重新读取。',
        'x-hot': true,
      },
      [configKey('packsRoot')]: {
        type: 'string',
        title: '包目录',
        description: '留空时用数据目录下的 humanlike-remake/packs；相对路径按数据目录解析，必须位于数据目录内。',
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
    },
  },
};
