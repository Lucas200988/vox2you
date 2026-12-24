import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * Closer mode: the connection takes three questions at most, then the reply invites to the visit.
 * A customer who does not accept the invitation gets the main course presented instead of an
 * argument, and that turn is not one of the agent's attempts to overcome an objection.
 */
describe.skipIf(!RUN)('closer: short connection, the visit, then the main course', () => {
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

  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'closer')
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('stops at three questions, invites, and presents the course when the visit is put off', async () => {
    const phone = randomPhone()

    // 1 and 2. two questions: nothing to say about the connection yet
    say('Boa noite! Que bom ter você por aqui. O que te trouxe até a gente?')
    await inbound(env, phone, 'boa noite')
    expect(lastPrompt()).not.toContain('perguntas de descoberta e o máximo é')
    say('Falar em público se treina, e é mais comum do que parece. Com o que você trabalha hoje?')
    await inbound(env, phone, 'quero um curso para falar melhor em público')
    expect(lastPrompt()).not.toContain('perguntas de descoberta e o máximo é')

    // 3. the third is the last one
    say('Entendi. O que mais pesa quando você precisa falar para um grupo?')
    await inbound(env, phone, 'sou analista e procuro um curso de oratória')
    expect(lastPrompt()).toContain('CONEXÃO: você já fez 2 perguntas de descoberta')
    expect(lastPrompt()).toContain('é a última')

    // 4. three asked: no more diagnosis, the reply invites to the visit
    say(
      'Entendi: você quer falar com segurança. Vale uma visita aqui na escola para conhecer o método. Qual horário fica melhor pra você?',
    )
    await inbound(env, phone, 'a insegurança na frente das pessoas, por isso o curso')
    expect(lastPrompt()).toContain('CONEXÃO FEITA: você já fez 3 perguntas de descoberta')
    expect(lastPrompt()).toContain('NÃO faça outra pergunta de diagnóstico')

    // 5. the invitation is put off: the main course comes instead, and nobody is called in
    say(
      'Sem problema, te explico por aqui: o curso trabalha a segurança para falar em público, com prática desde a primeira aula. Faz sentido pra você?',
    )
    const putOff = await inbound(env, phone, 'agora estou sem tempo')
    expect(putOff.run?.decision).toBe('reply')
    expect(putOff.run?.classification?.signals).toContain('visit_declined')
    expect(lastPrompt()).toContain('VISITA NÃO ACEITA')
    expect(lastPrompt()).not.toContain('OBJEÇÃO: esta é a sua tentativa')
    expect(lastPrompt()).not.toContain('perguntas de descoberta e o máximo é')

    // 6. resisting the course afterwards is the first objection, not the second
    say('Entendo. A maioria dos alunos concilia com o trabalho: é um encontro por semana.')
    const objection = await inbound(env, phone, 'continuo sem tempo pra isso')
    expect(objection.run?.decision).toBe('reply')
    expect(objection.run?.classification?.signals).not.toContain('visit_declined')
    expect(lastPrompt()).toContain('OBJEÇÃO: esta é a sua tentativa 1 de 3')
    expect(lastPrompt()).not.toContain('VISITA NÃO ACEITA')
  })
})
