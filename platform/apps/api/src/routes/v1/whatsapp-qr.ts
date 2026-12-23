import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { AgentProfileSchema } from '@vox/shared'
import { applyChannelConnection, NotFoundError, ValidationError } from '@vox/core'
import { evolutionInstanceName, type EvolutionGateway } from '@vox/providers'

const UnitQuery = z.object({ unitId: z.string().uuid(), profile: AgentProfileSchema })

export type WhatsAppQrStatus =
  'disabled' | 'not_configured' | 'waiting_qr' | 'connected' | 'disconnected'

/**
 * WhatsApp linked by QR code (Configurações → Integrações → "WhatsApp (QR Code)"): one Evolution
 * gateway instance per unit and agent (`profile`), so each agent answers on its own number. The screen calls `connect`, shows the QR and polls `status` until the
 * phone is linked; `logout` unlinks it (conversation history stays).
 */
export const whatsappQrRoutes: FastifyPluginAsync = async (app) => {
  const db = app.ctx.db

  const unitOf = async (tenantId: string, unitId: string) => {
    const unit = await db.unit.findFirst({ where: { id: unitId, tenantId }, select: { id: true } })
    if (!unit) throw new NotFoundError('Unit', unitId)
    return unit
  }

  const channelOf = (tenantId: string, unitId: string, profile: string) =>
    db.channel.findFirst({
      where: { tenantId, unitId, kind: 'whatsapp', provider: 'evolution', agentProfile: profile },
      orderBy: { createdAt: 'asc' },
    })

  /** An extra agent must exist before a number is linked to it */
  const agentOf = async (unitId: string, profile: string) => {
    if (profile === 'default') return null
    const agent = await db.agentSettings.findUnique({
      where: { unitId_profile: { unitId, profile } },
      select: { agentName: true },
    })
    if (!agent) throw new NotFoundError('Agent', profile)
    return agent
  }

  const requireGateway = (): EvolutionGateway => {
    if (!app.ctx.evolution)
      throw new ValidationError(
        'WhatsApp por QR Code não está habilitado neste servidor (falta EVOLUTION_URL / EVOLUTION_API_KEY no .env)',
      )
    return app.ctx.evolution
  }

  /** Reads the gateway, syncs the channel row and returns what the screen shows. */
  const status = async (tenantId: string, unitId: string, profile: string) => {
    const gw = app.ctx.evolution
    if (!gw) return { status: 'disabled' as WhatsAppQrStatus }
    const found = await channelOf(tenantId, unitId, profile)
    if (!found) return { status: 'not_configured' as WhatsAppQrStatus }
    const info = await gw.info(found.externalId)
    await applyChannelConnection(db, found.id, {
      state: info.state,
      phone: info.phone,
      profileName: info.profileName,
    })
    const qr = info.state === 'connecting' ? (await gw.connect(found.externalId)).qr : undefined
    const channel = (await db.channel.findUnique({ where: { id: found.id } })) ?? found
    const cfg = (channel.config as Record<string, unknown> | null) ?? {}
    const s: WhatsAppQrStatus =
      info.state === 'open' && channel.status === 'active'
        ? 'connected'
        : info.state === 'connecting'
          ? 'waiting_qr'
          : 'disconnected'
    return {
      status: s,
      qr,
      channelId: channel.id,
      phone: (cfg['phone'] as string | undefined) ?? null,
      profileName: (cfg['profileName'] as string | undefined) ?? null,
      connectedAt: (cfg['connectedAt'] as string | undefined) ?? null,
      disconnectedAt: (cfg['disconnectedAt'] as string | undefined) ?? null,
    }
  }

  app.get(
    '/whatsapp-qr/status',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => {
      const { unitId, profile } = req.query as z.infer<typeof UnitQuery>
      await unitOf(req.auth!.tenantId, unitId)
      return status(req.auth!.tenantId, unitId, profile)
    },
  )

  app.post(
    '/whatsapp-qr/connect',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { unitId, profile } = req.query as z.infer<typeof UnitQuery>
      const tenantId = req.auth!.tenantId
      await unitOf(tenantId, unitId)
      const agent = await agentOf(unitId, profile)
      const gw = requireGateway()
      const token = app.ctx.config.EVOLUTION_WEBHOOK_TOKEN
      if (!token)
        throw new ValidationError(
          'Falta EVOLUTION_WEBHOOK_TOKEN no .env do servidor (rode o deploy de novo para gerá-lo)',
        )
      const instance = evolutionInstanceName(unitId, profile)
      const existing = await db.channel.findUnique({
        where: { kind_externalId: { kind: 'whatsapp', externalId: instance } },
      })
      if (!existing)
        await db.channel.create({
          data: {
            tenantId,
            unitId,
            kind: 'whatsapp',
            provider: 'evolution',
            externalId: instance,
            agentProfile: profile,
            name: agent ? `WhatsApp (QR Code) · ${agent.agentName}` : 'WhatsApp (QR Code)',
            status: 'pending',
          },
        })
      const state = await gw.state(instance)
      if (state === 'missing') await gw.createInstance(instance)
      await gw.setWebhook(instance, app.ctx.config.EVOLUTION_WEBHOOK_URL, token)
      if (state !== 'open') await gw.connect(instance)
      return status(tenantId, unitId, profile)
    },
  )

  app.post(
    '/whatsapp-qr/logout',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { unitId, profile } = req.query as z.infer<typeof UnitQuery>
      const tenantId = req.auth!.tenantId
      await unitOf(tenantId, unitId)
      const gw = requireGateway()
      const channel = await channelOf(tenantId, unitId, profile)
      if (!channel) return { status: 'not_configured' as WhatsAppQrStatus }
      await gw.logout(channel.externalId)
      // Deliberate unlink: no "disconnected" alert to the managers
      const cfg = (channel.config as Record<string, unknown> | null) ?? {}
      await db.channel.update({
        where: { id: channel.id },
        data: {
          status: 'disconnected',
          config: { ...cfg, disconnectedAt: new Date().toISOString(), disconnectReason: 'logout' },
        },
      })
      return status(tenantId, unitId, profile)
    },
  )
}
