/**
 * 话题暂停与约定版本（threads.json v4）的实现级行为（#129）。
 *
 * 规格依据：#113「话题暂停与宿主暂停」+ 裁决 #86/#73；派单帖 2027-01-02。
 * 全部直接调用实现与导出的领取/标记纯函数（不经模型、不出网）；状态用内存档。
 *
 * 覆盖验收（对应 #129 的 10 条 AC）：
 * - v2/v3→v4 迁移：旧档每条话头补默认约定版本；读入时已经到期的开着话头盖已提示
 *   （升级不重放逾期约定），还没到期的照常到期提醒一次；迁移一次，保留不删；
 * - 约定版本：新建 =1；revise 改 followAfter → +1（改回原时间也 +1）；
 *   pause/resume/resolve/重启/重复唤醒不换版本；
 * - 去重键 = 包+模块+会话+发言人+话头+版本：同版本最多主动提一次（markThreadOffered）；
 * - 原子领取：claim 占位先落盘；并发窗口内第二次领取跳过（最多一条）；
 *   崩溃恢复：占位超时后可复领；标记已提示后永不复领；
 * - 定向唤醒带身份+版本：版本不符直接丢弃（旧回调失效）；
 * - 作用域授权：与回忆路径同一 decideTogether 判定，工作场景领取为空且不领取不标记；
 * - 两类暂停互不混淆：话题暂停挡提示，宿主闸（gate）也挡提示，解除闸不清除话题暂停；
 * - 换发言人不得看到（共用同一份存储断言）；
 * - flows 有效性走可选复核接口（flowValid），不传＝恒有效，不越界实现 #119。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImplementationContext } from '../src/registry.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import {
  claimDueThread,
  markThreadOffered,
  type ClaimResult,
} from '../src/implementations/together-v4.ts';
import { makeFakeHost } from './helpers/fake-host.ts';

interface Fixture {
  readonly ctx: ImplementationContext;
  readonly files: Map<string, unknown>;
}

function fixture(sessionId = 'sess-a', speaker = 'u-a'): Fixture {
  const files = new Map<string, unknown>();
  return { ctx: contextOn(files, sessionId, speaker), files };
}

/** 在给定存储上构造一个上下文：换会话/发言人时与另一方共用同一份档。 */
function contextOn(
  files: Map<string, unknown>,
  sessionId = 'sess-a',
  speaker = 'u-a',
): ImplementationContext {
  return {
    store: makeFakeHost().store,
    sessionId,
    senderKeys: new Set([`private:${speaker}`]),
    speakerIds: new Set([speaker]),
    triggers: new Set<string>(),
    state: {
      read: (name) => files.get(name),
      write: (name, value) => {
        files.set(name, structuredClone(value));
      },
    },
    now: new Date('2027-01-05T00:00:00Z'),
    timezone: 'UTC',
  };
}

/** 读出一份 fixture 存储里 sess-a/u-a 的指定话头。 */
function readThread(files: Map<string, unknown>, id: string): Record<string, unknown> {
  const data = files.get('threads') as {
    byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
  };
  const thread = data.byScope[scopeKey('sess-a')]!.threads.find((item) => item['id'] === id);
  assert.ok(thread, `话头存在：${id}`);
  return thread!;
}

async function run(
  id: string,
  args: Record<string, unknown>,
  ctx: ImplementationContext,
): Promise<{ text: string; failed?: boolean }> {
  const implementation = IMPLEMENTATIONS.get(id);
  assert.ok(implementation, `实现已登记：${id}`);
  return implementation.run(args, ctx);
}

const scopeKey = (session: string, speaker = 'u-a'): string => JSON.stringify([session, speaker]);

/** 记一条带 followAfter 的话头，返回它的编号。 */
async function noteThread(
  ctx: ImplementationContext,
  text: string,
  followAfter: string,
): Promise<string> {
  const result = await run('builtin.together_note', { text, thread: true, followAfter }, ctx);
  assert.match(result.text, /话头 \[(t\d+)\]/);
  const id = /\[(t\d+)\]/.exec(result.text)?.[1];
  assert.ok(id, `能从回执里拿到话头编号：${result.text}`);
  return id;
}

const OK: ClaimResult = { ok: true, pick: undefined };

test('v4 迁移（口径 B）：v3 旧档读入补默认约定版本；已到期的旧话头盖已提示，未到期的不盖；写盘升到版本 4', async () => {
  const { ctx, files } = fixture();
  files.set('threads', {
    version: 3,
    nextId: 5,
    byScope: {
      [scopeKey('sess-a')]: {
        moments: [{ at: '2026-12-01T00:00:00.000Z', text: '旧经历' }],
        threads: [
          { id: 't1', text: '已到期旧话头', followAfter: '2027-01-01T00:00:00.000Z' },
          { id: 't2', text: '无约定话头' },
          { id: 't3', text: '未到期旧话头', followAfter: '2027-02-01T00:00:00.000Z' },
        ],
        pauses: [{ topic: '旧暂停', at: '2026-12-01T00:00:00.000Z' }],
      },
    },
  });

  // 一次普通写入触发迁移落盘；迁移本身不产生任何提示（不批量重放逾期约定）。
  await run('builtin.together_note', { text: '迁移期间的新经历' }, ctx);

  const data = files.get('threads') as {
    version: number;
    byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
  };
  assert.equal(data.version, 4);
  const threads = data.byScope[scopeKey('sess-a')]!.threads;
  assert.deepEqual(
    threads.map((thread) => thread['id']),
    ['t1', 't2', 't3'],
    '旧话头一条不少',
  );
  assert.equal(threads[0]!['version'], 1, '旧话头补默认约定版本 1');
  assert.equal(threads[1]!['version'], 1);
  assert.equal(threads[2]!['version'], 1);
  assert.equal(threads[0]!['followAfter'], '2027-01-01T00:00:00.000Z', '旧约定时间保留不删');
  assert.equal(threads[0]!['offeredVersion'], 1, '读入时已到期的旧话头盖已提示：升级不重放逾期约定');
  assert.equal(threads[1]!['offeredVersion'], undefined, '没有约定时间的话头不盖章');
  assert.equal(threads[2]!['offeredVersion'], undefined, '读入时未到期的旧话头不盖章：照常到期提醒');
  assert.equal(threads[0]!['claim'], undefined, '迁移不占领取位');

  // 迁移后旧内容照常可读。
  const recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled.text, /已到期旧话头/);
  assert.match(recalled.text, /旧暂停/);
});

test('迁移后领取（口径 B）：已到期的旧话头不补发；未到期的旧话头到期后照常提一次', async () => {
  const { ctx, files } = fixture();
  files.set('threads', {
    version: 3,
    nextId: 4,
    byScope: {
      [scopeKey('sess-a')]: {
        moments: [],
        threads: [
          { id: 't1', text: '逾期旧约定', followAfter: '2027-01-01T00:00:00.000Z' },
          { id: 't2', text: '未来旧约定', followAfter: '2027-02-01T00:00:00.000Z' },
          { id: 't3', text: '无时间旧话头' },
        ],
        pauses: [],
      },
    },
  });

  // 读入时（2027-01-05）t1 已到期 → 迁移盖章已提示；t2 还没到期不盖。
  const first = claimDueThread(ctx, {});
  assert.ok(first.ok && first.pick === undefined, '迁移后旧逾期约定不补发');
  await run('builtin.together_note', { text: '迁移后写一笔' }, ctx);
  assert.equal(readThread(files, 't1')['offeredVersion'], 1, '逾期约定落盘为已提示');
  assert.equal(readThread(files, 't2')['offeredVersion'], undefined, '未来约定未盖章');

  // 到旧约定的时刻：照常提一次；同一版本只提一次。
  const due = claimDueThread(ctx, { now: new Date('2027-02-01T00:00:00Z') });
  assert.ok(due.ok && due.pick, '未到期的旧约定到期后照常提一次');
  assert.equal(due.ok === true && due.pick ? due.pick.threadId : '', 't2');
  assert.equal(due.ok === true && due.pick ? due.pick.version : 0, 1);
  assert.ok(markThreadOffered(ctx, due.pick!));
  const again = claimDueThread(ctx, { now: new Date('2027-02-02T00:00:00Z') });
  assert.ok(again.ok && again.pick === undefined, '同一旧约定版本不再提');
});

test('迁移只在首次读入落盘一次（甲）：升级首轮没到期也升 v4，几天后到期的旧话头照常提一次', async () => {
  const { ctx, files } = fixture();
  files.set('threads', {
    version: 3,
    nextId: 2,
    byScope: {
      [scopeKey('sess-a')]: {
        moments: [],
        threads: [{ id: 't1', text: '周五见', followAfter: '2027-01-08T00:00:00.000Z' }],
        pauses: [],
      },
    },
  });

  // 升级当天（2027-01-05）第一轮：还没有到期话头；领取入口读到旧档就先把 v4 落盘。
  const first = claimDueThread(ctx, {});
  assert.ok(first.ok && first.pick === undefined, '当天还没到期：不领取');
  const upgraded = files.get('threads') as {
    version: number;
    byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
  };
  assert.equal(upgraded.version, 4, '旧档在领取入口首次读入即落盘升 v4（没领到也写）');
  assert.equal(readThread(files, 't1')['offeredVersion'], undefined, '未到期不盖章');

  // 几天后到约定时刻：照常提一次（不会因旧档到到期日才被读入而按「此刻」被盖已提示）。
  const due = claimDueThread(ctx, { now: new Date('2027-01-08T00:00:00Z') });
  assert.ok(due.ok && due.pick, '到点后照常领取');
  assert.equal(due.ok === true && due.pick ? due.pick.threadId : '', 't1');
  assert.ok(markThreadOffered(ctx, due.pick!));
  const again = claimDueThread(ctx, { now: new Date('2027-01-09T00:00:00Z') });
  assert.ok(again.ok && again.pick === undefined, '同版本只提一次');
});

test('旧档升级只在领取入口写盘：回忆路径保持只读，原档仍是 v3', async () => {
  const { ctx, files } = fixture();
  files.set('threads', {
    version: 3,
    nextId: 2,
    byScope: {
      [scopeKey('sess-a')]: {
        moments: [],
        threads: [{ id: 't1', text: '旧约定话头', followAfter: '2027-02-01T00:00:00.000Z' }],
        pauses: [],
      },
    },
  });
  const recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled.text, /旧约定话头/);
  assert.equal((files.get('threads') as { version: number }).version, 3, '回忆只读：不因迁移写盘');
});

test('版本 1 与未知版本依旧明确拒绝，不迁移不覆盖（v4 不回退旧约束）', async () => {
  const { ctx, files } = fixture();
  files.set('threads', { version: 1, byScope: {}, nextId: 1 });
  const result = await run('builtin.together_note', { text: '不该写进去' }, ctx);
  assert.equal(result.failed, true);
  assert.match(result.text, /不认识|不迁移/);
  assert.equal((files.get('threads') as { version: number }).version, 1, '原档保留');
});

test('约定版本：新建话头为 1；revise 改 followAfter → +1，改回原时间也 +1', async () => {
  const { ctx, files } = fixture();
  const id = await noteThread(ctx, '周一一起复盘', '2027-01-11T10:00:00.000Z');

  const threadOf = (): Record<string, unknown> =>
    (files.get('threads') as {
      byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
    }).byScope[scopeKey('sess-a')]!.threads.find((thread) => thread['id'] === id)!;

  assert.equal(threadOf()['version'], 1);

  await run('builtin.together_note', { revise: id, followAfter: '2027-01-12T10:00:00.000Z' }, ctx);
  assert.equal(threadOf()['version'], 2, '改期 +1');
  assert.equal(threadOf()['followAfter'], '2027-01-12T10:00:00.000Z');

  const before = threadOf()['followAfter'];
  await run('builtin.together_note', { revise: id, followAfter: before as string }, ctx);
  assert.equal(threadOf()['version'], 3, '改回原时间也 +1（不能靠改回旧时间重置版本）');
});

test('暂停/恢复/结案不改约定版本；revise 只改文本也 +1（修订同样是新约定）', async () => {
  const { ctx, files } = fixture();
  const id = await noteThread(ctx, '看新出的那部片子', '2027-01-11T10:00:00.000Z');
  const threadOf = (): Record<string, unknown> =>
    (files.get('threads') as {
      byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
    }).byScope[scopeKey('sess-a')]!.threads.find((thread) => thread['id'] === id)!;

  await run('builtin.together_note', { pause: '看新出的那部片子' }, ctx);
  assert.equal(threadOf()['version'], 1, '暂停不换版本');

  await run('builtin.together_note', { resume: '看新出的那部片子' }, ctx);
  assert.equal(threadOf()['version'], 1, '恢复不换版本');

  await run('builtin.together_note', { revise: id, text: '改看另一部' }, ctx);
  assert.equal(threadOf()['version'], 2, 'revise 修订原文也是 +1');

  await run('builtin.together_note', { resolve: id, outcome: '看完聊过了' }, ctx);
  assert.equal(threadOf()['version'], 2, '结案不改版本');
  assert.ok(threadOf()['resolvedAt'], '结案留时间戳：已取消不补');
});

test('领取：到期话头按去重键领取并落占位；未到期、已暂停、已取消都不领取', async () => {
  const { ctx, files } = fixture();
  const dueId = await noteThread(ctx, '到期话头', '2027-01-04T00:00:00.000Z');
  const futureId = await noteThread(ctx, '未来话头', '2027-02-01T00:00:00.000Z');
  const pausedId = await noteThread(ctx, '暂停话头', '2027-01-04T00:00:00.000Z');
  await run('builtin.together_note', { pause: '暂停话头' }, ctx);
  const resolvedId = await noteThread(ctx, '结案话头', '2027-01-04T00:00:00.000Z');
  await run('builtin.together_note', { resolve: resolvedId }, ctx);

  const result = claimDueThread(ctx, {});
  assert.ok(result.ok && result.pick, '到期未暂停未取消的话头被领取');
  const pick = result.ok === true && result.pick ? result.pick : undefined;
  assert.ok(pick);
  assert.equal(pick!.threadId, dueId);
  assert.equal(pick!.version, 1);
  // 去重键 = 包+模块+会话+发言人+话头+版本。
  assert.match(pick!.dedupeKey, /sess-a/);
  assert.match(pick!.dedupeKey, /u-a/);
  assert.match(pick!.dedupeKey, /t\d+/);
  assert.match(pick!.dedupeKey, /v1/);

  // 占位先落盘（领取本身发生了一次写）。
  const stored = (files.get('threads') as {
    byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
  }).byScope[scopeKey('sess-a')]!.threads.find((thread) => thread['id'] === dueId)!;
  assert.ok(stored['claim'], '领取占位已落盘');

  // 并发窗口内的第二次领取直接跳过：两次并发投递最多一条。
  const second = claimDueThread(ctx, {});
  assert.ok(second.ok && second.pick === undefined, '并发窗口内不重复领取同一话头');
});

test('同版本最多提一次：markThreadOffered 后不再领取；改期 +1 后新版本可提一次', async () => {
  const { ctx, files } = fixture();
  const id = await noteThread(ctx, '该回访了', '2027-01-04T00:00:00.000Z');

  const first = claimDueThread(ctx, {});
  assert.ok(first.ok && first.pick);
  const pick = first.ok === true && first.pick ? first.pick : undefined;
  assert.ok(markThreadOffered(ctx, pick!), '标记已提示成功');

  const again = claimDueThread(ctx, {});
  assert.ok(again.ok && again.pick === undefined, '同版本不再提');

  const threadOf = (): Record<string, unknown> =>
    (files.get('threads') as {
      byScope: Record<string, { threads: Array<Record<string, unknown>> }>;
    }).byScope[scopeKey('sess-a')]!.threads.find((thread) => thread['id'] === id)!;
  assert.equal(threadOf()['offeredVersion'], 1, '已提示版本落盘');

  // 改期 → 版本 2：恢复话题也不能提前发旧版本，但新版本到点可提这一次。
  await run('builtin.together_note', { revise: id, followAfter: '2027-01-06T00:00:00.000Z' }, ctx);
  const early = claimDueThread(ctx, { now: new Date('2027-01-05T23:00:00Z') });
  assert.ok(early.ok && early.pick === undefined, '新约定时间未到不提前发');

  const due = claimDueThread(ctx, { now: new Date('2027-01-06T00:00:00Z') });
  assert.ok(due.ok && due.pick, '新版本到点可提这一次');
  assert.equal(due.ok === true && due.pick ? due.pick.version : 0, 2);
});

test('定向唤醒带身份+版本：版本不符直接丢弃（revise 后旧定时器失效）', async () => {
  const { ctx } = fixture();
  const id = await noteThread(ctx, '约了后天', '2027-01-07T00:00:00.000Z');
  await run('builtin.together_note', { revise: id, followAfter: '2027-01-08T00:00:00.000Z' }, ctx);

  // 旧定时器闭包记得的是版本 1；当前话头已是版本 2 → 直接丢弃，不领取。
  const stale = claimDueThread(ctx, {
    now: new Date('2027-01-08T00:00:00Z'),
    thread: { id, version: 1 },
  });
  assert.ok(stale.ok && stale.pick === undefined, '旧回调版本不符 → 丢弃');

  const fresh = claimDueThread(ctx, {
    now: new Date('2027-01-08T00:00:00Z'),
    thread: { id, version: 2 },
  });
  assert.ok(fresh.ok && fresh.pick, '版本一致的定向唤醒照常领取');
});

test('两类暂停互不混淆：话题暂停挡提示；闸开仍暂停仍不提；解除闸不清除话题暂停；恢复后闸开放行', async () => {
  const { ctx } = fixture();
  const id = await noteThread(ctx, '聊装修的事', '2027-01-04T00:00:00.000Z');
  await run('builtin.together_note', { pause: '聊装修' }, ctx);

  // 1. 话题暂停 + 宿主闸拒绝 → 跳过。
  const both = claimDueThread(ctx, { gate: () => '宿主暂停中' });
  assert.ok(both.ok && both.pick === undefined, '话题暂停与宿主闸同时挡提示');
  // 2. 闸打开、话题仍暂停 → 仍然跳过（解除宿主暂停不清除话题暂停）。
  const gateOpenStillPaused = claimDueThread(ctx, {});
  assert.ok(gateOpenStillPaused.ok && gateOpenStillPaused.pick === undefined, '闸开、话题仍暂停 → 仍不提');

  // 3. 恢复话题但宿主闸拒绝 → 仍然跳过（恢复话题不绕过宿主暂停）。
  await run('builtin.together_note', { resume: '聊装修' }, ctx);
  const hostPaused = claimDueThread(ctx, { gate: () => '宿主暂停中' });
  assert.ok(hostPaused.ok && hostPaused.pick === undefined, '话题已恢复但宿主闸仍拒 → 跳过');

  // 4. 两类暂停都解除 → 可领取一次。
  const open = claimDueThread(ctx, {});
  assert.ok(open.ok && open.pick, '闸放行且话题未暂停 → 可领取');
  assert.equal(open.ok === true && open.pick ? open.pick.threadId : '', id);
});

test('崩溃恢复：占位超时后可复领（能证明还没发出）；已标记提示永不复领', async () => {
  const { ctx } = fixture();
  await noteThread(ctx, '崩溃窗口话头', '2027-01-04T00:00:00.000Z');

  const first = claimDueThread(ctx, {});
  assert.ok(first.ok && first.pick);

  // 占位新鲜（默认 60s 窗口内）：并发保护生效，跳过。
  const soon = claimDueThread(ctx, { now: new Date('2027-01-05T00:00:30Z') });
  assert.ok(soon.ok && soon.pick === undefined);

  // 占位过期（领取后 2 分钟仍无 delivered 标记 = 渲染前就中断，可证未发出）：复领。
  const stale = claimDueThread(ctx, { now: new Date('2027-01-05T00:02:00Z') });
  assert.ok(stale.ok && stale.pick, '占位过期后可复领（崩溃恢复）');

  // 这次走完投递：标记已提示后永不复领。
  const pick = stale.ok === true && stale.pick ? stale.pick : undefined;
  assert.ok(markThreadOffered(ctx, pick!));
  const final = claimDueThread(ctx, { now: new Date('2027-01-05T01:00:00Z') });
  assert.ok(final.ok && final.pick === undefined, '已提示的话头永不复领');
});

test('换发言人不得看到：同会话另一发言人共用同一份存储也领不到；原发言人随后照常领取', async () => {
  const { ctx, files } = fixture('sess-a', 'u-a');
  const id = await noteThread(ctx, '只跟 A 说的约定', '2027-01-04T00:00:00.000Z');

  // 关键：B 用 A 的同一份存储（不是空库），真的能扫到 A 的档案才算测出隔离。
  const other = contextOn(files, 'sess-a', 'u-b');
  const result = claimDueThread(other, { now: new Date('2027-01-04T00:00:00Z') });
  assert.ok(result.ok && result.pick === undefined, '换发言人看不到（共用存储）');
  const stored = readThread(files, id);
  assert.equal(stored['claim'], undefined, '别人的扫描不改 A 的领取占位');
  assert.equal(stored['offeredVersion'], undefined, '别人的扫描不改 A 的已提示标记');

  const own = claimDueThread(ctx, { now: new Date('2027-01-04T00:00:00Z') });
  assert.ok(own.ok && own.pick, '本发言人照常领取');
  assert.equal(own.ok === true && own.pick ? own.pick.threadId : '', id);
  assert.equal(own.ok === true && own.pick ? own.pick.text : '', '只跟 A 说的约定');
});

test('作用域授权：工作场景领取跳过（与回忆路径同一判定），不领取不标记；符合条件的一轮再投', async () => {
  const { ctx, files } = fixture();
  const id = await noteThread(ctx, '周末去那家新开的店', '2027-01-04T00:00:00.000Z');

  // 同一份存储、同一会话与发言人；只把当轮触发事实改成工作场景（scene_work）。
  const work: ImplementationContext = { ...ctx, triggers: new Set(['scene_work']) };
  // 对照：回忆路径在工作场景本来就隐藏这条按人话头。
  const recalled = await run('builtin.together_recall', {}, work);
  assert.doesNotMatch(recalled.text, /周末去那家新开的店/, '回忆路径在工作场景隐藏');
  const denied = claimDueThread(work, {});
  assert.ok(denied.ok && denied.pick === undefined, '工作场景不读按人数据：领取为空');
  const stored = readThread(files, id);
  assert.equal(stored['claim'], undefined, '被拒记录保持未领取');
  assert.equal(stored['offeredVersion'], undefined, '被拒记录保持未标记');

  // 符合条件的那一轮（非工作场景）照常投出这一次。
  const allowed = claimDueThread(ctx, {});
  assert.ok(allowed.ok && allowed.pick, '普通场景照常领取');
  assert.equal(allowed.ok === true && allowed.pick ? allowed.pick.threadId : '', id);
});

test('markThreadOffered 写盘失败返回 false（调用方不投）；占位仍在，过期后可复领并标记成功', async () => {
  const files = new Map<string, unknown>();
  const base = contextOn(files);
  let failWrites = false;
  const ctx: ImplementationContext = {
    ...base,
    state: {
      read: (name) => files.get(name),
      write: (name, value) => {
        if (failWrites) throw new Error('写盘失败：磁盘只读');
        files.set(name, structuredClone(value));
      },
    },
  };
  const id = await noteThread(ctx, '标记会失败的话头', '2027-01-04T00:00:00.000Z');
  const first = claimDueThread(ctx, {});
  assert.ok(first.ok && first.pick, '领取成功并落占位');
  const pick = first.ok === true && first.pick ? first.pick : undefined;
  assert.ok(pick);

  // 标记写盘失败 → 返回 false；世界层据此不投递（先标后交，绝不投出去但台账没记）。
  failWrites = true;
  assert.equal(markThreadOffered(ctx, pick!), false, '写盘失败标记返回 false');
  assert.ok(readThread(files, id)['claim'], '占位仍在');
  assert.equal(readThread(files, id)['offeredVersion'], undefined, '已提示未落盘');

  // 恢复写权：占位过期后可复领（能证明还没发出），这次标记成功。
  failWrites = false;
  const stale = claimDueThread(ctx, { now: new Date('2027-01-05T00:02:00Z') });
  assert.ok(stale.ok && stale.pick, '占位过期后可复领');
  const stalePick = stale.ok === true && stale.pick ? stale.pick : undefined;
  assert.ok(markThreadOffered(ctx, stalePick!));
  assert.equal(readThread(files, id)['offeredVersion'], 1, '复领后标记成功');
});

test('markThreadOffered 版本已变（投递期间被 revise）返回 false，不对新约定盖章', async () => {
  const { ctx, files } = fixture();
  const id = await noteThread(ctx, '投递期间被改期', '2027-01-04T00:00:00.000Z');
  const first = claimDueThread(ctx, {});
  assert.ok(first.ok && first.pick);
  const pick = first.ok === true && first.pick ? first.pick : undefined;
  assert.ok(pick);

  await run('builtin.together_note', { revise: id, followAfter: '2027-01-08T00:00:00.000Z' }, ctx);
  assert.equal(markThreadOffered(ctx, pick!), false, '旧版本 pick 不对新版本盖章');
  assert.equal(readThread(files, id)['offeredVersion'], undefined, '新版本仍未提示');
  assert.equal(readThread(files, id)['version'], 2, '新约定版本 2');
});

test('flows 有效性走可选复核接口：复核无效则跳过；不传＝恒有效（不越界 #119）', async () => {
  const { ctx } = fixture();
  const id = await noteThread(ctx, '流程关联话头', '2027-01-04T00:00:00.000Z');

  const invalid = claimDueThread(ctx, {
    flowValid: (input) => !(input.threadId === id && input.version === 1),
  });
  assert.ok(invalid.ok && invalid.pick === undefined, '复核说流程失效 → 跳过');

  const valid = claimDueThread(ctx, { flowValid: () => true });
  assert.ok(valid.ok && valid.pick, '复核通过 → 照常领取');

  // 不传复核接口 = 恒有效（#119 未落地时的默认行为）。
  const other = fixture('sess-a');
  await noteThread(other.ctx, '默认复核话头', '2027-01-04T00:00:00.000Z');
  const defaulted = claimDueThread(other.ctx, {});
  assert.ok(defaulted.ok && defaulted.pick, '不传 flowValid 默认放行');
});

test('坏档与旧版本在读档时明确失败：领取 fail-closed 不覆盖原档', async () => {
  const { ctx, files } = fixture();
  files.set('threads', { version: 9, byScope: {}, nextId: 1 });
  const result = claimDueThread(ctx, {});
  assert.ok(!result.ok, '不认识的版本领取直接失败');
  if (!result.ok) assert.match(result.text, /不迁移|不认识/);
  assert.equal((files.get('threads') as { version: number }).version, 9, '原档未被覆盖');
});
