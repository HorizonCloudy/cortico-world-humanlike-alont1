/**
 * 语感合成与静态前缀的固定部分：rpBoost 四档、自定义提示词并法，
 * 以及 style / always / static_prefix 模块正文的唯一拼接处。
 *
 * 前缀是缓存友好的固定内容（ADR 0004）：同一启用期内逐字节稳定。
 * 面板值（rpBoost、customPrompt）运行期可改；改一次就视为一次新的启用状态，
 * 显式失效前缀缓存（见 README）。
 */
import { panelSpecs, resolvePanelReads } from 'humanlike-playbook-schema';
import type { ModuleManifest } from 'humanlike-playbook-schema';
import { modulePromptText } from './channels.ts';
import type { LoadedPack } from './loader.ts';
import type { PackPanelSettings, RpBoostMode } from './panel-settings.ts';
import type { PresetName } from './presets.ts';

/**
 * 合成 rpBoost 段。基础语感由包提供（playbook.style 指向的文件）；这里只决定
 * 用不用它、以及自定义提示词怎么并进去：
 * - use：只用内置（自定义提示词即使非空也不使用，面板会明示）；
 * - append：内置 + 自定义；
 * - replace：有自定义就只用自定义，否则内置；
 * - off：不用内置，只留自定义（没有就是空）。
 * strong_model 强制关闭内置语感（与旧版 resolveRpBoost 一致），自定义仍按模式处理。
 */
export function renderRpBoost(
  mode: RpBoostMode,
  preset: PresetName,
  builtinStyle: string,
  customPrompt: string,
): string {
  const style = builtinStyle.trim();
  const custom = customPrompt.trim();
  const builtin = mode !== 'off' && preset !== 'strong_model' && style !== '';
  const parts: string[] = [];
  if (mode === 'use') {
    if (builtin) parts.push(style);
  } else if (mode === 'append') {
    if (builtin) parts.push(style);
    if (custom !== '') parts.push(`## 自定义补充提示词\n\n${custom}`);
  } else if (mode === 'replace') {
    if (custom !== '') parts.push(`## 自定义提示词（已替代内置语感）\n\n${custom}`);
    else if (builtin) parts.push(style);
  } else if (custom !== '') {
    parts.push(`## 自定义提示词（内置语感已关闭）\n\n${custom}`);
  }
  return parts.join('\n\n');
}

/** 当前模式会不会真的用上自定义提示词（空提示词不算）。 */
export function rpBoostUsesCustomPrompt(mode: RpBoostMode, customPrompt: string): boolean {
  return mode !== 'use' && customPrompt.trim() !== '';
}

/** 面板/预览共用的一句说明：当前模式对自定义提示词做了什么。 */
export interface RpBoostEffect {
  readonly mode: RpBoostMode;
  readonly usesCustomPrompt: boolean;
  readonly text: string;
}

export function rpBoostEffect(
  mode: RpBoostMode,
  preset: PresetName,
  customPrompt: string,
): RpBoostEffect {
  const custom = customPrompt.trim() !== '';
  const usesCustomPrompt = rpBoostUsesCustomPrompt(mode, customPrompt);
  // 内置语感这一轮到底注不注入：与 renderRpBoost 同一条判据，先算再措辞。
  const builtin = mode !== 'off' && preset !== 'strong_model';
  let text: string;
  if (!builtin && preset === 'strong_model' && mode !== 'off') {
    return {
      mode,
      usesCustomPrompt,
      text:
        mode === 'use'
          ? 'strong_model 预设强制关闭内置语感；当前模式又只用内置语感：这一轮不注入语感。'
          : custom
            ? 'strong_model 预设强制关闭内置语感：这一轮只注入自定义提示词。'
            : 'strong_model 预设强制关闭内置语感，也没有自定义提示词：这一轮不注入语感。',
    };
  }
  switch (mode) {
    case 'use':
      text = custom
        ? '当前模式只注入内置语感：自定义提示词已保存，但不会使用。'
        : '当前模式只注入内置语感。';
      break;
    case 'append':
      text = custom ? '当前模式会追加自定义提示词。' : '当前模式会追加自定义提示词，但还没有填写。';
      break;
    case 'replace':
      text = custom
        ? '当前模式会用自定义提示词替代内置语感。'
        : '当前模式想替代内置语感，但没有自定义提示词：仍用内置语感。';
      break;
    case 'off':
      text = custom
        ? '当前模式关闭内置语感，只注入自定义提示词。'
        : '当前模式关闭内置语感，也没有自定义提示词：不注入语感。';
      break;
  }
  return { mode, usesCustomPrompt, text };
}

/** 静态前缀的三段固定内容；text 是三段的唯一拼接结果。 */
export interface StaticPrefixParts {
  /** rpBoost 合成出的语感段。 */
  readonly style: string;
  /** always.md 的常驻硬规则。 */
  readonly always: string;
  /** 声明 static_prefix 通道且已挂载/已选中的模块正文。 */
  readonly modules: readonly { readonly id: string; readonly text: string }[];
  readonly text: string;
}

/**
 * 组装静态前缀的固定部分。renderStaticPrefix（真实挂载）与成本预览（按有效选择）
 * 共用它，两处不再各写一遍拼接。
 *
 * mounted 由 mountedModulesOfChannel(pack.modules, plan, 'static_prefix') 给出：
 * 通道按计划合并后的 channels 判，顺序也按计划的挂载顺序——不看清单自己的 inject，
 * 也不按声明顺序（重复提示词的零工具模块会被计划合并到高优先级那一个上）。
 *
 * storedPanel 是该包已保存的面板值：模块的 reads 按字段声明解析后渲染
 * {{panel.key}}；不传时按空表解析（全部用默认值）。
 */
export function staticPrefixParts(
  pack: LoadedPack,
  settings: PackPanelSettings,
  mounted: readonly ModuleManifest[],
  storedPanel: Readonly<Record<string, unknown>> = {},
): StaticPrefixParts {
  const specs = panelSpecs(pack.files, pack.playbook.panel);
  const panelOf = (module: ModuleManifest): Readonly<Record<string, unknown>> | undefined =>
    module.reads === undefined || module.reads.length === 0
      ? undefined
      : resolvePanelReads(module.reads, specs, storedPanel);
  const style = renderRpBoost(
    settings.rpBoost,
    settings.preset,
    pack.playbook.style === undefined ? '' : (pack.files.get(pack.playbook.style) ?? ''),
    settings.customPrompt,
  ).trim();
  const always =
    pack.playbook.always === undefined ? '' : (pack.files.get(pack.playbook.always) ?? '').trim();
  const modules: Array<{ id: string; text: string }> = [];
  for (const module of mounted) {
    const text = modulePromptText(module, pack.files, panelOf);
    if (text !== undefined) modules.push({ id: module.id, text });
  }
  const text = [style, always, ...modules.map((module) => module.text)]
    .filter((part) => part !== '')
    .join('\n\n');
  return { style, always, modules, text };
}

/** staticPrefixParts 的文本部分；调用方只需要注入内容时用它。 */
export function staticPrefixText(
  pack: LoadedPack,
  settings: PackPanelSettings,
  mounted: readonly ModuleManifest[],
  storedPanel: Readonly<Record<string, unknown>> = {},
): string {
  return staticPrefixParts(pack, settings, mounted, storedPanel).text;
}
