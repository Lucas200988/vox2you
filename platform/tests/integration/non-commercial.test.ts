import { ConversationService, LeadService, systemContext } from '@vox/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inbound, randomPhone, RUN, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * A CRM user takes a contact out of the sales flow (CV, personal matter, another unit, internal…):
 * the agent goes silent, the lead leaves the funnel, new messages do not open new leads, and the
 * switch can be undone.
 */
describe.skipIf(!RUN)('non-commercial contacts', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await setupTestEnv()
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('silences the agent, archives the lead and can be undone', async () => {
    const ctx = systemContext(env.seed.tenantId, 'test')
    const conversations = new ConversationService(env.db)
    const phone = randomPhone()
    const first = await inbound(env, phone, 'Oi, gostaria de enviar meu currículo para a vaga')
    const conversationId = first.conversationId!
    const leadId = first.leadId!

    await conversations.setNonCommercial(ctx, conversationId, {
      reason: 'curriculo',
      note: 'vaga de recepção',
    })
    const conversation = await env.db.conversation.findUnique({
      where: { id: conversationId },
      include: { contact: true },
    })
    expect(conversation?.contact.nonCommercialReason).toBe('curriculo')
    expect(conversation?.mode).toBe('paused')
    expect((await env.db.lead.findUnique({ where: { id: leadId } }))?.status).toBe('archived')

    // a new message: no reply, no new lead
    const second = await inbound(env, phone, 'Conseguiram ver meu currículo?')
    expect(second.run?.decision ?? 'silent').toBe('silent')
    expect(second.leadId).toBe(leadId)
    expect(await env.db.lead.count({ where: { contactId: conversation!.contactId } })).toBe(1)

    // out of the inbox's default list and the funnel, into the "não comercial" filter
    const commercial = await conversations.list(ctx, { unitId: env.seed.unitId })
    expect(commercial.some((c) => c.id === conversationId)).toBe(false)
    const other = await conversations.list(ctx, {
      unitId: env.seed.unitId,
      category: 'non_commercial',
    })
    expect(other.some((c) => c.id === conversationId)).toBe(true)
    const board = await new LeadService(env.db).list(ctx, { unitId: env.seed.unitId, limit: 500 })
    expect(board.some((l) => l.id === leadId)).toBe(false)

    // back to commercial: lead reopened, agent resumes
    await conversations.setNonCommercial(ctx, conversationId, { reason: null })
    expect((await env.db.lead.findUnique({ where: { id: leadId } }))?.status).toBe('open')
    expect((await env.db.conversation.findUnique({ where: { id: conversationId } }))?.mode).toBe(
      'ai',
    )
    const third = await inbound(env, phone, 'Na verdade quero saber do curso de oratória')
    expect(third.run?.decision).toBe('reply')
  })
})
