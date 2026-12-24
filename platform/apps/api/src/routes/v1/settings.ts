import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import type { Prisma } from '@vox/db'
import {
  AgentCreateSchema,
  AgentProfileSchema,
  AgentSettingsInputSchema,
  ROLES,
  formatInZone,
  parseCoordinates,
} from '@vox/shared'
import { checkIntegration } from '@vox/providers'
import {
  DEFAULT_SCORING_WEIGHTS,
  MAX_UNIT_MEDIA,
  NotFoundError,
  UnitMediaService,
  ValidationError,
  agentProfileKey,
  byteRange,
  contentDisposition,
  hashPassword,
  instagramHandle,
  integrationKind,
  listUnitAgents,
  loadAgentSettings,
  loadFollowUpPolicy,
  parseClosedDates,
  saveUnitClosedDates,
  saveUnitInstagram,
  servedAs,
  type UnitMediaItem,
} from '@vox/core'

const UnitQuery = z.object({ unitId: z.string().uuid() })
/** Agent settings are per unit and agent; without `profile` it is the unit's main agent */
const AgentQuery = UnitQuery.extend({ profile: AgentProfileSchema })

const NEW_AGENT_PERSONA = {
  closer:
    'Consultor de matrículas da VOX: alegre, seguro e atencioso. Conduz a conversa do primeiro oi até a matrícula com excelência no atendimento e fala como uma pessoa real no WhatsApp.',
  sdr: 'Consultor comercial da VOX: acolhedor, direto e entusiasmado com comunicação. Fala como uma pessoa real no WhatsApp.',
} as const
const NEW_AGENT_TONE =
  'Frases curtas, calor humano, zero robotismo, no máximo um emoji quando natural.'

export const settingsRoutes: FastifyPluginAsync = async (app) => {
  const db = app.ctx.db

  app.get(
    '/units',
    { schema: { tags: ['settings'] }, preHandler: app.requireAuth() },
    async (req) => {
      const auth = req.auth!
      return {
        items: await db.unit.findMany({
          where: {
            tenantId: auth.tenantId,
            ...(auth.unitIds.length && !['owner', 'admin', 'system'].includes(auth.role)
              ? { id: { in: auth.unitIds } }
              : {}),
          },
          include: { channels: true, calendars: true },
          orderBy: { name: 'asc' },
        }),
      }
    },
  )

  app.patch(
    '/units/:id',
    {
      schema: {
        tags: ['settings'],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          name: z.string().optional(),
          city: z.string().nullable().optional(),
          state: z.string().nullable().optional(),
          address: z.string().nullable().optional(),
          /** "lat, long" or a Google Maps link with the coordinates; empty clears the pin */
          location: z.string().max(2000).nullable().optional(),
          phone: z.string().nullable().optional(),
          email: z.string().nullable().optional(),
          timezone: z.string().optional(),
          /** "@perfil", "perfil" or the link of the profile; empty clears it */
          instagram: z.string().max(200).nullable().optional(),
          /** Days the unit does not open, one a line: "25/12/2026 Natal", "24/12 a 03/01"; empty clears them */
          closedDates: z.string().max(4000).nullable().optional(),
        }),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const id = (req.params as { id: string }).id
      const unit = await db.unit.findFirst({ where: { id, tenantId: req.auth!.tenantId } })
      if (!unit) throw new NotFoundError('Unit', id)
      const { location, instagram, closedDates, ...rest } = req.body as {
        location?: string | null
        instagram?: string | null
        closedDates?: string | null
      } & Prisma.UnitUpdateInput
      // a date typed with no year is the next time it comes, counted in the unit's own days
      const timezone = typeof rest.timezone === 'string' ? rest.timezone : unit.timezone
      const closed = parseClosedDates(closedDates, formatInZone(new Date(), timezone, 'yyyy-MM-dd'))
      if (closed.problems.length)
        throw new ValidationError(`Datas sem atendimento: ${closed.problems.join('; ')}`)
      const handle = instagram?.trim() ? instagramHandle(instagram) : null
      if (instagram?.trim() && !handle)
        throw new ValidationError(
          'Instagram inválido: informe o @ do perfil (ex.: @vox.cuiaba) ou cole o link do perfil, não o de uma publicação',
        )
      const data: Prisma.UnitUpdateInput = { ...rest }
      if (location !== undefined) {
        const coords = parseCoordinates(location)
        if (location?.trim() && !coords)
          throw new ValidationError(
            'Localização inválida: use "latitude, longitude" (ex.: -15.5989, -56.0949) ou um link do Google Maps com as coordenadas',
          )
        data.latitude = coords?.latitude ?? null
        data.longitude = coords?.longitude ?? null
      }
      const updated = await db.unit.update({ where: { id }, data })
      if (instagram === undefined && closedDates === undefined) return updated
      // kept in the unit's settings, beside its photos and videos
      if (instagram !== undefined) await saveUnitInstagram(db, req.auth!.tenantId, id, handle)
      if (closedDates !== undefined)
        await saveUnitClosedDates(db, req.auth!.tenantId, id, closed.dates)
      return db.unit.findUniqueOrThrow({ where: { id } })
    },
  )

  // Real photos and videos of the unit: the agent sends one in its last follow-up, in place of
  // asking again whether the person is still interested.
  const unitMedia = new UnitMediaService(db, app.ctx.providers.storage)
  const UnitParams = z.object({ id: z.string().uuid() })
  const MediaParams = UnitParams.extend({ mediaId: z.string().uuid() })
  /** What the CRM lists about each file */
  const mediaView = (m: UnitMediaItem) => ({
    id: m.id,
    kind: m.kind,
    mimeType: m.mimeType,
    fileName: m.fileName,
    sizeBytes: m.sizeBytes,
    description: m.description,
    createdAt: m.createdAt,
  })

  app.get(
    '/units/:id/media',
    { schema: { tags: ['settings'], params: UnitParams }, preHandler: app.requireAuth() },
    async (req) => {
      const { id } = req.params as z.infer<typeof UnitParams>
      const items = await unitMedia.list(req.auth!.tenantId, id)
      return { items: items.map(mediaView), max: MAX_UNIT_MEDIA }
    },
  )

  // The optional "description" field comes before the file in the form.
  app.post(
    '/units/:id/media',
    {
      schema: { tags: ['settings'], params: UnitParams, consumes: ['multipart/form-data'] },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { id } = req.params as z.infer<typeof UnitParams>
      const file = await req.file()
      if (!file) return app.httpErrors.badRequest('file is required')
      const buffer = await file.toBuffer().catch((err: { code?: string }) => {
        if (err.code === 'FST_REQ_FILE_TOO_LARGE')
          throw new ValidationError('Arquivo acima de 16 MB: o WhatsApp não aceita')
        throw err
      })
      const part = file.fields['description']
      const field = (Array.isArray(part) ? part[0] : part) as { value?: unknown } | undefined
      const item = await unitMedia.add(req.auth!.tenantId, id, {
        buffer,
        mimeType: file.mimetype,
        fileName: file.filename,
        description: typeof field?.value === 'string' ? field.value : null,
        createdBy: req.auth!.userId ?? null,
      })
      await db.auditLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'unit_media.add',
          entityType: 'unit',
          entityId: id,
          after: { mediaId: item.id, kind: item.kind, fileName: item.fileName },
        },
      })
      return { item: mediaView(item) }
    },
  )

  app.delete(
    '/units/:id/media/:mediaId',
    {
      schema: { tags: ['settings'], params: MediaParams },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { id, mediaId } = req.params as z.infer<typeof MediaParams>
      await unitMedia.remove(req.auth!.tenantId, id, mediaId)
      await db.auditLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'unit_media.remove',
          entityType: 'unit',
          entityId: id,
          before: { mediaId },
        },
      })
      return { ok: true }
    },
  )

  // The file itself, for the CRM to show. Served as a file, never as a page of ours.
  app.get(
    '/units/:id/media/:mediaId/file',
    { schema: { tags: ['settings'], params: MediaParams }, preHandler: app.requireAuth() },
    async (req, reply) => {
      const { id, mediaId } = req.params as z.infer<typeof MediaParams>
      const { item, buffer } = await unitMedia.read(req.auth!.tenantId, id, mediaId)
      const size = buffer.length
      const served = servedAs(item.mimeType)
      reply
        .header('content-type', served.contentType)
        .header('content-disposition', contentDisposition(served.inline, item.fileName))
        .header('content-security-policy', 'sandbox')
        .header('cache-control', 'private, max-age=86400')
        .header('accept-ranges', 'bytes')
      const range = byteRange(req.headers.range, size)
      if (range === 'unsatisfiable')
        return reply.code(416).header('content-range', `bytes */${size}`).send()
      if (range)
        return reply
          .code(206)
          .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
          .send(buffer.subarray(range.start, range.end + 1))
      return reply.send(buffer)
    },
  )

  app.get(
    '/agent-settings',
    {
      schema: { tags: ['settings'], querystring: AgentQuery },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => {
      const { unitId, profile } = req.query as z.infer<typeof AgentQuery>
      const row = await db.agentSettings.findUnique({
        where: { unitId_profile: { unitId, profile } },
      })
      if (!row && profile !== 'default') throw new NotFoundError('Agent', profile)
      const resolved = await loadAgentSettings(db, unitId, app.ctx.providers.models, profile)
      return { row, resolved, defaults: app.ctx.providers.models }
    },
  )

  /** The unit's agents (the main one first), each with the WhatsApp number linked to it by QR code. */
  app.get(
    '/agents',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId: string }
      const unit = await db.unit.findFirst({
        where: { id: unitId, tenantId: req.auth!.tenantId },
        select: { id: true },
      })
      if (!unit) throw new NotFoundError('Unit', unitId)
      const [agents, channels] = await Promise.all([
        listUnitAgents(db, unitId),
        db.channel.findMany({
          where: { unitId, kind: 'whatsapp', provider: 'evolution' },
          select: { agentProfile: true, status: true, config: true },
          orderBy: { createdAt: 'asc' },
        }),
      ])
      return {
        items: agents.map((a) => {
          const ch = channels.find((c) => c.agentProfile === a.profile)
          return {
            ...a,
            whatsapp: ch
              ? {
                  status: ch.status,
                  phone: (ch.config as { phone?: string } | null)?.phone ?? null,
                }
              : null,
          }
        }),
      }
    },
  )

  /**
   * A new agent for the unit, with its own name, sales mode, playbook and (once linked) WhatsApp
   * number. Opening hours, models and visit details start as a copy of the main agent's.
   */
  app.post(
    '/agents',
    {
      schema: { tags: ['settings'], querystring: UnitQuery, body: AgentCreateSchema },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId: string }
      const unit = await db.unit.findFirst({ where: { id: unitId, tenantId: req.auth!.tenantId } })
      if (!unit) throw new NotFoundError('Unit', unitId)
      const body = req.body as z.infer<typeof AgentCreateSchema>
      const profile = agentProfileKey(body.agentName)
      if (!profile)
        throw new ValidationError('Escolha outro nome para o agente (use letras ou números)')
      const taken = await db.agentSettings.findUnique({
        where: { unitId_profile: { unitId, profile } },
        select: { id: true },
      })
      if (taken) throw new ValidationError(`Já existe um agente "${body.agentName}" nesta unidade`)
      const main = await db.agentSettings.findUnique({
        where: { unitId_profile: { unitId, profile: 'default' } },
      })
      const mainExtra = (main?.extra as Record<string, unknown> | null) ?? {}
      const created = await db.agentSettings.create({
        data: {
          unitId,
          profile,
          enabled: true,
          agentName: body.agentName,
          persona: NEW_AGENT_PERSONA[body.salesMode],
          tone: main?.tone ?? NEW_AGENT_TONE,
          models: (main?.models ?? {}) as Prisma.InputJsonValue,
          handoffRules: (main?.handoffRules ?? {}) as Prisma.InputJsonValue,
          businessHours: (main?.businessHours ?? {}) as Prisma.InputJsonValue,
          outOfHoursMessage: main?.outOfHoursMessage ?? null,
          ...(main
            ? {
                maxReplyChars: main.maxReplyChars,
                maxQuestionsPerReply: main.maxQuestionsPerReply,
                minConfidence: main.minConfidence,
                autoStageTransitions: main.autoStageTransitions,
              }
            : {}),
          extra: {
            salesMode: body.salesMode,
            ...(mainExtra['visitLabel'] ? { visitLabel: mainExtra['visitLabel'] } : {}),
            ...(mainExtra['visitInstructions']
              ? { visitInstructions: mainExtra['visitInstructions'] }
              : {}),
            ...(mainExtra['imageUnderstanding'] !== undefined
              ? { imageUnderstanding: mainExtra['imageUnderstanding'] }
              : {}),
            ...(mainExtra['reactions'] !== undefined ? { reactions: mainExtra['reactions'] } : {}),
            ...(mainExtra['humanPacing'] !== undefined
              ? { humanPacing: mainExtra['humanPacing'] }
              : {}),
            voiceReplies: false,
          } as Prisma.InputJsonValue,
        },
      })
      await db.auditLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'agent_settings.create',
          entityType: 'agent_settings',
          entityId: created.id,
          after: { profile, ...body } as Prisma.InputJsonValue,
        },
      })
      return { profile, agentName: created.agentName, salesMode: body.salesMode }
    },
  )

  app.put(
    '/agent-settings',
    {
      schema: { tags: ['settings'], querystring: AgentQuery, body: AgentSettingsInputSchema },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { unitId, profile } = req.query as z.infer<typeof AgentQuery>
      const unit = await db.unit.findFirst({ where: { id: unitId, tenantId: req.auth!.tenantId } })
      if (!unit) throw new NotFoundError('Unit', unitId)
      const body = req.body as z.infer<typeof AgentSettingsInputSchema>
      const {
        salesMode,
        visitLabel,
        visitInstructions,
        paymentInstructions,
        voiceReplies,
        voiceName,
        imageUnderstanding,
        reactions,
        humanPacing,
        ...columns
      } = body
      // salesMode / visitLabel / visitInstructions live in the `extra` JSON column; merge so other extra keys survive
      const current = await db.agentSettings.findUnique({
        where: { unitId_profile: { unitId, profile } },
        select: { extra: true },
      })
      // only the main agent is created on first save; the others are created with POST /agents
      if (!current && profile !== 'default') throw new NotFoundError('Agent', profile)
      const extra = {
        ...((current?.extra as Record<string, unknown> | null) ?? {}),
        ...(salesMode !== undefined ? { salesMode } : {}),
        ...(visitLabel !== undefined ? { visitLabel } : {}),
        ...(visitInstructions !== undefined ? { visitInstructions } : {}),
        ...(paymentInstructions !== undefined ? { paymentInstructions } : {}),
        ...(voiceReplies !== undefined ? { voiceReplies } : {}),
        ...(voiceName !== undefined ? { voiceName } : {}),
        ...(imageUnderstanding !== undefined ? { imageUnderstanding } : {}),
        ...(reactions !== undefined ? { reactions } : {}),
        ...(humanPacing !== undefined ? { humanPacing } : {}),
      } as Prisma.InputJsonValue
      const data = {
        ...columns,
        extra,
        models: body.models as Prisma.InputJsonValue | undefined,
        handoffRules: body.handoffRules as Prisma.InputJsonValue | undefined,
        businessHours: body.businessHours as Prisma.InputJsonValue | undefined,
      }
      const updated = await db.agentSettings.upsert({
        where: { unitId_profile: { unitId, profile } },
        update: data,
        create: { unitId, profile, ...data },
      })
      await db.auditLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'agent_settings.update',
          entityType: 'agent_settings',
          entityId: updated.id,
          after: body as Prisma.InputJsonValue,
        },
      })
      return updated
    },
  )

  app.get(
    '/scoring',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId: string }
      const row = await db.scoringConfig.findFirst({ where: { unitId, isActive: true } })
      return {
        weights: {
          ...DEFAULT_SCORING_WEIGHTS,
          ...((row?.weights as Record<string, number> | null) ?? {}),
        },
        defaults: DEFAULT_SCORING_WEIGHTS,
      }
    },
  )

  app.put(
    '/scoring',
    {
      schema: {
        tags: ['settings'],
        querystring: UnitQuery,
        body: z.object({ weights: z.record(z.string(), z.number()) }),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId: string }
      const { weights } = req.body as { weights: Record<string, number> }
      const row = await db.scoringConfig.findFirst({ where: { unitId, isActive: true } })
      return row
        ? db.scoringConfig.update({ where: { id: row.id }, data: { weights } })
        : db.scoringConfig.create({ data: { unitId, name: 'default', weights } })
    },
  )

  app.get(
    '/followup-policy',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => loadFollowUpPolicy(db, (req.query as { unitId: string }).unitId),
  )

  app.put(
    '/followup-policy',
    {
      schema: {
        tags: ['settings'],
        querystring: UnitQuery,
        body: z.object({
          maxPerWeek: z.number().int().min(0).max(14).optional(),
          minHoursBetween: z.number().int().min(1).optional(),
          maxAttempts: z.number().int().min(0).max(20).optional(),
          quietHoursStart: z.string().optional(),
          quietHoursEnd: z.string().optional(),
          strategies: z
            .record(
              z.string(),
              z.object({ delayHours: z.number().optional(), goal: z.string().optional() }),
            )
            .optional(),
        }),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId: string }
      const body = req.body as Record<string, unknown>
      return db.followUpPolicy.upsert({
        where: { unitId },
        update: body as Prisma.FollowUpPolicyUpdateInput,
        create: { ...(body as Omit<Prisma.FollowUpPolicyUncheckedCreateInput, 'unitId'>), unitId },
      })
    },
  )

  app.get(
    '/users',
    { schema: { tags: ['settings'] }, preHandler: app.requireAuth('users:read') },
    async (req) => {
      return {
        items: await db.user.findMany({
          where: { tenantId: req.auth!.tenantId },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            status: true,
            lastLoginAt: true,
            units: { select: { unitId: true, role: true } },
          },
          orderBy: { name: 'asc' },
        }),
      }
    },
  )

  app.post(
    '/users',
    {
      schema: {
        tags: ['settings'],
        body: z.object({
          name: z.string().min(2),
          email: z.string().email(),
          password: z.string().min(8),
          role: z.enum(ROLES),
          unitIds: z.array(z.string().uuid()).default([]),
        }),
      },
      preHandler: app.requireAuth('users:write'),
    },
    async (req) => {
      const body = req.body as {
        name: string
        email: string
        password: string
        role: (typeof ROLES)[number]
        unitIds: string[]
      }
      if (body.role === 'owner' && req.auth!.role !== 'owner')
        throw new ValidationError('Only owners can create owners')
      const user = await db.user.create({
        data: {
          tenantId: req.auth!.tenantId,
          name: body.name,
          email: body.email.toLowerCase(),
          role: body.role,
          passwordHash: await hashPassword(body.password),
          status: 'active',
          units: { create: body.unitIds.map((unitId) => ({ unitId, role: body.role })) },
        },
        select: { id: true, name: true, email: true, role: true },
      })
      await db.auditLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'user.create',
          entityType: 'user',
          entityId: user.id,
        },
      })
      return user
    },
  )

  app.patch(
    '/users/:id',
    {
      schema: {
        tags: ['settings'],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          name: z.string().optional(),
          role: z.enum(ROLES).optional(),
          status: z.enum(['active', 'disabled']).optional(),
          password: z.string().min(8).optional(),
          unitIds: z.array(z.string().uuid()).optional(),
        }),
      },
      preHandler: app.requireAuth('users:write'),
    },
    async (req) => {
      const id = (req.params as { id: string }).id
      const body = req.body as {
        name?: string
        role?: string
        status?: string
        password?: string
        unitIds?: string[]
      }
      const user = await db.user.findFirst({ where: { id, tenantId: req.auth!.tenantId } })
      if (!user) throw new NotFoundError('User', id)
      return db.user.update({
        where: { id },
        data: {
          name: body.name,
          role: body.role,
          status: body.status,
          ...(body.password ? { passwordHash: await hashPassword(body.password) } : {}),
          ...(body.unitIds
            ? {
                units: {
                  deleteMany: {},
                  create: body.unitIds.map((unitId) => ({ unitId, role: body.role ?? user.role })),
                },
              }
            : {}),
        },
        select: { id: true, name: true, email: true, role: true, status: true },
      })
    },
  )

  app.get(
    '/templates',
    { schema: { tags: ['settings'] }, preHandler: app.requireAuth('campaigns:read') },
    async (req) => ({
      items: await db.messageTemplate.findMany({
        where: { tenantId: req.auth!.tenantId },
        orderBy: { name: 'asc' },
      }),
    }),
  )

  app.post(
    '/templates/sync',
    { schema: { tags: ['settings'] }, preHandler: app.requireAuth('campaigns:write') },
    async (req) => {
      const remote = await app.ctx.providers.messaging.listTemplates()
      let upserted = 0
      for (const t of remote) {
        const bodyComponent = (t.components as Array<{ type?: string; text?: string }>).find(
          (c) => c.type?.toUpperCase() === 'BODY',
        )
        const variables = [...(bodyComponent?.text ?? '').matchAll(/\{\{(\d+)\}\}/g)].map(
          (m) => `var${m[1]}`,
        )
        await db.messageTemplate.upsert({
          where: {
            tenantId_name_language: {
              tenantId: req.auth!.tenantId,
              name: t.name,
              language: t.language,
            },
          },
          update: {
            status: t.status,
            category: t.category,
            components: t.components as Prisma.InputJsonValue,
            body: bodyComponent?.text ?? null,
            variables,
            qualityScore: t.qualityScore ?? null,
            providerId: t.providerId,
            lastSyncAt: new Date(),
          },
          create: {
            tenantId: req.auth!.tenantId,
            name: t.name,
            language: t.language,
            category: t.category,
            status: t.status,
            components: t.components as Prisma.InputJsonValue,
            body: bodyComponent?.text ?? null,
            variables,
            qualityScore: t.qualityScore ?? null,
            providerId: t.providerId,
            lastSyncAt: new Date(),
          },
        })
        upserted++
      }
      return { synced: upserted, provider: app.ctx.providers.messaging.name }
    },
  )

  // ─── Integrations (CRM-managed credentials; secrets encrypted at rest, never returned) ───
  const KindParams = z.object({ kind: z.string().min(1) })
  const IntegrationBody = z.object({
    unitId: z.string().uuid().optional(),
    values: z.record(z.string(), z.string()),
  })
  const assertUnit = async (tenantId: string, unitId?: string) => {
    if (!unitId) return
    const unit = await db.unit.findFirst({ where: { id: unitId, tenantId }, select: { id: true } })
    if (!unit) throw new NotFoundError('Unit', unitId)
  }
  const scopedUnit = (kind: string, unitId?: string): string | null =>
    integrationKind(kind)?.scope === 'unit' ? (unitId ?? null) : null

  app.get(
    '/integrations',
    {
      schema: {
        tags: ['settings'],
        querystring: z.object({ unitId: z.string().uuid().optional() }),
      },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId?: string }
      const tenantId = req.auth!.tenantId
      const [items, resolved] = await Promise.all([
        app.ctx.integrations.list(tenantId, unitId),
        app.ctx.resolver.resolve(tenantId),
      ])
      return {
        kinds: app.ctx.integrations.kinds(),
        items,
        runtime: resolved.status,
        processRuntime: app.ctx.providerStatus,
      }
    },
  )

  app.put(
    '/integrations/:kind',
    {
      schema: { tags: ['settings'], params: KindParams, body: IntegrationBody },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { kind } = req.params as z.infer<typeof KindParams>
      const { unitId, values } = req.body as z.infer<typeof IntegrationBody>
      const tenantId = req.auth!.tenantId
      await assertUnit(tenantId, unitId)
      const view = await app.ctx.integrations.save(tenantId, kind, scopedUnit(kind, unitId), values)
      app.ctx.resolver.invalidate(tenantId)
      // Audit what changed, never the values
      await db.auditLog.create({
        data: {
          tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'integration.save',
          entityType: 'integration',
          entityId: view.id,
          after: {
            kind,
            unitId: view.unitId,
            fields: Object.keys(values),
          } as Prisma.InputJsonValue,
        },
      })
      return view
    },
  )

  app.post(
    '/integrations/:kind/test',
    {
      schema: {
        tags: ['settings'],
        params: KindParams,
        body: z.object({ unitId: z.string().uuid().optional() }).default({}),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { kind } = req.params as z.infer<typeof KindParams>
      const { unitId } = (req.body ?? {}) as { unitId?: string }
      const tenantId = req.auth!.tenantId
      const loaded = await app.ctx.integrations.values(tenantId, kind, scopedUnit(kind, unitId))
      if (!loaded) throw new NotFoundError('Integration', kind)
      const result = await checkIntegration(kind, loaded.values)
      await app.ctx.integrations.setStatus(
        loaded.row.id,
        result.ok ? 'connected' : 'error',
        result.ok ? null : result.message,
      )
      app.ctx.resolver.invalidate(tenantId)
      return result
    },
  )

  app.delete(
    '/integrations/:kind',
    {
      schema: {
        tags: ['settings'],
        params: KindParams,
        querystring: z.object({ unitId: z.string().uuid().optional() }),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const { kind } = req.params as z.infer<typeof KindParams>
      const { unitId } = req.query as { unitId?: string }
      const tenantId = req.auth!.tenantId
      await app.ctx.integrations.remove(tenantId, kind, scopedUnit(kind, unitId))
      app.ctx.resolver.invalidate(tenantId)
      await db.auditLog.create({
        data: {
          tenantId,
          userId: req.auth!.userId ?? null,
          actor: req.auth!.actor,
          action: 'integration.remove',
          entityType: 'integration',
          entityId: kind,
          after: { kind, unitId: unitId ?? null } as Prisma.InputJsonValue,
        },
      })
      return { ok: true }
    },
  )

  /** Go-live checklist for a unit: what is configured, what is still missing before the pilot. */
  app.get(
    '/setup-status',
    {
      schema: { tags: ['settings'], querystring: UnitQuery },
      preHandler: app.requireAuth('settings:read'),
    },
    async (req) => {
      const { unitId } = req.query as { unitId: string }
      const tenantId = req.auth!.tenantId
      const unit = await db.unit.findFirst({ where: { id: unitId, tenantId } })
      if (!unit) throw new NotFoundError('Unit', unitId)
      const [resolved, integrations, agent, docs, products, templates, users, qrChannel] =
        await Promise.all([
          app.ctx.resolver.resolve(tenantId),
          app.ctx.integrations.list(tenantId, unitId),
          db.agentSettings.findUnique({
            where: { unitId_profile: { unitId, profile: 'default' } },
          }),
          db.knowledgeDocument.count({ where: { tenantId, ingestStatus: 'ready' } }),
          db.product.count({ where: { tenantId } }),
          db.messageTemplate.count({ where: { tenantId } }),
          db.user.count({ where: { tenantId, status: 'active' } }),
          db.channel.findFirst({
            where: { tenantId, unitId, kind: 'whatsapp', provider: 'evolution' },
            select: { status: true, config: true },
          }),
        ])
      const qrPhone = (qrChannel?.config as { phone?: string } | null)?.phone
      const rt = resolved.status
      const has = (kind: string) =>
        integrations.find((i) => i.kind === kind && (i.unitId === null || i.unitId === unitId))
      const connected = (kind: string) => has(kind)?.status === 'connected'
      const extra = (agent?.extra as { salesMode?: string } | null) ?? {}
      const salesMode = extra.salesMode === 'closer' ? 'closer' : 'sdr'
      const hoursSet =
        ((agent?.businessHours as { rules?: unknown[] } | null)?.rules ?? []).length > 0
      const items = [
        {
          key: 'unit_profile',
          label: 'Dados da unidade (endereço e telefone aparecem na confirmação da visita)',
          required: true,
          ok: !!(unit.address && unit.phone),
          detail: unit.address ? unit.address : 'sem endereço',
          tab: 'unit',
        },
        {
          key: 'whatsapp',
          label: 'WhatsApp conectado (API oficial da Meta ou QR Code)',
          required: true,
          ok:
            connected('whatsapp_meta') || rt.messaging === 'meta' || qrChannel?.status === 'active',
          detail:
            qrChannel?.status === 'active'
              ? `QR Code: conectado${qrPhone ? ` (+${qrPhone})` : ''}`
              : has('whatsapp_meta')
                ? `status: ${has('whatsapp_meta')!.status}`
                : qrChannel
                  ? `QR Code: ${qrChannel.status === 'pending' ? 'aguardando leitura' : 'desconectado'}`
                  : `provider atual: ${rt.messaging}`,
          tab: 'integrations',
        },
        {
          key: 'llm',
          label: 'Modelo de IA (Anthropic)',
          required: true,
          ok: rt.llm !== 'mock',
          detail: `provider atual: ${rt.llm}`,
          tab: 'integrations',
        },
        {
          key: 'embedding',
          label: 'Embeddings e transcrição de áudio (OpenAI)',
          required: true,
          ok: rt.embedding !== 'hash',
          detail: `embeddings: ${rt.embedding} · áudio: ${rt.stt}`,
          tab: 'integrations',
        },
        {
          key: 'agent',
          label: 'Agente configurado (modo de venda, nome, persona)',
          required: true,
          ok: !!agent,
          detail: `modo: ${salesMode}`,
          tab: 'agent',
        },
        {
          key: 'business_hours',
          label: 'Horário de atendimento da unidade',
          required: true,
          ok: hoursSet,
          detail: hoursSet ? 'definido' : 'sem horários: a agenda interna não gera slots de visita',
          tab: 'agent',
        },
        {
          key: 'calendar',
          label: 'Agenda para visitas',
          required: true,
          ok: connected('google_calendar') || (rt.calendar === 'internal' && hoursSet),
          detail: connected('google_calendar') ? 'Google Calendar' : `agenda ${rt.calendar}`,
          tab: 'integrations',
        },
        {
          key: 'knowledge',
          label: 'Base de conhecimento publicada',
          required: true,
          ok: docs > 0,
          detail: `${docs} documento(s) prontos`,
          tab: 'knowledge',
        },
        {
          key: 'products',
          label: 'Catálogo de programas (preços só são usados em modo closer)',
          required: salesMode === 'closer',
          ok: products > 0,
          detail: `${products} produto(s)`,
          tab: 'products',
        },
        {
          key: 'templates',
          label: 'Templates aprovados pela Meta (follow-up fora da janela de 24h)',
          required: false,
          ok: templates > 0,
          detail: `${templates} template(s)`,
          tab: 'integrations',
        },
        {
          key: 'team',
          label: 'Consultores cadastrados para assumir conversas',
          required: false,
          ok: users > 1,
          detail: `${users} usuário(s)`,
          tab: 'users',
        },
      ]
      return { salesMode, items, ready: items.every((i) => !i.required || i.ok) }
    },
  )

  app.get(
    '/audit',
    {
      schema: {
        tags: ['settings'],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(500).optional(),
          action: z.string().optional(),
        }),
      },
      preHandler: app.requireAuth('audit:read'),
    },
    async (req) => {
      const q = req.query as { limit?: number; action?: string }
      return {
        items: await db.auditLog.findMany({
          where: {
            tenantId: req.auth!.tenantId,
            ...(q.action ? { action: { startsWith: q.action } } : {}),
          },
          include: { user: { select: { name: true } } },
          orderBy: { createdAt: 'desc' },
          take: q.limit ?? 100,
        }),
      }
    },
  )

  app.get(
    '/automations',
    { schema: { tags: ['settings'] }, preHandler: app.requireAuth('settings:read') },
    async (req) => ({
      items: await db.automation.findMany({
        where: { tenantId: req.auth!.tenantId },
        include: { runs: { orderBy: { createdAt: 'desc' }, take: 5 } },
        orderBy: { createdAt: 'asc' },
      }),
    }),
  )

  app.post(
    '/automations',
    {
      schema: {
        tags: ['settings'],
        body: z.object({
          unitId: z.string().uuid().nullable().optional(),
          name: z.string().min(2),
          trigger: z.string().min(3),
          conditions: z
            .array(z.object({ field: z.string(), op: z.string(), value: z.unknown().optional() }))
            .default([]),
          actions: z.array(z.record(z.string(), z.unknown())).min(1),
          active: z.boolean().default(true),
        }),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const body = req.body as {
        unitId?: string | null
        name: string
        trigger: string
        conditions: unknown[]
        actions: unknown[]
        active: boolean
      }
      return db.automation.create({
        data: {
          tenantId: req.auth!.tenantId,
          unitId: body.unitId ?? null,
          name: body.name,
          trigger: body.trigger,
          conditions: body.conditions as Prisma.InputJsonValue,
          actions: body.actions as Prisma.InputJsonValue,
          active: body.active,
        },
      })
    },
  )

  app.patch(
    '/automations/:id',
    {
      schema: {
        tags: ['settings'],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          active: z.boolean().optional(),
          name: z.string().optional(),
          conditions: z.array(z.unknown()).optional(),
          actions: z.array(z.unknown()).optional(),
        }),
      },
      preHandler: app.requireAuth('settings:write'),
    },
    async (req) => {
      const id = (req.params as { id: string }).id
      const a = await db.automation.findFirst({ where: { id, tenantId: req.auth!.tenantId } })
      if (!a) throw new NotFoundError('Automation', id)
      const body = req.body as {
        active?: boolean
        name?: string
        conditions?: unknown[]
        actions?: unknown[]
      }
      return db.automation.update({
        where: { id },
        data: {
          active: body.active,
          name: body.name,
          conditions: body.conditions as Prisma.InputJsonValue | undefined,
          actions: body.actions as Prisma.InputJsonValue | undefined,
        },
      })
    },
  )
}
