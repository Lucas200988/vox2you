import { describe, expect, it } from 'vitest'
import {
  claimsPaymentLink,
  isSafePaymentUrl,
  offerAmount,
  paymentLinkText,
  productsNamedIn,
  resolveEnrollment,
} from './enrollment.js'
import type { AgentCatalog, AgentCatalogProduct } from '../catalog/product-service.js'

type Offer = AgentCatalogProduct['offers'][number]

const offer = (over: Partial<Offer>): Offer => ({
  id: 'o',
  name: 'Regular',
  tier: 'standard',
  listPrice: 4000,
  promoPrice: null,
  installmentsMax: 12,
  installmentValue: 333.33,
  conditions: null,
  paymentMethods: [],
  maxDiscountPct: 0,
  discountRequiresApproval: true,
  validTo: null,
  paymentUrl: 'https://pay.example.com/academy',
  display: 'R$ 4.000,00 ou 12x de R$ 333,33',
  ...over,
})

const product = (over: Partial<AgentCatalogProduct>): AgentCatalogProduct => ({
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
  offers: [offer({})],
  classes: [
    {
      id: 'c1',
      name: 'Terça à noite',
      startsOn: '2027-02-02',
      weekdays: ['tue'],
      startTime: '19:00',
      endTime: '22:00',
      period: 'evening',
      seatsLeft: 6,
      status: 'open',
    },
  ],
  ...over,
})

const catalog: AgentCatalog = [
  product({}),
  product({
    id: 'p2',
    slug: 'master',
    name: 'Master',
    offers: [
      offer({
        id: 'o2',
        name: 'À vista',
        listPrice: 6000,
        promoPrice: 5400,
        paymentUrl: 'https://pay.example.com/master-avista',
      }),
      offer({
        id: 'o3',
        name: 'Parcelado',
        listPrice: 6000,
        paymentUrl: 'https://pay.example.com/master-12x',
      }),
    ],
    classes: [],
  }),
  product({
    id: 'p3',
    slug: 'intensivox',
    name: 'Intensivox',
    offers: [offer({ paymentUrl: null })],
    classes: [],
  }),
  product({ id: 'p4', slug: 'incompany', name: 'In Company', offers: [], classes: [] }),
]

describe('isSafePaymentUrl', () => {
  it('accepts only a real https page', () => {
    expect(isSafePaymentUrl('https://pay.example.com/academy')).toBe(true)
    for (const url of [
      null,
      '',
      'http://pay.example.com/academy',
      'https://pay.mock.local/x',
      'https://localhost/pay',
      'https://checkout.test/x',
      'https://192.168.0.10/pay',
      'https://intranet/pay',
      'pay.example.com/academy',
      'javascript:alert(1)',
    ])
      expect(isSafePaymentUrl(url), String(url)).toBe(false)
  })
})

describe('offerAmount', () => {
  it('uses the promotional price only when it is lower', () => {
    expect(offerAmount({ listPrice: 6000, promoPrice: 5400 })).toBe(5400)
    expect(offerAmount({ listPrice: 6000, promoPrice: null })).toBe(6000)
    expect(offerAmount({ listPrice: 6000, promoPrice: 6500 })).toBe(6000)
  })
})

describe('resolveEnrollment', () => {
  it('resolves the course, its only offer and the chosen class', () => {
    const r = resolveEnrollment(catalog, { productSlug: 'Academy', className: 'terça' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.product.slug).toBe('academy')
    expect(r.url).toBe('https://pay.example.com/academy')
    expect(r.amount).toBe(4000)
    expect(r.klass?.name).toBe('Terça à noite')
  })
  it('picks the named offer when the course has more than one', () => {
    const r = resolveEnrollment(catalog, { productSlug: 'master', offerName: 'a vista' })
    expect(r.ok && r.url).toBe('https://pay.example.com/master-avista')
    expect(r.ok && r.amount).toBe(5400)
  })
  it('never guesses between offers', () => {
    expect(resolveEnrollment(catalog, { productSlug: 'master' })).toMatchObject({
      ok: false,
      code: 'ambiguous_offer',
    })
    expect(
      resolveEnrollment(catalog, { productSlug: 'master', offerName: 'boleto' }),
    ).toMatchObject({ ok: false, code: 'ambiguous_offer' })
  })
  it('goes by the price table the customer last heard when no offer is named', () => {
    const tiered: AgentCatalog = [
      product({
        offers: [
          offer({ id: 't1', name: 'Tabela cheia', listPrice: 9000 }),
          offer({
            id: 't2',
            name: 'Subsídio 1',
            tier: 'referral',
            listPrice: 7000,
            paymentUrl: 'https://pay.example.com/academy-s1',
          }),
        ],
      }),
    ]
    const heard = resolveEnrollment(tiered, { productSlug: 'academy' }, () => 'referral')
    expect(heard.ok && heard.amount).toBe(7000)
    expect(heard.ok && heard.url).toBe('https://pay.example.com/academy-s1')
    const full = resolveEnrollment(tiered, { productSlug: 'academy' }, () => 'standard')
    expect(full.ok && full.amount).toBe(9000)
    // the offer the agent names still wins
    const named = resolveEnrollment(
      tiered,
      { productSlug: 'academy', offerName: 'tabela cheia' },
      () => 'referral',
    )
    expect(named.ok && named.amount).toBe(9000)
    // without the table, two offers stay a question
    expect(resolveEnrollment(tiered, { productSlug: 'academy' })).toMatchObject({
      ok: false,
      code: 'ambiguous_offer',
    })
  })
  it('reports what is missing instead of inventing it', () => {
    expect(resolveEnrollment(catalog, { productSlug: 'kids' })).toMatchObject({
      ok: false,
      code: 'product_not_found',
    })
    expect(resolveEnrollment(catalog, { productSlug: 'incompany' })).toMatchObject({
      ok: false,
      code: 'no_offer',
    })
    expect(resolveEnrollment(catalog, { productSlug: 'intensivox' })).toMatchObject({
      ok: false,
      code: 'no_link',
    })
    expect(resolveEnrollment(null, { productSlug: 'academy' })).toMatchObject({
      ok: false,
      code: 'product_not_found',
    })
  })
})

describe('paymentLinkText', () => {
  it('shows the course, the class, the amount, the link and the next step', () => {
    const text = paymentLinkText({
      productName: 'Academy',
      offerDisplay: 'R$ 4.000,00 ou 12x de R$ 333,33',
      url: 'https://pay.example.com/academy',
      className: 'Terça à noite',
    })
    expect(text).toBe(
      [
        '*Matrícula VOX: Academy*\nTurma: Terça à noite\nInvestimento: R$ 4.000,00 ou 12x de R$ 333,33',
        'Link para garantir a sua vaga:\nhttps://pay.example.com/academy',
        'Assim que concluir, me manda o comprovante por aqui: nossa equipe confirma a sua vaga e já te passa os próximos passos.',
      ].join('\n\n'),
    )
  })
  it("uses the unit's own payment instructions and skips the class when none was chosen", () => {
    const text = paymentLinkText({
      productName: 'Master',
      offerDisplay: 'R$ 5.400,00 à vista',
      url: 'https://pay.example.com/master-avista',
      instructions: 'Pagou? Me avisa que eu aviso a secretaria.',
    })
    expect(text).not.toContain('Turma:')
    expect(text.endsWith('Pagou? Me avisa que eu aviso a secretaria.')).toBe(true)
  })
})

describe('claimsPaymentLink', () => {
  it('sees a link announced as sent', () => {
    for (const reply of [
      'Que alegria, Lucas! Segue o link para garantir a sua vaga.',
      'Perfeito! Vou te enviar o link de pagamento agora.',
      'Prontinho, te enviei o link aqui embaixo 😊',
      'Maravilha! O link está logo abaixo.',
      'Estou mandando o link da matrícula.',
    ])
      expect(claimsPaymentLink(reply), reply).toBe(true)
  })
  it('does not take an offer or a question for a sent link', () => {
    for (const reply of [
      'Posso te enviar o link para garantir a sua vaga?',
      'Prefere garantir a sua vaga no pix ou no cartão?',
      'Quando você decidir, é só me avisar que a matrícula é rapidinha.',
      'O pagamento é feito por um link seguro, direto no seu celular.',
    ])
      expect(claimsPaymentLink(reply), reply).toBe(false)
  })
})

describe('productsNamedIn', () => {
  it('finds the courses a reply names', () => {
    expect(productsNamedIn('Seja bem-vindo ao Academy!', catalog).map((p) => p.slug)).toEqual([
      'academy',
    ])
    expect(productsNamedIn('Academy ou Master, qual combina mais?', catalog)).toHaveLength(2)
    expect(productsNamedIn('Seja bem-vindo!', catalog)).toEqual([])
  })
})
