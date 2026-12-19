/**
 * 预设切换的只读预览：工具、数据留存、网络与后台行为的增减。
 * 不写设置，也不改任何开关；令牌由壳在 RPC 层补上。
 */
import {
  presetExemptOf,
  presetPolicy,
  selectModules,
  toolBlockedByPreset,
  type PolicyTool,
  type PresetName,
} from './presets.ts';

/** 预览里给用户看的差异；token 由面板服务补上（一次性确认）。 */
export interface PresetPreview {
  readonly from: PresetName;
  readonly to: PresetName;
  /** 切换后会新挂载 / 不再挂载的模块。 */
  readonly enabled: readonly string[];
  readonly disabled: readonly string[];
  /** 工具面的增减（模块选中且预设策略放行才算可用）。 */
  readonly toolsAdded: readonly string[];
  readonly toolsRemoved: readonly string[];
  /** 数据留存：预设切换不删任何档案。 */
  readonly retention: readonly string[];
  /** 网络与后台行为的变化。 */
  readonly network: readonly string[];
  readonly background: readonly string[];
}

/** 预览用的包形状：模块 id 与工具绑定都来自当前包。 */
export interface PreviewPack {
  readonly modules: readonly {
    readonly id: string;
    readonly tools: readonly PolicyTool[];
  }[];
}

const toolIdsOf = (pack: PreviewPack, modules: Readonly<Record<string, boolean>>, preset: PresetName): Set<string> => {
  const ids = new Set<string>();
  for (const module of pack.modules) {
    if (modules[module.id] !== true) continue;
    for (const tool of module.tools) {
      if (toolBlockedByPreset(preset, tool) === undefined) ids.add(tool.id);
    }
  }
  return ids;
};

/**
 * 切换前预览：工具、数据留存、网络与后台行为。
 * 模块列表取自当前包，不套用默认包的模块表。
 */
export function previewPreset(
  pack: PreviewPack,
  from: PresetName,
  to: PresetName,
  explicitOf: (moduleId: string) => boolean | undefined,
  defaultOf: (moduleId: string) => unknown = () => undefined,
): PresetPreview {
  const moduleIds = pack.modules.map((module) => module.id);
  // 零工具的豁免模块不占预设名额：与壳、旧档导入预览共用同一判据，三处才不会说反。
  const exemptOf = presetExemptOf(pack.modules);
  const before = selectModules(from, explicitOf, defaultOf, moduleIds, exemptOf);
  const after = selectModules(to, explicitOf, defaultOf, moduleIds, exemptOf);
  const enabled: string[] = [];
  const disabled: string[] = [];
  for (const moduleId of moduleIds) {
    if (!before[moduleId] && after[moduleId]) enabled.push(moduleId);
    if (before[moduleId] && !after[moduleId]) disabled.push(moduleId);
  }

  const beforeTools = toolIdsOf(pack, before, from);
  const afterTools = toolIdsOf(pack, after, to);
  const toolsAdded = [...afterTools].filter((id) => !beforeTools.has(id)).sort();
  const toolsRemoved = [...beforeTools].filter((id) => !afterTools.has(id)).sort();

  const policyBefore = presetPolicy(from);
  const policyAfter = presetPolicy(to);
  const network: string[] = [];
  if (policyBefore.web !== policyAfter.web) {
    network.push(
      policyAfter.web
        ? '联网查词（learn_query）恢复可用；仍需 B 级单独授权，默认不授予。'
        : '联网查词（learn_query）在此预设下不可用；不会自动查询，也不会继承旧授权。',
    );
  }
  if (policyBefore.local !== policyAfter.local) {
    network.push(
      policyAfter.local
        ? '本机观察（real_env / real_desk）恢复可用；仍是 C 级逐次确认。'
        : '本机观察（real_env / real_desk）在此预设下不可用。',
    );
  }
  const background: string[] = [];
  if (policyBefore.proactive !== policyAfter.proactive) {
    background.push(
      policyAfter.proactive
        ? '主动联系与闲置唤醒恢复可用；仍需 B 级授权，并受静默时段、间隔与额度限制。'
        : '主动联系与闲置唤醒在此预设下停用；已登记的意图不会再发送。',
    );
  }
  if (policyBefore.collect !== policyAfter.collect) {
    background.push(
      policyAfter.collect
        ? '口风采集（voice_collect）恢复可申请；仍是 B 级单独确认，不自动采集。'
        : '口风采集（voice_collect）在此预设下不可用；不自动收集聊天。',
    );
  }

  const retention = [
    '切换预设不删除任何档案：各模块的状态文件原样保留，停用的模块只是不再挂载，切回即可恢复。',
    '授权记录不受影响；预设切换不会自动授予或撤销任何授权。',
  ];

  return { from, to, enabled, disabled, toolsAdded, toolsRemoved, retention, network, background };
}
