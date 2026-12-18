/**
 * 本地时间与静默时段：唯一一份换算。
 *
 * 时区来自宿主（WorldContext.timezone），不用机器本地时区：同一份配置在别的机器上
 * 也应得到同一个静默窗口。Intl 认不出时区时返回 undefined，调用方 fail-closed（不发送）。
 */

export interface LocalTime {
  /** 本地日期（YYYY-MM-DD），每日额度按它清零。 */
  readonly dayKey: string;
  /** 本地一天里的第几分钟（0–1439），静默时段按它判断。 */
  readonly minutes: number;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

/** 按时区缓存格式化器：每次调度都新建 Intl.DateTimeFormat 代价不小。 */
const FORMATTERS = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | undefined {
  const cached = FORMATTERS.get(timeZone);
  if (cached !== undefined) return cached ?? undefined;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    FORMATTERS.set(timeZone, formatter);
    return formatter;
  } catch {
    // 非法时区缓存为 null：同一配置的每次判定都失败，不用反复构造再抛。
    FORMATTERS.set(timeZone, null);
    return undefined;
  }
}

/** 某一时刻在指定时区的本地日期与分钟数；时区不合法时 undefined。 */
export function localTimeOf(date: Date, timeZone: string): LocalTime | undefined {
  const formatter = formatterFor(timeZone);
  if (formatter === undefined) return undefined;
  const parts = formatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): number | undefined => {
    const part = parts.find((item) => item.type === type);
    if (part === undefined) return undefined;
    const value = Number(part.value);
    return Number.isInteger(value) ? value : undefined;
  };
  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  const hour = pick('hour');
  const minute = pick('minute');
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined) {
    return undefined;
  }
  // 个别引擎在 h23 下仍给出 24 点表示午夜；归一到 0 点。
  const normalizedHour = hour === 24 ? 0 : hour;
  return { dayKey: `${year}-${pad2(month)}-${pad2(day)}`, minutes: normalizedHour * 60 + minute };
}

/** 解析 HH:MM（00:00–23:59）为分钟数；不合法返回 undefined。 */
export function parseClock(text: unknown): number | undefined {
  if (typeof text !== 'string') return undefined;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  if (match === null) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 是否落在静默窗口内：左闭右开，支持跨午夜（如 22:00–08:00）。
 * start === end 视为不设静默（无法用一个等长区间表示「全天静默」，用总开关关掉即可）。
 */
export function inQuietWindow(minutes: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
