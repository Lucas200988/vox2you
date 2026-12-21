import type { Classification } from '@vox/shared'
import type { HandoffRules } from '../settings/agent-settings.js'

export interface HandoffDecision {
  handoff: boolean
  reason?: string
  code?: string
}

export interface HandoffInput {
  classification: Classification
  text: string
  confidence: number
  minConfidence: number
  consecutiveBlockedRuns: number
  leadScore: number
  rules: HandoffRules
  signals: string[]
  /**
   * The customer is answering the agent's own question ("as duas", "à noite", "sim"): a short
   * reply is ambiguous to the classifier alone, so low confidence there is not a reason to hand off.
   */
  answeringAgentQuestion?: boolean
  /** The customer is objecting to the visit right now (see isObjection) */
  objection?: boolean
  /** Objections the agent already answered in this conversation */
  objectionAttempts?: number
}

const OBJECTION_SIGNALS = new Set(['price_objection', 'time_objection', 'spouse_decision', 'later', 'discount_request'])

type ClassificationLike = { intent?: unknown; signals?: unknown } | null | undefined

/** "Caro", "sem tempo", "vou pensar", "preciso falar com…", "tem desconto?": resistance to booking the visit. */
export function isObjection(c: ClassificationLike): boolean {
  if (!c) return false
  if (c.intent === 'objection') return true
  return Array.isArray(c.signals) && c.signals.some((s) => OBJECTION_SIGNALS.has(String(s)))
}

/**
 * Objections the agent already answered, from the conversation's earlier runs (oldest or newest first).
 * The first price question is a question; asking the price again after the visit was offered is an objection.
 */
export function countObjectionAttempts(runs: Array<{ classification: unknown }>): { attempts: number; priceAsks: number } {
  let attempts = 0
  let priceAsks = 0
  for (const r of runs) {
    const c = r.classification as ClassificationLike
    if (isObjection(c)) attempts++
    else if (c?.intent === 'price_request') priceAsks++
  }
  return { attempts: attempts + Math.max(0, priceAsks - 1), priceAsks }
}

/** True while the agent should keep handling the objection itself instead of handing off. */
export function stillOvercoming(input: Pick<HandoffInput, 'objection' | 'objectionAttempts' | 'rules'>): boolean {
  const limit = input.rules.onObjectionAttempts ?? 0
  return Boolean(input.objection) && limit > 0 && (input.objectionAttempts ?? 0) < limit
}

/** Deterministic handoff policy evaluated after classification (and again after validation). */
export function evaluateHandoff(input: HandoffInput): HandoffDecision {
  const { classification: c, rules } = input
  const lower = input.text.toLowerCase()
  // objections are the agent's job: it tries onObjectionAttempts times before a person steps in
  const overcoming = stillOvercoming(input)
  const objectionLimit = rules.onObjectionAttempts ?? 0
  if (rules.onHumanRequest && (c.requestsHuman || c.intent === 'human_request')) return { handoff: true, code: 'human_request', reason: 'Cliente pediu para falar com uma pessoa' }
  if (rules.onComplaint && c.intent === 'complaint') return { handoff: true, code: 'complaint', reason: 'Reclamação relevante' }
  // fear or shame of speaking in public is the lead's normal pain here, not a delicate situation:
  // only an upset customer (frustrated, or emotional with a negative tone) goes to a person
  if (rules.onEmotional && (c.sentiment === 'frustrated' || (c.isEmotional && c.sentiment === 'negative'))) return { handoff: true, code: 'emotional', reason: 'Situação emocional delicada ou cliente irritado' }
  if (input.objection && objectionLimit > 0 && (input.objectionAttempts ?? 0) >= objectionLimit) return { handoff: true, code: 'objection_unresolved', reason: `Objeção não contornada após ${objectionLimit} tentativas` }
  if (rules.onDiscountRequest && !overcoming && (input.signals.includes('discount_request') || /desconto|abatimento|baixar o valor|fazer por menos/.test(lower))) return { handoff: true, code: 'discount_request', reason: 'Pedido de desconto/condição especial' }
  if (rules.onB2BComplex && c.intent === 'b2b_inquiry' && (input.signals.includes('large_team') || /licita|contrato|proposta formal|rfp|\b(50|100|200)\b pessoas/.test(lower))) return { handoff: true, code: 'b2b_complex', reason: 'Oportunidade B2B complexa' }
  if (rules.keywords.some((k) => lower.includes(k.toLowerCase()))) return { handoff: true, code: 'keyword', reason: 'Palavra-chave configurada pelo administrador' }
  if (rules.onRepeatedFailures > 0 && input.consecutiveBlockedRuns >= rules.onRepeatedFailures) return { handoff: true, code: 'repeated_failures', reason: 'Agente falhou repetidamente em responder com segurança' }
  if (rules.onLowConfidence && !overcoming && !input.answeringAgentQuestion && input.confidence < input.minConfidence && c.intent !== 'greeting' && c.intent !== 'smalltalk') return { handoff: true, code: 'low_confidence', reason: `Baixa confiança (${input.confidence.toFixed(2)} < ${input.minConfidence})` }
  if (rules.onHighScore && input.leadScore >= rules.onHighScore) return { handoff: true, code: 'high_score', reason: `Lead quente (score ${input.leadScore})` }
  return { handoff: false }
}
