/**
 * 包面板的非开关偏好：归一化、默认值与写入校验。
 *
 * 值存在壳自己的设置文件（settings.json 的 panel 段，按包分层；ADR 0003），
 * 不进宿主配置。本文件只做纯逻辑：读入时「缺省与未知值都落回默认、不抛错」，
 * 写入时「枚举外的值直接拒绝」。
 */
import { isPresetName, normalizePreset, type PresetName } from './presets.ts';

/** rpBoost 四档：使用内置语感 / 追加 / 替代 / 关闭。 */
export const RP_BOOST_MODES = ['use', 'append', 'replace', 'off'] as const;
export type RpBoostMode = (typeof RP_BOOST_MODES)[number];

export const RP_BOOST_TITLES: Readonly<Record<RpBoostMode, string>> = {
  use: '使用内置语感',
  append: '追加自定义提示词',
  replace: '用自定义提示词替代',
  off: '关闭内置语感',
};

export function isRpBoostMode(value: unknown): value is RpBoostMode {
  return typeof value === 'string' && (RP_BOOST_MODES as readonly string[]).includes(value);
}

/**
 * 旧档的 rpBoost 是布尔值，旧世界同时还有一段独立的 customPrompt
 * （自定义提示词优先，不会被内置语感吞掉）：
 * - true：有自定义提示词时映射成 append（两者都留下），没有时才是 use；
 * - false：off；
 * - 缺省：use（首次启用的默认值，不是「未知」）；
 * - 其它未知值：off（fail-closed，宁可不注入也不放行一份读不懂的偏好）。
 */
export function normalizeRpBoost(value: unknown, customPrompt = ''): RpBoostMode {
  if (value === undefined) return 'use';
  if (value === true) return customPrompt.trim() === '' ? 'use' : 'append';
  if (value === false) return 'off';
  return isRpBoostMode(value) ? value : 'off';
}

/** 自定义提示词上限（与旧世界 custom-store 一致）。 */
export const MAX_CUSTOM_PROMPT_CHARS = 3000;

/** 面板偏好：存在壳设置文件的 panel 段（按包分层）。 */
export interface PackPanelSettings {
  readonly preset: PresetName;
  readonly rpBoost: RpBoostMode;
  readonly customPrompt: string;
  readonly migrateLegacyData: boolean;
  /** 只作旧配置兼容：不增加壳的顶层工具。 */
  readonly compactTools: boolean;
  /** 是否在面板里显示成本预览（只影响显示，不影响挂载）。 */
  readonly costPreview: boolean;
}

/** 首次明确启用且无旧配置时的默认值（v6 §6.1）。 */
export const PANEL_SETTINGS_DEFAULTS: PackPanelSettings = {
  preset: 'custom',
  rpBoost: 'use',
  customPrompt: '',
  migrateLegacyData: false,
  compactTools: true,
  costPreview: true,
};

/**
 * 设置文件读不了时的最严偏好：不挂任何模块、不注入任何语感、不采集。
 * 只用于运行期判定（前缀、挂载、策略）；面板 RPC 会直接报出台账错误。
 */
export const STRICT_PANEL_SETTINGS: PackPanelSettings = {
  preset: 'light_chat',
  rpBoost: 'off',
  customPrompt: '',
  migrateLegacyData: false,
  compactTools: false,
  costPreview: false,
};

/** 面板偏好的独立副本：返回值可被调用方随意改，不会污染共享常量。 */
export function clonePanelSettings(
  value: PackPanelSettings = PANEL_SETTINGS_DEFAULTS,
): PackPanelSettings {
  return { ...value };
}

export const PANEL_SETTING_KEYS = [
  'preset',
  'rpBoost',
  'customPrompt',
  'migrateLegacyData',
  'compactTools',
  'costPreview',
] as const;
export type PanelSettingKey = (typeof PANEL_SETTING_KEYS)[number];

export function isPanelSettingKey(value: unknown): value is PanelSettingKey {
  return typeof value === 'string' && (PANEL_SETTING_KEYS as readonly string[]).includes(value);
}

/** 把设置文件里的原值规范成偏好；缺省与未知值都落回默认，不抛错。 */
export function panelSettingsOf(raw: Readonly<Record<string, unknown>> | undefined): PackPanelSettings {
  const value = raw ?? {};
  const prompt = typeof value['customPrompt'] === 'string' ? value['customPrompt'] : '';
  return {
    preset: normalizePreset(value['preset']),
    // 旧布尔值与 customPrompt 一起判定：true 且有自定义提示词时不能把它丢掉。
    rpBoost: normalizeRpBoost(value['rpBoost'], prompt),
    customPrompt: prompt.slice(0, MAX_CUSTOM_PROMPT_CHARS),
    migrateLegacyData: value['migrateLegacyData'] === true,
    compactTools: value['compactTools'] !== false,
    costPreview: value['costPreview'] !== false,
  };
}

/** 写入前的规范化：布尔类只收布尔，字符串限长，枚举外的值直接拒绝。 */
export function normalizePanelSetting(key: PanelSettingKey, value: unknown): unknown {
  switch (key) {
    case 'preset':
      if (!isPresetName(value)) throw new Error(`未知预设：${JSON.stringify(value)}`);
      return value;
    case 'rpBoost':
      if (!isRpBoostMode(value)) throw new Error(`rpBoost 只能是 ${RP_BOOST_MODES.join('、')}`);
      return value;
    case 'customPrompt':
      if (typeof value !== 'string') throw new Error('customPrompt 必须是字符串');
      return value.trim().slice(0, MAX_CUSTOM_PROMPT_CHARS);
    case 'migrateLegacyData':
    case 'compactTools':
    case 'costPreview':
      if (typeof value !== 'boolean') throw new Error(`${key} 必须是布尔值`);
      return value;
  }
}
