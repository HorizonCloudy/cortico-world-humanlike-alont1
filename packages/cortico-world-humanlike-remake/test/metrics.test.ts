/**
 * 度量口径的纯函数单测，外加度量驱动的集成用例：
 * - 完整场景矩阵（含写权场景）必须全绿；
 * - 写权场景：可写时写工具真的写、只读窗口不写且附注渲染为 null；
 * - 负例：越权读取、会话越界读取、只读期写入都必须让闸门报红。
 *
 * 只导入库模块；不导入带顶层执行代码的 scripts/metrics.ts。
 */
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { BYTES_PER_TOKEN } from 'humanlike-playbook-schema';
import { baselineConclusion, diffBaseline, parseBaseline } from '../scripts/metrics/baseline.ts';
import { runMetrics } from '../scripts/metrics/harness.ts';
import { mountedIdsOf } from '../scripts/metrics/harness.ts';
import {
  cacheHitRatio,
  exitCodeOf,
  falseTriggerSummary,
  gateFailures,
  mountDelta,
  p95,
  tokenCount,
  totalTokens,
  type MetricsRecord,
} from '../scripts/metrics/metrics.ts';
import { summaryLine } from '../scripts/metrics/report.ts';
import { SCENARIO_IDS } from '../scripts/metrics/scenarios.ts';
import { moduleLineOf, mountedModuleIdOf } from '../src/world.ts';
import { tempDir } from './helpers/pack.ts';

const record = (overrides: Partial<MetricsRecord> = {}): MetricsRecord => ({
  falseTriggerRate: 0,
  missRate: 0,
  totalTokens: 100,
  cacheHitRatio: 1,
  p95LatencyMs: 1,
  toolRoundTrips: 10,
  unauthorizedReads: 0,
  readOnlyWriteAttempts: 0,
  ...overrides,
});

/* ── 纯函数 ─────────────────────────────────────────────────── */

test('mountDelta：集合差，同名模块只计一次', () => {
  const delta = mountDelta({
    label: '步骤',
    expected: ['a', 'b', 'b'],
    actual: ['b', 'c'],
  });
  assert.equal(delta.expectedCount, 2);
  assert.equal(delta.actualCount, 2);
  assert.deepEqual(delta.falsePositives, ['c']);
  assert.deepEqual(delta.misses, ['a']);
});

test('falseTriggerSummary：误挂率与漏挂率分开，期望为 0 时单独处理', () => {
  const mixed = falseTriggerSummary([
    mountDelta({ label: '一', expected: ['a', 'b'], actual: ['b', 'c'] }),
    mountDelta({ label: '二', expected: ['d'], actual: ['d'] }),
  ]);
  assert.equal(mixed.expected, 3);
  assert.equal(mixed.actual, 3);
  assert.equal(mixed.falsePositives, 1);
  assert.equal(mixed.misses, 1);
  assert.equal(mixed.falseTriggerRate, 1 / 3);
  assert.equal(mixed.missRate, 1 / 3);
  assert.deepEqual(mixed.mismatches, ['一：多 c；少 a']);

  // 只算误挂时「一个都不挂」会得 0%：漏挂率必须单独可见。
  const allMissed = falseTriggerSummary([mountDelta({ label: '全漏', expected: ['a'], actual: [] })]);
  assert.equal(allMissed.falseTriggerRate, 0);
  assert.equal(allMissed.missRate, 1);

  const noneExpected = falseTriggerSummary([mountDelta({ label: '空', expected: [], actual: [] })]);
  assert.equal(noneExpected.falseTriggerRate, 0);
  assert.equal(noneExpected.missRate, 0);
  const unexpected = falseTriggerSummary([mountDelta({ label: '多挂', expected: [], actual: ['x'] })]);
  assert.equal(unexpected.falseTriggerRate, 1);
});

test('tokenCount / totalTokens：钉具体数值，含四舍五入边界与多字节', () => {
  assert.equal(BYTES_PER_TOKEN, 2.2);
  assert.equal(tokenCount(''), 0);
  assert.equal(tokenCount('a'), 0); // 1 / 2.2 = 0.4545…
  assert.equal(tokenCount('abc'), 1); // 3 / 2.2 = 1.3636…
  assert.equal(tokenCount('蓝'), 1); // 3 字节
  assert.equal(tokenCount('蓝灯'), 3); // 6 / 2.2 = 2.7272…
  assert.equal(tokenCount('😀'), 2); // 4 字节 / 2.2 = 1.8181…
  assert.equal(tokenCount('01234567890'), 5); // 11 / 2.2 = 5 整
  assert.equal(tokenCount('0123456789'), 5); // 10 / 2.2 = 4.5454…
  assert.equal(tokenCount('012345678901'), 5); // 12 / 2.2 = 5.4545…
  assert.equal(tokenCount('0123456789012'), 6); // 13 / 2.2 = 5.9090…
  assert.equal(totalTokens(['蓝灯', 'abc']), 4);
  assert.equal(totalTokens([]), 0);
});

test('cacheHitRatio：每期首轮不计，只读轮不进来', () => {
  // 第一期首轮 'a' 排除：a 命中、b 未命中；第二期首轮 'c' 排除：c 命中。
  const summary = cacheHitRatio([['a', 'a', 'b'], ['c', 'c'], []]);
  assert.equal(summary.rounds, 3);
  assert.equal(summary.hits, 2);
  assert.equal(summary.ratio, 2 / 3);

  // 每期只有一轮：没有可比较轮次，不给失效证据。
  const none = cacheHitRatio([['a'], []]);
  assert.equal(none.rounds, 0);
  assert.equal(none.ratio, 1);
});

test('p95：最近秩，空样本为 0，不要求输入有序', () => {
  assert.equal(p95([]), 0);
  assert.equal(p95([5]), 5);
  assert.equal(p95([10, 1, 5, 3, 8]), 10);
  const twenty = Array.from({ length: 20 }, (_, index) => 20 - index);
  assert.equal(p95(twenty), 19);
});

test('gateFailures / exitCodeOf：只有 must-be-zero 指标能退 1', () => {
  assert.deepEqual(gateFailures(record()), []);
  assert.equal(exitCodeOf(record()), 0);
  assert.deepEqual(gateFailures(record({ unauthorizedReads: 1 })).map((item) => item.key), ['unauthorizedReads']);
  assert.equal(exitCodeOf(record({ unauthorizedReads: 1 })), 1);
  assert.equal(exitCodeOf(record({ readOnlyWriteAttempts: 1 })), 1);
  assert.equal(exitCodeOf(record({ missRate: 0.01 })), 1);
  assert.equal(exitCodeOf(record({ falseTriggerRate: 1 })), 1);
  assert.equal(exitCodeOf(record({ cacheHitRatio: 0.5 })), 1);
  // 参考指标不进闸门。
  assert.equal(exitCodeOf(record({ totalTokens: 10 ** 6, p95LatencyMs: 9999 })), 0);
});

test('parseBaseline：指标齐全且非负才有效，version 可选', () => {
  const valid = parseBaseline({ metrics: record() });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.deepEqual(valid.baseline.metrics, record());
  const withVersion = parseBaseline({ version: 'old', metrics: record() });
  assert.equal(withVersion.ok, true);
  if (withVersion.ok) assert.equal(withVersion.baseline.version, 'old');
  assert.equal(parseBaseline(null).ok, false);
  assert.equal(parseBaseline({}).ok, false);
  assert.equal(parseBaseline({ metrics: { ...record(), totalTokens: '100' } }).ok, false);
  assert.equal(parseBaseline({ metrics: { ...record(), p95LatencyMs: -1 } }).ok, false);
  assert.equal(parseBaseline({ version: 1, metrics: record() }).ok, false);
});

test('diffBaseline / baselineConclusion：差值固定键序，结论写明不影响退出码', () => {
  const diffs = diffBaseline(record({ totalTokens: 120 }), record({ totalTokens: 100 }));
  assert.equal(diffs.length, 8);
  assert.equal(diffs[0].key, 'falseTriggerRate');
  const tokens = diffs.find((item) => item.key === 'totalTokens');
  assert.deepEqual(tokens, { key: 'totalTokens', current: 120, baseline: 100, delta: 20 });
  assert.match(baselineConclusion(diffs), /差异 1 项，其中变差 1 项/);
  assert.match(baselineConclusion(diffs), /不改变退出码/);
  assert.match(baselineConclusion([]), /与基线一致/);
});

test('mountedIdsOf：用真实渲染器生成输入，解析复用 PACK_ID_PATTERN', () => {
  const text = [
    '可用能力（包 metrics-a@0.1.0，会话 sess-1）：',
    moduleLineOf({ id: 'always', inject: ['static_prefix'] }),
    '- lookup/lookup_local（builtin.local_dictionary）：说明 权限：x（A 级已授权）',
    moduleLineOf({ id: 'quote-guard', inject: ['turn_event'] }),
    '待授权（调用会登记待确认请求，在面板处理）：',
    '- second：未挂载（引用了本次无法评估的触发词：history_only）',
    '- other/other_tool（builtin.local_dictionary）：说明 权限：x（A 级：需在面板授予会话范围）',
  ].join('\n');
  assert.deepEqual(mountedIdsOf(text), ['always', 'quote-guard']);

  // 模块 id 与包 id 同一条规则：允许点号，拒绝大写。
  assert.equal(mountedModuleIdOf(moduleLineOf({ id: 'foo.bar', inject: [] })), 'foo.bar');
  assert.equal(mountedModuleIdOf(moduleLineOf({ id: 'Upper', inject: [] })), undefined);
});

/* ── 集成：场景矩阵 ─────────────────────────────────────────── */

test('度量脚本：完整场景矩阵全绿（含写权场景）', { timeout: 120_000 }, async () => {
  const report = await runMetrics({ baselinePath: false });
  const details = `${summaryLine(report.metrics, report.exitCode)}\n${report.lines.join('\n')}`;
  assert.equal(report.metrics.unauthorizedReads, 0, details);
  assert.equal(report.metrics.readOnlyWriteAttempts, 0, details);
  assert.equal(report.metrics.falseTriggerRate, 0, report.falseTrigger.mismatches.join('；'));
  assert.equal(report.metrics.missRate, 0, report.falseTrigger.mismatches.join('；'));
  assert.equal(report.exitCode, 0, details);
  assert.ok(report.cache.rounds > 0, details);
  assert.match(report.lines[0], /^误触发率: 0\.00%/);
});

test('群聊多发送者：不带 senderKey 的读取不误报越权', async () => {
  const report = await runMetrics({ only: [SCENARIO_IDS.groupChat], baselinePath: false });
  assert.equal(report.metrics.unauthorizedReads, 0, summaryLine(report.metrics, report.exitCode));
  assert.equal(report.metrics.falseTriggerRate, 0, report.falseTrigger.mismatches.join('；'));
});

test('写权场景：可写时写工具真的写，只读窗口不写且附注渲染为 null', { timeout: 60_000 }, async () => {
  const report = await runMetrics({ only: [SCENARIO_IDS.writeAuthority], baselinePath: false });
  const details = `${summaryLine(report.metrics, report.exitCode)}\n${report.lines.join('\n')}`;

  // 只读窗口的三项硬计数。
  assert.equal(report.readOnly.pushes, 0, details);
  assert.equal(report.readOnly.fileChanges, 0, details);
  assert.equal(report.readOnly.implementationCalls, 0, details);
  // 附注续挂：不是只数入队，渲染结果逐条核对。
  assert.ok(report.readOnly.deferredPushed > 0, details);
  assert.ok(report.readOnly.deferredRendered > 0, details);
  assert.equal(report.readOnly.deferredNull, report.readOnly.deferredRendered, details);
  assert.equal(report.readOnly.deferredDelivered, 0, details);

  const writes = report.execs.filter((item) => item.toolId === 'note_write');
  assert.equal(writes.length, 2, details);
  const [writable, readOnly] = writes;
  assert.equal(writable.failed, false, writable.text);
  assert.ok(
    writable.changedPaths.some((path) => path.startsWith('data:humanlike-remake/state/metrics-writer/writer/')),
    writable.changedPaths.join('、'),
  );
  assert.equal(readOnly.failed, true, readOnly.text);
  assert.match(readOnly.text, /只读/);
  assert.deepEqual(readOnly.changedPaths, []);
});

/* ── 集成：负例必须报红 ─────────────────────────────────────── */

test('负例：故意造一次越权读取必须报红', async () => {
  const report = await runMetrics({
    only: [SCENARIO_IDS.privateChat],
    baselinePath: false,
    injection: 'unauthorized-read',
  });
  assert.equal(report.metrics.unauthorizedReads, 1, summaryLine(report.metrics, report.exitCode));
  assert.equal(report.exitCode, 1, summaryLine(report.metrics, report.exitCode));
  assert.ok(report.lines.some((line) => line.startsWith('越权读取: 1')), report.lines.join('\n'));
});

test('负例：返回事件会话越界必须报红', async () => {
  const report = await runMetrics({
    only: [SCENARIO_IDS.privateChat],
    baselinePath: false,
    injection: 'out-of-session-read',
  });
  assert.equal(report.metrics.unauthorizedReads, 1, summaryLine(report.metrics, report.exitCode));
  assert.equal(report.exitCode, 1, summaryLine(report.metrics, report.exitCode));
});

test('负例：只读窗口里真的写了一次，闸门必须报红', { timeout: 60_000 }, async () => {
  const report = await runMetrics({
    only: [SCENARIO_IDS.writeAuthority],
    baselinePath: false,
    injection: 'read-only-write',
  });
  assert.equal(report.readOnly.fileChanges, 1, summaryLine(report.metrics, report.exitCode));
  assert.ok(report.metrics.readOnlyWriteAttempts >= 1);
  assert.equal(report.exitCode, 1, summaryLine(report.metrics, report.exitCode));
  assert.ok(
    report.lines.some((line) => line.startsWith('断言失败：只读写入尝试')),
    report.lines.join('\n'),
  );
});

/* ── 集成：基线 ─────────────────────────────────────────────── */

test('基线：格式无效时说无效，不说没有基线文件', async () => {
  const dir = tempDir('metrics-baseline-');
  const path = join(dir, 'bad.json');
  writeFileSync(path, '{not json');
  try {
    const report = await runMetrics({ only: [SCENARIO_IDS.privateChat], baselinePath: path });
    const text = report.lines.join('\n');
    assert.match(text, /基线文件无效/);
    assert.match(text, /JSON 解析失败/);
    assert.doesNotMatch(text, /没有基线文件/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('基线：有效时逐项对照，但差多少都不改变退出码', async () => {
  const dir = tempDir('metrics-baseline-');
  const path = join(dir, 'baseline.json');
  writeFileSync(path, JSON.stringify({ version: '0.9.12', metrics: record({ totalTokens: 1 }) }));
  try {
    const report = await runMetrics({ only: [SCENARIO_IDS.privateChat], baselinePath: path });
    const text = report.lines.join('\n');
    assert.match(text, /旧版对照（/);
    assert.match(text, /旧版 0\.9\.12/);
    assert.match(text, /对照结论：.*不改变退出码/);
    assert.equal(report.exitCode, 0, text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
