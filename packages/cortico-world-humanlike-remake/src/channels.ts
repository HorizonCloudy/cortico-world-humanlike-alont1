/**
 * 注入通道取正文：静态前缀、当轮附注与工具回执三处共用同一份判据。
 *
 * 只从「已挂载」的模块取，并且只取声明了对应通道的模块；通道之间的取舍
 * 全部由共享 planTurn 决定，这里不再另判一套触发条件。
 */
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

/** 某一注入通道的正文集合，按计划里的挂载顺序用空行拼接。 */
export function channelTexts(
  modules: readonly ModuleManifest[],
  files: ReadonlyMap<string, string>,
  plan: TurnPlan,
  channel: InjectionChannel,
): string | undefined {
  const byId = new Map(modules.map((module) => [module.id, module] as const));
  const parts: string[] = [];
  for (const mounted of plan.mounted) {
    if (!mounted.channels.includes(channel)) continue;
    const module = byId.get(mounted.id);
    if (module === undefined) continue;
    const text = promptTextOf(files, module.prompt);
    if (text !== undefined) parts.push(text);
  }
  return parts.length === 0 ? undefined : parts.join('\n\n');
}
