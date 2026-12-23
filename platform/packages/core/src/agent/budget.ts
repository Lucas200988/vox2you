import { stripAccents, type Classification } from '@vox/shared'
import type { MemorySnapshot } from './types.js'

/**
 * Closer mode: when the customer makes the budget the criterion ("vai depender do orçamento", "tem
 * algo mais em conta?", "não cabe"), the agent first asks how much they plan to invest and then
 * offers what fits, instead of working it as an objection. Each step happens once in a conversation
 * and stays out of the objection count.
 */

/** Signal on the run whose reply asks the customer how much they plan to invest */
export const BUDGET_CHECK = 'budget_check'
/** Signal on the run whose reply offers what fits the amount the customer gave */
export const BUDGET_FIT = 'budget_fit'

export type BudgetStep = 'ask' | 'fit'

export interface BudgetHistory {
  /** Replies that asked the investment range */
  asks: number
  /** Replies that offered what fits */
  fits: number
  /** The agent's previous reply was the one that asked */
  lastWasAsk: boolean
}

type ClassificationLike = { intent?: unknown; signals?: unknown } | null | undefined

const signalsOf = (c: ClassificationLike): string[] =>
  Array.isArray(c?.signals) ? c.signals.map(String) : []

const fold = (s: string) => stripAccents(s).toLowerCase()

/** The budget step a classification carries, once the orchestrator has decided it (withBudgetStep). */
export function budgetStepOf(c: ClassificationLike): BudgetStep | null {
  const signals = signalsOf(c)
  if (signals.includes(BUDGET_CHECK)) return 'ask'
  return signals.includes(BUDGET_FIT) ? 'fit' : null
}

/** Budget steps already taken, from the conversation's answered runs (newest first). */
export function budgetHistory(runs: Array<{ classification: unknown }>): BudgetHistory {
  const steps = runs.map((r) => budgetStepOf(r.classification as ClassificationLike))
  return {
    asks: steps.filter((s) => s === 'ask').length,
    fits: steps.filter((s) => s === 'fit').length,
    lastWasAsk: steps[0] === 'ask',
  }
}

/**
 * The customer makes money the criterion, or says an amount does not fit. "Me manda um orçamento"
 * asks for a quote and is not here.
 */
const BUDGET_TALK = [
  /\b(depende(r|ndo)?|dentro|fora|cabe|caber|caiba|couber|limite|por causa) (d[oe] |no |em )?(meu |nosso )?orcamento\b/,
  /\b(meu|nosso) orcamento\b/,
  /\borcamento (e |esta |ta |anda )?(apertado|curto|limitado|baixo|pequeno|reduzido)\b/,
  /\bticket\b/,
  /\bdepende(r|ndo)? (muito )?d[aeo]s? (valor|preco|custo|investimento|quanto)/,
  /\b(cabe|caber|caiba|couber|encaixa|encaixe)\b[^.?!\n]{0,25}\b(bolso|mes)\b/,
  /\bnao (cabe|encaixa|consigo pagar|posso pagar|tenho como pagar)\b/,
  /\bquanto (eu )?(posso|consigo) (investir|gastar|pagar)\b/,
  /\bmais (em conta|barat[oa]s?|acessive(l|is)|economic[oa]s?)\b/,
  /\bfora d[ao] (meu|minha|nosso|nossa) (realidade|alcance)\b/,
  /\bnao tenho (esse|tanto|todo esse) (valor|dinheiro)\b/,
]

/** A question about the budget, asked by the agent or by a consultant */
const BUDGET_QUESTION =
  /\b(orcamento|ticket|faixa de (investimento|valor|preco)|quanto (voce |vc |voces )?(pensa|pretende|planeja|quer|pode|consegue)[^?]{0,20}(investir|gastar|pagar)|cabe no (seu|teu) (bolso|mes))\b/

/** "uns 2 mil", "até 300 por mês", "R$ 1.500" */
const AMOUNT = /r\$\s?\d|\b\d+([.,]\d+)?\s?(mil|k|reais|conto|contos)\b|\b\d{3,}\b/

/** A discount request has its own rules (confirm the course is approved, catalog condition only) */
const DISCOUNT = /desconto|abatimento|faz(er)? por menos|baixar o valor/

/** Intents with a rule of their own, which a budget step must not hide */
const OWN_RULE = new Set(['human_request', 'complaint', 'opt_out'])
/** After the range question, these are not an answer to it */
const NOT_AN_ANSWER = new Set(['greeting', 'smalltalk', 'off_topic'])
/** Intents a budget step keeps; any other becomes a price conversation */
const KEPT = new Set([
  'info_request',
  'price_request',
  'schedule_request',
  'booking_request',
  'buying_signal',
  'b2b_inquiry',
  'follow_up_reply',
])

/**
 * The outbound question the customer's latest message answers, whoever asked it: the last outbound
 * message is a question and at most two short customer messages came after it.
 */
function questionAnswered(recent: MemorySnapshot['recent'], text: string): string | null {
  const lastOut = recent.findLastIndex((m) => m.direction === 'outbound')
  if (lastOut < 0) return null
  const out = recent[lastOut]!
  const after = recent.slice(lastOut + 1).map((m) => m.text)
  // a simulated run may not have stored the customer's message
  const answers = after.length ? after : [text]
  const short = answers.length <= 2 && answers.every((t) => t.trim().split(/\s+/).length <= 12)
  return short && out.text.includes('?') ? out.text : null
}

function talksBudget(text: string, c: ClassificationLike): boolean {
  const signals = signalsOf(c)
  return (
    BUDGET_TALK.some((re) => re.test(text)) ||
    // tagged by the classifier from the playbook's signal list
    signals.includes(BUDGET_CHECK) ||
    (c?.intent === 'objection' && signals.includes('price_objection'))
  )
}

/** The customer already told how much they can invest ("até R$ 2.000", "300 por mês"). */
function rangeKnown(facts: MemorySnapshot['facts']): boolean {
  return facts.some((f) => f.key === 'budget_signal' && /\d/.test(f.value))
}

/**
 * Which budget step this turn is, if any. `ask`: the budget came up and nobody knows the range yet.
 * `fit`: the customer is answering that question, or brought the amount on their own.
 */
export function budgetStep(input: {
  text: string
  classification: ClassificationLike
  recent: MemorySnapshot['recent']
  facts: MemorySnapshot['facts']
  history?: BudgetHistory
}): BudgetStep | null {
  const history = input.history ?? { asks: 0, fits: 0, lastWasAsk: false }
  const text = fold(input.text)
  const intent = String(input.classification?.intent ?? '')
  if (OWN_RULE.has(intent)) return null
  if (DISCOUNT.test(text) || signalsOf(input.classification).includes('discount_request'))
    return null
  const question = questionAnswered(input.recent, input.text)
  const gaveAmount = AMOUNT.test(text)
  const answer = question !== null && !NOT_AN_ANSWER.has(intent) ? question : null
  const talk =
    talksBudget(text, input.classification) ||
    (answer !== null && BUDGET_QUESTION.test(fold(answer)))
  if (history.lastWasAsk && (answer !== null || gaveAmount || talk)) return 'fit'
  // once what fits was offered, more resistance is an objection like any other
  if (!talk || history.fits > 0) return null
  if (gaveAmount || rangeKnown(input.facts)) return 'fit'
  return history.asks === 0 ? 'ask' : null
}

/**
 * The classification as stored and shown to the model: a budget step is a price conversation, not
 * an objection, and carries the marker the objection count skips. Without a step, a marker the
 * classifier tagged on its own is dropped.
 */
export function withBudgetStep(c: Classification, step: BudgetStep | null): Classification {
  const signals = c.signals.filter((s) => s !== BUDGET_CHECK && s !== BUDGET_FIT)
  if (!step) return signals.length === c.signals.length ? c : { ...c, signals }
  return {
    ...c,
    intent: KEPT.has(c.intent) ? c.intent : 'price_request',
    signals: [
      ...signals.filter((s) => s !== 'price_objection'),
      step === 'ask' ? BUDGET_CHECK : BUDGET_FIT,
    ],
    needsCatalog: true,
  }
}
