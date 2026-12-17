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
  messageText,
  planEvaluated,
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

test('planEvaluated：引用无法评估的触发词一律不挂载并记入 unevaluable', () => {
  const modules = [
    mod('quoted', { when: ['always'], unless: ['quoted_only'] }),
    mod('plain'),
    mod('invented', { when: ['invented'] }),
  ];
  const facts = { triggers: TURN_TRIGGER_TOKENS };
  const { plan, unevaluable } = planEvaluated(modules, TURN_TRIGGER_TOKENS, facts);

  assert.deepEqual(plan.mounted.map((item) => item.id), ['plain']);
  assert.deepEqual(unevaluable, [{ id: 'quoted', tokens: ['quoted_only'] }]);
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
