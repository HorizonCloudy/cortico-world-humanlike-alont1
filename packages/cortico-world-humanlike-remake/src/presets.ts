/**
 * 默认包 humanlike-default 的八预设矩阵、模块选择与隐私策略。
 *
 * 三条不变量（v6 §6.1、ADR 0003）：
 * - 预设只改变「有效选择」，不写回独立开关：modules 段里的显式值一个都不改；
 *   切回 custom 时用户原来的开关原样生效。
 * - 显式关闭永远优先：预设选中的模块，只要用户在面板里明确关过，就不挂载；
 *   预设之外的模块不会因为显式打开而进入（light_chat 的矩阵为空）。
 *   唯一的例外是零工具的豁免模块（见 presetExemptOf）：它不占预设名额，
 *   所以矩阵为空时也可能按独立开关挂上；roleplay 明确收掉它。
 * - 面板值存在壳自己的设置文件里，不进宿主配置；这里只是纯逻辑，不读写磁盘。
 *
 * 旧预设映射：旧版的 preset 只有 custom/companion/group/strong_model 四个值，
 * 它们在八预设里保留原名，矩阵见 PRESET_MODULES；旧档里的 `rpBoost` 布尔值
 * 由 panel-settings.ts 的 normalizeRpBoost 映射成新的四档模式，
 * 旧档里的显式模块开关（含 false）原样保留，不被预设覆盖。
 */

/** 预设矩阵属于随壳分发的默认包；别的包一律按 custom（独立开关）判定。 */
import { toolCallableBy } from 'humanlike-playbook-schema';
import type { ToolCaller } from 'humanlike-playbook-schema';

export const DEFAULT_PACK_ID = 'humanlike-default';

/**
 * 默认包里进预设矩阵的模块 id（#117 并入的 memory/social/emotion/corpus/humanizer
 * 不在矩阵内：custom 按各自面板默认与独立开关判定，非 custom 预设不选中；
 * 零工具的 humanizer 走现有豁免逻辑，面板默认关）。
 * 零工具的 group 不在其中：它不占预设名额，由 presetExemptOf 单独判定；
 * 面板开关键 group.enabled 仍由模块清单的 enabledBy 声明。
 */
export const MODULE_IDS = [
  'affinity',
  'learn',
  'life',
  'clock',
  'together',
  'mind',
  'real',
  'pulse',
  'voice',
  'feeling',
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

/** 模块开关的面板键：包内约定只有 `<模块 id>.enabled` 这一种形状。 */
export function moduleEnabledKey(moduleId: string): string {
  return `${moduleId}.enabled`;
}

/** 面板键（如 voice.enabled）→ 模块 id（voice）；没有点号前缀时 undefined。 */
export function moduleIdOf(panelKey: string): string | undefined {
  const head = panelKey.split('.')[0] ?? '';
  return head === '' ? undefined : head;
}

/** 八预设：五个新场景 + 三个旧预设，顺序与旧世界一致。 */
export const PRESET_NAMES = [
  'light_chat',
  'roleplay',
  'daily',
  'autonomous',
  'custom',
  'companion',
  'group',
  'strong_model',
] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

const PRESET_SET: ReadonlySet<string> = new Set(PRESET_NAMES);

export function isPresetName(value: unknown): value is PresetName {
  return typeof value === 'string' && PRESET_SET.has(value);
}

export const PRESET_TITLES: Readonly<Record<PresetName, string>> = {
  light_chat: '轻量闲聊',
  roleplay: '角色扮演',
  daily: '日常陪伴',
  autonomous: '自主生活',
  custom: '自定义',
  companion: '私聊陪伴 · 旧版',
  group: '群聊 · 旧版',
  strong_model: '强模型 · 旧版',
};

/** custom 的初始五项（v6 §6.1；面板没写过设置时按它判定）。 */
export const CUSTOM_INITIAL_MODULES: readonly ModuleId[] = [
  'affinity',
  'life',
  'together',
  'mind',
  'pulse',
];

/**
 * 预设矩阵：null 表示 custom（完全按独立开关）。
 * companion 与 strong_model 逐字相同（差别只在 rpBoost，见 style.ts 的 renderRpBoost）。
 */
export const PRESET_MODULES: Readonly<Record<PresetName, readonly ModuleId[] | null>> = {
  light_chat: [],
  roleplay: ['voice', 'feeling'],
  daily: ['affinity', 'life', 'together', 'pulse', 'feeling'],
  autonomous: ['affinity', 'life', 'together', 'pulse', 'feeling', 'mind', 'clock'],
  custom: null,
  companion: CUSTOM_INITIAL_MODULES,
  group: ['affinity', 'learn', 'life', 'pulse'],
  strong_model: CUSTOM_INITIAL_MODULES,
};

/** 未知或缺失的值按 custom：旧档没有 preset 时就是自定义开关。 */
export function normalizePreset(value: unknown): PresetName {
  return isPresetName(value) ? value : 'custom';
}

/** 预设选中的模块集合；custom 返回 null（调用方按独立开关判定）。 */
function presetModules(preset: PresetName): ReadonlySet<string> | null {
  const list = PRESET_MODULES[preset];
  return list === null ? null : new Set(list);
}

export type ModuleSelection = Readonly<Record<string, boolean>>;

/** 判定豁免所需的最小模块形状：id 与工具调用方。 */
interface ModuleToolsShape {
  readonly id: string;
  readonly tools: readonly { readonly callers?: readonly ToolCaller[] }[];
}

/**
 * 不占预设名额的模块：零工具（纯提示词）模块。
 *
 * 规则写死一条：没有工具 = 只提供正文/附注，选中与否只影响一小段文字，
 * 不该被每个预设静默裁掉；有工具的模块仍按矩阵判定。
 * 只有仅流程工具的模块在模型视角下等于没有工具，按纯提示词模块处理。
 * 这是对「零工具」的显式规则，不是「看起来像提示模块」的猜测。
 */
export function zeroToolModuleIdsOf(modules: readonly ModuleToolsShape[]): ReadonlySet<string> {
  return new Set(
    modules
      .filter((module) => !module.tools.some((tool) => toolCallableBy(tool, 'model')))
      .map((module) => module.id),
  );
}

/** selectModules 的 exemptOf：零工具模块不占预设名额；模块表取自调用方的当前包。 */
export function presetExemptOf(modules: readonly ModuleToolsShape[]): (moduleId: string) => boolean {
  const ids = zeroToolModuleIdsOf(modules);
  return (moduleId) => ids.has(moduleId);
}

/**
 * 明确收掉豁免模块的预设：roleplay 是角色扮演场合，上游 0.9.13 明确关闭群聊接话提示
 * （src/studio.ts：groupCues = preset !== 'roleplay'）。这里保留同一取舍：
 * 豁免只对其它预设生效，roleplay 下仍按矩阵（矩阵不含 group，即关闭）。
 */
const PRESETS_WITHOUT_EXEMPT: ReadonlySet<PresetName> = new Set(['roleplay']);

/**
 * 某个预设下真正享受豁免的模块 id：面板据此决定给不给开关，
 * 与 selectModules 共用 PRESETS_WITHOUT_EXEMPT，不各写一份 roleplay 判断。
 */
export function exemptModuleIdsOf(
  preset: PresetName,
  modules: readonly ModuleToolsShape[],
): ReadonlySet<string> {
  return PRESETS_WITHOUT_EXEMPT.has(preset) ? new Set() : zeroToolModuleIdsOf(modules);
}

/**
 * 有效选择（模块 id 来自调用方传入的当前包，不假定是默认包的模块表）：
 * - custom：显式开关 → 面板默认 → 启用；
 * - 其它预设：矩阵集合，显式关闭可减去，显式开启不能加回矩阵之外的模块；
 * - 例外（exemptOf）：不占预设名额的模块（零工具的提示模块）始终按独立开关判定，
 *   否则一个只在群聊里加一句话的模块会被每个预设静默裁掉；roleplay 除外（见上）。
 *
 * explicitOf 只认设置文件里的显式值；defaultOf 是包面板声明的默认值。
 */
export function selectModules<Id extends string = ModuleId>(
  preset: PresetName,
  explicitOf: (moduleId: Id) => boolean | undefined,
  defaultOf: (moduleId: Id) => unknown = () => undefined,
  // 默认只适用于 Id = ModuleId（默认包）；别的模块表必须显式传入。
  moduleIds: readonly Id[] = MODULE_IDS as unknown as readonly Id[],
  /** 不占预设名额的模块：按独立开关判定；缺省没有例外。 */
  exemptOf: (moduleId: Id) => boolean = () => false,
): Readonly<Record<Id, boolean>> {
  const base = presetModules(preset);
  const exempt = !PRESETS_WITHOUT_EXEMPT.has(preset);
  const out: Record<string, boolean> = {};
  for (const moduleId of moduleIds) {
    if (base === null || (exempt && exemptOf(moduleId))) {
      out[moduleId] = explicitOf(moduleId) ?? defaultOf(moduleId) !== false;
      continue;
    }
    out[moduleId] = base.has(moduleId) && explicitOf(moduleId) !== false;
  }
  return out as Readonly<Record<Id, boolean>>;
}

/* ── 预设策略：网络、本机、采集与主动联系 ─────────────────────── */

/** 某个预设下允许的能力面。 */
export interface PresetPolicy {
  /** 允许 network.search（联网查词）。 */
  readonly web: boolean;
  /** 允许 local.*（本机窗口/进程/环境）。 */
  readonly local: boolean;
  /** 允许 state.write.voice（采集口风样本）。 */
  readonly collect: boolean;
  /** 允许 proactive.contact（主动联系、闲置唤醒）。 */
  readonly proactive: boolean;
}

/**
 * 显式策略表：Record<PresetName, …> 让新增预设漏写时编译失败，
 * 不再靠「某个集合里有没有它」推断，避免漏一项就把四项能力全放行。
 * 四个新预设（light_chat、roleplay、daily、autonomous）不联网、不观察本机、不采集；
 * 其中 light_chat、roleplay、daily 还不主动联系。custom 与旧预设不额外收紧。
 */
export const PRESET_POLICIES: Readonly<Record<PresetName, PresetPolicy>> = {
  light_chat: { web: false, local: false, collect: false, proactive: false },
  roleplay: { web: false, local: false, collect: false, proactive: false },
  daily: { web: false, local: false, collect: false, proactive: false },
  autonomous: { web: false, local: false, collect: false, proactive: true },
  custom: { web: true, local: true, collect: true, proactive: true },
  companion: { web: true, local: true, collect: true, proactive: true },
  group: { web: true, local: true, collect: true, proactive: true },
  strong_model: { web: true, local: true, collect: true, proactive: true },
};

export function presetPolicy(preset: PresetName): PresetPolicy {
  return PRESET_POLICIES[preset];
}

/** 绑定声明里与策略相关的最小形状：工具 id、权限与调用方（判定纯提示词模块豁免用）。 */
export interface PolicyTool {
  readonly id: string;
  readonly permissions: readonly string[];
  readonly callers?: readonly ToolCaller[];
}

/**
 * 预设是否拦下这个工具：返回给人看的原因，放行时 undefined。
 * 拦的是能力（权限），不是单个工具名：以后同名权限的新工具同样被拦。
 */
export function toolBlockedByPreset(preset: PresetName, tool: PolicyTool): string | undefined {
  const policy = presetPolicy(preset);
  const title = PRESET_TITLES[preset];
  const next = '要使用请切到自定义（或其它允许的预设）并在面板单独授权。';
  if (!policy.web && tool.permissions.includes('network.search')) {
    return `预设「${title}」不联网查词：${tool.id} 在此预设下不提供。${next}`;
  }
  if (!policy.local && tool.permissions.some((permission) => permission.startsWith('local.'))) {
    return `预设「${title}」不观察本机：${tool.id} 在此预设下不提供。${next}`;
  }
  if (!policy.collect && tool.permissions.includes('state.write.voice')) {
    return `预设「${title}」不自动采集口风：${tool.id} 在此预设下不提供。${next}`;
  }
  if (!policy.proactive && tool.permissions.includes('proactive.contact')) {
    return `预设「${title}」不主动联系、也不做闲置唤醒：${tool.id} 在此预设下不提供。要主动联系请选自主生活或自定义并单独授权。`;
  }
  return undefined;
}
