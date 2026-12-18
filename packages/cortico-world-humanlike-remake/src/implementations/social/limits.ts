/**
 * 面板数值的夹取：工具与面板共用同一对上下限，不各写一套。
 */
import {
  SOCIAL_MAX_RETENTION_DAYS,
  SOCIAL_MIN_RETENTION_DAYS,
  SOCIAL_RETENTION_DAYS,
} from './types.ts';

/** 保留天数：非数字用默认值；数字一律夹到 [7,3650] 的整数。 */
export function clampRetentionDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SOCIAL_RETENTION_DAYS;
  return Math.max(
    SOCIAL_MIN_RETENTION_DAYS,
    Math.min(SOCIAL_MAX_RETENTION_DAYS, Math.floor(value)),
  );
}
