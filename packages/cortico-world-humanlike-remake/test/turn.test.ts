/**
 * turn.ts 的归一化与可评估性：与旧世界的有意差异都在这里钉住。
 * 只测纯函数，不需要宿主。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { ModuleManifest } from 'humanlike-playbook-schema';
import { WORLD_ID } from '../src/identity.ts';
import {
  CONTEXT_FREE_TRIGGER_TOKENS,
  TURN_TRIGGER_TOKENS,
  incomingEvents,
  isIncomingEvent,
  isRequestEvent,
  isWorkRequest,
  messageText,
  ownBodyOf,
  planEvaluated,
  quotedTextOf,
  turnContextsOf,
  turnTriggersOf,
} from '../src/turn.ts';

const makeEvent = (overrides: Partial<EventEnvelope> = {}): EventEnvelope => ({
  cursor: 1,
  type: 'message',
  ts: new Date(0).toISOString(),
  source: 'qq',
  origin: 'external',
  text: '你好',
  ...overrides,
});

const mod = (id: string, overrides: Partial<ModuleManifest> = {}): ModuleManifest => ({
  id,
  when: ['always'],
  unless: [],
  inject: ['turn_event'],
  prompt: `modules/${id}/prompt.md`,
  tools: [],
  ...overrides,
});

test('messageText：优先 messageText，群聊完整信封不当成本人原话', () => {
  assert.equal(messageText(makeEvent({ text: '信封', meta: { messageText: '原话' } })), '原话');
  // 群聊信封可能夹带历史、别人的引文或投递说明。
  assert.equal(
    messageText(makeEvent({ text: '群聊完整信封', meta: { conv: 'group:1', channel: 'qq' } })),
    '',
  );
  assert.equal(
    messageText(makeEvent({ text: '群聊完整信封', meta: { conv: 'group:1', messages: [] } })),
    '',
  );
  // 私聊信封不触发这条守卫。
  assert.equal(messageText(makeEvent({ text: '私聊正文', meta: { conv: 'private:1', channel: 'qq' } })), '私聊正文');
  assert.equal(messageText(makeEvent({ text: '普通正文' })), '普通正文');
});

test('isIncomingEvent：外部、未归档、非临时、非本人、非通知/回放/内部来源', () => {
  assert.equal(isIncomingEvent(makeEvent()), true);
  assert.equal(isIncomingEvent(makeEvent({ type: 'console.input' })), true);
  assert.equal(isIncomingEvent(makeEvent({ type: 'qq.message' })), true);

  const rejected: Array<[string, EventEnvelope]> = [
    ['非外部来源', makeEvent({ origin: 'internal' })],
    ['归档', makeEvent({ contextDelivery: 'archive-only' })],
    ['临时', makeEvent({ ephemeral: true })],
    ['meta 归档', makeEvent({ meta: { contextDelivery: 'archive-only' } })],
    ['meta 临时', makeEvent({ meta: { ephemeral: true } })],
    ['出站', makeEvent({ meta: { direction: 'outbound' } })],
    ['自己', makeEvent({ meta: { self: true } })],
    ['isSelf', makeEvent({ meta: { isSelf: true } })],
    ['bot', makeEvent({ meta: { bot: true } })],
    ['fromSelf', makeEvent({ meta: { fromSelf: true } })],
    ['材料事件', makeEvent({ meta: { materialKind: 'file' } })],
    ['源事件', makeEvent({ meta: { sourceEvent: 3 } })],
    ['通知', makeEvent({ meta: { notice_type: 'group_recall' } })],
    ['通知 camel', makeEvent({ meta: { noticeType: 'poke' } })],
    ['拍一拍', makeEvent({ meta: { pokeFrom: 1 } })],
    ['补拉', makeEvent({ meta: { backfill: true } })],
    ['历史', makeEvent({ meta: { history: true } })],
    ['回放', makeEvent({ meta: { replay: true } })],
    ['QQ 空批次', makeEvent({ type: 'qq.message', meta: { batchCount: 0 } })],
    ['内部来源', makeEvent({ source: WORLD_ID })],
    ['非消息类型', makeEvent({ type: 'tool.result' })],
  ];
  for (const [name, event] of rejected) {
    assert.equal(isIncomingEvent(event), false, name);
  }
});

test('turnTriggersOf：一批多封来信合并事实，不取最后一封', () => {
  const first = makeEvent({
    cursor: 2,
    text: '在吗？',
    senderKey: 'group:42',
    meta: { senderId: 'u-1' },
  });
  // 表情/空文本：旧实现只取最后一封时会把 direct_request 丢掉。
  const second = makeEvent({
    cursor: 3,
    text: '',
    senderKey: 'private:u-2',
  });

  const merged = turnTriggersOf(incomingEvents([first, second]));
  assert.equal(merged.has('direct_request'), true, '前一封的正文不能被后一封空文本盖掉');
  assert.equal(merged.has('scene_group'), true);
  assert.equal(merged.has('scene_private'), true);
  assert.equal(merged.has('speaker_unknown'), true, '有一封认不出发言人就是 unknown');
  assert.equal(merged.has('speaker_known'), false);

  const known = turnTriggersOf(incomingEvents([first]));
  assert.equal(known.has('speaker_known'), true);
  assert.equal(known.has('speaker_unknown'), false);
});

test('quotedTextOf：只认信封上明确标出的引用字段', () => {
  assert.equal(quotedTextOf({ quote: '原话' }), '原话');
  assert.equal(quotedTextOf({ quote: { text: '原话' } }), '原话');
  assert.equal(quotedTextOf({ reply: { messageText: '原话' } }), '原话');
  assert.equal(quotedTextOf({ quoted: '原话' }), '原话');
  assert.equal(quotedTextOf({}), '');
  assert.equal(quotedTextOf(undefined), '');
  assert.equal(quotedTextOf({ quote: 42 }), '', '非字符串/对象不当引用');
});

test('ownBodyOf：正文去掉引用原话（全部出现，不只第一处）', () => {
  assert.deepEqual(
    ownBodyOf(makeEvent({ text: '[回复] 蓝灯是什么意思？', meta: { quote: '蓝灯是什么意思？' } })),
    { text: '[回复]', quoted: true, ambiguous: false },
  );
  assert.deepEqual(
    ownBodyOf(makeEvent({ text: '蓝灯是什么意思？', meta: { quote: '蓝灯是什么意思？' } })),
    { text: '', quoted: true, ambiguous: false },
  );
  assert.deepEqual(ownBodyOf(makeEvent({ text: '普通正文' })), {
    text: '普通正文',
    quoted: false,
    ambiguous: false,
  });
  // 同一句引用在正文里出现两次：两处都去掉，不留残片。
  assert.equal(
    ownBodyOf(makeEvent({ text: '蓝灯 蓝灯', meta: { quote: '蓝灯' } })).text,
    '',
  );
  // 引用被括号包裹：剥掉括号后只剩括号，不算本人正文。
  assert.equal(
    ownBodyOf(makeEvent({ text: '「蓝灯是什么意思？」', meta: { quote: '蓝灯是什么意思？' } })).text,
    '',
  );
});

test('ownBodyOf：引用被截断或在正文里找不到时，不把整段当本人正文', () => {
  const truncated = ownBodyOf(makeEvent({ text: '蓝灯是什么意思？我也想问', meta: { quote: '蓝灯是什么…' } }));
  assert.deepEqual(truncated, { text: '', quoted: true, ambiguous: true });

  const missing = ownBodyOf(makeEvent({ text: '蓝灯是什么意思？', meta: { quote: '完全不同的原话' } }));
  assert.deepEqual(missing, { text: '', quoted: true, ambiguous: true });

  // 反例：带省略号的引用不能被当成本人问句。
  const triggers = turnTriggersOf(
    incomingEvents([makeEvent({ text: '蓝灯是什么…我也想问？', meta: { quote: '蓝灯是什么…' } })]),
  );
  assert.equal(triggers.has('direct_request'), false);
  assert.equal(triggers.has('quoted_only'), true);
});

test('turnTriggersOf：只引用别人的提问时 quoted_only，不把引用当成本人的请求', () => {
  const quoteOnly = turnTriggersOf(
    incomingEvents([makeEvent({ text: '蓝灯是什么意思？', meta: { quote: '蓝灯是什么意思？' } })]),
  );
  assert.equal(quoteOnly.has('quoted_only'), true);
  assert.equal(quoteOnly.has('direct_request'), false);

  const withOwn = turnTriggersOf(
    incomingEvents([
      makeEvent({ text: '蓝灯是什么意思？我也想问：为什么叫蓝灯？', meta: { quote: '蓝灯是什么意思？' } }),
    ]),
  );
  assert.equal(withOwn.has('quoted_only'), false);
  assert.equal(withOwn.has('direct_request'), true);
});

test('turnTriggersOf：direct_request 只认带问句/请求标记或显式 @ 的正文', () => {
  const cases: Array<[string, EventEnvelope, boolean]> = [
    ['疑问词', makeEvent({ text: '蓝灯是什么意思' }), true],
    ['问号', makeEvent({ text: '在吗？' }), true],
    ['请求', makeEvent({ text: '帮我查一下蓝灯' }), true],
    ['私聊也要有标记', makeEvent({ text: '今天天气不错', senderKey: 'private:u-1' }), false],
    ['私聊问句', makeEvent({ text: '今天天气怎么样？', senderKey: 'private:u-1' }), true],
    ['群里 @', makeEvent({ text: '今天天气不错', senderKey: 'group:1', meta: { atMe: true } }), true],
    ['普通闲聊', makeEvent({ text: '今天天气不错', senderKey: 'group:1' }), false],
    ['闲聊带呢', makeEvent({ text: '今天天气不错呢', senderKey: 'group:1' }), false],
    ['闲聊带吗', makeEvent({ text: '吃了吗', senderKey: 'group:1' }), false],
    ['没什么', makeEvent({ text: '没什么', senderKey: 'group:1' }), false],
    ['没什么意思', makeEvent({ text: '没什么意思', senderKey: 'group:1' }), false],
  ];
  for (const [name, event, expected] of cases) {
    assert.equal(turnTriggersOf(incomingEvents([event])).has('direct_request'), expected, name);
  }
});

test('isRequestEvent：与 direct_request 同一套判定，供词典排除早先提问', () => {
  assert.equal(isRequestEvent(makeEvent({ text: '蓝灯是什么意思？' })), true);
  assert.equal(isRequestEvent(makeEvent({ text: '今天天气不错' })), false);
  // 只引用别人的提问：不是本人的请求。
  assert.equal(isRequestEvent(makeEvent({ text: '蓝灯是什么意思？', meta: { quote: '蓝灯是什么意思？' } })), false);
});

test('turnContextsOf：按会话分组，senderKeys 按会话累积', () => {
  const a1 = makeEvent({ cursor: 1, text: '在吗？', senderKey: 'group:1', meta: { sessionKey: 's-a' } });
  const b = makeEvent({ cursor: 2, text: '天气不错', senderKey: 'private:2', meta: { sessionKey: 's-b' } });
  const a2 = makeEvent({ cursor: 3, text: '', senderKey: 'group:1', meta: { sessionKey: 's-a' } });
  const map = turnContextsOf([a1, b, a2]);

  assert.deepEqual([...map.keys()].sort(), ['s-a', 's-b']);
  assert.equal(map.get('s-a')?.fromCursor, 1);
  assert.equal(map.get('s-a')?.lastCursor, 3);
  assert.equal(map.get('s-a')?.triggers.has('direct_request'), true);
  assert.equal(map.get('s-b')?.triggers.has('direct_request'), false);
  assert.deepEqual([...(map.get('s-a')?.senderKeys ?? [])], ['group:1']);

  // 同一会话的下一批：旧的发送者范围保留，新的并进来。
  const again = turnContextsOf(
    [makeEvent({ cursor: 4, text: 'x', senderKey: 'group:9', meta: { sessionKey: 's-a' } })],
    map,
  );
  assert.deepEqual([...(again.get('s-a')?.senderKeys ?? [])].sort(), ['group:1', 'group:9']);
});

test('planEvaluated：引用无法评估的触发词一律不挂载并记入 unevaluable', () => {
  const modules = [
    mod('quoted', { when: ['always'], unless: ['history_only'] }),
    mod('plain'),
    mod('invented', { when: ['invented'] }),
  ];
  const facts = { triggers: TURN_TRIGGER_TOKENS };
  const { plan, unevaluable } = planEvaluated(modules, TURN_TRIGGER_TOKENS, facts);

  assert.deepEqual(plan.mounted.map((item) => item.id), ['plain']);
  assert.deepEqual(unevaluable, [{ id: 'quoted', tokens: ['history_only'] }]);
  // 词表外的词交给 planTurn 报 unknown_trigger，不抢诊断。
  assert.equal(plan.skipped.find((item) => item.id === 'invented')?.reason, 'unknown_trigger');
  assert.equal(unevaluable.some((item) => item.id === 'invented'), false);
});

test('planEvaluated：停用/未授权的模块先报更具体的原因，不当成不可评估', () => {
  const modules = [mod('off', { unless: ['quoted_only'] })];
  const facts = { triggers: CONTEXT_FREE_TRIGGER_TOKENS, disabledModules: new Set(['off']) };
  const { plan, unevaluable } = planEvaluated(modules, CONTEXT_FREE_TRIGGER_TOKENS, facts);
  assert.deepEqual(unevaluable, []);
  assert.equal(plan.skipped[0]?.reason, 'disabled');
});

test('isWorkRequest 词边界：英文标记不误命中普通词', () => {
  // 旧写法 CI\b 会命中 sci-fi（sci 里的 ci 后面正好是连字符）。
  assert.equal(isWorkRequest('推荐点科幻片，sci-fi 那种'), false);
  assert.equal(isWorkRequest('这两版 different 吗'), false);
  assert.equal(isWorkRequest('这是一个 commitment'), false);
  assert.equal(isWorkRequest('今天天气不错'), false);

  assert.equal(isWorkRequest('帮我 diff 一下这两个文件'), true);
  assert.equal(isWorkRequest('commit 这个改动'), true);
  assert.equal(isWorkRequest('CI 挂了，看看日志'), true);
  assert.equal(isWorkRequest('先跑一下 typecheck'), true);
  assert.equal(isWorkRequest('PR #12 的单元测试'), true);
});
