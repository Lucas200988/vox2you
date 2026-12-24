import type { Db, DbTx } from '@vox/db'
import { isQuietHours, nextAllowedTime } from '@vox/shared'
import { emitEvent } from '../events/outbox.js'
import type { TenantContext } from '../tenant/context.js'
import { ConsentService } from '../crm/consent-service.js'
import { CALL_TASK_SCENARIO, fitInWindow, spreadAfterQuietHours } from './planner.js'

export interface FollowUpPolicyResolved {
  maxPerWeek: number
  minHoursBetween: number
  maxAttempts: number
  quietHoursStart: string
  quietHoursEnd: string
  strategies: Record<string, { delayHours?: number; goal?: string }>
}

export async function loadFollowUpPolicy(db: Db | DbTx, unitId: string): Promise<FollowUpPolicyResolved> {
  const row = await db.followUpPolicy.findUnique({ where: { unitId } })
  return {
    maxPerWeek: row?.maxPerWeek ?? 3,
    minHoursBetween: row?.minHoursBetween ?? 6,
    maxAttempts: row?.maxAttempts ?? 4,
    quietHoursStart: row?.quietHoursStart ?? '21:00',
    quietHoursEnd: row?.quietHoursEnd ?? '08:00',
    strategies: (row?.strategies as FollowUpPolicyResolved['strategies'] | null) ?? {},
  }
}

export class FollowUpService {
  constructor(private readonly db: Db) {}

  /**
   * Schedules (or replaces) the pending follow-up for a lead, enforcing quiet hours and frequency limits.
   * `fitWindowUntil` keeps the touch inside the session window (null result when it cannot fit);
   * `internal` marks a follow-up that sends nothing to the customer (a task for a human), so the
   * messaging limits do not apply to it.
   */
  static async scheduleTx(
    tx: DbTx,
    ctx: TenantContext,
    params: { leadId: string; conversationId?: string; unitId: string; timezone: string; scheduledAt: Date; reason: string; goal?: string; scenario?: string; strategy?: string; policy: FollowUpPolicyResolved; fitWindowUntil?: Date | null; internal?: boolean },
  ) {
    const lead = await tx.lead.findFirst({ where: { id: params.leadId, tenantId: ctx.tenantId }, select: { contactId: true, doNotContactUntil: true } })
    if (!lead) return null
    if (await ConsentService.isOptedOut(tx, lead.contactId)) return null

    let at = params.scheduledAt
    if (!params.internal) {
      const weekAgo = new Date(Date.now() - 7 * 864e5)
      const sentThisWeek = await tx.followUp.count({ where: { leadId: params.leadId, status: 'sent', sentAt: { gte: weekAgo } } })
      if (sentThisWeek >= params.policy.maxPerWeek) return null
      // earliest moment allowed: the customer's "not before" date and the gap after the last touch
      let notBefore = lead.doNotContactUntil && lead.doNotContactUntil > at ? lead.doNotContactUntil : at
      const lastSent = await tx.followUp.findFirst({ where: { leadId: params.leadId, status: 'sent' }, orderBy: { sentAt: 'desc' } })
      if (lastSent?.sentAt) {
        const minNext = new Date(lastSent.sentAt.getTime() + params.policy.minHoursBetween * 36e5)
        if (notBefore < minNext) notBefore = minNext
      }
      if (params.fitWindowUntil) {
        const now = new Date()
        const fitted = fitInWindow({ at, notBefore: notBefore > now ? notBefore : now, deadline: params.fitWindowUntil, timezone: params.timezone, quietHoursStart: params.policy.quietHoursStart, quietHoursEnd: params.policy.quietHoursEnd })
        if (!fitted) return null
        at = fitted
      } else {
        at = notBefore
        if (isQuietHours(at, params.timezone, params.policy.quietHoursStart, params.policy.quietHoursEnd)) at = nextAllowedTime(at, params.timezone, params.policy.quietHoursStart, params.policy.quietHoursEnd)
      }
      // held back by quiet hours: each lead gets its own minute of the morning, not all the first one
      at = spreadAfterQuietHours({ at, timezone: params.timezone, quietHoursEnd: params.policy.quietHoursEnd, seed: params.leadId, deadline: params.fitWindowUntil ?? null })
    }
    const attempts = await tx.followUp.count({ where: { leadId: params.leadId, status: 'sent' } })

    // the task to call an ad lead runs beside the automatic touches: a new touch does not replace it
    await tx.followUp.updateMany({ where: { leadId: params.leadId, status: 'scheduled', OR: [{ scenario: null }, { scenario: { not: CALL_TASK_SCENARIO } }] }, data: { status: 'cancelled', skipReason: 'replaced' } })
    const fu = await tx.followUp.create({
      data: {
        tenantId: ctx.tenantId,
        leadId: params.leadId,
        conversationId: params.conversationId ?? null,
        scheduledAt: at,
        reason: params.reason,
        goal: params.goal ?? null,
        scenario: params.scenario ?? null,
        strategy: params.strategy ?? 'text',
        attempt: attempts + 1,
        createdBy: ctx.actor,
      },
    })
    await tx.lead.update({ where: { id: params.leadId }, data: { nextFollowupAt: at, nextFollowupReason: params.reason } })
    await emitEvent(tx, { type: 'followup.scheduled', tenantId: ctx.tenantId, unitId: params.unitId, aggregateType: 'lead', aggregateId: params.leadId, payload: { followUpId: fu.id, scheduledAt: at, reason: params.reason, scenario: params.scenario }, actor: ctx.actor })
    return fu
  }

  /**
   * A lead that came from an ad and stays quiet after the first reply gets a call from a consultant:
   * this row becomes that task when it falls due. It sends nothing to the customer, does not count
   * as a touch, and is cancelled like any other pending follow-up when the customer writes.
   */
  static async scheduleCallTaskTx(tx: DbTx, ctx: TenantContext, params: { leadId: string; conversationId: string; scheduledAt: Date; reason: string; goal?: string }) {
    const pending = await tx.followUp.findFirst({ where: { leadId: params.leadId, scenario: CALL_TASK_SCENARIO, status: 'scheduled' }, select: { id: true } })
    if (pending) return null
    return tx.followUp.create({
      data: {
        tenantId: ctx.tenantId,
        leadId: params.leadId,
        conversationId: params.conversationId,
        scheduledAt: params.scheduledAt,
        reason: params.reason,
        goal: params.goal ?? null,
        scenario: CALL_TASK_SCENARIO,
        strategy: 'task_for_human',
        createdBy: ctx.actor,
      },
    })
  }

  /** The customer replied: pending follow-ups are no longer needed. */
  static async cancelPendingTx(tx: DbTx, leadId: string, reason = 'customer_replied') {
    const res = await tx.followUp.updateMany({ where: { leadId, status: 'scheduled' }, data: { status: 'cancelled', skipReason: reason } })
    if (res.count) await tx.lead.update({ where: { id: leadId }, data: { nextFollowupAt: null, nextFollowupReason: null } })
    return res.count
  }

  async listDue(now = new Date(), limit = 50) {
    return this.db.followUp.findMany({
      where: { status: 'scheduled', scheduledAt: { lte: now } },
      include: { lead: { include: { contact: true, unit: true, stage: true } }, conversation: { include: { channel: true } } },
      orderBy: { scheduledAt: 'asc' },
      take: limit,
    })
  }

  async markSent(id: string, messageId?: string) {
    return this.db.$transaction(async (tx) => {
      const fu = await tx.followUp.update({ where: { id }, data: { status: 'sent', sentAt: new Date(), draftMessage: undefined } })
      await tx.lead.update({ where: { id: fu.leadId }, data: { nextFollowupAt: null } })
      await emitEvent(tx, { type: 'followup.sent', tenantId: fu.tenantId, aggregateType: 'lead', aggregateId: fu.leadId, payload: { followUpId: id, messageId, attempt: fu.attempt, scenario: fu.scenario }, actor: 'agent' })
      return fu
    })
  }

  async skip(id: string, reason: string) {
    return this.db.followUp.update({ where: { id }, data: { status: 'skipped', skipReason: reason } })
  }

  async listForLead(ctx: TenantContext, leadId: string) {
    return this.db.followUp.findMany({ where: { leadId, tenantId: ctx.tenantId }, orderBy: { createdAt: 'desc' } })
  }
}
