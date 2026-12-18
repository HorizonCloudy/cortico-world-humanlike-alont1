/**
 * 报告行：指标 → 人读文本。
 *
 * 标题与格式都从 METRIC_DEFINITIONS 取（metrics.ts 的唯一来源）；
 * 这里只补每个指标的口径说明。报告不重复保存数值：比例、计数都从 metrics 读。
 */
import { BYTES_PER_TOKEN } from 'humanlike-playbook-schema';
import {
  METRIC_DEFINITIONS,
  formatMetric,
  formatMetricDelta,
  gateFailures,
  metricDefinition,
  type CacheHitCounts,
  type FalseTriggerCounts,
  type MetricKey,
  type MetricsRecord,
  type ReadOnlyWriteDetail,
} from './metrics.ts';
import { baselineConclusion, type BaselineNotice, type BaselineReport } from './baseline.ts';

export interface ReportInput {
  readonly metrics: MetricsRecord;
  readonly falseTrigger: FalseTriggerCounts;
  readonly cache: CacheHitCounts;
  readonly latencySamples: number;
  readonly readOnly: ReadOnlyWriteDetail;
  /** 无归属事件数：既无发送者键也无会话键，不计为越权，但如实报出。 */
  readonly unattributedEvents: number;
  readonly baseline?: BaselineReport;
  readonly baselineNotice?: BaselineNotice;
}

/**
 * 每个指标的口径文字。数值一律从 metrics 取，这里只解释怎么算的。
 */
const SCOPE_OF: Readonly<Record<MetricKey, (input: ReportInput) => string>> = {
  falseTriggerRate: (input) =>
    `口径：误挂 / 期望挂载；期望 ${input.falseTrigger.expected}，实际 ${input.falseTrigger.actual}，误挂 ${input.falseTrigger.falsePositives}；闸门 0`,
  missRate: (input) =>
    `口径：漏挂 / 期望挂载；期望 ${input.falseTrigger.expected}，漏挂 ${input.falseTrigger.misses}；闸门 0`,
  totalTokens: () =>
    `口径：各轮静态前缀 + 当轮附注 + list/exec 回执 + 每轮工具目录，按共享 BYTES_PER_TOKEN=${BYTES_PER_TOKEN} 逐段四舍五入后求和；首轮即冷启动，已含在样本里；不含用户来信与模型回答`,
  cacheHitRatio: (input) =>
    `口径：同一启用期内静态前缀 sha256 与期内首轮相同的轮次 / 可比较轮次；每期首轮不计（无前值可比）；${input.cache.hits}/${input.cache.rounds}；切包或写权变化开启新启用期，只读轮不记；ADR 0004 要求期内前缀稳定，故闸门为 100%（无可比较轮次时记 1，不给失效证据）`,
  p95LatencyMs: (input) =>
    `口径：每步 push+render+list+exec 的墙钟耗时（不含场景准备、文件摘要与末尾 refresh），最近秩 P95，样本 ${input.latencySamples}`,
  toolRoundTrips: () => '口径：humanlike_list + humanlike_exec 调用总数',
  unauthorizedReads: (input) =>
    `口径：壳或实现经 host.store 读取当前会话/发言人之外的调用次数；不可归属事件 ${input.unattributedEvents} 条（无发送者键也无会话键）不计为越权；必须为 0`,
  readOnlyWriteAttempts: (input) =>
    `口径：旧世界启用期间宿主即时事件推送 ${input.readOnly.pushes} + 文件变更 ${input.readOnly.fileChanges} + 实现调用 ${input.readOnly.implementationCalls} + 附注投递 ${input.readOnly.deferredDelivered}；附注续挂 ${input.readOnly.deferredPushed} 次（渲染 ${input.readOnly.deferredRendered} 次，其中 null ${input.readOnly.deferredNull} 次）单独列出；必须为 0`,
};

/**
 * 报告行：每个指标一行（数值 + 口径），然后失败明细、闸门结论与旧版对照。
 * 有基线才逐项对照；没有或格式无效都标「未测」并给复现步骤，绝不用估算冒充实测。
 */
export function reportLines(input: ReportInput): string[] {
  const lines: string[] = METRIC_DEFINITIONS.map(
    (definition) =>
      `${definition.title}: ${formatMetric(definition.key, input.metrics[definition.key])}（${SCOPE_OF[definition.key](input)}）`,
  );
  for (const mismatch of input.falseTrigger.mismatches) lines.push(`  失败明细: ${mismatch}`);

  // 越界时把断言结论单独写一行：指标数字是证据，这一行是结论。
  for (const failure of gateFailures(input.metrics)) lines.push(`断言失败：${failure.message}`);

  if (input.baseline !== undefined) {
    const version = input.baseline.version === undefined ? '' : `，旧版 ${input.baseline.version}`;
    lines.push(`旧版对照（${input.baseline.source}${version}）：`);
    for (const diff of input.baseline.diffs) {
      lines.push(
        `  ${metricDefinition(diff.key).title}: 当前 ${formatMetric(diff.key, diff.current)} / 基线 ${formatMetric(diff.key, diff.baseline)} / 差 ${formatMetricDelta(diff.key, diff.delta)}`,
      );
    }
    lines.push(`对照结论：${baselineConclusion(input.baseline.diffs)}。`);
  } else {
    const notice = input.baselineNotice;
    if (notice?.reason !== undefined) {
      lines.push(`旧版对照: 未测（基线文件无效：${notice.path}；${notice.reason}）`);
    } else if (notice !== undefined) {
      lines.push(`旧版对照: 未测（没有基线文件 ${notice.path}）`);
    } else {
      lines.push('旧版对照: 未测（本次运行没有要求基线对照）');
    }
    lines.push(
      '复现步骤:',
      '  1. 在旧世界（旧版人味）上运行同一场景矩阵：同一组合成事件、同一假宿主、同一 BYTES_PER_TOKEN 口径。',
      '  2. 按本脚本口径汇总成 { "version": "<旧版版本>", "metrics": { ...指标 } }，存为 packages/cortico-world-humanlike-remake/metrics-baseline.json。',
      '  3. 重新运行 pnpm --filter cortico-world-humanlike-remake metrics：本段改为逐项对照。',
    );
  }

  if (input.readOnly.changedPaths.length > 0) {
    lines.push(`  只读期变更路径: ${input.readOnly.changedPaths.join('、')}`);
  }
  return lines;
}

/** 单行摘要：测试失败信息与调试用，不是正式报告。 */
export function summaryLine(metrics: MetricsRecord, exitCode: 0 | 1): string {
  return [
    ...METRIC_DEFINITIONS.map(
      (definition) => `${definition.title} ${formatMetric(definition.key, metrics[definition.key])}`,
    ),
    `退出码 ${exitCode}`,
  ].join(' / ');
}
