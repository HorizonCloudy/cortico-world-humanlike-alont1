/** 手动时钟：测试同时拨墙上时钟与单调时钟，验证过期判定两者都看。 */
import type { Clock } from '../../src/clock.ts';

export class ManualClock implements Clock {
  private wall: Date;
  private mono: number;

  constructor(wall: Date = new Date('2026-12-18T00:00:00Z'), mono = 1000) {
    this.wall = wall;
    this.mono = mono;
  }

  wallNow(): Date {
    return new Date(this.wall.getTime());
  }

  monotonicMs(): number {
    return this.mono;
  }

  /** 两个钟一起走（正常时间流逝）。 */
  advance(ms: number): void {
    this.wall = new Date(this.wall.getTime() + ms);
    this.mono += ms;
  }

  /** 只拨墙上时钟：模拟系统时间被调整。 */
  setWall(wall: Date): void {
    this.wall = wall;
  }

  /** 只走单调时钟：模拟墙上时钟被拨回后真实时间仍在流逝。 */
  advanceMonotonic(ms: number): void {
    this.mono += ms;
  }
}
