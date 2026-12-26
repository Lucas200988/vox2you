import { describe, expect, it } from 'vitest'
import type { Classification } from '@vox/shared'
import { fitInWindow, followUpDirectives, isInWindowScenario, pickVisitSlots, planFollowUp, spreadAfterQuietHours, wroteLastNight } from './planner.js'
import { sessionWindowDeadline } from '../window/policy.js'

const c = (over: Partial<Classification> = {}): Classification => ({ intent: 'info_request', secondaryIntents: [], sentiment: 'neutral', urgency: 'low', signals: [], profileType: 'unknown', needsKnowledge: false, needsCatalog: false, needsCalendar: false, requestsHuman: false, isEmotional: false, mentionsProducts: [], confidence: 0.9, ...over })
const now = new Date('2026-09-14T15:00:00Z')
const base = { stageKey: 'conversing', facts: [], optedOut: false, lastInboundAt: now, hasScheduledAppointment: false, attemptsSoFar: 0, policy: { maxAttempts: 4, strategies: {} }, now }

describe('planFollowUp', () => {
  it('never follows up after opt-out, won/lost, appointment or max attempts', () => {
    expect(planFollowUp({ ...base, classification: c(), optedOut: true }).schedule).toBe(false)
    expect(planFollowUp({ ...base, classification: c(), stageKey: 'won' }).schedule).toBe(false)
    expect(planFollowUp({ ...base, classification: c(), hasScheduledAppointment: true }).schedule).toBe(false)
    const maxed = planFollowUp({ ...base, classification: c(), attemptsSoFar: 4 })
    expect(maxed.schedule).toBe(false)
    expect(maxed.strategy).toBe('task_for_human')
  })
  it('respects "me chama mês que vem"', () => {
    const p = planFollowUp({ ...base, classification: c({ intent: 'objection', signals: ['later'] }), facts: [{ key: 'do_not_contact_until', value: '2026-10-01' }] })
    expect(p.schedule).toBe(true)
    expect(p.scheduledAt?.toISOString().slice(0, 10)).toBe('2026-10-01')
    expect(p.scenario).toBe('asked_later')
  })
  it('picks scenario-specific timing and backs off per attempt', () => {
    const price = planFollowUp({ ...base, classification: c({ intent: 'price_request' }) })
    expect(price.scenario).toBe('price_then_silence')
    expect(price.scheduledAt!.getTime() - now.getTime()).toBe(3 * 36e5)
    const booking = planFollowUp({ ...base, classification: c({ intent: 'booking_request' }) })
    expect(booking.scenario).toBe('abandoned_scheduling')
    const second = planFollowUp({ ...base, classification: c({ intent: 'price_request' }), attemptsSoFar: 1 })
    expect(second.scheduledAt!.getTime()).toBeGreaterThan(price.scheduledAt!.getTime())
  })
  it('nudges inside the 24h window in every silence scenario', () => {
    for (const cls of [c(), c({ intent: 'price_request' }), c({ intent: 'booking_request' }), c({ intent: 'objection' })]) {
      const p = planFollowUp({ ...base, classification: cls })
      expect(isInWindowScenario(p.scenario)).toBe(true)
      expect(p.scheduledAt!.getTime() - now.getTime()).toBeLessThanOrEqual(5 * 36e5)
    }
    // "falo com você depois" keeps the customer's pace, even outside the window
    const later = planFollowUp({ ...base, classification: c({ intent: 'objection', signals: ['later'] }) })
    expect(isInWindowScenario(later.scenario)).toBe(false)
  })
  it('uses agent-requested delay when provided', () => {
    const p = planFollowUp({ ...base, classification: c(), agentRequested: { hours: 5, reason: 'x' } })
    expect(p.scheduledAt!.getTime() - now.getTime()).toBe(5 * 36e5)
  })
  it('sends no nudge while the customer is the one waiting for our answer', () => {
    const waiting = planFollowUp({ ...base, classification: c({ intent: 'booking_request' }), awaitingTeam: true })
    expect(waiting).toEqual({ schedule: false, reason: 'awaiting_team' })
    // what the customer asked for, and what the agent itself scheduled, still go
    const later = planFollowUp({ ...base, classification: c(), awaitingTeam: true, facts: [{ key: 'do_not_contact_until', value: '2026-10-01' }] })
    expect(later.scenario).toBe('asked_later')
    const asked = planFollowUp({ ...base, classification: c(), awaitingTeam: true, agentRequested: { hours: 5, reason: 'x' } })
    expect(asked.scenario).toBe('agent_requested')
  })
  it('sends no nudge after telling the person there is no class for that age', () => {
    const out = planFollowUp({ ...base, classification: c(), outOfAudience: true })
    expect(out).toEqual({ schedule: false, reason: 'out_of_audience' })
    // a date the customer asked for still holds
    const later = planFollowUp({
      ...base,
      classification: c(),
      outOfAudience: true,
      facts: [{ key: 'do_not_contact_until', value: '2026-10-01' }],
    })
    expect(later.scenario).toBe('asked_later')
  })
  it('nudges sooner when the silence comes right after the first reply', () => {
    const first = planFollowUp({ ...base, classification: c(), firstContact: true })
    expect(first.scenario).toBe('first_contact')
    expect(isInWindowScenario(first.scenario)).toBe(true)
    expect(first.scheduledAt!.getTime() - now.getTime()).toBe(36e5)
    // a specific scenario keeps its goal, at the first contact's pace
    const price = planFollowUp({ ...base, classification: c({ intent: 'price_request' }), firstContact: true })
    expect(price.scenario).toBe('price_then_silence')
    expect(price.scheduledAt!.getTime() - now.getTime()).toBe(36e5)
    // "me chama depois" is the customer's own pace, first contact or not
    const later = planFollowUp({ ...base, classification: c({ intent: 'objection', signals: ['later'] }), firstContact: true })
    expect(later.scheduledAt!.getTime() - now.getTime()).toBe(72 * 36e5)
  })
  it('gives each lead its own minute, always the same for that lead', () => {
    const at = (seed: string) => planFollowUp({ ...base, classification: c(), seed }).scheduledAt!.getTime() - now.getTime()
    const offsets = ['lead-a', 'lead-b', 'lead-c', 'lead-d', 'lead-e'].map(at)
    expect(new Set(offsets).size).toBeGreaterThan(3)
    for (const o of offsets) {
      expect(o).toBeGreaterThanOrEqual(3 * 36e5 * 0.85)
      expect(o).toBeLessThanOrEqual(3 * 36e5 * 1.25)
    }
    expect(at('lead-a')).toBe(at('lead-a'))
  })
})

describe('spreadAfterQuietHours', () => {
  const tz = { timezone: 'America/Cuiaba', quietHoursEnd: '08:00' }
  it('moves a touch held until the end of quiet hours to a minute of its own', () => {
    const eight = new Date('2026-12-22T12:00:00Z') // 08:00 local
    const minutes = ['lead-a', 'lead-b', 'lead-c', 'lead-d'].map((seed) => (spreadAfterQuietHours({ at: eight, seed, ...tz }).getTime() - eight.getTime()) / 60000)
    for (const m of minutes) {
      expect(m).toBeGreaterThanOrEqual(8)
      expect(m).toBeLessThan(90)
    }
    expect(new Set(minutes).size).toBeGreaterThan(2)
  })
  it('leaves any other time, and a touch with no room before the deadline, where it was', () => {
    const noon = new Date('2026-12-22T16:00:00Z')
    expect(spreadAfterQuietHours({ at: noon, seed: 'lead-a', ...tz })).toBe(noon)
    const eight = new Date('2026-12-22T12:00:00Z')
    expect(spreadAfterQuietHours({ at: eight, seed: 'lead-a', deadline: new Date('2026-12-22T12:05:00Z'), ...tz })).toBe(eight)
  })
})

describe('pickVisitSlots', () => {
  const tz = 'America/Cuiaba'
  const at = new Date('2026-12-21T13:00:00Z') // Monday 09:00 local
  const slot = (iso: string) => ({ start: new Date(iso) })
  it('offers a time with room to get there and a real alternative on another day', () => {
    const picked = pickVisitSlots([slot('2026-12-21T14:00:00Z'), slot('2026-12-21T18:00:00Z'), slot('2026-12-21T19:00:00Z'), slot('2026-12-22T14:00:00Z')], tz, at)
    expect(picked.map((s) => s.start.toISOString())).toEqual(['2026-12-21T18:00:00.000Z', '2026-12-22T14:00:00.000Z'])
  })
  it('falls back to the same day, hours apart, and to a single time', () => {
    const sameDay = pickVisitSlots([slot('2026-12-21T16:00:00Z'), slot('2026-12-21T17:00:00Z'), slot('2026-12-21T20:00:00Z')], tz, at)
    expect(sameDay.map((s) => s.start.toISOString())).toEqual(['2026-12-21T16:00:00.000Z', '2026-12-21T20:00:00.000Z'])
    expect(pickVisitSlots([slot('2026-12-21T16:00:00Z'), slot('2026-12-21T17:00:00Z')], tz, at)).toHaveLength(1)
    expect(pickVisitSlots([slot('2026-12-21T13:30:00Z')], tz, at)).toEqual([])
  })
})

describe('wroteLastNight', () => {
  const tz = 'America/Cuiaba'
  it('is true only for an evening message answered on a later day', () => {
    // wrote 22:10 local, touch at 08:20 the next morning
    expect(wroteLastNight(new Date('2026-12-22T02:10:00Z'), new Date('2026-12-22T12:20:00Z'), tz)).toBe(true)
    // wrote 10:00 local, touch the same afternoon
    expect(wroteLastNight(new Date('2026-12-21T14:00:00Z'), new Date('2026-12-21T17:00:00Z'), tz)).toBe(false)
    // wrote 19:00 local, touch 20:00 the same evening
    expect(wroteLastNight(new Date('2026-12-21T23:00:00Z'), new Date('2026-12-22T00:00:00Z'), tz)).toBe(false)
  })
})

describe('fitInWindow', () => {
  // America/Cuiaba is UTC-4; quiet hours 21:00–08:00 local
  const tz = { timezone: 'America/Cuiaba', quietHoursStart: '21:00', quietHoursEnd: '08:00' }
  const at = (iso: string) => new Date(iso)
  const lastInbound = (iso: string) => ({ deadline: sessionWindowDeadline('whatsapp', at(iso))! })

  it('keeps a daytime touch where it was planned', () => {
    // customer wrote 10:00 local, nudge 13:00 local
    const r = fitInWindow({ at: at('2026-12-21T17:00:00Z'), notBefore: at('2026-12-21T14:00:00Z'), ...lastInbound('2026-12-21T14:00:00Z'), ...tz })
    expect(r?.toISOString()).toBe('2026-12-21T17:00:00.000Z')
  })
  it('moves a touch that falls at night to the morning while the window is open', () => {
    // customer wrote 19:00 local, nudge would be 22:00 → 08:00 next day (13h after)
    const r = fitInWindow({ at: at('2026-12-22T02:00:00Z'), notBefore: at('2026-12-21T23:00:00Z'), ...lastInbound('2026-12-21T23:00:00Z'), ...tz })
    expect(r?.toISOString()).toBe('2026-12-22T12:00:00.000Z')
  })
  it('pulls the closing message back before quiet hours when the morning is past the window', () => {
    // customer wrote 07:00 local; closing at +21h = 04:00 → 08:00 would be 25h after → 20:45 the evening before
    const r = fitInWindow({ at: at('2026-12-22T08:00:00Z'), notBefore: at('2026-12-21T20:00:00Z'), ...lastInbound('2026-12-21T11:00:00Z'), ...tz })
    expect(r?.toISOString()).toBe('2026-12-22T00:45:00.000Z')
    expect(r!.getTime()).toBeLessThan(at('2026-12-22T11:00:00Z').getTime())
  })
  it('gives up when the minimum gap leaves no room inside the window', () => {
    const r = fitInWindow({ at: at('2026-12-22T08:00:00Z'), notBefore: at('2026-12-22T10:00:00Z'), ...lastInbound('2026-12-21T11:00:00Z'), ...tz })
    expect(r).toBeNull()
  })
  it('has no deadline on channels without a session window', () => {
    expect(sessionWindowDeadline('playground', new Date())).toBeNull()
  })
})

describe('followUpDirectives', () => {
  it('tells the composer which touch this is and what was already sent', () => {
    const d = followUpDirectives({ touch: 2, closing: true, previous: ['Oi! Conseguiu ver os horários?'], sdr: true })
    expect(d).toContain('retomada número 2')
    expect(d).toContain('"Oi! Conseguiu ver os horários?"')
    expect(d).toContain('deixe a porta aberta')
    expect(d).toContain('Nunca cite preço')
  })
  it('leaves the closing and SDR rules out when they do not apply', () => {
    const d = followUpDirectives({ touch: 1, closing: false, previous: [], sdr: false })
    expect(d).not.toContain('deixe a porta aberta')
    expect(d).not.toContain('Nunca cite preço')
    expect(d).not.toContain('Já foi enviado')
  })
  it('asks for no tip nobody requested, a shorter nudge, and the adult audience', () => {
    const nudge = followUpDirectives({ touch: 1, closing: false, previous: [], sdr: true })
    expect(nudge).toContain('Não mande dica de oratória, exercício nem conselho')
    expect(nudge).toContain('em até 2 frases curtas')
    expect(nudge).toContain('os cursos da unidade são para adultos')
    const closing = followUpDirectives({ touch: 2, closing: true, previous: [], sdr: true })
    expect(closing).toContain('Não mande dica de oratória, exercício nem conselho')
    expect(closing).toContain('em até 3 frases curtas')
  })
  it('makes the first touch an answer to the quoted message', () => {
    const d = followUpDirectives({ touch: 1, closing: false, previous: [], sdr: true, quoting: true, owed: true, firstName: 'Ana', overnight: true })
    expect(d).toContain('citada acima da sua')
    expect(d).toContain('(Ana)')
    expect(d).toContain('fiquei te devendo essa resposta')
    expect(d).toContain('ontem à noite')
    // without real times, the SDR still asks for the period of the day
    expect(d).toContain('pergunte qual período')
    const plain = followUpDirectives({ touch: 1, closing: false, previous: [], sdr: false })
    expect(plain).not.toContain('citada acima da sua')
    expect(plain).not.toContain('fiquei te devendo')
  })
  it('closes with two real times and a photo of the unit when there are any', () => {
    const d = followUpDirectives({ touch: 2, closing: true, previous: [], sdr: true, slots: ['terça-feira 22/12 às 10:00', 'quarta-feira 23/12 às 18:00', 'quinta-feira 24/12 às 09:00'], media: { kind: 'image', description: 'Sala de aula da unidade' } })
    expect(d).toContain('terça-feira 22/12 às 10:00 ou quarta-feira 23/12 às 18:00')
    expect(d).not.toContain('quinta-feira 24/12')
    expect(d).toContain('legenda de uma foto real da unidade')
    expect(d).toContain('Sala de aula da unidade')
    expect(d).toContain('Só cite os horários informados')
    expect(d).not.toContain('deixe a porta aberta')
    expect(d).not.toContain('pergunte qual período')
    // the first touch never offers times or a photo
    const nudge = followUpDirectives({ touch: 1, closing: false, previous: [], sdr: true, slots: ['terça-feira 22/12 às 10:00'], media: { kind: 'video' } })
    expect(nudge).not.toContain('22/12')
    expect(nudge).not.toContain('legenda')
  })
  it('closes pointing to the Instagram of the unit when there is no photo to send', () => {
    const d = followUpDirectives({ touch: 2, closing: true, previous: [], sdr: true, slots: ['terça-feira 22/12 às 10:00', 'quarta-feira 23/12 às 18:00'], instagram: true })
    expect(d).toContain('Instagram da unidade')
    expect(d).toContain('não escreva link')
    // the invitation with the two times comes before it
    expect(d.indexOf('terça-feira 22/12 às 10:00 ou')).toBeLessThan(d.indexOf('Instagram da unidade'))
    // a photo takes its place, and the first touch never carries it
    const photo = followUpDirectives({ touch: 2, closing: true, previous: [], sdr: true, media: { kind: 'image' }, instagram: true })
    expect(photo).not.toContain('Instagram')
    const nudge = followUpDirectives({ touch: 1, closing: false, previous: [], sdr: true, instagram: true })
    expect(nudge).not.toContain('Instagram')
  })
})
