import { z } from 'zod'
import { WHATSAPP_SESSION_WINDOW_HOURS, formatInZone } from '@vox/shared'
import { FollowUpService, loadFollowUpPolicy } from './service.js'
import {
  CALL_TASK_SCENARIO,
  CLOSING_AFTER_HOURS,
  CLOSING_GOAL,
  CLOSING_SCENARIO,
  FIRST_CONTACT_SCENARIO,
  HANDOVER_SCENARIO,
  TOUCHES_PER_SILENCE,
  followUpDirectives,
  isInWindowScenario,
  pickVisitSlots,
  wroteLastNight,
} from './planner.js'
import { pickOwner } from '../crm/assignment.js'
import type { AgentDeps } from '../agent/types.js'
import { callJson } from '../agent/llm-json.js'
import { loadMemory, renderFacts, renderHistory } from '../agent/memory.js'
import { typingMs } from '../agent/pacing.js'
import { AgentTools } from '../agent/tools/index.js'
import type { AvailableSlot } from '../providers/calendar.js'
import { AppointmentService } from '../scheduling/appointment-service.js'
import { pickUnitMedia, readUnitMedia } from '../settings/unit-media.js'
import { instagramUrl, mentionsInstagram, readUnitInstagram } from '../settings/unit-instagram.js'
import type { TenantContext } from '../tenant/context.js'
import { ProductService } from '../catalog/product-service.js'
import { ConsentService } from '../crm/consent-service.js'
import { OutboundService } from '../outbound/service.js'
import { PromptRegistry } from '../prompts/registry.js'
import { loadAgentSettings } from '../settings/agent-settings.js'
import { agentContext } from '../tenant/context.js'
import { isSessionWindowOpen, sessionWindowDeadline } from '../window/policy.js'
import { runGuardrails } from '../agent/guardrails.js'
import type { RealtimePublisher } from '../jobs/types.js'
import { createTask } from '../crm/task-service.js'
import { applyBrandName } from '../agent/visit-info.js'

const FollowUpReply = z.object({ reply: z.string().min(5).max(600) })

/**
 * Executes a due follow-up: re-checks consent/mode/window, composes a contextual message
 * (LLM, guardrailed) or falls back to an approved template when the session window is closed.
 */
export class FollowUpExecutor {
  constructor(
    private readonly deps: AgentDeps,
    private readonly realtime?: RealtimePublisher,
  ) {}

  async execute(
    followUpId: string,
  ): Promise<{ status: 'sent' | 'skipped'; reason?: string; messageId?: string }> {
    const { db, providers, prompts, logger } = this.deps
    const service = new FollowUpService(db)
    const fu = await db.followUp.findUnique({
      where: { id: followUpId },
      include: {
        lead: { include: { contact: true, unit: true, stage: true } },
        conversation: { include: { channel: true } },
      },
    })
    if (!fu || fu.status !== 'scheduled') return { status: 'skipped', reason: 'not_scheduled' }
    const ctx = agentContext(fu.tenantId)
    const skip = async (reason: string) => {
      await service.skip(followUpId, reason)
      return { status: 'skipped' as const, reason }
    }
    if (await ConsentService.isOptedOut(db, fu.lead.contactId)) return skip('opt_out')
    if (fu.lead.status !== 'open') return skip(`lead_${fu.lead.status}`)
    if (fu.lead.doNotContactUntil && fu.lead.doNotContactUntil > new Date())
      return skip('do_not_contact_until')
    const conversation =
      fu.conversation ??
      (await db.conversation.findFirst({
        where: { leadId: fu.leadId, status: 'open' },
        include: { channel: true },
      }))
    if (!conversation) return skip('no_conversation')
    if (conversation.mode !== 'ai') return skip(`conversation_mode_${conversation.mode}`)
    // Customer wrote after scheduling → the agent already handled it
    if (conversation.lastInboundAt && conversation.lastInboundAt > fu.createdAt)
      return skip('customer_replied')

    // A human takes it from here: either an ad lead that stayed quiet after the first reply (a call
    // within the hour, beside the automatic touches) or the touches went unanswered and the window
    // closed
    if (fu.strategy === 'task_for_human') {
      const adCall = fu.scenario === CALL_TASK_SCENARIO
      // a call that is still waiting to be made is not asked for twice
      const waiting = adCall
        ? null
        : await db.task.findFirst({
            where: { leadId: fu.leadId, kind: 'call', status: 'open', createdBy: 'agent' },
            select: { id: true },
          })
      if (!waiting)
        await createTask(db, {
          data: {
            tenantId: fu.tenantId,
            leadId: fu.leadId,
            title: adCall
              ? 'Lead de anúncio não respondeu à primeira mensagem: ligar'
              : 'Lead não respondeu às retomadas automáticas: tentar contato por ligação',
            description: adCall
              ? await this.adCallNote(fu.goal, conversation.id, fu.lead.unit.timezone)
              : undefined,
            kind: 'call',
            priority: adCall ? 'high' : 'normal',
            createdBy: 'agent',
            assigneeId: fu.lead.ownerId ?? (await pickOwner(db, fu.lead.unitId)),
          },
        })
      // the ad call leaves the next automatic touch on the lead as it is
      if (!adCall)
        await db.lead.update({
          where: { id: fu.leadId },
          data: { nextFollowupAt: null, nextFollowupReason: null },
        })
      return skip(adCall ? 'call_task_created' : 'handed_to_human')
    }

    // The visit got booked after this touch was planned (by the team in the CRM, for one): there is
    // nothing left to nudge about. Only a payment that is still pending keeps its reminder.
    const booked =
      fu.scenario === 'qualified_waiting_payment'
        ? null
        : await db.appointment.findFirst({
            where: {
              leadId: fu.leadId,
              status: { in: ['scheduled', 'confirmed'] },
              endsAt: { gte: new Date() },
            },
            select: { id: true },
          })
    if (booked) return skip('appointment_scheduled')

    // the follow-up speaks as the agent of the conversation's channel (its name and sales mode)
    const settings = await loadAgentSettings(
      db,
      fu.lead.unitId,
      providers.models,
      conversation.channel.agentProfile,
    )
    const outbound = new OutboundService(db, providers, this.realtime)
    const windowOpen = isSessionWindowOpen(conversation.channel.kind, conversation.lastInboundAt)

    if (!windowOpen) {
      // a number linked by QR code has no approved templates: the consultant gets the task
      const messaging = providers.messagingFor
        ? providers.messagingFor({
            provider: conversation.channel.provider,
            externalId: conversation.channel.externalId,
            config: conversation.channel.config,
          })
        : providers.messaging
      const template =
        messaging.templates === false
          ? null
          : await db.messageTemplate.findFirst({
              where: {
                tenantId: fu.tenantId,
                status: 'approved',
                category: 'MARKETING',
                channelKind: 'whatsapp',
              },
              orderBy: { updatedAt: 'desc' },
            })
      if (!template) {
        await createTask(db, {
          data: {
            tenantId: fu.tenantId,
            leadId: fu.leadId,
            title: 'Follow-up fora da janela de 24h sem template aprovado: contatar manualmente',
            kind: 'message',
            priority: 'normal',
            createdBy: 'agent',
            assigneeId: fu.lead.ownerId,
          },
        })
        return skip('window_closed_no_template')
      }
      const product = fu.lead.interestProductId
        ? await db.product.findUnique({ where: { id: fu.lead.interestProductId } })
        : null
      const vars = [
        fu.lead.contact.firstName ?? 'tudo bem',
        product?.name ?? 'seu desenvolvimento em comunicação',
      ]
      const msg = await outbound.send(
        ctx,
        conversation.id,
        {
          templateName: template.name,
          templateLanguage: template.language,
          templateVariables: vars.slice(0, template.variables.length || 2),
        },
        'agent',
      )
      await service.markSent(followUpId, msg.id)
      return { status: 'sent', messageId: msg.id }
    }

    const memory = await loadMemory(db, conversation.id, 10)
    const earlier = conversation.lastInboundAt
      ? await db.followUp.findMany({
          where: {
            leadId: fu.leadId,
            status: 'sent',
            sentAt: { gt: conversation.lastInboundAt },
          },
          orderBy: { sentAt: 'asc' },
          select: { draftMessage: true },
        })
      : []
    const closing = fu.scenario === CLOSING_SCENARIO
    const timezone = fu.lead.unit.timezone
    const now = new Date()
    // The first touch goes out as an answer to the person's own message, quoted above it. Only a
    // text is quoted: its words travel with the reply, so the channel does not have to find it.
    const lastInbound =
      !closing && earlier.length === 0 && isInWindowScenario(fu.scenario)
        ? await db.message.findFirst({
            where: { conversationId: conversation.id, direction: 'inbound' },
            orderBy: { createdAt: 'desc' },
            select: { id: true, type: true, text: true, providerMessageId: true },
          })
        : null
    const quote =
      lastInbound?.type === 'text' && lastInbound.text && lastInbound.providerMessageId
        ? lastInbound
        : null
    // The last touch brings something to look at and two real times for the visit, in place of
    // asking again whether the person is still interested
    const slots = closing
      ? pickVisitSlots(await this.visitSlots(ctx, fu.lead.unitId), timezone, now)
      : []
    const media = closing ? await this.unitMedia(fu, conversation.id) : null
    // With no photo left to send, the last touch points to the unit's Instagram: always current,
    // and with far more to see than one picture
    const instagram = closing && !media ? await this.unitInstagram(fu, conversation.id) : null
    const catalog = await new ProductService(db).catalogForAgent(ctx, fu.lead.unitId)
    const prompt = await prompts.resolve(fu.tenantId, 'followup.compose')
    const composed = PromptRegistry.render(prompt.content, {
      scenario: fu.scenario ?? 'generic',
      goal: fu.goal ?? 'retomar a conversa',
      facts: renderFacts(memory.facts),
      summary: memory.conversation.summary ?? '(sem resumo)',
      catalog_summary: AgentTools.renderCatalog(catalog, {
        hidePricing: settings.salesMode === 'sdr',
      }),
      // follow-ups only go out while the agent holds the conversation
      last_messages: renderHistory(memory.recent.slice(-6), 1500, { handedBack: true }),
      agent_name: settings.agentName,
    })
    const user = `${composed}\n\n${followUpDirectives({
      touch: earlier.length + 1,
      closing,
      previous: earlier.flatMap((e) => (e.draftMessage ? [e.draftMessage] : [])),
      sdr: settings.salesMode === 'sdr',
      quoting: !!quote,
      owed: fu.scenario === FIRST_CONTACT_SCENARIO,
      firstName: fu.lead.contact.firstName,
      overnight:
        !!conversation.lastInboundAt && wroteLastNight(conversation.lastInboundAt, now, timezone),
      slots: slots.map((s) => formatInZone(s.start, timezone, "EEEE dd/MM 'às' HH:mm")),
      media: media ? { kind: media.item.kind, description: media.item.description } : null,
      instagram: !!instagram,
    })}`
    const res = await callJson(providers.llm, {
      model: settings.models.generate,
      task: 'followup',
      user,
      schema: FollowUpReply,
      schemaName: 'followup',
      // Two short sentences need little reasoning, as in the replies. The model's thinking counts
      // toward the limit: 300 tokens cut most answers off mid-JSON, and each one was written twice
      // (only what is generated is billed, so the room costs nothing).
      effort: 'low',
      maxTokens: 1024,
      temperature: 0.6,
    })
    if (!res.data) return skip('compose_failed')
    const guard = runGuardrails({
      reply: res.data.reply,
      catalog,
      knowledge: [],
      // only the times that were offered to the composer may be written
      slots: slots.length ? slots : null,
      // the composer is told not to write the link; one copied right is still not a made-up one
      ...(instagram ? { trustedText: instagram.url } : {}),
      memory,
      maxChars: 400,
      maxQuestions: 1,
      timezone,
      salesMode: settings.salesMode,
    })
    if (!guard.ok) {
      logger.warn({ followUpId, issues: guard.issues }, 'follow-up blocked by guardrails')
      await createTask(db, {
        data: {
          tenantId: fu.tenantId,
          leadId: fu.leadId,
          title: `Follow-up bloqueado pela validação (${guard.issues.map((i) => i.code).join(',')}): enviar manualmente`,
          kind: 'message',
          priority: 'normal',
          createdBy: 'agent',
          assigneeId: fu.lead.ownerId,
        },
      })
      return skip('blocked_by_guardrails')
    }
    const text = applyBrandName(guard.rewrittenReply ?? res.data.reply)
    // a photo that fails to go must not cost the touch: the text still goes
    const withMedia = media
      ? await outbound
          .sendMedia(
            ctx,
            conversation.id,
            {
              buffer: media.buffer,
              mimeType: media.item.mimeType,
              fileName: media.item.fileName,
              caption: text,
              payload: { unitMediaId: media.item.id },
            },
            'agent',
          )
          .catch((err: unknown) => {
            logger.warn({ err, followUpId }, 'unit media not sent, sending the text alone')
            return null
          })
      : null
    // The link is added here, on a line of its own, and not written by the model: it arrives exact
    const body =
      instagram && !mentionsInstagram(text, instagram.handle) ? `${text}\n${instagram.url}` : text
    const msg =
      withMedia ??
      (await outbound.send(
        ctx,
        conversation.id,
        {
          text: body,
          ...(quote ? { replyToMessageId: quote.id } : {}),
          ...(settings.humanPacing ? { typingMs: typingMs(body) } : {}),
        },
        'agent',
      ))
    await db.followUp.update({
      where: { id: followUpId },
      data: { draftMessage: guard.rewrittenReply ?? res.data.reply },
    })
    await service.markSent(followUpId, msg.id)
    await db.agentRun.create({
      data: {
        tenantId: fu.tenantId,
        unitId: fu.lead.unitId,
        conversationId: conversation.id,
        leadId: fu.leadId,
        kind: 'followup',
        status: 'completed',
        completedAt: new Date(),
        replyText: msg.text,
        model: res.response.model,
        inputTokens: res.response.usage.inputTokens,
        outputTokens: res.response.usage.outputTokens,
        costUsd: res.response.costUsd,
        latencyMs: res.response.latencyMs,
        decision: 'reply',
        decisionReason: `followup:${fu.scenario ?? 'generic'}`,
      },
    })
    await this.scheduleNext(fu, conversation)
    return { status: 'sent', messageId: msg.id }
  }

  /** Open times for a visit in the next days; none when the unit has no calendar to consult. */
  private async visitSlots(ctx: TenantContext, unitId: string): Promise<AvailableSlot[]> {
    const { db, providers, logger } = this.deps
    try {
      return await new AppointmentService(db, providers.calendar).getAvailableSlots(ctx, unitId, {
        to: new Date(Date.now() + 5 * 864e5),
        limit: 40,
      })
    } catch (err) {
      logger.warn({ err, unitId }, 'no visit times for the follow-up')
      return []
    }
  }

  /** A photo or video of the unit that this conversation has not received yet, with its file. */
  private async unitMedia(
    fu: { leadId: string; lead: { unit: { settings: unknown } } },
    conversationId: string,
  ) {
    const { db, providers, logger } = this.deps
    const library = readUnitMedia(fu.lead.unit.settings)
    if (!library.length) return null
    const sent = await db.message.findMany({
      where: { conversationId, direction: 'outbound', type: { in: ['image', 'video'] } },
      select: { payload: true },
    })
    const item = pickUnitMedia(
      library,
      sent.flatMap((m) => {
        const id = (m.payload as { unitMediaId?: unknown } | null)?.unitMediaId
        return typeof id === 'string' ? [id] : []
      }),
      fu.leadId,
    )
    if (!item) return null
    try {
      return { item, buffer: await providers.storage.get(item.storageKey) }
    } catch (err) {
      logger.warn({ err, mediaId: item.id }, 'unit media file not found in storage')
      return null
    }
  }

  /** The unit's Instagram profile, unless this conversation already received its link. */
  private async unitInstagram(
    fu: { lead: { unit: { settings: unknown } } },
    conversationId: string,
  ): Promise<{ handle: string; url: string } | null> {
    const handle = readUnitInstagram(fu.lead.unit.settings)
    if (!handle) return null
    const sent = await this.deps.db.message.findFirst({
      where: {
        conversationId,
        direction: 'outbound',
        text: { contains: `instagram.com/${handle}`, mode: 'insensitive' },
      },
      select: { id: true },
    })
    return sent ? null : { handle, url: instagramUrl(handle) }
  }

  /** What the consultant should know before calling: the ad, and whether the reply was read. */
  private async adCallNote(
    goal: string | null,
    conversationId: string,
    timezone: string,
  ): Promise<string> {
    const reply = await this.deps.db.message.findFirst({
      where: { conversationId, direction: 'outbound', authorType: 'agent' },
      orderBy: { createdAt: 'desc' },
      select: { readAt: true },
    })
    const read = reply?.readAt
      ? `A primeira resposta foi lida às ${formatInZone(reply.readAt, timezone, 'HH:mm')} e a pessoa não respondeu.`
      : 'A primeira resposta ainda não aparece como lida.'
    return [goal ? `${goal}.` : null, read].filter(Boolean).join(' ')
  }

  /**
   * After a touch goes out: the closing message while the window is still open, and when nothing
   * else fits, a task for a human at the moment the window closes. Both are cancelled if the
   * customer writes back.
   */
  private async scheduleNext(
    fu: {
      tenantId: string
      leadId: string
      scenario: string | null
      lead: { unitId: string; unit: { timezone: string } }
    },
    conversation: { id: string; lastInboundAt: Date | null; channel: { kind: string } },
  ) {
    const { db } = this.deps
    const closing = fu.scenario === CLOSING_SCENARIO
    const lastInbound = conversation.lastInboundAt
    if (!lastInbound || (!closing && !isInWindowScenario(fu.scenario))) return
    const ctx = agentContext(fu.tenantId)
    const policy = await loadFollowUpPolicy(db, fu.lead.unitId)
    const base = {
      leadId: fu.leadId,
      conversationId: conversation.id,
      unitId: fu.lead.unitId,
      timezone: fu.lead.unit.timezone,
      policy,
    }
    const sentSince = await db.followUp.count({
      where: { leadId: fu.leadId, status: 'sent', sentAt: { gt: lastInbound } },
    })
    if (!closing && sentSince < Math.min(TOUCHES_PER_SILENCE, policy.maxAttempts)) {
      const next = await db.$transaction((tx) =>
        FollowUpService.scheduleTx(tx, ctx, {
          ...base,
          scheduledAt: new Date(lastInbound.getTime() + CLOSING_AFTER_HOURS * 36e5),
          reason: 'cadence:closing',
          goal: CLOSING_GOAL,
          scenario: CLOSING_SCENARIO,
          strategy: 'text',
          fitWindowUntil: sessionWindowDeadline(conversation.channel.kind, lastInbound),
        }),
      )
      if (next) return
    }
    await db.$transaction((tx) =>
      FollowUpService.scheduleTx(tx, ctx, {
        ...base,
        scheduledAt: new Date(
          lastInbound.getTime() + WHATSAPP_SESSION_WINDOW_HOURS * 36e5 + 5 * 60000,
        ),
        reason: 'cadence:handover',
        goal: 'Retomadas automáticas sem resposta: passar o lead para um consultor',
        scenario: HANDOVER_SCENARIO,
        strategy: 'task_for_human',
        internal: true,
      }),
    )
  }
}
