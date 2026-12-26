import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * The unit teaches adults. A parent who asks for a child hears that there is no class for that age,
 * is invited once to come for themself, and gets no nudge after it. From 15 the unit decides case by
 * case: the teenager is invited to the visit with a parent, and the usual cadence applies.
 */
describe.skipIf(!RUN)('courses for adults', () => {
  let env: TestEnv

  const say = (reply: string) =>
    env.llm.enqueue({ reply, actions: [], usedSources: [], confidence: 0.9 }, 'generate')
  /** Everything the model was given for the latest reply */
  const lastPrompt = () => {
    const call = env.llm.calls.filter((c) => c.task === 'generate').at(-1)!
    return [
      call.systemPrefix ?? '',
      call.system ?? '',
      ...call.messages.map((m) => m.content),
    ].join('\n')
  }
  const pending = (leadId: string) =>
    env.db.followUp.count({ where: { leadId, status: 'scheduled' } })
  /** Provider timestamps have second precision: keeps a customer message after our last reply */
  const aMomentLater = () => new Promise((resolve) => setTimeout(resolve, 1100))

  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'sdr')
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('tells a parent there is no class for a 14-year-old, and sends no nudge after it', async () => {
    const phone = randomPhone()
    // our first reply asks nothing: the answer below is not "the answer to our question"
    say('Que bom que você chamou! Aqui a gente desenvolve a comunicação com muita prática.')
    const first = await inbound(env, phone, 'Oi, queria saber como funciona o curso', {
      name: 'Marta Idade',
    })
    const leadId = first.leadId!
    // the rule is always there; the hint only when the message is about age
    expect(lastPrompt()).toContain('PÚBLICO DOS CURSOS')
    expect(lastPrompt()).not.toContain('PÚBLICO (prioridade nesta mensagem)')
    // an ordinary silence gets its nudge
    expect(await pending(leadId)).toBe(1)

    await aMomentLater()
    say(
      'Hoje a unidade não tem turma para essa idade, Marta. A gente recomenda muito que os pais desenvolvam a própria comunicação. Faz sentido pra você?',
    )
    const answer = await inbound(env, phone, 'seria pra minha filha de 14 anos')
    // the answer comes from the rule: it does not wait for the knowledge base, nor for the team
    expect(answer.run?.decision).toBe('reply')
    expect(lastPrompt()).toContain(
      'PÚBLICO (prioridade nesta mensagem): a mensagem fala de alguém com 14 anos',
    )
    expect(lastPrompt()).toContain('não ofereça horário de visita nesta mensagem')
    // the invitation was made once: nothing goes after the parent
    expect(await pending(leadId)).toBe(0)
    const lead = await env.db.lead.findUnique({ where: { id: leadId } })
    expect(lead?.nextFollowupAt).toBeNull()
  })

  it('sends a 16-year-old to the visit with a parent, and keeps the usual nudge', async () => {
    const phone = randomPhone()
    say('Que bom que você chamou! Aqui a gente desenvolve a comunicação com muita prática.')
    const first = await inbound(env, phone, 'Oi, queria saber como funciona o curso', {
      name: 'Paulo Dezesseis',
    })
    const leadId = first.leadId!

    await aMomentLater()
    say(
      'Os cursos são de adultos e, a partir de 15 anos, a unidade avalia caso a caso. Vocês dois conseguem vir conhecer a escola?',
    )
    const answer = await inbound(env, phone, 'é pro meu filho de 16 anos')
    expect(answer.run?.decision).toBe('reply')
    expect(lastPrompt()).toContain('a mensagem fala de alguém com 16 anos')
    expect(lastPrompt()).toContain('a unidade avalia caso a caso e o responsável vem junto')
    expect(await pending(leadId)).toBe(1)
  })
})
