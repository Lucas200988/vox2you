import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * What the model reads before a reply comes in two parts. The first holds the unit's material and
 * the fixed rules: it is the same for every lead and every message, so the provider reads it from
 * the prompt cache at a fraction of the price. The second holds the few lines of this message. One
 * value of the lead in the first part would make every message pay for the whole of it again.
 */
describe.skipIf(!RUN)('cached prefix of the reply', () => {
  let env: TestEnv

  const say = (reply: string) =>
    env.llm.enqueue({ reply, actions: [], usedSources: [], confidence: 0.9 }, 'generate')
  const lastCall = () => env.llm.calls.filter((c) => c.task === 'generate').at(-1)!
  /** Provider timestamps have second precision: keeps a customer message after our last reply */
  const aMomentLater = () => new Promise((resolve) => setTimeout(resolve, 1100))

  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'sdr')
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('gives two leads the same first part, and each their own data after it', async () => {
    say('Que bom que você chamou! Aqui a gente desenvolve a comunicação com muita prática.')
    await inbound(env, randomPhone(), 'Oi, queria saber como funciona o curso', {
      name: 'Clara Prefixo',
    })
    const first = lastCall()

    say('A gente trabalha exatamente isso, com prática desde a primeira aula.')
    await inbound(env, randomPhone(), 'Boa tarde! Travo quando falo em reunião, vocês ajudam?', {
      name: 'Diego Reserva',
    })
    const second = lastCall()

    expect(first.systemPrefix).toBeTruthy()
    expect(second.systemPrefix).toBe(first.systemPrefix)

    // the reference material and every fixed rule are in it
    expect(first.systemPrefix).toContain('<sales_brain>')
    expect(first.systemPrefix).toContain('<catalog>')
    expect(first.systemPrefix).toContain('## Regras invioláveis')
    expect(first.systemPrefix).toContain('## MODO SDR')
    expect(first.systemPrefix).toContain('## Formato da resposta')

    // nothing of the lead or of the message is
    expect(first.systemPrefix).not.toContain('Clara')
    expect(second.systemPrefix).not.toContain('Diego')
    expect(first.systemPrefix).not.toContain('Intenção detectada')

    // that goes after it, under the tags the first part points to
    expect(first.system).toContain('Nome: Clara Prefixo')
    expect(second.system).toContain('Nome: Diego Reserva')
    expect(second.system).not.toContain('Clara')
    for (const tag of ['now', 'stage', 'lead_profile', 'lead_facts', 'knowledge'])
      expect(first.system, tag).toContain(`<${tag}>\n`)
    expect(first.system).toMatch(
      /<instrucoes_desta_mensagem>\n[\s\S]*Intenção detectada: [\s\S]*<\/instrucoes_desta_mensagem>/,
    )
  })

  it('keeps the first part from one message of a conversation to the next', async () => {
    const phone = randomPhone()
    say('Que bom que você chamou! O que te fez procurar a gente agora?')
    await inbound(env, phone, 'Oi, vi o anúncio de vocês', { name: 'Elisa Sequência' })
    const opening = lastCall()

    await aMomentLater()
    say('Entendi. Quer conhecer a escola para ver como funciona na prática?')
    await inbound(env, phone, 'quero perder o medo de apresentar trabalho')
    const next = lastCall()

    expect(next).not.toBe(opening)
    expect(next.systemPrefix).toBe(opening.systemPrefix)
    // what changed with the message is all in the second part
    expect(next.system).not.toBe(opening.system)
  })
})
