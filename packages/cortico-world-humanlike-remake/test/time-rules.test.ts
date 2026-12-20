/**
 * 时间规则在壳侧的行为（#59）：
 * - 只登记意图（enqueue），从不发送；
 * - occurrence 存档按模块命名空间持久化、带 HMAC、坏档 fail-closed、跨重启幂等；
 * - 没有到期规则时一次 tick 只比较、不读盘；
 * - 写权守卫、时钟回拨、硬限制顺序、after-state 的 armedAt 与删除级联。
 *
 * 时间用手动时钟；本地时区固定 UTC；状态命名空间用内存实现以计数读写。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModuleManifest, StateDeclaration, TimeRule } from 'humanlike-playbook-schema';
import {
  RecordIntegrity,
  TIME_BACKGROUND_SESSION,
  TIME_OCCURRENCE_STATE_NAME,
  TimeRulesEngine,
  type TimeRulesEngineOptions,
} from '../src/index.ts';
import type { ImplementationState } from '../src/state.ts';
import type {
  ProactiveAuthorization,
  ProactiveDeclaration,
  ProactiveEnqueue,
  ProactiveOrigin,
} from '../src/proactive/types.ts';
import { ManualClock } from './helpers/clock.ts';

const MINUTE = 60_000;

/* ── 引擎夹具 ────────────────────────────────────────────────────── */

/** 内存里的模块命名空间：计数读写，用来断言「不读盘」。 */
class MemoryState implements ImplementationState {
  readonly files = new Map<string, unknown>();
  reads = 0;
  writes = 0;
  read(name: string): unknown {
    this.reads += 1;
    return this.files.get(name);
  }
  write(name: string, value: unknown): void {
    this.writes += 1;
    this.files.set(name, JSON.parse(JSON.stringify(value)) as unknown);
  }
  remove(name: string): void {
    this.files.delete(name);
  }
}

const daily = (id: string, clock = '09:00', text = `${id} 到点了`): TimeRule => ({
  id,
  schedule: { kind: 'daily', at: clock },
  text,
  action: 'contact',
});

const afterState = (id: string, minutes = 10): TimeRule => ({
  id,
  schedule: { kind: 'after-state', state: 'mood', value: 'close', minutes },
  text: `${id} 到点了`,
  action: 'celebrate',
});

const moodDeclaration: StateDeclaration = {
  name: 'mood',
  type: 'enum',
  default: 'calm',
  values: ['calm', 'close'],
  scope: ['pack'],
  panel: true,
};

const moduleWith = (rules: readonly TimeRule[], overrides: Record<string, unknown> = {}): ModuleManifest =>
  ({
    id: 'm1',
    when: ['always'],
    unless: [],
    inject: ['turn_event'],
    prompt: 'modules/m1/prompt.md',
    state: [moodDeclaration],
    timeRules: rules,
    tools: [{ id: 'nudge', permissions: ['proactive.contact'] }],
    ...overrides,
  }) as unknown as ModuleManifest;

interface Enqueued {
  readonly declaration: ProactiveDeclaration;
  readonly origin: ProactiveOrigin;
  readonly authorization: ProactiveAuthorization;
}

interface EngineHarness {
  readonly engine: TimeRulesEngine;
  readonly clock: ManualClock;
  readonly state: MemoryState;
  readonly enqueued: Enqueued[];
  readonly zone: { value: string };
  /** 同一份存档上的新实例：模拟重启。 */
  make(overrides?: Partial<TimeRulesEngineOptions>): TimeRulesEngine;
}

function engineHarness(
  options: {
    readonly rules?: readonly TimeRule[];
    readonly module?: ModuleManifest;
    readonly integrity?: RecordIntegrity;
    readonly canWrite?: () => string | undefined;
  } = {},
): EngineHarness {
  const clock = new ManualClock(new Date('2026-01-05T08:59:00Z'));
  const state = new MemoryState();
  const enqueued: Enqueued[] = [];
  const zone = { value: 'UTC' };
  const module = options.module ?? moduleWith(options.rules ?? [daily('morning')]);
  const make = (overrides: Partial<TimeRulesEngineOptions> = {}): TimeRulesEngine =>
    new TimeRulesEngine({
      clock,
      timezone: () => zone.value,
      canWrite: options.canWrite ?? (() => undefined),
      stateFor: () => state,
      pack: () => ({ id: 'test-pack', version: '0.1.0' }),
      modules: () => [module],
      enqueue: (declaration, origin, authorization): ProactiveEnqueue => {
        enqueued.push({ declaration, origin, authorization });
        return { ok: true, id: `intent-${enqueued.length}`, text: '已登记' };
      },
      enablement: () => 'en-1',
      ...(options.integrity === undefined ? {} : { integrity: options.integrity }),
      ...overrides,
    });
  const engine = make();
  engine.attach();
  return { engine, clock, state, enqueued, zone, make };
}

/* ── 只登记，不发送 ─────────────────────────────────────────────── */

test('到期只登记意图：来源、B 级启用期授权与后台会话都写清楚', () => {
  const h = engineHarness();
  h.clock.advance(MINUTE); // 09:00
  const report = h.engine.tick();
  assert.equal(report.skipped, false);
  assert.equal(report.intents, 1);
  assert.equal(h.enqueued.length, 1);
  const item = h.enqueued[0]!;
  assert.equal(item.declaration.eventKey, 'morning:d:2026-01-05');
  assert.equal(item.declaration.content, 'morning 到点了');
  assert.equal(item.origin.moduleId, 'm1');
  assert.equal(item.origin.toolId, 'nudge');
  assert.equal(item.origin.sessionId, TIME_BACKGROUND_SESSION);
  assert.equal(item.authorization.level, 'B');
  assert.equal(item.authorization.sessionId, TIME_BACKGROUND_SESSION);
  assert.equal(item.authorization.enablementId, 'en-1');
});

test('同一 tick 之后同一天不重复登记；跨重启（同一存档、新实例）也幂等', () => {
  const h = engineHarness({ integrity: new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'local-file' }) });
  h.clock.advance(MINUTE);
  h.engine.tick();
  assert.equal(h.enqueued.length, 1);
  h.clock.advance(5 * MINUTE);
  h.engine.tick();
  assert.equal(h.enqueued.length, 1);
  // 新实例读同一份存档：同一天不再登记。
  const restarted = h.make();
  restarted.attach();
  restarted.tick();
  assert.equal(h.enqueued.length, 1);
  // 第二天到点再登记一次。
  h.clock.advance(24 * 60 * MINUTE);
  restarted.tick();
  assert.equal(h.enqueued.length, 2);
});

/* ── 惰性：不读盘 ───────────────────────────────────────────────── */

test('没有时间规则：一次 tick 不读任何存档', () => {
  const h = engineHarness({ module: moduleWith([]) });
  h.engine.tick();
  assert.equal(h.state.reads, 0);
});

test('有时间规则但无到期规则：首次读档之后，每个 tick 只比较、不读盘', () => {
  const h = engineHarness({ rules: [daily('morning', '23:00')] });
  h.engine.tick();
  const readsAfterFirst = h.state.reads;
  assert.ok(readsAfterFirst >= 1);
  for (let index = 0; index < 10; index += 1) {
    h.clock.advance(5 * MINUTE);
    h.engine.tick();
  }
  assert.equal(h.state.reads, readsAfterFirst);
  assert.equal(h.enqueued.length, 0);
});

/* ── fail-closed 与写权 ─────────────────────────────────────────── */

test('坏档 fail-closed：签名不符整份拒绝，不产生意图', () => {
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'local-file' });
  const h = engineHarness({ integrity });
  h.state.files.set(TIME_OCCURRENCE_STATE_NAME, {
    version: 1,
    timezone: 'UTC',
    occurrences: {},
    mac: 'deadbeef',
  });
  h.clock.advance(MINUTE);
  const report = h.engine.tick();
  assert.equal(report.intents, 0);
  assert.equal(h.enqueued.length, 0);
  assert.ok(report.blocked.some((reason) => reason.includes('签名')));
});

test('坏档 fail-closed：坏记录整份拒绝（不跳过坏记录继续用剩下的）', () => {
  const h = engineHarness();
  h.state.files.set(TIME_OCCURRENCE_STATE_NAME, {
    version: 1,
    timezone: 'UTC',
    occurrences: { morning: { ruleId: 'morning', seenAt: -1 } },
  });
  h.clock.advance(MINUTE);
  const report = h.engine.tick();
  assert.equal(report.intents, 0);
  assert.ok(report.blocked.some((reason) => reason.includes('损坏')));
});

test('写权不在本世界：不登记、不写档', () => {
  const h = engineHarness({ canWrite: () => '旧世界持有写权' });
  h.clock.advance(MINUTE);
  const report = h.engine.tick();
  assert.equal(report.intents, 0);
  assert.equal(h.enqueued.length, 0);
  assert.equal(h.state.writes, 0);
  assert.ok(report.blocked.some((reason) => reason.includes('写权')));
});

/* ── 时钟回拨与上限 ─────────────────────────────────────────────── */

test('时钟回拨：不触发、不重复，等时钟追平后继续', () => {
  const h = engineHarness();
  h.clock.advance(MINUTE);
  h.engine.tick();
  assert.equal(h.enqueued.length, 1);
  h.clock.setWall(new Date('2026-01-05T08:00:00Z'));
  const back = h.engine.tick();
  assert.equal(back.intents, 0);
  assert.ok(back.blocked.some((reason) => reason.includes('时钟回拨')));
  assert.equal(h.enqueued.length, 1);
});

test('硬限制顺序：maxIntentsPerTick 先满足第一条，下个 tick 再给第二条', () => {
  const h = engineHarness({
    module: moduleWith([daily('a'), daily('b')], { timeLimits: { maxIntentsPerTick: 1 } }),
  });
  h.clock.advance(MINUTE);
  const first = h.engine.tick();
  assert.equal(first.intents, 1);
  assert.equal(h.enqueued[0]?.declaration.eventKey, 'a:d:2026-01-05');
  assert.ok(first.blocked.some((reason) => reason.includes('maxIntentsPerTick')));
  h.clock.advance(5_000);
  const second = h.engine.tick();
  assert.equal(second.intents, 1);
  assert.equal(h.enqueued[1]?.declaration.eventKey, 'b:d:2026-01-05');
});

/* ── after-state ───────────────────────────────────────────────── */

test('after-state：状态写入时起算并持久化；到期登记一次；重启不重新计时', () => {
  const h = engineHarness({ rules: [afterState('bond', 10)] });
  h.engine.observeStateWrite({
    moduleId: 'm1',
    declaration: moodDeclaration,
    scopeKey: 'scope-1',
    scopeText: 'session:s1',
    value: 'close',
    removed: false,
  });
  h.clock.advance(9 * MINUTE);
  assert.equal(h.engine.tick().intents, 0);
  h.clock.advance(MINUTE);
  assert.equal(h.engine.tick().intents, 1);
  assert.equal(h.enqueued.length, 1);
  // 同一 armedAt 不重复；重启后也不重新计时。
  const restarted = h.make();
  restarted.attach();
  restarted.tick();
  assert.equal(h.enqueued.length, 1);
  // 离开目标值解除武装；再次进入重新起算。
  h.engine.observeStateWrite({
    moduleId: 'm1',
    declaration: moodDeclaration,
    scopeKey: 'scope-1',
    scopeText: 'session:s1',
    value: 'calm',
    removed: false,
  });
  h.engine.observeStateWrite({
    moduleId: 'm1',
    declaration: moodDeclaration,
    scopeKey: 'scope-1',
    scopeText: 'session:s1',
    value: 'close',
    removed: false,
  });
  h.clock.advance(10 * MINUTE);
  assert.equal(h.engine.tick().intents, 1);
  assert.equal(h.enqueued.length, 2);
});

test('after-state：启动核对用状态写入时刻起算；已过到期时刻则夹到当前（不立即补发）', () => {
  const h = engineHarness({ rules: [afterState('bond', 10)] });
  const restarted = h.make({
    readStateEntries: () => ({
      ok: true,
      entries: [
        {
          scopeKey: 'scope-1',
          scopeText: 'session:s1',
          value: 'close',
          // 状态在 30 分钟前写入：重启时已经过了 10 分钟到期时刻。
          at: h.clock.wallNow().getTime() - 30 * MINUTE,
        },
      ],
    }),
  });
  restarted.attach();
  restarted.tick();
  // 不立即补发：armedAt 夹到当前，等到下一个 10 分钟。
  assert.equal(h.enqueued.length, 0);
  h.clock.advance(9 * MINUTE);
  restarted.tick();
  assert.equal(h.enqueued.length, 0);
  h.clock.advance(MINUTE);
  restarted.tick();
  assert.equal(h.enqueued.length, 1);
});

/* ── 删除级联 ──────────────────────────────────────────────────── */

test('删除级联：作用域命中的 occurrence 被清掉，预览不写', () => {
  const h = engineHarness({ rules: [afterState('bond', 10)] });
  h.engine.observeStateWrite({
    moduleId: 'm1',
    declaration: moodDeclaration,
    scopeKey: 'scope-1',
    scopeText: 'session:s1',
    value: 'close',
    removed: false,
  });
  const before = JSON.stringify(h.state.files.get(TIME_OCCURRENCE_STATE_NAME));
  const preview = h.engine.previewScopes(new Set(['session:s1']));
  assert.equal(preview.removed, 1);
  assert.equal(JSON.stringify(h.state.files.get(TIME_OCCURRENCE_STATE_NAME)), before);
  const removed = h.engine.removeScopes(new Set(['session:s1']));
  assert.equal(removed.removed, 1);
  const after = h.state.files.get(TIME_OCCURRENCE_STATE_NAME) as {
    occurrences: Record<string, unknown>;
  };
  assert.deepEqual(after.occurrences, {});
});
