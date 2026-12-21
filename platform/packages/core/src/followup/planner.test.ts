import { describe, expect, it } from 'vitest'
import type { Classification } from '@vox/shared'
import { fitInWindow, followUpDirectives, isInWindowScenario, planFollowUp } from './planner.js'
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
})
