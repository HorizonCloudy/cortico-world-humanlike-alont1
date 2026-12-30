/**
 * 壳内启停意愿适配层（#118）：把当前包的模块声明、面板默认值、预设矩阵与
 * 设置档 modules 段组装成共享纯函数 resolveStartup 的输入。
 * 这里不写盘、不碰宿主；写意愿统一走壳的 setModule 入口（一次写入）。
 */
import {
  MODULE_INTENTS,
  resolveStartup,
  type ModuleIntent,
  type ModuleManifest,
  type StartupDecision,
  type StartupPreset,
} from 'humanlike-playbook-schema';
import { PRESET_MODULES, exemptModuleIdsOf, type PresetName } from './presets.ts';

/** 模块在 settings.json modules 段的面板键：优先 enabledBy，缺省 <模块 id>.enabled。 */
export function intentKeyOf(module: Pick<ModuleManifest, 'id' | 'enabledBy'>): string {
  return module.enabledBy ?? `${module.id}.enabled`;
}

export function intentFromSetting(value: boolean | undefined): ModuleIntent {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return 'default';
}

export function parseModuleIntent(value: unknown): ModuleIntent | undefined {
  if (value === true) return 'on';
  if (value === false) return 'off';
  if (typeof value === 'string' && (MODULE_INTENTS as readonly string[]).includes(value)) {
    return value as ModuleIntent;
  }
  return undefined;
}

/**
 * 预设矩阵对启停纯函数的输入：
 * - 非默认包或 custom：不传矩阵（null），按模块自身默认与显式值；
 * - 其它预设：传 selected 与豁免集；没有 enabledBy 也没写 startup 的旧模块继续按原规则不裁矩阵。
 */
export function presetForStartup(
  supported: boolean,
  preset: PresetName,
  modules: readonly Pick<ModuleManifest, 'id' | 'enabledBy' | 'startup' | 'tools'>[],
): StartupPreset | undefined {
  if (!supported || preset === 'custom') return undefined;
  const matrixExempt = exemptModuleIdsOf(preset, modules);
  const legacyUngated = modules
    .filter((m) => m.enabledBy === undefined && m.startup === undefined)
    .map((m) => m.id);
  return {
    selected: PRESET_MODULES[preset],
    exempt: [...new Set([...matrixExempt, ...legacyUngated])],
  };
}

export interface PackStartupInputArgs {
  readonly packId: string;
  readonly modules: readonly ModuleManifest[];
  readonly defaults: ReadonlyMap<string, unknown>;
  readonly preset: PresetName;
  readonly presetSupported: boolean;
  readonly moduleSetting: (panelKey: string) => boolean | undefined;
}

/** 组装共享 resolveStartup 的输入（intent 按 moduleId 给出三态）。 */
export function buildResolveInput(args: PackStartupInputArgs) {
  const intent: Record<string, ModuleIntent> = {};
  const defaults: Record<string, unknown> = {};
  for (const [key, value] of args.defaults) defaults[key] = value;
  for (const module of args.modules) {
    intent[module.id] = intentFromSetting(args.moduleSetting(intentKeyOf(module)));
  }
  const preset = presetForStartup(args.presetSupported, args.preset, args.modules);
  return {
    modules: args.modules,
    defaults,
    intent,
    ...(preset === undefined ? {} : { preset }),
  };
}

/** 计算当前包每个模块的启停决策（按 moduleId 码点排序）。 */
export function computePackStartup(args: PackStartupInputArgs): StartupDecision[] {
  return resolveStartup(buildResolveInput(args));
}

