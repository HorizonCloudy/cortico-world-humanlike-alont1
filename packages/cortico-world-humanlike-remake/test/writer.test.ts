/** 写权的文案与面板映射：纯函数，不需要宿主。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LEGACY_HOLD_REASON,
  LEGACY_WORLD_ID,
  holderText,
  unknownResultText,
  writerBadge,
  writerGateOf,
  writerLamp,
} from '../src/writer.ts';

test('持有者文案单一映射：重制版 / 旧世界 / 未知', () => {
  assert.equal(holderText('remake'), '重制版');
  assert.equal(holderText('legacy'), '旧世界');
  assert.equal(holderText('unknown'), '未知');
});

test('面板映射：写权灯与徽标按持有者给出固定文案', () => {
  const cases = [
    { gate: writerGateOf({ state: 'disabled' }), holder: '重制版', lamp: 'online', badge: '重制版', tone: 'on' },
    { gate: writerGateOf({ state: 'enabled' }), holder: '旧世界', lamp: 'offline', badge: '旧世界', tone: 'off' },
    {
      gate: writerGateOf({ state: 'unknown', reason: '配置坏了' }),
      holder: '未知',
      lamp: 'error',
      badge: '未知',
      tone: 'off',
    },
  ] as const;
  for (const item of cases) {
    const lamp = writerLamp(item.gate);
    assert.equal(lamp.label, '写权');
    assert.equal(lamp.state, item.lamp);
    assert.match(lamp.hint ?? '', new RegExp(`当前持有者：${item.holder}`));
    assert.doesNotMatch(lamp.hint ?? '', /undefined/);
    const badge = writerBadge(item.gate);
    assert.equal(badge.value, item.badge);
    assert.equal(badge.tone, item.tone);
  }
});

test('写权原因缺失时灯文案兜底，不显示 undefined', () => {
  const lamp = writerLamp({ state: 'blocked', holder: 'legacy' });
  assert.match(lamp.hint ?? '', /当前持有者：旧世界/);
  assert.match(lamp.hint ?? '', /没有原因说明/);
  assert.doesNotMatch(lamp.hint ?? '', /undefined/);
});

test('旧世界持有文案由 LEGACY_WORLD_ID 拼出，不写死 worlds.humanlike', () => {
  assert.match(LEGACY_HOLD_REASON, new RegExp(`worlds\\.${LEGACY_WORLD_ID}\\.enabled=true`));
  assert.match(LEGACY_HOLD_REASON, /当前写权由旧世界持有/);
  assert.match(LEGACY_HOLD_REASON, /先停用旧世界/);
});

test('结果未知文案统一：不回滚、不重试、先人工核对', () => {
  const text = unknownResultText('写回执前复读写权：旧世界人味正在运行');
  assert.match(text, /结果未知/);
  assert.match(text, /不回滚、不重试/);
  assert.match(text, /人工核对/);
});
