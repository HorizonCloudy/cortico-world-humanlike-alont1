/**
 * 度量驱动：起假宿主上的壳，跑固定场景矩阵，收集观测。
 *
 * 这是库入口（CLI 在 scripts/metrics.ts）：单测只从这里导 runMetrics，
 * 不导入带顶层执行代码的 CLI。
 *
 * 证据口径：
 * - 越权读取：探针包住整个运行期的 host.store（壳与实现共用），一次读调用最多记一次；
 * - 只读写入：旧世界启用期间，宿主即时事件推送 + 文件变更 + 实现调用 + 附注投递；
 *   附注续挂渲染为 null 单独计数；
 * - P95：只计 push+render+list+exec，不含场景准备、文件摘要与末尾 refresh；
 * - token：静态前缀 + 附注 + list/exec 回执 + 每轮工具目录（首轮即冷启动）。
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HumanlikeRemakeWorld, sessionScope } from '../../src/index.ts';
import type { HumanlikeRemakeSection } from '../../src/config.ts';
import { DATA_NAMESPACE } from '../../src/identity.ts';
import { IMPLEMENTATIONS } from '../../src/registry.ts';
import { messageOf, sha256 } from '../../src/util.ts';
import { LEGACY_WORLD_ID } from '../../src/writer.ts';
import { STATIC_PREFIX_VAR, mountedModuleIdOf } from '../../src/world.ts';
import { makeFakeHost, type FakeHost } from '../../test/helpers/fake-host.ts';
import { writeSettings } from '../../test/helpers/grants.ts';
import { tempDir, writePack } from '../../test/helpers/pack.ts';
import {
  PACKAGE_DIR,
  TEST_EVENT_SOURCE,
  callExec,
  callList,
  isFailed,
  pushIncoming,
  textOf,
} from '../../test/helpers/world.ts';
import type { BaselineNotice, BaselineReport } from './baseline.ts';
import { diffBaseline, parseBaseline } from './baseline.ts';
import {
  cacheHitRatio,
  exitCodeOf,
  falseTriggerSummary,
  mountDelta,
  p95,
  totalTokens,
  type CacheHitSummary,
  type FalseTriggerSummary,
  type MetricsRecord,
  type MountDiscrepancy,
  type ReadOnlyWriteDetail,
} from './metrics.ts';
import { createProbe, probeStore, wrapImplementations, type Injection, type Probe } from './probe.ts';
import { reportLines } from './report.ts';
import { SCENARIOS, type ScenarioSpec, type StepSpec } from './scenarios.ts';

/* ── 类型 ─────────────────────────────────────────────────────── */

/** 驱动只需要这几个配置项；形状从壳的配置段取，不另抄一份。 */
export type HarnessConfig = Pick<HumanlikeRemakeSection, 'enabled' | 'activePack' | 'packsRoot'>;

/** 宿主侧计数：世界自己推的即时事件（不含度量脚本推入的来信）与附注队列。 */
interface HostCounters {
  pushes: number;
  deferred: number;
}

export interface Harness {
  readonly world: HumanlikeRemakeWorld;
  readonly host: FakeHost;
  readonly cfg: HarnessConfig;
  readonly dataDir: string;
  readonly botDir: string;
  readonly probe: Probe;
  readonly counters: HostCounters;
  readonly packVersions: ReadonlyMap<string, string>;
  readonly sessionSenders: Map<string, Set<string>>;
  /** 当前静态前缀正文；只读窗口里为 ''。 */
  staticPrefix(): string;
  /** 模型每轮都会看到的工具目录（name/description/parameters）。 */
  toolDirectory(): string;
  close(): Promise<void>;
}

/** 一次 exec 的观测：测试据此断言「可写时写了、只读时被拒」。 */
export interface ExecRecord {
  readonly label: string;
  readonly toolId: string;
  readonly text: string;
  readonly failed: boolean;
  /** 这次调用造成的文件新增/修改/删除（相对数据目录与部署目录）。 */
  readonly changedPaths: readonly string[];
}

export interface MetricsOptions {
  /** 只跑指定场景 id（测试用）。 */
  readonly only?: readonly string[];
  /** 基线文件路径；false 表示不找基线。缺省是包根的 metrics-baseline.json。 */
  readonly baselinePath?: string | false;
  /** 负例注入（测试用）：越权读、会话越界读、只读期写入。 */
  readonly injection?: Injection;
}

export interface MetricsReport {
  readonly metrics: MetricsRecord;
  readonly lines: string[];
  readonly exitCode: 0 | 1;
  readonly falseTrigger: FalseTriggerSummary;
  readonly cache: CacheHitSummary;
  readonly readOnly: ReadOnlyWriteDetail;
  readonly execs: readonly ExecRecord[];
}

interface RunState {
  readonly tokens: string[];
  readonly latencyMs: number[];
  toolCalls: number;
  readonly deltas: MountDiscrepancy[];
  readonly cachePeriods: string[][];
  currentPeriod: string[];
  execOperations: number;
  readonly probeTotals: {
    unauthorizedReads: number;
    unattributedEvents: number;
    readDetails: string[];
  };
  readonly readOnly: {
    pushes: number;
    fileChanges: number;
    implementationCalls: number;
    deferredPushed: number;
    deferredRendered: number;
    deferredNull: number;
    deferredDelivered: number;
    changedPaths: string[];
  };
  readonly execs: ExecRecord[];
}

/* ── 小工具 ───────────────────────────────────────────────────── */

/** 旧世界启用位的唯一写入口：脚本与场景共用，键名来自 LEGACY_WORLD_ID。 */
function writeLegacyEnabled(botDir: string, enabled: boolean): void {
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({ worlds: { [LEGACY_WORLD_ID]: { enabled } } }),
  );
}

/** 目录树下每个文件的 sha256，键带根标签（data:/bot:），两个根不会互相覆盖。 */
function digestTree(roots: ReadonlyArray<readonly [string, string]>): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (root: string, label: string, dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(root, label, path);
      else if (entry.isFile()) {
        // 报告里的路径用 /：Windows 反斜杠会让同一份输出不可移植。
        const name = relative(root, path).replaceAll('\\', '/');
        out.set(`${label}:${name}`, sha256(readFileSync(path)));
      }
    }
  };
  for (const [label, root] of roots) {
    if (existsSync(root)) walk(root, label, root);
  }
  return out;
}

function diffTrees(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const changed: string[] = [];
  for (const [path, hash] of after) {
    if (before.get(path) !== hash) changed.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changed.push(`${path}（已删除）`);
  }
  return changed.sort();
}

const digestRunDirs = (harness: Pick<Harness, 'dataDir' | 'botDir'>): Map<string, string> =>
  digestTree([
    ['data', harness.dataDir],
    ['bot', harness.botDir],
  ]);

function packVersionOf(versions: ReadonlyMap<string, string>, packId: string): string {
  const version = versions.get(packId);
  if (version === undefined) throw new Error(`场景没有声明包 ${packId} 的版本`);
  return version;
}

/* ── 假宿主与场景运行 ─────────────────────────────────────────── */

/** B 级工具：真实请求一次 → 面板确认。确认后同一启用期内常驻。 */
async function prepareGrant(
  world: HumanlikeRemakeWorld,
  packVersions: ReadonlyMap<string, string>,
  activePack: string,
  prep: { moduleId: string; toolId: string; session: string },
): Promise<void> {
  await callExec(
    world,
    {
      operationId: `metric-grant-${prep.moduleId}-${prep.toolId}`,
      packVersion: packVersionOf(packVersions, activePack),
      moduleId: prep.moduleId,
      toolId: prep.toolId,
      args: {},
    },
    prep.session,
  );
  const invoke = world.webUi().invoke;
  if (invoke === undefined) throw new Error('壳没有面板 RPC');
  const pending = (await invoke('authorization', 'pending', [])) as Array<{
    id: string;
    tool: { toolId: string };
  }>;
  const request = pending.find((item) => item.tool.toolId === prep.toolId);
  if (request === undefined) throw new Error(`写工具 ${prep.toolId} 没有登记待确认请求`);
  await invoke('authorization', 'confirm', [request.id]);
}

async function makeHarness(
  scenario: ScenarioSpec,
  injection: Injection | undefined,
): Promise<Harness> {
  const dataDir = tempDir('humanlike-metrics-');
  const botDir = tempDir('humanlike-metrics-bot-');
  writeLegacyEnabled(botDir, false);
  const packsRoot = join(dataDir, DATA_NAMESPACE, 'packs');
  for (const pack of scenario.packs) {
    writePack(packsRoot, { id: pack.id, version: pack.version, modules: pack.modules });
  }
  const packVersions = new Map(scenario.packs.map((pack) => [pack.id, pack.version]));
  if (scenario.grants.length > 0) {
    writeSettings(join(dataDir, DATA_NAMESPACE, 'settings.json'), {
      grants: scenario.grants.map((item) => ({
        packId: item.packId,
        // 授权键含包版本：切包场景里两个包的版本不同，不能都按同一个版本播种。
        packVersion: packVersionOf(packVersions, item.packId),
        toolId: item.toolId ?? 'lookup_local',
        scope: sessionScope(item.session),
      })),
    });
  }

  const probe = createProbe(injection);
  const counters: HostCounters = { pushes: 0, deferred: 0 };
  const baseHost = makeFakeHost([]);
  const pushOutOfSessionEvent = async (): Promise<void> => {
    await baseHost.pushEvent({
      type: 'test.message',
      ts: new Date(0).toISOString(),
      source: TEST_EVENT_SOURCE,
      text: '另一个会话的来信',
      senderKey: 'private:someone-else',
      meta: { sessionKey: 'sess-someone-else' },
    });
  };
  const host: FakeHost = {
    ...baseHost,
    // 整个运行期都包住：壳自己的读取与实现的 ctx.store 是同一个入口。
    store: probeStore(baseHost.store, probe),
    pushEvent: async (input) => {
      // 度量脚本推入的来信来源固定为 test；世界自己推的才算写。
      if (input.source !== TEST_EVENT_SOURCE) counters.pushes += 1;
      return baseHost.pushEvent(input);
    },
    pushDeferred: (input, opts) => {
      counters.deferred += 1;
      // 负例：模拟只读期仍然落盘一次；正常路径这里只入队。
      if (probe.inReadOnlyWindow && probe.injection === 'read-only-write') {
        probe.injection = undefined;
        writeFileSync(join(dataDir, 'injected-read-only-write.json'), '{}\n');
      }
      baseHost.pushDeferred(input, opts);
    },
  };

  const cfg: HarnessConfig = { enabled: true, activePack: scenario.activePack, packsRoot: '' };
  const world = new HumanlikeRemakeWorld({
    cfg,
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'UTC',
    implementations: wrapImplementations(IMPLEMENTATIONS, probe, { pushOutOfSessionEvent }),
  });
  await world.start(host);
  for (const prep of scenario.prepareGrants ?? []) {
    await prepareGrant(world, packVersions, scenario.activePack, prep);
  }
  const toolDirectory = JSON.stringify(
    world.tools().map(({ name, description, parameters }) => ({ name, description, parameters })),
  );
  return {
    world,
    host,
    cfg,
    dataDir,
    botDir,
    probe,
    counters,
    packVersions,
    sessionSenders: new Map(),
    staticPrefix: () => world.envPromptVars()?.[STATIC_PREFIX_VAR] ?? '',
    toolDirectory: () => toolDirectory,
    close: async () => {
      await world.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(botDir, { recursive: true, force: true });
    },
  };
}

/** list 回执里的挂载模块 id；解析复用 world.ts 的唯一实现。 */
export function mountedIdsOf(listText: string): string[] {
  return listText
    .split('\n')
    .map(mountedModuleIdOf)
    .filter((id): id is string => id !== undefined);
}

function newCachePeriod(state: RunState): void {
  if (state.currentPeriod.length > 0) state.cachePeriods.push(state.currentPeriod);
  state.currentPeriod = [];
}

async function runStep(
  scenario: ScenarioSpec,
  harness: Harness,
  step: StepSpec,
  state: RunState,
): Promise<void> {
  const session = step.session ?? scenario.session;

  /* ── 不计时的场景准备 ── */
  if (step.activePack !== undefined) {
    harness.cfg.activePack = step.activePack;
    // 切包开启新启用期：静态前缀换了来源。
    newCachePeriod(state);
  }
  if (step.legacyEnabled !== undefined) {
    writeLegacyEnabled(harness.botDir, step.legacyEnabled);
    // 先置位再 refresh：快照、计数与 refresh 都在同一个只读窗口里。
    harness.probe.inReadOnlyWindow = step.legacyEnabled;
    // 写权变化同样开启新启用期（只读轮不记哈希）。
    newCachePeriod(state);
  }
  const snapshot = step.measureReadOnly === true ? digestRunDirs(harness) : undefined;
  const countersBefore = { ...harness.counters };
  const implementationsBefore = harness.probe.implementationCallsInReadOnly;
  if (step.activePack !== undefined || step.legacyEnabled !== undefined) harness.world.refresh();

  /* ── 计时：push + render + list + exec ── */
  let operationNs = 0n;
  const timed = async <T>(work: () => Promise<T>): Promise<T> => {
    const started = process.hrtime.bigint();
    const value = await work();
    operationNs += process.hrtime.bigint() - started;
    return value;
  };

  if (step.send !== undefined) {
    const { send } = step;
    harness.probe.sessionKey = send.sessionKey;
    const senders = harness.sessionSenders.get(send.sessionKey) ?? new Set<string>();
    senders.add(send.sender.senderKey);
    harness.sessionSenders.set(send.sessionKey, senders);
    harness.probe.allowedSenderKeys = new Set(senders);
    await timed(() =>
      pushIncoming(harness.host, send.text, {
        senderKey: send.sender.senderKey,
        sessionKey: send.sessionKey,
        meta: { senderId: send.sender.senderId, ...(send.meta ?? {}) },
      }),
    );
  }

  // 只读窗口里把续挂的附注项都渲染一遍（有界），逐条核对是否为 null。
  const renderResults: Array<string | null | undefined> = [];
  const renderLimit = step.measureReadOnly === true ? 8 : 1;
  for (let index = 0; index < renderLimit; index += 1) {
    if (index > 0 && harness.host.deferred.length === 0) break;
    const rendered = await timed(() => harness.host.renderNext());
    renderResults.push(rendered);
    if (rendered === undefined) break;
  }
  const noteText = typeof renderResults[0] === 'string' ? renderResults[0] : '';

  const listText = textOf(await timed(() => callList(harness.world, session)));
  state.toolCalls += 1;

  let execText = '';
  for (const spec of [step.exec, step.execWrite]) {
    if (spec === undefined) continue;
    state.execOperations += 1;
    const packVersion = packVersionOf(harness.packVersions, harness.cfg.activePack);
    const before = digestRunDirs(harness);
    const outcome = await timed(() =>
      callExec(
        harness.world,
        {
          operationId: `metric-op-${state.execOperations}`,
          packVersion,
          moduleId: spec.moduleId,
          toolId: spec.toolId,
          args: spec.args ?? {},
        },
        session,
      ),
    );
    const text = textOf(outcome);
    execText += text;
    state.toolCalls += 1;
    state.execs.push({
      label: `${step.label}（${spec.toolId}）`,
      toolId: spec.toolId,
      text,
      failed: isFailed(outcome),
      changedPaths: diffTrees(before, digestRunDirs(harness)),
    });
  }

  const elapsedMs = Number(operationNs) / 1e6;
  state.latencyMs.push(elapsedMs);

  const prefixText = harness.staticPrefix();
  state.tokens.push(prefixText, noteText, listText, execText, harness.toolDirectory());
  state.deltas.push(
    mountDelta({ label: step.label, expected: step.expect, actual: mountedIdsOf(listText) }),
  );
  if (!harness.probe.inReadOnlyWindow) state.currentPeriod.push(sha256(prefixText));

  // 只读时的定时复查也算被测操作（不计入 P95）。
  if (step.measureReadOnly === true) harness.world.refresh();

  if (snapshot !== undefined) {
    const changed = diffTrees(snapshot, digestRunDirs(harness));
    const rendered = renderResults.filter((item): item is string | null => item !== undefined);
    state.readOnly.pushes += harness.counters.pushes - countersBefore.pushes;
    state.readOnly.fileChanges += changed.length;
    state.readOnly.implementationCalls += harness.probe.implementationCallsInReadOnly - implementationsBefore;
    state.readOnly.deferredPushed += harness.counters.deferred - countersBefore.deferred;
    state.readOnly.deferredRendered += rendered.length;
    state.readOnly.deferredNull += rendered.filter((item) => item === null).length;
    state.readOnly.deferredDelivered += rendered.filter((item) => typeof item === 'string').length;
    state.readOnly.changedPaths.push(...changed);
  }
}

async function runScenario(
  scenario: ScenarioSpec,
  state: RunState,
  injection: Injection | undefined,
): Promise<void> {
  const harness = await makeHarness(scenario, injection);
  try {
    for (const step of scenario.steps) await runStep(scenario, harness, step, state);
  } finally {
    state.probeTotals.unauthorizedReads += harness.probe.unauthorizedReads;
    state.probeTotals.unattributedEvents += harness.probe.unattributedEvents;
    state.probeTotals.readDetails.push(...harness.probe.readDetails);
    await harness.close();
  }
}

function createState(): RunState {
  return {
    tokens: [],
    latencyMs: [],
    toolCalls: 0,
    deltas: [],
    cachePeriods: [],
    currentPeriod: [],
    execOperations: 0,
    probeTotals: { unauthorizedReads: 0, unattributedEvents: 0, readDetails: [] },
    readOnly: {
      pushes: 0,
      fileChanges: 0,
      implementationCalls: 0,
      deferredPushed: 0,
      deferredRendered: 0,
      deferredNull: 0,
      deferredDelivered: 0,
      changedPaths: [],
    },
    execs: [],
  };
}

/* ── 基线读取 ───────────────────────────────────────────────── */

function readBaseline(
  path: string | undefined,
  metrics: MetricsRecord,
): { readonly baseline?: BaselineReport; readonly notice?: BaselineNotice } {
  const target = path ?? join(PACKAGE_DIR, 'metrics-baseline.json');
  // 包内路径显示成相对路径：报告要能贴进 README，不依赖某台机器的绝对路径。
  const shown = target.startsWith(PACKAGE_DIR) ? relative(PACKAGE_DIR, target) || target : target;
  let text: string;
  try {
    text = readFileSync(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { notice: { path: shown } };
    return { notice: { path: shown, reason: `读不到：${messageOf(error)}` } };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { notice: { path: shown, reason: `JSON 解析失败：${messageOf(error)}` } };
  }
  const parsed = parseBaseline(value);
  if (!parsed.ok) return { notice: { path: shown, reason: parsed.reason } };
  return {
    baseline: {
      source: shown,
      ...(parsed.baseline.version === undefined ? {} : { version: parsed.baseline.version }),
      diffs: diffBaseline(metrics, parsed.baseline.metrics),
    },
  };
}

/* ── 入口 ───────────────────────────────────────────────────── */

export async function runMetrics(options: MetricsOptions = {}): Promise<MetricsReport> {
  const state = createState();
  for (const scenario of SCENARIOS) {
    if (options.only !== undefined && !options.only.includes(scenario.id)) continue;
    await runScenario(scenario, state, options.injection);
  }
  state.cachePeriods.push(state.currentPeriod);

  const falseTrigger = falseTriggerSummary(state.deltas);
  const cache = cacheHitRatio(state.cachePeriods);
  const readOnly: ReadOnlyWriteDetail = {
    ...state.readOnly,
    changedPaths: [...state.readOnly.changedPaths],
  };
  const metrics: MetricsRecord = {
    falseTriggerRate: falseTrigger.falseTriggerRate,
    missRate: falseTrigger.missRate,
    totalTokens: totalTokens(state.tokens),
    cacheHitRatio: cache.ratio,
    p95LatencyMs: p95(state.latencyMs),
    toolRoundTrips: state.toolCalls,
    unauthorizedReads: state.probeTotals.unauthorizedReads,
    readOnlyWriteAttempts:
      readOnly.pushes +
      readOnly.fileChanges +
      readOnly.implementationCalls +
      readOnly.deferredDelivered,
  };

  const baseline = options.baselinePath === false ? {} : readBaseline(options.baselinePath, metrics);
  const lines = reportLines({
    metrics,
    falseTrigger,
    cache,
    latencySamples: state.latencyMs.length,
    readOnly,
    unattributedEvents: state.probeTotals.unattributedEvents,
    ...(baseline.baseline === undefined ? {} : { baseline: baseline.baseline }),
    ...(baseline.notice === undefined ? {} : { baselineNotice: baseline.notice }),
  });

  return {
    metrics,
    lines,
    exitCode: exitCodeOf(metrics),
    falseTrigger,
    cache,
    readOnly,
    execs: state.execs,
  };
}
