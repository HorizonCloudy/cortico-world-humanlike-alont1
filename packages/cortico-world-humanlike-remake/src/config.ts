/**
 * 壳的配置段与面板声明。
 * `enabled` 由宿主管理（worlds.<id>.enabled）；这里只声明壳自己的两项。
 */
import type { ConfigGroup } from 'cortico/core/types.ts';
import { WORLD_ID, configKey } from './identity.ts';

export interface HumanlikeRemakeSection {
  enabled: boolean;
  /** 启用的包 id；空 = 不挂载任何包。 */
  activePack: string;
  /** 包根目录；空 = <dataDir>/humanlike-remake/packs。相对路径按数据目录解析，且必须落在数据目录内。 */
  packsRoot: string;
}

export const HUMANLIKE_REMAKE_DEFAULTS: HumanlikeRemakeSection = {
  enabled: false,
  activePack: '',
  packsRoot: '',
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
    },
  },
};
