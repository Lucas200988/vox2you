import { Prisma, type Db, type DbTx } from '@vox/db'
import { truncate } from '@vox/shared'
import { emitEvent } from '../events/outbox.js'
import { NotFoundError } from '../errors.js'
import { FollowUpService } from '../followup/service.js'
import { assertUnitAccess, unitScope, type TenantContext } from '../tenant/context.js'

export interface AppendMessageInput {
  direction: 'inbound' | 'outbound'
  type: string
  authorType: 'contact' | 'agent' | 'user' | 'system'
  authorUserId?: string
  text?: string | null
  transcript?: string | null
  transcriptLanguage?: string | null
  status?: string
  providerMessageId?: string | null
  replyToMessageId?: string | null
  templateName?: string | null
  agentRunId?: string | null
  payload?: unknown
  createdAt?: Date
  attachments?: Array<{ kind: string; providerMediaId?: string; mimeType?: string; fileName?: string; caption?: string; sha256?: string }>
}

export class ConversationService {
  constructor(private readonly db: Db) {}

  /** Returns the open conversation for contact+channel, or opens a new one. */
  async getOrOpen(tx: DbTx, ctx: TenantContext, params: { unitId: string; channelId: string; contactId: string }) {
    const existing = await tx.conversation.findFirst({
      where: { tenantId: ctx.tenantId, channelId: params.channelId, contactId: params.contactId, status: 'open' },
    })
    if (existing) return { conversation: existing, created: false }
    const conversation = await tx.conversation.create({
      data: { tenantId: ctx.tenantId, unitId: params.unitId, channelId: params.channelId, contactId: params.contactId, status: 'open', mode: 'ai' },
    })
    await emitEvent(tx, {
      type: 'conversation.opened',
      tenantId: ctx.tenantId,
      unitId: params.unitId,
      aggregateType: 'conversation',
      aggregateId: conversation.id,
      payload: { contactId: params.contactId, channelId: params.channelId },
      actor: ctx.actor,
    })
    return { conversation, created: true }
  }

  async appendMessage(tx: DbTx, ctx: TenantContext, conversationId: string, input: AppendMessageInput) {
    const conversation = await tx.conversation.findFirst({ where: { id: conversationId, tenantId: ctx.tenantId } })
    if (!conversation) throw new NotFoundError('Conversation', conversationId)

    if (input.providerMessageId) {
      const dup = await tx.message.findUnique({
        where: { tenantId_providerMessageId: { tenantId: ctx.tenantId, providerMessageId: input.providerMessageId } },
      })
      if (dup) return { message: dup, duplicate: true }
    }

    const createdAt = input.createdAt ?? new Date()
    const message = await tx.message.create({
      data: {
        tenantId: ctx.tenantId,
        conversationId,
        direction: input.direction,
        type: input.type,
        authorType: input.authorType,
        authorUserId: input.authorUserId ?? null,
        text: input.text ?? null,
        transcript: input.transcript ?? null,
        transcriptLanguage: input.transcriptLanguage ?? null,
        status: input.status ?? (input.direction === 'inbound' ? 'received' : 'queued'),
        providerMessageId: input.providerMessageId ?? null,
        replyToMessageId: input.replyToMessageId ?? null,
        templateName: input.templateName ?? null,
        agentRunId: input.agentRunId ?? null,
        payload: (input.payload ?? {}) as Prisma.InputJsonValue,
        createdAt,
        attachments: input.attachments?.length
          ? { create: input.attachments.map((a) => ({ tenantId: ctx.tenantId, kind: a.kind, providerMediaId: a.providerMediaId ?? null, mimeType: a.mimeType ?? null, fileName: a.fileName ?? null, caption: a.caption ?? null, sha256: a.sha256 ?? null })) }
          : undefined,
      },
    })

    const preview = truncate(input.text ?? input.transcript ?? `[${input.type}]`, 120)
    await tx.conversation.update({
      where: { id: conversationId },
      data: {
        lastMessageAt: createdAt,
        lastMessagePreview: preview,
        ...(input.direction === 'inbound'
          ? { lastInboundAt: createdAt, unreadCount: { increment: 1 } }
          : { lastOutboundAt: createdAt }),
      },
    })

    await emitEvent(tx, {
      type: input.direction === 'inbound' ? 'message.received' : 'message.sent',
      tenantId: ctx.tenantId,
      unitId: conversation.unitId,
      aggregateType: 'conversation',
      aggregateId: conversationId,
      payload: { messageId: message.id, type: input.type, authorType: input.authorType, contactId: conversation.contactId, leadId: conversation.leadId },
      actor: ctx.actor,
    })
    return { message, duplicate: false }
  }

  async updateMessageStatus(ctx: TenantContext, providerMessageId: string, status: string, at: Date, error?: { code?: string; title?: string }) {
    const message = await this.db.message.findUnique({ where: { tenantId_providerMessageId: { tenantId: ctx.tenantId, providerMessageId } } })
    if (!message) return null
    const order = ['queued', 'sent', 'delivered', 'read', 'failed']
    if (order.indexOf(status) < order.indexOf(message.status) && status !== 'failed') return message
    return this.db.$transaction(async (tx) => {
      const updated = await tx.message.update({
        where: { id: message.id },
        data: {
          status,
          ...(status === 'sent' ? { sentAt: at } : {}),
          ...(status === 'delivered' ? { deliveredAt: at } : {}),
          ...(status === 'read' ? { readAt: at } : {}),
          ...(status === 'failed' ? { errorCode: error?.code ?? null, errorTitle: error?.title ?? null } : {}),
        },
      })
      await emitEvent(tx, {
        type: 'message.status_changed',
        tenantId: ctx.tenantId,
        aggregateType: 'message',
        aggregateId: message.id,
        payload: { status, conversationId: message.conversationId },
        actor: 'system',
      })
      return updated
    })
  }

  /** `category`: commercial (default) hides contacts marked non-commercial; non_commercial shows only them. */
  async list(ctx: TenantContext, filters: { unitId?: string; mode?: string; status?: string; assigneeId?: string; q?: string; category?: 'commercial' | 'non_commercial'; limit?: number; cursor?: string }) {
    const where: Prisma.ConversationWhereInput = {
      tenantId: ctx.tenantId,
      ...unitScope(ctx),
      ...(filters.unitId ? { unitId: filters.unitId } : {}),
      ...(filters.mode ? { mode: filters.mode } : {}),
      status: filters.status ?? 'open',
      ...(filters.assigneeId ? { assigneeId: filters.assigneeId } : {}),
      contact: {
        nonCommercialReason: filters.category === 'non_commercial' ? { not: null } : null,
        ...(filters.q ? { OR: [{ name: { contains: filters.q, mode: 'insensitive' } }, { phone: { contains: filters.q.replace(/\D/g, '') } }] } : {}),
      },
    }
    return this.db.conversation.findMany({
      where,
      include: {
        contact: { select: { id: true, name: true, phone: true, profileType: true, source: true, nonCommercialReason: true } },
        lead: { select: { id: true, score: true, stage: { select: { key: true, name: true, color: true } }, interestProduct: { select: { name: true } }, owner: { select: { id: true, name: true } } } },
        assignee: { select: { id: true, name: true } },
        channel: { select: { kind: true, name: true } },
      },
      orderBy: { lastMessageAt: 'desc' },
      take: filters.limit ?? 50,
      ...(filters.cursor ? { skip: 1, cursor: { id: filters.cursor } } : {}),
    })
  }

  async get(ctx: TenantContext, id: string) {
    const conversation = await this.db.conversation.findFirst({
      where: { id, tenantId: ctx.tenantId },
      include: {
        contact: { include: { consents: true, company: true } },
        lead: { include: { stage: true, facts: { where: { status: 'active' } }, interestProduct: true, recommendedProduct: true, owner: { select: { id: true, name: true } }, tags: { include: { tag: true } } } },
        assignee: { select: { id: true, name: true } },
        channel: true,
        unit: { select: { id: true, name: true, timezone: true } },
      },
    })
    if (!conversation) throw new NotFoundError('Conversation', id)
    assertUnitAccess(ctx, conversation.unitId)
    return conversation
  }

  async messages(ctx: TenantContext, conversationId: string, limit = 100, before?: Date) {
    await this.get(ctx, conversationId)
    return this.db.message.findMany({
      where: { conversationId, ...(before ? { createdAt: { lt: before } } : {}) },
      include: { attachments: true, authorUser: { select: { id: true, name: true } }, agentRun: { select: { id: true, confidence: true, decision: true, sourceIds: true, costUsd: true, latencyMs: true, model: true } } },
      orderBy: { createdAt: 'asc' },
      take: limit,
    })
  }

  async markRead(ctx: TenantContext, conversationId: string) {
    await this.db.conversation.updateMany({ where: { id: conversationId, tenantId: ctx.tenantId }, data: { unreadCount: 0 } })
  }

  /** Human handoff / resume. */
  async setMode(ctx: TenantContext, conversationId: string, mode: 'ai' | 'human' | 'paused', opts: { assigneeId?: string; reason?: string; handoffSummary?: unknown } = {}) {
    const conversation = await this.get(ctx, conversationId)
    return this.db.$transaction(async (tx) => {
      const updated = await tx.conversation.update({
        where: { id: conversationId },
        data: {
          mode,
          assigneeId: opts.assigneeId ?? (mode === 'ai' ? null : conversation.assigneeId),
          ...(mode === 'human'
            ? { handoffReason: opts.reason ?? null, handoffAt: new Date(), handoffSummary: (opts.handoffSummary ?? conversation.handoffSummary ?? undefined) as Prisma.InputJsonValue | undefined }
            : {}),
        },
      })
      await emitEvent(tx, {
        type: mode === 'ai' ? 'handoff.resumed' : 'handoff.requested',
        tenantId: ctx.tenantId,
        unitId: conversation.unitId,
        aggregateType: 'conversation',
        aggregateId: conversationId,
        payload: { mode, assigneeId: updated.assigneeId, reason: opts.reason, leadId: conversation.leadId, contactId: conversation.contactId },
        actor: ctx.actor,
      })
      await emitEvent(tx, {
        type: 'conversation.mode_changed',
        tenantId: ctx.tenantId,
        unitId: conversation.unitId,
        aggregateType: 'conversation',
        aggregateId: conversationId,
        payload: { from: conversation.mode, to: mode },
        actor: ctx.actor,
      })
      if (mode === 'human' && updated.assigneeId && conversation.leadId) {
        await tx.lead.update({ where: { id: conversation.leadId }, data: { ownerId: updated.assigneeId } })
      }
      return updated
    })
  }

  /**
   * Takes the conversation's contact out of the sales flow (a CV, a personal matter, another VOX2you
   * unit, internal topics…) or back into it (`reason: null`). Out of it: the agent stays silent with this
   * contact in every conversation, pending follow-ups are cancelled, campaigns skip it and its open lead
   * is archived so it leaves the funnel and the metrics.
   */
  async setNonCommercial(
    ctx: TenantContext,
    conversationId: string,
    input: { reason: string | null; note?: string },
  ) {
    const conversation = await this.get(ctx, conversationId)
    const marking = input.reason !== null
    return this.db.$transaction(async (tx) => {
      await tx.contact.update({
        where: { id: conversation.contactId },
        data: marking
          ? {
              nonCommercialReason: input.reason,
              nonCommercialNote: input.note?.trim() || null,
              nonCommercialAt: new Date(),
            }
          : { nonCommercialReason: null, nonCommercialNote: null, nonCommercialAt: null },
      })
      const leads = await tx.lead.findMany({
        where: {
          tenantId: ctx.tenantId,
          contactId: conversation.contactId,
          status: marking ? { in: ['open', 'nurture'] } : 'archived',
        },
        select: { id: true },
      })
      for (const lead of leads) {
        if (marking) await FollowUpService.cancelPendingTx(tx, lead.id, 'non_commercial')
        await tx.lead.update({
          where: { id: lead.id },
          data: marking
            ? { status: 'archived', nextFollowupAt: null, nextFollowupReason: null }
            : { status: 'open' },
        })
      }
      // 'paused' = nobody's queue: the agent is silent and no handoff notification goes out.
      // Back in the sales flow the agent resumes only if it was paused by this switch.
      const mode = marking ? 'paused' : conversation.mode === 'paused' ? 'ai' : conversation.mode
      const updated = await tx.conversation.update({
        where: { id: conversationId },
        data: { mode },
      })
      if (mode !== conversation.mode)
        await emitEvent(tx, {
          type: 'conversation.mode_changed',
          tenantId: ctx.tenantId,
          unitId: conversation.unitId,
          aggregateType: 'conversation',
          aggregateId: conversationId,
          payload: { from: conversation.mode, to: mode, nonCommercial: input.reason },
          actor: ctx.actor,
        })
      return updated
    })
  }

  /**
   * Wipes the conversation so the agent starts over with this contact: messages (with attachments and
   * feedback), the agent's summary, AI evaluations, the handoff state and pending follow-ups. AI runs stay
   * for the cost and quality reports but no longer belong to the conversation, so they stop counting in
   * its memory and score. The agent takes it back unless the contact is out of the sales flow.
   * `resetLead` also sends the lead back to the first stage of its pipeline and erases what the agent
   * learned about it (facts, score, pain, goal, products of interest…). Appointments, tasks, notes, deals
   * and tags stay. Only the CRM copy is cleared: the chat stays on the phones.
   */
  async clear(ctx: TenantContext, conversationId: string, opts: { resetLead?: boolean } = {}) {
    const conversation = await this.get(ctx, conversationId)
    const backToAgent = conversation.contact.nonCommercialReason === null
    return this.db.$transaction(async (tx) => {
      const evaluations = await tx.evaluation.deleteMany({ where: { conversationId } })
      const messages = await tx.message.deleteMany({ where: { conversationId } })
      await tx.agentRun.updateMany({ where: { conversationId }, data: { conversationId: null } })
      const followUps = conversation.leadId ? await FollowUpService.cancelPendingTx(tx, conversation.leadId, 'conversation_cleared') : 0
      const updated = await tx.conversation.update({
        where: { id: conversationId },
        data: {
          summary: null,
          summaryUpToMessageId: null,
          sentiment: null,
          lastMessagePreview: null,
          unreadCount: 0,
          handoffReason: null,
          handoffAt: null,
          handoffSummary: Prisma.DbNull,
          ...(backToAgent ? { mode: 'ai', assigneeId: null } : {}),
        },
      })
      if (updated.mode !== conversation.mode)
        await emitEvent(tx, { type: 'conversation.mode_changed', tenantId: ctx.tenantId, unitId: conversation.unitId, aggregateType: 'conversation', aggregateId: conversationId, payload: { from: conversation.mode, to: updated.mode, via: 'clear' }, actor: ctx.actor })

      let leadReset = false
      if (opts.resetLead && conversation.leadId) {
        const lead = conversation.lead!
        const first = await tx.pipelineStage.findFirst({ where: { pipelineId: lead.pipelineId, kind: 'open' }, orderBy: { order: 'asc' } })
        await tx.leadFact.deleteMany({ where: { leadId: lead.id } })
        await tx.leadScoreSnapshot.deleteMany({ where: { leadId: lead.id } })
        await tx.lead.update({
          where: { id: lead.id },
          data: {
            ...(first && first.id !== lead.stageId ? { stageId: first.id, probability: first.probability, stageEnteredAt: new Date() } : {}),
            status: lead.status === 'archived' ? 'archived' : 'open',
            score: 0,
            scoreBreakdown: [],
            profileType: null,
            urgency: null,
            mainPain: null,
            goal: null,
            interestProductId: null,
            recommendedProductId: null,
            recommendedOwnerId: null,
            nextBestAction: null,
            nextBestMessage: null,
            aiSummary: null,
            qualifiedAt: null,
            wonAt: null,
            lostAt: null,
            lostReasonId: null,
            lostReasonDetail: null,
            lostReasonSuggestedByAi: false,
            lostReasonConfirmed: false,
          },
        })
        // History only: no stage.changed event, so stage automations don't fire for a reset.
        if (first && first.id !== lead.stageId)
          await tx.leadStageHistory.create({ data: { leadId: lead.id, fromStageId: lead.stageId, toStageId: first.id, changedBy: ctx.actor, reason: 'conversa limpa' } })
        leadReset = true
      }

      const summary = { messages: messages.count, evaluations: evaluations.count, followUpsCancelled: followUps, leadReset }
      await emitEvent(tx, { type: 'conversation.cleared', tenantId: ctx.tenantId, unitId: conversation.unitId, aggregateType: 'conversation', aggregateId: conversationId, payload: { ...summary, leadId: conversation.leadId, contactId: conversation.contactId }, actor: ctx.actor })
      await tx.auditLog.create({ data: { tenantId: ctx.tenantId, userId: ctx.userId ?? null, actor: ctx.actor, action: 'conversation.clear', entityType: 'conversation', entityId: conversationId, after: summary } })
      return { conversation: updated, ...summary }
    })
  }

  async close(ctx: TenantContext, conversationId: string) {
    const conversation = await this.get(ctx, conversationId)
    return this.db.$transaction(async (tx) => {
      const updated = await tx.conversation.update({ where: { id: conversationId }, data: { status: 'closed', closedAt: new Date() } })
      await emitEvent(tx, { type: 'conversation.closed', tenantId: ctx.tenantId, unitId: conversation.unitId, aggregateType: 'conversation', aggregateId: conversationId, payload: {}, actor: ctx.actor })
      return updated
    })
  }
}
