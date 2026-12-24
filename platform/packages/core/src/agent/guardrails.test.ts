import { describe, expect, it } from 'vitest'
import { runGuardrails } from './guardrails.js'
import type { MemorySnapshot } from './types.js'
import type { AgentCatalog } from '../catalog/product-service.js'

const memory: MemorySnapshot = {
  contact: {
    id: 'c',
    name: 'Ana',
    firstName: 'Ana',
    phone: null,
    email: null,
    profileType: null,
    source: null,
    city: null,
  },
  lead: null,
  conversation: {
    id: 'x',
    mode: 'ai',
    summary: null,
    lastInboundAt: new Date(),
    channelKind: 'whatsapp',
    channelId: 'ch',
    contactId: 'c',
    unitId: 'u',
    leadId: null,
  },
  recent: [
    {
      id: '1',
      direction: 'outbound',
      authorType: 'agent',
      text: 'Qual período fica melhor pra você?',
      createdAt: new Date(),
    },
  ],
  facts: [{ id: 'f', key: 'preferred_period', value: 'noite', source: 'stated', confidence: 0.9 }],
  inboundCount: 2,
  outboundCount: 1,
  appointmentsCount: 0,
  upcomingAppointment: null,
  consecutiveBlockedRuns: 0,
  objectionAttempts: 0,
  priceAsks: 0,
  priceObjections: 0,
  courseOverviews: 0,
  optedOut: false,
}

const catalog: AgentCatalog = [
  {
    id: 'p',
    slug: 'academy',
    name: 'Academy',
    category: 'course',
    modality: null,
    audience: null,
    shortDescription: null,
    personas: [],
    painsSolved: [],
    benefits: [],
    durationText: null,
    format: null,
    salesArguments: [],
    objectionHandlers: [],
    offers: [
      {
        id: 'o',
        name: 'Regular',
        tier: 'standard',
        listPrice: 3990,
        promoPrice: null,
        installmentsMax: 12,
        installmentValue: 332.5,
        conditions: null,
        paymentMethods: [],
        maxDiscountPct: 10,
        discountRequiresApproval: true,
        validTo: null,
        paymentUrl: null,
        display: 'R$ 3.990,00 ou 12x de R$ 332,50',
      },
    ],
    classes: [
      {
        id: 'cl',
        name: 'Noite',
        startsOn: '2026-10-01',
        weekdays: ['tue'],
        startTime: '19:00',
        endTime: '21:00',
        period: 'evening',
        seatsLeft: 3,
        status: 'open',
      },
    ],
  },
]

const base = {
  catalog,
  knowledge: [],
  slots: null,
  memory,
  maxChars: 600,
  maxQuestions: 1,
  timezone: 'America/Cuiaba',
}

describe('runGuardrails (SDR mode)', () => {
  it('lets the playbook proofs and the visit commitment through', () => {
    for (const reply of [
      'Ótima pergunta! A VOX é a maior escola de oratória e comunicação do Brasil, com mais de 100 mil alunos, e o aluno sobe ao palco de 3 a 4 vezes por aula. Vem conhecer?',
      'Faz todo sentido querer saber! Primeiro fazemos a anamnese da sua comunicação e aí o consultor te explica tudo, inclusive o investimento. A visita não tem custo nem compromisso de matrícula. Qual período fica melhor pra você?',
      'Tirando o valor, faz sentido pra você resolver isso agora?',
    ]) {
      const r = runGuardrails({ ...base, salesMode: 'sdr', reply })
      expect(r.issues.filter((i) => i.severity === 'block')).toEqual([])
    }
  })
  it('blocks any price, installment or discount even when it exists in the catalog', () => {
    const r = runGuardrails({
      ...base,
      salesMode: 'sdr',
      reply: 'O Academy custa R$ 3.990,00 ou 12x de R$ 332,50, com 10% de desconto à vista.',
    })
    const codes = r.issues.map((i) => i.code)
    expect(r.ok).toBe(false)
    expect(codes).toEqual(
      expect.arrayContaining([
        'sdr_price_mention',
        'sdr_installment_mention',
        'sdr_discount_mention',
      ]),
    )
  })
  it('lets a visit invitation through and keeps time validation against slots', () => {
    const slots = [
      {
        start: new Date('2026-09-15T21:00:00.000Z'),
        end: new Date('2026-09-15T22:00:00.000Z'),
        calendarId: 'cal',
      },
    ]
    const r = runGuardrails({
      ...base,
      salesMode: 'sdr',
      slots,
      reply:
        'Faz sentido querer saber. Os valores a gente apresenta na visita, depois de um diagnóstico rápido. Tenho terça às 17:00 livre para você conhecer a unidade. Posso reservar?',
    })
    expect(r.ok).toBe(true)
    expect(r.issues.filter((i) => i.severity === 'block')).toEqual([])
  })
  it('does not apply the SDR rules in closer mode', () => {
    const r = runGuardrails({
      ...base,
      salesMode: 'closer',
      reply: 'O Academy custa R$ 3.990,00 ou 12x de R$ 332,50.',
    })
    expect(r.ok).toBe(true)
  })
})

describe('runGuardrails', () => {
  it('accepts prices and times that exist in the catalog', () => {
    const r = runGuardrails({
      ...base,
      reply: 'O Academy custa R$ 3.990,00 ou 12x de R$ 332,50, com turma às 19:00.',
    })
    expect(r.ok).toBe(true)
    expect(r.issues.filter((i) => i.severity === 'block')).toEqual([])
  })
  it('blocks unsupported prices, times, discounts and guarantees', () => {
    const r = runGuardrails({
      ...base,
      reply:
        'Custa R$ 2.500,00 com 30% de desconto, turma às 20:30, resultado garantido, últimas vagas!',
    })
    const codes = r.issues.map((i) => i.code)
    expect(r.ok).toBe(false)
    expect(codes).toEqual(
      expect.arrayContaining([
        'unsupported_price',
        'unauthorized_discount',
        'unsupported_time',
        'guaranteed_result',
        'false_scarcity',
      ]),
    )
  })
  it('flags repeated and already-answered questions and trims long replies', () => {
    const long = 'Qual período fica melhor pra você? '.repeat(30)
    const r = runGuardrails({ ...base, reply: long })
    const codes = r.issues.map((i) => i.code)
    expect(codes).toContain('repeated_question')
    expect(codes).toContain('asks_known_fact')
    expect(codes).toContain('too_long')
    expect(r.ok).toBe(true)
    expect(r.rewrittenReply!.length).toBeLessThanOrEqual(600)
  })
  it('allows echoing a time the customer mentioned', () => {
    const r = runGuardrails({
      ...base,
      memory: {
        ...memory,
        recent: [
          {
            id: '2',
            direction: 'inbound',
            authorType: 'contact',
            text: 'posso às 15h',
            createdAt: new Date(),
          },
        ],
      },
      reply: 'Perfeito, às 15:00 então.',
    })
    expect(r.ok).toBe(true)
  })
})

describe('runGuardrails (links, seats and course load)', () => {
  const closer = { ...base, salesMode: 'closer' as const }
  const codes = (reply: string, extra: Partial<Parameters<typeof runGuardrails>[0]> = {}) =>
    runGuardrails({ ...closer, ...extra, reply }).issues.map((i) => i.code)

  it('blocks a link the system did not provide', () => {
    const r = runGuardrails({
      ...closer,
      reply: 'Que alegria! Segue o link da matrícula: https://pagamento-vox.com/academy',
    })
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.code)).toContain('unsupported_link')
    expect(codes('Acesse www.voxcuiaba.com.br para ver mais.')).toContain('unsupported_link')
  })
  it('lets through a link the admin wrote or one already in the conversation', () => {
    expect(
      codes('O estacionamento fica aqui: https://maps.app.goo.gl/abc123.', {
        trustedText: 'Estacionamento conveniado: https://maps.app.goo.gl/abc123',
      }),
    ).not.toContain('unsupported_link')
    expect(
      codes('É esse mesmo link que te mandei: https://pay.vox.com.br/academy', {
        memory: {
          ...memory,
          recent: [
            {
              id: '3',
              direction: 'outbound',
              authorType: 'agent',
              text: 'Link para garantir a sua vaga:\nhttps://pay.vox.com.br/academy',
              createdAt: new Date(),
            },
          ],
        },
      }),
    ).not.toContain('unsupported_link')
  })
  it('accepts only the seats left that the catalog shows for a class', () => {
    expect(codes('A turma da noite tem 3 vagas e começa às 19:00.')).not.toContain(
      'unsupported_seats',
    )
    for (const reply of [
      'Corre que só restam 2 vagas nessa turma.',
      'Temos apenas 5 vagas para a turma da noite.',
      'Sobraram 4 vagas, quer garantir a sua?',
    ])
      expect(codes(reply), reply).toContain('unsupported_seats')
    // the customer's own order is not a claim about seats left
    expect(codes('Perfeito, então são 2 vagas: a sua e a da sua esposa.')).not.toContain(
      'unsupported_seats',
    )
  })
  it('does not read a course load as a clock time', () => {
    expect(
      codes('O Intensivox tem 16h de aula em um fim de semana, e o Academy são 3h por semana.'),
    ).not.toContain('unsupported_time')
    expect(codes('A aula começa às 16h.')).toContain('unsupported_time')
  })
})
