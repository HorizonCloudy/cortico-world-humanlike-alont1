/**
 * 启用期（enablement）：一次 start 到 stop 之间的时间段，B 级授权的免重问范围。
 *
 * 它不是进程代号：同一个进程里 stop 后再 start 就是新的启用期，
 * 旧 B 级授权与旧待确认请求随之失效。A 级只看会话，不受影响；
 * C 级是单次令牌，也不跨启用期（单调过期锚点只在同一启用期内可比）。
 */
import { randomBytes } from 'node:crypto';

export interface Enablement {
  readonly id: string;
  readonly startedAt: Date;
  readonly startedMonoMs: number;
}

export class EnablementState {
  private current: Enablement | undefined;

  /** 开始启用期；已在启用期内时保持不变（重复 start 不换范围）。 */
  begin(now: Date, monotonicMs: number): Enablement {
    if (this.current !== undefined) return this.current;
    this.current = { id: randomBytes(8).toString('hex'), startedAt: now, startedMonoMs: monotonicMs };
    return this.current;
  }

  /** 结束启用期：之后 B/C 一律不匹配，直到下一次 begin。 */
  end(): void {
    this.current = undefined;
  }

  get(): Enablement | undefined {
    return this.current;
  }

  id(): string | undefined {
    return this.current?.id;
  }
}
