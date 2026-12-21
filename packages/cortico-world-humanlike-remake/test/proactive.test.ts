/**
 * 主动联系调度（#11）：
 * - 硬限制：静默时段、最小间隔、每日额度、婉拒退避、同一事件去重；
 * - 全部持久化，跨重启（新实例、同一台账）仍生效；
 * - 台账读失败 fail-closed；
 * - 意图不是发送：包只能登记，实现上下文拿不到 pushEvent；
 * - 发送前复核授权：撤销、过期、宿主重启、包升级/卸载后都不再发；
 * - 反馈只从面板进。
 *
 * 时间用手动双时钟（helpers/clock.ts），不依赖真实定时器。
 */
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ToolBinding } from 'humanlike-playbook-schema';
import {
  AUTHORIZATION_PANEL,
  HUMANLIKE_REMAKE,
  HumanlikeRemakeWorld,
  PROACTIVE_DEFAULTS,
  PROACTIVE_LIMITS,
  PROACTIVE_PANEL,
  PROACTIVE_TYPE,
  ProactiveScheduler,
  type AuthLevel,
  type ProactiveConfig,
  type ProactiveDeclaration,
  type ProactiveFeedbackResult,
  type ProactiveOrigin,
  type ProactiveOutcome,
  type ProactiveSchedulerOptions,
} from '../src/index.ts';
import { readProactiveConfig } from '../src/proactive/config.ts';
import { parseProactiveDeclaration } from '../src/proactive/declaration.ts';
import { invokeProactive } from '../src/proactive/panel.ts';
import type { ProactiveStatus } from '../src/proactive/scheduler.ts';
import { parseProactiveState, type ProactiveRecord } from '../src/proactive/state.ts';
import type {
  ProactiveActionResult,
  ProactiveAuthorization,
  ProactiveAuthorizationCheck,
  ProactiveEnqueue,
} from '../src/proactive/types.ts';
import { HUMANLIKE_REMAKE_CONFIG_GROUP } from '../src/config.ts';
import type { RegisteredImplementation } from '../src/registry.ts';
import { ManualClock } from './helpers/clock.ts';
import { makeFakeHost, type FakeHost } from './helpers/fake-host.ts';
import type { GrantSeed } from './helpers/grants.ts';
import { writeSettings } from './helpers/grants.ts';
import { defaultModule, tempDir, writePack } from './helpers/pack.ts';
import type { ModuleFixture } from './helpers/pack.ts';
import { PACKAGE_DIR, callExec, isFailed, pushIncoming, textOf } from './helpers/world.ts';
import { conversationOfEvent } from '../src/implementations/humanizer.ts';

/* ── 调度器单元夹具 ─────────────────────────────────────────────── */

interface SchedulerHarness {
  readonly clock: ManualClock;
  readonly host: FakeHost;
  readonly cfg: { proactive: ProactiveConfig };
  readonly path: string;
  readonly scheduler: ProactiveScheduler;
  /** 当前启用期；模拟宿主重启时改它。 */
  setEnablement(id: string | undefined): void;
  /** 发送前授权复核的当前结论；测试改它模拟撤销/过期/读不到。 */
  readonly auth: { check: ProactiveAuthorizationCheck };
  /** 同一台账上的新实例：模拟宿主重启（新实例照常 attach）。 */
  make(overrides?: Partial<ProactiveSchedulerOptions>): ProactiveScheduler;
}

const ORIGIN: ProactiveOrigin = {
  pack: { id: 'test-pack', version: '0.1.0' },
  moduleId: 'life',
  toolId: 'proactive',
};

const AUTH_IDENTITY: ProactiveAuthorization = {
  level: 'B',
  sessionId: 'sess-1',
  enablementId: 'enablement-1',
};

/** 登记意图的唯一测试入口：来源与授权身份只有一份。 */
const enqueue = (
  scheduler: ProactiveScheduler,
  declaration: ProactiveDeclaration,
): ProactiveEnqueue => scheduler.enqueue(declaration, ORIGIN, AUTH_IDENTITY);

function schedulerHarness(t: TestContext, overrides: Partial<ProactiveConfig> = {}): SchedulerHarness {
  const dir = tempDir('humanlike-proactive-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'proactive.json');
  // 2026-12-18T02:00:00Z = 上海 10:00。
  const clock = new ManualClock(new Date('2026-12-18T02:00:00Z'));
  const cfg = { proactive: { ...PROACTIVE_DEFAULTS, ...overrides } };
  const host = makeFakeHost();
  let enablementId: string | undefined = 'enablement-1';
  const auth: { check: ProactiveAuthorizationCheck } = { check: { ok: true } };

  const make = (extra: Partial<ProactiveSchedulerOptions> = {}): ProactiveScheduler => {
    const scheduler = new ProactiveScheduler({
      ledgerPath: path,
      timezone: 'Asia/Shanghai',
      clock,
      config: () => cfg.proactive,
      canWrite: () => undefined,
      currentPack: () => ({ id: 'test-pack', version: '0.1.0' }),
      currentEnablement: () => enablementId,
      authorization: () => auth.check,
      ...extra,
    });
    // 默认 active=false：必须显式进入启用期才能发送。
    scheduler.attach();
    return scheduler;
  };

  return {
    clock,
    host,
    cfg,
    path,
    scheduler: make(),
    auth,
    setEnablement: (id) => {
      enablementId = id;
    },
    make,
  };
}

const declare = (eventKey: string, extra: Partial<ProactiveDeclaration> = {}): ProactiveDeclaration => ({
  eventKey,
  content: `提醒：${eventKey}`,
  reason: `因为 ${eventKey}`,
  ...extra,
});

const blockedReason = (outcomes: readonly ProactiveOutcome[]): string =>
  outcomes
    .flatMap((outcome) => (outcome.kind === 'blocked' ? [outcome.reason] : []))
    .join(' / ');

/** 面板反馈成功时取出带数据的那个分支；失败直接让测试失败。 */
const feedbackOf = (result: ProactiveFeedbackResult): Extract<ProactiveFeedbackResult, { ok: true }> => {
  assert.equal(result.ok, true, result.ok ? '' : result.text);
  return result;
};

/* ── 硬限制 ─────────────────────────────────────────────────────── */

test('静默时段不发送：按宿主时区判定，跨午夜，右开区间', async (t) => {
  const h = schedulerHarness(t, { quietStart: '22:00', quietEnd: '08:00' });
  h.clock.setWall(new Date('2026-12-18T15:00:00Z')); // 上海 23:00
  enqueue(h.scheduler, declare('ev-1'));

  const quiet = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(quiet), /静默时段/);

  h.clock.setWall(new Date('2026-12-19T00:00:00Z')); // 上海次日 08:00，右开区间外
  const open = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
  assert.equal(open.filter((outcome) => outcome.kind === 'sent').length, 1);
});

test('静默精确边界：22:00 与 07:59 静默，08:00 与 21:59 放行（非机器本地时区）', async (t) => {
  // 美国东部时间 12 月是 UTC-5；用例不用机器本地时区。
  const cases: ReadonlyArray<readonly [string, string, boolean]> = [
    ['21:59', '2026-12-19T02:59:00Z', false],
    ['22:00', '2026-12-19T03:00:00Z', true],
    ['23:30', '2026-12-19T04:30:00Z', true],
    ['00:30', '2026-12-19T05:30:00Z', true],
    ['07:59', '2026-12-19T12:59:00Z', true],
    ['08:00', '2026-12-19T13:00:00Z', false],
  ];
  for (const [local, instant, quiet] of cases) {
    await t.test(`${local} → ${quiet ? '静默' : '放行'}`, async (sub) => {
      const h = schedulerHarness(sub, { quietStart: '22:00', quietEnd: '08:00' });
      const scheduler = h.make({ timezone: 'America/New_York' });
      h.clock.setWall(new Date(instant));
      enqueue(scheduler, declare(`ev-${local}`));
      const outcomes = await scheduler.pump(h.host);
      if (quiet) {
        assert.equal(h.host.pushed.length, 0);
        assert.match(blockedReason(outcomes), /静默时段/);
      } else {
        assert.equal(h.host.pushed.length, 1);
      }
    });
  }
});

test('间隔未到不发送，到了才发送', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 60 });
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);

  enqueue(h.scheduler, declare('ev-2'));
  h.clock.advance(30 * 60_000);
  const early = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
  assert.match(blockedReason(early), /不足 60 分钟/);

  h.clock.advance(31 * 60_000);
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 2);
});

test('额度用尽不发送，按本地日期清零', async (t) => {
  const h = schedulerHarness(t, {
    dailyQuota: 1,
    minIntervalMinutes: 1,
    quietStart: '00:00',
    quietEnd: '00:00',
  });
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);

  enqueue(h.scheduler, declare('ev-2'));
  h.clock.advance(2 * 60_000);
  const exhausted = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
  assert.match(blockedReason(exhausted), /额度已用尽/);

  h.clock.setWall(new Date('2026-12-18T16:01:00Z')); // 上海次日 00:01
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 2);
});

test('婉拒后间隔拉长，接受后恢复', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 60, backoffMinutes: 30 });
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(h.host);

  h.clock.advance(10 * 60_000);
  const declined = feedbackOf(h.scheduler.feedback('ev-1', false));
  assert.equal(declined.declines, 1);
  assert.equal(declined.effectiveIntervalMinutes, 90);

  enqueue(h.scheduler, declare('ev-2'));
  h.clock.advance(61 * 60_000); // 距发送 71 分钟、距婉拒 61 分钟：基础间隔已过，退避未到
  const backedOff = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
  assert.match(blockedReason(backedOff), /90 分钟/);

  const accepted = feedbackOf(h.scheduler.feedback('ev-1', true));
  assert.equal(accepted.declines, 0);
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 2);
});

test('连续婉拒叠加退避，接受一次清零', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 60, backoffMinutes: 30 });
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(h.host);
  h.clock.advance(60_000);
  assert.equal(feedbackOf(h.scheduler.feedback('ev-1', false)).effectiveIntervalMinutes, 90);
  assert.equal(feedbackOf(h.scheduler.feedback('ev-1', false)).effectiveIntervalMinutes, 120);
  assert.equal(feedbackOf(h.scheduler.feedback('ev-1', true)).effectiveIntervalMinutes, 60);
});

test('同一事件重复意图只发一次', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  assert.equal(enqueue(h.scheduler, declare('ev-1')).ok, true);
  const queued = enqueue(h.scheduler, declare('ev-1'));
  assert.equal(queued.ok, false);
  assert.match(queued.text, /已在待发队列/);

  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);

  h.clock.advance(2 * 60_000);
  const sent = enqueue(h.scheduler, declare('ev-1'));
  assert.equal(sent.ok, false);
  assert.match(sent.text, /已经提醒或婉拒过/);
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
});

test('婉拒也占事件键并留下记录：同一事件不能再登记', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  enqueue(h.scheduler, declare('ev-1'));
  feedbackOf(h.scheduler.feedback('ev-1', false));

  const again = enqueue(h.scheduler, declare('ev-1'));
  assert.equal(again.ok, false);
  assert.match(again.text, /已经提醒或婉拒过/);
  const history = h.scheduler.history(10);
  assert.equal(history[0]?.outcome, 'declined');
});

test('时机偏好未到不发，过期意图丢弃', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  const later = new Date(h.clock.wallNow().getTime() + 60 * 60_000).toISOString();
  enqueue(h.scheduler, declare('ev-later', { notBefore: later }));
  const early = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(early), /时机偏好/);

  h.clock.advance(60 * 60_000);
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);

  const past = new Date(h.clock.wallNow().getTime() - 1000).toISOString();
  enqueue(h.scheduler, declare('ev-expired', { expiresAt: past }));
  const dropped = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
  assert.equal(dropped.filter((outcome) => outcome.kind === 'dropped').length, 1);
});

/* ── 持久化与 fail-closed ───────────────────────────────────────── */

test('重启后额度、间隔与退避仍然生效', async (t) => {
  const h = schedulerHarness(t, {
    dailyQuota: 2,
    minIntervalMinutes: 60,
    backoffMinutes: 30,
  });
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(h.host);
  h.clock.advance(5 * 60_000);
  feedbackOf(h.scheduler.feedback('ev-1', false));

  const restarted = h.make();
  enqueue(restarted, declare('ev-2'));
  h.clock.advance(60 * 60_000); // 距婉拒 60 分钟 < 90
  const backedOff = await restarted.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
  assert.match(blockedReason(backedOff), /90 分钟/);

  h.clock.advance(31 * 60_000); // 距婉拒 91 分钟
  await restarted.pump(h.host);
  assert.equal(h.host.pushed.length, 2);

  enqueue(restarted, declare('ev-3'));
  h.clock.advance(91 * 60_000); // 间隔够了，但额度 2/2
  const exhausted = await restarted.pump(h.host);
  assert.equal(h.host.pushed.length, 2);
  assert.match(blockedReason(exhausted), /额度已用尽/);
});

test('接受一次后跨重启恢复基础间隔', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 60, backoffMinutes: 30 });
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(h.host);
  h.clock.advance(10 * 60_000);
  feedbackOf(h.scheduler.feedback('ev-1', false)); // 退避到 90 分钟
  feedbackOf(h.scheduler.feedback('ev-1', true)); // 接受：清零

  const restarted = h.make();
  enqueue(restarted, declare('ev-2'));
  h.clock.advance(51 * 60_000); // 距最后发送 61 分钟：基础间隔已到
  await restarted.pump(h.host);
  assert.equal(h.host.pushed.length, 2, '接受状态跨重启保留，不回到 90 分钟');
});

test('台账读失败 fail-closed：不登记也不发送，修好后恢复', async (t) => {
  const h = schedulerHarness(t);
  writeFileSync(h.path, '{ 这不是 JSON');

  const rejected = enqueue(h.scheduler, declare('ev-1'));
  assert.equal(rejected.ok, false);
  assert.match(rejected.text, /不可读/);

  const outcomes = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(outcomes), /不是合法 JSON/);
  assert.match(h.scheduler.status().ledgerError ?? '', /不是合法 JSON/);
  assert.throws(() => h.scheduler.pending(), /不可读/);

  rmSync(h.path); // 修好 = 回到空账本
  assert.equal(enqueue(h.scheduler, declare('ev-1')).ok, true);
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
});

test('台账里有损坏记录同样 fail-closed，不当成空账本', async (t) => {
  const h = schedulerHarness(t);
  writeFileSync(
    h.path,
    JSON.stringify({
      version: 1,
      queue: [{ id: 'broken' }],
      sentKeys: [],
      history: [],
      declines: 0,
      sentToday: 0,
    }),
  );
  const outcomes = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(outcomes), /损坏/);
});

test('台账的时间/日期字段解析不出就拒绝整份台账', () => {
  const base = { version: 1, queue: [], sentKeys: [], history: [], declines: 0, sentToday: 0 };
  for (const field of ['lastSentAt', 'lastDeclineAt']) {
    const parsed = parseProactiveState({ ...base, [field]: '不是时间' });
    assert.equal(parsed.ok, false, `${field} 必须拒绝`);
    if (!parsed.ok) assert.match(parsed.reason, /时间/);
  }
  // 2026-02-30 形状像日期但不是真实日期。
  assert.equal(parseProactiveState({ ...base, day: '2026-02-30' }).ok, false);
  assert.equal(parseProactiveState({ ...base, day: '2026-12-18' }).ok, true);
  const badRecord = {
    id: 'i',
    eventKey: 'e',
    content: 'c',
    reason: 'r',
    pack: { id: 'p', version: '1' },
    moduleId: 'm',
    toolId: 't',
    outcome: 'sent',
    at: '不是时间',
  };
  assert.equal(parseProactiveState({ ...base, history: [badRecord] }).ok, false);
});

test('手写 unknown 台账：预留已落盘但推送前后中断，都不再重发', async (t) => {
  const h = schedulerHarness(t);
  // 两种中断在盘上留下同一种事实：事件键已占位、队列已出、历史里是 unknown。
  writeFileSync(
    h.path,
    JSON.stringify({
      version: 1,
      queue: [],
      sentKeys: ['ev-1'],
      history: [
        {
          id: 'intent-old',
          eventKey: 'ev-1',
          content: '旧提醒',
          reason: '旧理由',
          pack: { id: 'test-pack', version: '0.1.0' },
          moduleId: 'life',
          toolId: 'proactive',
          sessionId: 'sess-1',
          outcome: 'unknown',
          at: '2026-12-18T01:00:00Z',
          note: '已预留发送，结果未落账',
        },
      ],
      declines: 0,
      sentToday: 1,
      lastSentAt: '2026-12-18T01:00:00Z',
    }),
  );
  const again = enqueue(h.scheduler, declare('ev-1'));
  assert.equal(again.ok, false, '已占位的事件键不再登记');
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0, '结果未知绝不补发');
});

test('已提醒键不淘汰：超过旧上限 1000 条后最早的事件仍被记住', async (t) => {
  const h = schedulerHarness(t);
  const keys = Array.from({ length: 1001 }, (_item, index) => `ev-${index}`);
  writeFileSync(
    h.path,
    JSON.stringify({ version: 1, queue: [], sentKeys: keys, history: [], declines: 0, sentToday: 0 }),
  );
  const parsed = parseProactiveState(
    JSON.parse(
      // 与上面同一份台账：这里只验证解析保留全部键。
      JSON.stringify({ version: 1, queue: [], sentKeys: keys, history: [], declines: 0, sentToday: 0 }),
    ),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.sentKeys.length, 1001);

  const oldest = enqueue(h.scheduler, declare(keys[0] ?? 'ev-0'));
  assert.equal(oldest.ok, false, '最早的键没有被淘汰');
});

test('配置不合法或时区不合法都 fail-closed，不回落默认值', async (t) => {
  const h = schedulerHarness(t);
  enqueue(h.scheduler, declare('ev-1'));
  h.cfg.proactive = { ...PROACTIVE_DEFAULTS, minIntervalMinutes: 0 };
  const badConfig = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(badConfig), /配置/);

  h.cfg.proactive = { ...PROACTIVE_DEFAULTS };
  const badZone = h.make({ timezone: 'Not/AZone' });
  const zoneOutcomes = await badZone.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(zoneOutcomes), /时区/);
});

test('配置读取：显式 null 与未知键都拒绝，缺省才用默认值', () => {
  assert.equal(readProactiveConfig({ enabled: null }).ok, false);
  assert.equal(readProactiveConfig({ quietStart: null }).ok, false);
  assert.equal(readProactiveConfig({ dailyQuota: null }).ok, false);
  assert.equal(readProactiveConfig({ unknownKey: 1 }).ok, false);
  assert.equal(readProactiveConfig({ dailyQuota: 0 }).ok, false);
  const ok = readProactiveConfig({ dailyQuota: 3 });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.value.dailyQuota, 3);
});

test('defaults() 每次给新的嵌套 proactive 对象，实例之间不共享', () => {
  const first = HUMANLIKE_REMAKE.defaults();
  const second = HUMANLIKE_REMAKE.defaults();
  assert.notEqual(first.proactive, second.proactive);
  if (first.proactive !== undefined) first.proactive.enabled = false;
  assert.equal(second.proactive?.enabled, true);
});

test('声明解析：每一类错误都拒绝，成功时规范化时间', () => {
  const valid = { eventKey: 'k', content: 'c', reason: 'r' };
  const cases: ReadonlyArray<readonly [Record<string, unknown>, RegExp]> = [
    [{ content: 'c', reason: 'r' }, /eventKey/],
    [{ ...valid, eventKey: 'a\u0000b' }, /eventKey/],
    [{ ...valid, eventKey: 'k'.repeat(129) }, /eventKey/],
    [{ ...valid, eventKey: '周五晚上一起去吃火锅' }, /eventKey/],
    [{ ...valid, eventKey: 'has space' }, /eventKey/],
    [{ ...valid, content: '' }, /content/],
    [{ ...valid, content: 'x'.repeat(2001) }, /content/],
    [{ ...valid, reason: '' }, /reason/],
    [{ ...valid, reason: 'y'.repeat(501) }, /reason/],
    [{ ...valid, notBefore: '不是时间' }, /notBefore/],
    [{ ...valid, expiresAt: '不是时间' }, /expiresAt/],
    [{ ...valid, notBefore: '2026-01-02T00:00:00Z', expiresAt: '2026-01-01T00:00:00Z' }, /expiresAt/],
  ];
  for (const [args, pattern] of cases) {
    const parsed = parseProactiveDeclaration(args);
    assert.equal(parsed.ok, false, JSON.stringify(args));
    if (!parsed.ok) assert.match(parsed.reason, pattern);
  }
  const parsed = parseProactiveDeclaration({ ...valid, notBefore: '2026-01-01T08:00:00+08:00' });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.notBefore, '2026-01-01T00:00:00.000Z');
});

test('推送失败记结果未知，同一事件绝不重发', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  const failing: FakeHost = {
    ...h.host,
    pushEvent: async () => {
      throw new Error('总线坏了');
    },
  };
  enqueue(h.scheduler, declare('ev-1'));
  const outcomes = await h.scheduler.pump(failing);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'unknown').length, 1);

  const again = enqueue(h.scheduler, declare('ev-1'));
  assert.equal(again.ok, false, '已占位的事件键不再登记');

  h.clock.advance(2 * 60_000);
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0, '结果未知不补发');
  const unknown = h.scheduler.history(10).find((record) => record.eventKey === 'ev-1');
  assert.equal(unknown?.outcome, 'unknown');
});

test('写权不在本世界时不登记、不发送', async (t) => {
  const h = schedulerHarness(t);
  const blocked = h.make({ canWrite: () => '旧版人味正在运行' });
  const rejected = enqueue(blocked, declare('ev-1'));
  assert.equal(rejected.ok, false);
  assert.match(rejected.text, /写权/);
  const outcomes = await blocked.pump(h.host);
  assert.match(blockedReason(outcomes), /写权/);
  assert.equal(h.host.pushed.length, 0);
});

test('推送等待期间登记的新意图不被旧快照覆盖', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  let enqueuedDuringSend = false;
  const host: FakeHost = {
    ...h.host,
    pushEvent: async (input, opts) => {
      if (!enqueuedDuringSend) {
        enqueuedDuringSend = true;
        // pushEvent 在途时又登记一条：发送结束后的回执更新不能覆盖它。
        assert.equal(enqueue(h.scheduler, declare('ev-2')).ok, true);
      }
      return h.host.pushEvent(input, opts);
    },
  };
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(host);
  assert.equal(h.host.pushed.length, 1);
  assert.deepEqual(
    h.scheduler.pending().map((intent) => intent.eventKey),
    ['ev-2'],
  );
});

test('推送等待期间跑过删除级联：回执不把明文写回去（审查 H35）', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  const marker = '[已删除：正文已脱敏]';
  let redacted = false;
  const host: FakeHost = {
    ...h.host,
    pushEvent: async (input, opts) => {
      if (!redacted) {
        redacted = true;
        // 推送在途时删除级联把预留记录的正文换成占位符。
        h.scheduler.redactDeletion(() => true, marker);
      }
      return h.host.pushEvent(input, opts);
    },
  };
  enqueue(h.scheduler, declare('ev-1'));
  await h.scheduler.pump(host);
  assert.equal(h.host.pushed.length, 1);
  const record = h.scheduler.history(10).find((item) => item.eventKey === 'ev-1');
  assert.ok(record);
  assert.equal(record.outcome, 'sent', '结局仍要落账');
  assert.equal(record.content, marker, '正文必须保持脱敏');
  assert.equal(record.reason, marker, '理由必须保持脱敏');
});

/* ── 启用期、授权与代次 ─────────────────────────────────────────── */

test('detach 之后不再发送；重新 attach 才恢复', async (t) => {
  const h = schedulerHarness(t);
  enqueue(h.scheduler, declare('ev-1'));
  h.scheduler.detach();
  const blocked = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(blocked), /已停止|换代/);

  h.scheduler.attach();
  await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 1);
});

test('授权复核：失效的意图被丢弃，暂时读不到则整轮不发', async (t) => {
  const h = schedulerHarness(t);
  enqueue(h.scheduler, declare('ev-1'));
  h.auth.check = { ok: false, reason: '授权台账读不了', disposition: 'block' };
  const blocked = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.match(blockedReason(blocked), /读不了/);
  assert.equal(h.scheduler.pending().length, 1, '暂时读不到不丢意图');

  h.auth.check = { ok: false, reason: '授权已撤销', disposition: 'drop' };
  const dropped = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.equal(dropped.filter((outcome) => outcome.kind === 'dropped').length, 1);
  assert.equal(h.scheduler.pending().length, 0);
});

test('启用期变化（宿主重启）后旧意图作废', async (t) => {
  const h = schedulerHarness(t);
  enqueue(h.scheduler, declare('ev-1'));
  h.setEnablement('enablement-2');
  const outcomes = await h.scheduler.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'dropped').length, 1);
  assert.equal(h.scheduler.pending().length, 0);
});

test('没有挂载包时 fail-closed：旧意图不发送', async (t) => {
  const h = schedulerHarness(t);
  enqueue(h.scheduler, declare('ev-1'));
  const noPack = h.make({ currentPack: () => undefined });
  const outcomes = await noPack.pump(h.host);
  assert.equal(h.host.pushed.length, 0);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'dropped').length, 1);
});

/* ── 面板 ───────────────────────────────────────────────────────── */

test('面板：state/pending/history 只读，cancel 返回 ok 并留记录，失败不冒充成功', async (t) => {
  const h = schedulerHarness(t);
  enqueue(h.scheduler, declare('ev-1'));
  const invoke = (method: string, args: unknown[]): unknown =>
    invokeProactive(h.scheduler, { assertWritable: () => {} }, method, args);

  const state = invoke('state', []) as ProactiveStatus;
  assert.equal(state.pending.length, 1);
  assert.equal(state.config?.dailyQuota, PROACTIVE_DEFAULTS.dailyQuota);
  assert.equal((invoke('pending', []) as unknown[]).length, 1);
  assert.equal((invoke('history', [10]) as unknown[]).length, 0);

  const cancelled = invoke('cancel', ['ev-1']) as ProactiveActionResult;
  assert.equal(cancelled.ok, true);
  assert.equal((invoke('pending', []) as unknown[]).length, 0);
  const history = invoke('history', [10]) as ProactiveRecord[];
  assert.equal(history[0]?.outcome, 'cancelled');

  const again = invoke('cancel', ['ev-1']) as ProactiveActionResult;
  assert.equal(again.ok, false, '第二次撤销必须报告失败');
  const missing = invoke('feedback', ['nope', false]) as ProactiveFeedbackResult;
  assert.equal(missing.ok, false, '没有记录的事件不能记反馈');
});

/* ── 世界集成：意图不是发送、包不能绕过 ─────────────────────────── */

interface WorldHarness {
  readonly world: HumanlikeRemakeWorld;
  readonly host: FakeHost;
  readonly clock: ManualClock;
  readonly cfg: {
    enabled: boolean;
    activePack: string;
    packsRoot: string;
    proactive: ProactiveConfig;
  };
  readonly dataDir: string;
  readonly botDir: string;
  readonly proactivePath: string;
}

interface WorldHarnessOptions {
  readonly modules?: readonly ModuleFixture[];
  /** 面板字段：模块 enabledBy 引用的键必须在这里声明。 */
  readonly panelKeys?: readonly string[];
  readonly grants?: readonly GrantSeed[];
  readonly implementations?: ReadonlyMap<string, RegisteredImplementation>;
  readonly proactive?: Partial<ProactiveConfig>;
}

/** 一个绑定 builtin.proactive_intent 的模块；参数声明与实现约定一致。 */
const proactiveModule = (): ModuleFixture =>
  defaultModule({
    id: 'life',
    inject: ['tool_receipt'],
    tools: [
      {
        id: 'proactive',
        implementation: 'builtin.proactive_intent',
        permissions: ['proactive.contact'],
        input: {
          type: 'object',
          properties: {
            eventKey: { type: 'string' },
            content: { type: 'string' },
            reason: { type: 'string' },
            notBefore: { type: 'string' },
            expiresAt: { type: 'string' },
          },
          required: ['eventKey', 'content', 'reason'],
          additionalProperties: false,
        },
      },
    ],
  });

const GRANT_WINDOW = {
  grantedAt: new Date('2026-12-18T01:00:00Z'),
  // A 级授权有 24 小时上限；留足本文件所有用例走完的余量。
  expiresAt: new Date('2026-12-18T20:00:00Z'),
};

function worldOptions(
  dataDir: string,
  botDir: string,
  cfg: WorldHarness['cfg'],
  clock: ManualClock,
  options: WorldHarnessOptions,
): ConstructorParameters<typeof HumanlikeRemakeWorld>[0] {
  return {
    cfg,
    botDir,
    dataDir,
    packageDir: PACKAGE_DIR,
    timezone: 'Asia/Shanghai',
    clock,
    // 测试缝：把 proactive 工具按 A 级处理，才能用会话级授权走通 exec。
    levelOfTool: (_binding: ToolBinding): AuthLevel => 'A',
    ...(options.implementations === undefined ? {} : { implementations: options.implementations }),
  };
}

async function worldHarness(t: TestContext, options: WorldHarnessOptions = {}): Promise<WorldHarness> {
  const dataDir = tempDir('humanlike-proactive-world-');
  const botDir = tempDir('humanlike-proactive-bot-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(botDir, { recursive: true, force: true });
  });
  writeFileSync(
    join(botDir, 'config.json'),
    JSON.stringify({ worlds: { humanlike: { enabled: false } } }),
  );

  const packsRoot = join(dataDir, 'humanlike-remake', 'packs');
  writePack(packsRoot, {
    modules: options.modules ?? [proactiveModule()],
    ...(options.panelKeys === undefined ? {} : { panelKeys: options.panelKeys }),
  });

  const grants = options.grants ?? [{ toolId: 'proactive', moduleId: 'life' }];
  writeSettings(join(dataDir, 'humanlike-remake', 'settings.json'), {
    grants: grants.map((grant) => ({ ...GRANT_WINDOW, ...grant })),
  });

  const clock = new ManualClock(new Date('2026-12-18T02:00:00Z')); // 上海 10:00
  const cfg = {
    enabled: true,
    activePack: 'test-pack',
    packsRoot: '',
    proactive: {
      ...PROACTIVE_DEFAULTS,
      quietStart: '00:00',
      quietEnd: '00:00',
      // 默认关掉：测试显式打开后再 pump，避免真实定时器抢跑。
      enabled: false,
      ...options.proactive,
    },
  };
  const world = new HumanlikeRemakeWorld(worldOptions(dataDir, botDir, cfg, clock, options));
  t.after(async () => {
    await world.stop();
  });
  const host = makeFakeHost();
  await world.start(host);
  return {
    world,
    host,
    clock,
    cfg,
    dataDir,
    botDir,
    proactivePath: join(dataDir, 'humanlike-remake', 'proactive.json'),
  };
}

const execProactive = (
  h: WorldHarness,
  args: Record<string, unknown>,
  operationId = 'op-1',
) =>
  callExec(h.world, {
    operationId,
    packVersion: '0.1.0',
    moduleId: 'life',
    toolId: 'proactive',
    args,
  });

const reminder = (eventKey: string, content = '该起来活动一下了。'): Record<string, unknown> => ({
  eventKey,
  content,
  reason: '已经坐了很久',
});

const proactiveInvoke = async (
  world: HumanlikeRemakeWorld,
  method: string,
  args: unknown[],
): Promise<unknown> => {
  const invoke = world.webUi().invoke;
  assert.ok(invoke, '面板 RPC 已声明');
  return invoke(PROACTIVE_PANEL, method, args);
};

test('意图不是发送：exec 只登记，调度器 pump 才经 pushEvent 发出', async (t) => {
  const h = await worldHarness(t);
  const outcome = await execProactive(h, reminder('ev-1'));
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /已登记.*尚未发送/);
  assert.equal(h.host.pushed.length, 0, '登记意图不等于发送');

  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 1);
  const sent = h.host.pushed[0];
  assert.ok(sent);
  assert.equal(sent.type, PROACTIVE_TYPE);
  assert.equal(sent.origin, 'internal', '壳自己产生的内容按内部事件投递');
  assert.equal(sent.tags, undefined, '既不是状态快照，也不是对外发言的播放结果');
  assert.equal(sent.text, '该起来活动一下了。');
  assert.equal(sent.meta?.['eventKey'], 'ev-1');
});

test('同一事件重复登记：exec 返回失败回执，不再伪装成功', async (t) => {
  const h = await worldHarness(t);
  const first = await execProactive(h, reminder('ev-1', '第一句'), 'op-1');
  assert.equal(isFailed(first), false, textOf(first));
  // 内容不同 → 去重键不同，真的会执行到登记；事件键相同 → 登记被拒。
  const second = await execProactive(h, reminder('ev-1', '第二句'), 'op-2');
  assert.equal(isFailed(second), true);
  assert.match(textOf(second), /未登记/);
});

test('包绑定的实现拿不到 pushEvent（绕过通道不存在）', async (t) => {
  let seen: Record<string, unknown> | undefined;
  const probe: RegisteredImplementation = {
    id: 'builtin.local_dictionary',
    description: '探测实现上下文',
    permissions: ['dictionary.read_current_session'],
    async run(_args, ctx) {
      seen = ctx as unknown as Record<string, unknown>;
      return { text: '探测完成' };
    },
  };
  const h = await worldHarness(t, {
    modules: [defaultModule({ id: 'lookup', tools: [{ id: 'lookup_local' }] })],
    grants: [{ toolId: 'lookup_local' }],
    implementations: new Map([['builtin.local_dictionary', probe]]),
  });

  const outcome = await callExec(h.world, {
    operationId: 'op-probe',
    packVersion: '0.1.0',
    moduleId: 'lookup',
    toolId: 'lookup_local',
    args: { term: '蓝灯' },
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));

  const context = seen as Record<string, unknown> | undefined;
  assert.ok(context, '实现确实拿到了上下文');
  assert.equal('pushEvent' in context, false);
  assert.equal('host' in context, false);
  assert.equal('store' in context, true, '只读事件库仍然可用');
});

test('反馈只从面板进：婉拒拉长间隔，接受恢复', async (t) => {
  const h = await worldHarness(t);
  const outcome = await execProactive(h, reminder('ev-1', '该休息了。'));
  assert.equal(isFailed(outcome), false, textOf(outcome));

  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 1);

  const declined = (await proactiveInvoke(h.world, 'feedback', ['ev-1', false])) as ProactiveFeedbackResult;
  const declinedOk = feedbackOf(declined);
  assert.equal(declinedOk.declines, 1);
  assert.equal(declinedOk.effectiveIntervalMinutes, 90);

  const accepted = (await proactiveInvoke(h.world, 'feedback', ['ev-1', true])) as ProactiveFeedbackResult;
  const acceptedOk = feedbackOf(accepted);
  assert.equal(acceptedOk.declines, 0);
  assert.equal(acceptedOk.effectiveIntervalMinutes, 60);
});

/* ── 世界集成：授权撤销/过期/重启/卸载 ─────────────────────────── */

test('授权撤销后不再发送', async (t) => {
  const h = await worldHarness(t);
  await execProactive(h, reminder('ev-1'));

  const grants = (await h.world.webUi().invoke?.('authorization', 'grants', [])) as Array<{ key: string }>;
  assert.equal(grants.length, 1);
  await h.world.webUi().invoke?.('authorization', 'revoke', [grants[0]?.key]);

  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  const outcomes = await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 0);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'dropped').length, 1);
  assert.equal(((await proactiveInvoke(h.world, 'pending', [])) as unknown[]).length, 0);
});

test('授权过期后不再发送', async (t) => {
  const h = await worldHarness(t);
  await execProactive(h, reminder('ev-1'));

  // 授权夹具 20:00Z 到期；拨到之后（上海次日 05:00，非静默）。
  h.clock.setWall(new Date('2026-12-18T21:00:00Z'));
  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  const outcomes = await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 0);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'dropped').length, 1);
});

test('宿主重启（新启用期）后不再发送', async (t) => {
  const h = await worldHarness(t);
  await execProactive(h, reminder('ev-1'));
  await h.world.stop();

  const second = new HumanlikeRemakeWorld(
    worldOptions(h.dataDir, h.botDir, h.cfg, h.clock, {}),
  );
  await second.start(h.host);
  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  await second.pumpProactive();
  // 丢弃可能发生在 start 的后台 pump 里；断言效果而不是某一次调用的返回值。
  assert.equal(h.host.pushed.length, 0);
  assert.equal(((await proactiveInvoke(second, 'pending', [])) as unknown[]).length, 0);
  const history = (await proactiveInvoke(second, 'history', [10])) as ProactiveRecord[];
  assert.equal(history[0]?.outcome, 'dropped');
  assert.match(history[0]?.note ?? '', /启用期/);
  await second.stop();
});

test('切包/卸载后旧意图作废，不再发送', async (t) => {
  const h = await worldHarness(t);
  await execProactive(h, reminder('ev-1'));

  h.cfg.activePack = 'no-such-pack';
  h.world.refresh();
  const outcomes = await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 0);
  assert.ok(outcomes.some((outcome) => outcome.kind === 'dropped'));
  assert.equal(((await proactiveInvoke(h.world, 'pending', [])) as unknown[]).length, 0);
});

test('配置组声明六项主动联系设置：中文标题、说明与上下限', () => {
  const props = HUMANLIKE_REMAKE_CONFIG_GROUP.schema.properties;
  const keys = [
    'proactive.enabled',
    'proactive.quietStart',
    'proactive.quietEnd',
    'proactive.minIntervalMinutes',
    'proactive.dailyQuota',
    'proactive.backoffMinutes',
  ];
  const prefix = 'worlds.humanlike-remake.';
  for (const key of keys) {
    const prop = props[`${prefix}${key}`];
    assert.ok(prop, `缺少配置项 ${key}`);
    assert.match(prop.title, /[\u4e00-\u9fa5]/, `${key} 的标题要是中文`);
    assert.ok((prop.description ?? '') !== '', `${key} 要有说明`);
  }
  assert.equal(props[`${prefix}proactive.minIntervalMinutes`]?.minimum, PROACTIVE_LIMITS.minIntervalMinutes.min);
  assert.equal(props[`${prefix}proactive.minIntervalMinutes`]?.maximum, PROACTIVE_LIMITS.minIntervalMinutes.max);
  assert.equal(props[`${prefix}proactive.dailyQuota`]?.minimum, PROACTIVE_LIMITS.dailyQuota.min);
  assert.equal(props[`${prefix}proactive.dailyQuota`]?.maximum, PROACTIVE_LIMITS.dailyQuota.max);
  assert.equal(props[`${prefix}proactive.backoffMinutes`]?.minimum, PROACTIVE_LIMITS.backoffMinutes.min);
  assert.equal(props[`${prefix}proactive.backoffMinutes`]?.maximum, PROACTIVE_LIMITS.backoffMinutes.max);
});

test('模块停用后不发送：发送路径核对停用，重新启用后新意图可发', async (t) => {
  const h = await worldHarness(t, {
    modules: [{ ...proactiveModule(), enabledBy: 'life.enabled' }],
    panelKeys: ['life.enabled'],
  });
  const first = await execProactive(h, reminder('ev-1'), 'op-1');
  assert.equal(isFailed(first), false, textOf(first));

  const invoke = h.world.webUi().invoke;
  assert.ok(invoke);
  await invoke(AUTHORIZATION_PANEL, 'setModule', [{ key: 'life.enabled', enabled: false }]);

  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  const outcomes = await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 0, '模块停用时不发送');
  assert.ok(outcomes.some((outcome) => outcome.kind === 'dropped'));
  assert.equal(((await proactiveInvoke(h.world, 'pending', [])) as unknown[]).length, 0);

  // 重新启用不复活旧意图（它已按失效丢弃）：新意图才会发送。
  await invoke(AUTHORIZATION_PANEL, 'setModule', [{ key: 'life.enabled', enabled: true }]);
  const second = await execProactive(h, reminder('ev-2'), 'op-2');
  assert.equal(isFailed(second), false, textOf(second));
  await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 1, '重新启用后新意图可发');
});


/* ── 发送前复核：台账坏了要拦、模块没了要丢（审查 M58 / M59） ──── */

test('台账读不出来时意图被拦住而不是丢掉：修好后还能发（审查 M58）', async (t) => {
  const h = await worldHarness(t);
  const outcome = await execProactive(h, reminder('ev-blocked'));
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const settingsPath = join(h.dataDir, 'humanlike-remake', 'settings.json');
  const good = readFileSync(settingsPath, 'utf8');
  writeFileSync(settingsPath, '{ 坏档', 'utf8');
  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  h.world.refresh();
  await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 0, '台账坏了不发');
  const queueOf = (): unknown[] =>
    (JSON.parse(readFileSync(h.proactivePath, 'utf8')) as { queue: unknown[] }).queue;
  assert.equal(queueOf().length, 1, '读不出台账要拦住（可恢复），不是丢掉');
  writeFileSync(settingsPath, good, 'utf8');
  h.world.refresh();
  await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 1, '台账修好后照发');
});

test('模块已不在有效包里：旧意图与旧授权也不再发（审查 M59）', async (t) => {
  const h = await worldHarness(t);
  const outcome = await execProactive(h, reminder('ev-gone'));
  assert.equal(isFailed(outcome), false, textOf(outcome));
  // 同 id 同版本重写出一个没有 life 模块的包：授权键还在，模块没了。
  writePack(join(h.dataDir, 'humanlike-remake', 'packs'), {
    modules: [defaultModule({ id: 'other', tools: [{ id: 'read' }] })],
  });
  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  h.world.refresh();
  await h.world.pumpProactive();
  assert.equal(h.host.pushed.length, 0, '模块不在有效包里就不发');
  const queue = (JSON.parse(readFileSync(h.proactivePath, 'utf8')) as { queue: unknown[] }).queue;
  assert.equal(queue.length, 0, '这条意图按失效丢弃');
});

/* ── 事件键里的原话也要脱敏（审查 M43）─────────────────────────── */

test('历史里写在事件键上的原话一并脱敏，已发键不再留着它', async (t) => {
  const h = schedulerHarness(t, { minIntervalMinutes: 1 });
  const marker = '[已删除：正文已脱敏]';
  const prose = '周五晚上一起去吃火锅';
  // 旧包可能把原话写进 eventKey：正文干净，只有键里有。
  enqueue(h.scheduler, declare(prose, { content: '提醒：见约定', reason: '到点了' }));
  await h.scheduler.pump(h.host);
  const sent = h.scheduler.history(10).find((record) => record.eventKey === prose);
  assert.ok(sent, '先确认真的发出去了');
  const report = h.scheduler.redactDeletion((text) => text.includes('火锅'), marker);
  assert.equal(report.history, 1);
  const after = h.scheduler.history(10)[0];
  assert.ok(after);
  assert.equal(after.eventKey, marker, '事件键本身就是原话的验证器');
  assert.equal(after.content, marker);
  // 已发键里摘掉了原话：同一个键不再被当成「已提醒过」。
  assert.equal(
    enqueue(h.scheduler, declare(prose, { content: '提醒：见约定', reason: '到点了' })).ok,
    true,
    '原话键要从 sentKeys 里摘掉',
  );
});

test('待发队列里只有事件键命中原话时也要作废', async (t) => {
  const h = schedulerHarness(t, { quietStart: '00:00', quietEnd: '23:59' });
  const prose = '周五晚上一起去吃火锅';
  enqueue(h.scheduler, declare(prose, { content: '提醒：见约定', reason: '到点了' }));
  assert.equal(h.scheduler.pending().length, 1);
  const report = h.scheduler.redactDeletion((text) => text.includes('火锅'), '[已删除]');
  assert.equal(report.queue, 1);
  assert.deepEqual(h.scheduler.pending(), [], '命中事件键的意图不能留在队列里');
});

test('主动联系事件带谈话键：口风校准按私聊归档，不落孤儿会话（审查 M26）', async (t) => {
  const h = await worldHarness(t);
  // 先让这个人的私聊来信产生当轮事实：谈话键是 private:u-a，宿主会话键是 sess-1。
  await pushIncoming(h.host, '在吗', { senderKey: 'private:u-a', sessionKey: 'sess-1' });
  await h.host.renderNext();
  const outcome = await execProactive(h, reminder('ev-conv'));
  assert.equal(isFailed(outcome), false, textOf(outcome));
  h.cfg.proactive = { ...h.cfg.proactive, enabled: true };
  await h.world.pumpProactive();
  const sent = h.host.pushed.at(-1);
  assert.ok(sent);
  assert.equal(sent.meta?.['conv'], 'private:u-a', JSON.stringify(sent.meta));
  assert.equal(conversationOfEvent(sent), 'private:u-a', '口风校准要归到这个私聊，不是宿主会话');
});
