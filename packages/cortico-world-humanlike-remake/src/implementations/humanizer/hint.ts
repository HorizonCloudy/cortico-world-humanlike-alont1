/**
 * 口风统计与一行校准：把一条自己的回复折进档案，按权重挑出最明显的毛病。
 *
 * - 只看表层统计，不调模型、不联网；
 * - 提示只读当前谈话的档案，不借别的会话；
 * - 一行：压掉换行，再按预算截断。
 */
import { compareCodePoints } from 'humanlike-playbook-schema';
import { clamp, clampBudgetValue, clampText } from '../shared.ts';
import {
  HUMANIZER_DEFAULT_BUDGET,
  HUMANIZER_MAX_BUDGET,
  HUMANIZER_MAX_TELLS,
  HUMANIZER_MAX_TELLS_MAX,
  HUMANIZER_MAX_TELLS_MIN,
  HUMANIZER_MIN_BUDGET,
  HUMANIZER_MIN_SAMPLES,
  HUMANIZER_MIN_SAMPLES_MAX,
  HUMANIZER_MIN_SAMPLES_MIN,
  HUMANIZER_MODEL_NAMES,
  TELL_COUNT_CAP,
  profileFresh,
  profileDataScopeOf,
  profileKeyOf,
  retentionDaysOf,
  trimProfiles,
  type HumanizerData,
  type HumanizerProfile,
} from './archive.ts';
import { decideEntry, legacyEntryScopeOf, type ModuleScope } from '../scope-bridge.ts';
import { TELLS, analyzeText, type TellKey } from './tells.ts';

/** 多少条命中算「这一类已经很明显」：观测值封顶用的满额。 */
const OBSERVATION_FULL_HITS = 2;
/** 权重更新的学习率：与旧变体的 EMA 同一口径。 */
const ALPHA = 0.15;
/** 没有旧权重时的 EMA 初值。 */
const WEIGHT_SEED = 0.15;
/** 权重达到它才进一行校准。 */
const HINT_WEIGHT_THRESHOLD = 0.25;
/** 面板摘要里列高频特征的权重下界。 */
const SUMMARY_WEIGHT_THRESHOLD = 0.2;

export interface FoldInput {
  readonly conversation: string;
  readonly family: string;
  readonly label: string;
  readonly model: string;
  readonly text: string;
  readonly at: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** 整数夹取：非数字用 fallback；数字夹到 [min,max]。上下限由调用方给常量。 */
function intIn(value: unknown, min: number, max: number, fallback: number): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return clamp(raw, min, max);
}

/**
 * 把一条自己发出的回复折进档案：累计计数，用 EMA 更新权重。
 * 太短（不足 2 字）的回复不采样；返回更新后的档案或 undefined。
 */
export function foldOutput(data: HumanizerData, input: FoldInput): HumanizerProfile | undefined {
  const analysis = analyzeText(input.text);
  if (analysis.chars < 2) return undefined;
  const key = profileKeyOf(input.conversation, input.family);
  const previous = data.profiles[key];
  const tells: Partial<Record<TellKey, number>> = { ...(previous?.tells ?? {}) };
  const weights: Partial<Record<TellKey, number>> = { ...(previous?.weights ?? {}) };
  const hits = new Map(analysis.tells.map((hit) => [hit.key, hit.count] as const));
  for (const tell of TELLS) {
    const seen = hits.get(tell.key) ?? 0;
    const total = (tells[tell.key] ?? 0) + seen;
    // 零次命中不落键：档案只记出现过的特征，避免每个档案都带 16 个 0。
    if (total > 0) tells[tell.key] = Math.min(TELL_COUNT_CAP, total);
    const observed = Math.min(1, seen / OBSERVATION_FULL_HITS);
    const base = weights[tell.key];
    if (base === undefined && observed === 0) continue;
    weights[tell.key] = round2(
      clamp((base ?? WEIGHT_SEED) * (1 - ALPHA) + observed * ALPHA, 0, 1),
    );
  }
  const modelNames =
    input.model === ''
      ? (previous?.modelNames ?? [])
      : [input.model, ...(previous?.modelNames ?? []).filter((name) => name !== input.model)].slice(
          0,
          HUMANIZER_MODEL_NAMES,
        );
  const profile: HumanizerProfile = {
    conversation: input.conversation,
    // 新档案直接写五词轴；认不出的谈话键只留 session，不猜群或人。
    ...(() => {
      const { pack: _pack, ...axes } = legacyEntryScopeOf('validation', {
        channel: input.conversation,
      });
      return Object.keys(axes).length === 0 ? {} : { scope: axes };
    })(),
    family: input.family,
    label: input.label,
    modelNames,
    samples: (previous?.samples ?? 0) + 1,
    chars: (previous?.chars ?? 0) + analysis.chars,
    tells,
    weights,
    at: input.at,
  };
  data.profiles[key] = profile;
  trimProfiles(data.profiles);
  return data.profiles[key];
}

/** 一行提示最多列几条的夹取：面板值与实现共用。 */
export function maxTellsOf(value: unknown): number {
  return intIn(value, HUMANIZER_MAX_TELLS_MIN, HUMANIZER_MAX_TELLS_MAX, HUMANIZER_MAX_TELLS);
}

/** 最少样本数的夹取。 */
export function minSamplesOf(value: unknown): number {
  return intIn(value, HUMANIZER_MIN_SAMPLES_MIN, HUMANIZER_MIN_SAMPLES_MAX, HUMANIZER_MIN_SAMPLES);
}

/** 提示预算的夹取（面板范围 40–240）。 */
export function budgetOf(value: unknown): number {
  return clampBudgetValue(value, HUMANIZER_MIN_BUDGET, HUMANIZER_MAX_BUDGET, HUMANIZER_DEFAULT_BUDGET);
}

/** 由权重生成一行校准；没有明显毛病时返回空串。 */
export function buildHint(profile: HumanizerProfile, maxTells: number): string {
  const limit = maxTellsOf(maxTells);
  const picked = TELLS.map((tell) => ({ tell, weight: profile.weights[tell.key] ?? 0 }))
    .filter((item) => item.weight >= HINT_WEIGHT_THRESHOLD)
    .sort((a, b) => b.weight - a.weight || compareCodePoints(a.tell.key, b.tell.key))
    .slice(0, limit);
  if (picked.length === 0) return '';
  return `少用${picked.map((item) => item.tell.label).join('、')}，按人话直接说。`;
}

/** 一行校准的全部可调项：由面板值收成一份，不逐个传五个参数。 */
export interface HintSettings {
  readonly retentionDays: number;
  readonly minSamples: number;
  readonly maxTells: number;
  readonly budget: number;
}

export interface HintInput {
  readonly now: number;
  readonly settings: HintSettings;
  /** 当轮作用域：给了就只在该档案可读时提示（读、写、删同一判定）。 */
  readonly scope?: ModuleScope;
}

/** 面板原始值：四项都可能是 undefined 或脏值，由这里一次性归一。 */
export interface HintSettingsValues {
  readonly retentionDays: unknown;
  readonly minSamples: unknown;
  readonly maxTells: unknown;
  readonly budget: unknown;
}

/** 四个面板值 → 一份归一后的设置；调用方不再逐个夹取。 */
export function hintSettingsOf(values: HintSettingsValues): HintSettings {
  return {
    retentionDays: retentionDaysOf(values.retentionDays),
    minSamples: minSamplesOf(values.minSamples),
    maxTells: maxTellsOf(values.maxTells),
    budget: budgetOf(values.budget),
  };
}

/**
 * 当前谈话、当前模型家族的一行校准。
 * 没有档案、样本不足、超出保留期或没有明显毛病时返回 undefined（不投空话）。
 */
export function hintFor(
  data: HumanizerData,
  conversation: string,
  family: string,
  input: HintInput,
): string | undefined {
  const profile = data.profiles[profileKeyOf(conversation, family)];
  if (profile === undefined) return undefined;
  if (
    input.scope !== undefined &&
    !decideEntry(input.scope, profileDataScopeOf(profile, input.scope.pack), 'read').allowed
  ) {
    return undefined;
  }
  const settings = input.settings;
  if (!profileFresh(profile, input.now, retentionDaysOf(settings.retentionDays))) return undefined;
  if (profile.samples < minSamplesOf(settings.minSamples)) return undefined;
  const hint = buildHint(profile, settings.maxTells);
  if (hint === '') return undefined;
  // 一行：压掉换行，再按预算截断（提示永远只有一行）。
  return clampText(hint, Math.max(1, Math.floor(settings.budget)));
}

/** 面板/诊断用的可读摘要（不进提示词）。 */
export function profileSummary(profile: HumanizerProfile): string {
  const top = TELLS.map((tell) => ({ label: tell.label, weight: profile.weights[tell.key] ?? 0 }))
    .filter((item) => item.weight >= SUMMARY_WEIGHT_THRESHOLD)
    .sort((a, b) => b.weight - a.weight || compareCodePoints(a.label, b.label))
    .slice(0, 5)
    .map((item) => `${item.label}(${item.weight})`);
  return `${profile.label} · ${profile.conversation}：${profile.samples} 条 / ${profile.chars} 字${
    top.length === 0 ? '' : `；高频：${top.join('、')}`
  }`;
}
