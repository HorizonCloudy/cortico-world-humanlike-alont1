/**
 * 壳内模块登记：目前先迁 memory 与默认包的 learn，其余模块保持旧路径。
 * #117 起 memory 已并回默认包 humanlike-default，模块身份仍只在注册表登记一处。
 *
 * 登记只描述身份：实现绑定、附注提供者、面板键。包清单仍是数据，
 * 不在这里复制 when/prompt/tools 声明；两者在 RegisteredModule 里按运行期视图合并。
 */
import { MEMORY_IMPLEMENTATIONS, MEMORY_PANEL, MEMORY_TURN_NOTE } from '../implementations/memory.ts';
import { LEARN_FORGET, LEARN_NOTE, LEARN_QUERY, LEARN_RECALL } from '../implementations/learn.ts';
import { GROUP_HINT } from '../implementations/group.ts';
import { DEFAULT_PACK_ID } from '../presets.ts';
import type { RegisteredImplementation } from '../registry.ts';
import type { ModuleRegistration } from './types.ts';

/** 默认包 humanlike-default 的 memory 模块身份（原 humanlike-memory 家族包已并入，#117）。 */
export const MEMORY_PACK_ID = DEFAULT_PACK_ID;
export const MEMORY_MODULE_ID = 'memory';
const MEMORY_MODULE_SWITCH_KEY = 'memory.enabled';

/** humanlike-default 默认包的 learn 模块身份。 */
const LEARN_MODULE_ID = 'learn';
const LEARN_MODULE_SWITCH_KEY = 'learn.enabled';

/**
 * 已迁入注册表的实现对象；registry.ts 用它汇总运行期实现表。
 * 与下面各登记项的 implementationIds 对账：漏一项在加载期就失败（createModuleRegistry）。
 */
export const MODULE_IMPLEMENTATIONS: readonly RegisteredImplementation[] = [
  ...MEMORY_IMPLEMENTATIONS,
  LEARN_RECALL,
  LEARN_NOTE,
  LEARN_FORGET,
  LEARN_QUERY,
];

/**
 * humanlike-default/memory：五个记忆工具，附注挂在标志性工具 memory_recall 上
 * （与检索管线同源，不按单个工具各写一份）；维护面板 id 与模块开关键也在这里。
 */
const MEMORY_MODULE_REGISTRATION: ModuleRegistration = {
  packId: MEMORY_PACK_ID,
  moduleId: MEMORY_MODULE_ID,
  implementationIds: MEMORY_IMPLEMENTATIONS.map((implementation) => implementation.id),
  toolNotes: new Map([['builtin.memory_recall', MEMORY_TURN_NOTE]]),
  switchKey: MEMORY_MODULE_SWITCH_KEY,
  panelId: MEMORY_PANEL,
};

/** humanlike-default/learn：四个本地/联网工具，没有附注提供者，开关是 learn.enabled。 */
const LEARN_MODULE_REGISTRATION: ModuleRegistration = {
  packId: DEFAULT_PACK_ID,
  moduleId: LEARN_MODULE_ID,
  implementationIds: [LEARN_RECALL.id, LEARN_NOTE.id, LEARN_FORGET.id, LEARN_QUERY.id],
  switchKey: LEARN_MODULE_SWITCH_KEY,
};

/**
 * humanlike-default/group：纯提示词模块（tools: []），模块级附注是群聊接话提示。
 * 没有工具实现，所以不出现在 MODULE_IMPLEMENTATIONS 里；附注提供者单独对账。
 * 这里的 packId / moduleId / 开关键 / moduleNote 是它在壳里唯一的身份登记，
 * 附注提供者表由此派生，不另写一份。
 */
const GROUP_MODULE_REGISTRATION: ModuleRegistration = {
  packId: DEFAULT_PACK_ID,
  moduleId: 'group',
  implementationIds: [],
  moduleNote: GROUP_HINT,
  switchKey: 'group.enabled',
};

/** 注册表里的全部登记项；新增模块只改这里。 */
export const MODULE_REGISTRATIONS: readonly ModuleRegistration[] = [
  MEMORY_MODULE_REGISTRATION,
  LEARN_MODULE_REGISTRATION,
  GROUP_MODULE_REGISTRATION,
];
