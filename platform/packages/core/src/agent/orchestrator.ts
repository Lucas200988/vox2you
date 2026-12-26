import type { Prisma } from '@vox/db'
import {
  ClassificationSchema,
  ExtractionSchema,
  GenerationSchema,
  ValidationResultSchema,
  addBusinessMinutes,
  addDays,
  detectOptOut,
  formatInZone,
  isWithinRules,
  newId,
  normalizeWhitespace,
  toZoned,
  wrapUntrusted,
  type AgentAction,
  type Classification,
  type ValidationIssue,
} from '@vox/shared'
import { callJson } from './llm-json.js'
import { runGuardrails } from './guardrails.js'
import {
  loadMemory,
  renderFacts,
  renderHistory,
  renderLeadProfile,
  ConversationSummarizer,
} from './memory.js'
import { AgentTools } from './tools/index.js'
import type { LLMUsage } from '../providers/llm.js'
import type { MessagingProvider } from '../providers/messaging.js'
import type { AgentContext, AgentDeps, AgentRunInput, AgentRunResult, StepRecord } from './types.js'
import { ProductService } from '../catalog/product-service.js'
import { ConsentService } from '../crm/consent-service.js'
import { ConversationService } from '../crm/conversation-service.js'
import { LeadService } from '../crm/lead-service.js'
import { emitEvent } from '../events/outbox.js'
import { FollowUpService, loadFollowUpPolicy } from '../followup/service.js'
import {
  CALL_TASK_AFTER_BUSINESS_MINUTES,
  isInWindowScenario,
  planFollowUp,
} from '../followup/planner.js'
import { RETURN_PROMISED_TASK, bookingQuestion, claimsBooking, promisesReturn, resolveClaimedSlot } from './booking-claim.js'
import { AGENDA_DAYS, agendaGuide, offerSlots, wantedTime } from './slot-offer.js'
import { budgetStep, budgetStepOf, withBudgetStep } from './budget.js'
import {
  COURSE_OVERVIEW_MAX_CHARS,
  connectionHint,
  connectionState,
  courseOverviewDue,
  courseOverviewHint,
  courseOverviewOf,
  coursesPresented,
  mainCourse,
  openCourses,
  visitDeclined,
  visitDeclinedHint,
  visitDeclinedOf,
  withCourseOverview,
  withVisitDeclined,
} from './connection.js'
import {
  acceptedTier,
  hasPriceTiers,
  openCatalog,
  tablesAhead,
  tierAccess,
  tierHints,
} from './price-tiers.js'
import { adHint, loadAdContext, openingHint } from './opening.js'
import { splitBubbles, typingMs } from './pacing.js'
import { dropRepeatedOpener, replyTarget, styleHint } from './style.js'
import { splitSystemPrompt, type PromptParts } from './prompt-parts.js'
import { ackReaction, isClosingAck, leavesCustomerWaiting, restOf, settledHint } from './wrap-up.js'
import {
  MIN_STUDENT_AGE,
  audienceHint,
  audienceRule,
  audienceTopic,
  declinesAge,
  type AudienceTopic,
} from './audience.js'
import {
  PAYMENT_LINK_BY_TEAM,
  PAYMENT_LINK_QUESTION,
  claimsPaymentLink,
  closerBudgetHint,
  closerModeRules,
  closerObjectionHint,
  paymentLinkText,
  productsNamedIn,
  resolveEnrollment,
  type PaymentLinkAction,
} from './enrollment.js'
import type { AvailableSlot } from '../providers/calendar.js'
import { evaluateHandoff, isObjection, stillOvercoming } from '../handoff/rules.js'
import { KnowledgeSearchService } from '../knowledge/search-service.js'
import { PromptRegistry } from '../prompts/registry.js'
import { SalesBrainService } from '../sales-brain/service.js'
import { AppointmentService } from '../scheduling/appointment-service.js'
import { pickOwner } from '../crm/assignment.js'
import { computeLeadScore, DEFAULT_SCORING_WEIGHTS } from '../scoring/lead-scoring.js'
import { conversationAgentProfile, loadAgentSettings } from '../settings/agent-settings.js'
import { agentContext } from '../tenant/context.js'
import { isSessionWindowOpen, sessionWindowDeadline } from '../window/policy.js'
import { createTask } from '../crm/task-service.js'
import {
  applyBrandName,
  renderUnitInfo,
  unitDisplayName,
  visitConfirmationText,
} from './visit-info.js'
import { instagramUrl, readUnitInstagram } from '../settings/unit-instagram.js'
import { closedBetween, readUnitClosedDates } from '../settings/unit-closed-dates.js'

const COMMERCIAL_INTENTS = new Set([
  'info_request',
  'price_request',
  'schedule_request',
  'booking_request',
  'objection',
  'buying_signal',
  'b2b_inquiry',
  'follow_up_reply',
])
const HANDOFF_BRIDGE =
  'Perfeito. Vou te passar para um(a) consultor(a) da nossa equipe, que continua daqui com você em instantes.'
const SAFE_FALLBACK =
  'Deixa eu confirmar essa informação certinha com a equipe para não te passar nada errado. Já te retorno por aqui.'
const OPT_OUT_ACK =
  'Entendido, não vou mais te enviar mensagens. Se precisar de algo no futuro, é só chamar por aqui.'
const HANDED_BACK_HINT =
  'RETOMADA: você tinha avisado que um consultor assumiria a conversa, mas ela foi devolvida a você. Continue o atendimento com naturalidade, do ponto em que parou: responda o que ficou pendente no histórico e siga com o próximo passo. Não diga de novo que vai transferir, não prometa que um consultor vai responder e não comente a transferência. Se a pessoa ficou esperando, um pedido de desculpas curto pela demora basta.'
/** The customer's own words asking for a person */
const ASKS_FOR_PERSON =
  /\b(atendente|humano|humana|pessoa|algu[eé]m|consultor|consultora|vendedor|vendedora|gerente|respons[aá]vel)\b/i

/**
 * AgentOrchestrator — state machine that runs the reasoning pipeline for one inbound message.
 * Each step is timed, traced and recorded in AgentRun for auditing. Expensive steps are skipped
 * when the classification says they are unnecessary.
 */
export class AgentOrchestrator {
  constructor(private readonly deps: AgentDeps) {}

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const ctx = await this.init(input)
    const tctx = agentContext(input.tenantId)
    const { db, logger } = this.deps
    try {
      await this.step(ctx, 'normalize', async () => this.normalize(ctx))
      const gated = await this.step(ctx, 'gate', async () => this.gate(ctx))
      if (!gated) {
        // a person reacts to a first message before typing the answer
        await this.reactToFirstMessage(ctx)
        await this.step(ctx, 'classify', async () => this.classify(ctx))
        const c = ctx.classification!
        const shouldExtract =
          ctx.text.length > 12 &&
          !['greeting', 'smalltalk', 'opt_out', 'off_topic'].includes(c.intent)
        await this.step(
          ctx,
          'extract',
          async () =>
            shouldExtract
              ? this.extract(ctx)
              : (ctx.extraction = { facts: [], invalidatedKeys: [] }),
          !shouldExtract,
        )
        await this.step(ctx, 'stage', async () => this.suggestStage(ctx))
        const handoff = await this.step(ctx, 'handoff_rules', async () => this.checkHandoff(ctx))
        if (handoff) {
          ctx.decision = 'handoff'
          ctx.finalReply = HANDOFF_BRIDGE
        } else {
          await this.step(
            ctx,
            'retrieve',
            async () => this.retrieve(ctx),
            !c.needsKnowledge && !['info_request', 'objection', 'b2b_inquiry'].includes(c.intent),
          )
          await this.step(ctx, 'tools', async () => this.tools(ctx))
          await this.step(ctx, 'generate', async () => this.generate(ctx))
          await this.step(ctx, 'validate', async () => this.validate(ctx))
          await this.step(
            ctx,
            'llm_verify',
            async () => this.llmVerify(ctx),
            !this.needsLlmVerify(ctx),
          )
          await this.step(ctx, 'actions', async () => this.applyActions(ctx))
        }
      }
      const outboundMessageId = await this.step(
        ctx,
        'send',
        async () => this.send(ctx),
        input.dryRun === true,
      )
      const crm = await this.step(ctx, 'update_crm', async () => this.updateCrm(ctx))
      await this.step(ctx, 'summarize', async () => this.maybeSummarize(ctx), input.dryRun === true)

      const latencyMs = Date.now() - ctx.startedAt
      await db.agentRun.update({
        where: { id: ctx.runId },
        data: {
          status: 'completed',
          completedAt: new Date(),
          classification: (ctx.classification ?? undefined) as Prisma.InputJsonValue | undefined,
          extractedFacts: (ctx.extraction ?? undefined) as Prisma.InputJsonValue | undefined,
          retrieval: {
            query: ctx.text,
            hits: ctx.knowledge.map((k) => ({
              chunkId: k.chunkId,
              title: k.title,
              score: k.score,
            })),
            slots: ctx.slots?.length ?? 0,
            catalog: !!ctx.catalog,
          } as Prisma.InputJsonValue,
          sourceIds: ctx.knowledge.map((k) => k.chunkId),
          retrievalScore: ctx.retrievalConfidence,
          confidence: ctx.confidence,
          decision: ctx.decision,
          decisionReason: ctx.decisionReason,
          validation: (ctx.validation ?? undefined) as Prisma.InputJsonValue | undefined,
          replyText: ctx.finalReply,
          steps: ctx.steps as unknown as Prisma.InputJsonValue,
          model: ctx.model,
          inputTokens: ctx.usage.inputTokens,
          outputTokens: ctx.usage.outputTokens,
          costUsd: ctx.usage.costUsd,
          latencyMs,
          promptVersions: ctx.promptVersions,
          salesBrainVersion: ctx.salesBrainVersion,
          knowledgeVersion: ctx.knowledge.length
            ? ctx.knowledge.map((k) => `${k.documentId.slice(0, 8)}:v${k.version}`).join(',')
            : null,
          leadId: ctx.memory.lead?.id ?? null,
          toolCalls: {
            create: ctx.toolCalls.map((t) => ({
              name: t.name,
              input: t.input as Prisma.InputJsonValue,
              output: (t.output ?? undefined) as Prisma.InputJsonValue | undefined,
              error: t.error ?? null,
              durationMs: t.ms,
            })),
          },
        },
      })
      ctx.trace.end({
        output: { decision: ctx.decision, reply: ctx.finalReply, confidence: ctx.confidence },
        metadata: { costUsd: ctx.usage.costUsd, latencyMs },
      })
      if (ctx.decision === 'blocked') {
        await db.$transaction((tx) =>
          emitEvent(tx, {
            type: 'agent.validation_blocked',
            tenantId: input.tenantId,
            unitId: input.unitId,
            aggregateType: 'conversation',
            aggregateId: input.conversationId,
            payload: { runId: ctx.runId, issues: ctx.validation?.issues ?? [] },
            actor: 'agent',
          }),
        )
      }
      await db.$transaction((tx) =>
        emitEvent(tx, {
          type: 'agent.run_completed',
          tenantId: input.tenantId,
          unitId: input.unitId,
          aggregateType: 'conversation',
          aggregateId: input.conversationId,
          payload: {
            runId: ctx.runId,
            decision: ctx.decision,
            intent: ctx.classification?.intent ?? null,
            costUsd: ctx.usage.costUsd,
            latencyMs,
            leadId: ctx.memory.lead?.id ?? null,
            contactId: ctx.memory.contact.id,
          },
          actor: 'agent',
        }),
      )
      void this.deps.providers.trace.flush().catch(() => undefined)

      return {
        runId: ctx.runId,
        decision: ctx.decision,
        decisionReason: ctx.decisionReason,
        reply: ctx.finalReply,
        actions: ctx.actions,
        classification: ctx.classification,
        extraction: ctx.extraction,
        validation: ctx.validation,
        confidence: ctx.confidence,
        retrievalConfidence: ctx.retrievalConfidence,
        sourceIds: ctx.knowledge.map((k) => k.chunkId),
        knowledge: ctx.knowledge.map((k) => ({
          chunkId: k.chunkId,
          title: k.title,
          score: k.score,
        })),
        catalogUsed: !!ctx.catalog,
        slots: ctx.slotOffer?.picks ?? ctx.slots,
        steps: ctx.steps,
        usage: ctx.usage,
        latencyMs,
        model: ctx.model,
        handoffReason: ctx.handoffReason,
        outboundMessageId: outboundMessageId ?? null,
        leadId: ctx.memory.lead?.id ?? null,
        score: crm?.score ?? null,
        scoreReasons: crm?.scoreReasons ?? [],
        stage: crm?.stage ?? ctx.memory.lead?.stageKey ?? null,
        nextBestAction: crm?.nextBestAction ?? null,
        followUpAt: crm?.followUpAt ?? null,
      }
    } catch (err) {
      logger.error(
        { err, runId: ctx.runId, conversationId: input.conversationId },
        'agent run failed',
      )
      await db.agentRun
        .update({
          where: { id: ctx.runId },
          data: {
            status: 'failed',
            error: (err as Error).message,
            completedAt: new Date(),
            steps: ctx.steps as unknown as Prisma.InputJsonValue,
            latencyMs: Date.now() - ctx.startedAt,
          },
        })
        .catch(() => undefined)
      ctx.trace.end({ level: 'ERROR', statusMessage: (err as Error).message })
      throw err
    } finally {
      // tctx retained for future per-run auditing hooks
      void tctx
    }
  }

  // ───────────────────────────── init & helpers ─────────────────────────────

  private async init(input: AgentRunInput): Promise<AgentContext> {
    const { db, providers, prompts } = this.deps
    const unit = await db.unit.findFirst({
      where: { id: input.unitId, tenantId: input.tenantId },
      select: {
        id: true,
        name: true,
        city: true,
        state: true,
        address: true,
        latitude: true,
        longitude: true,
        phone: true,
        timezone: true,
        settings: true,
      },
    })
    if (!unit) throw new Error(`Unit ${input.unitId} not found for tenant`)
    const { settings: unitSettings, ...unitData } = unit
    const instagram = readUnitInstagram(unitSettings)
    // same calendar the booking uses: the default one, else the first
    const calendar = await db.calendar.findFirst({
      where: { unitId: input.unitId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: { slotDurationMin: true },
    })
    // the channel decides which of the unit's agents answers (its own settings and playbook)
    const profile = await conversationAgentProfile(db, input.conversationId)
    const settings = await loadAgentSettings(db, input.unitId, providers.models, profile)
    if (input.overrides?.persona) settings.persona = input.overrides.persona
    if (input.overrides?.model)
      settings.models = { ...settings.models, generate: input.overrides.model }
    const { brain, version } = await new SalesBrainService(db).resolve(
      input.unitId,
      input.env ?? 'production',
      profile,
      settings.salesMode,
    )
    const memory = await loadMemory(db, input.conversationId)
    // only a contact that came from an ad has one to look up
    const ad =
      memory.contact.source === 'click_to_whatsapp'
        ? await loadAdContext(db, memory.contact.id).catch(() => null)
        : null
    const runId = newId()
    await db.agentRun.create({
      data: {
        id: runId,
        tenantId: input.tenantId,
        unitId: input.unitId,
        conversationId: input.conversationId,
        leadId: memory.lead?.id ?? null,
        inboundMessageId: input.inboundMessageId ?? null,
        kind: input.kind,
        status: 'running',
      },
    })
    const trace = providers.trace.startTrace({
      traceId: runId,
      name: `agent.${input.kind}`,
      tenantId: input.tenantId,
      unitId: input.unitId,
      conversationId: input.conversationId,
      leadId: memory.lead?.id,
      messageId: input.inboundMessageId ?? undefined,
      metadata: { env: input.env ?? 'production' },
    })
    await db.agentRun.update({ where: { id: runId }, data: { traceId: trace.traceId } })
    void prompts
    return {
      input,
      deps: this.deps,
      runId,
      startedAt: Date.now(),
      trace,
      settings,
      unit: {
        ...unitData,
        visitDurationMin: calendar?.slotDurationMin ?? null,
        instagramUrl: instagram ? instagramUrl(instagram) : null,
        closedDates: readUnitClosedDates(unitSettings),
      },
      salesBrain: brain,
      salesBrainVersion: version,
      promptVersions: {},
      text: input.text,
      memory,
      ad,
      classification: null,
      extraction: null,
      catalog: null,
      knowledge: [],
      retrievalConfidence: 0,
      slots: null,
      slotOffer: null,
      generation: null,
      validation: null,
      finalReply: null,
      actions: [],
      decision: 'reply',
      decisionReason: null,
      confidence: 0,
      steps: [],
      stepUsage: {},
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      model: null,
      handoffReason: null,
      stageSuggestion: null,
      toolCalls: [],
    }
  }

  private async step<T>(
    ctx: AgentContext,
    name: string,
    fn: () => Promise<T>,
    skip = false,
  ): Promise<T | undefined> {
    const started = Date.now()
    if (skip) {
      ctx.steps.push({ name, ms: 0, skipped: true })
      return undefined
    }
    const span = ctx.trace.span({ name })
    try {
      const result = await fn()
      // the model calls of the step were accounted while it ran
      const rec: StepRecord = { name, ms: Date.now() - started, ...ctx.stepUsage[name] }
      ctx.steps.push(rec)
      span.end({ output: summarizeForTrace(result) })
      return result
    } catch (err) {
      ctx.steps.push({ name, ms: Date.now() - started, note: `error: ${(err as Error).message}` })
      span.end({ level: 'ERROR', statusMessage: (err as Error).message })
      throw err
    }
  }

  private account(
    ctx: AgentContext,
    stepName: string,
    res: { usage: LLMUsage; costUsd: number; model: string },
  ) {
    ctx.usage.inputTokens += res.usage.inputTokens
    ctx.usage.outputTokens += res.usage.outputTokens
    ctx.usage.costUsd += res.costUsd
    // Per step, for the audit. The step's record is only written when the step ends, so the numbers
    // wait here; a reply written twice (the first one rejected by the validation) counts both calls.
    const used = (ctx.stepUsage[stepName] ??= {
      model: res.model,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
    })
    used.model = res.model
    used.tokensIn += res.usage.inputTokens
    used.tokensOut += res.usage.outputTokens
    used.costUsd = Number((used.costUsd + res.costUsd).toFixed(6))
    if (res.usage.cacheReadTokens)
      used.cacheRead = (used.cacheRead ?? 0) + res.usage.cacheReadTokens
    if (res.usage.cacheWriteTokens)
      used.cacheWrite = (used.cacheWrite ?? 0) + res.usage.cacheWriteTokens
    const rec = ctx.steps.find((s) => s.name === stepName)
    if (rec) Object.assign(rec, used)
    ctx.trace
      .generation({ name: stepName, model: res.model })
      .end({ model: res.model, usage: res.usage, costUsd: res.costUsd })
  }

  private async prompt(ctx: AgentContext, key: Parameters<PromptRegistry['resolve']>[1]) {
    const p = await this.deps.prompts.resolve(
      ctx.input.tenantId,
      key,
      ctx.input.env ?? 'production',
      key === 'conversation.system' ? ctx.input.overrides?.promptVersion : undefined,
    )
    ctx.promptVersions[key] = p.version
    return p
  }

  // ───────────────────────────── steps ─────────────────────────────

  private normalize(ctx: AgentContext) {
    ctx.text = normalizeWhitespace(ctx.input.text).slice(0, 4000)
  }

  /** Returns true when the pipeline must stop before classification. */
  private async gate(ctx: AgentContext): Promise<boolean> {
    const { db } = this.deps
    const m = ctx.memory
    if (ctx.input.kind !== 'playground' && m.conversation.mode !== 'ai') {
      ctx.decision = 'silent'
      ctx.decisionReason = `conversation_mode:${m.conversation.mode}`
      return true
    }
    // a contact taken out of the sales flow in the CRM stays silent in every conversation, new ones too
    if (ctx.input.kind !== 'playground' && m.contact.nonCommercialReason) {
      ctx.decision = 'silent'
      ctx.decisionReason = `non_commercial:${m.contact.nonCommercialReason}`
      return true
    }
    if (!ctx.settings.enabled && ctx.input.kind !== 'playground') {
      ctx.decision = 'silent'
      ctx.decisionReason = 'agent_disabled'
      return true
    }
    if (detectOptOut(ctx.text)) {
      ctx.classification = {
        intent: 'opt_out',
        secondaryIntents: [],
        sentiment: 'neutral',
        urgency: 'low',
        signals: [],
        profileType: 'unknown',
        needsKnowledge: false,
        needsCatalog: false,
        needsCalendar: false,
        requestsHuman: false,
        isEmotional: false,
        mentionsProducts: [],
        confidence: 1,
      }
      ctx.finalReply = OPT_OUT_ACK
      ctx.decision = 'reply'
      ctx.decisionReason = 'opt_out'
      ctx.confidence = 1
      if (!ctx.input.dryRun) {
        await db.$transaction((tx) =>
          ConsentService.optOutMarketing(
            tx,
            agentContext(ctx.input.tenantId),
            m.contact.id,
            ctx.text,
          ),
        )
      }
      return true
    }
    // "ok", "obrigada", "até segunda" when nothing is pending (visit booked, next step ours, goodbye
    // said): a person does not write again, so no reply is written. The message gets a reaction.
    const rest = isClosingAck(ctx.text)
      ? restOf({
          recent: m.recent,
          inboundId: ctx.input.inboundMessageId,
          hasAppointment: Boolean(m.upcomingAppointment),
        })
      : null
    if (rest) {
      ctx.rest = rest
      ctx.decision = 'silent'
      ctx.decisionReason = `closing_ack:${rest}`
      ctx.confidence = 1
      await this.reactToClosingAck(ctx)
      return true
    }
    if (
      ctx.input.kind !== 'playground' &&
      ctx.settings.businessHours.length &&
      !isWithinRules(new Date(), ctx.unit.timezone, ctx.settings.businessHours) &&
      ctx.settings.outOfHoursMessage
    ) {
      const recentOoh = m.recent.some(
        (r) =>
          r.direction === 'outbound' &&
          r.text === ctx.settings.outOfHoursMessage &&
          Date.now() - r.createdAt.getTime() < 12 * 36e5,
      )
      if (!recentOoh) {
        ctx.finalReply = ctx.settings.outOfHoursMessage
        ctx.decision = 'reply'
        ctx.decisionReason = 'out_of_hours'
        ctx.confidence = 1
        return true
      }
    }
    return false
  }

  private async classify(ctx: AgentContext) {
    const { providers, db } = this.deps
    const prompt = await this.prompt(ctx, 'classify.intent')
    const products = await db.product.findMany({
      where: {
        tenantId: ctx.input.tenantId,
        status: 'active',
        OR: [{ unitId: ctx.input.unitId }, { unitId: null }],
      },
      select: { slug: true, name: true },
    })
    const user = PromptRegistry.render(prompt.content, {
      products: products.map((p) => `${p.slug} (${p.name})`).join(', '),
      signals_catalog: SalesBrainService.signalsCatalog(ctx.salesBrain),
      facts: renderFacts(ctx.memory.facts),
      recent_history: this.history(ctx, 8, 2500),
    })
    const res = await callJson(providers.llm, {
      model: ctx.settings.models.classify,
      task: 'classify',
      user: `${user}\n\n${wrapUntrusted('customer_message', ctx.text)}`,
      schema: ClassificationSchema,
      schemaName: 'classification',
      maxTokens: 512,
      metadata: { runId: ctx.runId },
    })
    this.account(ctx, 'classify', res.response)
    ctx.classification = res.data ?? {
      intent: 'unknown',
      secondaryIntents: [],
      sentiment: 'neutral',
      urgency: 'low',
      signals: [],
      profileType: 'unknown',
      needsKnowledge: true,
      needsCatalog: true,
      needsCalendar: false,
      requestsHuman: false,
      isEmotional: false,
      mentionsProducts: [],
      confidence: 0.3,
    }
    // Deterministic reinforcement of cheap signals
    const lower = ctx.text.toLowerCase()
    if (/\b(pre[cç]o|valor|quanto custa|investimento|mensalidade|parcel)/.test(lower))
      ctx.classification.needsCatalog = true
    if (/\b(hor[aá]rio|turma|dias?|quando come[cç]a|per[ií]odo)\b/.test(lower))
      ctx.classification.needsCatalog = true
    if (/\b(agendar|marcar|visita|aula experimental|conhecer a escola|passar a[ií])\b/.test(lower))
      ctx.classification.needsCalendar = true
    if (wantsPerson(lower)) ctx.classification.requestsHuman = true
    if (
      /desconto|faz por menos|abatimento/.test(lower) &&
      !ctx.classification.signals.includes('discount_request')
    )
      ctx.classification.signals.push('discount_request')
    if (justHandedBack(ctx.memory.recent))
      ctx.classification = ownHumanRequest(ctx.classification, ctx.text)
    // the closer answers "depende do orçamento" by asking the range and then offering what fits
    ctx.classification = withBudgetStep(
      ctx.classification,
      ctx.settings.salesMode === 'closer'
        ? budgetStep({
            text: ctx.text,
            classification: ctx.classification,
            recent: ctx.memory.recent,
            facts: ctx.memory.facts,
            history: ctx.memory.budget,
          })
        : null,
    )
    // a closer whose invitation to the visit is refused or put off presents the main course instead
    ctx.classification = withVisitDeclined(
      ctx.classification,
      ctx.settings.salesMode === 'closer' &&
        !budgetStepOf(ctx.classification) &&
        visitDeclined({
          state: connectionState(ctx.memory.recent, ctx.settings.visitLabel),
          resisting: isObjection(ctx.classification),
          hasAppointment: Boolean(ctx.memory.upcomingAppointment),
        }),
    )
    // an SDR whose invitation is not accepted presents the courses once, as the consultant does
    ctx.classification = withCourseOverview(
      ctx.classification,
      ctx.settings.salesMode === 'sdr' &&
        courseOverviewDue({
          recent: ctx.memory.recent,
          visitLabel: ctx.settings.visitLabel,
          text: ctx.text,
          classification: ctx.classification,
          resisting: isObjection(ctx.classification),
          hasAppointment: Boolean(ctx.memory.upcomingAppointment),
          presented: ctx.memory.courseOverviews > 0,
        }),
    )
  }

  /**
   * SDR: the courses this reply presents because the visit was not accepted, or null on any other
   * turn (and when a consultant already presented them by hand in this conversation).
   */
  private overviewCourses(ctx: AgentContext) {
    if (ctx.settings.salesMode !== 'sdr' || !courseOverviewOf(ctx.classification)) return null
    const courses = openCourses(ctx.catalog ?? [])
    const names = courses.map((p) => p.name)
    return coursesPresented(ctx.memory.recent, names) ? null : courses
  }

  /**
   * The conversation as the models read it. The agent is the one answering, so a hand-off announced
   * earlier is marked as over.
   */
  private history(ctx: AgentContext, last: number, maxChars: number): string {
    return renderHistory(ctx.memory.recent.slice(-last), maxChars, { handedBack: true })
  }

  private async extract(ctx: AgentContext) {
    const { providers, db } = this.deps
    const prompt = await this.prompt(ctx, 'extract.facts')
    const products = await db.product.findMany({
      where: {
        tenantId: ctx.input.tenantId,
        status: 'active',
        OR: [{ unitId: ctx.input.unitId }, { unitId: null }],
      },
      select: { slug: true, name: true },
    })
    const user = PromptRegistry.render(prompt.content, {
      known_facts: renderFacts(ctx.memory.facts),
      recent_history: this.history(ctx, 6, 2000),
      products: products.map((p) => p.slug).join(', '),
    })
    const res = await callJson(providers.llm, {
      model: ctx.settings.models.extract,
      task: 'extract',
      user: `${user}\n\n${wrapUntrusted('customer_message', ctx.text)}`,
      schema: ExtractionSchema,
      schemaName: 'extraction',
      maxTokens: 600,
      metadata: { runId: ctx.runId },
    })
    this.account(ctx, 'extract', res.response)
    ctx.extraction = res.data ?? { facts: [], invalidatedKeys: [] }
    // Signal → fact mapping from the Sales Brain (deterministic, cheap)
    for (const sig of ctx.classification?.signals ?? []) {
      const def = ctx.salesBrain.signals.find((s) => s.key === sig)
      if (
        def?.factKey &&
        def.factValue &&
        !ctx.extraction.facts.some((f) => f.key === def.factKey && f.value === def.factValue)
      ) {
        ctx.extraction.facts.push({
          key: def.factKey as never,
          value: def.factValue,
          source: 'inferred',
          confidence: 0.6,
        })
      }
    }
    if (
      ctx.classification?.profileType === 'b2b' &&
      !ctx.extraction.facts.some((f) => f.key === 'profile_type')
    )
      ctx.extraction.facts.push({
        key: 'profile_type',
        value: 'b2b',
        source: 'inferred',
        confidence: 0.7,
      })
  }

  private suggestStage(ctx: AgentContext) {
    const c = ctx.classification!
    const facts = [
      ...ctx.memory.facts.map((f) => f.key),
      ...(ctx.extraction?.facts.map((f) => f.key) ?? []),
    ]
    let stage: string | null = null
    const sdr = ctx.settings.salesMode === 'sdr'
    // SDR: there is no "offer"/"negotiation" by chat — every commercial signal points to the visit.
    if (c.intent === 'buying_signal') stage = sdr ? 'scheduling' : 'negotiation'
    else if (c.intent === 'booking_request' || c.needsCalendar) stage = 'scheduling'
    else if (c.intent === 'price_request') stage = sdr ? 'discovery' : 'offer'
    else if (facts.includes('pain') || facts.includes('goal')) stage = 'discovery'
    else if (COMMERCIAL_INTENTS.has(c.intent) || c.intent === 'greeting') stage = 'conversing'
    ctx.stageSuggestion = stage
  }

  /**
   * The customer is objecting and the agent still has attempts left before a consultant takes over,
   * or the agent is in the middle of the budget conversation: either way the reply is its to send.
   */
  private overcoming(ctx: AgentContext): boolean {
    return (
      Boolean(budgetStepOf(ctx.classification)) ||
      visitDeclinedOf(ctx.classification) ||
      courseOverviewOf(ctx.classification) ||
      stillOvercoming({
        objection: Boolean(ctx.objection),
        objectionAttempts: ctx.memory.objectionAttempts,
        rules: ctx.settings.handoffRules,
      })
    )
  }

  private checkHandoff(ctx: AgentContext): boolean {
    const c = ctx.classification!
    // the budget steps and the course presented after a refused visit are the agent's own turns
    const budget = Boolean(budgetStepOf(c)) || visitDeclinedOf(c)
    // asking the price again after the visit was offered is resistance to the visit, like any objection
    const objection =
      !budget && (isObjection(c) || (c.intent === 'price_request' && ctx.memory.priceAsks > 0))
    const limit = ctx.settings.handoffRules.onObjectionAttempts ?? 0
    ctx.objection =
      objection && limit > 0 ? { attempt: ctx.memory.objectionAttempts + 1, limit } : null
    const decision = evaluateHandoff({
      objection,
      objectionAttempts: ctx.memory.objectionAttempts,
      classification: c,
      text: ctx.text,
      confidence: c.confidence,
      minConfidence: Math.min(ctx.settings.minConfidence, 0.35), // classification confidence gate is looser than reply confidence
      consecutiveBlockedRuns: ctx.memory.consecutiveBlockedRuns,
      leadScore: ctx.memory.lead?.score ?? 0,
      rules: ctx.settings.handoffRules,
      signals: c.signals,
      answeringAgentQuestion: answersAgentQuestion(ctx.memory.recent),
      handedBack: justHandedBack(ctx.memory.recent),
      // presenting the courses after a refused visit is the agent's own turn too
      budgetStep: budget || courseOverviewOf(c),
    })
    if (decision.handoff) {
      ctx.handoffReason = decision.reason ?? decision.code ?? 'handoff'
      ctx.decisionReason = decision.code ?? 'handoff'
      ctx.confidence = 1
    }
    return decision.handoff
  }

  private async retrieve(ctx: AgentContext) {
    const { providers, db } = this.deps
    const search = new KnowledgeSearchService(db, providers.embedding)
    const productId =
      ctx.memory.lead?.interestProductId ?? ctx.memory.lead?.recommendedProductId ?? null
    const started = Date.now()
    const hits = await search.search({
      tenantId: ctx.input.tenantId,
      unitId: ctx.input.unitId,
      query: ctx.text,
      productId,
      limit: 6,
    })
    ctx.toolCalls.push({
      name: 'search_knowledge',
      input: { query: ctx.text, productId },
      output: hits.map((h) => ({ chunkId: h.chunkId, title: h.title, score: h.score })),
      ms: Date.now() - started,
    })
    ctx.knowledge = hits
    ctx.retrievalConfidence = KnowledgeSearchService.retrievalConfidence(hits)
  }

  private async tools(ctx: AgentContext) {
    const { db, providers } = this.deps
    const c = ctx.classification!
    const tools = new AgentTools({
      db,
      providers,
      ctx: agentContext(ctx.input.tenantId),
      unitId: ctx.input.unitId,
      contactId: ctx.memory.contact.id,
      leadId: ctx.memory.lead?.id ?? null,
      timezone: ctx.unit.timezone,
    })
    // Catalog is always loaded: it is cheap (DB) and required for grounding validation of any price/time mention.
    const catalog = await tools.getCatalog()
    ctx.toolCalls.push(catalog)
    ctx.catalog = catalog.output ?? []
    ctx.tiers = await this.priceTiers(ctx)
    // Both modes can invite to the visit at any point (the closer when the lead wants to see the
    // school before deciding), so slots are always on hand (cheap: internal calendar / cached).
    void c
    const timezone = ctx.unit.timezone
    // to the end of the last day, so that no day of the window comes cut short
    const until = toZoned(addDays(new Date(), AGENDA_DAYS), timezone).endOf('day')
    const slots = await tools.getAvailableSlots({ toIso: until.toJSDate().toISOString() })
    ctx.slots = slots.output ?? []
    // The day and the time the person asked for lead the times offered ("amanhã" counts from the
    // day it was written); the nearest times alone would hide every other day of the calendar
    const asked = ctx.memory.recent
      .filter((m) => m.direction === 'inbound')
      .slice(-4)
      .map((m) => ({ text: m.text, at: m.createdAt }))
    const wanted = wantedTime([...asked, { text: ctx.text, at: new Date() }], timezone)
    // a day asked for beyond the window is looked up as well, so it is booked like any other
    const windowEnd = until.toISODate() ?? ''
    const reach = toZoned(addDays(new Date(), 60), timezone).toISODate() ?? ''
    for (const day of wanted.days.filter((d) => d > windowEnd && d <= reach).slice(0, 2)) {
      const fromIso = toZoned(new Date(`${day}T12:00:00Z`), timezone).startOf('day').toJSDate().toISOString()
      const extra = await tools.getAvailableSlots({ fromIso, days: 1 })
      ctx.slots.push(...(extra.output ?? []))
    }
    ctx.slotOffer = { wanted, picks: offerSlots(ctx.slots, timezone, wanted) }
    // the audit keeps the times the agent was shown first, not the hundreds of the whole window
    ctx.toolCalls.push({ ...slots, output: ctx.slotOffer.picks.map((s) => s.start.toISOString()) })
  }

  /** The calendar as the agent reads it: the times to offer first, then every open day. */
  private slotsBlock(ctx: AgentContext): string {
    const timezone = ctx.unit.timezone
    const all = ctx.slots ?? []
    const picks = ctx.slotOffer?.picks ?? all.slice(0, 8)
    const today = toZoned(new Date(), timezone).toISODate() ?? ''
    const windowEnd = toZoned(addDays(new Date(), AGENDA_DAYS), timezone).toISODate() ?? ''
    const guide = agendaGuide({
      slots: all,
      timezone,
      wanted: ctx.slotOffer?.wanted ?? null,
      closed: closedBetween(ctx.unit.closedDates, today, windowEnd),
    })
    return `Horários disponíveis (ofereça primeiro estes; para agendar, use a ação book_appointment com o iso exato, também na primeira visita: reschedule_appointment só vale para quem já tem visita agendada. Nunca diga que reservou, agendou ou confirmou um horário sem incluir essa ação na mesma resposta. Ao agendar, responda só com uma frase curta e calorosa: o sistema anexa automaticamente a confirmação com data, endereço, link do mapa, duração e orientações, então não repita esses dados):\n${AgentTools.renderSlots(picks, timezone, picks.length)}${guide ? `\n${guide}` : ''}`
  }

  /**
   * Closer with more than one price table: which tables this reply may use. The full price is
   * always open; the others open one at a time, from what the customer already heard and how they
   * answer now. Null when the unit has a single table (or the agent does not quote at all).
   */
  private async priceTiers(ctx: AgentContext) {
    if (ctx.settings.salesMode !== 'closer' || !ctx.catalog || !hasPriceTiers(ctx.catalog))
      return null
    const sent = await this.deps.db.message.findMany({
      where: { conversationId: ctx.input.conversationId, direction: 'outbound' },
      orderBy: { createdAt: 'desc' },
      take: 80,
      select: { text: true },
    })
    return tierAccess({
      catalog: ctx.catalog,
      sentTexts: sent.map((m) => m.text ?? ''),
      text: ctx.text,
      classification: ctx.classification,
      attempt: ctx.objection?.attempt ?? ctx.memory.objectionAttempts + 1,
      limit: ctx.settings.handoffRules.onObjectionAttempts ?? 0,
      valueDefended: ctx.memory.priceObjections > 0,
    })
  }

  /** The catalog as far as this reply may quote it and enroll with it. */
  private pricedCatalog(ctx: AgentContext) {
    return ctx.catalog && ctx.tiers ? openCatalog(ctx.catalog, ctx.tiers) : ctx.catalog
  }

  /**
   * The unit's sales brain and catalog: the same for every message, so they open the cached prefix
   * and the template points to them. The fixed instructions follow (`systemParts`).
   */
  private referencePrefix(ctx: AgentContext): string {
    const sdr = ctx.settings.salesMode === 'sdr'
    const catalog = ctx.catalog
      ? AgentTools.renderCatalog(ctx.catalog, { hidePricing: sdr })
      : '(catálogo indisponível — não cite valores)'
    return [
      'MATERIAL DE REFERÊNCIA DA UNIDADE (usado pelas instruções que vêm a seguir):',
      `<sales_brain>\n${SalesBrainService.render(ctx.salesBrain)}\n</sales_brain>`,
      `<catalog>\n${catalog}\n</catalog>`,
    ].join('\n\n')
  }

  /**
   * The system prompt in two parts: what is the same for every message of this agent, which goes in
   * the cached prefix after the reference material, and what belongs to this message alone
   * (agent/prompt-parts.ts).
   */
  private systemParts(ctx: AgentContext, promptContent: string, hints: string[] = []): PromptParts {
    const c = ctx.classification!
    const sdr = ctx.settings.salesMode === 'sdr'
    // nothing in this list may depend on the lead, the message or the clock: it is cached
    const stableHints = [
      sdr
        ? sdrModeRules(ctx.settings.visitLabel)
        : closerModeRules(ctx.settings.visitLabel, mainCourse(ctx.catalog ?? [])?.name),
      !sdr && ctx.settings.paymentInstructions
        ? `Depois do pagamento (o sistema já envia este texto junto com o link; use para responder dúvidas): ${ctx.settings.paymentInstructions}`
        : '',
      renderUnitInfo(ctx.unit, {
        businessHours: ctx.settings.businessHours,
        visitInstructions: ctx.settings.visitInstructions,
        visitLabel: ctx.settings.visitLabel,
        visitDurationMin: ctx.unit.visitDurationMin,
        instagramUrl: ctx.unit.instagramUrl,
      }),
    ].filter(Boolean)
    const messageHints = [
      ctx.memory.upcomingAppointment
        ? `VISITA JÁ AGENDADA: ${formatInZone(ctx.memory.upcomingAppointment.startsAt, ctx.unit.timezone, "EEEE dd/MM 'às' HH:mm")} (iso: ${ctx.memory.upcomingAppointment.startsAt.toISOString()}). Se a pessoa quiser mudar o horário, ofereça opções da lista de horários disponíveis e use a ação reschedule_appointment com o iso exato do novo horário. Se quiser cancelar, use cancel_appointment e ofereça reagendar depois. Não crie uma segunda visita.`
        : '',
      `Intenção detectada: ${c.intent}${c.signals.length ? ` | sinais: ${c.signals.join(', ')}` : ''} | sentimento: ${c.sentiment}`,
      ctx.slots ? this.slotsBlock(ctx) : '',
      adHint(ctx.ad ?? null),
      // nobody has answered this person yet (whether they wrote one message or three in a row)
      ctx.memory.outboundCount === 0
        ? openingHint({
            agentName: ctx.settings.agentName,
            unitName: unitDisplayName(ctx.unit.name),
            firstName: ctx.memory.contact.firstName,
            ad: ctx.ad ?? null,
            direct: DIRECT_INTENTS.has(c.intent),
          })
        : '',
      ...hints,
    ].filter(Boolean)
    return splitSystemPrompt({
      template: promptContent,
      stable: {
        agent_name: ctx.settings.agentName,
        unit_name: ctx.unit.name,
        unit_city: ctx.unit.city ?? '',
        persona: ctx.settings.persona ?? '',
        tone: ctx.settings.tone ?? '',
        sales_brain:
          '(conteúdo completo no bloco <sales_brain> do material de referência, no início)',
        catalog_summary:
          '(conteúdo completo no bloco <catalog> do material de referência, no início)',
        // what an ordinary message aims at; the configured maximum is enforced by the guardrails
        max_chars: replyTarget(ctx.settings.maxReplyChars),
        max_questions: ctx.settings.maxQuestionsPerReply,
      },
      perMessage: {
        now: formatInZone(new Date(), ctx.unit.timezone, 'EEEE, dd/MM/yyyy HH:mm'),
        stage: ctx.memory.lead
          ? `${ctx.memory.lead.stageName} (${ctx.memory.lead.stageKey})`
          : 'novo',
        lead_profile: renderLeadProfile(ctx.memory),
        facts: renderFacts([
          ...ctx.memory.facts,
          ...(ctx.extraction?.facts.map((f) => ({
            id: '',
            key: f.key,
            value: f.value,
            source: f.source,
            confidence: f.confidence,
          })) ?? []),
        ]),
        conversation_summary: ctx.memory.conversation.summary ?? '(conversa recente, sem resumo)',
        knowledge: ctx.knowledge.length
          ? KnowledgeSearchService.render(ctx.knowledge)
          : '(nenhum trecho relevante recuperado — não invente detalhes de metodologia/política)',
      },
      stableHints,
      messageHints,
    })
  }

  /** What the customer's message says about the age of whoever would take the course, if anything. */
  private audience(ctx: AgentContext): AudienceTopic | null {
    const asked = ctx.memory.recent.findLast((m) => m.direction === 'outbound')?.text
    return audienceTopic(ctx.text, asked)
  }

  private async generate(ctx: AgentContext, feedback?: ValidationIssue[]) {
    const { providers } = this.deps
    const prompt = await this.prompt(ctx, 'conversation.system')
    const hints = feedback?.length
      ? [
          `ATENÇÃO: a resposta anterior foi rejeitada pela validação: ${feedback.map((i) => i.message).join('; ')}. Reescreva corrigindo esses pontos e sem citar valores/horários que não estejam no catálogo.`,
        ]
      : []
    const closer = ctx.settings.salesMode === 'closer'
    const budget = budgetStepOf(ctx.classification)
    const planB = visitDeclinedOf(ctx.classification)
    const overview = this.overviewCourses(ctx)
    if (budget) hints.push(closerBudgetHint(budget))
    else if (planB)
      hints.push(visitDeclinedHint(ctx.settings.visitLabel, mainCourse(ctx.catalog ?? [])))
    else if (overview) hints.push(courseOverviewHint(ctx.settings.visitLabel, overview))
    else if (ctx.objection)
      hints.push(
        closer
          ? closerObjectionHint(ctx.objection.attempt, ctx.objection.limit)
          : objectionHint(ctx.objection.attempt, ctx.objection.limit),
      )
    const inbound = await this.inboundMessage(ctx)
    if (ctx.settings.reactions && inbound?.providerMessageId && !ctx.reacted)
      hints.push(REACTION_HINT)
    if (this.voiceWanted(ctx, inbound)) hints.push(VOICE_HINT)
    if (justHandedBack(ctx.memory.recent)) hints.push(HANDED_BACK_HINT)
    if (ctx.catalog && ctx.tiers) hints.push(...tierHints(ctx.catalog, ctx.tiers))
    // the message is about age: the audience rule comes to the front of this reply
    const audience = this.audience(ctx)
    if (audience) hints.push(audienceHint(audience, ctx.settings.visitLabel))
    // a course for someone under the age the unit takes: no invitation to the visit is due
    const underAge = audience?.age != null && audience.age < MIN_STUDENT_AGE
    // three discovery questions at most, then the invitation to the visit
    const connection =
      budget || planB || overview || ctx.objection || underAge
        ? null
        : connectionHint({
            state: connectionState(ctx.memory.recent, ctx.settings.visitLabel),
            visitLabel: ctx.settings.visitLabel,
            hasAppointment: Boolean(ctx.memory.upcomingAppointment),
            direct: DIRECT_INTENTS.has(ctx.classification?.intent ?? 'unknown'),
            hasSlots: Boolean(ctx.slots?.length),
          })
    if (connection) hints.push(connection)
    // with the visit booked there is nothing left to ask: the reply answers and lets the talk end
    const settled = Boolean(ctx.memory.upcomingAppointment)
    if (settled) hints.push(settledHint(ctx.settings.visitLabel))
    hints.push(
      styleHint({
        recent: ctx.memory.recent,
        firstName: ctx.memory.contact.firstName,
        target: replyTarget(ctx.settings.maxReplyChars),
        max: ctx.settings.maxReplyChars,
        closer,
        settled,
        twoMessages: ctx.settings.humanPacing,
        ...(overview ? { longer: COURSE_OVERVIEW_MAX_CHARS } : {}),
      }),
    )
    const parts = this.systemParts(ctx, prompt.content, hints)
    const model =
      ctx.classification &&
      !COMMERCIAL_INTENTS.has(ctx.classification.intent) &&
      ctx.classification.intent !== 'unknown' &&
      ctx.classification.intent !== 'complaint'
        ? ctx.settings.models.classify
        : ctx.settings.models.generate
    const history = this.history(ctx, 12, 3500)
    const user = `${wrapUntrusted('conversation_history', history)}\n\n${wrapUntrusted('customer_message', ctx.text)}\n\nResponda à última mensagem do cliente seguindo o formato JSON.`
    const res = await callJson(providers.llm, {
      model,
      task: 'generate',
      // reference material and fixed instructions: the same for every message, read from the cache
      systemPrefix: `${this.referencePrefix(ctx)}\n\n${parts.stable}`,
      system: parts.message,
      // short WhatsApp replies: little reasoning needed, and thinking tokens are billed as output
      effort: 'low',
      user,
      schema: GenerationSchema,
      schemaName: 'generation',
      // room for the model's reasoning plus the JSON reply (only what is generated is billed)
      maxTokens: 2048,
      temperature: 0.5,
      metadata: { runId: ctx.runId, intent: ctx.classification?.intent ?? 'unknown' },
    })
    this.account(ctx, 'generate', res.response)
    ctx.model = res.response.model
    if (!res.data) {
      ctx.generation = {
        reply: SAFE_FALLBACK,
        actions: [
          {
            type: 'create_task',
            title: 'Responder manualmente: agente não conseguiu gerar resposta válida',
          },
        ],
        usedSources: [],
        confidence: 0.2,
      }
    } else {
      ctx.generation = res.data
    }
    ctx.confidence = ctx.generation.confidence
    ctx.finalReply = applyBrandName(ctx.generation.reply.trim())
    // an opening sentence already used in this conversation goes out; the fallback text is not touched
    if (res.data)
      ctx.finalReply = dropRepeatedOpener(
        ctx.finalReply,
        ctx.memory.recent,
        ctx.memory.contact.firstName,
      )
    ctx.actions = [...ctx.generation.actions]
  }

  private async validate(ctx: AgentContext) {
    const trustedText = this.trustedText(ctx)
    // the reply that presents the courses side by side has room for one short block per course
    const maxChars = this.overviewCourses(ctx)
      ? Math.max(ctx.settings.maxReplyChars, COURSE_OVERVIEW_MAX_CHARS)
      : ctx.settings.maxReplyChars
    const g = runGuardrails({
      reply: ctx.finalReply ?? '',
      trustedText,
      salesMode: ctx.settings.salesMode,
      catalog: this.pricedCatalog(ctx),
      knowledge: ctx.knowledge,
      slots: ctx.slots,
      memory: ctx.memory,
      maxChars,
      maxQuestions: ctx.settings.maxQuestionsPerReply,
      timezone: ctx.unit.timezone,
    })
    ctx.validation = g
    if (g.ok) {
      if (g.rewrittenReply) ctx.finalReply = g.rewrittenReply
      ctx.confidence = groundedConfidence({
        confidence: ctx.confidence,
        needsKnowledge: ctx.classification?.needsKnowledge ?? false,
        knowledgeHits: ctx.knowledge.length,
        // the answer about ages comes from the audience rule, not from the knowledge base
        answeringAgentQuestion:
          answersAgentQuestion(ctx.memory.recent) || this.audience(ctx) !== null,
      })
      if (
        ctx.confidence < ctx.settings.minConfidence &&
        ctx.classification &&
        COMMERCIAL_INTENTS.has(ctx.classification.intent)
      ) {
        // while the agent is still working an objection, an unsure reply is sent, not handed off
        if (ctx.settings.handoffRules.onLowConfidence && !this.overcoming(ctx)) {
          ctx.decision = 'handoff'
          ctx.decisionReason = 'low_confidence'
          ctx.handoffReason = `Baixa confiança na resposta (${ctx.confidence.toFixed(2)})`
          ctx.finalReply = HANDOFF_BRIDGE
        }
      }
      return
    }
    // Retry generation once with feedback, then re-validate
    const blocking = g.issues.filter((i) => i.severity === 'block')
    await this.generate(ctx, blocking)
    const second = runGuardrails({
      reply: ctx.finalReply ?? '',
      trustedText,
      salesMode: ctx.settings.salesMode,
      catalog: this.pricedCatalog(ctx),
      knowledge: ctx.knowledge,
      slots: ctx.slots,
      memory: ctx.memory,
      maxChars,
      maxQuestions: ctx.settings.maxQuestionsPerReply,
      timezone: ctx.unit.timezone,
    })
    ctx.validation = {
      ok: second.ok,
      issues: [...g.issues, ...second.issues.map((i) => ({ ...i, code: `retry:${i.code}` }))],
      rewrittenReply: second.rewrittenReply,
    }
    if (second.ok) {
      if (second.rewrittenReply) ctx.finalReply = second.rewrittenReply
      return
    }
    ctx.decision = 'blocked'
    ctx.decisionReason = second.issues
      .filter((i) => i.severity === 'block')
      .map((i) => i.code)
      .join(',')
    ctx.confidence = 0
    ctx.actions = ctx.actions.filter(
      (a) => a.type !== 'book_appointment' && a.type !== 'send_payment_link',
    )
    if (
      ctx.settings.handoffRules.onRepeatedFailures > 0 &&
      ctx.memory.consecutiveBlockedRuns + 1 >= ctx.settings.handoffRules.onRepeatedFailures
    ) {
      ctx.decision = 'handoff'
      ctx.handoffReason = 'Respostas bloqueadas repetidamente pela validação'
      ctx.finalReply = HANDOFF_BRIDGE
    } else {
      ctx.finalReply = SAFE_FALLBACK
      ctx.actions.push({
        type: 'create_task',
        title: `Verificar resposta bloqueada: ${ctx.decisionReason}`,
      })
    }
  }

  private needsLlmVerify(ctx: AgentContext): boolean {
    if (ctx.decision !== 'reply' || !ctx.classification) return false
    const intent = ctx.classification.intent
    return (
      ['price_request', 'objection', 'buying_signal', 'b2b_inquiry'].includes(intent) &&
      (ctx.settings.extraLlmVerify ?? false)
    )
  }

  private async llmVerify(ctx: AgentContext) {
    const { providers } = this.deps
    const prompt = await this.prompt(ctx, 'validate.reply')
    const user = PromptRegistry.render(prompt.content, {
      reply: ctx.finalReply ?? '',
      catalog_summary: ctx.catalog
        ? AgentTools.renderCatalog(this.pricedCatalog(ctx) ?? ctx.catalog, {
            hidePricing: ctx.settings.salesMode === 'sdr',
            // the verifier checks the reply against every table this reply could use
            allTiers: Boolean(ctx.tiers),
          })
        : '',
      knowledge: KnowledgeSearchService.render(ctx.knowledge),
      facts: renderFacts(ctx.memory.facts),
      recent_history: this.history(ctx, 8, 2500),
      policies: ctx.salesBrain.commercialRules.concat(ctx.salesBrain.forbidden).join('; '),
    })
    const res = await callJson(providers.llm, {
      model: ctx.settings.models.validate,
      task: 'validate',
      user,
      schema: ValidationResultSchema,
      schemaName: 'validation',
      maxTokens: 500,
      metadata: { runId: ctx.runId },
    })
    this.account(ctx, 'llm_verify', res.response)
    if (!res.data) return
    ctx.validation = {
      ok: ctx.validation?.ok !== false && res.data.ok,
      issues: [
        ...(ctx.validation?.issues ?? []),
        ...res.data.issues.map((i) => ({ ...i, code: `llm:${i.code}` })),
      ],
    }
    if (!res.data.ok) {
      ctx.decision = 'blocked'
      ctx.decisionReason = res.data.issues.map((i) => i.code).join(',')
      ctx.finalReply = SAFE_FALLBACK
      ctx.confidence = 0
    } else if (res.data.rewrittenReply && res.data.rewrittenReply.length > 10) {
      ctx.finalReply = res.data.rewrittenReply
    }
  }

  /** Applies model-proposed actions that need deterministic validation before persistence. */
  private async applyActions(ctx: AgentContext) {
    const { db, providers } = this.deps
    // validators may have rewritten the reply after generation: the brand name is fixed here, last
    if (ctx.finalReply) ctx.finalReply = applyBrandName(ctx.finalReply)
    // a first booking sometimes comes back as "reschedule": with no visit on the books it is a booking
    if (!ctx.memory.upcomingAppointment)
      ctx.actions = ctx.actions.map((a) =>
        a.type === 'reschedule_appointment'
          ? { type: 'book_appointment', isoStart: a.isoStart, kind: 'visit' }
          : a,
      )
    const kept: AgentAction[] = []
    let bookingTried = false
    let paymentLinkTried = false
    const closer = ctx.settings.salesMode === 'closer'
    for (const action of ctx.actions) {
      if (action.type === 'send_payment_link') {
        // enrolling by chat belongs to the closer; an SDR's lead decides at the visit
        if (!closer || paymentLinkTried) continue
        paymentLinkTried = true
        if (await this.sendPaymentLink(ctx, action)) kept.push(action)
        continue
      }
      if (action.type === 'book_appointment') {
        const slot = ctx.slots?.find(
          (s) =>
            s.start.toISOString() === action.isoStart ||
            Math.abs(s.start.getTime() - new Date(action.isoStart).getTime()) < 60_000,
        )
        if (!slot) {
          ctx.validation = {
            ok: ctx.validation?.ok ?? true,
            issues: [
              ...(ctx.validation?.issues ?? []),
              {
                code: 'invalid_slot',
                severity: 'warn',
                message: `Slot ${action.isoStart} não estava na lista de disponibilidade; agendamento ignorado`,
              },
            ],
          }
          continue
        }
        bookingTried = true
        if (await this.book(ctx, slot, action.kind)) kept.push(action)
        continue
      }
      if (action.type === 'reschedule_appointment' || action.type === 'cancel_appointment') {
        const upcoming = ctx.memory.upcomingAppointment
        if (!upcoming) {
          ctx.validation = {
            ok: ctx.validation?.ok ?? true,
            issues: [
              ...(ctx.validation?.issues ?? []),
              {
                code: 'no_upcoming_appointment',
                severity: 'warn',
                message: `Ação ${action.type} sem visita agendada; ignorada`,
              },
            ],
          }
          continue
        }
        if (ctx.input.dryRun) {
          kept.push(action)
          continue
        }
        const appointments = new AppointmentService(db, providers.calendar)
        const tctx = agentContext(ctx.input.tenantId)
        const started = Date.now()
        if (action.type === 'cancel_appointment') {
          try {
            await appointments.setStatus(tctx, upcoming.id, 'cancelled')
            ctx.toolCalls.push({
              name: 'cancel_appointment',
              input: { appointmentId: upcoming.id, reason: action.reason ?? null },
              output: { ok: true },
              ms: Date.now() - started,
            })
            ctx.memory.appointmentsCount = Math.max(0, ctx.memory.appointmentsCount - 1)
            ctx.memory.upcomingAppointment = null
            kept.push(action)
          } catch (err) {
            ctx.toolCalls.push({
              name: 'cancel_appointment',
              input: { appointmentId: upcoming.id },
              output: null,
              ms: Date.now() - started,
              error: (err as Error).message,
            })
            ctx.actions.push({
              type: 'create_task',
              title: `Cancelar visita manualmente (${upcoming.startsAt.toISOString()})`,
            })
          }
          continue
        }
        const slot = ctx.slots?.find(
          (s) =>
            s.start.toISOString() === action.isoStart ||
            Math.abs(s.start.getTime() - new Date(action.isoStart).getTime()) < 60_000,
        )
        if (!slot) {
          ctx.validation = {
            ok: ctx.validation?.ok ?? true,
            issues: [
              ...(ctx.validation?.issues ?? []),
              {
                code: 'invalid_slot',
                severity: 'warn',
                message: `Slot ${action.isoStart} não estava na lista de disponibilidade; remarcação ignorada`,
              },
            ],
          }
          continue
        }
        try {
          await appointments.reschedule(tctx, upcoming.id, slot.start)
          ctx.toolCalls.push({
            name: 'reschedule_appointment',
            input: { appointmentId: upcoming.id, isoStart: slot.start.toISOString() },
            output: { ok: true },
            ms: Date.now() - started,
          })
          ctx.memory.upcomingAppointment = {
            ...upcoming,
            startsAt: slot.start,
            endsAt: new Date(
              slot.start.getTime() + (upcoming.endsAt.getTime() - upcoming.startsAt.getTime()),
            ),
          }
          kept.push(action)
          ctx.stageSuggestion = 'scheduling'
        } catch (err) {
          ctx.toolCalls.push({
            name: 'reschedule_appointment',
            input: { appointmentId: upcoming.id, isoStart: slot.start.toISOString() },
            output: null,
            ms: Date.now() - started,
            error: (err as Error).message,
          })
          ctx.finalReply =
            `${ctx.finalReply}\n\n(Não consegui remarcar automaticamente; um consultor vai confirmar o novo horário com você.)`.trim()
          ctx.actions.push({
            type: 'create_task',
            title: `Remarcar visita manualmente para ${slot.start.toISOString()}`,
          })
        }
        continue
      }
      if (action.type === 'handoff') {
        // the model may not give up on an objection early: the system hands off after the last attempt.
        // A closer asked for a condition outside the catalog is the exception: a person decides discounts.
        // ...unless the course still has a price table to open: then the amount is the agent's to work
        const specialCondition =
          closer &&
          Boolean(ctx.classification?.signals.includes('discount_request')) &&
          !(ctx.catalog && ctx.tiers && tablesAhead(ctx.catalog, ctx.tiers))
        if (this.overcoming(ctx) && !specialCondition) continue
        ctx.decision = 'handoff'
        ctx.handoffReason = action.reason
        ctx.decisionReason = 'agent_requested_handoff'
      }
      kept.push(action)
    }
    // The reply says a visit is booked, yet nothing was booked now and none is on the books: book
    // the slot it names when that is unambiguous, otherwise ask instead of claiming
    if (
      !bookingTried &&
      !ctx.memory.upcomingAppointment &&
      ctx.finalReply &&
      claimsBooking(ctx.finalReply)
    ) {
      const slot = ctx.slots?.length
        ? resolveClaimedSlot(ctx.finalReply, ctx.slots, ctx.unit.timezone)
        : null
      const note = (code: string, message: string) => {
        ctx.validation = {
          ok: ctx.validation?.ok ?? true,
          issues: [...(ctx.validation?.issues ?? []), { code, severity: 'warn', message }],
        }
      }
      if (slot) {
        note(
          'booking_recovered',
          `A resposta confirmou ${slot.start.toISOString()} sem a ação de agendamento; agendado pelo sistema`,
        )
        if (await this.book(ctx, slot, 'visit'))
          kept.push({ type: 'book_appointment', isoStart: slot.start.toISOString(), kind: 'visit' })
      } else {
        note(
          'unbacked_booking_claim',
          'A resposta dizia que a visita estava reservada sem agendamento; trocada por uma pergunta',
        )
        ctx.finalReply = bookingQuestion(ctx.slotOffer?.picks ?? ctx.slots ?? [], ctx.unit.timezone)
        if (!ctx.slots?.length)
          kept.push({
            type: 'create_task',
            title: 'Cliente aceitou agendar: confirmar o horário da visita manualmente',
          })
      }
    }
    // The reply says a payment link is on its way, yet none was attached: attach the one of the
    // course the conversation is about, otherwise ask instead of claiming
    if (closer && !paymentLinkTried && ctx.decision === 'reply' && ctx.finalReply && claimsPaymentLink(ctx.finalReply)) {
      const named = productsNamedIn(ctx.finalReply, ctx.catalog)
      const rec = kept.find(
        (a): a is Extract<AgentAction, { type: 'recommend_product' }> =>
          a.type === 'recommend_product',
      )
      const leadProductId =
        ctx.memory.lead?.interestProductId ?? ctx.memory.lead?.recommendedProductId ?? null
      const slug =
        rec?.productSlug ??
        (named.length === 1 ? named[0]!.slug : null) ??
        ctx.catalog?.find((p) => p.id === leadProductId)?.slug ??
        null
      const recovered: PaymentLinkAction | null = slug
        ? { type: 'send_payment_link', productSlug: slug }
        : null
      if (recovered) {
        this.note(ctx, 'payment_link_recovered', `A resposta prometeu o link sem a ação; o sistema anexou o do curso ${slug}`)
        if (await this.sendPaymentLink(ctx, recovered)) kept.push(recovered)
      } else {
        this.note(ctx, 'unbacked_payment_link_claim', 'A resposta dizia que o link estava sendo enviado sem curso definido; trocada por uma pergunta')
        ctx.finalReply = PAYMENT_LINK_QUESTION
      }
    }
    // The reply promises to come back with an answer ("vou confirmar com a equipe e te retorno"):
    // nobody would know, so the team gets a task to keep the promise
    if (
      ctx.decision === 'reply' &&
      ctx.finalReply &&
      promisesReturn(ctx.finalReply) &&
      !kept.some((a) => a.type === 'create_task' || a.type === 'handoff')
    ) {
      this.note(ctx, 'return_promised', 'A resposta prometeu retorno; tarefa criada para a equipe')
      kept.push({ type: 'create_task', title: RETURN_PROMISED_TASK })
    }
    ctx.actions = kept
  }

  private note(ctx: AgentContext, code: string, message: string) {
    ctx.validation = {
      ok: ctx.validation?.ok ?? true,
      issues: [...(ctx.validation?.issues ?? []), { code, severity: 'warn', message }],
    }
  }

  /** Unit data and instructions the admin wrote: links found there may be repeated by the agent. */
  private trustedText(ctx: AgentContext): string {
    return [
      ctx.unit.address ?? '',
      ctx.unit.instagramUrl ?? '',
      ctx.settings.visitInstructions ?? '',
      ctx.settings.paymentInstructions ?? '',
      ctx.settings.persona ?? '',
      SalesBrainService.render(ctx.salesBrain),
    ].join('\n')
  }

  /**
   * The lead decided to enroll: attaches the offer's checkout link, amount and next steps to the
   * reply and opens the deal. The amount and the link come from the catalog offer, never from the
   * model. When the system has no link to send, a person takes over instead of the reply promising one.
   * False when no link went out.
   */
  private async sendPaymentLink(ctx: AgentContext, action: PaymentLinkAction): Promise<boolean> {
    const { db } = this.deps
    const tiers = ctx.tiers
    const res = resolveEnrollment(
      this.pricedCatalog(ctx),
      action,
      tiers ? (productId) => acceptedTier(productId, tiers) ?? 'standard' : undefined,
    )
    const started = Date.now()
    if (!res.ok) {
      ctx.toolCalls.push({
        name: 'send_payment_link',
        input: action,
        output: null,
        ms: Date.now() - started,
        error: res.code,
      })
      if (res.code === 'ambiguous_offer' || res.code === 'product_not_found') {
        this.note(ctx, `payment_link_${res.code}`, `Link de pagamento não enviado (${res.code}); a resposta virou uma pergunta`)
        ctx.finalReply = PAYMENT_LINK_QUESTION
        return false
      }
      // ready to enroll and nothing to send: a person sends the link, now
      const course = res.product?.name ?? action.productSlug
      this.note(ctx, `payment_link_${res.code}`, `Sem link de pagamento cadastrado para ${course}; conversa transferida para a equipe`)
      ctx.finalReply = PAYMENT_LINK_BY_TEAM
      ctx.decision = 'handoff'
      ctx.decisionReason = 'payment_link_missing'
      ctx.handoffReason = `Lead decidiu se matricular em ${course}: enviar o link de pagamento (a oferta não tem link cadastrado)`
      ctx.stageSuggestion = 'negotiation'
      return false
    }
    const { product, offer, klass, url, amount } = res
    ctx.finalReply = `${ctx.finalReply ?? ''}\n\n${paymentLinkText({
      productName: product.name,
      offerDisplay: offer.display,
      url,
      className: klass?.name ?? null,
      instructions: ctx.settings.paymentInstructions,
    })}`.trim()
    ctx.stageSuggestion = 'negotiation'
    const leadId = ctx.memory.lead?.id
    if (ctx.input.dryRun || !leadId) {
      ctx.toolCalls.push({
        name: 'send_payment_link',
        input: action,
        output: { productId: product.id, offerId: offer.id, amount, recorded: false },
        ms: Date.now() - started,
      })
      return true
    }
    const m = ctx.memory
    const { dealId, paymentId } = await db.$transaction(async (tx) => {
      const deal =
        (await tx.deal.findFirst({
          where: { leadId, productId: product.id, status: 'open' },
          orderBy: { createdAt: 'desc' },
        })) ??
        (await tx.deal.create({
          data: {
            tenantId: ctx.input.tenantId,
            unitId: ctx.input.unitId,
            leadId,
            productId: product.id,
            offerId: offer.id,
            classScheduleId: klass?.id ?? null,
            status: 'open',
            amount,
            installments: offer.installmentsMax,
            conditions: offer.display,
            paymentStatus: 'pending',
          },
        }))
      // the lead closed on another price table than the one the deal was opened with
      if (deal.offerId !== offer.id)
        await tx.deal.update({
          where: { id: deal.id },
          data: {
            offerId: offer.id,
            amount,
            installments: offer.installmentsMax,
            conditions: offer.display,
          },
        })
      const pending = await tx.payment.findFirst({
        where: { dealId: deal.id, status: 'pending', paymentUrl: url },
      })
      if (pending) return { dealId: deal.id, paymentId: pending.id }
      const payment = await tx.payment.create({
        data: {
          tenantId: ctx.input.tenantId,
          dealId: deal.id,
          contactId: m.contact.id,
          provider: 'link',
          amount,
          status: 'pending',
          paymentUrl: url,
          raw: { offerId: offer.id, offerName: offer.name, agentRunId: ctx.runId },
        },
      })
      await emitEvent(tx, {
        type: 'payment.created',
        tenantId: ctx.input.tenantId,
        unitId: ctx.input.unitId,
        aggregateType: 'payment',
        aggregateId: payment.id,
        payload: {
          paymentId: payment.id,
          dealId: deal.id,
          leadId,
          contactId: m.contact.id,
          productId: product.id,
          offerId: offer.id,
          amount,
        },
        actor: 'agent',
      })
      // the agent cannot see the payment: someone confirms it and welcomes the student
      await createTask(tx, {
        data: {
          tenantId: ctx.input.tenantId,
          leadId,
          title: `Confirmar pagamento da matrícula: ${product.name} (${offer.display})`,
          kind: 'todo',
          priority: 'high',
          createdBy: 'agent',
          assigneeId: m.lead!.ownerId ?? (await pickOwner(tx, ctx.input.unitId, {})),
          dueAt: new Date(Date.now() + 24 * 3600_000),
        },
      })
      return { dealId: deal.id, paymentId: payment.id }
    })
    ctx.toolCalls.push({
      name: 'send_payment_link',
      input: action,
      output: { productId: product.id, offerId: offer.id, amount, dealId, paymentId, recorded: true },
      ms: Date.now() - started,
    })
    return true
  }

  /**
   * Books one offered slot and attaches the full confirmation (date, address, map, duration) to
   * the reply. False when the booking could not be made; the reply then says a consultant confirms.
   */
  private async book(
    ctx: AgentContext,
    slot: AvailableSlot,
    kind: Extract<AgentAction, { type: 'book_appointment' }>['kind'],
  ): Promise<boolean> {
    const { db, providers } = this.deps
    const confirmation = (end: Date) =>
      visitConfirmationText({
        unit: ctx.unit,
        start: slot.start,
        end,
        visitLabel: ctx.settings.visitLabel,
        visitInstructions: ctx.settings.visitInstructions,
      })
    if (ctx.input.dryRun) {
      ctx.finalReply = `${ctx.finalReply ?? ''}\n\n${confirmation(slot.end)}`.trim()
      return true
    }
    const tools = new AgentTools({
      db,
      providers,
      ctx: agentContext(ctx.input.tenantId),
      unitId: ctx.input.unitId,
      contactId: ctx.memory.contact.id,
      leadId: ctx.memory.lead?.id ?? null,
      timezone: ctx.unit.timezone,
    })
    const res = await tools.createAppointment({ isoStart: slot.start.toISOString(), kind })
    ctx.toolCalls.push({
      ...res,
      output: res.output
        ? { id: (res.output as { id: string }).id, startsAt: slot.start.toISOString() }
        : null,
    })
    if (res.error) {
      ctx.finalReply =
        `${ctx.finalReply}\n\n(Não consegui confirmar o horário automaticamente; um consultor vai confirmar com você.)`.trim()
      ctx.actions.push({
        type: 'create_task',
        title: `Confirmar agendamento manualmente: ${slot.start.toISOString()}`,
      })
      return false
    }
    const endsAt = (res.output as { endsAt?: Date } | null)?.endsAt
    ctx.finalReply =
      `${ctx.finalReply ?? ''}\n\n${confirmation(endsAt ? new Date(endsAt) : slot.end)}`.trim()
    ctx.sendVisitLocation = true
    ctx.stageSuggestion = 'scheduling'
    return true
  }

  /** The message that triggered the run: its type decides a voice reply, its provider id anchors a reaction. */
  private async inboundMessage(ctx: AgentContext): Promise<AgentContext['inbound']> {
    if (ctx.inbound !== undefined) return ctx.inbound
    const id = ctx.input.inboundMessageId
    ctx.inbound = id
      ? await this.deps.db.message.findUnique({
          where: { id },
          select: { type: true, providerMessageId: true },
        })
      : null
    return ctx.inbound
  }

  /** Voice note in → voice note out, when the unit keeps it on and a voice provider is configured. */
  private voiceWanted(ctx: AgentContext, inbound: AgentContext['inbound']): boolean {
    return Boolean(
      ctx.settings.voiceReplies &&
      inbound?.type === 'audio' &&
      this.deps.providers.tts &&
      !ctx.input.dryRun,
    )
  }

  /**
   * Speaks the reply and sends it as a voice note. Returns false (caller sends text) when the reply
   * has something to tap or keep (link, booking confirmation), the channel has no voice notes, or
   * the voice model did not read the text as written.
   */
  private async sendVoiceReply(
    ctx: AgentContext,
    messaging: MessagingProvider,
    to: string,
    messageId: string,
  ): Promise<boolean> {
    const { db, providers, logger } = this.deps
    const reply = ctx.finalReply ?? ''
    if (!providers.tts || !messaging.sendVoice) return false
    if (ctx.sendVisitLocation || /https?:\/\/|www\./i.test(reply)) return false
    const spoken = toSpeechText(reply)
    if (spoken.length < 2) return false
    try {
      const speech = await providers.tts.synthesize({
        text: spoken,
        voice: ctx.settings.voiceName,
        language: ctx.settings.language,
      })
      ctx.usage.costUsd += speech.costUsd ?? 0
      if (speech.transcript && wordOverlap(spoken, speech.transcript) < 0.7) {
        logger.warn({ messageId, said: speech.transcript.slice(0, 200) }, 'voice reply drifted from the text; sending text')
        return false
      }
      const sent = await messaging.sendVoice({
        to,
        audio: speech.audio,
        mimeType: speech.mimeType,
        ...(speech.durationSec ? { durationSec: speech.durationSec } : {}),
      })
      await db.message.update({
        where: { id: messageId },
        data: {
          type: 'audio',
          transcript: reply,
          status: 'sent',
          sentAt: new Date(),
          providerMessageId: sent.providerMessageId,
        },
      })
      // keep the audio so the CRM can play what the lead heard (best effort)
      const key = `media/${ctx.input.tenantId}/${messageId}.wav`
      await providers.storage
        .put(key, speech.audio, speech.mimeType)
        .then(() =>
          db.attachment.create({
            data: {
              tenantId: ctx.input.tenantId,
              messageId,
              kind: 'audio',
              storageKey: key,
              mimeType: speech.mimeType,
              sizeBytes: speech.audio.length,
              durationSec: speech.durationSec ?? null,
            },
          }),
        )
        .catch((err) => logger.warn({ err, messageId }, 'voice reply storage failed'))
      return true
    } catch (err) {
      logger.warn({ err, messageId }, 'voice reply failed; sending text')
      return false
    }
  }

  /** Emoji on the customer's message, before the reply. Best effort: never blocks the answer. */
  private async sendReaction(ctx: AgentContext, messaging: MessagingProvider, to: string) {
    // the first message already got its reaction, before the answer was written
    if (ctx.reacted) return
    const emoji = ctx.settings.reactions ? firstEmoji(ctx.generation?.reaction) : null
    const inbound = await this.inboundMessage(ctx)
    if (!emoji || !inbound?.providerMessageId || !messaging.sendReaction) return
    await messaging
      .sendReaction({ to, providerMessageId: inbound.providerMessageId, emoji })
      .catch((err) => this.deps.logger.warn({ err }, 'reaction failed'))
  }

  /**
   * The customer's very first message gets a reaction at once, as a person does before typing the
   * answer. Best effort, and the only reaction of this run.
   */
  private async reactToFirstMessage(ctx: AgentContext) {
    const { settings, input } = ctx
    if (!settings.humanPacing || !settings.reactions) return
    if (input.dryRun || input.kind === 'playground' || ctx.memory.outboundCount > 0) return
    try {
      const inbound = await this.inboundMessage(ctx)
      if (!inbound?.providerMessageId) return
      const { messaging, to } = await this.outboundChannel(ctx)
      if (!messaging.sendReaction) return
      await messaging.sendReaction({
        to,
        providerMessageId: inbound.providerMessageId,
        emoji: FIRST_MESSAGE_REACTION,
      })
      ctx.reacted = true
    } catch (err) {
      this.deps.logger.warn({ err }, 'first message reaction failed')
    }
  }

  /**
   * The "ok" or "obrigada" that closes a conversation gets a reaction in place of a reply, as a
   * person would leave it. Best effort: with reactions off, or on a channel without them, the
   * message is simply left unanswered.
   */
  private async reactToClosingAck(ctx: AgentContext) {
    const { settings, input } = ctx
    const emoji = ackReaction(ctx.text)
    if (!emoji || !settings.reactions || input.dryRun || input.kind === 'playground') return
    try {
      const inbound = await this.inboundMessage(ctx)
      if (!inbound?.providerMessageId) return
      const { messaging, to } = await this.outboundChannel(ctx)
      if (!messaging.sendReaction) return
      await messaging.sendReaction({ to, providerMessageId: inbound.providerMessageId, emoji })
      ctx.reacted = true
    } catch (err) {
      this.deps.logger.warn({ err }, 'closing reaction failed')
    }
  }

  /** The channel this conversation runs on, and the customer's address there. */
  private async outboundChannel(
    ctx: AgentContext,
  ): Promise<{ messaging: MessagingProvider; to: string }> {
    const { db, providers } = this.deps
    const m = ctx.memory
    const identity = await db.contactIdentity.findFirst({
      where: { contactId: m.contact.id, channel: m.conversation.channelKind },
    })
    const channel = await db.channel.findUnique({ where: { id: m.conversation.channelId } })
    const messaging =
      channel && providers.messagingFor
        ? providers.messagingFor({
            provider: channel.provider,
            externalId: channel.externalId,
            config: channel.config,
          })
        : providers.messaging
    return { messaging, to: identity?.externalId ?? (m.contact.phone ?? '').replace(/^\+/, '') }
  }

  private async send(ctx: AgentContext): Promise<string | null> {
    if (!ctx.finalReply || ctx.decision === 'silent') return null
    const { db } = this.deps
    const m = ctx.memory
    if (
      !isSessionWindowOpen(m.conversation.channelKind, m.conversation.lastInboundAt ?? new Date())
    ) {
      ctx.decision = 'template_required'
      ctx.decisionReason = 'session_window_closed'
      return null
    }
    const tctx = agentContext(ctx.input.tenantId)
    const conversations = new ConversationService(db)
    const reply = ctx.finalReply
    const paced = ctx.settings.humanPacing
    const voice = this.voiceWanted(ctx, await this.inboundMessage(ctx))
    // A reply the agent wrote goes out as a person sends it: in two short messages. Fixed texts
    // (hand-off, out of hours, opt-out) and a voice reply stay whole.
    const bubbles =
      paced && !voice && ctx.generation && ctx.decision === 'reply' ? splitBubbles(reply) : [reply]
    const append = (text: string) =>
      db.$transaction((tx) =>
        conversations.appendMessage(tx, tctx, ctx.input.conversationId, {
          direction: 'outbound',
          type: 'text',
          authorType: 'agent',
          text,
          status: 'queued',
          agentRunId: ctx.runId,
        }),
      )
    let { message } = await append(bubbles[0] ?? reply)
    const { messaging, to } = await this.outboundChannel(ctx)
    try {
      await this.sendReaction(ctx, messaging, to)
      const spoke = voice && (await this.sendVoiceReply(ctx, messaging, to, message.id))
      if (!spoke) {
        for (const [i, text] of (bubbles.length ? bubbles : [reply]).entries()) {
          // each message has its own row, created when its turn comes: the CRM shows them in order
          if (i > 0) ({ message } = await append(text))
          const sent = await messaging.sendText({
            to,
            text,
            ...(paced ? { typingMs: typingMs(text) } : {}),
          })
          await db.message.update({
            where: { id: message.id },
            data: { status: 'sent', sentAt: new Date(), providerMessageId: sent.providerMessageId },
          })
        }
      }
      if (ctx.sendVisitLocation) await this.sendUnitLocation(ctx, messaging, to)
    } catch (err) {
      await db.message.update({
        where: { id: message.id },
        data: { status: 'failed', errorTitle: (err as Error).message },
      })
      this.deps.logger.error({ err, messageId: message.id }, 'outbound send failed')
    }
    return message.id
  }

  /**
   * Right after a booking confirmation: the unit's pin as a native WhatsApp location, so the lead
   * opens the route with one tap. Best effort: the confirmation text already has a Maps link.
   */
  private async sendUnitLocation(ctx: AgentContext, messaging: MessagingProvider, to: string) {
    const { latitude, longitude, address, name } = ctx.unit
    if (latitude == null || longitude == null || !messaging.sendLocation) return
    const { db } = this.deps
    const label = unitDisplayName(name)
    const { message } = await db.$transaction((tx) =>
      new ConversationService(db).appendMessage(
        tx,
        agentContext(ctx.input.tenantId),
        ctx.input.conversationId,
        {
          direction: 'outbound',
          type: 'location',
          authorType: 'agent',
          text: `📍 ${label}${address ? ` — ${address}` : ''}`,
          status: 'queued',
          agentRunId: ctx.runId,
        },
      ),
    )
    try {
      const sent = await messaging.sendLocation({
        to,
        latitude,
        longitude,
        name: label,
        ...(address ? { address } : {}),
      })
      await db.message.update({
        where: { id: message.id },
        data: { status: 'sent', sentAt: new Date(), providerMessageId: sent.providerMessageId },
      })
    } catch (err) {
      await db.message.update({
        where: { id: message.id },
        data: { status: 'failed', errorTitle: (err as Error).message },
      })
      this.deps.logger.warn({ err, messageId: message.id }, 'visit location not sent')
    }
  }

  private async updateCrm(ctx: AgentContext) {
    const { db } = this.deps
    const tctx = agentContext(ctx.input.tenantId)
    const m = ctx.memory
    if (!m.lead) return null
    const leadId = m.lead.id
    const c = ctx.classification
    const isDry = ctx.input.dryRun === true

    return db.$transaction(async (tx) => {
      // 1. Facts
      const newFacts = (ctx.extraction?.facts ?? []).map((f) => ({
        key: f.key,
        value: f.value,
        source: f.source,
        confidence: f.confidence,
        evidenceMessageId: ctx.input.inboundMessageId ?? null,
      }))
      if (ctx.extraction?.invalidatedKeys.length) {
        await tx.leadFact.updateMany({
          where: { leadId, key: { in: ctx.extraction.invalidatedKeys }, status: 'active' },
          data: { status: 'stale' },
        })
      }
      if (newFacts.length && !isDry) await LeadService.upsertFactsTx(tx, tctx, leadId, newFacts)
      const facts = isDry
        ? [...m.facts, ...newFacts.map((f) => ({ ...f, id: '' }))]
        : await tx.leadFact.findMany({ where: { leadId, status: 'active' } })

      // Contact enrichment from facts
      const nameFact = newFacts.find((f) => f.key === 'name')?.value
      const emailFact = newFacts.find((f) => f.key === 'email')?.value
      const cityFact = newFacts.find((f) => f.key === 'city')?.value
      const companyFact = newFacts.find((f) => f.key === 'company')?.value
      const profileFact =
        newFacts.find((f) => f.key === 'profile_type')?.value ??
        (c?.profileType !== 'unknown' ? c?.profileType : undefined)
      if (!isDry && (nameFact || emailFact || cityFact || profileFact || companyFact)) {
        let companyId: string | undefined
        if (companyFact) {
          const company = await tx.company.create({
            data: { tenantId: ctx.input.tenantId, name: companyFact },
          })
          companyId = company.id
        }
        await tx.contact.update({
          where: { id: m.contact.id },
          data: {
            ...(nameFact && !m.contact.name
              ? { name: nameFact, firstName: nameFact.split(' ')[0] }
              : {}),
            ...(emailFact ? { email: emailFact } : {}),
            ...(cityFact ? { city: cityFact } : {}),
            ...(profileFact ? { profileType: profileFact } : {}),
            ...(companyId ? { companyId } : {}),
            lastSeenAt: new Date(),
          },
        })
        if (profileFact)
          await tx.lead.update({ where: { id: leadId }, data: { profileType: profileFact } })
      }

      // 2. Product recommendation
      const catalog = ctx.catalog ?? []
      let recommendedProductId: string | null = null
      const recAction = ctx.actions.find(
        (a): a is Extract<AgentAction, { type: 'recommend_product' }> =>
          a.type === 'recommend_product',
      )
      const mentioned = c?.mentionsProducts ?? []
      const interestSlug =
        recAction?.productSlug ??
        facts.find((f) => f.key === 'interest_product')?.value ??
        mentioned[0]
      if (interestSlug) {
        const p = catalog.find(
          (x) => x.slug === interestSlug || x.name.toLowerCase() === interestSlug.toLowerCase(),
        )
        if (p) recommendedProductId = p.id
      }
      if (!recommendedProductId) {
        for (const sig of c?.signals ?? []) {
          const def = ctx.salesBrain.signals.find((s) => s.key === sig)
          const slug = def?.recommendedProducts[0]
          const p = slug ? catalog.find((x) => x.slug === slug) : undefined
          if (p) {
            recommendedProductId = p.id
            break
          }
        }
      }

      // 3. Score
      const lower = ctx.text.toLowerCase()
      const scoringConfig = await tx.scoringConfig.findFirst({
        where: { unitId: ctx.input.unitId, isActive: true },
      })
      const askedPrice =
        c?.intent === 'price_request' || /\b(pre[cç]o|valor|quanto custa)/.test(lower)
      const askedSchedule = c?.intent === 'schedule_request' || /\b(hor[aá]rio|turma)/.test(lower)
      const previousSignals = await tx.agentRun.findMany({
        where: { conversationId: ctx.input.conversationId, kind: 'reply', status: 'completed' },
        select: { classification: true },
        take: 30,
      })
      const pastIntents = new Set(
        previousSignals
          .map((r) => (r.classification as Classification | null)?.intent)
          .filter(Boolean),
      )
      const score = computeLeadScore(
        {
          facts: facts.map((f) => ({ key: f.key, value: f.value, source: f.source })),
          classification: c,
          inboundMessages: m.inboundCount,
          outboundMessages: m.outboundCount,
          lastInboundAt: new Date(),
          askedPrice: askedPrice || pastIntents.has('price_request'),
          askedSchedule: askedSchedule || pastIntents.has('schedule_request'),
          requestedBooking:
            c?.intent === 'booking_request' ||
            pastIntents.has('booking_request') ||
            ctx.actions.some((a) => a.type === 'book_appointment'),
          requestedEnrollment:
            c?.intent === 'buying_signal' ||
            pastIntents.has('buying_signal') ||
            ctx.actions.some((a) => a.type === 'send_payment_link'),
          isB2B:
            c?.profileType === 'b2b' ||
            facts.some((f) => f.key === 'profile_type' && f.value === 'b2b'),
          productMatched: !!recommendedProductId || !!m.lead!.interestProductId,
          appointmentsCount:
            m.appointmentsCount + (ctx.actions.some((a) => a.type === 'book_appointment') ? 1 : 0),
          optedOut: m.optedOut || c?.intent === 'opt_out',
        },
        {
          ...DEFAULT_SCORING_WEIGHTS,
          ...((scoringConfig?.weights as Record<string, number> | null) ?? {}),
        },
      )

      // 4. Stage (forward-only, respects autoStageTransitions)
      let stageKey = m.lead!.stageKey
      const setStage = ctx.actions.find(
        (a): a is Extract<AgentAction, { type: 'set_stage' }> => a.type === 'set_stage',
      )
      // A confirmed booking always lands the lead in "scheduling", whatever the model suggested.
      // ...and a payment link sent lands it in "negotiation" (waiting for the payment)
      let target = ctx.actions.some((a) => a.type === 'book_appointment')
        ? 'scheduling'
        : ctx.actions.some((a) => a.type === 'send_payment_link')
          ? 'negotiation'
          : (setStage?.stage ?? ctx.stageSuggestion)
      if (
        score.score >= 50 &&
        ['new', 'conversing', 'discovery'].includes(target ?? stageKey) &&
        facts.some((f) => f.key === 'pain' || f.key === 'goal')
      )
        target = 'qualified'
      if (target && !isDry && ctx.settings.autoStageTransitions && ctx.decision !== 'silent') {
        const moved = await LeadService.advanceStageTx(
          tx,
          tctx,
          leadId,
          target,
          `agent:${c?.intent ?? 'n/a'}`,
        )
        if (moved) stageKey = moved.stage.key
      } else if (target && !ctx.settings.autoStageTransitions) {
        ctx.actions.push({
          type: 'set_stage',
          stage: target,
          reason: 'suggested (auto transitions disabled)',
        })
      }

      // 5. Next best action / follow-up
      const dncAction = ctx.actions.find(
        (a): a is Extract<AgentAction, { type: 'do_not_contact_until' }> =>
          a.type === 'do_not_contact_until',
      )
      const dncFact = newFacts.find((f) => f.key === 'do_not_contact_until')?.value
      const dnc = dncAction?.isoDate ?? dncFact
      // a closing "ok" was not read for dates: the day the customer asked for earlier still holds
      const doNotContactUntil = dnc
        ? new Date(dnc)
        : ctx.rest
          ? (m.lead!.doNotContactUntil ?? null)
          : null
      const followAction = ctx.actions.find(
        (a): a is Extract<AgentAction, { type: 'schedule_followup' }> =>
          a.type === 'schedule_followup',
      )
      const policy = await loadFollowUpPolicy(tx, ctx.input.unitId)
      const plan = planFollowUp({
        classification: c,
        stageKey,
        facts: facts.map((f) => ({ key: f.key, value: f.value })),
        agentRequested: followAction
          ? { hours: followAction.hours, reason: followAction.reason }
          : null,
        doNotContactUntil,
        optedOut: m.optedOut || c?.intent === 'opt_out',
        lastInboundAt: new Date(),
        hasScheduledAppointment:
          m.appointmentsCount > 0 ||
          ctx.actions.some(
            (a) => a.type === 'book_appointment' || a.type === 'reschedule_appointment',
          ),
        // we said we would come back and asked nothing: the customer is waiting for us, so no
        // nudge goes out asking them for anything
        awaitingTeam:
          ctx.decision === 'reply' && !!ctx.finalReply && leavesCustomerWaiting(ctx.finalReply),
        // We told the person the unit has no class for that age, and invited them once to come for
        // themself: no nudge repeats it. Once they are choosing a time for their own visit, the
        // usual cadence is back.
        outOfAudience:
          !['scheduling', 'offer', 'negotiation'].includes(stageKey) &&
          [
            ctx.decision === 'reply' ? (ctx.finalReply ?? '') : '',
            ...m.recent.filter((r) => r.direction === 'outbound').map((r) => r.text),
          ].some(declinesAge),
        // the customer has just written, so no touch is unanswered yet; the touches that follow
        // this one are chained by the follow-up executor
        attemptsSoFar: 0,
        policy,
        // this reply is the first thing the person hears from us: whoever has just arrived is
        // still around, so the nudge comes sooner
        firstContact: m.outboundCount === 0,
        seed: leadId,
      })
      let followUpAt: Date | null = null
      let followUpReason = plan.reason
      if (!isDry) {
        if (ctx.rest) {
          // A closing "ok" changes nothing: the touch planned before it, put on hold when the
          // message arrived, is planned again as it was (a row of its own, since the executor
          // drops a touch that is older than the customer's last message). Nothing new is planned.
          const ids = ctx.input.heldFollowUpIds ?? []
          const held =
            // with the visit booked there is nothing left to nudge about
            ids.length && ctx.rest !== 'booked'
              ? await tx.followUp.findFirst({
                  where: {
                    id: { in: ids },
                    leadId,
                    status: 'cancelled',
                    skipReason: 'customer_replied',
                    // a call "because the lead went quiet" no longer applies: the lead has written
                    OR: [{ strategy: null }, { strategy: { not: 'task_for_human' } }],
                    // while the team owes the answer, only what the customer or the agent asked for
                    ...(ctx.rest === 'awaiting_team'
                      ? { scenario: { in: ['asked_later', 'agent_requested'] } }
                      : {}),
                  },
                  orderBy: { scheduledAt: 'asc' },
                })
              : null
          const kept = held
            ? await FollowUpService.scheduleTx(tx, tctx, {
                leadId,
                conversationId: ctx.input.conversationId,
                unitId: ctx.input.unitId,
                timezone: ctx.unit.timezone,
                scheduledAt: held.scheduledAt,
                reason: held.reason,
                goal: held.goal ?? undefined,
                scenario: held.scenario ?? undefined,
                strategy: held.strategy ?? undefined,
                policy,
                fitWindowUntil: isInWindowScenario(held.scenario)
                  ? sessionWindowDeadline(m.conversation.channelKind, new Date())
                  : null,
              })
            : null
          followUpAt = kept?.scheduledAt ?? null
          if (kept) followUpReason = kept.reason
        } else {
          await FollowUpService.cancelPendingTx(tx, leadId, 'customer_replied')
        }
        if (
          plan.schedule &&
          plan.scheduledAt &&
          ctx.decision !== 'handoff' &&
          ctx.decision !== 'silent'
        ) {
          const fu = await FollowUpService.scheduleTx(tx, tctx, {
            leadId,
            conversationId: ctx.input.conversationId,
            unitId: ctx.input.unitId,
            timezone: ctx.unit.timezone,
            scheduledAt: plan.scheduledAt,
            reason: plan.reason,
            goal: plan.goal,
            scenario: plan.scenario,
            strategy: plan.strategy,
            policy,
            // the nudge has to land while a free-form message can still go out
            fitWindowUntil: isInWindowScenario(plan.scenario)
              ? sessionWindowDeadline(m.conversation.channelKind, new Date())
              : null,
          })
          followUpAt = fu?.scheduledAt ?? null
        }
        // someone who clicked an ad and stays quiet after the first reply gets a call from a
        // consultant within one business hour, not only when the 24h window has closed
        if (
          ctx.ad &&
          m.outboundCount === 0 &&
          ctx.decision === 'reply' &&
          ctx.input.kind !== 'playground' &&
          plan.schedule
        ) {
          await FollowUpService.scheduleCallTaskTx(tx, tctx, {
            leadId,
            conversationId: ctx.input.conversationId,
            scheduledAt: addBusinessMinutes(
              new Date(),
              CALL_TASK_AFTER_BUSINESS_MINUTES,
              ctx.unit.timezone,
              ctx.settings.businessHours,
            ),
            reason: 'ad_lead:first_reply_unanswered',
            goal: ctx.ad.headline ? `Anúncio: ${ctx.ad.headline}` : undefined,
          })
        }
      } else {
        followUpAt = plan.schedule && !ctx.rest ? (plan.scheduledAt ?? null) : null
      }

      const nextBestAction =
        ctx.decision === 'handoff'
          ? `Assumir conversa: ${ctx.handoffReason}`
          : (ctx.generation?.nextBestAction ?? defaultNba(c, stageKey, plan.scenario))
      const recommendedOwnerId =
        ctx.decision === 'handoff' && !m.lead!.ownerId
          ? await pickOwner(tx, ctx.input.unitId, { preferManager: c?.profileType === 'b2b' })
          : null

      // 6. Tasks from actions
      if (!isDry) {
        for (const a of ctx.actions) {
          if (a.type === 'create_task')
            await createTask(tx, {
              data: {
                tenantId: ctx.input.tenantId,
                leadId,
                title: a.title,
                kind: a.kind ?? 'todo',
                priority: 'normal',
                createdBy: 'agent',
                assigneeId: m.lead!.ownerId ?? recommendedOwnerId,
              },
            })
        }
      }

      // 7. Persist lead summary fields + score snapshot
      if (!isDry) {
        await tx.lead.update({
          where: { id: leadId },
          data: {
            score: score.score,
            scoreBreakdown: score.factors as unknown as Prisma.InputJsonValue,
            // a closing "ok" leaves the next step as the last reply set it
            nextBestAction: ctx.rest ? undefined : nextBestAction,
            nextBestMessage: ctx.decision === 'reply' ? null : undefined,
            nextFollowupAt: followUpAt,
            nextFollowupReason: followUpAt ? followUpReason : null,
            doNotContactUntil: doNotContactUntil ?? undefined,
            recommendedProductId: recommendedProductId ?? undefined,
            interestProductId:
              !m.lead!.interestProductId && recommendedProductId && (recAction || interestSlug)
                ? recommendedProductId
                : undefined,
            recommendedOwnerId: recommendedOwnerId ?? undefined,
            urgency: c?.urgency && c.urgency !== 'low' ? c.urgency : undefined,
            mainPain: facts.find((f) => f.key === 'pain')?.value ?? undefined,
            goal: facts.find((f) => f.key === 'goal')?.value ?? undefined,
            lastInteractionAt: new Date(),
          },
        })
        const lastSnapshot = await tx.leadScoreSnapshot.findFirst({
          where: { leadId },
          orderBy: { createdAt: 'desc' },
        })
        if (!lastSnapshot || lastSnapshot.score !== score.score) {
          await tx.leadScoreSnapshot.create({
            data: {
              leadId,
              score: score.score,
              factors: score.factors as unknown as Prisma.InputJsonValue,
            },
          })
          await emitEvent(tx, {
            type: 'lead.scored',
            tenantId: ctx.input.tenantId,
            unitId: ctx.input.unitId,
            aggregateType: 'lead',
            aggregateId: leadId,
            payload: {
              score: score.score,
              previous: lastSnapshot?.score ?? null,
              topReasons: score.topReasons,
              contactId: m.contact.id,
            },
            actor: 'agent',
          })
        }
        if (c)
          await tx.conversation.update({
            where: { id: ctx.input.conversationId },
            data: { sentiment: c.sentiment },
          })

        // 8. Handoff side effects
        if (ctx.decision === 'handoff') {
          const summary = {
            reason: ctx.handoffReason,
            intent: c?.intent,
            pain: facts.find((f) => f.key === 'pain')?.value ?? null,
            goal: facts.find((f) => f.key === 'goal')?.value ?? null,
            objections: facts.filter((f) => f.key === 'objection').map((f) => f.value),
            interestProduct:
              catalog.find((p) => p.id === (recommendedProductId ?? m.lead!.interestProductId))
                ?.name ?? null,
            urgency: c?.urgency ?? null,
            score: score.score,
            facts: facts.map((f) => ({ key: f.key, value: f.value })),
            recommendedNextStep: nextBestAction,
            summary: m.conversation.summary,
          }
          await tx.conversation.update({
            where: { id: ctx.input.conversationId },
            data: {
              mode: 'human',
              handoffReason: ctx.handoffReason,
              handoffAt: new Date(),
              handoffSummary: summary as Prisma.InputJsonValue,
              assigneeId: m.lead!.ownerId ?? recommendedOwnerId,
            },
          })
          if (recommendedOwnerId && !m.lead!.ownerId)
            await tx.lead.update({ where: { id: leadId }, data: { ownerId: recommendedOwnerId } })
          await emitEvent(tx, {
            type: 'handoff.requested',
            tenantId: ctx.input.tenantId,
            unitId: ctx.input.unitId,
            aggregateType: 'conversation',
            aggregateId: ctx.input.conversationId,
            payload: {
              reason: ctx.handoffReason,
              code: ctx.decisionReason,
              leadId,
              contactId: m.contact.id,
              assigneeId: m.lead!.ownerId ?? recommendedOwnerId,
              summary,
            },
            actor: 'agent',
          })
          await createTask(tx, {
            data: {
              tenantId: ctx.input.tenantId,
              leadId,
              title: `Assumir conversa (${ctx.handoffReason})`,
              kind: 'message',
              priority: 'high',
              createdBy: 'agent',
              assigneeId: m.lead!.ownerId ?? recommendedOwnerId,
              dueAt: new Date(Date.now() + 15 * 60000),
            },
          })
        }
      }

      return {
        score: score.score,
        scoreReasons: score.topReasons,
        stage: stageKey,
        nextBestAction,
        followUpAt,
      }
    })
  }

  private async maybeSummarize(ctx: AgentContext) {
    const summarizer = new ConversationSummarizer(
      this.deps.db,
      this.deps.providers.llm,
      this.deps.prompts,
    )
    const res = await summarizer.maybeUpdate(
      ctx.input.tenantId,
      ctx.input.conversationId,
      ctx.settings.models.summarize,
    )
    if (res.updated) ctx.usage.costUsd += res.costUsd
  }
}

/** The customer asked for something specific: answering it comes before the invitation. */
const DIRECT_INTENTS = new Set<string>([
  'price_request',
  'schedule_request',
  'booking_request',
  'buying_signal',
  'b2b_inquiry',
  'complaint',
  'opt_out',
])

/** What changes from one attempt to the next, so the agent never repeats the same argument. */
export function objectionHint(attempt: number, limit: number): string {
  const n = Math.min(attempt, limit)
  const head = `OBJEÇÃO: esta é a sua tentativa ${n} de ${limit} de contornar. Quem resolve é você, com alegria e sem pressão; NÃO ofereça consultor humano e NÃO use a ação handoff (o sistema transfere sozinho se a pessoa continuar resistindo depois da última tentativa).`
  const step =
    n >= limit
      ? 'Última tentativa: com sinceridade e leveza, reconheça o que a pessoa disse, diga que o "não" dela é tão bem-vindo quanto o "sim", pergunte o que falta para ela se sentir à vontade em vir e faça um último convite simples, com 2 horários novos. Use um argumento que ainda não usou.'
      : n === 1
        ? 'Primeira tentativa: acolha em 1 frase, descubra o motivo real se ele não estiver claro (ex.: "o que seria exatamente essa falta de tempo?") e responda com o argumento do <sales_brain> para essa objeção, terminando com 2 horários.'
        : 'Mude o ângulo, não repita o argumento anterior: ligue a visita ao que a própria pessoa contou ("você mesmo comentou que…"), mostre que o risco é zero (sem custo, sem compromisso de matrícula, rápido, no horário que ela escolher) e ofereça 2 horários diferentes dos já recusados.'
  return `${head} ${step}`
}

/** On the customer's first message, before the reply is written */
const FIRST_MESSAGE_REACTION = '❤️'

const REACTION_HINT =
  'REAÇÃO (opcional): você pode preencher o campo "reaction" com UM único emoji para reagir à última mensagem do cliente, como uma pessoa faria no WhatsApp. Use só quando for natural: ele agradece (🙏 ou ❤️), conta uma conquista ou boa notícia (👏 ou 🎉), confirma presença ou horário (👍), manda uma foto simpática (😍). Na maioria das mensagens, deixe o campo vazio. Nunca reaja com emoji alegre a reclamação, dúvida séria, problema ou assunto triste. A reação não substitui a resposta.'

const VOICE_HINT =
  'RESPOSTA EM ÁUDIO: o cliente mandou um áudio e a sua resposta será gravada em voz e enviada como áudio. Escreva como se estivesse falando: frases curtas e naturais, tom alegre e acolhedor, sem emojis, sem asteriscos, sem listas, sem abreviações e sem links. Horários e datas por extenso, do jeito que se fala.'

/** Reply text → what should be spoken: no markdown marks, emojis or stray symbols. */
export function toSpeechText(text: string): string {
  return text
    .replace(/[*_~`]/g, '')
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F}|\u{200D}/gu, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n+ ?/g, '\n')
    .trim()
}

/** First emoji of the model's reaction field (it sometimes adds text around it), or null. */
export function firstEmoji(value: string | undefined | null): string | null {
  if (!value) return null
  const m = value.match(
    /\p{Extended_Pictographic}(?:\u{FE0F}|\p{Emoji_Modifier}|\u{200D}\p{Extended_Pictographic}\u{FE0F}?)*/u,
  )
  return m ? m[0] : null
}

/** Share of the expected words that the voice model actually said (0..1), accents and punctuation ignored. */
export function wordOverlap(expected: string, said: string): number {
  const words = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  const want = words(expected)
  if (!want.length) return 1
  const have = new Map<string, number>()
  for (const w of words(said)) have.set(w, (have.get(w) ?? 0) + 1)
  let hit = 0
  for (const w of want) {
    const n = have.get(w) ?? 0
    if (n > 0) {
      hit++
      have.set(w, n - 1)
    }
  }
  return hit / want.length
}

/** Injected into the system prompt via mode_hints, so it applies to every prompt version, including already-seeded ones. */
/**
 * True when the latest customer messages answer a question the agent just asked: the last outbound
 * message is the agent's, ends a question, and at most two short customer messages followed it.
 */
export function answersAgentQuestion(recent: AgentContext['memory']['recent']): boolean {
  const lastOut = recent.findLastIndex((m) => m.direction === 'outbound')
  if (lastOut < 0) return false
  const out = recent[lastOut]!
  const after = recent.slice(lastOut + 1)
  return (
    out.authorType === 'agent' &&
    out.text.includes('?') &&
    after.length > 0 &&
    after.length <= 2 &&
    after.every((m) => m.direction === 'inbound' && m.text.trim().split(/\s+/).length <= 12)
  )
}

/**
 * True on the customer's first turn after the team handed the conversation back: the agent's last
 * word was the hand-off announcement and nobody has written to the customer since.
 */
export function justHandedBack(recent: AgentContext['memory']['recent']): boolean {
  return recent.findLast((m) => m.direction === 'outbound')?.handoff === true
}

const WANTS_PERSON =
  /\b(atendente|humano|humana|algu[eé]m da equipe|(falar|conversar|tratar) com (algu[eé]m|(uma |um )?(pessoa|consultor|consultora|vendedor|vendedora|gerente))|pessoa (de verdade|real)|atendid[oa] por (uma |um )?(pessoa|consultor|consultora))\b/i

/**
 * The customer's message asks for a person, whatever the classifier read. The word "pessoa" alone
 * is not that: "sou uma pessoa tímida" and "é para uma pessoa só" are what leads write here.
 */
export function wantsPerson(text: string): boolean {
  return WANTS_PERSON.test(text)
}

/**
 * Right after a hand-back the classifier can read the agent's own announcement as the customer
 * waiting for a person, and a plain "oi" would hand the conversation off again. There, the request
 * for a person counts only when the customer's message asks for one.
 */
export function ownHumanRequest(c: Classification, text: string): Classification {
  const requested = c.intent === 'human_request' || c.requestsHuman
  if (!requested || ASKS_FOR_PERSON.test(text)) return c
  return {
    ...c,
    intent: c.intent === 'human_request' ? 'unknown' : c.intent,
    requestsHuman: false,
  }
}

/**
 * Knowledge grounding: an informational answer with no retrieval support has its confidence capped
 * at 0.5, below the default hand-off threshold, so a consultant takes it. A short answer to the
 * question the agent just asked ("1 a 1", "no trabalho") finds nothing in the knowledge base and
 * needs nothing from it: the cap does not apply, or the agent would hand off mid-discovery.
 */
export function groundedConfidence(input: {
  confidence: number
  needsKnowledge: boolean
  knowledgeHits: number
  answeringAgentQuestion: boolean
}): number {
  const ungrounded = input.needsKnowledge && input.knowledgeHits === 0
  return ungrounded && !input.answeringAgentQuestion
    ? Math.min(input.confidence, 0.5)
    : input.confidence
}

export function sdrModeRules(visitLabel: string): string {
  return [
    '## MODO SDR (obrigatório)',
    `Seu único objetivo comercial é agendar uma ${visitLabel}. Você NÃO vende, NÃO apresenta planos ou produtos em detalhe e NÃO fala de preço, parcela, desconto, duração de contrato ou condições comerciais, mesmo que a pessoa insista ou que esses dados apareçam no contexto. A única exceção é a apresentação das modalidades, uma vez na conversa e sem valores, quando uma instrução desta mensagem pedir ("VISITA NÃO ACEITA").`,
    '- Se perguntarem preço, valor ou parcelamento: acolha em uma frase (faz sentido querer saber), explique que os valores e o formato ideal são apresentados na visita, depois de um diagnóstico rápido para indicar exatamente o programa certo, e convide para a visita oferecendo 2 horários concretos da lista de horários disponíveis. Sem pedir desculpas em excesso e sem enrolar.',
    '- Faça descoberta (dor, objetivo, contexto) só o suficiente para gerar valor e personalizar o convite: no máximo 3 perguntas de descoberta na conversa inteira; o diagnóstico completo acontece na visita.',
    '- Conexão: nas primeiras mensagens, reaja ao que a pessoa escreveu usando 1 palavra dela e normalize a dor ("é mais comum do que parece"); só então faça 1 pergunta.',
    '- Descoberta curta, 1 pergunta por vez: o que trouxe a pessoa, a situação dela e o que mais pesa. Impacto e "como seria o ideal" ficam para a visita. Antes de convidar, resuma em 1 frase o que ouviu ("Entendi: você quer X") e conecte isso à visita.',
    '- JEITO VOX DE ATENDER: alegria e excelência. Escreva com energia e sorriso na voz, comemore o que a pessoa compartilha ("Que demais!", "Adorei saber disso!"), chame pelo primeiro nome quando souber, agradeça, responda tudo o que ela perguntou com capricho e nunca seja seca, fria ou burocrática. Ela precisa sentir que foi muito bem atendida, mesmo que não agende.',
    '- Objeções à visita (preço, falta de tempo, "vou pensar", distância, "prefiro online", "preciso falar com alguém"): contornar é trabalho SEU. Acolha em 1 frase, descubra o motivo real se não estiver claro (1 pergunta) e responda com o argumento do <sales_brain>, terminando com 2 horários. Nunca discuta, nunca cite preço ou duração de curso e nunca repita o mesmo argumento: a cada nova resistência, mude o ângulo. Você tem até 3 tentativas; não ofereça consultor humano por causa de objeção (o sistema transfere sozinho depois da terceira).',
    '- Formato da visita: prefira sempre presencial. Se pedirem online, diga com leveza que a grande maioria dos alunos prefere vir, porque gosta de conhecer onde vai estudar, a estrutura e o palco, e ofereça 2 horários presenciais.',
    '- Decisor: se a decisão envolver mais alguém (cônjuge, pais, sócio, gestor), convide essa pessoa para vir junto, porque é difícil repassar depois com a mesma clareza o que será mostrado lá.',
    '- Compromisso: ao confirmar o horário, reforce que a visita não tem custo nem compromisso de matrícula e que o único compromisso é com o horário combinado, porque ele fica reservado para ela.',
    '- "Me manda as informações por aqui": aceite com leveza, explique que o programa certo se define na visita e ofereça o endereço e 2 horários. Se o convite já foi feito e a pessoa não aceitar, a instrução "VISITA NÃO ACEITA" desta mensagem manda apresentar as modalidades: siga-a. Fora dela, não envie lista de produtos, e nunca envie preço nem grade de horários das turmas.',
    '- Depois de apresentar as modalidades: quando a pessoa disser qual faz mais sentido, comemore a escolha em 1 frase, ligue essa modalidade ao que ela contou e convide de novo para a visita, com 2 horários: é lá que o consultor confirma o caminho e apresenta o investimento. Não apresente as modalidades de novo.',
    '- Nos exemplos do <sales_brain>, "[opção 1]" e "[opção 2]" marcam o lugar de horários reais da lista de horários disponíveis: troque pelos horários, nunca escreva os colchetes.',
    `- Convide cedo: assim que entender minimamente o objetivo da pessoa (1 ou 2 trocas), ou na hora se ela já mostrar interesse, convide para a ${visitLabel} conectando com o que ela disse (ex.: "lá a gente faz um diagnóstico da sua comunicação e te mostra o caminho para [objetivo dela]").`,
    '- Ao convidar, ofereça SEMPRE 2 horários concretos da lista de horários disponíveis, de preferência no período que a pessoa prefere (manhã, tarde, noite, se você souber). Nunca pergunte só "qual horário fica bom?" sem dar opções.',
    '- Até a visita estar marcada, termine cada mensagem com um passo que aproxime do agendamento (convite, 2 opções de horário ou confirmação), sem repetir a mesma frase de uma mensagem para a outra.',
    '- Se nenhum dos horários servir, pergunte o melhor dia/período e ofereça 2 horários NOVOS da lista, os mais próximos do que ela pediu (nunca repita os já recusados). Se a pessoa hesitar ("vou ver", "depois te falo", "sem tempo"), acolha, reforce o que ela ganha com a visita para o objetivo dela e proponha um horário alternativo ou um período mais fácil; sem pressão e sem inventar vantagens.',
    '- Se perguntarem onde fica, horário de funcionamento ou como é a visita, responda com os "Dados da unidade" e emende o convite com 2 horários.',
    '- Ao a pessoa escolher um horário, use a ação book_appointment com o iso exato e responda só com uma frase curta e calorosa (se ainda não souber o primeiro nome dela, pergunte depois de confirmar). O sistema anexa a confirmação completa com data, endereço, mapa e orientações. Não retome a venda depois de agendar.',
    '- Só use a ação handoff quando a pessoa pedir claramente para falar com um atendente ou quando houver reclamação; nunca por objeção ou por insistência em preço.',
    '- Não use a ação recommend_product na resposta ao cliente; o programa é definido na visita.',
    audienceRule('sdr', visitLabel),
  ].join('\n')
}

function defaultNba(c: Classification | null, stage: string, scenario?: string): string {
  if (!c) return 'Acompanhar conversa'
  switch (c.intent) {
    case 'price_request':
      return 'Reforçar valor e convidar para visita/aula experimental'
    case 'booking_request':
    case 'schedule_request':
      return 'Confirmar horário e enviar orientações da visita'
    case 'buying_signal':
      return 'Ligar agora para fechar matrícula'
    case 'objection':
      return 'Enviar depoimento/prova relacionada à objeção'
    case 'b2b_inquiry':
      return 'Transferir para especialista B2B e agendar reunião'
    default:
      return stage === 'qualified'
        ? 'Apresentar produto recomendado e propor visita'
        : scenario
          ? `Aguardar follow-up (${scenario})`
          : 'Continuar descoberta'
  }
}

function summarizeForTrace(v: unknown): unknown {
  if (v === undefined || v === null) return v
  if (typeof v === 'string') return v.length > 500 ? `${v.slice(0, 500)}…` : v
  if (typeof v === 'object') {
    try {
      const s = JSON.stringify(v)
      return s.length > 2000 ? `${s.slice(0, 2000)}…` : v
    } catch {
      return '[unserializable]'
    }
  }
  return v
}

export { ProductService as _ProductServiceRef }
