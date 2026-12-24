import { describe, expect, it } from 'vitest'
import type { Classification } from '@vox/shared'
import { isObjection } from '../handoff/rules.js'
import {
  COURSE_OVERVIEW,
  COURSE_OVERVIEW_MAX_CHARS,
  MAX_CONNECTION_QUESTIONS,
  VISIT_DECLINED,
  awaitingVisitAnswer,
  connectionHint,
  connectionState,
  courseOverviewDue,
  courseOverviewHint,
  courseOverviewOf,
  coursesPresented,
  invitesToVisit,
  mainCourse,
  openCourses,
  visitDeclined,
  visitDeclinedHint,
  visitDeclinedOf,
  withCourseOverview,
  withVisitDeclined,
} from './connection.js'

const VISIT = 'visita presencial na unidade'

const customer = (text: string) => ({ direction: 'inbound', authorType: 'contact', text })
const agent = (text: string, handoff = false) => ({
  direction: 'outbound',
  authorType: 'agent',
  text,
  handoff,
})

// a fictitious lead, one question at a time
const opening = [
  customer('boa noite'),
  agent('Boa noite! Sou o agente da escola. O que te trouxe por aqui?'),
  customer('quero falar melhor em público'),
  agent('Falar em público se desenvolve com prática. Com o que você trabalha hoje?'),
  customer('sou analista'),
]
const third = [
  ...opening,
  agent('Entendi. O que mais pesa nas suas apresentações: a insegurança ou prender a atenção?'),
  customer('a insegurança'),
]
const INVITE =
  'Entendi: você quer apresentar com segurança. Que tal uma visita aqui na escola? Tenho terça às 10h ou quarta às 19h.'

const hint = (recent: Parameters<typeof connectionState>[0], over = {}) =>
  connectionHint({
    state: connectionState(recent, VISIT),
    visitLabel: VISIT,
    hasAppointment: false,
    direct: false,
    hasSlots: true,
    ...over,
  })

describe('the connection questions', () => {
  it('counts the questions the agent asked, not the messages', () => {
    expect(connectionState(opening, VISIT).questions).toBe(2)
    expect(connectionState(third, VISIT).questions).toBe(3)
    // a consultant typing, or the message that announced a hand-off, is not the agent discovering
    const withOthers = [
      ...opening,
      { direction: 'outbound', authorType: 'user', text: 'Oi, tudo bem por aí?' },
      agent('Vou te passar para um consultor, pode ser?', true),
    ]
    expect(connectionState(withOthers, VISIT).questions).toBe(2)
  })

  it('says nothing while the conversation is young', () => {
    expect(hint(opening.slice(0, 3))).toBeNull()
  })

  it('allows one last question at the limit', () => {
    const h = hint(opening)!
    expect(h).toContain('é a última')
    expect(h).toContain(VISIT)
  })

  it('stops the questions at three and sends the invitation with two times', () => {
    expect(MAX_CONNECTION_QUESTIONS).toBe(3)
    const h = hint(third)!
    expect(h).toContain('CONEXÃO FEITA')
    expect(h).toContain('NÃO faça outra pergunta de diagnóstico')
    expect(h).toContain(`convide para a ${VISIT} presencial`)
    expect(h).toContain('2 horários concretos')
  })

  it('asks for the best day when there is no time to offer', () => {
    const h = hint(third, { hasSlots: false })!
    expect(h).toContain('melhor dia e período')
    expect(h).not.toContain('2 horários concretos')
  })

  it('answers what the customer asked first, still without another diagnosis question', () => {
    const h = hint(third, { direct: true })!
    expect(h).toContain('NÃO faça outra pergunta de diagnóstico')
    expect(h).toContain('Responda ao que a pessoa pediu agora')
    expect(h).not.toContain('convide')
    // at the limit, a direct request is simply answered
    expect(hint(opening, { direct: true })).toBeNull()
  })

  it('is over once the agent invited, presented a value or booked the visit', () => {
    expect(hint([...third, agent(INVITE), customer('pode ser terça')])).toBeNull()
    expect(
      hint([...third, agent('O investimento é R$ 9.000,00. Faz sentido?'), customer('hm')]),
    ).toBeNull()
    expect(hint(third, { hasAppointment: true })).toBeNull()
  })
})

describe('the invitation to the visit', () => {
  it('recognises an invitation by the visit and the time it brings', () => {
    expect(invitesToVisit(INVITE)).toBe(true)
    expect(invitesToVisit('Posso reservar um horário pra você conhecer a unidade?')).toBe(true)
    expect(invitesToVisit('Que tal a consultoria de oratória? Tenho amanhã às 14:30.', VISIT)).toBe(
      true,
    )
  })

  it('does not take a course presentation or a plain question for one', () => {
    expect(invitesToVisit('O curso é presencial, com turmas de segunda a quinta às 19h.')).toBe(
      false,
    )
    expect(invitesToVisit('Você já fez alguma visita a uma escola de oratória?')).toBe(false)
    expect(invitesToVisit('Qual horário você costuma estudar?')).toBe(false)
  })

  it('knows when the customer is answering the invitation', () => {
    expect(connectionState([...third, agent(INVITE), customer('não posso')], VISIT).pending).toBe(
      true,
    )
    // the course presented afterwards is no longer the invitation
    const after = [
      ...third,
      agent(INVITE),
      customer('não posso'),
      agent('Sem problema, te explico por aqui: o curso tem turmas às 19h. Faz sentido?'),
      customer('acho que não'),
    ]
    const state = connectionState(after, VISIT)
    expect(state.invited).toBe(true)
    expect(state.pending).toBe(false)
  })
})

describe('plan B: the visit was not accepted', () => {
  const pending = connectionState([...third, agent(INVITE), customer('agora não dá')], VISIT)

  it('takes a refusal or a delay of the invitation just made', () => {
    expect(visitDeclined({ state: pending, resisting: true, hasAppointment: false })).toBe(true)
  })

  it('does not take a question, an accepted visit or a later objection for it', () => {
    expect(visitDeclined({ state: pending, resisting: false, hasAppointment: false })).toBe(false)
    expect(visitDeclined({ state: pending, resisting: true, hasAppointment: true })).toBe(false)
    const noInvitation = connectionState(third, VISIT)
    expect(visitDeclined({ state: noInvitation, resisting: true, hasAppointment: false })).toBe(
      false,
    )
    // once a value is on the table, resistance is about the value
    const quoted = connectionState(
      [agent('O investimento é R$ 9.000,00.'), customer('caro'), agent(INVITE), customer('não')],
      VISIT,
    )
    expect(visitDeclined({ state: quoted, resisting: true, hasAppointment: false })).toBe(false)
  })

  it('marks the turn so that it stays out of the objection count', () => {
    const c = {
      intent: 'objection',
      signals: ['time_objection'],
    } as unknown as Classification
    expect(isObjection(c)).toBe(true)
    const marked = withVisitDeclined(c, true)
    expect(marked.signals).toContain(VISIT_DECLINED)
    expect(visitDeclinedOf(marked)).toBe(true)
    expect(isObjection(marked)).toBe(false)
    // and clears a mark the classifier may have carried over
    expect(visitDeclinedOf(withVisitDeclined(marked, false))).toBe(false)
  })

  it('presents the main course instead of insisting', () => {
    const h = visitDeclinedHint(VISIT, { name: 'Academy' })
    expect(h).toContain('VISITA NÃO ACEITA')
    expect(h).toContain('não insista na visita')
    expect(h).toContain('o curso principal, Academy,')
    expect(h).toContain('Não cite valor nesta mensagem')
    expect(visitDeclinedHint(VISIT, null)).toContain('o curso principal do <catalog>')
  })

  it('takes Academy for the main course, or the first course there is', () => {
    const p = (slug: string, category: string) => ({ slug, category })
    expect(mainCourse([p('master', 'course'), p('academy', 'course')])?.slug).toBe('academy')
    expect(mainCourse([p('incompany', 'incompany'), p('master', 'course')])?.slug).toBe('master')
    expect(mainCourse([p('incompany', 'incompany')])?.slug).toBe('incompany')
    expect(mainCourse([])).toBeNull()
  })
})

describe('SDR: the visit was not accepted, the courses are presented', () => {
  const invited = [...third, agent(INVITE)]
  const due = (text: string, over: Partial<Parameters<typeof courseOverviewDue>[0]> = {}) =>
    courseOverviewDue({
      recent: [...invited, customer(text)],
      visitLabel: VISIT,
      text,
      classification: { intent: 'info_request', signals: [] },
      resisting: false,
      hasAppointment: false,
      presented: false,
      ...over,
    })
  const course = (slug: string, over: Record<string, unknown> = {}) => ({
    slug,
    name: slug.charAt(0).toUpperCase() + slug.slice(1),
    category: 'course',
    audience: 'b2c',
    shortDescription: `Sobre ${slug}` as string | null,
    durationText: null as string | null,
    format: null as string | null,
    benefits: [] as string[],
    offers: [{}] as unknown[],
    ...over,
  })

  it('knows when the customer is answering an offer of times', () => {
    expect(awaitingVisitAnswer(invited, VISIT)).toBe(true)
    // times offered without the word "visita" are still the invitation
    expect(
      awaitingVisitAnswer([agent('Consigo hoje às 15:20 ou às 16:00, qual fica melhor?')]),
    ).toBe(true)
    expect(awaitingVisitAnswer(third, VISIT)).toBe(false)
    // a consultant typing, or the message that announced a hand-off, is not the agent inviting
    const consultant = { direction: 'outbound', authorType: 'user', text: 'Consigo às 15:00.' }
    expect(awaitingVisitAnswer([...invited, consultant], VISIT)).toBe(false)
    expect(awaitingVisitAnswer([agent('Um consultor te chama às 15:00.', true)])).toBe(false)
  })

  it('takes a refusal, a delay, or asking for values and information instead of a time', () => {
    const later = { intent: 'objection', signals: ['later'] }
    expect(due('agora não dá', { resisting: true, classification: later })).toBe(true)
    const price = { intent: 'price_request', signals: [] }
    expect(due('poderia me passar quanto fica?', { classification: price })).toBe(true)
    expect(due('me manda as informações por aqui')).toBe(true)
    expect(due('quais cursos vocês têm?')).toBe(true)
    expect(due('poderia me informar os valores')).toBe(true)
  })

  it('leaves alone who accepts, asks the way, or was not invited', () => {
    expect(due('pode ser terça')).toBe(false)
    expect(due('onde fica? me manda informações de como chegar')).toBe(false)
    const booking = { intent: 'booking_request', signals: [] }
    expect(due('quero marcar, qual o valor?', { classification: booking })).toBe(false)
    const company = { intent: 'b2b_inquiry', signals: [] }
    expect(due('me manda informações para a minha equipe', { classification: company })).toBe(false)
    expect(due('poderia me informar os valores', { recent: [...third, customer('oi')] })).toBe(
      false,
    )
  })

  it('happens once in a conversation, and not with the visit booked', () => {
    expect(due('agora não dá', { resisting: true, presented: true })).toBe(false)
    expect(due('agora não dá', { resisting: true, hasAppointment: true })).toBe(false)
  })

  it('marks the turn, which is still an attempt when it answers an objection', () => {
    const asked = { intent: 'info_request', signals: [] } as unknown as Classification
    const marked = withCourseOverview(asked, true)
    expect(marked.signals).toContain(COURSE_OVERVIEW)
    expect(courseOverviewOf(marked)).toBe(true)
    expect(courseOverviewOf(withCourseOverview(marked, false))).toBe(false)
    // unlike the closer's plan B, the mark does not take the objection out of the count
    const objection = { intent: 'objection', signals: ['later'] } as unknown as Classification
    expect(isObjection(withCourseOverview(objection, true))).toBe(true)
  })

  it('presents the courses with enrollment open, the main one first', () => {
    const catalog = [
      course('intensivox', { category: 'immersion' }),
      course('incompany', { category: 'incompany', audience: 'b2b' }),
      course('master'),
      course('voxtime', { offers: [] }),
      course('academy'),
    ]
    expect(openCourses(catalog).map((p) => p.slug)).toEqual(['academy', 'intensivox', 'master'])
    // no offer registered anywhere: every course for people is presented
    const noOffers = catalog.map((p) => ({ ...p, offers: [] as unknown[] }))
    expect(openCourses(noOffers).map((p) => p.slug)).toEqual([
      'academy',
      'intensivox',
      'master',
      'voxtime',
    ])
  })

  it('knows when the courses were already presented, by the agent or by a consultant', () => {
    const names = ['Academy', 'Master', 'Intensivox']
    const byHand = {
      direction: 'outbound',
      authorType: 'user',
      text: '🎓 ACADEMY | Formação completa\n🔥 MASTER | Formação acelerada',
    }
    expect(coursesPresented([...invited, byHand], names)).toBe(true)
    expect(coursesPresented([agent('O Academy é o nosso curso mais completo.')], names)).toBe(false)
    expect(coursesPresented([customer('academy ou master?')], names)).toBe(false)
    expect(coursesPresented([byHand], ['Academy'])).toBe(false)
  })

  it('asks for the reply the consultant writes: a block per course, no value, one question', () => {
    const h = courseOverviewHint(VISIT, [
      course('academy', {
        shortDescription: 'Formação completa de comunicação',
        durationText: '90 horas, 30 aulas práticas',
        format: '4 mentorias individuais',
        benefits: ['autoconfiança', 'dicção'],
      }),
      course('master'),
    ])
    expect(h).toContain('VISITA NÃO ACEITA: a pessoa não aceitou o convite')
    expect(h).toContain('não insista na visita')
    expect(h).toContain(
      '- Academy: Formação completa de comunicação | Carga e duração: 90 horas, 30 aulas práticas | Formato: 4 mentorias individuais | Desenvolve: autoconfiança, dicção',
    )
    expect(h).toContain('- Master: Sobre master\n')
    expect(h).toContain('Não cite valor, parcela nem desconto')
    expect(h).toContain('Qual das modalidades faz mais sentido para o seu momento atual?')
    expect(h).toContain(`até ${COURSE_OVERVIEW_MAX_CHARS} caracteres`)
    expect(courseOverviewHint(VISIT, [])).toContain('use os cursos do <catalog>')
  })
})
