import type { Db, Prisma } from '@vox/db'
import { NotFoundError } from '../errors.js'

/**
 * Days the unit does not open: holidays and recesses. The weekly rules of the calendar know nothing
 * of them, so without this list a visit is offered on Christmas Day like on any other Friday. Kept
 * in `Unit.settings.closedDates`: the calendar leaves those days out and the agent is told of them.
 */

export interface ClosedDate {
  /** First and last closed day (yyyy-MM-dd); the same day for a single date */
  from: string
  to: string
  /** Why the unit is closed: "Natal", "Recesso" */
  label: string | null
}

const MAX_ENTRIES = 100
/** A longer period is a mistyped year, not a recess */
const MAX_DAYS = 120
const MAX_LABEL = 60
const DAY = /^\d{4}-\d{2}-\d{2}$/
/** "25/12/2026", "25/12 Natal", "24/12 a 03/01 - Recesso" */
const LINE =
  /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?:\s*(?:a|ate|até|-|–)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?)?\s*(?:[-–:,]\s*)?(.*)$/i

const pad = (n: number) => String(n).padStart(2, '0')
const yearOf = (typed: string) => (typed.length === 2 ? 2000 + Number(typed) : Number(typed))

/** The day as yyyy-MM-dd, or null when the calendar has no such day (31/02) */
function isoDay(year: number, month: number, day: number): string | null {
  const at = new Date(Date.UTC(year, month - 1, day))
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
    ? `${year}-${pad(month)}-${pad(day)}`
    : null
}

const daysApart = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5)

/** One line of the form as a closed date, or the reason it is not one */
function closedDate(line: string, today: string): ClosedDate | string {
  const m = LINE.exec(line)
  if (!m) return 'use o formato 25/12/2026 ou 24/12/2026 a 03/01/2027'
  const [, d1, m1, y1, d2, m2, y2, text] = m
  const single = !d2
  let fromYear = y1 ? yearOf(y1) : Number(today.slice(0, 4))
  let toYear = y2 ? yearOf(y2) : fromYear
  const day = (year: number, last: boolean) =>
    last && !single ? isoDay(year, Number(m2), Number(d2)) : isoDay(year, Number(m1), Number(d1))
  let from = day(fromYear, false)
  let to = day(toYear, true)
  // "24/12 a 03/01": the recess ends in the following year
  if (from && to && !y2 && to < from) to = day(++toYear, true)
  // "24/12 a 03/01/2027": it began the year before the one typed
  if (from && to && !y1 && y2 && to < from) from = day(--fromYear, false)
  // no year typed and all of it behind us: it is next year's
  if (from && to && !y1 && !y2 && to < today) {
    from = day(++fromYear, false)
    to = day(++toYear, true)
  }
  if (!from || !to || to < from) return 'data inválida'
  if (to < today) return 'essa data já passou'
  if (daysApart(from, to) >= MAX_DAYS) return `período longo demais (máximo de ${MAX_DAYS} dias)`
  return { from, to, label: text?.trim().slice(0, MAX_LABEL) || null }
}

/**
 * What the team typed, one date or period a line, as closed dates in order. A date with no year is
 * the next time it comes. `problems` names each line that could not be read, with the reason.
 */
export function parseClosedDates(
  input: string | null | undefined,
  today: string,
): { dates: ClosedDate[]; problems: string[] } {
  const dates: ClosedDate[] = []
  const problems: string[] = []
  for (const raw of (input ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const entry = closedDate(line, today)
    if (typeof entry === 'string') problems.push(`"${line}": ${entry}`)
    else dates.push(entry)
  }
  if (dates.length > MAX_ENTRIES) problems.push(`no máximo ${MAX_ENTRIES} datas`)
  return { dates: dates.sort((a, b) => a.from.localeCompare(b.from)), problems }
}

/** The closed dates registered for a unit. */
export function readUnitClosedDates(settings: unknown): ClosedDate[] {
  const value = (settings as { closedDates?: unknown } | null)?.closedDates
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const entry = item as Partial<ClosedDate> | null
    if (typeof entry?.from !== 'string' || typeof entry.to !== 'string') return []
    if (!DAY.test(entry.from) || !DAY.test(entry.to)) return []
    return [{ from: entry.from, to: entry.to, label: entry.label ? String(entry.label) : null }]
  })
}

/** Whether the unit is closed on a local day (yyyy-MM-dd). */
export function isClosedOn(dates: ClosedDate[], day: string): boolean {
  return dates.some((d) => d.from <= day && day <= d.to)
}

/** The closed dates that fall between two local days, cut to them. */
export function closedBetween(dates: ClosedDate[], from: string, to: string): ClosedDate[] {
  return dates
    .filter((d) => d.from <= to && d.to >= from)
    .map((d) => ({ ...d, from: d.from < from ? from : d.from, to: d.to > to ? to : d.to }))
}

/** Registers the closed dates of a unit. Other settings are kept as they are. */
export async function saveUnitClosedDates(
  db: Db,
  tenantId: string,
  unitId: string,
  dates: ClosedDate[],
): Promise<void> {
  await db.$transaction(async (tx) => {
    const unit = await tx.unit.findFirst({
      where: { id: unitId, tenantId },
      select: { settings: true },
    })
    if (!unit) throw new NotFoundError('Unit', unitId)
    const settings: Record<string, unknown> =
      unit.settings && typeof unit.settings === 'object' && !Array.isArray(unit.settings)
        ? { ...(unit.settings as Record<string, unknown>) }
        : {}
    if (dates.length) settings['closedDates'] = dates
    else delete settings['closedDates']
    await tx.unit.update({
      where: { id: unitId },
      data: { settings: settings as unknown as Prisma.InputJsonValue },
    })
  })
}
