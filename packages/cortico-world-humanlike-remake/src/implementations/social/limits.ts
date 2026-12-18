/**
 * 面板数值的夹取：工具与面板共用同一对上下限，不各写一套。
 * 夹取本体在 shared.ts，与 emotion 共用；本文件只绑定社交的默认值。
 */
import { clampRetentionDays as clampDays } from '../shared.ts';
import { SOCIAL_RETENTION_DAYS } from './types.ts';

/** 保留天数：非数字用默认值；数字一律夹到 [7,3650] 的整数。 */
export function clampRetentionDays(value: unknown): number {
  return clampDays(value, SOCIAL_RETENTION_DAYS);
}
