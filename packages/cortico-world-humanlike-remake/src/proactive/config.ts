/**
 * 主动联系配置：声明、默认值、上下限与严格读取。
 *
 * 读取一律 fail-closed：显式 null、未知键、类型或范围不对都拒绝整段，
 * 不悄悄回落到默认值放宽限制（缺省键才用默认值）。
 */
import { isRecord } from '../util.ts';
import { parseClock } from './local-time.ts';
import type { ProactiveParseResult } from './types.ts';

/** 主动联系的配置段；六项都由配置组声明。 */
export interface ProactiveConfig {
  /** 总开关；关掉后意图仍可登记，但调度器不发送。 */
  enabled: boolean;
  /** 静默开始（HH:MM，按宿主时区）。 */
  quietStart: string;
  /** 静默结束（HH:MM，按宿主时区；区间左闭右开）。 */
  quietEnd: string;
  /** 两次主动联系之间的基础最小间隔（分钟）。 */
  minIntervalMinutes: number;
  /** 每个本地自然日最多发送几条。 */
  dailyQuota: number;
  /** 每被婉拒一次，间隔再加这么多分钟；接受后退避清零。 */
  backoffMinutes: number;
}

/** 一周的分钟数：间隔、退避与它们的上限都用这一份，不写三个 10080。 */
export const WEEK_MINUTES = 7 * 24 * 60;

/** 配置组与运行期校验共用的上下限；只有一份。 */
export const PROACTIVE_LIMITS = {
  minIntervalMinutes: { min: 1, max: WEEK_MINUTES },
  dailyQuota: { min: 1, max: 100 },
  backoffMinutes: { min: 1, max: WEEK_MINUTES },
} as const;

/** 默认值：冻结，防止某个实例改动影响别的实例。defaults() 仍返回新的嵌套对象。 */
export const PROACTIVE_DEFAULTS: ProactiveConfig = Object.freeze({
  enabled: true,
  quietStart: '22:00',
  quietEnd: '08:00',
  minIntervalMinutes: 60,
  dailyQuota: 8,
  backoffMinutes: 30,
});

/** 间隔的绝对上限（7 天）：退避再多也不会无限拉长。 */
export const MAX_EFFECTIVE_INTERVAL_MINUTES = WEEK_MINUTES;

/** 有效间隔：基础间隔 + 每次婉拒的退避，封顶 7 天。 */
export function effectiveIntervalMinutes(cfg: ProactiveConfig, declines: number): number {
  const extra = Math.max(0, declines) * cfg.backoffMinutes;
  return Math.min(cfg.minIntervalMinutes + extra, MAX_EFFECTIVE_INTERVAL_MINUTES);
}

type IntCheck =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: string };

const intIn = (
  value: unknown,
  fallback: number,
  range: { readonly min: number; readonly max: number },
  name: string,
): IntCheck => {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, reason: `${name} 必须是整数` };
  }
  if (value < range.min || value > range.max) {
    return { ok: false, reason: `${name} 超出范围：${value}（允许 ${range.min}–${range.max}）` };
  }
  return { ok: true, value };
};

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'quietStart',
  'quietEnd',
  'minIntervalMinutes',
  'dailyQuota',
  'backoffMinutes',
]);

/**
 * 读主动联系配置：缺省字段用默认值，任何一项形状/范围不对都拒绝整段。
 * 显式 null 与未知键同样拒绝（README 的 fail-closed 口径）。
 */
export function readProactiveConfig(raw: unknown): ProactiveParseResult<ProactiveConfig> {
  if (raw === undefined) return { ok: true, value: { ...PROACTIVE_DEFAULTS } };
  if (!isRecord(raw)) return { ok: false, reason: 'proactive 配置必须是对象' };

  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) return { ok: false, reason: `proactive 配置含未知项：${key}` };
  }

  const rawEnabled = raw['enabled'];
  const enabled = rawEnabled === undefined ? PROACTIVE_DEFAULTS.enabled : rawEnabled;
  if (typeof enabled !== 'boolean') {
    return { ok: false, reason: `proactive.enabled 必须是布尔值：${JSON.stringify(enabled)}` };
  }

  const quietStart = raw['quietStart'] === undefined ? PROACTIVE_DEFAULTS.quietStart : raw['quietStart'];
  if (parseClock(quietStart) === undefined) {
    return { ok: false, reason: `proactive.quietStart 必须是 HH:MM（00:00–23:59）：${JSON.stringify(quietStart)}` };
  }
  const quietEnd = raw['quietEnd'] === undefined ? PROACTIVE_DEFAULTS.quietEnd : raw['quietEnd'];
  if (parseClock(quietEnd) === undefined) {
    return { ok: false, reason: `proactive.quietEnd 必须是 HH:MM（00:00–23:59）：${JSON.stringify(quietEnd)}` };
  }

  const minInterval = intIn(
    raw['minIntervalMinutes'],
    PROACTIVE_DEFAULTS.minIntervalMinutes,
    PROACTIVE_LIMITS.minIntervalMinutes,
    'proactive.minIntervalMinutes',
  );
  if (!minInterval.ok) return { ok: false, reason: minInterval.reason };
  const quota = intIn(
    raw['dailyQuota'],
    PROACTIVE_DEFAULTS.dailyQuota,
    PROACTIVE_LIMITS.dailyQuota,
    'proactive.dailyQuota',
  );
  if (!quota.ok) return { ok: false, reason: quota.reason };
  const backoff = intIn(
    raw['backoffMinutes'],
    PROACTIVE_DEFAULTS.backoffMinutes,
    PROACTIVE_LIMITS.backoffMinutes,
    'proactive.backoffMinutes',
  );
  if (!backoff.ok) return { ok: false, reason: backoff.reason };

  return {
    ok: true,
    value: {
      enabled,
      quietStart: String(quietStart),
      quietEnd: String(quietEnd),
      minIntervalMinutes: minInterval.value,
      dailyQuota: quota.value,
      backoffMinutes: backoff.value,
    },
  };
}
