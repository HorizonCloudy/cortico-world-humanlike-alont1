/**
 * 预设切换的只读预览：工具、数据留存、网络与后台行为的增减。
 * 不写设置，也不改任何开关；令牌由壳在 RPC 层补上。
 */
import { toolCallableBy } from 'humanlike-playbook-schema';
import { HUMANIZER_MODULE_ID } from './implementations/humanizer.ts';
import {
  presetExemptOf,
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
interface PreviewPack {
  readonly modules: readonly {
    readonly id: string;
    readonly tools: readonly PolicyTool[];
  }[];
}

const toolsOf = (pack: PreviewPack, modules: Readonly<Record<string, boolean>>, preset: PresetName) => {
  const tools = new Map<string, PolicyTool>();
  for (const module of pack.modules) {
    if (modules[module.id] !== true) continue;
    for (const tool of module.tools) {
      // 工具面按模型视角预览：仅流程工具对模型不可见，不列进增减。
      if (toolCallableBy(tool, 'model') && toolBlockedByPreset(preset, tool) === undefined) tools.set(tool.id, tool);
    }
  }
  return tools;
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

  const beforeTools = toolsOf(pack, before, from);
  const afterTools = toolsOf(pack, after, to);
  const toolsAdded = [...afterTools.keys()].filter((id) => !beforeTools.has(id)).sort();
  const toolsRemoved = [...beforeTools.keys()].filter((id) => !afterTools.has(id)).sort();

  // 策略相同，模块选择也可能不同。只解释工具清单中实际增减的能力，不推断授权状态。
  const network: string[] = [];
  const background: string[] = [];
  const describeTools = (ids: readonly string[], tools: ReadonlyMap<string, PolicyTool>, added: boolean) => {
    const names = (...permissions: string[]) =>
      ids.filter((id) => tools.get(id)?.permissions.some((p) => permissions.includes(p))).join('、');
    const online = names('network.search', 'network.fetch');
    if (online) {
      network.push(
        added
          ? `新增可联网工具（${online}）。切换预设不会联网，调用时仍需相应授权。`
          : `移除可联网工具（${online}）。`,
      );
    }
    const local = names('local.env', 'local.window');
    if (local) {
      network.push(
        added
          ? `本机观察（${local}）恢复可用，仍需 C 级逐次确认。`
          : `本机观察（${local}）在此预设下不可用。`,
      );
    }
    const proactive = names('proactive.contact');
    if (proactive) {
      background.push(
        added
          ? `主动联系工具（${proactive}）恢复可用，仍需 B 级授权，并受静默时段、间隔与额度限制。`
          : `主动联系工具（${proactive}）在此预设下停用，通过这些工具登记的意图将不再发送。`,
      );
    }
    const collect = names('state.write.voice');
    if (collect) {
      background.push(
        added
          ? `口风采集（${collect}）恢复可申请，仍需 B 级单独确认，不自动采集。`
          : `口风采集（${collect}）在此预设下不可用。`,
      );
    }
  };
  describeTools(toolsAdded, afterTools, true);
  describeTools(toolsRemoved, beforeTools, false);

  // 口风校准没有工具。壳在它挂载时维护档案，恢复后从上次进度继续统计。
  if (enabled.includes(HUMANIZER_MODULE_ID)) {
    background.push('口风校准会在后台统计角色自己的发言，不保存原文。已有档案时可能补计暂停期间的发言。');
  }
  if (disabled.includes(HUMANIZER_MODULE_ID)) {
    background.push('口风校准将暂停后台统计，已有档案保留。恢复后可能补计暂停期间的发言。');
  }

  const retention = [
    '切换预设不删除任何档案：各模块的状态文件原样保留，停用的模块只是不再挂载，切回即可恢复。',
    '授权记录不受影响；预设切换不会自动授予或撤销任何授权。',
  ];

  return { from, to, enabled, disabled, toolsAdded, toolsRemoved, retention, network, background };
}
