import { stripAccents, type Classification } from '@vox/shared'
import type { AgentCatalogProduct } from '../catalog/product-service.js'

/**
 * The connection is short: at most three discovery questions in a conversation, then the invitation
 * to the in-person visit. A closer whose invitation is refused or put off does not insist: it
 * presents the unit's main course right there and carries the sale on (plan B). That turn is the
 * agent's to answer and stays out of the objection count, like the budget steps.
 */

export const MAX_CONNECTION_QUESTIONS = 3

/** Signal on the run whose reply presents the main course after the visit was not accepted */
export const VISIT_DECLINED = 'visit_declined'

/** The course a closer presents when nothing the customer said points to another one */
const MAIN_COURSE_SLUG = 'academy'

type Message = { direction: string; authorType: string; text: string; handoff?: boolean }
type ClassificationLike = { intent?: unknown; signals?: unknown } | null | undefined

const fold = (s: string) => stripAccents(s).toLowerCase()

const VISIT =
  /\b(visita\w*|conhecer (a|nossa|a nossa) (escola|unidade|estrutura)|vir (ate )?(a|na|pra|para a) (escola|unidade)|passar (aqui|ai) na (escola|unidade)|aula experimental|consultoria)\b/
const TIME = /\b\d{1,2}\s?h(\d{2})?\b|\b\d{1,2}:\d{2}\b|\bhorarios?\b/
const AMOUNT = /r\$\s?\d/

/** An agent message that invites to the visit: it names the visit and brings (or asks for) a time. */
export function invitesToVisit(text: string, visitLabel = ''): boolean {
  const t = fold(text)
  const label = fold(visitLabel).trim()
  return (VISIT.test(t) || (label.length > 2 && t.includes(label))) && TIME.test(t)
}

export interface ConnectionState {
  /** Discovery questions the agent has asked, before any invitation or value */
  questions: number
  /** The agent has already invited to the visit */
  invited: boolean
  /** The agent has already presented a value */
  quoted: boolean
  /** The agent's last message was the invitation: the customer is answering it now */
  pending: boolean
}

/** Where the conversation stands, from its recent messages (oldest first). */
export function connectionState(recent: Message[], visitLabel = ''): ConnectionState {
  const state: ConnectionState = { questions: 0, invited: false, quoted: false, pending: false }
  for (const m of recent) {
    if (m.direction === 'inbound' || m.authorType !== 'agent' || m.handoff) continue
    const invitation = invitesToVisit(m.text, visitLabel)
    state.pending = invitation
    if (invitation) state.invited = true
    else if (AMOUNT.test(fold(m.text))) state.quoted = true
    else if (!state.invited && !state.quoted && m.text.includes('?')) state.questions++
  }
  return state
}

const signalsOf = (c: ClassificationLike): string[] =>
  Array.isArray(c?.signals) ? c.signals.map(String) : []

/** Whether the orchestrator marked this run as the one that answers a visit that was not accepted. */
export function visitDeclinedOf(c: ClassificationLike): boolean {
  return signalsOf(c).includes(VISIT_DECLINED)
}

/**
 * Closer: the customer is resisting the invitation the agent has just made (refuses, puts it off,
 * stalls), before any value was presented. Asking something else is not resistance.
 */
export function visitDeclined(input: {
  state: ConnectionState
  resisting: boolean
  hasAppointment: boolean
}): boolean {
  return input.resisting && input.state.pending && !input.state.quoted && !input.hasAppointment
}

/** Marks (or clears) the plan B turn on the classification, so the run records it. */
export function withVisitDeclined(c: Classification, declined: boolean): Classification {
  const signals = c.signals.filter((s) => s !== VISIT_DECLINED)
  return { ...c, signals: declined ? [...signals, VISIT_DECLINED] : signals }
}

/** The unit's main course: Academy when it is in the catalog, else the first course there is. */
export function mainCourse<T extends Pick<AgentCatalogProduct, 'slug' | 'category'>>(
  catalog: T[],
): T | null {
  return (
    catalog.find((p) => p.slug === MAIN_COURSE_SLUG) ??
    catalog.find((p) => p.category === 'course') ??
    catalog[0] ??
    null
  )
}

/**
 * What the reply does about the connection: nothing while it is young, one last question at the
 * limit, the invitation once the three questions are spent.
 */
export function connectionHint(input: {
  state: ConnectionState
  visitLabel: string
  /** The visit is booked: there is nothing to invite to */
  hasAppointment: boolean
  /** The customer asked for something specific now (value, class times, enrolling): that comes first */
  direct: boolean
  /** There are times to offer */
  hasSlots: boolean
}): string | null {
  const { state } = input
  if (input.hasAppointment || state.invited || state.quoted) return null
  const max = MAX_CONNECTION_QUESTIONS
  if (state.questions >= max) {
    const head = `CONEXÃO FEITA: você já fez ${state.questions} perguntas de descoberta e o máximo é ${max}. NÃO faça outra pergunta de diagnóstico (situação, problema, impacto, objetivo).`
    if (input.direct) return `${head} Responda ao que a pessoa pediu agora.`
    const times = input.hasSlots
      ? 'oferecendo 2 horários concretos da lista de horários disponíveis'
      : 'perguntando o melhor dia e período para ela vir'
    return `${head} Nesta mensagem: mostre em 1 frase que entendeu o que a pessoa contou, com as palavras dela, e convide para a ${input.visitLabel} presencial, ${times}. A única pergunta da mensagem é a do horário.`
  }
  if (state.questions === max - 1 && !input.direct)
    return `CONEXÃO: você já fez ${state.questions} perguntas de descoberta e o máximo é ${max}. Se ainda precisar de uma, é a última: faça só a que mais ajuda a personalizar o convite. Se já entendeu o objetivo da pessoa, convide agora para a ${input.visitLabel} presencial, com 2 horários.`
  return null
}

/** Closer, plan B: the invitation was not accepted, so the main course is presented right here. */
export function visitDeclinedHint(visitLabel: string, course: { name: string } | null): string {
  const which = course ? `o curso principal, ${course.name},` : 'o curso principal do <catalog>'
  return `VISITA NÃO ACEITA: a pessoa recusou, adiou ou enrolou no convite para a ${visitLabel}. Isso não é objeção à matrícula: não insista na visita agora, não rebata e não ofereça consultor humano. Acolha em poucas palavras ("sem problema, te explico por aqui") e apresente ${which} só com o que está no <catalog> e em <knowledge>: para quem é, como funciona (duração, dias e horários das turmas cadastradas) e o que a pessoa conquista, ligado ao que ela contou. Não cite valor nesta mensagem, a menos que ela tenha pedido. Termine perguntando se faz sentido para ela.`
}
