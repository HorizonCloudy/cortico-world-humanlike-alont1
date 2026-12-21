/**
 * learn 的实现级行为：容量、同主题、人物档案正本、canonical/source 与 forget。
 *
 * 全部直接调用预审实现（不经模型、不出网）；档案端口用合成简报，
 * 另有一条经壳的集成用例验证端口真的接到同包 affinity 档案。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImplementationContext, PersonProfile } from '../src/registry.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { personIdOf, personProfileOf } from '../src/implementations/affinity.ts';
import { harness, askPrivate, authorizeAndExec, exec, READ_TOOLS } from './helpers/default-pack.ts';
import { textOf } from './helpers/world.ts';
import { makeFakeHost } from './helpers/fake-host.ts';

/** 与 learn.ts 的 MAX_NOTES 一致：这是回执里 N/M 的 M，改了要一起改。 */
const MAX_NOTES = 120;

interface Fixture {
  readonly ctx: ImplementationContext;
  /** 本模块的状态档：名 → 值（与 ModuleStateStore 的语义一致）。 */
  readonly files: Map<string, unknown>;
}

function fixture(profile?: (person: string) => PersonProfile | null): Fixture {
  const files = new Map<string, unknown>();
  const ctx: ImplementationContext = {
    store: makeFakeHost().store,
    sessionId: 'sess-a',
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
    ...(profile === undefined ? {} : { personProfile: profile }),
  };
  return { ctx, files };
}

async function run(
  id: string,
  args: Record<string, unknown>,
  ctx: ImplementationContext,
): Promise<string> {
  return (await runOutcome(id, args, ctx)).text;
}

/** 保留 failed 标记的调用：写盘失败等「确定失败」用例要看它。 */
async function runOutcome(
  id: string,
  args: Record<string, unknown>,
  ctx: ImplementationContext,
): Promise<{ text: string; failed?: boolean }> {
  const implementation = IMPLEMENTATIONS.get(id);
  assert.ok(implementation, `实现已登记：${id}`);
  return implementation.run(args, ctx);
}

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

/** 一批最小编录；at 随序号递增。 */
function seeded(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'term',
    key: `词${index}`,
    meaning: `释义${index}`,
    at: at(index),
  }));
}

test('learn：满额拒绝新条目，回执 N/M 与按 at 的最早 5 条（不是插入序）', async () => {
  const { ctx, files } = fixture();
  // 故意倒序插入：数组最前面反而是最新的，按插入序取会取错。
  files.set('learn', { version: 1, notes: seeded(MAX_NOTES).reverse() });

  const text = await run('builtin.learn_note', { kind: 'term', key: '新词', meaning: '新的' }, ctx);
  assert.match(text, /\[capacity\]/);
  assert.match(text, /120\/120/);
  assert.match(text, /最早记的 5 条（按记录时间）/);
  for (const key of ['词0', '词1', '词2', '词3', '词4']) {
    assert.match(text, new RegExp(`「${key}」`), `最早 5 条应含 ${key}`);
  }
  assert.doesNotMatch(text, /「词5」/, '只列 5 条');
  const positions = ['词0', '词1', '词2', '词3', '词4'].map((key) => text.indexOf(`「${key}」`));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '按 at 升序');

  const stored = files.get('learn') as { notes: unknown[] };
  assert.equal(stored.notes.length, MAX_NOTES, '没有写入，也没有丢旧条目');
});

test('learn：force 不越过满额；同 kind 同 key 的更新不受满额限制', async () => {
  const { ctx, files } = fixture();
  files.set('learn', { version: 1, notes: seeded(MAX_NOTES) });

  const forced = await run(
    'builtin.learn_note',
    { kind: 'term', key: '新词', meaning: '新的', force: true },
    ctx,
  );
  assert.match(forced, /\[capacity\]/);
  assert.match(forced, /force 也不越过满额/);
  assert.equal((files.get('learn') as { notes: unknown[] }).notes.length, MAX_NOTES);

  const updated = await run('builtin.learn_note', { kind: 'term', key: '词42', meaning: '改过' }, ctx);
  assert.match(updated, /更新了/);
  assert.equal((files.get('learn') as { notes: unknown[] }).notes.length, MAX_NOTES);
});

test('learn：人物档案已有的内容硬拦，force 也不越过；补充时附正本提示', async () => {
  const profile: PersonProfile = { callAs: '阿明', avoid: '别提加班', tags: ['夜猫子'] };
  const { ctx } = fixture((person) => (person === 'u-a' ? profile : null));

  const blocked = await run('builtin.learn_note', { kind: 'person', key: 'u-a', meaning: '别提加班' }, ctx);
  assert.match(blocked, /\[duplicate\] 人物档案里已有/);
  const forced = await run(
    'builtin.learn_note',
    { kind: 'person', key: 'u-a', meaning: '别提加班', force: true },
    ctx,
  );
  assert.match(forced, /\[duplicate\] 人物档案里已有/, 'force 不越过档案');

  // 短片段不误拦：标签是「夜猫子」，「猫子」不算重复。
  const short = await run('builtin.learn_note', { kind: 'person', key: 'u-a', meaning: '猫子' }, ctx);
  assert.match(short, /记住了/);
  assert.match(short, /（人物档案正本：/);
  const extra = await run('builtin.learn_note', { kind: 'person', key: 'u-a', meaning: '最近在学吉他' }, ctx);
  assert.match(extra, /（人物档案正本：/);
  assert.match(extra, /阿明/);
});

test('learn：档案端口返回 null 或没有端口时照常记，不附正本提示', async () => {
  const cases: Array<((person: string) => PersonProfile | null) | undefined> = [
    undefined,
    () => null,
  ];
  for (const profile of cases) {
    const { ctx } = fixture(profile);
    const text = await run('builtin.learn_note', { kind: 'person', key: 'u-unknown', meaning: '新人' }, ctx);
    assert.match(text, /记住了/);
    assert.doesNotMatch(text, /（人物档案正本：/);
  }
});

test('learn：canonical/source 落盘、recall 显示；更新保留，null 清空', async () => {
  const { ctx, files } = fixture();
  const first = await run(
    'builtin.learn_note',
    {
      kind: 'game',
      key: '狼人杀',
      meaning: '推理游戏',
      canonical: 'live:game:wolf',
      source: 'https://example.com/rules',
    },
    ctx,
  );
  assert.match(first, /正本：live:game:wolf/);
  assert.match(first, /材料来源：https:\/\/example\.com\/rules/);
  let list = await run('builtin.learn_recall', {}, ctx);
  assert.match(list, /正本：live:game:wolf/);
  assert.match(list, /材料：https:\/\/example\.com\/rules/);

  // 更新时没显式给：保留旧值，不洗掉指针。
  await run('builtin.learn_note', { kind: 'game', key: '狼人杀', meaning: '改了释义' }, ctx);
  list = await run('builtin.learn_recall', {}, ctx);
  assert.match(list, /正本：live:game:wolf/);
  assert.match(list, /材料：https:\/\/example\.com\/rules/);

  // 显式 null 才是清空；空串既不是省略也不是清空，直接拒绝。
  const cleared = await run(
    'builtin.learn_note',
    { kind: 'game', key: '狼人杀', meaning: '再改', canonical: null, source: null },
    ctx,
  );
  assert.match(cleared, /正本已清空/);
  assert.match(cleared, /材料来源已清空/);
  list = await run('builtin.learn_recall', {}, ctx);
  assert.doesNotMatch(list, /正本：/);
  assert.doesNotMatch(list, /材料：/);
  const stored = (files.get('learn') as { notes: Array<Record<string, unknown>> }).notes[0]!;
  assert.equal(stored['canonical'], undefined);
  assert.equal(stored['source'], undefined);

  await assert.rejects(
    () => run('builtin.learn_note', { kind: 'game', key: '狼人杀', meaning: 'x', canonical: '' }, ctx),
    /不能是空串/,
  );
  await assert.rejects(
    () =>
      run(
        'builtin.learn_note',
        { kind: 'game', key: '狼人杀', meaning: 'x', source: 'a'.repeat(301) },
        ctx,
      ),
    /最长 300 字/,
  );
});

test('learn：规范化 key 全等硬拦（force 可越过、回执仍列最相似），互相包含只提示；标点保留', async () => {
  const { ctx } = fixture();
  await run('builtin.learn_note', { kind: 'term', key: '抽象', meaning: '离谱到没法评价' }, ctx);

  const blocked = await run('builtin.learn_note', { kind: 'game', key: ' 抽 象 ', meaning: '一个游戏' }, ctx);
  assert.match(blocked, /\[duplicate\]/);
  assert.match(blocked, /不会覆盖/, '同主题不同 kind/写法不是覆盖');
  assert.match(blocked, /抽象/);

  const forced = await run(
    'builtin.learn_note',
    { kind: 'game', key: ' 抽 象 ', meaning: '一个游戏', force: true },
    ctx,
  );
  assert.match(forced, /记住了/);
  assert.match(forced, /相近条目/);
  assert.match(forced, /「抽象」/, 'force 越过 exact 时仍列出最相似的一条');

  const fuzzy = await run('builtin.learn_note', { kind: 'term', key: '抽象话', meaning: '抽象的表达' }, ctx);
  assert.match(fuzzy, /相近条目/);

  // 全角/半角视为同一 key。
  await run('builtin.learn_note', { kind: 'term', key: 'ＱＱ', meaning: '即时通讯' }, ctx);
  const dup = await run('builtin.learn_note', { kind: 'term', key: 'QQ', meaning: '同一个东西' }, ctx);
  assert.match(dup, /\[duplicate\]/);

  // 标点保留：C++ 与 C# 不是一回事。
  const csharp = await run('builtin.learn_note', { kind: 'term', key: 'C#', meaning: '另一门语言' }, ctx);
  assert.match(csharp, /记住了/);
});

test('learn：forget 跨 kind 必须指定；非法 kind 报错；key 用归一化形式比较', async () => {
  const { ctx } = fixture();
  await run('builtin.learn_note', { kind: 'term', key: '老张', meaning: '一个词' }, ctx);
  await run('builtin.learn_note', { kind: 'person', key: ' 老 张 ', meaning: '一个人', force: true }, ctx);

  const ambiguous = await run('builtin.learn_forget', { key: '老张' }, ctx);
  assert.match(ambiguous, /\[ambiguous\]/);
  assert.match(ambiguous, /term/);
  assert.match(ambiguous, /person/);

  await assert.rejects(() => run('builtin.learn_forget', { key: '老张', kind: 'nope' }, ctx), /kind 只能是/);
  const wrong = await run('builtin.learn_forget', { key: '老张', kind: 'game' }, ctx);
  assert.match(wrong, /没有 game 类/);

  // 归一化后相等即可命中：「老 张」删掉 term 类那条。
  const one = await run('builtin.learn_forget', { key: '老 张', kind: 'term' }, ctx);
  assert.match(one, /删掉了1条/);
  const list = await run('builtin.learn_recall', {}, ctx);
  assert.match(list, /一个人/);
  assert.doesNotMatch(list, /一个词/);

  const none = await run('builtin.learn_forget', { key: '没记过' }, ctx);
  assert.match(none, /没什么可删的/);
});

test('learn：旧档未分类不参与召回；归类后可读；超上限的旧档全部保留并被拒绝写入', async () => {
  const { ctx, files } = fixture();
  files.set('learn', {
    version: 1,
    notes: [
      {
        kind: 'term',
        key: '旧梗',
        meaning: '旧释义',
        usage: '旧用法',
        from: '群聊',
        at: '2026-01-01T00:00:00+08:00',
      },
    ],
  });
  // 旧笔记没有范围：标成未分类，不参与全包召回，但原档一字不改。
  let list = await run('builtin.learn_recall', {}, ctx);
  assert.doesNotMatch(list, /旧梗/);
  assert.match(list, /未分类旧笔记/);
  assert.equal((files.get('learn') as { notes: Array<{ scope?: unknown }> }).notes[0]!.scope, undefined);

  // 归类只补范围，不改正文/用法/来源。
  const classified = await run('builtin.learn_note', { kind: 'term', key: '旧梗', classify: true }, ctx);
  assert.match(classified, /已归类/);
  list = await run('builtin.learn_recall', {}, ctx);
  assert.match(list, /旧梗/);
  assert.match(list, /旧释义/);
  assert.match(list, /旧用法/);

  const updated = await run('builtin.learn_note', { kind: 'term', key: '旧梗', meaning: '新释义' }, ctx);
  assert.match(updated, /更新了/);
  list = await run('builtin.learn_recall', {}, ctx);
  assert.match(list, /旧用法/, 'usage 未显式给时保留');
  assert.match(list, /群聊/, 'from 未显式给时保留');

  // 旧档已经超过上限：不静默丢，读得到；新条目被拒。
  files.set('learn', { version: 1, notes: seeded(MAX_NOTES + 1) });
  const refused = await run('builtin.learn_note', { kind: 'term', key: '再加', meaning: 'x' }, ctx);
  assert.match(refused, /121\/120/);
  assert.equal((files.get('learn') as { notes: unknown[] }).notes.length, MAX_NOTES + 1);
});

test('learn：写盘失败时旧笔记原样保留，内容不变，也不回成功', async () => {
  const files = new Map<string, unknown>();
  let broken = false;
  const ctx: ImplementationContext = {
    ...fixture().ctx,
    state: {
      read: (name) => files.get(name),
      write: (name, value) => {
        if (broken) throw new Error('disk full');
        files.set(name, structuredClone(value));
      },
    },
  };
  await run('builtin.learn_note', { kind: 'term', key: '破防', meaning: '旧释义' }, ctx);
  const before = structuredClone(files.get('learn'));

  broken = true;
  const failed = await runOutcome(
    'builtin.learn_note',
    { kind: 'term', key: '破防', meaning: '新释义' },
    ctx,
  );
  assert.equal(failed.failed, true, '写失败是确定失败，不是成功');
  assert.match(failed.text, /保存失败/);
  assert.match(failed.text, /没有改动/);
  assert.deepEqual(files.get('learn'), before, '旧档一字未改');
  const list = await run('builtin.learn_recall', {}, ctx);
  assert.match(list, /旧释义/);
  assert.doesNotMatch(list, /新释义/);

  // 删除失败同样不落半笔：笔记还在。
  const deleted = await runOutcome('builtin.learn_forget', { key: '破防' }, ctx);
  assert.equal(deleted.failed, true);
  assert.match(deleted.text, /删除失败/);
  assert.deepEqual(files.get('learn'), before);
  assert.match(await run('builtin.learn_recall', {}, ctx), /旧释义/);

  // 恢复写盘后可以重试，旧笔记被正常更新。
  broken = false;
  const retried = await run('builtin.learn_note', { kind: 'term', key: '破防', meaning: '新释义' }, ctx);
  assert.match(retried, /更新了/);
  const after = await run('builtin.learn_recall', {}, ctx);
  assert.match(after, /新释义/);
  assert.doesNotMatch(after, /旧释义/, '同 kind 同 key 覆盖，不攒重复');
});

test('learn：保存写回整份档，不丢顶层字段；失败回执带上底层原因', async () => {
  const files = new Map<string, unknown>();
  let broken = false;
  const ctx: ImplementationContext = {
    ...fixture().ctx,
    state: {
      read: (name) => files.get(name),
      write: (name, value) => {
        if (broken) throw new Error('disk full');
        files.set(name, structuredClone(value));
      },
    },
  };
  // 以后加的顶层字段：一次保存不能把它静默洗掉。
  files.set('learn', { version: 1, notes: [], futureField: { keep: true } });
  await run('builtin.learn_note', { kind: 'term', key: '新词', meaning: '释义' }, ctx);
  const saved = files.get('learn') as Record<string, unknown>;
  assert.deepEqual(saved['futureField'], { keep: true });

  broken = true;
  const failed = await runOutcome('builtin.learn_note', { kind: 'term', key: '新词', meaning: '改过' }, ctx);
  assert.equal(failed.failed, true);
  assert.match(failed.text, /disk full/, '不吞掉底层错误');
  assert.match(failed.text, /没有改动/);
});

test('affinity.personProfile：按 personId 归一化（private: 前缀也能查到），空记录 null，tags 截 6', () => {
  const state = {
    version: 1,
    people: {
      '123456': {
        score: 10,
        callAs: '阿明',
        avoid: '别提加班',
        tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
        firstAt: '',
        lastAt: '',
      },
      empty: { score: 1, firstAt: '', lastAt: '' },
      'group:g1': { score: 1, callAs: '群', firstAt: '', lastAt: '' },
    },
    groups: {},
  };
  const read = (name: string): unknown => (name === 'bonds' ? state : undefined);
  const profile = personProfileOf(read, 'private:123456');
  assert.ok(profile);
  assert.equal(profile.callAs, '阿明');
  assert.deepEqual(personProfileOf(read, ' 123456 '), profile);
  assert.equal(personProfileOf(read, 'empty'), null, '字段全空按没有档案');
  assert.equal(personProfileOf(read, 'group:g1'), null, '群键不是人');
  assert.equal(personProfileOf(read, '999'), null);
  assert.equal(personProfileOf(() => undefined, '123456'), null, '没有档案时回退 null');
  assert.equal(personIdOf('private:123456'), '123456');
  assert.equal(personIdOf('group:1'), '');
});

test('learn 经壳读同包 affinity 档案：private: 前缀归一化，force 不越过', async (t) => {
  const h = await harness(t, {
    modules: { 'learn.enabled': true },
    readTools: [...READ_TOOLS, 'learn_recall'],
  });
  await askPrivate(h, '在吗');
  await authorizeAndExec(
    h,
    'affinity',
    'affinity_update',
    { person: 'u-a', callAs: '小 A' },
    { operationId: 'op-aff-profile' },
  );

  const { after } = await authorizeAndExec(
    h,
    'learn',
    'learn_note',
    { kind: 'person', key: 'private:u-a', meaning: '小 A' },
    { operationId: 'op-learn-profile' },
  );
  assert.match(after, /\[duplicate\] 人物档案里已有/);

  const forced = await exec(
    h,
    'learn',
    'learn_note',
    { kind: 'person', key: 'private:u-a', meaning: '小 A', force: true },
    { operationId: 'op-learn-profile-force' },
  );
  assert.match(textOf(forced), /\[duplicate\] 人物档案里已有/);

  const fresh = await exec(
    h,
    'learn',
    'learn_note',
    { kind: 'person', key: 'u-nobody', meaning: '新人' },
    { operationId: 'op-learn-new-person' },
  );
  assert.match(textOf(fresh), /记住了/);
  assert.doesNotMatch(textOf(fresh), /（人物档案正本：/);
});


/* ── 跨作用域覆盖与删除（审查 H14 / H29） ────────────────────── */

/** 三个说话面共用一份档案：A 私聊、B 私聊、A 在群 g1。 */
function sharedScopes(): {
  readonly a: ImplementationContext;
  readonly b: ImplementationContext;
  readonly group: ImplementationContext;
  readonly notes: () => Array<{ key: string; meaning: string; scope?: unknown }>;
} {
  const base = fixture();
  const as = (senderKeys: string[], speakerIds: string[]): ImplementationContext => ({
    ...base.ctx,
    senderKeys: new Set(senderKeys),
    speakerIds: new Set(speakerIds),
  });
  return {
    a: as(['private:u-a'], ['u-a']),
    b: as(['private:u-b'], ['u-b']),
    group: as(['group:g1'], ['u-a']),
    notes: () => {
      const raw = base.files.get('learn') as { notes?: Array<{ key: string; meaning: string }> };
      return raw?.notes ?? [];
    },
  };
}

test('同 kind 同 key 不覆盖别人的私聊笔记：各作用域各一条', async () => {
  const s = sharedScopes();
  await run('builtin.learn_note', { kind: 'term', key: '暗号', meaning: 'A的暗号' }, s.a);
  await run('builtin.learn_note', { kind: 'term', key: '暗号', meaning: 'B的暗号' }, s.b);
  assert.equal(s.notes().length, 2);
  assert.deepEqual(s.notes().map((note) => note.meaning), ['A的暗号', 'B的暗号']);
  // A 自己仍能更新，B 的那条不受影响。
  await run('builtin.learn_note', { kind: 'term', key: '暗号', meaning: 'A改的' }, s.a);
  assert.equal(s.notes().length, 2);
  assert.deepEqual(s.notes().map((note) => note.meaning), ['A改的', 'B的暗号']);
});

test('相近提示不列别人作用域里的 key', async () => {
  const s = sharedScopes();
  await run('builtin.learn_note', { kind: 'term', key: '紫罗兰暗号', meaning: 'A的' }, s.a);
  const text = await run('builtin.learn_note', { kind: 'term', key: '紫罗兰', meaning: 'B的' }, s.b);
  assert.ok(!text.includes('紫罗兰暗号'), `不该列出别人的笔记名：${text}`);
});

test('forget 只删本作用域命中的那条：同 key 在别处还留着', async () => {
  const s = sharedScopes();
  await run('builtin.learn_note', { kind: 'term', key: '暗号', meaning: '私聊的' }, s.a);
  await run('builtin.learn_note', { kind: 'term', key: '暗号', meaning: '群里的' }, s.group);
  assert.equal(s.notes().length, 2);
  const text = await run('builtin.learn_forget', { key: '暗号' }, s.group);
  assert.match(text, /删掉了1条/);
  assert.equal(s.notes().length, 1);
  assert.equal(s.notes()[0].meaning, '私聊的');
});


test('认不出位置时按会话存：本会话仍能召回与删除（审查 M45）', async () => {
  const { ctx } = fixture();
  // 未知的发送者键前缀 + 唯一发言人：作用域只剩会话与主体。
  const unknownCtx = { ...ctx, senderKeys: new Set(['weird:xyz']) };
  const noted = await run(
    'builtin.learn_note',
    { kind: 'term', key: '暗号', meaning: '桂花' },
    unknownCtx,
  );
  assert.doesNotMatch(noted, /失败|拒/);
  const recalled = await run('builtin.learn_recall', {}, unknownCtx);
  assert.match(recalled, /暗号/, `本会话要能召回：${recalled}`);
  const forgot = await run('builtin.learn_forget', { key: '暗号' }, unknownCtx);
  assert.match(forgot, /删掉了/, `本会话要能删除：${forgot}`);
});
