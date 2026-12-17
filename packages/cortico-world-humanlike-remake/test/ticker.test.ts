import assert from 'node:assert/strict';
import test from 'node:test';
import { RefreshTicker, type TickerClock } from '../src/ticker.ts';

test('RefreshTicker：重复 start 先清旧定时器，stop 幂等', () => {
  let created = 0;
  let cleared = 0;
  const live = new Set<number>();
  const clock: TickerClock = {
    setInterval: () => {
      created += 1;
      live.add(created);
      return created;
    },
    clearInterval: (handle) => {
      cleared += 1;
      live.delete(handle as number);
    },
  };

  const ticker = new RefreshTicker(clock);
  ticker.start(() => {}, 1000);
  ticker.start(() => {}, 1000);
  assert.equal(created, 2);
  assert.equal(cleared, 1, '第二次 start 必须清掉第一个定时器');
  assert.equal(live.size, 1);
  assert.equal(ticker.running, true);

  ticker.stop();
  assert.equal(live.size, 0);
  assert.equal(ticker.running, false);

  ticker.stop();
  assert.equal(cleared, 2, 'stop 幂等，不重复清同一个句柄');
});
