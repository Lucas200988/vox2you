import { DateTime, Interval } from 'luxon'

export const DEFAULT_TIMEZONE = 'America/Cuiaba'

export function nowUtc(): Date {
  return new Date()
}

export function toZoned(date: Date, timezone: string): DateTime {
  return DateTime.fromJSDate(date, { zone: 'utc' }).setZone(timezone)
}

export function formatInZone(
  date: Date,
  timezone: string,
  format = "dd/MM/yyyy 'às' HH:mm",
): string {
  return toZoned(date, timezone).setLocale('pt-BR').toFormat(format)
}

export function hoursBetween(a: Date, b: Date): number {
  return Math.abs(b.getTime() - a.getTime()) / 36e5
}

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 36e5)
}

export function addDays(date: Date, days: number): Date {
  return addHours(date, days * 24)
}

export interface BusinessHoursRule {
  /** 1 = Monday … 7 = Sunday (ISO) */
  weekday: number
  start: string // HH:mm
  end: string // HH:mm
}

export function isWithinRules(date: Date, timezone: string, rules: BusinessHoursRule[]): boolean {
  if (!rules.length) return true
  const zoned = toZoned(date, timezone)
  const minutes = zoned.hour * 60 + zoned.minute
  return rules.some((r) => {
    if (r.weekday !== zoned.weekday) return false
    return minutes >= toMinutes(r.start) && minutes < toMinutes(r.end)
  })
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((n) => Number.parseInt(n, 10))
  return (h ?? 0) * 60 + (m ?? 0)
}

/** Whether `date` falls in a quiet-hours window (which may cross midnight). */
export function isQuietHours(date: Date, timezone: string, start: string, end: string): boolean {
  const zoned = toZoned(date, timezone)
  const minutes = zoned.hour * 60 + zoned.minute
  const s = toMinutes(start)
  const e = toMinutes(end)
  if (s === e) return false
  if (s < e) return minutes >= s && minutes < e
  return minutes >= s || minutes < e
}

/** Move `date` forward to the next moment outside quiet hours. */
export function nextAllowedTime(date: Date, timezone: string, start: string, end: string): Date {
  if (!isQuietHours(date, timezone, start, end)) return date
  const zoned = toZoned(date, timezone)
  const e = toMinutes(end)
  let candidate = zoned.set({ hour: Math.floor(e / 60), minute: e % 60, second: 0, millisecond: 0 })
  if (candidate <= zoned) candidate = candidate.plus({ days: 1 })
  return candidate.toUTC().toJSDate()
}

/**
 * The moment `minutes` of business time have passed since `from`: only the time inside `rules`
 * counts ("one business hour" after 17:30 ends the next morning). Without rules every minute
 * counts; with rules that never open in two weeks, the plain sum is returned.
 */
export function addBusinessMinutes(
  from: Date,
  minutes: number,
  timezone: string,
  rules: BusinessHoursRule[],
): Date {
  const plain = new Date(from.getTime() + Math.max(0, minutes) * 60000)
  if (!rules.length || minutes <= 0) return plain
  let remaining = minutes
  let day = toZoned(from, timezone).startOf('day')
  // minutes into the first day; every later day starts at 00:00
  let cursor = toZoned(from, timezone).diff(day, 'minutes').minutes
  for (let i = 0; i < 15; i++) {
    const windows = rules
      .filter((r) => r.weekday === day.weekday)
      .map((r) => ({ start: toMinutes(r.start), end: toMinutes(r.end) }))
      .filter((w) => w.end > w.start)
      .sort((a, b) => a.start - b.start)
    for (const w of windows) {
      if (cursor >= w.end) continue
      const begin = Math.max(cursor, w.start)
      if (w.end - begin >= remaining) {
        const total = begin + remaining
        return day
          .set({ hour: Math.floor(total / 60), minute: Math.floor(total % 60) })
          .plus({ seconds: Math.round((total % 1) * 60) })
          .toUTC()
          .toJSDate()
      }
      remaining -= w.end - begin
      cursor = w.end
    }
    day = day.plus({ days: 1 })
    cursor = 0
  }
  return plain
}

export function intervalsOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  const a = Interval.fromDateTimes(DateTime.fromJSDate(aStart), DateTime.fromJSDate(aEnd))
  const b = Interval.fromDateTimes(DateTime.fromJSDate(bStart), DateTime.fromJSDate(bEnd))
  return a.overlaps(b)
}

export { DateTime }
