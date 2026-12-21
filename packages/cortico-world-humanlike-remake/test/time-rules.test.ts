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

/** 每个模块一份 occurrence 存档：默认 harness 让所有模块共用一份，同名规则会互相顶掉。 */
const perModuleState = (): ((moduleId: string) => MemoryState) => {
  const states = new Map<string, MemoryState>();
  return (moduleId) => {
    let state = states.get(moduleId);
    if (state === undefined) {
      state = new MemoryState();
      states.set(moduleId, state);
    }
    return state;
  };
};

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
  assert.equal(item.declaration.eventKey, 'test-pack/m1:morning:d:2026-01-05');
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
  assert.equal(h.enqueued[0]?.declaration.eventKey, 'test-pack/m1:a:d:2026-01-05');
  assert.ok(first.blocked.some((reason) => reason.includes('maxIntentsPerTick')));
  h.clock.advance(5_000);
  const second = h.engine.tick();
  assert.equal(second.intents, 1);
  assert.equal(h.enqueued[1]?.declaration.eventKey, 'test-pack/m1:b:d:2026-01-05');
});

/* ── after-state ───────────────────────────────────────────────── */

test('after-state 认模块自己的包：扩展包的状态写入也能起算（审查 H34）', () => {
  const h = engineHarness({ rules: [afterState('bond', 10)] });
  h.engine.detach();
  const ext = h.make({
    pack: () => ({ id: 'pack-primary', version: '0.1.0' }),
    packOf: (moduleId) => (moduleId === 'm1' ? { id: 'pack-ext', version: '0.2.0' } : undefined),
  });
  ext.attach();
  ext.observeStateWrite({
    moduleId: 'm1',
    declaration: moodDeclaration,
    scopeKey: 'scope-1',
    scopeText: 'session:s1',
    value: 'close',
    removed: false,
  });
  h.clock.advance(9 * MINUTE);
  assert.equal(ext.tick().intents, 0);
  h.clock.advance(MINUTE);
  assert.equal(ext.tick().intents, 1, '缓存键按模块自己的包算，起到点就该登记');
  assert.equal(h.enqueued.length, 1);
});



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


/* ── 轮转与重启起算（审查 M56 / M57） ───────────────────────────── */

test('重启核对不重置 armedAt：同值重写过也按原起算到点（审查 M56）', () => {
  const h = engineHarness({ rules: [afterState('bond', 10)] });
  const write = (): void => {
    h.engine.observeStateWrite({
      moduleId: 'm1',
      declaration: moodDeclaration,
      scopeKey: 'scope-1',
      scopeText: 'session:s1',
      value: 'close',
      removed: false,
    });
  };
  write();
  h.engine.tick();
  h.clock.advance(5 * MINUTE);
  // 同值重写：存档时刻前移，起算不该跟着走。
  write();
  const restarted = h.make({
    readStateEntries: () => ({
      ok: true,
      entries: [
        {
          scopeKey: 'scope-1',
          scopeText: 'session:s1',
          value: 'close',
          at: h.clock.wallNow().getTime(),
        },
      ],
    }),
  });
  restarted.attach();
  restarted.tick();
  assert.equal(h.enqueued.length, 0);
  h.clock.advance(5 * MINUTE);
  restarted.tick();
  assert.equal(h.enqueued.length, 1, '按原起算到点，不按重写时刻重新计时');
});

test('时间规则模块超过每 tick 上限时轮转：第 9 个模块也轮得到（审查 M57）', () => {
  const modules = Array.from({ length: 9 }, (_, index) =>
    moduleWith([daily(`m${index}`)], { id: `m${index}` }),
  );
  const h = engineHarness({ module: modules[0]! });
  const engine = h.make({ modules: () => modules });
  engine.attach();
  h.clock.advance(MINUTE);
  engine.tick();
  engine.tick();
  const fired = new Set(h.enqueued.map((item) => item.declaration.eventKey.split(':')[1]));
  assert.ok(fired.has('m8'), `第 9 个模块也要轮到：${[...fired].join('、')}`);
});

test('两个模块同名规则不撞事件键：两条提醒都登记（审查 M62）', () => {
  const modules = [
    moduleWith([daily('morning')], { id: 'm1' }),
    moduleWith([daily('morning')], { id: 'm2' }),
  ];
  const h = engineHarness({ module: modules[0]! });
  const seen = new Set<string>();
  const engine = h.make({
    modules: () => modules,
    stateFor: perModuleState(),
    // 与真调度器同一判据：同一 eventKey 只登记一次。
    enqueue: (declaration, origin, authorization) => {
      if (seen.has(declaration.eventKey)) {
        return { ok: false, dedupe: true, text: '同一事件已在待发队列' };
      }
      seen.add(declaration.eventKey);
      h.enqueued.push({ declaration, origin, authorization });
      return { ok: true, id: `intent-${h.enqueued.length}`, text: '已登记' };
    },
  });
  engine.attach();
  h.clock.advance(MINUTE);
  const report = engine.tick();
  assert.equal(report.intents, 2, `两个模块都要登记：${report.blocked.join(' / ')}`);
  assert.deepEqual(
    h.enqueued.map((item) => item.origin.moduleId),
    ['m1', 'm2'],
  );
});

test('全包上限用尽时不推进 occurrence：下个 tick 还能补发（审查 M55）', () => {
  const rules = ['a', 'b', 'c', 'd'].map((id) => daily(id));
  const modules = [0, 1, 2].map((index) => moduleWith(rules, { id: `m${index}` }));
  const h = engineHarness({ module: modules[0]! });
  const engine = h.make({ modules: () => modules, stateFor: perModuleState() });
  engine.attach();
  h.clock.advance(MINUTE);
  const first = engine.tick();
  assert.equal(first.intents, 8);
  assert.equal(h.enqueued.length, 8);
  assert.equal(
    Object.keys(engine.snapshot('m2').occurrences).length,
    0,
    '一条都没登记的模块不该把 occurrence 记成已触发',
  );
  h.clock.advance(5_000);
  const second = engine.tick();
  assert.equal(second.intents, 4, `第三个模块下次要补上：${second.blocked.join(' / ')}`);
  assert.equal(h.enqueued.filter((item) => item.origin.moduleId === 'm2').length, 4);
});

test('登记失败（不是重复）时退回 occurrence：队列满了下次重试（审查 M55）', () => {
  const h = engineHarness();
  let full = true;
  const engine = h.make({
    enqueue: (declaration, origin, authorization) => {
      if (full) return { ok: false, text: '未登记：待发意图已满（50 条），等调度器处理后再试。' };
      h.enqueued.push({ declaration, origin, authorization });
      return { ok: true, id: 'intent-1', text: '已登记' };
    },
  });
  engine.attach();
  h.clock.advance(MINUTE);
  const first = engine.tick();
  assert.equal(first.intents, 0);
  assert.equal(Object.keys(engine.snapshot('m1').occurrences).length, 0, '登记失败不该记成已触发');
  full = false;
  h.clock.advance(5_000);
  const second = engine.tick();
  assert.equal(second.intents, 1, `队列腾出位置后要重试：${second.blocked.join(' / ')}`);
});
