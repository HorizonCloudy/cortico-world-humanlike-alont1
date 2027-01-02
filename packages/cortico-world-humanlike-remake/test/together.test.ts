/**
 * 共同经历（together）的实现级行为：按会话分区、暂停/恢复与旧档处理。
 *
 * 全部直接调用预审实现（不经模型、不出网）；状态用内存档模拟磁盘。
 * 覆盖 #37 的验收：
 * - 记录、待续话头、暂停主题都按会话分开，别的会话读不到；
 * - 版本 2 旧档一次性导入；版本 1 明确不迁移且不覆盖；
 * - 暂停的话题在回忆里标出来，恢复后消失。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImplementationContext } from '../src/registry.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { makeFakeHost } from './helpers/fake-host.ts';

interface Fixture {
  readonly ctx: ImplementationContext;
  readonly files: Map<string, unknown>;
}

function fixture(sessionId = 'sess-a'): Fixture {
  const files = new Map<string, unknown>();
  const ctx: ImplementationContext = {
    store: makeFakeHost().store,
    sessionId,
    senderKeys: new Set(['private:u-a']),
    speakerIds: new Set(['u-a']),
    triggers: new Set<string>(),
    state: {
      read: (name) => files.get(name),
      write: (name, value) => {
        files.set(name, structuredClone(value));
      },
    },
    now: new Date('2026-12-18T00:00:00Z'),
    timezone: 'UTC',
  };
  return { ctx, files };
}

async function runOutcome(
  id: string,
  args: Record<string, unknown>,
  ctx: ImplementationContext,
): Promise<{ text: string; failed?: boolean }> {
  const implementation = IMPLEMENTATIONS.get(id);
  assert.ok(implementation, `实现已登记：${id}`);
  return implementation.run(args, ctx);
}

const run = async (id: string, args: Record<string, unknown>, ctx: ImplementationContext): Promise<string> =>
  (await runOutcome(id, args, ctx)).text;

const scopeKey = (session: string, speaker = 'u-a'): string => JSON.stringify([session, speaker]);

test('together：暂停与恢复只改当前会话的档案，回忆里标出暂停的话题', async () => {
  const { ctx } = fixture();
  await run('builtin.together_note', { text: '周末一起看电影', thread: true }, ctx);

  const paused = await run('builtin.together_note', { pause: '看电影' }, ctx);
  assert.match(paused, /暂停了这个话题/);

  const recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled, /暂停中的话题 1 个/);
  assert.match(recalled, /周末一起看电影（话题已暂停：不主动提）/);
  assert.match(recalled, /暂停中：看电影/);

  const resumed = await run('builtin.together_note', { resume: '看电影' }, ctx);
  assert.match(resumed, /恢复了这个话题/);
  const after = await run('builtin.together_recall', {}, ctx);
  assert.doesNotMatch(after, /话题已暂停/);
  assert.doesNotMatch(after, /暂停中：/);

  // 没有暂停记录时恢复是确定失败，不改档。
  const missing = await runOutcome('builtin.together_note', { resume: '没暂停过' }, ctx);
  assert.equal(missing.failed, true);
  assert.match(missing.text, /没有暂停中的话题/);
});

test('together：跨会话隔离——同一个人的另一个会话读不到记录、话头与暂停', async () => {
  const a = fixture('sess-a');
  const b = fixture('sess-b');
  // 两个会话共用同一份档，只有 sessionId 不同：隔离必须来自作用域键本身。
  const shared = new Map<string, unknown>();
  const withShared = (f: Fixture): ImplementationContext => ({
    ...f.ctx,
    state: {
      read: (name) => shared.get(name),
      write: (name, value) => {
        shared.set(name, structuredClone(value));
      },
    },
  });
  const ctxA = withShared(a);
  const ctxB = withShared(b);

  await run('builtin.together_note', { text: '一起修好了测试', thread: true }, ctxA);
  await run('builtin.together_note', { pause: '测试' }, ctxA);

  const inB = await run('builtin.together_recall', {}, ctxB);
  assert.doesNotMatch(inB, /一起修好了测试/, '别的会话的记录不可见');
  assert.doesNotMatch(inB, /暂停中/, '别的会话的暂停不可见');
  assert.match(inB, /还没有记下/);

  const inA = await run('builtin.together_recall', {}, ctxA);
  assert.match(inA, /一起修好了测试/);
  assert.match(inA, /暂停中：测试/);

  // B 也写自己的：两边的档在同一个文件里，但各自只看得到自己的。
  await run('builtin.together_note', { text: 'B 会话的事', thread: true }, ctxB);
  await run('builtin.together_note', { pause: 'B 话题' }, ctxB);
  const bOnly = await run('builtin.together_recall', {}, ctxB);
  assert.match(bOnly, /B 会话的事/);
  assert.doesNotMatch(bOnly, /一起修好了测试/);
  assert.doesNotMatch(bOnly, /暂停中：测试/);
  assert.match(bOnly, /暂停中：b话题/);
  const aOnly = await run('builtin.together_recall', {}, ctxA);
  assert.doesNotMatch(aOnly, /B 会话的事/);
  assert.match(aOnly, /暂停中：测试/);

  const data = shared.get('threads') as { byScope: Record<string, unknown> };
  assert.deepEqual(Object.keys(data.byScope).sort(), [scopeKey('sess-a'), scopeKey('sess-b')].sort());
});

test('together：版本 2 旧档一次性导入，下次写盘链式升到版本 4 且旧内容不丢', async () => {
  const { ctx, files } = fixture();
  files.set('threads', {
    version: 2,
    byScope: {
      [scopeKey('sess-a')]: {
        moments: [{ at: '2026-12-01T00:00:00Z', text: '旧经历' }],
        threads: [{ id: 't7', text: '旧话头', kind: 'promise' }],
      },
    },
    nextId: 8,
  });

  const recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled, /旧经历/);
  assert.match(recalled, /旧话头/);

  const noted = await run('builtin.together_note', { text: '新经历' }, ctx);
  assert.match(noted, /记下了这段经历/);
  const saved = files.get('threads') as {
    version: number;
    nextId: number;
    byScope: Record<string, {
      moments: unknown[];
      threads: Array<{ version?: number; offeredVersion?: number; claim?: unknown }>;
      pauses: unknown[];
    }>;
  };
  assert.equal(saved.version, 4, '版本 2/3 档链式迁移到当前版本 4（#129）');
  assert.equal(saved.nextId, 8);
  const scope = saved.byScope[scopeKey('sess-a')]!;
  assert.equal(scope.moments.length, 2, '旧经历保留');
  assert.equal(scope.threads.length, 1, '旧话头保留');
  assert.equal(scope.threads[0]!.version, 1, '旧话头补默认约定版本（迁移一次）');
  assert.equal(scope.threads[0]!.offeredVersion, undefined, '没有约定时间的旧话头不盖已提示');
  assert.equal(scope.threads[0]!.claim, undefined, '迁移不占领取位');
  assert.deepEqual(scope.pauses, [], '迁移补空暂停表');
});

test('together：版本 1 与未知版本明确不迁移，原档不被覆盖', async () => {
  for (const version of [1, 99]) {
    const { ctx, files } = fixture();
    const old = { version, legacy: 'keep-me' };
    files.set('threads', old);
    const recalled = await runOutcome('builtin.together_recall', {}, ctx);
    assert.equal(recalled.failed, true, `版本 ${version} 读取失败`);
    assert.match(recalled.text, /不认识/);
    assert.match(recalled.text, /没有覆盖/);

    const noted = await runOutcome('builtin.together_note', { text: '新经历' }, ctx);
    assert.equal(noted.failed, true, `版本 ${version} 不写入`);
    assert.deepEqual(files.get('threads'), old, '旧档原样保留');
  }
});

test('together：同一会话不同发言人互不可见（作用域含发言人）', async () => {
  const { ctx, files } = fixture('sess-a');
  const forB: ImplementationContext = {
    ...ctx,
    senderKeys: new Set(['private:u-b']),
    speakerIds: new Set(['u-b']),
    state: {
      read: (name) => files.get(name),
      write: (name, value) => {
        files.set(name, structuredClone(value));
      },
    },
  };
  await run('builtin.together_note', { text: '只给 A 的经历', thread: true }, ctx);
  await run('builtin.together_note', { pause: '只给A的话题' }, ctx);

  const inB = await run('builtin.together_recall', {}, forB);
  assert.match(inB, /还没有记下/, '同会话的另一个人读不到');
  const inA = await run('builtin.together_recall', {}, ctx);
  assert.match(inA, /只给 A 的经历/);
  assert.match(inA, /暂停中：只给a的话题/);
});

test('together：pause 的失败可分辨（空/太短/超长/满额），满额不静默丢暂停项', async () => {
  const { ctx } = fixture();
  await assert.rejects(() => run('builtin.together_note', { pause: '' }, ctx), /不能为空/);
  await assert.rejects(() => run('builtin.together_note', { pause: '好' }, ctx), /太短/);
  await assert.rejects(() => run('builtin.together_note', { pause: '话'.repeat(73) }, ctx), /最长 72 字/);

  // 50 个暂停话题填满上限；第 51 个明确拒绝，不丢掉仍在生效的暂停。
  for (let index = 0; index < 50; index += 1) {
    assert.match(await run('builtin.together_note', { pause: `话题${index}` }, ctx), /暂停了这个话题/);
  }
  await assert.rejects(() => run('builtin.together_note', { pause: '新话题' }, ctx), /已到上限/);
  assert.match(await run('builtin.together_recall', {}, ctx), /暂停中的话题 50 个/);

  // 恢复一个之后，再暂停新的会按 at 淘汰最旧的已恢复项，上限仍是 50。
  await run('builtin.together_note', { resume: '话题0' }, ctx);
  assert.match(await run('builtin.together_note', { pause: '新话题' }, ctx), /暂停了这个话题/);
  const recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled, /暂停中的话题 50 个/);
  assert.match(recalled, /新话题/);
});

test('together：resume 子串有歧义时精确优先、其次最长匹配', async () => {
  const { ctx } = fixture();
  await run('builtin.together_note', { pause: '电影' }, ctx);
  await run('builtin.together_note', { pause: '看电影' }, ctx);
  await run('builtin.together_note', { pause: '电影票' }, ctx);

  // 精确命中「电影」，不碰另外两个更长的。
  assert.match(await run('builtin.together_note', { resume: '电影' }, ctx), /恢复了这个话题：电影。/);
  let recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled, /暂停中：看电影、电影票/);

  // 没有精确项时取最长匹配：查「看电」不会只命中最短的「看电影」以外的东西。
  assert.match(await run('builtin.together_note', { resume: '看电' }, ctx), /恢复了这个话题：看电影。/);
  recalled = await run('builtin.together_recall', {}, ctx);
  assert.match(recalled, /暂停中：电影票/);
  assert.doesNotMatch(recalled, /暂停中：.*看电影/);
});

test('together：一次调用只做一件事，pause 不与 outcome/followAfter 混用', async () => {
  const { ctx } = fixture();
  await assert.rejects(
    () => run('builtin.together_note', { pause: '电影', outcome: '看完了' }, ctx),
    /outcome 只与 resolve/,
  );
  await assert.rejects(
    () => run('builtin.together_note', { pause: '电影', followAfter: '2026-12-20T00:00:00Z' }, ctx),
    /followAfter 只用于/,
  );
  await assert.rejects(
    () => run('builtin.together_note', { pause: '电影', resume: '电影' }, ctx),
    /一次调用只做一件事/,
  );
});

test('together：状态档读不出来（坏 JSON）时明确失败，不覆盖原档', async () => {
  const { ctx } = fixture();
  const broken: ImplementationContext = {
    ...ctx,
    state: {
      read: () => {
        throw new Error('Unexpected token in JSON');
      },
      write: () => {
        throw new Error('不应该写');
      },
    },
  };
  const recalled = await runOutcome('builtin.together_recall', {}, broken);
  assert.equal(recalled.failed, true);
  assert.match(recalled.text, /读不出来/);
  assert.match(recalled.text, /Unexpected token/);
  const noted = await runOutcome('builtin.together_note', { text: '新经历' }, broken);
  assert.equal(noted.failed, true);
  assert.match(noted.text, /没有覆盖/);
});
