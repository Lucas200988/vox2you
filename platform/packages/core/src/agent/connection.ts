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

/**
 * SDR, when the invitation is not accepted: what the unit's consultant does by hand. Instead of
 * insisting, the reply presents the courses with enrollment open, each in a short block, and asks
 * which one fits the person's moment. Once in a conversation, never with a value, and it counts as
 * one of the agent's attempts: after it, resistance is an objection like any other.
 */

/** Signal on the run whose reply presents the courses after an SDR's invitation was not accepted */
export const COURSE_OVERVIEW = 'course_overview'
/** Room for one short block per course: more than an ordinary reply may have */
export const COURSE_OVERVIEW_MAX_CHARS = 1000
const MAX_OVERVIEW_COURSES = 4

const ASKS_ABOUT_COURSES =
  /\b(informac\w+|detalhes|como funciona\w*|cursos?|modalidades?|opcoes|conteudo|grade|valor(es)?|precos?|quanto (custa|fica|sai|e)|mensalidade|investimento)\b/
/** Asking the way is on the path to the visit, not instead of it */
const ASKS_THE_WAY = /\b(endereco|localizacao|onde fica\w*|como cheg\w+|estacionamento|mapa)\b/
/** The customer is moving forward, or the conversation belongs to another flow */
const NOT_A_REFUSAL = new Set([
  'booking_request',
  'buying_signal',
  'b2b_inquiry',
  'human_request',
  'complaint',
  'opt_out',
  'off_topic',
])

/** The agent's latest message offered the visit or a time for it: the customer is answering it. */
export function awaitingVisitAnswer(recent: Message[], visitLabel = ''): boolean {
  const last = [...recent].reverse().find((m) => m.direction !== 'inbound')
  if (!last || last.authorType !== 'agent' || last.handoff) return false
  return invitesToVisit(last.text, visitLabel) || TIME.test(fold(last.text))
}

/** Whether the orchestrator marked this run as the one that presents the courses. */
export function courseOverviewOf(c: ClassificationLike): boolean {
  return signalsOf(c).includes(COURSE_OVERVIEW)
}

/** Marks (or clears) the turn that presents the courses, so the run records it. */
export function withCourseOverview(c: Classification, due: boolean): Classification {
  const signals = c.signals.filter((s) => s !== COURSE_OVERVIEW)
  return { ...c, signals: due ? [...signals, COURSE_OVERVIEW] : signals }
}

/**
 * SDR: the invitation just made was not accepted. The customer refuses, puts it off or stalls, or
 * asks for the values or the information right here instead of choosing a time.
 */
export function courseOverviewDue(input: {
  recent: Message[]
  visitLabel: string
  /** What the customer wrote now */
  text: string
  classification: ClassificationLike
  /** The classifier read the message as an objection */
  resisting: boolean
  hasAppointment: boolean
  /** The courses were already presented in this conversation */
  presented: boolean
}): boolean {
  if (input.hasAppointment || input.presented) return false
  if (!awaitingVisitAnswer(input.recent, input.visitLabel)) return false
  const intent = String(input.classification?.intent ?? '')
  if (NOT_A_REFUSAL.has(intent)) return false
  const text = fold(input.text)
  const asking =
    intent === 'price_request' || (ASKS_ABOUT_COURSES.test(text) && !ASKS_THE_WAY.test(text))
  return input.resisting || asking
}

type OverviewCourse = Pick<
  AgentCatalogProduct,
  'slug' | 'name' | 'category' | 'audience' | 'shortDescription' | 'durationText' | 'format'
> & { benefits: string[]; offers: unknown[] }

/** The courses a person can enroll in today: those with an offer in force, the main one first. */
export function openCourses<T extends Pick<OverviewCourse, 'slug' | 'category' | 'audience'>>(
  catalog: Array<T & { offers: unknown[] }>,
): Array<T & { offers: unknown[] }> {
  const consumer = catalog.filter((p) => p.audience !== 'b2b' && p.category !== 'incompany')
  const selling = consumer.filter((p) => p.offers.length > 0)
  const list = selling.length ? selling : consumer
  const main = mainCourse(list)
  const ordered = main ? [main, ...list.filter((p) => p !== main)] : list
  return ordered.slice(0, MAX_OVERVIEW_COURSES)
}

/** Someone (the agent or a consultant) already presented the courses side by side. */
export function coursesPresented(recent: Message[], names: string[]): boolean {
  const wanted = [...new Set(names.map((n) => fold(n).trim()).filter((n) => n.length > 2))]
  if (wanted.length < 2) return false
  return recent.some((m) => {
    if (m.direction === 'inbound') return false
    const text = fold(m.text)
    return wanted.filter((n) => text.includes(n)).length >= 2
  })
}

/** SDR: the invitation was not accepted, so the courses are presented and the person chooses. */
export function courseOverviewHint(
  visitLabel: string,
  courses: OverviewCourse[],
  maxChars = COURSE_OVERVIEW_MAX_CHARS,
): string {
  const data = courses.length
    ? courses
        .map((p) =>
          [
            `- ${p.name}: ${p.shortDescription?.trim() || 'sem descrição cadastrada'}`,
            p.durationText?.trim() ? `Carga e duração: ${p.durationText.trim()}` : '',
            p.format?.trim() ? `Formato: ${p.format.trim()}` : '',
            p.benefits.length ? `Desenvolve: ${p.benefits.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join(' | '),
        )
        .join('\n')
    : '- (use os cursos do <catalog>)'
  return [
    `VISITA NÃO ACEITA: a pessoa não aceitou o convite para a ${visitLabel}: recusou, adiou, enrolou ou pediu os valores ou as informações por aqui em vez de escolher um horário. Nesta mensagem, não insista na visita, não rebata, não ofereça horários e não ofereça consultor humano. Faça como o consultor da unidade faz: acolha em uma frase curta ("sem problema, te explico por aqui") e apresente as modalidades com matrículas abertas, da mais completa para a mais curta, cada uma em um bloco curto. Na primeira linha do bloco, o nome em maiúsculas e o formato com a carga horária (como em "ACADEMY | Formação completa – 90 horas"; um emoji no começo da linha, se combinar). Embaixo, 1 ou 2 frases sobre para quem é e o que desenvolve.`,
    `Use só estes dados, sem inventar carga horária, número de aulas, mentorias, certificado nem bônus; o que não estiver aqui fica de fora:\n${data}`,
    `Escreva cargas horárias por extenso ("90 horas", nunca "90h"). Não cite valor, parcela nem desconto: se a pessoa pediu o valor, diga em uma frase que o investimento muda conforme a modalidade e que ele é apresentado assim que vocês definirem o caminho certo para ela. Termine com uma única pergunta: "Qual das modalidades faz mais sentido para o seu momento atual?" Esta mensagem pode ter até ${maxChars} caracteres e vale mais do que qualquer regra anterior que mande não enviar informações de cursos por aqui.`,
  ].join('\n')
}

/** Closer, plan B: the invitation was not accepted, so the main course is presented right here. */
export function visitDeclinedHint(visitLabel: string, course: { name: string } | null): string {
  const which = course ? `o curso principal, ${course.name},` : 'o curso principal do <catalog>'
  return `VISITA NÃO ACEITA: a pessoa recusou, adiou ou enrolou no convite para a ${visitLabel}. Isso não é objeção à matrícula: não insista na visita agora, não rebata e não ofereça consultor humano. Acolha em poucas palavras ("sem problema, te explico por aqui") e apresente ${which} só com o que está no <catalog> e em <knowledge>: para quem é, como funciona (duração, dias e horários das turmas cadastradas) e o que a pessoa conquista, ligado ao que ela contou. Não cite valor nesta mensagem, a menos que ela tenha pedido. Termine perguntando se faz sentido para ela.`
}
