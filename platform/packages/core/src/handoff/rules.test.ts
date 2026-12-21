import { describe, expect, it } from 'vitest'
import type { Classification } from '@vox/shared'
import { countObjectionAttempts, evaluateHandoff, isObjection } from './rules.js'
import { DEFAULT_HANDOFF_RULES } from '../settings/agent-settings.js'

const c = (over: Partial<Classification> = {}): Classification => ({ intent: 'info_request', secondaryIntents: [], sentiment: 'neutral', urgency: 'low', signals: [], profileType: 'unknown', needsKnowledge: false, needsCatalog: false, needsCalendar: false, requestsHuman: false, isEmotional: false, mentionsProducts: [], confidence: 0.9, ...over })
const base = { text: '', confidence: 0.9, minConfidence: 0.5, consecutiveBlockedRuns: 0, leadScore: 10, rules: DEFAULT_HANDOFF_RULES, signals: [] as string[] }

describe('evaluateHandoff', () => {
  it('hands off on explicit request, complaint, emotional, discount, complex b2b, keywords, failures, low confidence', () => {
    expect(evaluateHandoff({ ...base, classification: c({ requestsHuman: true }) }).code).toBe('human_request')
    expect(evaluateHandoff({ ...base, classification: c({ intent: 'complaint' }) }).code).toBe('complaint')
    expect(evaluateHandoff({ ...base, classification: c({ sentiment: 'frustrated' }) }).code).toBe('emotional')
    expect(evaluateHandoff({ ...base, classification: c(), text: 'tem desconto?' }).code).toBe('discount_request')
    expect(evaluateHandoff({ ...base, classification: c({ intent: 'b2b_inquiry' }), signals: ['large_team'] }).code).toBe('b2b_complex')
    expect(evaluateHandoff({ ...base, classification: c(), text: 'quero cancelar matrícula', rules: { ...DEFAULT_HANDOFF_RULES, keywords: ['cancelar matrícula'] } }).code).toBe('keyword')
    expect(evaluateHandoff({ ...base, classification: c(), consecutiveBlockedRuns: 2 }).code).toBe('repeated_failures')
    expect(evaluateHandoff({ ...base, classification: c({ confidence: 0.2 }), confidence: 0.2 }).code).toBe('low_confidence')
  })
  it('does not hand off the normal fear of public speaking, only an upset customer', () => {
    expect(evaluateHandoff({ ...base, classification: c({ isEmotional: true, signals: ['shame'] }), signals: ['shame'] }).handoff).toBe(false)
    expect(evaluateHandoff({ ...base, classification: c({ isEmotional: true, sentiment: 'positive' }) }).handoff).toBe(false)
    expect(evaluateHandoff({ ...base, classification: c({ isEmotional: true, sentiment: 'negative' }) }).code).toBe('emotional')
  })
  it('does not hand off a short answer to the agent question for low confidence', () => {
    const low = { ...base, classification: c({ intent: 'unknown', confidence: 0.2 }), confidence: 0.2, text: 'para as duas coisas' }
    expect(evaluateHandoff({ ...low, answeringAgentQuestion: true }).handoff).toBe(false)
    expect(evaluateHandoff(low).code).toBe('low_confidence')
  })
  it('does not hand off simple b2b or normal messages', () => {
    expect(evaluateHandoff({ ...base, classification: c({ intent: 'b2b_inquiry' }) }).handoff).toBe(false)
    expect(evaluateHandoff({ ...base, classification: c({ intent: 'price_request' }) }).handoff).toBe(false)
  })
  it('honors disabled rules', () => {
    expect(evaluateHandoff({ ...base, classification: c({ requestsHuman: true }), rules: { ...DEFAULT_HANDOFF_RULES, onHumanRequest: false } }).handoff).toBe(false)
  })
  it('lets the agent work an objection three times before a consultant takes over', () => {
    const objection = { ...base, classification: c({ intent: 'objection', signals: ['price_objection'] }), signals: ['price_objection'], objection: true }
    expect(evaluateHandoff({ ...objection, objectionAttempts: 0 }).handoff).toBe(false)
    expect(evaluateHandoff({ ...objection, objectionAttempts: 2 }).handoff).toBe(false)
    expect(evaluateHandoff({ ...objection, objectionAttempts: 3 }).code).toBe('objection_unresolved')
    // a discount request or an unsure classification is still the agent's to handle while attempts remain
    expect(evaluateHandoff({ ...objection, text: 'tem desconto?', signals: ['discount_request'], objectionAttempts: 1 }).handoff).toBe(false)
    expect(evaluateHandoff({ ...objection, confidence: 0.2, objectionAttempts: 1 }).handoff).toBe(false)
    // asking for a person or complaining is never held back
    expect(evaluateHandoff({ ...objection, classification: c({ intent: 'objection', requestsHuman: true }), objectionAttempts: 0 }).code).toBe('human_request')
    // 0 keeps the previous behaviour
    const off = { ...DEFAULT_HANDOFF_RULES, onObjectionAttempts: 0 }
    expect(evaluateHandoff({ ...objection, rules: off, text: 'tem desconto?', objectionAttempts: 0 }).code).toBe('discount_request')
    expect(evaluateHandoff({ ...objection, rules: off, objectionAttempts: 9 }).handoff).toBe(false)
  })
  it('counts answered objections; the first price question is not one, repeats are', () => {
    expect(isObjection({ intent: 'objection', signals: [] })).toBe(true)
    expect(isObjection({ intent: 'info_request', signals: ['time_objection'] })).toBe(true)
    expect(isObjection({ intent: 'price_request', signals: [] })).toBe(false)
    expect(isObjection(null)).toBe(false)
    const run = (intent: string, signals: string[] = []) => ({ classification: { intent, signals } })
    expect(countObjectionAttempts([run('price_request')])).toEqual({ attempts: 0, priceAsks: 1 })
    expect(countObjectionAttempts([run('greeting'), run('price_request'), run('price_request'), run('objection'), run('info_request', ['later'])])).toEqual({ attempts: 3, priceAsks: 2 })
    expect(countObjectionAttempts([{ classification: null }])).toEqual({ attempts: 0, priceAsks: 0 })
  })
})
