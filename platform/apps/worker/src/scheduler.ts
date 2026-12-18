import { EvolutionGateway, evolutionConfigFromEnv } from '@vox/providers'
import {
  applyChannelConnection,
  CampaignService,
  claimUnpublishedEvents,
  FollowUpService,
  KnowledgeIngestionService,
  VisitReminderService,
} from '@vox/core'
import type { WorkerContext } from './main.js'
import { withTenant } from './tenant.js'

/**
 * Lightweight schedulers. Every tick first takes a Redis lock (`SET NX PX`, TTL = interval, never
 * released early) so that with several worker replicas each tick runs on exactly one of them; the
 * tasks themselves are idempotent (outbox claims in a transaction, queue jobs are deduplicated by
 * jobId, reminders/SLA record what they sent), so a late overlap is harmless.
 */
export function startSchedulers(ctx: WorkerContext): () => void {
  const timers: NodeJS.Timeout[] = []
  const every = (ms: number, name: string, fn: () => Promise<void>) => {
    let running = false
    const t = setInterval(async () => {
      if (running) return
      running = true
      try {
        if (!(await acquireTick(ctx, name, ms))) return
        await fn()
      } catch (err) {
        ctx.logger.error({ err, scheduler: name }, 'scheduler tick failed')
      } finally {
        running = false
      }
    }, ms)
    t.unref()
    timers.push(t)
  }

  // Outbox dispatcher: claim unpublished domain events and enqueue them for side effects
  every(ctx.config.OUTBOX_POLL_MS, 'dispatch-outbox', async () => {
    const events = await ctx.db.$transaction((tx) => claimUnpublishedEvents(tx, 200))
    if (!events.length) return
    await ctx.queues.events.addBulk(
      events.map((e) => ({
        name: e.type,
        data: { eventId: e.id },
        opts: {
          jobId: `evt-${e.id}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 500,
          removeOnFail: 2000,
        },
      })),
    )
  })

  // Due follow-ups → followups queue
  every(ctx.config.FOLLOWUP_POLL_MS, 'due-followups', async () => {
    const due = await new FollowUpService(ctx.db).listDue(new Date(), 100)
    if (!due.length) return
    await ctx.queues.followups.addBulk(
      due.map((f) => ({
        name: 'followup',
        data: { followUpId: f.id },
        opts: {
          jobId: `fu-${f.id}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 60000 },
          removeOnComplete: 500,
        },
      })),
    )
  })

  // Visit reminders (24h / 2h before) and outcomes (prompt after 2h, no-show after 24h)
  every(10 * 60 * 1000, 'visit-reminders', async () => {
    const reminders = new VisitReminderService(ctx.db, ctx.providers, ctx.logger, ctx.realtime)
    const sent = await reminders.sendDueReminders()
    if (sent.length) ctx.logger.info({ sent }, 'visit reminders sent')
    const outcomes = await reminders.handleOverdue()
    if (outcomes.prompted || outcomes.noShow) ctx.logger.info(outcomes, 'visit outcomes processed')
  })

  // Campaigns: start due ones and send one throttled batch per running campaign (per-tenant providers)
  every(60 * 1000, 'campaigns', async () => {
    const campaigns = new CampaignService(ctx.db, {
      providers: ctx.providers,
      realtime: ctx.realtime,
      logger: ctx.logger,
    })
    const out = await campaigns.processTick(new Date(), (tenantId, fn) =>
      withTenant(ctx, tenantId, fn),
    )
    const active = out.filter((o) => o.sent || o.failed || o.done)
    if (active.length) ctx.logger.info({ campaigns: active }, 'campaign batches processed')
  })

  // Knowledge governance: expire documents past validity (hourly)
  every(60 * 60 * 1000, 'expire-knowledge', async () => {
    const n = await new KnowledgeIngestionService(
      ctx.db,
      ctx.providers,
      ctx.logger,
    ).expireOutdated()
    if (n) ctx.logger.info({ expired: n }, 'knowledge documents expired')
  })

  // SLA: flag leads exceeding stage max hours (every 10 min) → domain event lead.inactive
  every(10 * 60 * 1000, 'sla-check', async () => {
    const stale = await ctx.db.lead.findMany({
      where: { status: 'open', stage: { maxHoursInStage: { not: null } } },
      include: { stage: true },
      take: 500,
    })
    const now = Date.now()
    for (const lead of stale) {
      const limit = lead.stage.maxHoursInStage!
      if (now - lead.stageEnteredAt.getTime() < limit * 36e5) continue
      const recent = await ctx.db.domainEvent.findFirst({
        where: {
          type: 'lead.inactive',
          aggregateId: lead.id,
          occurredAt: { gte: new Date(now - 24 * 36e5) },
        },
      })
      if (recent) continue
      await ctx.db.domainEvent.create({
        data: {
          tenantId: lead.tenantId,
          unitId: lead.unitId,
          type: 'lead.inactive',
          aggregateType: 'lead',
          aggregateId: lead.id,
          payload: {
            stage: lead.stage.key,
            hoursInStage: Math.round((now - lead.stageEnteredAt.getTime()) / 36e5),
            limit,
            contactId: lead.contactId,
            ownerId: lead.ownerId,
          },
          actor: 'system',
        },
      })
    }
  })

  // WhatsApp by QR code: the gateway's connection webhook can be missed (restart, network), so
  // confirm every 5 min that linked numbers are still linked. A drop marks the channel
  // disconnected and notifies the unit's managers (channel.disconnected).
  const evolutionCfg = evolutionConfigFromEnv(process.env)
  if (evolutionCfg) {
    const gateway = new EvolutionGateway(evolutionCfg)
    every(5 * 60 * 1000, 'whatsapp-qr-health', async () => {
      const channels = await ctx.db.channel.findMany({
        where: { provider: 'evolution', status: { in: ['active', 'disconnected'] } },
        select: { id: true, externalId: true, status: true },
      })
      for (const ch of channels) {
        try {
          const info = await gateway.info(ch.externalId)
          // A drop is only "close"/"missing"; "connecting" is Baileys reconnecting on its own
          if (info.state === 'connecting') continue
          const res = await applyChannelConnection(ctx.db, ch.id, info)
          if (res?.changed)
            ctx.logger.warn(
              { channelId: ch.id, instance: ch.externalId, from: ch.status, to: res.status },
              'whatsapp qr connection changed',
            )
        } catch (err) {
          ctx.logger.error({ err, instance: ch.externalId }, 'whatsapp qr health check failed')
        }
      }
    })
  }

  // Idempotency key cleanup (daily, keep 7 days)
  every(24 * 60 * 60 * 1000, 'cleanup-idempotency', async () => {
    await ctx.db.idempotencyKey.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - 7 * 864e5) } },
    })
  })

  return () => timers.forEach((t) => clearInterval(t))
}

/** One replica per tick: the lock lives for the whole interval, so no early release is needed. */
export async function acquireTick(
  ctx: WorkerContext,
  name: string,
  intervalMs: number,
): Promise<boolean> {
  try {
    const ok = await ctx.redis.set(
      `vox:scheduler:${name}`,
      ctx.instanceId,
      'PX',
      Math.max(1000, intervalMs - 250),
      'NX',
    )
    return ok === 'OK'
  } catch (err) {
    ctx.logger.warn({ err, scheduler: name }, 'scheduler lock unavailable; skipping tick')
    return false
  }
}
