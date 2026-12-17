/**
 * 时间来源：墙上时钟与单调时钟分开取。
 * 过期判定必须同时看两者：墙上时钟能被系统时间调整拨回去，单调时钟不能，
 * 但单调时钟只在一个进程内可比。授权记录同时存墙上到期时刻与单调锚点。
 */
export interface Clock {
  /** 墙上时钟，可被系统时间调整影响。 */
  wallNow(): Date;
  /** 单调时钟（毫秒），只增不减；跨进程不可比。 */
  monotonicMs(): number;
}

export const SYSTEM_CLOCK: Clock = {
  wallNow: () => new Date(),
  monotonicMs: () => performance.now(),
};
