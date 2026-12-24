import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * SDR mode: a customer who does not accept the invitation to the visit gets the courses presented
 * side by side, as the unit's consultant does by hand, and is asked which one fits. It happens
 * once: after that, resistance is an objection like any other.
 */
describe.skipIf(!RUN)('SDR: the courses are presented when the visit is not accepted', () => {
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
  /** The instruction itself (the mode rules only name it) */
  const OVERVIEW = 'VISITA NÃO ACEITA: a pessoa não aceitou o convite'

  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'sdr')
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('presents the courses once, without a value, then treats resistance as an objection', async () => {
    const phone = randomPhone()

    // 1. the invitation
    say(
      'Que bom ter você por aqui! Vale uma visita aqui na escola para um diagnóstico rápido. Qual horário fica melhor pra você?',
    )
    await inbound(env, phone, 'oi, quero melhorar minha comunicação')
    expect(lastPrompt()).not.toContain(OVERVIEW)

    // 2. the values are asked for instead of a time: the courses come, not another invitation
    say(
      'Sem problema, te explico por aqui!\n\nTemos formações para momentos diferentes. Qual das modalidades faz mais sentido para o seu momento atual?',
    )
    const asked = await inbound(env, phone, 'poderia me informar os valores')
    expect(asked.run?.decision).toBe('reply')
    expect(asked.run?.classification?.signals).toContain('course_overview')
    expect(lastPrompt()).toContain(OVERVIEW)
    expect(lastPrompt()).toContain('Use só estes dados')
    expect(lastPrompt()).not.toContain('OBJEÇÃO: esta é a sua tentativa')

    // 3. the person chooses: back to the invitation, and the courses are not presented again
    say(
      'Boa escolha! Vale conhecer de perto numa visita aqui na escola. Qual horário fica melhor pra você?',
    )
    const chose = await inbound(env, phone, 'acho que o mais completo')
    expect(chose.run?.classification?.signals).not.toContain('course_overview')
    expect(lastPrompt()).not.toContain(OVERVIEW)

    // 4. resisting again is an objection the agent works on
    say(
      'Entendo a correria. A visita é rápida e no horário que você escolher. Qual horário fica melhor pra você?',
    )
    const again = await inbound(env, phone, 'agora estou sem tempo')
    expect(again.run?.decision).toBe('reply')
    expect(again.run?.classification?.signals).not.toContain('course_overview')
    expect(lastPrompt()).toContain('OBJEÇÃO: esta é a sua tentativa 1 de')
    expect(lastPrompt()).not.toContain(OVERVIEW)
  })
})
