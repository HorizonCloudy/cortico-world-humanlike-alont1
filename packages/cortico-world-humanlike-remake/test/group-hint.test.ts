/**
 * 群聊接话提醒（group）：只判断「接话还是旁听」，只随当轮出现。
 *
 * 全部用合成数据与假宿主：不调模型、不出网、不读本机。
 * 覆盖 #37 的验收：
 * - 群聊正例（点你 / 公开求助 / 两人互聊）；
 * - 反例（私聊不触发、普通闲聊不插话、面板关掉后不挂载）；
 * - 不单独唤醒（附注只 piggyback）、不拦发送（零工具）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePack } from 'humanlike-playbook-schema';
import type { ModuleManifest } from 'humanlike-playbook-schema';
import type { TurnNoteContext } from '../src/registry.ts';
import { GROUP_HINT, groupAdviceOf, type GroupHintFacts } from '../src/implementations/group.ts';
import { readPackDirectory } from '../src/loader.ts';
import { IMPLEMENTATION_INFOS, TURN_NOTE_MODULE_PROVIDERS, TURN_NOTE_PROVIDERS } from '../src/registry.ts';
import {
  DEFAULT_PACK_DIR,
  DEFAULT_PACK_ID,
  GROUP_SENDER,
  GROUP_SESSION,
  SESSION_A,
  askGroup,
  askPrivate,
  assertInjected,
  assertNotInjected,
  harness,
  invokePanel,
} from './helpers/default-pack.ts';
import { pushIncoming } from './helpers/world.ts';

const facts = (latestText: string, overrides: Partial<GroupHintFacts> = {}): ReturnType<typeof groupAdviceOf> =>
  groupAdviceOf({
    channel: 'group',
    latestText,
    speakers: 1,
    atMe: false,
    directRequest: false,
    ...overrides,
  });

/** 直接调附注提供者：面板之外的事实（atMe、混合批次）在这里构造。 */
const hint = (overrides: Partial<TurnNoteContext>): string | { suppressStatic?: boolean; text?: string } | undefined =>
  GROUP_HINT.provide({
    sessionKey: GROUP_SESSION,
    senderKeys: new Set([GROUP_SENDER]),
    speakerIds: new Set(['u-b']),
    triggers: new Set(['scene_group']),
    latestText: '',
    latestSenderKey: GROUP_SENDER,
    atMe: false,
    mentioned: false,
    directRequest: false,
    state: { read: () => undefined },
    now: new Date('2026-12-18T00:00:00Z'),
    timezone: 'UTC',
    ...overrides,
  });

test('group：正例与反例的纯判定（不靠模型）', () => {
  // 点到本人：字面规则（没有 atMe 元数据时的兜底）。
  assert.equal(facts('@你 在吗？'), 'addressed');
  assert.equal(facts('@某人(你) 帮我看下'), 'addressed');
  assert.equal(facts('你觉得这个怎么样？'), 'addressed');
  // 点到本人：信封事实优先。真实 @<角色名> 不一定含字面「你」。
  assert.equal(facts('小明你好', { atMe: true }), 'addressed');
  // 公开求助。
  assert.equal(facts('大家谁知道这个怎么弄？'), 'open');
  assert.equal(facts('有人吗'), 'open');
  // 旁听信号：回别人、短附和、一批里多人。
  assert.equal(facts('@小明 你昨天说的那个'), 'listen');
  assert.equal(facts('[回复#12] 好的'), 'listen');
  assert.equal(facts('嗯嗯'), 'listen');
  assert.equal(facts('今天天气不错', { speakers: 2 }), 'listen');
  // 在回别人时，即使正文像公开问句也先旁听，不反过来劝她插话。
  assert.equal(facts('[回复#12] 大家谁知道这个怎么弄？'), 'listen');
  // 不该出现：私聊、普通闲聊、空正文。
  assert.equal(facts('@你 在吗？', { channel: 'private' }), undefined, '私聊不触发');
  assert.equal(facts('今天天气不错'), undefined);
  assert.equal(facts('   '), undefined);
});

test('group：混合批次按最后一封来信判场合，atMe/mentioned 来自信封', () => {
  // senderKeys 里同时有群键（整批累积）也不影响：最后一封是私聊就按私聊。
  const mixed = hint({
    latestSenderKey: 'private:u-a',
    senderKeys: new Set([GROUP_SENDER, 'private:u-a']),
    latestText: '@你 在吗？',
  });
  assert.deepEqual(mixed, { suppressStatic: true }, '混合批次不拿整批 senderKeys 判群聊');

  // 最后一封是群聊：正常给提示。
  assert.match(String(hint({ latestText: '@你 在吗？' })), /〔群聊〕/);
  // mentioned 与 atMe 同等：真实 @<角色名> 走任一信封标记都算点到你。
  assert.match(String(hint({ latestText: '小明你好', mentioned: true })), /这条在点你/);
  // direct_request 事实让公开问句成立（不靠第二套问句规则）。
  assert.match(String(hint({ latestText: '大家谁知道', directRequest: true })), /公开问的/);
});

test('group 是零工具的当轮附注模块：登记在模块附注表，不进工具实现表', () => {
  assert.equal(TURN_NOTE_PROVIDERS.get(GROUP_HINT.id), GROUP_HINT.provide);
  assert.equal(TURN_NOTE_MODULE_PROVIDERS.get(`${DEFAULT_PACK_ID}/group`), GROUP_HINT.id);

  const result = validatePack(
    { files: readPackDirectory(DEFAULT_PACK_DIR) },
    { implementations: IMPLEMENTATION_INFOS },
  );
  assert.equal(result.ok, true, result.ok ? '' : result.issues.map((issue) => issue.message).join('\n'));
  if (!result.ok) return;
  const module = result.modules.find((item: ModuleManifest) => item.id === 'group');
  assert.ok(module);
  assert.deepEqual(module.tools, [], '没有工具：没有发送入口，也拦不了发送');
  assert.deepEqual(module.when, ['scene_group']);
  assert.deepEqual(module.inject, ['turn_event']);
});

test('群聊正例：点你 → 接话；公开求助 → 可以接；在回别人 → 旁听', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });

  const addressed = await askGroup(h, '@你 在吗？');
  assertInjected(addressed, 'group');
  assert.match(addressed!, /〔群聊〕这条在点你/);

  const open = await askGroup(h, '大家谁知道这个怎么弄？');
  assert.match(open!, /〔群聊〕这是在群里公开问的/);

  const listen = await askGroup(h, '@小明 你昨天说的那个');
  assert.match(listen!, /〔群聊〕这像是他们在彼此接话/);
});

test('群聊反例：私聊不触发；普通闲聊不插话；面板关掉后整段不出现', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });

  const privateNote = await askPrivate(h, '@你 在吗？');
  assertNotInjected(privateNote, 'group');
  assert.ok(!privateNote!.includes('〔群聊〕'), '私聊没有群聊提示');

  // 普通闲聊：没有接话/旁听的证据，整段收掉（静态说明也不出现）。
  const neutral = await askGroup(h, '今天天气不错');
  assertNotInjected(neutral, 'group');

  await invokePanel(h, 'setModule', [{ key: 'group.enabled', enabled: false }]);
  const off = await askGroup(h, '@你 在吗？');
  assertNotInjected(off, 'group');

  // 重新打开即恢复。
  await invokePanel(h, 'setModule', [{ key: 'group.enabled', enabled: true }]);
  assert.match((await askGroup(h, '@你 在吗？'))!, /〔群聊〕/);
});

test('不单独唤醒：附注只 piggyback，除来信本身外不推任何事件', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });
  const pushedBefore = h.host.pushed.length;
  await pushIncoming(h.host, '@你 在吗？', {
    senderKey: GROUP_SENDER,
    sessionKey: GROUP_SESSION,
    meta: { sender: { openid: 'u-b' } },
  });
  assert.equal(h.host.deferred.at(-1)?.trigger, 'piggyback', '不单独唤醒模型');
  const note = await h.host.renderNext();
  assert.match(note ?? '', /〔群聊〕/);
  assert.equal(h.host.pushed.length, pushedBefore + 1, '只落了来信本身，没有额外的主动联系');
});

// 最后一条正文完全相同，只换点名标记所在的消息。两种标记都应只看当条。
for (const flag of ['atMe', 'mentioned'] as const) {
  for (const onLast of [false, true]) {
    const scenario = onLast ? '末条点名优先于旁听' : '前条点名不延续到回复别人';
    test(`群聊同批（${flag}）：${scenario}`, async (t) => {
      const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });
      const before = h.host.pushed.length;
      const group = { senderKey: GROUP_SENDER, sessionKey: GROUP_SESSION };
      await pushIncoming(h.host, '在吗？', {
        ...group,
        meta: { sender: { openid: 'u-b' }, ...(!onLast ? { [flag]: true } : {}) },
      });
      await pushIncoming(h.host, '@小明 大家几点集合？', {
        ...group,
        meta: { sender: { openid: 'u-c' }, ...(onLast ? { [flag]: true } : {}) },
      });
      assert.equal(h.host.deferred.at(-1)?.trigger, 'piggyback');
      const note = (await h.host.renderNext()) ?? '';
      const addressed = /〔群聊〕这条在点你/;
      const listen = /〔群聊〕这像是他们在彼此接话/;
      assert.match(note, onLast ? addressed : listen);
      assert.doesNotMatch(note, onLast ? listen : addressed);
      assert.doesNotMatch(note, /〔群聊〕这是在群里公开问的/);
      assert.equal(h.host.pushed.length, before + 2, '只有两条来信，没有额外事件');
    });
  }
}

test('群聊引用：引用里的点名不算本轮点名，自己的公开提问仍能识别', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });
  const quote = '@你 在吗？';
  const options = {
    senderKey: GROUP_SENDER,
    sessionKey: GROUP_SESSION,
    meta: { sender: { openid: 'u-b' }, quote },
  };
  await pushIncoming(h.host, quote, options);
  const quotedOnly = await h.host.renderNext();
  assert.notEqual(quotedOnly, undefined, '确实消费了这一批来信');
  assertNotInjected(quotedOnly ?? null, 'group');
  assert.doesNotMatch(quotedOnly ?? '', /〔群聊〕/);

  await pushIncoming(h.host, `${quote}\n大家几点集合？`, options);
  const ownQuestion = (await h.host.renderNext()) ?? '';
  assert.match(ownQuestion, /〔群聊〕这是在群里公开问的/);
  assert.doesNotMatch(ownQuestion, /这条在点你|这像是他们在彼此接话/);
});

test('群聊跨批：上一批有多人发言和点名，下一批单人闲聊不沿用点名或旁听提示', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });
  const group = { senderKey: GROUP_SENDER, sessionKey: GROUP_SESSION };
  await pushIncoming(h.host, '我到了', { ...group, meta: { sender: { openid: 'u-b' } } });
  await pushIncoming(h.host, '车站见', { ...group, meta: { sender: { openid: 'u-c' }, atMe: true } });
  assert.match((await h.host.renderNext()) ?? '', /〔群聊〕这条在点你/);

  await pushIncoming(h.host, '今天风挺大', { ...group, meta: { sender: { openid: 'u-b' } } });
  const neutral = await h.host.renderNext();
  assert.notEqual(neutral, undefined, '确实消费了下一批来信');
  assertNotInjected(neutral ?? null, 'group');
  assert.doesNotMatch(neutral ?? '', /〔群聊〕/);
  assert.match((await askGroup(h, '@你 在吗？')) ?? '', /〔群聊〕这条在点你/);
});

test('一批里有多人发言：没有点到你时给旁听建议', async (t) => {
  const h = await harness(t, { scopes: [SESSION_A, GROUP_SESSION] });
  await pushIncoming(h.host, '我先说一句', {
    senderKey: GROUP_SENDER,
    sessionKey: GROUP_SESSION,
    meta: { sender: { openid: 'u-b' } },
  });
  await pushIncoming(h.host, '我也在', {
    senderKey: GROUP_SENDER,
    sessionKey: GROUP_SESSION,
    meta: { sender: { openid: 'u-c' } },
  });
  const note = await h.host.renderNext();
  assert.match(note ?? '', /旁听/);
  assert.doesNotMatch(note ?? '', /这条在点你/);
});
