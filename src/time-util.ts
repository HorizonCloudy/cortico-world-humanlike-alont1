/** 把指定时区的墙钟日期与时间反推为 UTC 毫秒时间戳（纯 Intl，不依赖进程本地时区）。 */
export function zonedWallTimeToUtcMs(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  /** 调用点保留原迭代上限。夏令时缺口时刻的返回值取决于它。 */
  maxIterations = 3,
): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  let guess = targetAsUtc
  for (let i = 0; i < maxIterations; i++) {
    const parts = fmt.formatToParts(new Date(guess))
    const get = (type: Intl.DateTimeFormatPartTypes): number =>
      Number(parts.find((p) => p.type === type)?.value ?? 0)
    const h = get('hour') % 24
    const shownAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'))
    const diff = targetAsUtc - shownAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}
