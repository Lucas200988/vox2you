import type { Classification } from '@vox/shared'
import { addHours, isQuietHours, nextAllowedTime } from '@vox/shared'

export interface FollowUpPlanInput {
  classification: Classification | null
  stageKey: string
  facts: Array<{ key: string; value: string }>
  agentRequested?: { hours: number; reason: string } | null
  doNotContactUntil?: Date | null
  optedOut: boolean
  lastInboundAt: Date
  hasScheduledAppointment: boolean
  attemptsSoFar: number
  policy: {
    maxAttempts: number
    strategies: Record<string, { delayHours?: number; goal?: string }>
  }
  now?: Date
}

export interface FollowUpPlan {
  schedule: boolean
  scheduledAt?: Date
  reason: string
  goal?: string
  scenario?: string
  strategy?: 'text' | 'template' | 'task_for_human'
}

/**
 * Free-form messages only go out while the 24h window is open, so the cadence for a lead that went
 * quiet lives inside it: a first nudge a few hours later (per scenario, below), a closing message
 * before the window ends, and then a task for a human. "asked_later" is the exception: the customer
 * set the pace, so it keeps its own date even when that falls outside the window.
 */
export const IN_WINDOW_SCENARIOS = [
  'price_then_silence',
  'abandoned_scheduling',
  'objection_open',
  'qualified_waiting_payment',
  'generic',
] as const
/** Automatic touches per silence: the nudge and the closing message */
export const TOUCHES_PER_SILENCE = 2
/** The closing message aims at this many hours after the customer's last message */
export const CLOSING_AFTER_HOURS = 21
export const CLOSING_SCENARIO = 'closing'
export const HANDOVER_SCENARIO = 'handover'
export const CLOSING_GOAL =
  'Última retomada antes de a conversa esfriar: mensagem leve, sem cobrança, que deixa a porta aberta e facilita a pessoa dizer se ainda faz sentido ou não'

export function isInWindowScenario(scenario: string | null | undefined): boolean {
  return (IN_WINDOW_SCENARIOS as readonly string[]).includes(scenario ?? 'generic')
}

const DEFAULT_STRATEGIES: Record<string, { delayHours: number; goal: string }> = {
  price_then_silence: {
    delayHours: 3,
    goal: 'Retomar pelo objetivo que a pessoa contou e convidar para a visita, perguntando o melhor período',
  },
  abandoned_scheduling: {
    delayHours: 2,
    goal: 'Facilitar a escolha do horário da visita, retomando de onde a marcação parou',
  },
  asked_later: { delayHours: 72, goal: 'Retomar com leveza e conteúdo de valor' },
  qualified_waiting_payment: {
    delayHours: 5,
    goal: 'Confirmar se conseguiu resolver e oferecer ajuda',
  },
  objection_open: {
    delayHours: 4,
    goal: 'Voltar à objeção que ficou em aberto com um argumento novo (prova ou benefício ligado à dor da pessoa)',
  },
  no_show: { delayHours: 3, goal: 'A visita não aconteceu: perguntar com leveza se houve algum imprevisto e oferecer 2 novos horários' },
  generic: { delayHours: 3, goal: 'Reengajar com pergunta leve sobre o objetivo' },
}

/**
 * Decides whether/when/why to follow up after an inbound message. Runs after every agent reply;
 * the scheduled follow-up is cancelled automatically when the customer writes again.
 */
export function planFollowUp(input: FollowUpPlanInput): FollowUpPlan {
  const now = input.now ?? new Date()
  if (input.optedOut) return { schedule: false, reason: 'opt_out' }
  if (['won', 'lost'].includes(input.stageKey))
    return { schedule: false, reason: `stage_${input.stageKey}` }
  if (input.hasScheduledAppointment) return { schedule: false, reason: 'appointment_scheduled' }
  if (input.attemptsSoFar >= input.policy.maxAttempts)
    return { schedule: false, reason: 'max_attempts_reached', strategy: 'task_for_human' }

  const strategies = { ...DEFAULT_STRATEGIES, ...input.policy.strategies }
  const dnc = input.doNotContactUntil ?? parseDoNotContact(input.facts)
  if (dnc && dnc > now) {
    return {
      schedule: true,
      scheduledAt: dnc,
      reason: 'customer_asked_later',
      goal: 'Retomar conforme combinado',
      scenario: 'asked_later',
      strategy: 'template',
    }
  }
  if (input.agentRequested) {
    return {
      schedule: true,
      scheduledAt: addHours(now, input.agentRequested.hours),
      reason: input.agentRequested.reason,
      goal: strategies['generic']?.goal,
      scenario: 'agent_requested',
      strategy: 'text',
    }
  }

  const intent = input.classification?.intent
  const signals = input.classification?.signals ?? []
  let scenario = 'generic'
  if (intent === 'price_request') scenario = 'price_then_silence'
  else if (intent === 'booking_request' || input.stageKey === 'scheduling')
    scenario = 'abandoned_scheduling'
  else if (signals.includes('later') || intent === 'objection')
    scenario = signals.includes('later') ? 'asked_later' : 'objection_open'
  else if (input.stageKey === 'negotiation') scenario = 'qualified_waiting_payment'
  else if (intent === 'opt_out' || intent === 'human_request' || intent === 'complaint')
    return { schedule: false, reason: `intent_${intent}` }
  else if (intent === 'off_topic' || intent === 'smalltalk')
    return { schedule: false, reason: 'no_commercial_context' }

  const strategy = strategies[scenario] ?? DEFAULT_STRATEGIES['generic']!
  const delay = (strategy.delayHours ?? 3) * (1 + input.attemptsSoFar * 0.6) // back-off on each attempt
  return {
    schedule: true,
    scheduledAt: addHours(now, delay),
    reason: `scenario:${scenario}`,
    goal: strategy.goal,
    scenario,
    strategy: 'text',
  }
}

export interface WindowFitInput {
  /** When the touch would ideally go out */
  at: Date
  /** Earliest moment allowed (now, the minimum gap after the last touch, a "not before" date) */
  notBefore: Date
  /** Last moment a free-form message may still go out */
  deadline: Date
  timezone: string
  quietHoursStart: string
  quietHoursEnd: string
}

/**
 * Places a touch inside the session window: never before `notBefore`, never in quiet hours, never
 * after `deadline`. When quiet hours would push it past the deadline it is pulled back to the
 * last allowed moment before them. Returns null when no such moment exists.
 */
export function fitInWindow(input: WindowFitInput): Date | null {
  const quiet = (d: Date) =>
    isQuietHours(d, input.timezone, input.quietHoursStart, input.quietHoursEnd)
  const wanted = input.at > input.notBefore ? input.at : input.notBefore
  const forward = nextAllowedTime(
    wanted,
    input.timezone,
    input.quietHoursStart,
    input.quietHoursEnd,
  )
  if (forward <= input.deadline) return forward
  let back = input.deadline
  for (let i = 0; i < 96 && quiet(back); i++) back = new Date(back.getTime() - 15 * 60000)
  if (quiet(back) || back < input.notBefore) return null
  return back
}

/**
 * What the composer must know beyond the stored prompt: which touch this is, what was already said
 * since the customer went quiet, and how the last one closes. Added in code so it applies to
 * whichever prompt version the tenant has published.
 */
export function followUpDirectives(input: {
  touch: number
  closing: boolean
  previous: string[]
  sdr: boolean
}): string {
  const lines = [
    `Esta é a retomada número ${input.touch} desde a última mensagem do cliente${input.closing ? ', e a última antes de a conversa esfriar' : ''}.`,
    'Jeito VOX de atender: alegria e excelência, tom leve e humano, sem cobrança e sem culpa pelo silêncio.',
    'Retome o ponto exato em que a conversa parou e use o que a pessoa contou (dor, objetivo, objeção em aberto). Não recomece do zero, não se reapresente e não repita a saudação.',
  ]
  if (input.sdr)
    lines.push(
      'O objetivo é a visita presencial à unidade. Nunca cite preço, parcela ou desconto. Não invente dia nem horário: pergunte qual período (manhã, tarde ou noite) fica melhor.',
    )
  if (input.previous.length)
    lines.push(
      `Já foi enviado nesta sequência; use outro argumento e outra pergunta: ${input.previous.map((p) => `"${p}"`).join(' | ')}`,
    )
  if (input.closing)
    lines.push(
      'Encerre com leveza: diga que não quer incomodar, deixe a porta aberta ("se agora não for o momento, tudo bem") e faça uma única pergunta simples, de sim ou não, sobre ainda fazer sentido conversar.',
    )
  return `<retomada>\n${lines.join('\n')}\n</retomada>\nResponda SOMENTE com JSON: {"reply":"..."}`
}

function parseDoNotContact(facts: Array<{ key: string; value: string }>): Date | null {
  const f = facts.find((x) => x.key === 'do_not_contact_until')
  if (!f) return null
  const d = new Date(f.value)
  return Number.isNaN(d.getTime()) ? null : d
}
