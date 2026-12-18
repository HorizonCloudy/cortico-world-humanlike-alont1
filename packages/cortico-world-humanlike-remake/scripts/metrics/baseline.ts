/**
 * 旧版基线：文件形状、解析与逐项差值。
 *
 * 基线只作对照，不进闸门：退出码只看当前指标的闸门（见 metrics.ts）。
 * 格式无效与文件不存在是两件事，报告里必须分开说。
 */
import {
  METRIC_DEFINITIONS,
  type MetricKey,
  type MetricsRecord,
} from './metrics.ts';

/** 基线文件的形状：版本可选，七个指标必须齐全。 */
export interface BaselineFile {
  readonly version?: string;
  readonly metrics: MetricsRecord;
}

/** 解析结果带原因：格式无效时报告写原因，不再说成「没有基线文件」。 */
export type BaselineParse =
  | { readonly ok: true; readonly baseline: BaselineFile }
  | { readonly ok: false; readonly reason: string };

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * 基线文件：`{ version?: string, metrics: { ...指标 } }`。
 * 任一项缺失、非数字或为负都整份判无效：不拿半份基线对照。
 */
export function parseBaseline(value: unknown): BaselineParse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: '基线必须是对象' };
  }
  const record = value as Record<string, unknown>;
  const raw = record['metrics'];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'metrics 必须是对象' };
  }
  const metrics = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const { key } of METRIC_DEFINITIONS) {
    const item = metrics[key];
    if (!isFiniteNonNegative(item)) {
      return { ok: false, reason: `指标 ${key} 缺失或不是非负有限数字` };
    }
    out[key] = item;
  }
  const version = record['version'];
  if (version !== undefined && typeof version !== 'string') {
    return { ok: false, reason: 'version 必须是字符串' };
  }
  return {
    ok: true,
    baseline: {
      ...(version === undefined ? {} : { version }),
      metrics: out as unknown as MetricsRecord,
    },
  };
}

export interface BaselineDiff {
  readonly key: MetricKey;
  readonly current: number;
  readonly baseline: number;
  readonly delta: number;
}

/** 逐项差值（当前 − 基线）；比例项与计数项同一个减法，展示时才分百分比/绝对值。 */
export function diffBaseline(current: MetricsRecord, baseline: MetricsRecord): BaselineDiff[] {
  return METRIC_DEFINITIONS.map(({ key }) => ({
    key,
    current: current[key],
    baseline: baseline[key],
    delta: current[key] - baseline[key],
  }));
}

/** 缓存命中越高越好，其余指标越低越好。 */
export function isWorse(key: MetricKey, delta: number): boolean {
  return key === 'cacheHitRatio' ? delta < 0 : delta > 0;
}

/** 对照结论：差异几项、其中变差几项；同时写清基线不影响退出码。 */
export function baselineConclusion(diffs: readonly BaselineDiff[]): string {
  const changed = diffs.filter((diff) => diff.delta !== 0);
  if (changed.length === 0) return '与基线一致；基线只作参考，不改变退出码';
  const worse = changed.filter((diff) => isWorse(diff.key, diff.delta));
  return `差异 ${changed.length} 项，其中变差 ${worse.length} 项；基线只作参考，不改变退出码`;
}

/** 已加载的基线对照：来源路径、可选旧版版本号与逐项差值。 */
export interface BaselineReport {
  readonly source: string;
  readonly version?: string;
  readonly diffs: readonly BaselineDiff[];
}

/** 没有基线或基线无效时的报告提示：路径必有，原因只在无效时给。 */
export interface BaselineNotice {
  readonly path: string;
  readonly reason?: string;
}
