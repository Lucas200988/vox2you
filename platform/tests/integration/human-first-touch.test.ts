import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FollowUpExecutor, UnitMediaService, loadMemory, saveUnitInstagram } from '@vox/core'
import {
  inbound,
  randomPhone,
  RUN,
  setHumanPacing,
  setSalesMode,
  setupTestEnv,
  type TestEnv,
} from './helpers.js'

/**
 * The first contact, as the customer sees it: a reply in two short messages, an opening that knows
 * which ad the person came from, a follow-up that answers the person's own message, a call from a
 * consultant when an ad lead stays quiet, and a photo of the unit in the last touch.
 */
describe.skipIf(!RUN)('First contact: pacing, opening, follow-up and the call to ad leads', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'sdr')
    await setHumanPacing(env, true)
  })
  afterAll(async () => {
    if (!env) return
    await setHumanPacing(env, false)
    await env.db.$disconnect()
  })

  it('sends a longer reply as two messages of one run and reads them back as one turn', async () => {
    const before = env.messaging.sent.length
    const res = await inbound(env, randomPhone(), 'Oi, queria saber como funciona o curso', {
      name: 'Ana Teste',
    })
    expect(res.run?.decision).toBe('reply')

    const sent = env.messaging.sent.slice(before).filter((m) => m.kind === 'text')
    expect(sent).toHaveLength(2)
    for (const m of sent)
      expect((m.payload as { typingMs?: number }).typingMs).toBeGreaterThanOrEqual(2500)

    const out = await env.db.message.findMany({
      where: { conversationId: res.conversationId, direction: 'outbound' },
      orderBy: { createdAt: 'asc' },
    })
    expect(out).toHaveLength(2)
    expect(out.every((m) => m.agentRunId === res.run!.runId && m.status === 'sent')).toBe(true)

    // everything that reads the history still sees one reply per turn
    const memory = await loadMemory(env.db, res.conversationId!)
    expect(memory.recent.map((m) => m.direction)).toEqual(['inbound', 'outbound'])
    expect(memory.recent[1]!.text).toBe(`${out[0]!.text}\n\n${out[1]!.text}`)
  })

  it('treats an ad lead that stays quiet: opening, quoted follow-up, call and photo', async () => {
    const firstMessage = 'Tenho interesse no curso e quero saber mais.'
    const callsBefore = env.llm.calls.length
    const res = await inbound(env, randomPhone(), firstMessage, {
      name: 'Bruno Teste',
      referral: {
        source_url: 'https://fb.com/ads/2',
        ctwa_clid: 'clid-first-touch',
        headline: 'Curso de Oratória em Cuiabá',
        source_id: 'ad-10',
      },
    })
    expect(res.run?.decision).toBe('reply')
    const leadId = res.leadId!
    const conversationId = res.conversationId!

    // the reply was written knowing the ad and that this is the person's first message
    const generate = env.llm.calls
      .slice(callsBefore)
      .filter((c) => c.task === 'generate')
      .at(-1)!
    const prompt = JSON.stringify(generate)
    expect(prompt).toContain('Curso de Oratória em Cuiabá')
    expect(prompt).toContain('PRIMEIRA MENSAGEM DA PESSOA')

    // a nudge within the hour (not three hours later) and, beside it, the call for a consultant
    const planned = await env.db.followUp.findMany({ where: { leadId, status: 'scheduled' } })
    expect(planned.map((f) => f.scenario).sort()).toEqual(['call_task', 'first_contact'])
    const nudge = planned.find((f) => f.scenario === 'first_contact')!
    const call = planned.find((f) => f.scenario === 'call_task')!
    expect(call.strategy).toBe('task_for_human')

    // the nudge goes out as an answer to the person's own message, quoted above it
    const executor = new FollowUpExecutor(env.deps, env.realtime)
    const sentBefore = env.messaging.sent.length
    const touched = await executor.execute(nudge.id)
    expect(touched.status).toBe('sent')
    const firstInbound = await env.db.message.findFirst({
      where: { conversationId, direction: 'inbound' },
    })
    expect(env.messaging.sent.slice(sentBefore).at(-1)!.payload).toMatchObject({
      replyToProviderMessageId: firstInbound!.providerMessageId,
      replyToText: firstMessage,
    })
    const touch = await env.db.message.findUnique({ where: { id: touched.messageId! } })
    expect(touch?.replyToMessageId).toBe(firstInbound!.id)
    const composed = env.llm.calls.filter((c) => c.task === 'followup').at(-1)!
    expect(JSON.stringify(composed)).toContain('fiquei te devendo essa resposta')

    // the touch that comes next is planned without replacing the call
    expect((await env.db.followUp.findUnique({ where: { id: call.id } }))?.status).toBe('scheduled')

    // one business hour without an answer: the consultant gets the call, with where the lead came from
    const called = await executor.execute(call.id)
    expect(called).toMatchObject({ status: 'skipped', reason: 'call_task_created' })
    const task = await env.db.task.findFirst({ where: { leadId, kind: 'call', status: 'open' } })
    expect(task?.title).toContain('Lead de anúncio')
    expect(task?.description).toContain('Curso de Oratória em Cuiabá')
    expect(task?.priority).toBe('high')

    // the last touch takes a real photo of the unit when the team has uploaded one
    const library = new UnitMediaService(env.db, env.providers.storage)
    const photo = await library.add(env.seed.tenantId, env.seed.unitId, {
      buffer: Buffer.from('not-really-a-jpeg'),
      mimeType: 'image/jpeg',
      fileName: 'sala.jpg',
      description: 'Sala de aula da unidade',
    })
    try {
      await env.db.followUp.updateMany({
        where: { leadId, status: 'scheduled' },
        data: { status: 'cancelled', skipReason: 'test' },
      })
      const closing = await env.db.followUp.create({
        data: {
          tenantId: env.seed.tenantId,
          leadId,
          conversationId,
          scheduledAt: new Date(),
          reason: 'cadence:closing',
          scenario: 'closing',
          strategy: 'text',
          attempt: 2,
        },
      })
      const beforeClosing = env.messaging.sent.length
      const closed = await executor.execute(closing.id)
      expect(closed.status).toBe('sent')
      expect(env.messaging.sent.slice(beforeClosing).at(-1)!.kind).toBe('media')
      const last = await env.db.message.findUnique({
        where: { id: closed.messageId! },
        include: { attachments: true },
      })
      expect(last?.type).toBe('image')
      expect(last?.text).toBeTruthy()
      expect(last?.payload).toMatchObject({ unitMediaId: photo.id })
      expect(last?.attachments).toHaveLength(1)
      expect(JSON.stringify(env.llm.calls.filter((c) => c.task === 'followup').at(-1)!)).toContain(
        'Sala de aula da unidade',
      )
    } finally {
      await library.remove(env.seed.tenantId, env.seed.unitId, photo.id)
    }
  })

  it('leaves a lead that did not come from an ad without the call task', async () => {
    const res = await inbound(env, randomPhone(), 'Oi, queria saber como funciona o curso')
    const planned = await env.db.followUp.findMany({
      where: { leadId: res.leadId, status: 'scheduled' },
    })
    expect(planned.map((f) => f.scenario)).toEqual(['first_contact'])
  })

  it('points to the Instagram of the unit in the last touch when there is no photo to send', async () => {
    const res = await inbound(env, randomPhone(), 'Oi, queria saber como funciona o curso', {
      name: 'Carla Teste',
    })
    const leadId = res.leadId!
    const conversationId = res.conversationId!
    await saveUnitInstagram(env.db, env.seed.tenantId, env.seed.unitId, 'vox.teste')
    try {
      await env.db.followUp.updateMany({
        where: { leadId, status: 'scheduled' },
        data: { status: 'cancelled', skipReason: 'test' },
      })
      const executor = new FollowUpExecutor(env.deps, env.realtime)
      const closing = () =>
        env.db.followUp.create({
          data: {
            tenantId: env.seed.tenantId,
            leadId,
            conversationId,
            scheduledAt: new Date(),
            reason: 'cadence:closing',
            scenario: 'closing',
            strategy: 'text',
            attempt: 2,
          },
        })

      const first = await executor.execute((await closing()).id)
      expect(first.status).toBe('sent')
      const sent = await env.db.message.findUnique({ where: { id: first.messageId! } })
      expect(sent?.type).toBe('text')
      // the link is added by the system, exact and on a line of its own
      expect(sent?.text?.endsWith('\nhttps://www.instagram.com/vox.teste')).toBe(true)
      expect(JSON.stringify(env.llm.calls.filter((c) => c.task === 'followup').at(-1)!)).toContain(
        'Instagram da unidade',
      )

      // a conversation receives the profile once
      await env.db.followUp.updateMany({
        where: { leadId, status: 'scheduled' },
        data: { status: 'cancelled', skipReason: 'test' },
      })
      const second = await executor.execute((await closing()).id)
      expect(second.status).toBe('sent')
      const again = await env.db.message.findUnique({ where: { id: second.messageId! } })
      expect(again?.text).not.toContain('instagram.com')
    } finally {
      await saveUnitInstagram(env.db, env.seed.tenantId, env.seed.unitId, null)
    }
  })
})
