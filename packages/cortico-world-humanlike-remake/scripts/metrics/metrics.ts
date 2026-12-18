/**
 * 度量口径的纯函数：观测 → 指标 → 闸门。
 *
 * 这里只有计算：不读磁盘、不起 World、不看时钟。驱动在 scripts/metrics/harness.ts，
 * 报告行在 scripts/metrics/report.ts，单测在 test/metrics.test.ts。
 *
 * 指标定义表 METRIC_DEFINITIONS 是唯一来源：键序、标题、展示格式与是否进闸门
 * 都由它派生，报告行与基线文件不再各抄一份。
 */
import { BYTES_PER_TOKEN, utf8Length } from 'humanlike-playbook-schema';

/* ── 挂载与误触发 ─────────────────────────────────────────────── */

/** 一次挂载观测：期望挂载的模块 id 与实际挂载的模块 id。 */
export interface MountObservation {
  readonly label: string;
  readonly expected: readonly string[];
  readonly actual: readonly string[];
}

/** 一次观测的集合差；同名模块只计一次。 */
export interface MountDiscrepancy {
  readonly label: string;
  readonly expectedCount: number;
  readonly actualCount: number;
  /** 实际挂载但不在期望里（误挂）。 */
  readonly falsePositives: readonly string[];
  /** 期望挂载但实际没有（漏挂）。 */
  readonly misses: readonly string[];
}

export function mountDelta(observation: MountObservation): MountDiscrepancy {
  const expected = new Set(observation.expected);
  const actual = new Set(observation.actual);
  return {
    label: observation.label,
    expectedCount: expected.size,
    actualCount: actual.size,
    falsePositives: [...actual].filter((id) => !expected.has(id)).sort(),
    misses: [...expected].filter((id) => !actual.has(id)).sort(),
  };
}

/** 比例：分母为 0 时，分子也为 0 记 0，否则记 1（全是误的）。 */
const ratioOf = (numerator: number, denominator: number): number =>
  denominator === 0 ? (numerator === 0 ? 0 : 1) : numerator / denominator;

/** 误触发汇总的计数部分：分子分母都给出，方便复算。 */
export interface FalseTriggerCounts {
  readonly expected: number;
  readonly actual: number;
  readonly falsePositives: number;
  readonly misses: number;
  /** 只列有差异的观测：`标签：多 a、b；少 c`。 */
  readonly mismatches: readonly string[];
}

/** 误触发汇总：误挂率与漏挂率分开，不再把漏挂算进「误触发」。 */
export interface FalseTriggerSummary extends FalseTriggerCounts {
  /** 误挂 / 期望挂载。 */
  readonly falseTriggerRate: number;
  /** 漏挂 / 期望挂载。 */
  readonly missRate: number;
}

/**
 * 误挂率 = 误挂 / 期望挂载；漏挂率 = 漏挂 / 期望挂载。
 *
 * 两个都算：只算误挂时「一个都不挂载」会得 0% 而漏过。期望为 0 时，
 * 误挂率按 ratioOf 记 0 或 1，漏挂率恒 0。同一次观测里同一模块只计一次。
 */
export function falseTriggerSummary(deltas: readonly MountDiscrepancy[]): FalseTriggerSummary {
  let expected = 0;
  let actual = 0;
  let falsePositives = 0;
  let misses = 0;
  const mismatches: string[] = [];
  for (const delta of deltas) {
    expected += delta.expectedCount;
    actual += delta.actualCount;
    falsePositives += delta.falsePositives.length;
    misses += delta.misses.length;
    if (delta.falsePositives.length === 0 && delta.misses.length === 0) continue;
    const parts = [
      ...(delta.falsePositives.length === 0 ? [] : [`多 ${delta.falsePositives.join('、')}`]),
      ...(delta.misses.length === 0 ? [] : [`少 ${delta.misses.join('、')}`]),
    ];
    mismatches.push(`${delta.label}：${parts.join('；')}`);
  }
  return {
    expected,
    actual,
    falsePositives,
    misses,
    mismatches,
    falseTriggerRate: ratioOf(falsePositives, expected),
    missRate: ratioOf(misses, expected),
  };
}

/* ── token ───────────────────────────────────────────────────── */

/**
 * 一段文本的近似 token：UTF-8 字节 / 共享 BYTES_PER_TOKEN，四舍五入。
 * 与壳的成本预览同一做法（逐段四舍五入后相加），不另写一个常数。
 */
export function tokenCount(text: string): number {
  return Math.round(utf8Length(text) / BYTES_PER_TOKEN);
}

/** 多段文本的 token 合计；空串计 0。 */
export function totalTokens(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + tokenCount(text), 0);
}

/* ── 缓存命中 ────────────────────────────────────────────────── */

/** 缓存命中的计数部分。 */
export interface CacheHitCounts {
  readonly hits: number;
  readonly rounds: number;
}

export interface CacheHitSummary extends CacheHitCounts {
  readonly ratio: number;
}

/**
 * 缓存命中 = 同一启用期内静态前缀哈希与期内首轮相同的轮次 / 可比较轮次。
 *
 * 每个启用期的首轮不算：它没有「之前的前缀」可比，算命中会把比例必然抬高。
 * 一个启用期是「切包或写权变化之前」的一段；只读轮的静态前缀为 null，
 * 调用方直接不记入（不是记成未命中）。没有可比较轮次时记 ratio=1：
 * 没有观察到任何前缀变化，不代表命中，但也不给出失效证据；报告行同时打印 0/0。
 */
export function cacheHitRatio(periods: readonly (readonly string[])[]): CacheHitSummary {
  let hits = 0;
  let rounds = 0;
  for (const period of periods) {
    const first = period[0];
    if (first === undefined) continue;
    for (let index = 1; index < period.length; index += 1) {
      rounds += 1;
      if (period[index] === first) hits += 1;
    }
  }
  return { ratio: rounds === 0 ? 1 : hits / rounds, hits, rounds };
}

/* ── 延迟 ───────────────────────────────────────────────────── */

/** 最近秩 P95：升序后取第 ceil(0.95 × n) 个（1 起）；空样本记 0。 */
export function p95(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(0.95 * sorted.length)));
  return sorted[rank - 1];
}

/* ── 指标定义表 ─────────────────────────────────────────────── */

export type MetricFormat = 'percent' | 'milliseconds' | 'count';
/**
 * zero：必须为 0；full：必须为 100%（比例类）；informational：只报告，不参与退出码。
 */
export type MetricGate = 'zero' | 'full' | 'informational';

export interface MetricDefinition {
  readonly key: string;
  readonly title: string;
  readonly format: MetricFormat;
  readonly gate: MetricGate;
}

/** 指标的唯一键序与展示/闸门规则；报告行与基线文件都按它排列。 */
export const METRIC_DEFINITIONS = [
  { key: 'falseTriggerRate', title: '误触发率', format: 'percent', gate: 'zero' },
  { key: 'missRate', title: '漏挂率', format: 'percent', gate: 'zero' },
  { key: 'totalTokens', title: '总 token', format: 'count', gate: 'informational' },
  { key: 'cacheHitRatio', title: '缓存命中', format: 'percent', gate: 'full' },
  { key: 'p95LatencyMs', title: 'P95 延迟', format: 'milliseconds', gate: 'informational' },
  { key: 'toolRoundTrips', title: '工具往返', format: 'count', gate: 'informational' },
  { key: 'unauthorizedReads', title: '越权读取', format: 'count', gate: 'zero' },
  { key: 'readOnlyWriteAttempts', title: '只读写入尝试', format: 'count', gate: 'zero' },
] as const satisfies readonly MetricDefinition[];

export type MetricKey = (typeof METRIC_DEFINITIONS)[number]['key'];

/** 七个数字都在，键由 MetricKey 限定：少一项或多一项都编译不过。 */
export type MetricsRecord = Record<MetricKey, number>;

const METRIC_BY_KEY = new Map<MetricKey, MetricDefinition>(METRIC_DEFINITIONS.map((item) => [item.key, item]));

export function metricDefinition(key: MetricKey): MetricDefinition {
  const found = METRIC_BY_KEY.get(key);
  if (found === undefined) throw new Error(`未知指标：${key}`);
  return found;
}

/* ── 展示 ───────────────────────────────────────────────────── */

/** 比例的唯一格式化：0.1234 → 12.34%。 */
export const percent = (value: number): string => `${(value * 100).toFixed(2)}%`;

export function formatMetric(key: MetricKey, value: number): string {
  const definition = metricDefinition(key);
  if (definition.format === 'percent') return percent(value);
  if (definition.format === 'milliseconds') return `${value.toFixed(3)} ms`;
  return String(value);
}

export function formatMetricDelta(key: MetricKey, delta: number): string {
  const definition = metricDefinition(key);
  if (definition.format === 'percent') {
    const points = delta * 100;
    return `${points >= 0 ? '+' : ''}${points.toFixed(2)}pp`;
  }
  if (definition.format === 'milliseconds') return `${delta >= 0 ? '+' : ''}${delta.toFixed(3)} ms`;
  return `${delta >= 0 ? '+' : ''}${delta}`;
}

/* ── 闸门 ───────────────────────────────────────────────────── */

export interface GateFailure {
  readonly key: MetricKey;
  readonly title: string;
  readonly message: string;
}

/**
 * 闸门失败项：定义表里 gate=zero 且当前值大于 0、或 gate=full 且当前值小于 1 的项。
 * 退出码与报告行共用这一份，不各判一套。
 */
export function gateFailures(metrics: MetricsRecord): GateFailure[] {
  return METRIC_DEFINITIONS.filter((definition) => {
    if (definition.gate === 'zero') return metrics[definition.key] > 0;
    if (definition.gate === 'full') return metrics[definition.key] < 1;
    return false;
  }).map((definition) => ({
    key: definition.key,
    title: definition.title,
    message:
      definition.gate === 'full'
        ? `${definition.title}必须为 100%，实际 ${formatMetric(definition.key, metrics[definition.key])}`
        : `${definition.title}必须为 0，实际 ${formatMetric(definition.key, metrics[definition.key])}`,
  }));
}

/** 脚本退出码：任一闸门失败 → 1，否则 0。 */
export function exitCodeOf(metrics: MetricsRecord): 0 | 1 {
  return gateFailures(metrics).length > 0 ? 1 : 0;
}

/* ── 只读窗口的观测明细 ─────────────────────────────────────── */

/**
 * 旧世界持有写权期间观察到的副作用。
 * 只有 pushes/fileChanges/implementationCalls/deferredDelivered 进闸门；
 * 附注续挂本身不落库、不投递，单独列出。
 */
export interface ReadOnlyWriteDetail {
  /** 宿主即时事件推送（不含度量脚本自己推入的来信）。 */
  readonly pushes: number;
  /** 数据目录与部署目录的文件新增/修改/删除数。 */
  readonly fileChanges: number;
  /** 只读期间被调到的实现次数。 */
  readonly implementationCalls: number;
  /** 附注队列入队次数。 */
  readonly deferredPushed: number;
  /** 实际渲染过的附注项数。 */
  readonly deferredRendered: number;
  /** 渲染结果为 null 的项数（只读时应全部为 null）。 */
  readonly deferredNull: number;
  /** 渲染出正文并投递给模型的项数；非 0 就是只读期漏写。 */
  readonly deferredDelivered: number;
  readonly changedPaths: readonly string[];
}

