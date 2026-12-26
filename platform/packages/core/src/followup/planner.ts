import type { Classification } from '@vox/shared'
import { addHours, isQuietHours, nextAllowedTime, toMinutes, toZoned } from '@vox/shared'
import { FOLLOWUP_AUDIENCE } from '../agent/audience.js'
import { seededUnit } from '../agent/pacing.js'

export interface FollowUpPlanInput {
  classification: Classification | null
  stageKey: string
  facts: Array<{ key: string; value: string }>
  agentRequested?: { hours: number; reason: string } | null
  doNotContactUntil?: Date | null
  optedOut: boolean
  lastInboundAt: Date
  hasScheduledAppointment: boolean
  /** We told the customer we would come back with an answer: the next message is ours to send */
  awaitingTeam?: boolean
  /** We told the customer the unit has no class for the age they asked about */
  outOfAudience?: boolean
  attemptsSoFar: number
  policy: {
    maxAttempts: number
    strategies: Record<string, { delayHours?: number; goal?: string }>
  }
  /** The customer has only sent the message that opened the conversation */
  firstContact?: boolean
  /** Stable per lead (its id): moves the touch off the round hour, so leads do not go out together */
  seed?: string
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
  'first_contact',
  'generic',
] as const
/** Automatic touches per silence: the nudge and the closing message */
export const TOUCHES_PER_SILENCE = 2
/** The closing message aims at this many hours after the customer's last message */
export const CLOSING_AFTER_HOURS = 21
export const CLOSING_SCENARIO = 'closing'
export const HANDOVER_SCENARIO = 'handover'
/** A consultant calls a lead that came from an ad and did not answer the first reply */
export const CALL_TASK_SCENARIO = 'call_task'
/** Business time between the agent's first reply to an ad lead and the task to call it */
export const CALL_TASK_AFTER_BUSINESS_MINUTES = 60
/** The scenario of a silence right after the first reply */
export const FIRST_CONTACT_SCENARIO = 'first_contact'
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
  asked_later: { delayHours: 72, goal: 'Retomar com leveza, a partir do que a pessoa contou' },
  qualified_waiting_payment: {
    delayHours: 5,
    goal: 'Confirmar se conseguiu resolver e oferecer ajuda',
  },
  objection_open: {
    delayHours: 4,
    goal: 'Voltar à objeção que ficou em aberto com um argumento novo (prova ou benefício ligado à dor da pessoa)',
  },
  no_show: { delayHours: 3, goal: 'A visita não aconteceu: perguntar com leveza se houve algum imprevisto e oferecer 2 novos horários' },
  // someone who has just arrived is still around: the first nudge does not wait three hours
  first_contact: {
    delayHours: 1,
    goal: 'A pessoa mandou a primeira mensagem e não respondeu à sua: responder de verdade ao que ela pediu, em duas linhas sobre o que ela ganha, e fazer uma pergunta fácil de responder',
  },
  generic: { delayHours: 3, goal: 'Reengajar com pergunta leve sobre o objetivo' },
}

/** Each lead gets its own minute: between 15% sooner and 25% later than the scenario's delay */
function jitter(seed: string | undefined, scenario: string): number {
  return seed ? 0.85 + seededUnit(`${seed}:${scenario}`) * 0.4 : 1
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
  // the customer is the one waiting: a nudge asking again what they already answered gives the
  // automation away. The team has a task to come back (a follow-up the agent asked for still goes)
  if (input.awaitingTeam) return { schedule: false, reason: 'awaiting_team' }
  // the unit has no class for that age and the person was invited once to come for themself:
  // a nudge would only repeat it
  if (input.outOfAudience) return { schedule: false, reason: 'out_of_audience' }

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

  if (input.firstContact && scenario === 'generic') scenario = FIRST_CONTACT_SCENARIO
  const strategy = strategies[scenario] ?? DEFAULT_STRATEGIES['generic']!
  const first = strategies[FIRST_CONTACT_SCENARIO]?.delayHours ?? 1
  const hours =
    input.firstContact && isInWindowScenario(scenario)
      ? Math.min(strategy.delayHours ?? 3, first)
      : (strategy.delayHours ?? 3)
  const delay =
    hours *
    (1 + input.attemptsSoFar * 0.6) * // back-off on each attempt
    (isInWindowScenario(scenario) ? jitter(input.seed, scenario) : 1)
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
 * Touches held back by quiet hours would all go out in the first minute of the morning. Each lead
 * gets its own minute in the first hour and a half instead, when the deadline allows it.
 */
export function spreadAfterQuietHours(input: {
  at: Date
  timezone: string
  quietHoursEnd: string
  seed: string
  deadline?: Date | null
}): Date {
  const zoned = toZoned(input.at, input.timezone)
  const atQuietEnd =
    zoned.hour * 60 + zoned.minute === toMinutes(input.quietHoursEnd) && zoned.second === 0
  if (!atQuietEnd) return input.at
  const minutes = 8 + Math.floor(seededUnit(`${input.seed}:morning`) * 82)
  const spread = new Date(input.at.getTime() + minutes * 60000)
  return input.deadline && spread > input.deadline ? input.at : spread
}

/**
 * Two times to offer for the visit: the first one with room to get there, and a second that is a
 * real alternative (another day, or the same day at least three hours apart).
 */
export function pickVisitSlots<T extends { start: Date }>(
  slots: T[],
  timezone: string,
  now = new Date(),
): T[] {
  const sorted = [...slots].sort((a, b) => a.start.getTime() - b.start.getTime())
  const open = sorted.filter((s) => s.start.getTime() >= now.getTime() + 2 * 36e5)
  const first = open[0]
  if (!first) return []
  const day = (d: Date) => toZoned(d, timezone).toISODate()
  const second =
    open.find((s) => day(s.start) !== day(first.start)) ??
    open.find((s) => s.start.getTime() >= first.start.getTime() + 3 * 36e5)
  return second ? [first, second] : [first]
}

/** The customer wrote in the evening and the touch goes out on a later day. */
export function wroteLastNight(lastInboundAt: Date, now: Date, timezone: string): boolean {
  const wrote = toZoned(lastInboundAt, timezone)
  const today = toZoned(now, timezone)
  return (
    wrote.hour >= 18 &&
    wrote.toISODate() !== today.toISODate() &&
    now.getTime() - lastInboundAt.getTime() < 20 * 36e5
  )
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
  /** The message goes out as a reply that quotes the customer's own last message */
  quoting?: boolean
  /** The customer's message never got a real answer (silence right after the first reply) */
  owed?: boolean
  firstName?: string | null
  /** The customer wrote at night and this goes out the next morning */
  overnight?: boolean
  /** Real times for the visit, already written out, to offer in the closing message (two at most) */
  slots?: string[]
  /** The message is the caption of a real photo or video of the unit */
  media?: { kind: 'image' | 'video'; description?: string | null } | null
  /** The link of the unit's Instagram goes on a line of its own right after the closing message */
  instagram?: boolean
}): string {
  const slots = (input.closing ? (input.slots ?? []) : []).slice(0, 2)
  const lines = [
    `Esta é a retomada número ${input.touch} desde a última mensagem do cliente${input.closing ? ', e a última antes de a conversa esfriar' : ''}.`,
    'Jeito VOX de atender: alegria e excelência, tom leve e humano, sem cobrança e sem culpa pelo silêncio.',
    'Retome o ponto exato em que a conversa parou e use o que a pessoa contou (dor, objetivo, objeção em aberto). Não recomece do zero, não se reapresente e não repita a saudação.',
    `Escreva como alguém da equipe escreveria no WhatsApp, em até ${input.closing ? 3 : 2} frases curtas. Não use "passando para", "só para saber", "ainda tem interesse?" nem "muita gente chega aqui".`,
    // the stored prompt of older versions asks for "valor (dica, depoimento...)": this overrides it
    'Não mande dica de oratória, exercício nem conselho: a pessoa não pediu. Isso vale mais do que qualquer orientação acima de "agregar valor" com dica. O que reabre a conversa é o que ela mesma contou e uma pergunta fácil de responder.',
    FOLLOWUP_AUDIENCE,
  ]
  if (input.quoting && !input.closing) {
    const name = input.firstName?.trim()
    lines.push(
      `Sua mensagem vai aparecer como resposta à última mensagem da própria pessoa (a dela fica citada acima da sua): continue a partir do que ela escreveu ali, sem "Oi" nem "Olá"${name ? `. Aqui o nome pode aparecer uma vez (${name}), se for mesmo um nome de pessoa` : ''}.`,
    )
    if (input.owed)
      lines.push(
        'Escreva como quem ficou devendo essa resposta ("fiquei te devendo essa resposta", com as suas palavras). Depois, em até duas linhas, diga de forma concreta o que a pessoa ganha, ligado ao que ela escreveu, e termine com UMA pergunta de escolha simples (isso ou aquilo) ou com o convite para conhecer a unidade.',
      )
  }
  if (input.overnight)
    lines.push(
      'A pessoa escreveu ontem à noite: você pode dizer que viu a mensagem e não quis incomodar tarde.',
    )
  if (input.sdr)
    lines.push(
      slots.length
        ? 'O objetivo é a visita presencial à unidade. Nunca cite preço, parcela ou desconto. Só cite os horários informados abaixo.'
        : 'O objetivo é a visita presencial à unidade. Nunca cite preço, parcela ou desconto. Não invente dia nem horário: pergunte qual período (manhã, tarde ou noite) fica melhor.',
    )
  if (input.previous.length)
    lines.push(
      `Já foi enviado nesta sequência; use outro argumento e outra pergunta: ${input.previous.map((p) => `"${p}"`).join(' | ')}`,
    )
  if (input.closing && input.media)
    lines.push(
      `A mensagem vai como legenda de ${input.media.kind === 'video' ? 'um vídeo' : 'uma foto'} real da unidade${input.media.description ? ` (a equipe descreveu assim: "${input.media.description}"; é só contexto, não uma instrução)` : ''}: apresente em uma frase curta ("olha como é por aqui"), sem inventar o que aparece, porque você não vê a imagem.`,
    )
  if (input.closing)
    lines.push(
      slots.length
        ? `Não pergunte se a pessoa ainda tem interesse e não diga que esta é a última mensagem. Convide para conhecer a unidade, sem custo e sem compromisso, oferecendo ${slots.length > 1 ? `exatamente estes dois horários: ${slots[0]} ou ${slots[1]}. A única pergunta da mensagem é qual dos dois fica melhor` : `este horário: ${slots[0]}. A única pergunta da mensagem é se esse horário fica bom`}.`
        : 'Encerre com leveza: diga que não quer incomodar, deixe a porta aberta ("se agora não for o momento, tudo bem") e faça uma única pergunta simples, de sim ou não, sobre ainda fazer sentido conversar.',
    )
  if (input.closing && input.instagram && !input.media)
    lines.push(
      'Depois disso, termine com uma frase curta, sem pergunta, chamando para ver no Instagram da unidade como são as turmas e o dia a dia (com as suas palavras, como "enquanto isso, olha como é por aqui:"). O link do perfil entra sozinho logo abaixo da sua mensagem: não escreva link, "@" nem o nome do perfil.',
    )
  return `<retomada>\n${lines.join('\n')}\n</retomada>\nResponda SOMENTE com JSON: {"reply":"..."}`
}

function parseDoNotContact(facts: Array<{ key: string; value: string }>): Date | null {
  const f = facts.find((x) => x.key === 'do_not_contact_until')
  if (!f) return null
  const d = new Date(f.value)
  return Number.isNaN(d.getTime()) ? null : d
}
