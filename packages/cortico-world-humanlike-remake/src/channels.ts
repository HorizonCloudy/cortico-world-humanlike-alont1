/**
 * 注入通道取正文：静态前缀、当轮附注与工具回执三处共用同一份判据。
 *
 * 只从「已挂载」的模块取，并且只取声明了对应通道的模块；通道之间的取舍
 * 全部由共享 planTurn 决定，这里不再另判一套触发条件。
 */
import { renderPanelTemplate } from 'humanlike-playbook-schema';
import type { InjectionChannel, ModuleManifest, TurnPlan } from 'humanlike-playbook-schema';

/** 模块提示词正文；空文件按「没有正文」处理，不注入空白段落。 */
export function promptTextOf(
  files: ReadonlyMap<string, string>,
  prompt: string,
): string | undefined {
  const text = files.get(prompt);
  if (text === undefined || text.trim() === '') return undefined;
  return text.trim();
}

/**
 * 模块正文：读了提示词后按该模块的 reads 解析值渲染 {{panel.key}}。
 * panelOf 缺省时不替换（没有绑定就没有占位符可换）。
 */
export function modulePromptText(
  module: ModuleManifest,
  files: ReadonlyMap<string, string>,
  panelOf?: (module: ModuleManifest) => Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const text = promptTextOf(files, module.prompt);
  if (text === undefined) return undefined;
  const values = panelOf?.(module);
  return values === undefined ? text : renderPanelTemplate(text, values).trim();
}

/**
 * 已挂载且声明了某通道的模块，按计划里的挂载顺序。
 * 静态前缀、当轮附注与动态附注遍历共用这一份，不各写一遍 channel 过滤。
 */
export function mountedModulesOfChannel(
  modules: readonly ModuleManifest[],
  plan: TurnPlan,
  channel: InjectionChannel,
): ModuleManifest[] {
  const byId = new Map(modules.map((module) => [module.id, module] as const));
  const out: ModuleManifest[] = [];
  for (const mounted of plan.mounted) {
    if (!mounted.channels.includes(channel)) continue;
    const module = byId.get(mounted.id);
    if (module !== undefined) out.push(module);
  }
  return out;
}

/** 某一注入通道的正文集合，按计划里的挂载顺序用空行拼接。 */
export function channelTexts(
  modules: readonly ModuleManifest[],
  files: ReadonlyMap<string, string>,
  plan: TurnPlan,
  channel: InjectionChannel,
  panelOf?: (module: ModuleManifest) => Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const parts: string[] = [];
  for (const module of mountedModulesOfChannel(modules, plan, channel)) {
    const text = modulePromptText(module, files, panelOf);
    if (text !== undefined) parts.push(text);
  }
  return parts.length === 0 ? undefined : parts.join('\n\n');
}
