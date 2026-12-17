/**
 * 定时刷新器：重复 start 先清掉旧定时器，不泄漏；stop 幂等。
 * 时钟可注入，测试能数出「建了几个、清了几个」。
 */

export interface TickerClock {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const REAL_CLOCK: TickerClock = {
  setInterval: (handler, ms) => {
    const timer = setInterval(handler, ms);
    timer.unref?.();
    return timer;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export class RefreshTicker {
  private readonly clock: TickerClock;
  private handle: unknown;

  constructor(clock: TickerClock = REAL_CLOCK) {
    this.clock = clock;
  }

  get running(): boolean {
    return this.handle !== undefined;
  }

  start(handler: () => void, intervalMs: number): void {
    this.stop();
    this.handle = this.clock.setInterval(handler, intervalMs);
  }

  stop(): void {
    if (this.handle === undefined) return;
    this.clock.clearInterval(this.handle);
    this.handle = undefined;
  }
}
