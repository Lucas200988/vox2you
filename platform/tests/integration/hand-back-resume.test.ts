import { ConversationService, HandBackResumer, systemContext } from '@vox/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * While a person has the conversation the agent stays silent. Handed back, it answers what the
 * customer wrote meanwhile instead of waiting for the customer to write again.
 */
describe.skipIf(!RUN)('hand-back: the agent answers what was left waiting', () => {
  let env: TestEnv
  /**
   * A customer message is stamped by the provider in whole seconds. Real messages are not written
   * within the same second as the answer before them: neither are these.
   */
  const aMomentLater = () => new Promise((resolve) => setTimeout(resolve, 1100))
  beforeAll(async () => {
    env = await setupTestEnv()
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('answers the messages written while a person had the conversation, once', async () => {
    const ctx = systemContext(env.seed.tenantId, 'test')
    const conversations = new ConversationService(env.db)
    const resumer = new HandBackResumer(env.deps, env.realtime)
    const phone = randomPhone()
    const first = await inbound(env, phone, 'Oi, queria saber como funciona o curso')
    const conversationId = first.conversationId!
    expect(first.run?.decision).toBe('reply')

    // handed back with the agent's answer as the last word: nothing to do
    await conversations.setMode(ctx, conversationId, 'human', { reason: 'teste' })
    await conversations.setMode(ctx, conversationId, 'ai')
    expect(await resumer.resume(conversationId)).toEqual({
      resumed: false,
      reason: 'nothing_waiting',
    })

    // a person takes over; the customer writes twice and the agent stays out of it
    await conversations.setMode(ctx, conversationId, 'human', { reason: 'teste' })
    await aMomentLater()
    const one = await inbound(env, phone, 'Vocês têm turma à noite?')
    await aMomentLater()
    const two = await inbound(env, phone, 'E como funcionam as aulas?')
    expect(one.run?.decision ?? 'silent').toBe('silent')
    expect(two.run?.decision ?? 'silent').toBe('silent')
    expect(await resumer.resume(conversationId)).toEqual({ resumed: false, reason: 'not_ai' })
    const sentBefore = env.messaging.sent.length

    await conversations.setMode(ctx, conversationId, 'ai')
    const resumed = await resumer.resume(conversationId)
    if (!resumed.resumed) throw new Error(`not resumed: ${resumed.reason}`)
    expect(resumed.run.decision).not.toBe('silent')
    expect(env.messaging.sent.length).toBeGreaterThan(sentBefore)
    const run = await env.db.agentRun.findUnique({ where: { id: resumed.run.runId } })
    // the run answers the last message and was given both
    expect(run?.inboundMessageId).toBe(two.messageId)

    // the same hand-back delivered again sends nothing more
    const sentAfter = env.messaging.sent.length
    expect((await resumer.resume(conversationId)).resumed).toBe(false)
    expect(env.messaging.sent.length).toBe(sentAfter)
  })
})
