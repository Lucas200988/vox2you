import { describe, expect, it } from 'vitest'
import { formatInZone } from '@vox/shared'
import type { AvailableSlot } from '../providers/calendar.js'
import { agendaGuide, offerSlots, renderAgenda, wantedTime } from './slot-offer.js'

const tz = 'America/Cuiaba'
/** A local time in Cuiabá (UTC-4, no daylight saving) */
const at = (day: string, time: string) => new Date(`${day}T${time}:00-04:00`)
/** A Thursday afternoon, the eve of a holiday */
const now = at('2026-12-24', '14:27')

/** Free times of a day from the first start to the last, one every `step` minutes */
function day(date: string, first: string, last: string, step = 20): AvailableSlot[] {
  const slots: AvailableSlot[] = []
  for (let t = at(date, first).getTime(); t <= at(date, last).getTime(); t += step * 60_000)
    slots.push({ start: new Date(t), end: new Date(t + step * 60_000) })
  return slots
}

/** A visit every 20 minutes: what is left of Thursday, then Friday, Saturday morning and two days */
const calendar = [
  ...day('2026-12-24', '15:40', '21:40'),
  ...day('2026-12-25', '09:00', '18:40'),
  ...day('2026-12-26', '08:00', '12:40'),
  ...day('2026-12-28', '09:00', '21:40'),
  ...day('2026-12-29', '09:00', '21:40'),
]
const labels = (slots: AvailableSlot[]) =>
  slots.map((s) => formatInZone(s.start, tz, 'dd/MM HH:mm'))
const said = (...texts: string[]) => texts.map((text) => ({ text, at: now }))

describe('wantedTime', () => {
  it('reads the day the person named', () => {
    expect(wantedTime(said('Pode ser na segunda, dia 28'), tz, now)).toEqual({
      days: ['2026-12-28'],
      period: null,
      minutes: null,
    })
    expect(wantedTime(said('amanhã de manhã'), tz, now)).toMatchObject({
      days: ['2026-12-25'],
      period: 'morning',
    })
    expect(wantedTime(said('depois de amanhã'), tz, now).days).toEqual(['2026-12-26'])
    expect(wantedTime(said('hoje à noite'), tz, now)).toMatchObject({
      days: ['2026-12-24'],
      period: 'evening',
    })
    expect(wantedTime(said('pode ser 28/12?'), tz, now).days).toEqual(['2026-12-28'])
    expect(wantedTime(said('só consigo dia 5'), tz, now).days).toEqual(['2027-01-05'])
    expect(wantedTime(said('05/01 fica bom'), tz, now).days).toEqual(['2027-01-05'])
    expect(wantedTime(said('5 de janeiro'), tz, now).days).toEqual(['2027-01-05'])
    expect(wantedTime(said('terça ou quarta'), tz, now).days).toEqual(['2026-12-29', '2026-12-30'])
    // said on a Thursday, "quinta" is today or next week's: the calendar tells which has free times
    expect(wantedTime(said('pode ser quinta?'), tz, now).days).toEqual(['2026-12-24', '2026-12-31'])
  })

  it('reads a whole week and a weekday of the week after', () => {
    expect(wantedTime(said('só semana que vem'), tz, now).days).toEqual([
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ])
    // on a Monday, "quinta" is this week's and "quinta da semana que vem" the next one
    const monday = at('2026-12-21', '10:00')
    expect(wantedTime([{ text: 'quinta', at: monday }], tz, monday).days).toEqual(['2026-12-24'])
    expect(wantedTime([{ text: 'quinta da semana que vem', at: monday }], tz, monday).days).toEqual(
      ['2026-12-31'],
    )
  })

  it('reads the time of day, in the half of the day the person means', () => {
    const minutes = (...texts: string[]) => wantedTime(said(...texts), tz, now).minutes
    expect(minutes('18h')).toBe(18 * 60)
    expect(minutes('pode ser 18h30')).toBe(18 * 60 + 30)
    expect(minutes('às 18:30')).toBe(18 * 60 + 30)
    expect(minutes('depois das 18')).toBe(18 * 60)
    expect(minutes('às 3')).toBe(15 * 60)
    expect(minutes('7 da noite')).toBe(19 * 60)
    expect(minutes('10 da manhã')).toBe(10 * 60)
    expect(minutes('às 6 e meia')).toBe(18 * 60 + 30)
    expect(minutes('meio-dia')).toBe(12 * 60)
    // an answer that is only a number is a time; after "à noite", eight is eight in the evening
    expect(minutes('18')).toBe(18 * 60)
    expect(minutes('à noite', '8')).toBe(20 * 60)
  })

  it('keeps what earlier messages said and lets later ones replace it', () => {
    expect(wantedTime(said('Pode ser na segunda, dia 28', 'Noite', '18'), tz, now)).toEqual({
      days: ['2026-12-28'],
      period: 'evening',
      minutes: 18 * 60,
    })
    expect(wantedTime(said('segunda de manhã', 'melhor terça à tarde'), tz, now)).toMatchObject({
      days: ['2026-12-29'],
      period: 'afternoon',
    })
    expect(wantedTime(said('de manhã ou à tarde, tanto faz'), tz, now).period).toBeNull()
  })

  it('counts "amanhã" from the day it was written and drops days already behind', () => {
    const yesterday = at('2026-12-23', '20:00')
    expect(wantedTime([{ text: 'amanhã', at: yesterday }], tz, now).days).toEqual(['2026-12-24'])
    expect(wantedTime([{ text: 'hoje', at: at('2026-12-22', '09:00') }], tz, now).days).toEqual([])
  })

  it('does not take greetings, counts and loose numbers for a day or a time', () => {
    const none = { days: [], period: null, minutes: null }
    for (const text of [
      'boa tarde, tudo bem?',
      'Boa noite!',
      'te respondo mais tarde',
      'prefiro a segunda opção',
      'é a quinta vez que pergunto',
      'gostei das 2 opções',
      'são 20 minutos de visita?',
      'somos 3 pessoas',
    ])
      expect(wantedTime(said(text), tz, now), text).toEqual(none)
  })
})

describe('offerSlots', () => {
  it('spreads the offer over the next days and the parts of each day', () => {
    expect(labels(offerSlots(calendar, tz))).toEqual([
      '24/12 16:00',
      '24/12 19:00',
      '25/12 10:00',
      '25/12 15:00',
      '25/12 18:00',
      '26/12 10:00',
      '26/12 12:00',
    ])
  })

  it('brings the day the person asked for, which the nearest times never reached', () => {
    // the eight nearest times all fall on the same afternoon
    expect(new Set(labels(calendar.slice(0, 8)).map((l) => l.slice(0, 5)))).toEqual(
      new Set(['24/12']),
    )
    const offered = labels(
      offerSlots(calendar, tz, wantedTime(said('Pode ser na segunda'), tz, now)),
    )
    expect(offered).toEqual(expect.arrayContaining(['28/12 10:00', '28/12 15:00', '28/12 19:00']))
    expect(offered.length).toBeLessThanOrEqual(10)
  })

  it('offers around the time asked for, on that day and on the next ones', () => {
    const wanted = wantedTime(said('segunda', 'Noite', '18'), tz, now)
    const offered = labels(offerSlots(calendar, tz, wanted))
    expect(offered).toEqual(expect.arrayContaining(['28/12 17:40', '28/12 18:00', '28/12 18:20']))
    expect(offered).toEqual(expect.arrayContaining(['24/12 18:00', '25/12 18:00']))
  })

  it('offers the part of the day the person prefers when they named no day', () => {
    const offered = labels(offerSlots(calendar, tz, wantedTime(said('só à noite'), tz, now)))
    expect(offered.slice(0, 3)).toEqual(['24/12 18:00', '24/12 19:00', '25/12 18:00'])
  })

  it('falls back to the next days when the day asked for has no free time', () => {
    const wanted = wantedTime(said('domingo'), tz, now)
    expect(wanted.days).toEqual(['2026-12-27'])
    expect(labels(offerSlots(calendar, tz, wanted))).toEqual(labels(offerSlots(calendar, tz)))
    expect(offerSlots([], tz, wanted)).toEqual([])
  })
})

describe('renderAgenda', () => {
  it('writes each open day as a range of start times', () => {
    expect(renderAgenda(calendar, tz)).toBe(
      [
        'Agenda completa, dia a dia (horários de início; dentro de cada faixa, de 20 em 20 minutos a partir do primeiro):',
        '- quinta-feira 24/12 (2026-12-24): 15:40 a 21:40',
        '- sexta-feira 25/12 (2026-12-25): 09:00 a 18:40',
        '- sábado 26/12 (2026-12-26): 08:00 a 12:40',
        '- segunda-feira 28/12 (2026-12-28): 09:00 a 21:40',
        '- terça-feira 29/12 (2026-12-29): 09:00 a 21:40',
      ].join('\n'),
    )
  })

  it('breaks the range where a time is taken', () => {
    const noon = at('2026-12-28', '12:00').getTime()
    const taken = calendar.filter((s) => s.start.getTime() !== noon)
    expect(renderAgenda(taken, tz)).toContain(
      '- segunda-feira 28/12 (2026-12-28): 09:00 a 11:40, 12:20 a 21:40',
    )
  })

  it('lists every time when the step is not one anyone can count', () => {
    const odd = day('2026-12-28', '09:00', '10:30', 45)
    expect(renderAgenda(odd, tz)).toBe(
      'Agenda completa, dia a dia (horários de início):\n- segunda-feira 28/12 (2026-12-28): 09:00, 09:45, 10:30',
    )
    expect(renderAgenda(day('2026-12-28', '09:00', '12:00', 60), tz)).toContain('de hora em hora')
    expect(renderAgenda([], tz)).toBe('')
  })
})

describe('agendaGuide', () => {
  it('tells how to book any time of the calendar and never to promise an answer later', () => {
    const guide = agendaGuide({ slots: calendar, timezone: tz, wanted: null, closed: [] })
    expect(guide).toContain('- segunda-feira 28/12 (2026-12-28): 09:00 a 21:40')
    expect(guide).toContain('como em 2026-12-29T09:00:00-04:00')
    expect(guide).toContain('nunca diga que vai confirmar o horário com a equipe')
    expect(guide).not.toContain('Dias sem atendimento')
    expect(guide).not.toContain('A pessoa pediu')
  })

  it('names the closed days and the day asked for that has no free time', () => {
    const guide = agendaGuide({
      slots: calendar,
      timezone: tz,
      wanted: wantedTime(said('domingo'), tz, now),
      closed: [
        { from: '2026-12-25', to: '2026-12-25', label: 'Natal' },
        { from: '2026-12-31', to: '2027-01-02', label: null },
      ],
    })
    expect(guide).toContain(
      'Dias sem atendimento: sexta-feira 25/12 (Natal); de quinta-feira 31/12 a sábado 02/01.',
    )
    expect(guide).toContain('A pessoa pediu domingo 27/12, sem horário livre na agenda')
    // one of the days asked for is open: it is on the list, and nothing is said of the other
    const either = wantedTime(said('domingo ou segunda'), tz, now)
    expect(
      agendaGuide({ slots: calendar, timezone: tz, wanted: either, closed: [] }),
    ).not.toContain('A pessoa pediu')
  })

  it('takes a weekday named on that same weekday for next week when today has no time left', () => {
    // Thursday night: nothing left today, and "quinta" is offered for the week after
    const night = at('2026-12-24', '21:50')
    const later = [
      ...calendar.filter((s) => s.start > night),
      ...day('2026-12-31', '09:00', '21:40'),
    ]
    const wanted = wantedTime([{ text: 'pode ser quinta?', at: night }], tz, night)
    const offered = labels(offerSlots(later, tz, wanted))
    expect(offered).toEqual(expect.arrayContaining(['31/12 10:00', '31/12 15:00', '31/12 19:00']))
    expect(agendaGuide({ slots: later, timezone: tz, wanted, closed: [] })).not.toContain(
      'A pessoa pediu',
    )
  })

  it('says only what is closed when the calendar has no free time at all', () => {
    const closed = [{ from: '2026-12-25', to: '2026-12-25', label: 'Natal' }]
    expect(agendaGuide({ slots: [], timezone: tz, wanted: null, closed })).toBe(
      'Dias sem atendimento: sexta-feira 25/12 (Natal). Se a pessoa pedir um deles, diga que a unidade não abre nesse dia e ofereça o dia aberto mais próximo.',
    )
    expect(agendaGuide({ slots: [], timezone: tz, wanted: null, closed: [] })).toBe('')
  })
})
