import { describe, expect, it } from 'vitest'
import { formatBrl, type OfferTier } from '@vox/shared'
import type { AgentCatalog, AgentCatalogProduct } from '../catalog/product-service.js'
import { BUDGET_CHECK, BUDGET_FIT } from './budget.js'
import {
  acceptedTier,
  hasPriceTiers,
  onlyPriceInTheWay,
  openCatalog,
  quotedTiers,
  resistsPrice,
  standardCatalog,
  tablesAhead,
  tierAccess,
  tierHints,
} from './price-tiers.js'
import { AgentTools } from './tools/index.js'

type Offer = AgentCatalogProduct['offers'][number]

const offer = (tier: OfferTier, name: string, listPrice: number, installment: number): Offer => ({
  id: `${name}-${listPrice}`,
  name,
  tier,
  listPrice,
  promoPrice: null,
  installmentsMax: 12,
  installmentValue: installment,
  conditions: null,
  paymentMethods: [],
  maxDiscountPct: 0,
  discountRequiresApproval: true,
  validTo: null,
  paymentUrl: `https://pay.example.com/${tier}`,
  display: `R$ ${listPrice.toLocaleString('pt-BR')},00 ou 12x de R$ ${installment.toLocaleString('pt-BR')},00`,
})

const product = (id: string, name: string, offers: Offer[]): AgentCatalogProduct => ({
  id,
  slug: name.toLowerCase(),
  name,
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
  offers,
  classes: [],
})

// three tables for the long course, two for the short one, a single price for the workshop
const catalog: AgentCatalog = [
  product('p1', 'Academy', [
    offer('standard', 'Tabela cheia', 9000, 750),
    offer('referral', 'Subsídio 1', 7000, 584),
    offer('last_resort', 'Subsídio 2', 6000, 500),
  ]),
  product('p2', 'Intensivo', [
    offer('standard', 'Tabela cheia', 2400, 200),
    offer('last_resort', 'Subsídio 2', 1300, 109),
  ]),
  product('p3', 'Oficina', [offer('standard', 'Tabela cheia', 400, 34)]),
]

const FULL = 'O investimento no Academy é R$ 9.000,00 ou 12x de R$ 750,00.'
const REFERRAL = 'Com as indicações, o Academy fica em R$ 7.000,00.'
const objection = { intent: 'objection', signals: ['price_objection'] }
const access = (sent: string[], text: string, attempt = 1, c: unknown = objection) =>
  tierAccess({
    catalog,
    sentTexts: sent,
    text,
    classification: c as { intent?: unknown; signals?: unknown },
    attempt,
    limit: 3,
  })
const names = (c: AgentCatalog, id: string) => c.find((p) => p.id === id)!.offers.map((o) => o.name)

describe('price tables in the catalog', () => {
  it('knows when a unit has more than the full price', () => {
    expect(hasPriceTiers(catalog)).toBe(true)
    expect(hasPriceTiers(standardCatalog(catalog))).toBe(false)
    expect(hasPriceTiers(null)).toBe(false)
  })

  it('shows the model the full price only, and a consultant every table with its rule', () => {
    const forModel = AgentTools.renderCatalog(catalog)
    expect(forModel).toContain('R$ 9.000,00')
    expect(forModel).not.toContain('7.000')
    expect(forModel).not.toContain('6.000')
    expect(forModel).not.toContain('Subsídio')
    const forConsultant = AgentTools.renderCatalog(catalog, { allTiers: true })
    expect(forConsultant).toContain('Subsídio 1 [subsídio por indicação')
    expect(forConsultant).toContain('Subsídio 2 [última condição')
    expect(forConsultant).toContain('R$ 6.000,00')
  })
})

describe('quotedTiers', () => {
  it('finds the tables the customer already heard, by amount or installment', () => {
    expect([...quotedTiers([FULL], catalog).get('p1')!]).toEqual(['standard'])
    expect([...quotedTiers(['fica 12x de R$ 584,00'], catalog).get('p1')!]).toEqual(['referral'])
    expect(quotedTiers(['Oi! Tudo bem?'], catalog).size).toBe(0)
  })

  it('reads an amount a consultant typed without "R$"', () => {
    expect([...quotedTiers(['consigo fazer por 6.000 pra você'], catalog).get('p1')!]).toEqual([
      'last_resort',
    ])
  })

  it('does not take a street number, a year or a date for an amount', () => {
    const texts = [
      'Estamos na Avenida Central, 1300, sala 2400',
      'Turma de 2027, início 01.02.2027',
    ]
    expect(quotedTiers(texts, catalog).size).toBe(0)
  })
})

describe('resistsPrice', () => {
  it.each([
    'nossa, tá caro',
    'achei muito puxado pra mim',
    'tem desconto?',
    'consegue melhorar o valor?',
    'não cabe no meu orçamento',
    'o valor ficou alto',
    'tem alguma condição especial?',
  ])('reads "%s" as resistance to the amount', (text) => {
    expect(resistsPrice(text, null)).toBe(true)
  })

  it.each(['cara, adorei!', 'quero me matricular', 'qual o valor?', 'pode ser à noite?'])(
    'does not read "%s" as resistance',
    (text) => {
      expect(resistsPrice(text, null)).toBe(false)
    },
  )

  it('follows the classifier, and stays out of the budget conversation', () => {
    expect(resistsPrice('hmm', objection)).toBe(true)
    expect(resistsPrice('tem algo mais em conta?', { signals: [BUDGET_CHECK] })).toBe(false)
    expect(resistsPrice('uns 7 mil', { signals: [BUDGET_FIT] })).toBe(true)
  })

  it('tells when the amount is the only reason given', () => {
    expect(onlyPriceInTheWay('não consigo esse valor', objection)).toBe(true)
    expect(onlyPriceInTheWay('tá caro, vou pensar', objection)).toBe(false)
    expect(onlyPriceInTheWay('tá caro', { signals: ['price_objection', 'spouse_decision'] })).toBe(
      false,
    )
  })
})

describe('tierAccess', () => {
  it('opens nothing before the customer has heard the full price', () => {
    const a = access([], 'deve ser caro, né?')
    expect(a.unlocked.size).toBe(0)
    expect(names(openCatalog(catalog, a), 'p1')).toEqual(['Tabela cheia'])
  })

  it('opens the referral table when the customer resists the full price, for that course only', () => {
    const a = access([FULL], 'nossa, tá caro')
    expect([...a.unlocked]).toEqual([['p1', 'referral']])
    expect(names(openCatalog(catalog, a), 'p1')).toEqual(['Tabela cheia', 'Subsídio 1'])
    expect(names(openCatalog(catalog, a), 'p2')).toEqual(['Tabela cheia'])
  })

  it('answers the first "caro" with the value: the referral table waits for the second', () => {
    const first = tierAccess({
      catalog,
      sentTexts: [FULL],
      text: 'muito caro, como funciona o curso?',
      classification: objection,
      attempt: 1,
      limit: 3,
      valueDefended: false,
    })
    expect(first.unlocked.size).toBe(0)
    expect(names(openCatalog(catalog, first), 'p1')).toEqual(['Tabela cheia'])
    expect(tierHints(catalog, first)).toEqual([])
    const second = tierAccess({
      catalog,
      sentTexts: [FULL],
      text: 'ainda acho caro',
      classification: objection,
      attempt: 2,
      limit: 3,
      valueDefended: true,
    })
    expect([...second.unlocked]).toEqual([['p1', 'referral']])
    // a customer who says how much they can pay gets what fits right away
    const budget = tierAccess({
      catalog,
      sentTexts: [FULL],
      text: 'consigo uns 7 mil',
      classification: { intent: 'price_request', signals: [BUDGET_FIT] },
      attempt: 1,
      limit: 3,
      valueDefended: false,
    })
    expect([...budget.unlocked]).toEqual([['p1', 'referral']])
    // and a course without a referral table still goes to its last table
    const short = tierAccess({
      catalog,
      sentTexts: ['O Intensivo é R$ 2.400,00 ou 12x de R$ 200,00.'],
      text: 'tá caro',
      classification: objection,
      attempt: 1,
      limit: 3,
      valueDefended: false,
    })
    expect([...short.unlocked]).toEqual([['p2', 'last_resort']])
  })

  it('opens the referral table when the customer tells a budget after hearing the full price', () => {
    const a = access([FULL], 'consigo uns 7 mil', 1, {
      intent: 'price_request',
      signals: [BUDGET_FIT],
    })
    expect([...a.unlocked]).toEqual([['p1', 'referral']])
    // and the budget conversation never opens the last table
    const later = access([FULL, REFERRAL], 'consigo uns 6 mil', 3, { signals: [BUDGET_FIT] })
    expect(later.unlocked.size).toBe(0)
  })

  it('opens nothing without resistance, and keeps what was presented on the table', () => {
    const a = access([FULL, REFERRAL], 'e como funciona o pagamento?', 2, {
      intent: 'info_request',
    })
    expect(a.unlocked.size).toBe(0)
    expect(names(openCatalog(catalog, a), 'p1')).toEqual(['Tabela cheia', 'Subsídio 1'])
  })

  it('opens the last table when the customer still resists, for payment in cash only', () => {
    const a = access([FULL, REFERRAL], 'ainda fica pesado pra mim', 2)
    expect([...a.unlocked]).toEqual([['p1', 'last_resort']])
    expect(a.cashOnly.has('p1')).toBe(true)
    const last = openCatalog(catalog, a)
      .find((p) => p.id === 'p1')!
      .offers.find((o) => o.tier === 'last_resort')!
    expect(last.display).toBe(`${formatBrl(6000)} à vista no Pix`)
    expect(last.installmentValue).toBeNull()
  })

  it('opens the last table with its installments on the last attempt', () => {
    const a = access([FULL, REFERRAL], 'não consigo esse valor', 3)
    expect([...a.unlocked]).toEqual([['p1', 'last_resort']])
    expect(a.cashOnly.size).toBe(0)
    const last = openCatalog(catalog, a)
      .find((p) => p.id === 'p1')!
      .offers.find((o) => o.tier === 'last_resort')!
    expect(last.installmentValue).toBe(500)
  })

  it('keeps the installments of the last table as the last strategy', () => {
    const heard = [FULL, REFERRAL, `Consigo chegar em ${formatBrl(6000)} à vista no Pix.`]
    const second = access(heard, 'à vista não consigo esse valor', 2)
    expect(second.cashOnly.has('p1')).toBe(true)
    expect(second.extended.size).toBe(0)
    const third = access(heard, 'à vista não consigo esse valor', 3)
    expect(third.extended.has('p1')).toBe(true)
    expect(third.cashOnly.size).toBe(0)
    // once the installments were presented, they stay
    const after = access([...heard, 'Mantenho em 12x de R$ 500,00.'], 'como eu pago?', 1, null)
    expect(after.cashOnly.size).toBe(0)
    expect(after.extended.size).toBe(0)
  })

  it('does not open the last table while there is another reason in the way', () => {
    expect(access([FULL, REFERRAL], 'tá caro, vou pensar melhor', 3).unlocked.size).toBe(0)
  })

  it('goes one table at a time: the last attempt does not skip the referral table', () => {
    expect([...access([FULL], 'não consigo esse valor', 3).unlocked]).toEqual([['p1', 'referral']])
  })

  it('goes straight to the last table for a course without a referral one', () => {
    const a = access(['O Intensivo é R$ 2.400,00.'], 'tá caro', 1)
    expect([...a.unlocked]).toEqual([['p2', 'last_resort']])
    expect(a.cashOnly.has('p2')).toBe(true)
  })

  it('counts every attempt as the last one when the agent has no limit', () => {
    const a = tierAccess({
      catalog,
      sentTexts: [FULL, REFERRAL],
      text: 'ainda tá caro',
      classification: objection,
      attempt: 1,
      limit: 0,
    })
    expect([...a.unlocked]).toEqual([['p1', 'last_resort']])
    expect(a.cashOnly.size).toBe(0)
  })
})

describe('after a table was presented', () => {
  it('enrolls by the table the customer last heard', () => {
    expect(acceptedTier('p1', access([FULL], 'ok'))).toBeNull()
    expect(acceptedTier('p1', access([FULL, REFERRAL], 'fechado'))).toBe('referral')
    expect(
      acceptedTier('p1', access([FULL, REFERRAL, 'última condição: R$ 6.000,00'], 'fechado')),
    ).toBe('last_resort')
    expect(acceptedTier('p1', null)).toBeNull()
  })

  it('knows while a course still has a table to open', () => {
    expect(tablesAhead(catalog, access([], 'tem desconto?'))).toBe(false)
    expect(tablesAhead(catalog, access([FULL], 'tem desconto?'))).toBe(true)
    expect(
      tablesAhead(catalog, access([FULL, REFERRAL, 'fica em R$ 6.000,00'], 'tem desconto?')),
    ).toBe(false)
    // a single price: nothing to open
    expect(tablesAhead(catalog, access(['A Oficina é R$ 400,00.'], 'tem desconto?'))).toBe(false)
  })
})

describe('tierHints', () => {
  it('says nothing while only the full price is in play', () => {
    expect(tierHints(catalog, access([FULL], 'como funciona?', 1, null))).toEqual([])
  })

  it('hands the referral table as a trade, never as a discount', () => {
    const [hint] = tierHints(catalog, access([FULL], 'tá caro'))
    expect(hint).toContain('CONDIÇÃO LIBERADA AGORA')
    expect(hint).toContain('Academy, oferta "Subsídio 1": R$ 7.000,00')
    expect(hint).toContain('não trabalha com desconto')
    expect(hint).toContain('indicações')
    expect(hint).not.toContain('6.000')
  })

  it('hands the last table for cash first, with what was already presented', () => {
    const hints = tierHints(catalog, access([FULL, REFERRAL], 'ainda fica pesado', 2))
    expect(hints).toHaveLength(2)
    expect(hints[0]).toContain('ÚLTIMA CONDIÇÃO LIBERADA AGORA')
    expect(hints[0]).toContain(`Academy, oferta "Subsídio 2": ${formatBrl(6000)} à vista no Pix`)
    expect(hints[0]).toContain('Não ofereça este valor parcelado')
    expect(hints[0]).not.toContain('500')
    expect(hints[1]).toContain('CONDIÇÕES JÁ APRESENTADAS')
    expect(hints[1]).toContain('Subsídio 1')
  })

  it('hands the installments of the last table only as the last strategy', () => {
    const heard = [FULL, REFERRAL, `Consigo chegar em ${formatBrl(6000)} à vista no Pix.`]
    const before = tierHints(catalog, access(heard, 'à vista não consigo esse valor', 2)).join('\n')
    expect(before).not.toContain('ÚLTIMA ESTRATÉGIA')
    expect(before).not.toContain('12x de R$ 500')
    const last = tierHints(catalog, access(heard, 'à vista não consigo esse valor', 3))
    expect(last[0]).toContain('ÚLTIMA ESTRATÉGIA LIBERADA AGORA')
    expect(last[0]).toContain('12x de R$ 500,00')
  })
})
