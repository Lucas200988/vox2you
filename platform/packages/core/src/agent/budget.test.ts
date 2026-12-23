import { describe, expect, it } from 'vitest'
import type { Classification } from '@vox/shared'
import {
  BUDGET_CHECK,
  BUDGET_FIT,
  budgetHistory,
  budgetStep,
  budgetStepOf,
  withBudgetStep,
} from './budget.js'

const msg = (direction: 'inbound' | 'outbound', text: string, authorType?: string) => ({
  id: text,
  direction,
  authorType: authorType ?? (direction === 'inbound' ? 'contact' : 'agent'),
  text,
  createdAt: new Date(),
})

const classified = (over: Partial<Classification> = {}): Classification => ({
  intent: 'info_request',
  secondaryIntents: [],
  sentiment: 'neutral',
  urgency: 'low',
  signals: [],
  profileType: 'unknown',
  needsKnowledge: false,
  needsCatalog: false,
  needsCalendar: false,
  requestsHuman: false,
  isEmotional: false,
  mentionsProducts: [],
  confidence: 0.85,
  ...over,
})

const fact = (value: string) => ({
  id: 'f',
  key: 'budget_signal',
  value,
  source: 'stated',
  confidence: 0.9,
})

const none = { asks: 0, fits: 0, lastWasAsk: false }
const justAsked = { asks: 1, fits: 0, lastWasAsk: true }

// the reported conversation: the agent asked who the course was for and the budget came up
const diagnosis = [
  msg('outbound', 'O colaborador é uma pessoa só, ou a ideia é treinar mais gente da equipe?'),
]
const rangeQuestion = [
  ...diagnosis,
  msg('inbound', 'Vai depender do orçamento'),
  msg('outbound', 'Qual faixa de investimento você tem em mente, no total ou por mês?'),
]

const step = (
  text: string,
  over: {
    classification?: Classification
    recent?: ReturnType<typeof msg>[]
    facts?: ReturnType<typeof fact>[]
    history?: typeof none
  } = {},
) =>
  budgetStep({
    text,
    classification: over.classification ?? classified({ intent: 'price_request' }),
    recent: [...(over.recent ?? diagnosis), msg('inbound', text)],
    facts: over.facts ?? [],
    history: over.history ?? none,
  })

describe('the budget as the criterion (closer)', () => {
  it('asks the range before offering anything', () => {
    // as the classifier read it in production: a price question with a price objection
    const misread = classified({ intent: 'price_request', signals: ['price_objection'] })
    expect(step('Vai depender do orçamento', { classification: misread })).toBe('ask')
    expect(step('tem algo mais em conta?')).toBe('ask')
    expect(step('preciso ver se cabe no bolso')).toBe('ask')
    expect(step('depende de quanto fica')).toBe('ask')
    // "caro" with nothing known about the range starts there too
    const expensive = classified({ intent: 'objection', signals: ['price_objection'] })
    expect(step('achei caro', { classification: expensive })).toBe('ask')
    // phrasing only the classifier caught, through the playbook's signal
    const tagged = classified({ signals: [BUDGET_CHECK] })
    expect(step('esse mês tá apertado pra mim', { classification: tagged })).toBe('ask')
  })

  it('offers what fits when the customer answers the range question', () => {
    const answer = { recent: rangeQuestion, history: justAsked }
    expect(step('uns 2 mil', answer)).toBe('fit')
    expect(step('até 300 por mês', answer)).toBe('fit')
    // no figure: the agent shows the most affordable option instead of asking again
    expect(step('não sei', answer)).toBe('fit')
    // a greeting is not an answer
    const greeting = classified({ intent: 'greeting' })
    expect(step('Oi', { ...answer, classification: greeting })).toBeNull()
  })

  it("takes a short answer to a consultant's budget question as the budget coming up", () => {
    const recent = [msg('outbound', 'Está dentro do seu ticket de investimento?', 'user')]
    const no = classified({ intent: 'objection', signals: ['price_objection'] })
    expect(step('Não', { recent, classification: no })).toBe('ask')
    expect(step('Não', { recent, classification: classified({ intent: 'unknown' }) })).toBe('ask')
  })

  it('skips the question when the amount is already known', () => {
    expect(step('meu orçamento é até 2 mil')).toBe('fit')
    expect(step('depende do orçamento', { facts: [fact('até R$ 2.000')] })).toBe('fit')
    // "orçamento limitado" says nothing about how much
    expect(step('depende do orçamento', { facts: [fact('orçamento limitado')] })).toBe('ask')
  })

  it('asks once, and after offering what fits resistance is an objection again', () => {
    const asked = { asks: 1, fits: 0, lastWasAsk: false }
    expect(step('depende do orçamento', { history: asked })).toBeNull()
    const offered = { asks: 1, fits: 1, lastWasAsk: false }
    expect(step('ainda fica fora do meu orçamento', { history: offered })).toBeNull()
  })

  it('leaves a quote request, a discount request and a request for a person alone', () => {
    expect(step('me manda um orçamento')).toBeNull()
    expect(step('consegue um desconto? meu orçamento é curto')).toBeNull()
    const discount = classified({ intent: 'objection', signals: ['discount_request'] })
    expect(step('faz um precinho pra mim', { classification: discount })).toBeNull()
    const person = classified({ intent: 'human_request', requestsHuman: true })
    expect(step('quero ver o orçamento com um atendente', { classification: person })).toBeNull()
    expect(step('qual o horário das aulas?')).toBeNull()
  })

  it('stores the step as a price conversation, outside the objection count', () => {
    const objection = classified({
      intent: 'objection',
      signals: ['price_objection', 'team_sales'],
    })
    const asked = withBudgetStep(objection, 'ask')
    expect(asked).toMatchObject({
      intent: 'price_request',
      signals: ['team_sales', BUDGET_CHECK],
      needsCatalog: true,
    })
    expect(budgetStepOf(asked)).toBe('ask')
    const buying = classified({ intent: 'buying_signal' })
    expect(withBudgetStep(buying, 'fit')).toMatchObject({
      intent: 'buying_signal',
      signals: [BUDGET_FIT],
    })
    // no step: a marker the classifier tagged on its own does not stay
    expect(withBudgetStep(classified({ signals: [BUDGET_CHECK, 'later'] }), null).signals).toEqual([
      'later',
    ])
    expect(withBudgetStep(objection, null)).toBe(objection)
  })

  it('reads the steps already taken from the answered runs, newest first', () => {
    const run = (signals: string[]) => ({ classification: { intent: 'price_request', signals } })
    expect(budgetHistory([run([BUDGET_CHECK]), run([])])).toEqual(justAsked)
    expect(budgetHistory([run([]), run([BUDGET_FIT]), run([BUDGET_CHECK])])).toEqual({
      asks: 1,
      fits: 1,
      lastWasAsk: false,
    })
    expect(budgetHistory([{ classification: null }])).toEqual(none)
  })
})
