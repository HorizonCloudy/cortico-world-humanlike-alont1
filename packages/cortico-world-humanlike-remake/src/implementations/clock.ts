/**
 * 时间感（clock）预审实现：只把宿主已有的时间解释成人话。
 *
 * 不另建时间源：
 * - 时刻来自 ctx.now（壳的 Clock），时区来自 ctx.timezone（WorldContext.timezone）；
 * - 不读系统时钟、不读本机时区、不联网对时。
 *
 * 从旧 src/modules/clock 移植的只是「钟点 → 时段」这层解释（不 import 根 src）：
 * 23:40 是数字，「深夜」才是「该睡了」。主动报时由壳的主动联系统一调度，
 * 本实现只负责被问到时回答。
 */
import type { ImplementationResult, RegisteredImplementation } from '../registry.ts';
import { localParts, nowOf, permissionsOf, timezoneOf } from './shared.ts';

/** 时段名；0 点算深夜，23:00–01:00 是一整段。 */
type PeriodName = '凌晨' | '清晨' | '上午' | '中午' | '下午' | '傍晚' | '晚上' | '深夜';

/** 各时段的起点（小时），必须按小时升序；没有条目时落回「深夜」。 */
const PERIOD_STARTS: ReadonlyArray<{ name: PeriodName; from: number }> = [
  { name: '凌晨', from: 1 },
  { name: '清晨', from: 5 },
  { name: '上午', from: 8 },
  { name: '中午', from: 11 },
  { name: '下午', from: 13 },
  { name: '傍晚', from: 17 },
  { name: '晚上', from: 19 },
  { name: '深夜', from: 23 },
];

const PERIOD_NOTES: Readonly<Record<PeriodName, string>> = {
  凌晨: '一天里最安静的一段，人通常已经睡了；还没睡就是熬过头了。',
  清晨: '天刚亮，多数人还在睡。',
  上午: '白天的正事时间，人可能不在。',
  中午: '饭点。',
  下午: '白天的正事时间，人可能不在。',
  傍晚: '收工前后。',
  晚上: '一天里最闲的一段，人通常在。',
  深夜: '该睡了。',
};

function periodOf(hour: number): PeriodName {
  let name: PeriodName = '深夜';
  for (const item of PERIOD_STARTS) {
    if (hour >= item.from) name = item.name;
  }
  return name;
}

interface ClockParts {
  readonly date: string;
  readonly clock: string;
  readonly weekday: string;
  readonly hour: number;
  readonly minute: number;
  readonly period: PeriodName;
}

/** 指定时区的日期、时刻、星期与时段；日期与钟点来自 shared.localParts，不另写一套 Intl。 */
function partsOf(now: Date, timezone: string): ClockParts {
  const local = localParts(now, timezone);
  return {
    date: local.monthDay,
    clock: local.clock,
    weekday: local.weekday,
    hour: local.hour,
    minute: local.minute,
    period: periodOf(local.hour),
  };
}

/** 分钟数说成人话：95 → 1 小时 35 分。 */
function humanMinutes(total: number): string {
  const minutes = Math.max(0, Math.round(total));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes - hours * 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`;
}

export const CLOCK_NOW: RegisteredImplementation = {
  id: 'builtin.clock_now',
  description:
    '现在几点、几号、星期几，属于一天里的哪个时段，今天还剩多久。只用宿主给的时间与时区，不另建时间源、不读本机时钟。',
  permissions: permissionsOf('builtin.clock_now'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now);
    const timezone = timezoneOf(ctx.timezone);
    const parts = partsOf(now, timezone);
    const passedMinutes = parts.hour * 60 + parts.minute;
    const leftMinutes = Math.max(0, 1440 - passedMinutes);
    return {
      text: [
        `现在是 ${parts.date} ${parts.clock} ${parts.weekday}，${parts.period}。${PERIOD_NOTES[parts.period]}`,
        `今天还剩 ${humanMinutes(leftMinutes)}。`,
        '这只是钟点，不替谁决定该做什么：对方没说的事，不按时间猜。',
      ].join('\n'),
    };
  },
};
