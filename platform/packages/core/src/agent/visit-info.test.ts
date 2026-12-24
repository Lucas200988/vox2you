import { describe, expect, it } from 'vitest'
import {
  mapsLink,
  renderBusinessHours,
  renderUnitInfo,
  visitConfirmationText,
  type VisitUnit,
} from './visit-info.js'

const unit: VisitUnit = {
  name: 'Cuiabá',
  address: 'Av. Historiador Rubens de Mendonça, 1000 - Bosque da Saúde',
  city: 'Cuiabá',
  state: 'MT',
  phone: '(65) 99999-0000',
  timezone: 'America/Cuiaba',
}

describe('renderBusinessHours', () => {
  it('groups consecutive weekdays that share the same hours', () => {
    const rules = [
      ...[1, 2, 3, 4].map((weekday) => ({ weekday, start: '09:00', end: '22:00' })),
      { weekday: 5, start: '09:00', end: '19:00' },
      { weekday: 6, start: '08:00', end: '13:00' },
    ]
    expect(renderBusinessHours(rules)).toBe(
      'seg a qui 09:00–22:00; sex 09:00–19:00; sáb 08:00–13:00',
    )
  })

  it('returns null when nothing is configured', () => {
    expect(renderBusinessHours([])).toBeNull()
  })
})

describe('renderUnitInfo', () => {
  it('gives the agent address, phone, hours and visit details', () => {
    const info = renderUnitInfo(unit, {
      businessHours: [{ weekday: 1, start: '09:00', end: '18:00' }],
      visitInstructions: 'Procure a recepção.',
      visitLabel: 'visita presencial na unidade',
      visitDurationMin: 20,
    })
    expect(info).toContain('cerca de 20 minutos')
    expect(info).toContain(
      'Endereço: Av. Historiador Rubens de Mendonça, 1000 - Bosque da Saúde, Cuiabá/MT',
    )
    expect(info).toContain('Telefone: (65) 99999-0000')
    expect(info).toContain('Horário de funcionamento: seg 09:00–18:00')
    expect(info).toContain('Sobre a visita presencial na unidade: Procure a recepção.')
  })

  it('tells the agent not to invent an address that is not registered', () => {
    const info = renderUnitInfo(
      { ...unit, address: null },
      { businessHours: [], visitInstructions: null, visitLabel: 'visita' },
    )
    expect(info).toContain('não invente')
    expect(info).toContain('não cite duração')
    expect(info).not.toContain('Instagram')
  })

  it('gives the agent the Instagram of the unit, to point to beside the invitation', () => {
    const info = renderUnitInfo(unit, {
      businessHours: [],
      visitInstructions: null,
      visitLabel: 'visita',
      instagramUrl: 'https://www.instagram.com/vox.teste',
    })
    expect(info).toContain('Instagram da unidade: https://www.instagram.com/vox.teste ')
    expect(info).toContain('no máximo uma vez na conversa')
    expect(info).toContain('nunca no lugar dele')
  })
})

describe('visitConfirmationText', () => {
  it('lists date, address, map, duration, instructions and phone', () => {
    // 2026-12-21 is a Monday; 18:00Z = 14:00 in Cuiabá (UTC-4)
    const start = new Date('2026-12-21T18:00:00.000Z')
    const text = visitConfirmationText({
      unit,
      start,
      end: new Date(start.getTime() + 45 * 60_000),
      visitLabel: 'visita presencial na unidade',
      visitInstructions: 'Procure a recepção.',
    })
    expect(text).toContain('Agendamento confirmado: visita presencial na unidade')
    expect(text).toContain('segunda-feira, 21/12 às 14:00')
    expect(text).toContain('Bosque da Saúde, Cuiabá/MT')
    expect(text).toContain(mapsLink(unit)!)
    expect(text).toContain('cerca de 45 min')
    expect(text).toContain('Procure a recepção.')
    expect(text).toContain('(65) 99999-0000')
  })

  it('still confirms date and unit when address and phone are missing', () => {
    const start = new Date('2026-12-21T18:00:00.000Z')
    const text = visitConfirmationText({
      unit: { ...unit, address: null, phone: null },
      start,
      end: start,
      visitLabel: 'visita',
      visitInstructions: null,
    })
    expect(text).toContain('VOX Cuiabá')
    expect(text).not.toMatch(/VOX2you/)
    expect(text).not.toContain('Como chegar')
    expect(text).not.toContain('Duração')
  })
})
