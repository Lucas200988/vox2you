import { describe, expect, it } from 'vitest'
import {
  closedBetween,
  isClosedOn,
  parseClosedDates,
  readUnitClosedDates,
} from './unit-closed-dates.js'

/** The eve of a holiday */
const today = '2026-12-24'

describe('parseClosedDates', () => {
  it('reads one date or period a line, with the reason after it', () => {
    const { dates, problems } = parseClosedDates(
      ['01/01/2027 Confraternização', '', '25/12/2026 - Natal', '08/04/2027'].join('\n'),
      today,
    )
    expect(problems).toEqual([])
    expect(dates).toEqual([
      { from: '2026-12-25', to: '2026-12-25', label: 'Natal' },
      { from: '2027-01-01', to: '2027-01-01', label: 'Confraternização' },
      { from: '2027-04-08', to: '2027-04-08', label: null },
    ])
  })

  it('reads a period, also one that crosses the new year', () => {
    expect(parseClosedDates('24/12/2026 a 03/01/2027 Recesso', today).dates).toEqual([
      { from: '2026-12-24', to: '2027-01-03', label: 'Recesso' },
    ])
    expect(parseClosedDates('28/12 até 03/01: recesso de fim de ano', today).dates).toEqual([
      { from: '2026-12-28', to: '2027-01-03', label: 'recesso de fim de ano' },
    ])
    expect(parseClosedDates('15/02/27 - 17/02/27 Carnaval', today).dates).toEqual([
      { from: '2027-02-15', to: '2027-02-17', label: 'Carnaval' },
    ])
  })

  it('takes a date with no year as the next time it comes', () => {
    expect(parseClosedDates('25/12 Natal', today).dates[0]).toMatchObject({ from: '2026-12-25' })
    expect(parseClosedDates('24/12', today).dates[0]).toMatchObject({ from: '2026-12-24' })
    expect(parseClosedDates('07/09 Independência', today).dates[0]).toMatchObject({
      from: '2027-09-07',
      to: '2027-09-07',
    })
    // a recess already running stays this year's
    expect(parseClosedDates('20/12 a 03/01', today).dates[0]).toEqual({
      from: '2026-12-20',
      to: '2027-01-03',
      label: null,
    })
    expect(parseClosedDates('20/12 a 03/01/2027', '2027-01-02').dates[0]).toMatchObject({
      from: '2026-12-20',
      to: '2027-01-03',
    })
  })

  it('names each line it cannot read, with the reason', () => {
    const { dates, problems } = parseClosedDates(
      ['Natal', '31/02/2027', '25/12/2025 Natal', '01/01/2027 a 31/12/2027', '25/12/2026'].join(
        '\n',
      ),
      today,
    )
    expect(dates).toEqual([{ from: '2026-12-25', to: '2026-12-25', label: null }])
    expect(problems).toEqual([
      '"Natal": use o formato 25/12/2026 ou 24/12/2026 a 03/01/2027',
      '"31/02/2027": data inválida',
      '"25/12/2025 Natal": essa data já passou',
      '"01/01/2027 a 31/12/2027": período longo demais (máximo de 120 dias)',
    ])
    expect(parseClosedDates('10/01/2027 a 05/01/2027', today).problems).toEqual([
      '"10/01/2027 a 05/01/2027": data inválida',
    ])
  })

  it('reads nothing from an empty field', () => {
    expect(parseClosedDates('', today)).toEqual({ dates: [], problems: [] })
    expect(parseClosedDates(null, today)).toEqual({ dates: [], problems: [] })
    expect(parseClosedDates(' \n ', today)).toEqual({ dates: [], problems: [] })
  })
})

describe('closed dates of a unit', () => {
  const dates = [
    { from: '2026-12-25', to: '2026-12-25', label: 'Natal' },
    { from: '2026-12-31', to: '2027-01-03', label: null },
  ]

  it('reads what is stored and ignores what is not a closed date', () => {
    expect(readUnitClosedDates({ instagram: 'vox.teste', closedDates: dates })).toEqual(dates)
    expect(
      readUnitClosedDates({
        closedDates: [{ from: '25/12/2026', to: '25/12/2026' }, { from: '2026-12-25' }, null, 7],
      }),
    ).toEqual([])
    expect(readUnitClosedDates({ closedDates: 'sempre' })).toEqual([])
    expect(readUnitClosedDates(null)).toEqual([])
  })

  it('knows whether a day is closed', () => {
    expect(isClosedOn(dates, '2026-12-25')).toBe(true)
    expect(isClosedOn(dates, '2026-12-26')).toBe(false)
    expect(isClosedOn(dates, '2026-12-31')).toBe(true)
    expect(isClosedOn(dates, '2027-01-02')).toBe(true)
    expect(isClosedOn(dates, '2027-01-04')).toBe(false)
    expect(isClosedOn([], '2026-12-25')).toBe(false)
  })

  it('cuts the closed dates to a window', () => {
    expect(closedBetween(dates, '2026-12-24', '2027-01-01')).toEqual([
      { from: '2026-12-25', to: '2026-12-25', label: 'Natal' },
      { from: '2026-12-31', to: '2027-01-01', label: null },
    ])
    expect(closedBetween(dates, '2026-12-26', '2026-12-30')).toEqual([])
  })
})
