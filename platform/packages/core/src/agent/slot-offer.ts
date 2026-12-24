import { formatInZone, toZoned } from '@vox/shared'
import type { AvailableSlot } from '../providers/calendar.js'
import type { ClosedDate } from '../settings/unit-closed-dates.js'

/**
 * What the agent sees of the calendar. The nearest free times alone hide every other day: with a
 * visit every 20 minutes, the first eight do not get past the same afternoon, and a person who
 * asks for Monday hears that the day is not on the calendar. So the agent gets a short list of
 * times to offer, spread over the next days and over each day and led by the day and the time the
 * person asked for, plus the whole calendar of the window, one line a day, so that any other open
 * time can be offered and booked as well.
 */

/** How far ahead the agent sees the calendar */
export const AGENDA_DAYS = 14
/** Times listed with their iso, ready to offer */
const MAX_OFFERED = 10

export type DayPeriod = 'morning' | 'afternoon' | 'evening'

/** The day and the time the person asked for, as far as their last messages say */
export interface WantedTime {
  /** Local days they named (yyyy-MM-dd), earliest first; none when they named no day */
  days: string[]
  /** Part of the day they prefer; null when they named none, or more than one */
  period: DayPeriod | null
  /** Time of day they named, in minutes from midnight */
  minutes: number | null
}

type Zoned = ReturnType<typeof toZoned>

const periodOf = (minutes: number): DayPeriod =>
  minutes < 12 * 60 ? 'morning' : minutes < 18 * 60 ? 'afternoon' : 'evening'

/** Lower case, no accents and no greeting: "boa tarde" names no part of the day */
function plain(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\bbo(?:m|a)s?\s+(?:dia|tarde|noite)s?\b/g, ' ')
}

// "segunda opção" and "quinta vez" count things, they do not name a day
const NOT_ORDINAL =
  '(?!(?:-feira)?\\s+(?:opcao|vez|alternativa|parcela|mensagem|pergunta|etapa|parte|coisa|mao|aula|turma|via)\\b)'
/** Monday first, as luxon numbers them from 1 */
const WEEKDAYS = ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo'].map(
  (name) => new RegExp(`\\b${name}\\b${NOT_ORDINAL}`),
)
const MONTHS = [
  'janeiro',
  'fevereiro',
  'marco',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
]
const DATE = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/])/g
const DATE_WORDS = new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${MONTHS.join('|')})\\b`, 'g')
const DAY_OF_MONTH = /\bdia\s+(\d{1,2})\b(?!\s*\/)/g

/** A day and a month, in the year given or the next time they come */
function dated(ref: Zoned, day: number, month: number, year?: string): Zoned | null {
  const y = year ? (year.length === 2 ? 2000 + Number(year) : Number(year)) : ref.year
  const at = ref.set({ year: y, month, day })
  if (!at.isValid || at.day !== day || at.month !== month) return null
  return !year && at < ref ? at.plus({ years: 1 }) : at
}

/** "dia 28": this month's, or next month's when it is behind us */
function dayOfMonth(ref: Zoned, day: number): Zoned | null {
  for (const base of [ref, ref.plus({ months: 1 }).startOf('month')]) {
    const at = base.set({ day })
    if (at.isValid && at.day === day && at.month === base.month && at >= ref) return at
  }
  return null
}

/** The days a message names, counted from the day it was written */
function daysIn(text: string, ref: Zoned): string[] {
  const found: Zoned[] = []
  let rest = text
  if (/\bdepois de amanha\b/.test(rest)) {
    found.push(ref.plus({ days: 2 }))
    rest = rest.replace(/\bdepois de amanha\b/g, ' ')
  }
  if (/\bamanha\b/.test(rest)) found.push(ref.plus({ days: 1 }))
  if (/\bhoje\b/.test(rest)) found.push(ref)
  const nextWeek = /\b(?:semana que vem|proxima semana|semana seguinte)\b/.test(rest)
  const monday = ref.startOf('week').plus({ weeks: 1 })
  let weekdayNamed = false
  WEEKDAYS.forEach((re, i) => {
    if (!re.test(rest)) return
    weekdayNamed = true
    const ahead = (i + 1 - ref.weekday + 7) % 7
    found.push(nextWeek ? monday.plus({ days: i }) : ref.plus({ days: ahead }))
    // "sexta", said on a Friday, may well be next week's: both go, the calendar tells them apart
    if (!nextWeek && ahead === 0) found.push(ref.plus({ days: 7 }))
  })
  if (nextWeek && !weekdayNamed) for (let i = 0; i < 6; i++) found.push(monday.plus({ days: i }))
  if (/\bfi(?:m|nal) de semana\b/.test(rest)) {
    const saturday = ref.plus({ days: (6 - ref.weekday + 7) % 7 })
    found.push(saturday, saturday.plus({ days: 1 }))
  }
  for (const m of rest.matchAll(DATE)) {
    const at = dated(ref, Number(m[1]), Number(m[2]), m[3])
    if (at) found.push(at)
  }
  for (const m of rest.matchAll(DATE_WORDS)) {
    const at = dated(ref, Number(m[1]), MONTHS.indexOf(m[2]!) + 1)
    if (at) found.push(at)
  }
  for (const m of rest.matchAll(DAY_OF_MONTH)) {
    const at = dayOfMonth(ref, Number(m[1]))
    if (at) found.push(at)
  }
  return [...new Set(found.map((d) => d.toISODate() ?? '').filter(Boolean))].sort()
}

const PERIODS: Array<[RegExp, DayPeriod]> = [
  [/\bmanha\b|\bmatutino\b/, 'morning'],
  // "te respondo mais tarde" is not the afternoon
  [/(?<!mais )\btarde\b|\bvespertino\b|\bdepois do almoco\b/, 'afternoon'],
  [
    /\bnoite\b|\bnoturno\b|\b(?:depois|apos|saindo|sair) d?o (?:trabalho|expediente|servico)\b/,
    'evening',
  ],
]

/** undefined: the message names no part of the day; null: more than one, the person is flexible */
function periodIn(text: string): DayPeriod | null | undefined {
  const named = PERIODS.filter(([re]) => re.test(text)).map(([, period]) => period)
  return named.length === 0 ? undefined : named.length === 1 ? named[0]! : null
}

const HOUR = '([01]?\\d|2[0-3])'
const HALF = '(\\s+e\\s+meia)?'
/** 18h, 18h30, 18:30, 18 horas */
const CLOCK = new RegExp(
  `\\b${HOUR}(?:\\s?h(?:oras?|rs?|s)?\\s?([0-5]\\d)?|:([0-5]\\d))(?![a-z0-9/])${HALF}`,
  'g',
)
/** às 18, depois das 18, a partir das 18, pelas 18 */
const MARKED = new RegExp(
  `\\b(?:as|a partir das?|depois das?|apos as?|pelas|umas|ate as|antes das?)\\s+${HOUR}\\b(?!\\s?(?:h|:|/))${HALF}`,
  'g',
)
/** 7 da noite, 3 da tarde, 10 da manhã */
const SPOKEN = new RegExp(
  `\\b${HOUR}(?:\\s?h(?:oras?)?)?${HALF}\\s+d[ae]\\s+(manha|tarde|noite)\\b`,
  'g',
)
/** The whole message is a time: "18", "às 18", "18h" */
const BARE = new RegExp(
  `^\\W*(?:as\\s+|umas\\s+|pelas\\s+)?${HOUR}\\s?(?:h(?:oras?|s)?)?${HALF}\\W*$`,
)
const NOON = /\bmeio[ -]dia\b/g

interface NamedTime {
  minutes: number
  /** The message itself says which half of the day ("7 da noite"), so nothing is guessed */
  fixed: boolean
}

/** The time of day a message names: the last one, when it names more than one */
function timeIn(text: string): NamedTime | null {
  const found: Array<NamedTime & { at: number }> = []
  const half = (words: string | undefined) => (words ? 30 : 0)
  for (const m of text.matchAll(SPOKEN)) {
    const hour = Number(m[1])
    const late = m[3] !== 'manha' && hour < 12
    found.push({ at: m.index, minutes: (late ? hour + 12 : hour) * 60 + half(m[2]), fixed: true })
  }
  for (const m of text.matchAll(CLOCK))
    found.push({
      at: m.index,
      minutes: Number(m[1]) * 60 + Number(m[2] ?? m[3] ?? 0) + half(m[4]),
      fixed: false,
    })
  for (const m of text.matchAll(MARKED)) {
    const hour = Number(m[1])
    // "as 2 opções" is not two o'clock: a small hour counts only when the sentence stops there
    const ends = /^\s*(?:$|[.,;!?)])/.test(text.slice(m.index + m[0].length))
    if (hour < 6 && !m[2] && !ends) continue
    found.push({ at: m.index, minutes: hour * 60 + half(m[2]), fixed: false })
  }
  for (const m of text.matchAll(NOON)) found.push({ at: m.index, minutes: 12 * 60, fixed: true })
  const bare = BARE.exec(text)
  if (bare) found.push({ at: 0, minutes: Number(bare[1]) * 60 + half(bare[2]), fixed: false })
  if (!found.length) return null
  return found.reduce((last, t) =>
    t.at > last.at || (t.at === last.at && t.fixed && !last.fixed) ? t : last,
  )
}

/**
 * The day, the part of the day and the time the person asked for in their last messages (oldest
 * first). Each one comes from the last message that names it, and "amanhã" counts from the day the
 * message was written. Days already behind us are left out.
 */
export function wantedTime(
  messages: Array<{ text: string; at: Date }>,
  timezone: string,
  now = new Date(),
): WantedTime {
  let days: string[] = []
  let period: DayPeriod | null = null
  let time: NamedTime | null = null
  for (const message of messages) {
    const text = plain(message.text)
    const named = daysIn(text, toZoned(message.at, timezone).startOf('day'))
    if (named.length) days = named
    const part = periodIn(text)
    if (part !== undefined) period = part
    time = timeIn(text) ?? time
  }
  let minutes = time?.minutes ?? null
  // "às 3" is three in the afternoon, and "às 8" after "à noite" is eight in the evening
  if (minutes != null && !time!.fixed) {
    const late = minutes < 7 * 60 || (period !== null && period !== 'morning' && minutes < 12 * 60)
    if (late) minutes += 12 * 60
  }
  const today = toZoned(now, timezone).toISODate() ?? ''
  return {
    days: days.filter((d) => d >= today),
    period: minutes != null ? periodOf(minutes) : period,
    minutes,
  }
}

interface Timed {
  slot: AvailableSlot
  minutes: number
}

/** The free times of each local day, days and times in order */
function byDay(slots: AvailableSlot[], timezone: string): Map<string, Timed[]> {
  const days = new Map<string, Timed[]>()
  for (const slot of [...slots].sort((a, b) => a.start.getTime() - b.start.getTime())) {
    const at = toZoned(slot.start, timezone)
    const day = at.toISODate() ?? ''
    const list = days.get(day) ?? []
    list.push({ slot, minutes: at.hour * 60 + at.minute })
    days.set(day, list)
  }
  return days
}

/** Around these the visit of each part of the day is offered when the person named no time */
const ANCHOR: Record<DayPeriod, number> = {
  morning: 10 * 60,
  afternoon: 15 * 60,
  evening: 19 * 60,
}
const PERIOD_ORDER: DayPeriod[] = ['morning', 'afternoon', 'evening']

/** The times of a list nearest to a time of day, full hours first among equals */
function nearest(list: Timed[], target: number, count: number): Timed[] {
  return [...list]
    .sort(
      (a, b) =>
        Math.abs(a.minutes - target) - Math.abs(b.minutes - target) ||
        Math.sign(a.minutes % 60) - Math.sign(b.minutes % 60) ||
        a.minutes - b.minutes,
    )
    .slice(0, count)
}

/** Full hours when there are any: "às 19:00" reads better than "às 19:20" */
function fullHours(list: Timed[]): Timed[] {
  const full = list.filter((t) => t.minutes % 60 === 0)
  return full.length ? full : list
}

/** What to offer of one day: around the time or the part of the day asked for, else one of each */
function ofDay(list: Timed[], wanted: WantedTime | null, count: number): Timed[] {
  if (wanted?.minutes != null) return nearest(list, wanted.minutes, count)
  if (wanted?.period) {
    const part = list.filter((t) => periodOf(t.minutes) === wanted.period)
    if (part.length) return nearest(fullHours(part), ANCHOR[wanted.period], count)
  }
  return PERIOD_ORDER.flatMap((period) =>
    nearest(fullHours(list.filter((t) => periodOf(t.minutes) === period)), ANCHOR[period], 1),
  )
}

/**
 * The times the agent offers first, in order: the days the person asked for, then the next open
 * days, each around the time or the part of the day they prefer.
 */
export function offerSlots(
  slots: AvailableSlot[],
  timezone: string,
  wanted: WantedTime | null = null,
  max = MAX_OFFERED,
): AvailableSlot[] {
  const days = byDay(slots, timezone)
  const asked = (wanted?.days ?? []).filter((d) => days.has(d)).slice(0, 3)
  // the next open days go along too: the invitation needs them when the person named no day, and
  // they are the alternative when the day asked for does not work out
  const others = [...days.keys()].filter((d) => !asked.includes(d)).slice(0, 3)
  const picked = [
    ...asked.flatMap((d) => ofDay(days.get(d)!, wanted, 3)),
    ...others.flatMap((d) => ofDay(days.get(d)!, wanted, 2)),
  ]
  return picked
    .slice(0, max)
    .map((t) => t.slot)
    .sort((a, b) => a.start.getTime() - b.start.getTime())
}

const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
/** A range stands for its times only when anyone can count them: a common step, starting on it */
const COUNTABLE_STEPS = [10, 15, 20, 30, 60]

function ranges(list: Timed[], step: number): string {
  const runs: Array<[number, number]> = []
  for (const t of list) {
    const run = runs.at(-1)
    if (run && t.minutes - run[1] === step) run[1] = t.minutes
    else runs.push([t.minutes, t.minutes])
  }
  return runs.map(([a, b]) => (a === b ? hhmm(a) : `${hhmm(a)} a ${hhmm(b)}`)).join(', ')
}

/**
 * The whole calendar, one line a day with the day's date and its start times: ranges when the
 * times follow a step anyone can count, every time otherwise.
 */
export function renderAgenda(slots: AvailableSlot[], timezone: string): string {
  const days = byDay(slots, timezone)
  if (!days.size) return ''
  const lists = [...days.values()]
  const gaps = lists.flatMap((list) => list.slice(1).map((t, i) => t.minutes - list[i]!.minutes))
  const step = Math.min(...gaps.filter((g) => g > 0))
  const countable =
    COUNTABLE_STEPS.includes(step) &&
    lists.every((list) => list.every((t) => t.minutes % step === 0))
  const lines = [...days.entries()].map(
    ([day, list]) =>
      `- ${formatInZone(list[0]!.slot.start, timezone, 'EEEE dd/MM')} (${day}): ${
        countable ? ranges(list, step) : list.map((t) => hhmm(t.minutes)).join(', ')
      }`,
  )
  const every = step === 60 ? 'de hora em hora' : `de ${step} em ${step} minutos`
  const how = countable
    ? `horários de início; dentro de cada faixa, ${every} a partir do primeiro`
    : 'horários de início'
  return `Agenda completa, dia a dia (${how}):\n${lines.join('\n')}`
}

/** A local day (yyyy-MM-dd) as "segunda-feira 28/12" */
export function dayLabel(day: string): string {
  return formatInZone(new Date(`${day}T12:00:00Z`), 'UTC', 'EEEE dd/MM')
}

/**
 * What follows the times to offer in the prompt: the whole calendar, how to book a time that is on
 * it and not on the list, the days the unit is closed and the day asked for that has no free time.
 */
export function agendaGuide(input: {
  slots: AvailableSlot[]
  timezone: string
  wanted: WantedTime | null
  /** Closed dates inside the window */
  closed: ClosedDate[]
}): string {
  const { slots, timezone, wanted } = input
  const lines: string[] = []
  const days = byDay(slots, timezone)
  if (days.size) {
    // the format comes from a real time far from now, so the example is not mistaken for an offer
    const sample = [...days.values()].at(-1)![0]!.slot.start
    lines.push(
      renderAgenda(slots, timezone),
      `Se a pessoa pedir um dia ou horário que está na agenda completa e não na lista de cima, ofereça e agende do mesmo jeito: o iso é a data do dia, a hora e o fuso, como em ${formatInZone(sample, timezone, "yyyy-MM-dd'T'HH:mm:ssZZ")}. Se o dia ou o horário pedido não está na agenda, diga que esse não está livre e ofereça os dois mais próximos. A agenda acima é a real e já está com você: nunca diga que vai confirmar o horário com a equipe nem que retorna depois para marcar.`,
    )
  }
  if (input.closed.length) {
    const closed = input.closed.map(
      (c) =>
        `${c.from === c.to ? dayLabel(c.from) : `de ${dayLabel(c.from)} a ${dayLabel(c.to)}`}${c.label ? ` (${c.label})` : ''}`,
    )
    lines.push(
      `Dias sem atendimento: ${closed.join('; ')}. Se a pessoa pedir um deles, diga que a unidade não abre nesse dia e ofereça o dia aberto mais próximo.`,
    )
  }
  // only when none of the days asked for is open: with one of them open, that one is on the list
  const asked = wanted?.days ?? []
  if (asked.length && days.size && !asked.some((d) => days.has(d)))
    lines.push(
      `A pessoa pediu ${asked.slice(0, 3).map(dayLabel).join(' e ')}, sem horário livre na agenda: diga isso e ofereça o dia aberto mais próximo.`,
    )
  return lines.join('\n')
}
