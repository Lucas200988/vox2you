import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppointmentService, FollowUpExecutor, systemContext } from '@vox/core'
import { addDays, formatInZone } from '@vox/shared'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * Once nothing is pending (the visit is booked, or the next step is the team's), the customer's
 * "ok" gets no new message, and no automatic touch goes after them. An "ok" that answers a
 * question is still answered.
 */
describe.skipIf(!RUN)('a conversation at rest stays quiet', () => {
  let env: TestEnv
  /** The seeded unit's timezone */
  const tz = 'America/Cuiaba'

  const say = (reply: string, actions: unknown[] = []) =>
    env.llm.enqueue({ reply, actions, usedSources: [], confidence: 0.9 }, 'generate')
  const generations = () => env.llm.calls.filter((c) => c.task === 'generate')
  /** Everything the model was given for the latest reply */
  const lastPrompt = () => {
    const call = generations().at(-1)!
    return [
      call.systemPrefix ?? '',
      call.system ?? '',
      ...call.messages.map((m) => m.content),
    ].join('\n')
  }
  const ours = (conversationId: string) =>
    env.db.message.count({ where: { conversationId, direction: 'outbound' } })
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

  it('leaves the "ok" that follows a booking without a reply, and still answers a question', async () => {
    const phone = randomPhone()
    const slots = await new AppointmentService(env.db, env.providers.calendar).getAvailableSlots(
      systemContext(env.seed.tenantId),
      env.seed.unitId,
      { to: addDays(new Date(), 14), limit: 1500 },
    )
    const slot = slots.find((s) => s.start.getTime() > Date.now() + 26 * 36e5)!
    expect(slot).toBeTruthy()

    say('Claro! Qual horário fica melhor pra você?')
    await inbound(env, phone, 'Quero visitar a escola pra conhecer')
    say('Combinado, te espero!', [
      { type: 'book_appointment', isoStart: slot.start.toISOString(), kind: 'visit' },
    ])
    await aMomentLater()
    const booked = await inbound(
      env,
      phone,
      `pode ser ${formatInZone(slot.start, tz, "dd/MM 'às' HH:mm")}`,
    )
    expect(booked.run?.reply).toMatch(/Agendamento confirmado/)
    const conversationId = booked.conversationId!
    const leadId = booked.leadId!
    expect(await env.db.appointment.count({ where: { leadId } })).toBe(1)

    const messagesBefore = await ours(conversationId)
    const sentBefore = env.messaging.sent.length
    const writtenBefore = generations().length
    await aMomentLater()
    const ack = await inbound(env, phone, 'Ok, obrigada!')
    expect(ack.run?.decision).toBe('silent')
    expect(ack.run?.decisionReason).toBe('closing_ack:booked')
    expect(ack.run?.reply).toBeFalsy()
    expect(await ours(conversationId)).toBe(messagesBefore)
    expect(env.messaging.sent.length).toBe(sentBefore)
    // the model is not even asked for a reply
    expect(generations().length).toBe(writtenBefore)
    expect(await pending(leadId)).toBe(0)

    // a second goodbye changes nothing
    const again = await inbound(env, phone, 'Até lá 😊')
    expect(again.run?.decision).toBe('silent')
    expect(await ours(conversationId)).toBe(messagesBefore)

    // something asked is answered, with the instruction to close and not to open a new subject
    say('Pode sim, vai ser um prazer receber vocês.')
    const asked = await inbound(env, phone, 'Posso levar uma pessoa comigo na visita?')
    expect(asked.run?.decision).not.toBe('silent')
    expect(generations().length).toBe(writtenBefore + 1)
    const prompt = lastPrompt()
    expect(prompt).toContain('CONVERSA RESOLVIDA')
    expect(prompt).not.toContain('faça a próxima pergunta')
    expect(await ours(conversationId)).toBeGreaterThan(messagesBefore)
  })

  it('answers the "ok" that replies to a question of ours', async () => {
    const phone = randomPhone()
    say('Que bom! Qual horário fica melhor pra você conhecer a escola?')
    const first = await inbound(env, phone, 'Quero visitar a escola pra conhecer')
    const before = await ours(first.conversationId!)
    // before any booking the agent is still told to lead the conversation
    expect(lastPrompt()).toContain('faça a próxima pergunta')
    expect(lastPrompt()).not.toContain('CONVERSA RESOLVIDA')

    say('Perfeito! Você prefere vir de manhã, à tarde ou à noite?')
    const ok = await inbound(env, phone, 'Pode ser')
    expect(ok.run?.decision).toBe('reply')
    expect(await ours(first.conversationId!)).toBeGreaterThan(before)
  })

  it('sends no nudge while the customer waits for the team, and leaves their "ok" alone', async () => {
    const phone = randomPhone()
    say('Vou confirmar esse horário com a equipe e te retorno por aqui.')
    const promised = await inbound(
      env,
      phone,
      'Quero visitar a escola pra conhecer no domingo cedo',
    )
    expect(promised.run?.decision).toBe('reply')
    const leadId = promised.leadId!
    // the team has the task to come back; the customer gets no automatic "ainda tem interesse?"
    const tasks = await env.db.task.findMany({ where: { leadId } })
    expect(tasks.map((t) => t.title)).toContain(
      'A IA prometeu retorno ao lead: ler a conversa e responder',
    )
    expect(await pending(leadId)).toBe(0)

    const before = await ours(promised.conversationId!)
    const ack = await inbound(env, phone, 'Ok')
    expect(ack.run?.decision).toBe('silent')
    expect(ack.run?.decisionReason).toBe('closing_ack:awaiting_team')
    expect(await ours(promised.conversationId!)).toBe(before)
    expect(await pending(leadId)).toBe(0)

    // an ordinary reply keeps its nudge
    const other = randomPhone()
    say('Que bom! Qual horário fica melhor pra você conhecer a escola?')
    const plain = await inbound(env, other, 'Quero visitar a escola pra conhecer')
    expect(await pending(plain.leadId!)).toBeGreaterThan(0)
  })

  it('keeps the touch that was planned before a closing "ok", as it was', async () => {
    const phone = randomPhone()
    say('Sem problema! Fico por aqui, qualquer coisa é só me chamar 😊')
    const first = await inbound(
      env,
      phone,
      'Quero visitar a escola pra conhecer, mas preciso ver minha agenda',
    )
    const leadId = first.leadId!
    const planned = await env.db.followUp.findMany({ where: { leadId, status: 'scheduled' } })
    expect(planned).toHaveLength(1)

    const before = await ours(first.conversationId!)
    const writtenBefore = generations().length
    const ack = await inbound(env, phone, 'Ok, obrigada!')
    expect(ack.run?.decision).toBe('silent')
    expect(ack.run?.decisionReason).toBe('closing_ack:goodbye')
    expect(await ours(first.conversationId!)).toBe(before)
    expect(generations().length).toBe(writtenBefore)

    // the "ok" neither ends the cadence nor starts another: the same touch stays planned
    const kept = await env.db.followUp.findMany({ where: { leadId, status: 'scheduled' } })
    expect(kept).toHaveLength(1)
    expect(kept[0]!.id).not.toBe(planned[0]!.id)
    expect(kept[0]).toMatchObject({
      scenario: planned[0]!.scenario,
      strategy: planned[0]!.strategy,
      reason: planned[0]!.reason,
    })
    const moved = Math.abs(kept[0]!.scheduledAt.getTime() - planned[0]!.scheduledAt.getTime())
    expect(moved).toBeLessThanOrEqual(2 * 36e5)
    const lead = await env.db.lead.findUnique({ where: { id: leadId } })
    expect(lead?.nextFollowupAt?.getTime()).toBe(kept[0]!.scheduledAt.getTime())

    // and it is not taken for a touch the customer has already answered
    const result = await new FollowUpExecutor(env.deps, env.realtime).execute(kept[0]!.id)
    expect(result.reason).not.toBe('customer_replied')
  })

  it('drops a nudge that was planned before the team booked the visit', async () => {
    const phone = randomPhone()
    say('Que bom! Qual horário fica melhor pra você conhecer a escola?')
    const first = await inbound(env, phone, 'Quero visitar a escola pra conhecer')
    const leadId = first.leadId!
    const nudge = await env.db.followUp.findFirst({
      where: { leadId, status: 'scheduled', strategy: 'text' },
    })
    expect(nudge).toBeTruthy()

    // booked by hand in the CRM, with no message from the customer in between
    await new AppointmentService(env.db, env.providers.calendar).create(
      systemContext(env.seed.tenantId),
      {
        unitId: env.seed.unitId,
        contactId: first.contactId!,
        leadId,
        title: 'Visita',
        startsAt: new Date(Date.now() + 23 * 36e5),
        requireAvailability: false,
      },
    )
    const sentBefore = env.messaging.sent.length
    const result = await new FollowUpExecutor(env.deps, env.realtime).execute(nudge!.id)
    expect(result).toMatchObject({ status: 'skipped', reason: 'appointment_scheduled' })
    expect(env.messaging.sent.length).toBe(sentBefore)
  })
})
