import { ProductService, systemContext } from '@vox/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * Closer mode with three price tables for a course: the agent starts from the full price, gets the
 * referral table only when the customer resists it, the last table (in cash) only when they still
 * do, and the enrollment goes out at the table the customer last heard.
 */
describe.skipIf(!RUN)('closer: price tables open one at a time', () => {
  let env: TestEnv
  let productId: string
  let slug: string
  // letters only, and none that could spell a word the keyword classifier of the tests reacts to
  const LETTERS = 'jkqwxz'
  const suffix = Array.from(
    { length: 6 },
    () => LETTERS[Math.floor(Math.random() * LETTERS.length)],
  ).join('')
  const name = `Escada ${suffix}`

  const say = (reply: string, actions: unknown[] = []) =>
    env.llm.enqueue({ reply, actions, usedSources: [], confidence: 0.9 }, 'generate')
  /** Everything the model was given for the latest reply */
  const lastPrompt = () => {
    const call = env.llm.calls.filter((c) => c.task === 'generate').at(-1)!
    return [
      call.systemPrefix ?? '',
      call.system ?? '',
      ...call.messages.map((m) => m.content),
    ].join('\n')
  }

  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'closer')
    const ctx = systemContext(env.seed.tenantId, 'test')
    const products = new ProductService(env.db)
    const product = await products.create(ctx, {
      name,
      category: 'course',
      unitId: env.seed.unitId,
      status: 'active',
      shortDescription: 'Curso de oratória para falar em público com segurança.',
    })
    productId = product.id
    slug = product.slug
    const table = [
      { tier: 'standard', name: 'Tabela cheia', listPrice: 9000, installmentValue: 750 },
      { tier: 'referral', name: 'Subsídio 1', listPrice: 7000, installmentValue: 584 },
      { tier: 'last_resort', name: 'Subsídio 2', listPrice: 6000, installmentValue: 500 },
    ]
    for (const o of table)
      await products.createOffer(ctx, productId, {
        ...o,
        unitId: env.seed.unitId,
        installmentsMax: 12,
        conditions: o.tier === 'referral' ? 'mediante 5 indicações' : null,
        paymentMethods: ['pix', 'card'],
        paymentUrl: `https://pay.example.com/escada-${o.tier}`,
        status: 'active',
      })
  })
  afterAll(async () => {
    // out of the catalog of the test files that run after this one
    if (productId)
      await env.db.product.update({ where: { id: productId }, data: { status: 'inactive' } })
    await env?.db.$disconnect()
  })

  it('walks the tables in order and enrolls at the one the customer accepted', async () => {
    const phone = randomPhone()

    // 1. the full price is all the model has
    say(`O investimento no ${name} é R$ 9.000,00 ou 12x de R$ 750,00. Faz sentido pra você?`)
    const price = await inbound(env, phone, `qual o investimento do ${name}?`)
    expect(price.run?.decision).toBe('reply')
    expect(lastPrompt()).toContain('9.000,00')
    expect(lastPrompt()).not.toContain('7.000,00')
    expect(lastPrompt()).not.toContain('6.000,00')

    // 2. "tá caro": first the budget range, still no other table
    say('Entendi! Qual faixa de investimento você tem em mente?')
    const expensive = await inbound(env, phone, 'nossa, tá caro')
    expect(expensive.run?.decision).toBe('reply')
    expect(lastPrompt()).not.toContain('CONDIÇÃO LIBERADA AGORA')
    expect(lastPrompt()).not.toContain('7.000,00')

    // 3. the customer tells the budget: the referral table opens, as a trade
    say(
      'Como somos franquia, não trabalhamos com desconto, mas a unidade subsidia quem indica: com 5 indicações o investimento fica em R$ 7.000,00. Consegue me passar as indicações?',
    )
    const budget = await inbound(env, phone, 'consigo uns 7 mil')
    expect(budget.run?.decision).toBe('reply')
    expect(lastPrompt()).toContain('CONDIÇÃO LIBERADA AGORA (subsídio por indicação)')
    expect(lastPrompt()).toContain('7.000,00')
    expect(lastPrompt()).not.toContain('6.000,00')

    // 4. still expensive, and nothing else in the way: the last table, in cash
    say(
      'Entendo. O limite que a unidade consegue é R$ 6.000,00 à vista no Pix. Posso te enviar o link?',
    )
    const still = await inbound(env, phone, 'ainda tá caro pra mim')
    expect(still.run?.decision).toBe('reply')
    expect(lastPrompt()).toContain('ÚLTIMA CONDIÇÃO LIBERADA AGORA')
    expect(lastPrompt()).toContain('à vista no Pix')
    // its installments stay closed: the model gets the amount in cash only
    expect(lastPrompt()).not.toMatch(/12x de R\$\s500,00/)

    // 5. the customer closes: the link and the deal carry the last table, with no offer named
    say('Que alegria ter você com a gente!', [{ type: 'send_payment_link', productSlug: slug }])
    const closed = await inbound(env, phone, 'fechado, quero me matricular')
    expect(closed.run?.reply ?? '').toContain('https://pay.example.com/escada-last_resort')
    expect(closed.run?.reply ?? '').toContain('à vista no Pix')
    const deal = await env.db.deal.findFirst({ where: { leadId: closed.leadId, productId } })
    expect(Number(deal?.amount)).toBe(6000)
  })

  it('blocks a table the conversation has not opened', async () => {
    const phone = randomPhone()
    say(`O ${name} sai por R$ 6.000,00.`)
    say('Fica R$ 6.000,00 mesmo.')
    const res = await inbound(env, phone, `qual o investimento do ${name}?`)
    expect(res.run?.decision).toBe('blocked')
    expect(res.run?.validation?.issues.some((i) => i.code === 'unsupported_price')).toBe(true)
    expect(res.run?.reply ?? '').not.toContain('6.000,00')
  })
})
