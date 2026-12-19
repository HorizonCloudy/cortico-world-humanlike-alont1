/**
 * 旧来源 → 导入计划（#15）。
 *
 * 把 source.ts 读到的旧配置段与旧档文件映射成：
 * - 面板值（panel）与模块开关（modules）两段新设置；
 * - 预览用的逐项处置（导入到哪、映射成什么、为什么跳过）；
 * - 模块选择（预设矩阵 + 显式开关的导入前/后有效值）；
 * - 文件清单、敏感跳过、覆盖冲突与人类可读的说明。
 *
 * 拓扑只有一张「顶层键 → 处理器」表：section 里的每个键、以及 custom.json 这个
 * 伪键都走同一次分派，不再维护 if 级联和第二张已处理键清单。处理器返回的条目
 * 自带面板值/模块值，聚合时不用再并行维护 panel[...] 与 configItems.push。
 */
import type { AuthorizationLedger } from '../ledger.ts';
import {
  MAX_CUSTOM_PROMPT_CHARS,
  isRpBoostMode,
  type RpBoostMode,
} from '../panel-settings.ts';
import {
  DEFAULT_PACK_ID,
  MODULE_IDS,
  PRESET_MODULES,
  isPresetName,
  moduleEnabledKey,
  moduleIdOf,
  normalizePreset,
  selectModules,
  type PresetName,
} from '../presets.ts';
import { isRecord, stableJson } from '../util.ts';
import { LEGACY_WORLD_ID } from '../writer.ts';
import type { LegacySource } from './source.ts';
import type {
  LegacyConfigItem,
  LegacyConflict,
  LegacyDataFile,
  LegacyImportSource,
  LegacyModuleSelection,
  LegacyOverwrite,
  LegacySkippedFile,
} from './types.ts';

/* ── 文件处置 ──────────────────────────────────────────────────── */

/**
 * 旧状态文件的处置表。大小写敏感：旧世界写的都是小写文件名。
 * import = 原样复制到新命名空间；skip = 不导入，原因写进预览。
 * 未知文件一律不导入：宁可不搬，也不把不认识的东西（可能是密钥或日志）带进新世界。
 */
const DATA_FILE_RULES: Readonly<
  Record<string, { readonly action: 'import' } | { readonly action: 'skip'; readonly reason: string }>
> = {
  'affinity.json': { action: 'import' },
  'life.json': { action: 'import' },
  'together.json': { action: 'import' },
  'mind.json': { action: 'import' },
  'pulse.json': { action: 'import' },
  'feeling.json': { action: 'import' },
  'feeling-links.json': { action: 'import' },
  'voice.json': { action: 'import' },
  'agency.json': { action: 'import' },
  'rhythm.json': { action: 'import' },
  'custom.json': { action: 'import' },
  'real.json': { action: 'skip', reason: '敏感数据：本机窗口/进程观察记录，不导入' },
  'learn.json': { action: 'skip', reason: '敏感数据：联网学习的查询词与来源，不导入' },
};

/** 旧配置里的模块细项段：新壳从 Playbook 包读，不导入这些旧值。 */
const NESTED_CONFIG_SECTIONS = [
  'affinity',
  'learn',
  'life',
  'clock',
  'together',
  'mind',
  'real',
  'feeling',
  'voice',
] as const;

/** custom.json 在分派表里的伪键：它不是 worlds.humanlike 的顶层键，但同样要映射。 */
const CUSTOM_STORE_KEY = 'data.custom.json';

/* ── 计划形状 ──────────────────────────────────────────────────── */

export interface PlannedFile extends LegacyDataFile {
  readonly content: Buffer;
}

export interface LegacyPlan {
  readonly source: LegacyImportSource;
  readonly fingerprint: string;
  readonly configItems: readonly LegacyConfigItem[];
  readonly files: readonly PlannedFile[];
  readonly skippedFiles: readonly LegacySkippedFile[];
  readonly overwrites: readonly LegacyOverwrite[];
  readonly conflicts: readonly LegacyConflict[];
  readonly modules: LegacyModuleSelection;
  readonly preset: PresetName;
  readonly rpBoost: RpBoostMode | null;
  readonly customPrompt: string | null;
  readonly notes: readonly string[];
  readonly panel: Readonly<Record<string, unknown>>;
  readonly moduleSwitches: Readonly<Record<string, boolean>>;
  readonly summary: string;
}

export interface LegacyMappingInput {
  readonly source: LegacySource;
  readonly packId: string;
  readonly ledger: AuthorizationLedger;
  readonly moduleIds: readonly string[];
  readonly moduleDefaults: ReadonlyMap<string, unknown>;
  /** 不占预设名额的零工具模块（与壳的有效选择同一判据）；缺省没有例外。 */
  readonly exemptModuleIds?: readonly string[];
  /** 读导入目录里已有的同名副本（已做路径守卫）；不存在返回 null。 */
  readonly readImported: (name: string) => Buffer | null;
  readonly now: Date;
}

export type LegacyPlanResult =
  | { readonly ok: true; readonly plan: LegacyPlan }
  | { readonly ok: false; readonly error: string };

/* ── 映射上下文 ────────────────────────────────────────────────── */

interface MappingEntry {
  readonly item: LegacyConfigItem;
  readonly panel?: { readonly key: string; readonly value: unknown };
  readonly module?: { readonly key: string; readonly enabled: boolean };
}

interface PromptResolution {
  /** 实际要导入的提示词（已裁剪）；没有时 null。 */
  readonly text: string | null;
  readonly rawLength: number;
  readonly source: 'store' | 'config' | 'none';
  readonly truncated: boolean;
}

interface BoostResolution {
  readonly mode: RpBoostMode | null;
  readonly itemKey: string | undefined;
  readonly rawValue: unknown;
  readonly reason: string | undefined;
}

interface MappingContext {
  readonly section: Record<string, unknown>;
  readonly packId: string;
  readonly presetSupported: boolean;
  readonly prompt: PromptResolution;
  readonly boost: BoostResolution;
  readonly notes: string[];
  readonly moduleSwitches: Record<string, boolean>;
}

type TopKeyHandler = (ctx: MappingContext) => readonly MappingEntry[];

/* ── 小工具 ────────────────────────────────────────────────────── */

/** 条数摘要：只报结构，不展开正文（旧档可能含私人内容）。内部用，不从包导出。 */
function summarizeJson(value: unknown): string {
  if (Array.isArray(value)) return `数组 ${value.length} 项`;
  if (!isRecord(value)) {
    return value === null ? '空值' : typeof value;
  }
  const parts: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (parts.length >= 4) {
      parts.push('…');
      break;
    }
    if (Array.isArray(item)) parts.push(`${key} ${item.length} 项`);
    else if (isRecord(item)) parts.push(`${key} ${Object.keys(item).length} 键`);
    else if (typeof item === 'string') parts.push(`${key} 文本`);
    else if (typeof item === 'number') parts.push(`${key} 数值`);
    else if (typeof item === 'boolean') parts.push(`${key} 布尔`);
    else parts.push(`${key} ${item === null ? '空值' : typeof item}`);
  }
  return parts.length === 0 ? '空对象' : parts.join('，');
}

/** 预览里的旧值：对象只留摘要，避免把整段旧配置（可能含私人内容）铺开。 */
function previewValue(value: unknown): unknown {
  return isRecord(value) || Array.isArray(value) ? summarizeJson(value) : value;
}

const configKey = (key: string): string => `worlds.${LEGACY_WORLD_ID}.${key}`;

function panelEntry(input: {
  readonly key: string;
  readonly raw: unknown;
  readonly panelKey: string;
  readonly mapped: unknown;
  readonly reason?: string;
}): MappingEntry {
  return {
    item: {
      key: input.key,
      value: previewValue(input.raw),
      action: 'import',
      target: `panel.${input.panelKey}`,
      mapped: input.mapped,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    },
    panel: { key: input.panelKey, value: input.mapped },
  };
}

function moduleEntry(id: string, enabled: boolean): MappingEntry {
  const panelKey = moduleEnabledKey(id);
  return {
    item: {
      key: configKey(`modules.${id}`),
      value: enabled,
      action: 'import',
      target: `modules.${panelKey}`,
      mapped: enabled,
    },
    module: { key: panelKey, enabled },
  };
}

function skipEntry(key: string, value: unknown, reason: string): MappingEntry {
  return { item: { key, value: previewValue(value), action: 'skip', reason } };
}

/* ── rpBoost：旧世界的最终语义 ──────────────────────────────────── */

/**
 * 旧 `resolveRpBoost(cfg)` 的逐字语义（仓根 src/config.ts，那边不归本包改）：
 * strong_model 强制关闭；其它非 custom 预设一律开启；custom 只看 rpBoost 是否显式 false。
 * 未知值按「不是 false」处理（旧实现就是 `!== false`）。
 */
function resolveLegacyRpBoost(preset: PresetName, raw: unknown): boolean {
  if (preset === 'strong_model') return false;
  if (preset !== 'custom') return true;
  if (isRpBoostMode(raw)) return raw !== 'off';
  return raw !== false;
}

function resolvePrompt(
  section: Record<string, unknown>,
  customStore: Record<string, unknown> | undefined,
): PromptResolution {
  const storeRaw =
    typeof customStore?.['customPrompt'] === 'string' ? customStore['customPrompt'].trim() : '';
  const configRaw = typeof section['customPrompt'] === 'string' ? section['customPrompt'].trim() : '';
  // 旧世界口径：养成台保存的提示词优先，留空才用配置里的文字。
  const source: PromptResolution['source'] =
    storeRaw !== '' ? 'store' : configRaw !== '' ? 'config' : 'none';
  const chosen = storeRaw !== '' ? storeRaw : configRaw;
  return {
    text: chosen === '' ? null : chosen.slice(0, MAX_CUSTOM_PROMPT_CHARS),
    rawLength: chosen.length,
    source,
    truncated: chosen.length > MAX_CUSTOM_PROMPT_CHARS,
  };
}

function resolveBoost(input: {
  readonly section: Record<string, unknown>;
  readonly prompt: PromptResolution;
  readonly customStore: Record<string, unknown> | undefined;
  readonly customFilePresent: boolean;
}): BoostResolution {
  const { section, prompt, customStore, customFilePresent } = input;
  const storeModeRaw = customStore?.['rpBoostMode'];
  // 旧 CustomStore 读档时把缺省与未知值都归一成 append。
  const storeMode: 'append' | 'replace' | 'off' =
    storeModeRaw === 'replace' || storeModeRaw === 'off' ? storeModeRaw : 'append';
  const preset = normalizePreset(section['preset']);
  const wanted = resolveLegacyRpBoost(preset, section['rpBoost']);
  const userPrompt = prompt.text ?? '';
  // 旧世界最终是否注入内置语感：resolveRpBoost 之外，custom.json 的 off /
  // replace（有提示词时）还会再关一次。显式 false 因此不会被默认 append 覆盖。
  const builtinActive =
    wanted && storeMode !== 'off' && !(storeMode === 'replace' && userPrompt !== '');
  const mode: RpBoostMode = !builtinActive
    ? 'off'
    : userPrompt === ''
      ? 'use'
      : storeMode === 'replace'
        ? 'replace'
        : 'append';

  if (section['rpBoost'] === undefined && !customFilePresent) {
    return { mode: null, itemKey: undefined, rawValue: undefined, reason: undefined };
  }

  const reasons: string[] = [];
  if (section['rpBoost'] !== undefined) {
    reasons.push(
      preset === 'strong_model'
        ? '旧配置的 preset=strong_model：旧世界强制关闭内置语感'
        : `旧配置 rpBoost=${JSON.stringify(section['rpBoost'])}：preset「${preset}」下内置语感${wanted ? '开启' : '关闭'}`,
    );
  }
  if (customFilePresent) {
    if (storeModeRaw === undefined) {
      reasons.push('custom.json 没有 rpBoostMode：按旧世界默认 append 处理');
    } else if (storeModeRaw !== 'append' && storeModeRaw !== 'replace' && storeModeRaw !== 'off') {
      reasons.push(`custom.json 的 rpBoostMode=${JSON.stringify(storeModeRaw)} 无法识别：按 append 处理`);
    } else if (storeModeRaw === 'off' && wanted) {
      reasons.push('custom.json 的 rpBoostMode=off：旧世界也会关闭内置语感');
    } else if (storeModeRaw === 'replace' && userPrompt !== '' && wanted) {
      reasons.push('custom.json 的 rpBoostMode=replace 且有提示词：旧世界用提示词替代内置语感');
    }
  }
  if (section['rpBoost'] === false && storeMode !== 'off') {
    reasons.push('显式 false 优先：custom.json 的模式只在旧世界内置语感开启时才生效');
  }
  reasons.push(`映射为新模式 ${mode}`);
  const itemKey =
    section['rpBoost'] !== undefined
      ? configKey('rpBoost')
      : 'data.custom.json.rpBoostMode';
  const rawValue =
    section['rpBoost'] !== undefined
      ? section['rpBoost']
      : storeModeRaw === undefined
        ? '缺省（旧世界按 append）'
        : storeModeRaw;
  return { mode, itemKey, rawValue, reason: reasons.join('；') };
}

/* ── 顶层键处理器 ──────────────────────────────────────────────── */

const mapPreset: TopKeyHandler = (ctx) => {
  const raw = ctx.section['preset'];
  const mapped = normalizePreset(raw);
  const reasons: string[] = [];
  if (mapped !== raw) reasons.push(`未知预设 ${JSON.stringify(raw)}：按 custom 映射`);
  if (!ctx.presetSupported) {
    reasons.push(`非默认包不套预设矩阵：保存后仍按 custom 生效（矩阵只属于 ${DEFAULT_PACK_ID}）`);
  }
  return [
    panelEntry({
      key: configKey('preset'),
      raw,
      panelKey: 'preset',
      mapped,
      ...(reasons.length === 0 ? {} : { reason: reasons.join('；') }),
    }),
  ];
};

const mapRpBoost: TopKeyHandler = (ctx) => {
  if (ctx.section['rpBoost'] === undefined) return [];
  return boostEntry(ctx.boost);
};

const mapCustomPrompt: TopKeyHandler = (ctx) => {
  if (ctx.section['customPrompt'] === undefined) return [];
  return promptEntry(ctx);
};

function boostEntry(boost: BoostResolution): readonly MappingEntry[] {
  if (boost.mode === null || boost.itemKey === undefined) return [];
  return [
    panelEntry({
      key: boost.itemKey,
      raw: boost.rawValue,
      panelKey: 'rpBoost',
      mapped: boost.mode,
      ...(boost.reason === undefined ? {} : { reason: boost.reason }),
    }),
  ];
}

function promptEntry(ctx: MappingContext): readonly MappingEntry[] {
  const prompt = ctx.prompt;
  if (prompt.text === null) return [];
  const reasons: string[] = [];
  if (prompt.truncated) {
    reasons.push(`超过 ${MAX_CUSTOM_PROMPT_CHARS} 字：只导入前 ${MAX_CUSTOM_PROMPT_CHARS} 字`);
  }
  if (prompt.source === 'store' && typeof ctx.section['customPrompt'] === 'string') {
    reasons.push('养成台的提示词优先于配置里的文字（旧世界同口径）');
  }
  return [
    panelEntry({
      key:
        prompt.source === 'store'
          ? 'data.custom.json.customPrompt'
          : configKey('customPrompt'),
      raw: prompt.truncated
        ? `文本 ${prompt.rawLength} 字（已截断到 ${MAX_CUSTOM_PROMPT_CHARS} 字）`
        : prompt.text,
      panelKey: 'customPrompt',
      mapped: prompt.text,
      ...(reasons.length === 0 ? {} : { reason: reasons.join('；') }),
    }),
  ];
}

const mapBooleanCompat =
  (key: 'compactTools' | 'migrateLegacyData'): TopKeyHandler =>
  (ctx) => {
    const raw = ctx.section[key];
    if (raw === undefined) return [];
    if (typeof raw !== 'boolean') {
      return [skipEntry(configKey(key), raw, '不是布尔值：忽略')];
    }
    return [
      panelEntry({
        key: configKey(key),
        raw,
        panelKey: key,
        mapped: raw,
        ...(key === 'migrateLegacyData'
          ? { reason: '只记录选择：一次性导入已取代旧的根目录迁移，新壳不自动执行' }
          : {}),
      }),
    ];
  };

const mapModules: TopKeyHandler = (ctx) => {
  const raw = ctx.section['modules'];
  if (raw === undefined) {
    ctx.notes.push('旧配置没有 modules 段：不写模块开关，由新包默认值与预设决定。');
    return [];
  }
  if (!isRecord(raw)) {
    return [skipEntry(configKey('modules'), raw, '不是对象：忽略')];
  }
  const out: MappingEntry[] = [];
  const missing: string[] = [];
  for (const id of MODULE_IDS) {
    const value = raw[id];
    if (value === undefined) {
      missing.push(id);
      continue;
    }
    if (typeof value !== 'boolean') {
      out.push(skipEntry(configKey(`modules.${id}`), value, '不是布尔值：忽略'));
      continue;
    }
    out.push(moduleEntry(id, value));
    ctx.moduleSwitches[moduleEnabledKey(id)] = value;
  }
  // 旧世界认识的模块表之外还有键：列出来，不静默丢弃。
  for (const [key, value] of Object.entries(raw)) {
    if ((MODULE_IDS as readonly string[]).includes(key)) continue;
    out.push(skipEntry(configKey(`modules.${key}`), value, '未知模块 id：不导入'));
  }
  if (missing.length > 0) {
    ctx.notes.push(
      `旧配置缺少 ${missing.length} 个模块开关（${missing.join('、')}）：不写，由新包默认值与预设决定。`,
    );
  }
  return out;
};

const mapEnabled: TopKeyHandler = (ctx) => {
  const raw = ctx.section['enabled'];
  if (raw === undefined) return [];
  return [
    skipEntry(
      configKey('enabled'),
      raw,
      `总开关由宿主管理：新世界的启用位是 worlds.${ctx.packId}.enabled`,
    ),
  ];
};

const nestedHandler =
  (name: (typeof NESTED_CONFIG_SECTIONS)[number]): TopKeyHandler =>
  (ctx) => {
    const value = ctx.section[name];
    if (value === undefined) return [];
    return [
      skipEntry(configKey(name), value, '旧模块细项配置：新壳从 Playbook 包读取，不导入'),
    ];
  };

/**
 * 唯一的分派表：section 的每个顶层键都从这里查处理器，未知键走默认。
 * custom.json 用伪键并入同一张表，不再另开一条 if 支路。
 */
const TOP_KEY_HANDLERS: Readonly<Record<string, TopKeyHandler>> = {
  enabled: mapEnabled,
  preset: mapPreset,
  rpBoost: mapRpBoost,
  customPrompt: mapCustomPrompt,
  compactTools: mapBooleanCompat('compactTools'),
  migrateLegacyData: mapBooleanCompat('migrateLegacyData'),
  modules: mapModules,
  ...Object.fromEntries(NESTED_CONFIG_SECTIONS.map((name) => [name, nestedHandler(name)])),
  [CUSTOM_STORE_KEY]: (ctx) => [
    ...(ctx.section['rpBoost'] === undefined ? boostEntry(ctx.boost) : []),
    ...(ctx.section['customPrompt'] === undefined ? promptEntry(ctx) : []),
  ],
};

function unknownConfigEntry(key: string, value: unknown): MappingEntry {
  return skipEntry(configKey(key), value, '未知旧配置项：不导入');
}

/* ── 入口 ──────────────────────────────────────────────────────── */

export function buildLegacyPlan(input: LegacyMappingInput): LegacyPlanResult {
  const { source } = input;
  const section = source.section;
  const { ledger, packId } = input;
  const presetSupported = packId === DEFAULT_PACK_ID;

  /* 文件：分类、解析、摘要、覆盖。 */
  const files: PlannedFile[] = [];
  const skippedFiles: LegacySkippedFile[] = [];
  const parsed = new Map<string, unknown>();
  for (const entry of source.entries) {
    const rule = DATA_FILE_RULES[entry.name];
    if (rule === undefined) {
      skippedFiles.push({
        name: entry.name,
        origin: entry.origin,
        bytes: entry.bytes.length,
        reason: '未知旧档文件：不导入（原文件不动）',
      });
      continue;
    }
    if (rule.action === 'skip') {
      skippedFiles.push({
        name: entry.name,
        origin: entry.origin,
        bytes: entry.bytes.length,
        reason: rule.reason,
      });
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(entry.bytes.toString('utf8')) as unknown;
    } catch (error) {
      return {
        ok: false,
        error: `旧档文件损坏：${entry.name} 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）：不导入，不写任何文件`,
      };
    }
    parsed.set(entry.name, value);
    files.push({
      name: entry.name,
      origin: entry.origin,
      bytes: entry.bytes.length,
      sha256: entry.sha256,
      summary: summarizeJson(value),
      content: entry.bytes,
    });
  }
  for (const entry of source.nonFileEntries) {
    skippedFiles.push({
      name: entry.name,
      origin: entry.origin,
      bytes: 0,
      reason: entry.reason,
    });
  }

  const overwrites: LegacyOverwrite[] = [];
  for (const file of files) {
    const existing = input.readImported(file.name);
    if (existing === null) continue;
    overwrites.push({
      name: file.name,
      bytes: existing.length,
      sameContent: existing.equals(file.content),
    });
  }

  /* 映射上下文：提示词与语感先算一次，处理器共用。 */
  const rawCustom = parsed.get('custom.json');
  const customFilePresent = rawCustom !== undefined;
  const customStore = isRecord(rawCustom) ? rawCustom : undefined;
  const notes: string[] = [];
  if (customFilePresent && customStore === undefined) {
    notes.push('custom.json 不是对象：忽略其中的提示词与 rpBoostMode。');
  }
  const prompt = resolvePrompt(section, customStore);
  const boost = resolveBoost({ section, prompt, customStore, customFilePresent });
  if (customStore !== undefined) {
    const storeMode = customStore['rpBoostMode'];
    if (storeMode === undefined) {
      notes.push('custom.json 没有 rpBoostMode：按旧世界默认 append 处理。');
    } else if (storeMode !== 'append' && storeMode !== 'replace' && storeMode !== 'off') {
      notes.push(`custom.json 的 rpBoostMode=${JSON.stringify(storeMode)} 无法识别：按 append 处理。`);
    }
  }
  if (prompt.truncated) {
    notes.push(
      `自定义提示词超过 ${MAX_CUSTOM_PROMPT_CHARS} 字：预览只给长度，导入时只取前 ${MAX_CUSTOM_PROMPT_CHARS} 字。`,
    );
  }
  if (section['rpBoost'] === undefined && !customFilePresent) {
    notes.push('旧配置没有 rpBoost（也没有 custom.json）：不写语感模式，保留当前值。');
  }
  if (prompt.text === null) notes.push('旧档没有自定义提示词：不写，保留当前值。');
  if (section['preset'] === undefined) notes.push('旧配置没有 preset：不写新预设，保留当前值。');
  if (!presetSupported) {
    notes.push(`非默认包 ${packId}：不套预设矩阵，模块按独立开关与包默认值判定。`);
  }
  if (source.configPresent && !source.sectionPresent) {
    notes.push(
      `旧配置存在，但没有 worlds.${LEGACY_WORLD_ID} 段：只导入旧档文件，不写配置映射。`,
    );
  }
  for (const location of source.unreadLocations) {
    if (!location.present) continue;
    notes.push(`不读 ${location.path}：${location.reason}`);
  }
  const rootFiles = files.filter((file) => file.origin !== input.source.legacyDataDir);
  if (rootFiles.length > 0) {
    notes.push(
      `数据目录根上的旧白名单文件也读入：${rootFiles.map((file) => file.name).join('、')}` +
        `（${source.legacyDataDir}/ 有同名文件时以它为准）。`,
    );
  }
  if (overwrites.length > 0) {
    notes.push(
      `导入目录已有 ${overwrites.length} 个同名副本：确认导入会覆盖${overwrites.every((item) => item.sameContent) ? '（内容都相同）' : ''}，回滚可恢复。`,
    );
  }

  const ctx: MappingContext = {
    section,
    packId,
    presetSupported,
    prompt,
    boost,
    notes,
    moduleSwitches: {},
  };

  /* 一次分派：section 顶层键 + custom.json 伪键。 */
  const configItems: LegacyConfigItem[] = [];
  const panel: Record<string, unknown> = {};
  const units = [
    ...Object.keys(section),
    ...(customStore === undefined ? [] : [CUSTOM_STORE_KEY]),
  ];
  for (const unit of units) {
    const handler = Object.hasOwn(TOP_KEY_HANDLERS, unit)
      ? TOP_KEY_HANDLERS[unit]
      : (c: MappingContext) => [unknownConfigEntry(unit, c.section[unit])];
    for (const entry of handler(ctx)) {
      configItems.push(entry.item);
      if (entry.panel !== undefined) panel[entry.panel.key] = entry.panel.value;
      if (entry.module !== undefined) ctx.moduleSwitches[entry.module.key] = entry.module.enabled;
    }
  }
  const moduleSwitches = ctx.moduleSwitches;

  if (Object.keys(panel).length === 0 && Object.keys(moduleSwitches).length === 0 && files.length === 0) {
    const skipped = configItems.filter((item) => item.action === 'skip').map((item) => item.key);
    const sectionHint =
      source.configPresent && !source.sectionPresent
        ? `旧配置存在，但没有 worlds.${LEGACY_WORLD_ID} 段；`
        : '';
    return {
      ok: false,
      error:
        `没有可导入的内容：${sectionHint}旧配置里没有可映射的项` +
        (skipped.length === 0
          ? ''
          : `（${skipped.length} 项不导入：${skipped.slice(0, 6).join('、')}${skipped.length > 6 ? '…' : ''}）`) +
        '，旧档目录里也没有可导入的文件',
    };
  }

  /* 冲突：新设置里已有值且与将写入的值不同。 */
  ledger.refresh(input.now);
  const ledgerError = ledger.error();
  if (ledgerError !== undefined) return { ok: false, error: ledgerError };
  const currentPanel = ledger.panelValues(packId);
  const conflicts: LegacyConflict[] = [];
  for (const [key, value] of Object.entries(panel)) {
    if (!Object.hasOwn(currentPanel, key)) continue;
    if (stableJson(currentPanel[key]) === stableJson(value)) continue;
    conflicts.push({ target: `panel.${key}`, current: currentPanel[key], incoming: value });
  }
  for (const [key, enabled] of Object.entries(moduleSwitches)) {
    const current = ledger.moduleSetting(packId, key);
    if (current === undefined || current === enabled) continue;
    conflicts.push({ target: `modules.${key}`, current, incoming: enabled });
  }
  const conflictOf = new Map(conflicts.map((item) => [item.target, item]));
  const items = configItems.map((item) => {
    const conflict = item.target === undefined ? undefined : conflictOf.get(item.target);
    return conflict === undefined
      ? item
      : { ...item, conflict: { current: conflict.current, incoming: conflict.incoming } };
  });

  /* 模块选择：导入前/后的有效值（显式关闭优先于矩阵）。 */
  const presetBefore =
    presetSupported && isPresetName(currentPanel['preset']) ? currentPanel['preset'] : 'custom';
  const rawAfter = panel['preset'];
  const presetAfter: PresetName = !presetSupported
    ? 'custom'
    : isPresetName(rawAfter)
      ? rawAfter
      : presetBefore;
  const explicitBefore: Record<string, boolean> = {};
  for (const [panelKey, enabled] of Object.entries(ledger.moduleSettings(packId))) {
    const id = moduleIdOf(panelKey);
    if (id !== undefined) explicitBefore[id] = enabled;
  }
  const merged: Record<string, boolean> = { ...explicitBefore };
  for (const [key, enabled] of Object.entries(moduleSwitches)) {
    const id = moduleIdOf(key);
    if (id !== undefined) merged[id] = enabled;
  }
  const matrix = presetSupported ? PRESET_MODULES[presetAfter] : null;
  const modules: LegacyModuleSelection = {
    presetBefore,
    presetAfter,
    matrix: matrix === null ? null : [...matrix],
    explicitBefore,
    explicit: { ...moduleSwitches },
    effectiveBefore: selection(input, presetBefore, explicitBefore),
    effectiveAfter: selection(input, presetAfter, merged),
  };

  const summary =
    `将导入 ${Object.keys(panel).length} 项面板设置、${Object.keys(moduleSwitches).length} 个模块开关、` +
    `${files.length} 个旧档文件（${files.reduce((sum, file) => sum + file.bytes, 0)} 字节）；` +
    `不导入 ${skippedFiles.length} 个文件；${overwrites.length} 个副本将被覆盖；` +
    `${conflicts.length} 处与现有设置冲突。`;

  return {
    ok: true,
    plan: {
      source: {
        botDir: source.botDir,
        dataDir: source.dataDir,
        configPath: source.configPath,
        legacyDataDir: source.legacyDataDir,
        configPresent: source.configPresent,
        legacyDataDirPresent: source.legacyDataDirPresent,
        configSectionPresent: source.sectionPresent,
        unreadLocations: source.unreadLocations,
      },
      fingerprint: source.fingerprint,
      configItems: items,
      files,
      skippedFiles,
      overwrites,
      conflicts,
      modules,
      preset: presetAfter,
      rpBoost: boost.mode,
      customPrompt: prompt.text,
      notes,
      panel,
      moduleSwitches,
      summary,
    },
  };
}

/** 有效模块选择：显式值 → 预设矩阵（非 custom）/ 包默认（custom）→ 启用。
 *  零工具的豁免模块与壳共用同一判据，不在这里另判一次。 */
function selection(
  input: LegacyMappingInput,
  preset: PresetName,
  explicit: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const exempt = new Set(input.exemptModuleIds ?? []);
  return {
    ...selectModules(
      preset,
      (id: string) => explicit[id],
      (id: string) => input.moduleDefaults.get(moduleEnabledKey(id)),
      input.moduleIds,
      (id: string) => exempt.has(id),
    ),
  };
}
