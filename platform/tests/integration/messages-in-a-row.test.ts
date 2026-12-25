import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { InboundProcessor } from '@vox/core'
import { MockMessagingProvider } from '@vox/providers'
import { inbound, randomPhone, RUN, setHumanPacing, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * Messages sent in a row get one answer: the agent waits for the person to stop writing, and the
 * last message answers for all of them. Where the agent is not the one pacing the conversation
 * ("Ritmo de gente" off, or the team answering), nothing is held back.
 */
describe.skipIf(!RUN)('Messages in a row', () => {
  let env: TestEnv

  beforeAll(async () => {
    env = await setupTestEnv()
  })
  afterAll(async () => {
    if (!env) return
    await setHumanPacing(env, false)
    await env.db.$disconnect()
  })

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  /** Provider timestamps have second precision: keeps the next message after our last reply */
  const aMomentLater = () => pause(1100)

  const event = (phone: string, text: string) =>
    env.messaging.parseInbound(
      MockMessagingProvider.inboundTextPayload({
        phoneNumberId: env.phoneNumberId,
        from: phone,
        text,
      }),
    )[0]!

  const inboundCount = (conversationId: string) =>
    env.db.message.count({ where: { conversationId, direction: 'inbound' } })

  /** Waits until the conversation holds this many customer messages, and a moment more */
  const received = async (conversationId: string, count: number) => {
    for (let tries = 0; tries < 100 && (await inboundCount(conversationId)) < count; tries++)
      await pause(20)
    await pause(150)
  }

  const replyRuns = (conversationId: string) =>
    env.db.agentRun.findMany({
      where: { conversationId, kind: 'reply' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, inboundMessageId: true },
    })

  it('answers three messages sent in a row once, with all of them in view', async () => {
    await setHumanPacing(env, true)
    const processor = new InboundProcessor(env.deps, env.realtime, { turnQuietMs: 2500 })
    const phone = randomPhone()
    // the conversation is there before the messages come one after the other
    const opening = await inbound(env, phone, 'Oi, boa tarde', { name: 'Rita Sequência' })
    const conversationId = opening.conversationId!
    expect(await replyRuns(conversationId)).toHaveLength(1)
    await aMomentLater()

    const texts = [
      'Oi de novo',
      'queria saber como funciona o curso',
      'é para falar melhor em público',
    ]
    const callsBefore = env.llm.calls.length
    // each one is in the conversation before the next is sent, well inside the pause
    const first = processor.process(event(phone, texts[0]!))
    await received(conversationId, 2)
    const second = processor.process(event(phone, texts[1]!))
    await received(conversationId, 3)
    const third = processor.process(event(phone, texts[2]!))
    const [a, b, c] = await Promise.all([first, second, third])

    // the first two step aside, the last one answers
    expect(a.run).toBeNull()
    expect(a.reason).toBe('answered_with_later_message')
    expect(b.run).toBeNull()
    expect(b.reason).toBe('answered_with_later_message')
    expect(c.run).toBeTruthy()

    const runs = await replyRuns(conversationId)
    expect(runs).toHaveLength(2)
    expect(runs[1]!.inboundMessageId).toBe(c.messageId)

    // the reply was written with the three messages to answer
    const generate = env.llm.calls.slice(callsBefore).filter((call) => call.task === 'generate')
    expect(generate.length).toBeGreaterThan(0)
    for (const call of generate) {
      const asked = call.messages.map((m) => m.content).join('\n')
      const customerMessage =
        /<customer_message>([\s\S]*?)<\/customer_message>/.exec(asked)?.[1] ?? ''
      for (const text of texts) expect(customerMessage).toContain(text)
    }

    // all of them are in the CRM, whichever one answered
    expect(await inboundCount(conversationId)).toBe(4)
  })

  it('answers at once with "Ritmo de gente" off', async () => {
    await setHumanPacing(env, false)
    // a pause this long would be felt: with the pacing off it does not apply
    const unhurried = new InboundProcessor(env.deps, env.realtime, { turnQuietMs: 45_000 })
    const started = Date.now()
    const res = await unhurried.process(
      event(randomPhone(), 'Oi, queria saber como funciona o curso'),
    )
    expect(res.run).toBeTruthy()
    expect(res.reason).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  it('does not hold back a conversation that is with the team', async () => {
    await setHumanPacing(env, true)
    const unhurried = new InboundProcessor(env.deps, env.realtime, { turnQuietMs: 45_000 })
    const phone = randomPhone()
    const opening = await inbound(env, phone, 'Oi, boa tarde', { name: 'Raul Equipe' })
    await env.db.conversation.update({
      where: { id: opening.conversationId! },
      data: { mode: 'human' },
    })
    const started = Date.now()
    const res = await unhurried.process(event(phone, 'Pode me ligar mais tarde?'))
    expect(res.run?.decision).toBe('silent')
    expect(Date.now() - started).toBeLessThan(20_000)
  })
})
