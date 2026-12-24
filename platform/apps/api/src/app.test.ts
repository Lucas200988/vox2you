import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Db } from '@vox/db'
import {
  KnowledgeIngestionService,
  NoopRealtimePublisher,
  createLogger,
  seedVox2you,
} from '@vox/core'
import { MockMessagingProvider } from '@vox/providers'
import { loadConfig } from './config.js'
import { createAppContext, type Queues } from './context.js'
import { buildApp, type App } from './app.js'

const RUN = process.env['RUN_INTEGRATION'] === '1' || !!process.env['DATABASE_URL']

describe.skipIf(!RUN)('API', () => {
  let app: App
  let db: Db
  let token = ''
  let unitId = ''
  let messaging: MockMessagingProvider
  const added: unknown[] = []

  beforeAll(async () => {
    process.env['LLM_PROVIDER'] = 'mock'
    process.env['MESSAGING_PROVIDER'] = 'mock'
    process.env['EMBEDDING_PROVIDER'] = 'hash'
    process.env['STORAGE_PROVIDER'] = 'local'
    process.env['STORAGE_LOCAL_DIR'] = '/tmp/vox-test-storage'
    process.env['INBOUND_INLINE'] = '1'
    process.env['WHATSAPP_VERIFY_TOKEN'] = 'verify-me'
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret-0123456789abcdef0123456789',
      APP_ENCRYPTION_KEY: 'test-key-0123456789abcdef',
      INBOUND_INLINE: '1',
      WHATSAPP_VERIFY_TOKEN: 'verify-me',
      EVOLUTION_WEBHOOK_TOKEN: 'evo-token',
    })
    db = createDb({ log: ['error'] })
    const seed = await seedVox2you(db, {
      adminEmail: 'api-admin@test.local',
      adminPassword: 'test12345',
      tenantSlug: 'api-test',
      unitSlug: 'api-unit',
      channelExternalId: 'api-mock-phone',
    })
    unitId = seed.unitId
    // one message per reply, as these scenarios count them: the delivery in two messages has its
    // own integration test
    for (const row of await db.agentSettings.findMany({
      where: { unitId },
      select: { profile: true, extra: true },
    }))
      await db.agentSettings.update({
        where: { unitId_profile: { unitId, profile: row.profile } },
        data: {
          extra: { ...((row.extra as Record<string, unknown> | null) ?? {}), humanPacing: false },
        },
      })
    const fakeQueue = {
      add: async (...args: unknown[]) => added.push(args),
      addBulk: async () => [],
      close: async () => undefined,
    } as unknown as Queues['inbound']
    const ctx = await createAppContext(config, {
      db,
      realtime: new NoopRealtimePublisher(),
      queues: {
        inbound: fakeQueue,
        outbound: fakeQueue,
        ingestion: fakeQueue,
        followups: fakeQueue,
        events: fakeQueue,
      },
    })
    messaging = ctx.providers.messaging as MockMessagingProvider
    const ingestion = new KnowledgeIngestionService(
      db,
      ctx.providers,
      createLogger('test', 'silent'),
    )
    for (const id of seed.knowledgeDocumentIds) {
      const doc = await db.knowledgeDocument.findUnique({
        where: { id },
        select: { ingestStatus: true },
      })
      if (doc?.ingestStatus !== 'ready') await ingestion.ingest(id)
    }
    app = await buildApp(ctx)
    await app.ready()
  })
  afterAll(async () => {
    await app?.close()
  })

  it('serves health and openapi', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200)
    const spec = await app.inject({ method: 'GET', url: '/docs/json' })
    expect(spec.statusCode, spec.body).toBe(200)
    expect(spec.json().paths['/api/v1/conversations/']).toBeTruthy()
  })

  it('rejects unauthenticated access and logs in', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/conversations/' })).statusCode).toBe(
      401,
    )
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'api-admin@test.local', password: 'wrong-password' },
    })
    expect(bad.statusCode, bad.body).toBe(401)
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'api-admin@test.local', password: 'test12345' },
    })
    expect(res.statusCode, res.body).toBe(200)
    token = res.json().accessToken
    expect(token).toBeTruthy()
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(me.json().user.email).toBe('api-admin@test.local')
    const refreshed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: res.json().refreshToken },
    })
    expect(refreshed.statusCode, refreshed.body).toBe(200)
    // reuse of rotated token is rejected
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: res.json().refreshToken },
        })
      ).statusCode,
    ).toBe(401)
  })

  it("serves the caller's notifications and marks them read", async () => {
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${token}` },
    })
    const userId = me.json().user.id as string
    const tenantId = me.json().user.tenantId as string
    await db.notification.create({
      data: { tenantId, userId, kind: 'system', title: 'Bem-vindo ao CRM' },
    })
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications/?unread=1',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().unread).toBeGreaterThanOrEqual(1)
    const first = list.json().items[0]
    expect(first.title).toBeTruthy()
    const read = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${first.id}/read`,
      headers: { authorization: `Bearer ${token}` },
    })
    expect(read.statusCode, read.body).toBe(200)
    expect(read.json().updated).toBe(1)
    const all = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/read-all',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(all.statusCode, all.body).toBe(200)
    const after = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications/',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(after.json().unread).toBe(0)
  })

  it('lets settings:write users set the SLA of a stage and the kanban exposes it', async () => {
    const h = { authorization: `Bearer ${token}` }
    const pipelines = await app.inject({ method: 'GET', url: '/api/v1/pipelines', headers: h })
    expect(pipelines.statusCode, pipelines.body).toBe(200)
    const pipeline = pipelines.json().items[0]
    const stage =
      pipeline.stages.find((s: { kind: string }) => s.kind === 'open') ?? pipeline.stages[1]
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/pipelines/${pipeline.id}/stages/${stage.id}`,
      headers: h,
      payload: { maxHoursInStage: 36 },
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().maxHoursInStage).toBe(36)
    const kanban = await app.inject({
      method: 'GET',
      url: `/api/v1/leads/kanban?unitId=${unitId}`,
      headers: h,
    })
    expect(kanban.statusCode, kanban.body).toBe(200)
    const col = kanban
      .json()
      .columns.find((c: { stage: { id: string } }) => c.stage.id === stage.id)
    expect(col.stage.maxHoursInStage).toBe(36)
    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/v1/pipelines/${pipeline.id}/stages/${stage.id}`,
      headers: h,
      payload: { maxHoursInStage: 0 },
    })
    expect(invalid.statusCode).toBe(400)
    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/v1/pipelines/${pipeline.id}/stages/${stage.id}`,
      headers: h,
      payload: { maxHoursInStage: null },
    })
    expect(cleared.json().maxHoursInStage).toBeNull()
  })

  it('verifies webhook challenge and rejects bad signatures', async () => {
    const ok = await app.inject({
      method: 'GET',
      url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345',
    })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.body).toBe('12345')
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1',
        })
      ).statusCode,
    ).toBe(403)
    const payload = JSON.stringify(
      MockMessagingProvider.inboundTextPayload({
        phoneNumberId: 'api-mock-phone',
        from: '5565911112222',
        text: 'oi',
      }),
    )
    const unsigned = await app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      payload,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=bad' },
    })
    expect(unsigned.statusCode, unsigned.body).toBe(401)
  })

  it('accepts a signed webhook, processes inline, and exposes the conversation in the inbox', async () => {
    const from = `5565${Math.floor(900000000 + Math.random() * 99999999)}`
    const body = JSON.stringify(
      MockMessagingProvider.inboundTextPayload({
        phoneNumberId: 'api-mock-phone',
        from,
        name: 'Web Hook',
        text: 'Oi, quanto custa o curso?',
      }),
    )
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      payload: body,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': messaging.sign(body) },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().received).toBe(1)
    // inline processing is fire-and-forget: poll the inbox
    let found: { id: string } | undefined
    for (let i = 0; i < 40 && !found; i++) {
      await new Promise((r) => setTimeout(r, 100))
      const list = await app.inject({
        method: 'GET',
        url: `/api/v1/conversations/?q=${from}`,
        headers: { authorization: `Bearer ${token}` },
      })
      const items = list.json().items as Array<{
        id: string
        lastMessagePreview: string
        contact: { name: string }
      }>
      found = items.find(
        (c) =>
          c.contact.name === 'Web Hook' &&
          c.lastMessagePreview &&
          !c.lastMessagePreview.startsWith('Oi,'),
      )
    }
    expect(found).toBeTruthy()
    // the AgentRun row is finalized after the send step: poll until the decision is recorded
    let items: Array<{ direction: string; agentRun?: { decision: string | null } | null }> = []
    for (let i = 0; i < 40; i++) {
      const messages = await app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${found!.id}/messages`,
        headers: { authorization: `Bearer ${token}` },
      })
      items = messages.json().items
      if (items[1]?.agentRun?.decision) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(items.map((m) => m.direction)).toEqual(['inbound', 'outbound'])
    expect(items[1]?.agentRun?.decision).toBe('reply')
  })

  it('tracks a QR-code WhatsApp channel and records replies typed on the phone', async () => {
    const unit = await db.unit.findUniqueOrThrow({ where: { id: unitId } })
    const instance = `vox-test-${Date.now()}`
    const channel = await db.channel.create({
      data: {
        tenantId: unit.tenantId,
        unitId,
        kind: 'whatsapp',
        provider: 'evolution',
        externalId: instance,
        name: 'WhatsApp (QR Code)',
        status: 'pending',
      },
    })
    const hook = (payload: unknown, tokenHeader = 'evo-token') =>
      app.inject({
        method: 'POST',
        url: '/webhooks/evolution',
        payload: payload as object,
        headers: { 'x-vox-webhook-token': tokenHeader },
      })

    expect(
      (await hook({ event: 'connection.update', instance, data: { state: 'open' } }, 'nope'))
        .statusCode,
    ).toBe(401)

    const open = await hook({
      event: 'connection.update',
      instance,
      data: {
        instance,
        state: 'open',
        wuid: '5565911112222@s.whatsapp.net',
        profileName: 'Unidade',
      },
    })
    expect(open.statusCode, open.body).toBe(200)
    let row = await db.channel.findUniqueOrThrow({ where: { id: channel.id } })
    expect(row.status).toBe('active')
    expect((row.config as { phone?: string }).phone).toBe('5565911112222')

    // A reply typed on the unit's phone: stored as outbound and the agent stops in that conversation
    const customer = `5565${Math.floor(900000000 + Math.random() * 99999999)}`
    const reply = await hook({
      event: 'messages.upsert',
      instance,
      data: {
        key: { id: `PHONE${Date.now()}`, remoteJid: `${customer}@s.whatsapp.net`, fromMe: true },
        pushName: 'Unidade',
        message: { conversation: 'Oi! Aqui é a consultora, posso ajudar?' },
        messageType: 'conversation',
        messageTimestamp: Math.floor(Date.now() / 1000),
        source: 'android',
      },
    })
    expect(reply.statusCode, reply.body).toBe(200)
    let conv: { mode: string; messages: Array<{ direction: string; authorType: string }> } | null =
      null
    for (let i = 0; i < 40 && !conv?.messages.length; i++) {
      await new Promise((r) => setTimeout(r, 100))
      conv = await db.conversation.findFirst({
        where: { channelId: channel.id, contact: { phone: { contains: customer.slice(-8) } } },
        include: { messages: true },
      })
    }
    expect(conv?.messages.map((m) => [m.direction, m.authorType])).toEqual([['outbound', 'user']])
    expect(conv?.mode).toBe('human')

    const close = await hook({
      event: 'connection.update',
      instance,
      data: { instance, state: 'close', statusReason: 401 },
    })
    expect(close.statusCode, close.body).toBe(200)
    row = await db.channel.findUniqueOrThrow({ where: { id: channel.id } })
    expect(row.status).toBe('disconnected')
    expect(
      await db.domainEvent.count({
        where: { type: 'channel.disconnected', aggregateId: channel.id },
      }),
    ).toBe(1)
  })

  it('supports human takeover, sending inside the window, and blocks free text outside it', async () => {
    const sim = await app.inject({
      method: 'POST',
      url: '/api/v1/simulate/inbound',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        phone: `5565${Math.floor(900000000 + Math.random() * 99999999)}`,
        name: 'Sim',
        text: 'tenho vergonha de falar',
      },
    })
    expect(sim.statusCode, sim.body).toBe(200)
    const conversationId = sim.json().conversationId as string
    const mode = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: 'human', reason: 'teste' },
    })
    expect(mode.json().conversation.mode).toBe('human')
    const send = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: { text: 'Oi, aqui é o consultor. Posso te ajudar?' },
    })
    expect(send.statusCode, send.body).toBe(200)
    expect(send.json().message.status).toBe('sent')
    await db.conversation.update({
      where: { id: conversationId },
      data: { lastInboundAt: new Date(Date.now() - 30 * 36e5) },
    })
    const closed = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: { text: 'fora da janela' },
    })
    expect(closed.statusCode, closed.body).toBe(422)
    expect(closed.json().error).toBe('session_window_closed')
    const tpl = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: { templateName: 'retomada_contato', templateVariables: ['Sim', 'oratória'] },
    })
    expect(tpl.statusCode, tpl.body).toBe(200)
    expect(tpl.json().message.type).toBe('template')
    const resume = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: 'ai' },
    })
    expect(resume.json().conversation.mode).toBe('ai')
    const copilot = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/copilot`,
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: 'suggest' },
    })
    expect(copilot.statusCode, copilot.body).toBe(200)
    expect(copilot.json().suggestedReply).toBeTruthy()
  })

  it('sends a file and a recorded voice note from the CRM and serves them back', async () => {
    const h = { authorization: `Bearer ${token}` }
    const sim = await app.inject({
      method: 'POST',
      url: '/api/v1/simulate/inbound',
      headers: h,
      payload: {
        phone: `5565${Math.floor(900000000 + Math.random() * 99999999)}`,
        name: 'Anexo',
        text: 'pode me mandar o contrato?',
      },
    })
    expect(sim.statusCode, sim.body).toBe(200)
    const conversationId = sim.json().conversationId as string
    const url = `/api/v1/conversations/${conversationId}/attachments`

    const pdf = Buffer.from('%PDF-1.4 contrato de teste')
    const doc = new FormData()
    doc.append('caption', 'Segue o contrato')
    doc.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Contrato Vox.pdf')
    const sentDoc = await app.inject({ method: 'POST', url, headers: h, payload: doc })
    expect(sentDoc.statusCode, sentDoc.body).toBe(200)
    expect(sentDoc.json().message).toMatchObject({
      type: 'document',
      status: 'sent',
      text: 'Segue o contrato',
      authorType: 'user',
    })
    const media = messaging.sent.findLast((m) => m.kind === 'media')!
    expect(media.payload).toMatchObject({
      kind: 'document',
      fileName: 'Contrato Vox.pdf',
      mimeType: 'application/pdf',
      caption: 'Segue o contrato',
    })
    expect((media.payload as { data: Buffer }).data.equals(pdf)).toBe(true)

    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60, 1)])
    const voice = new FormData()
    voice.append('voice', 'true')
    voice.append('durationSec', '2.5')
    voice.append('file', new Blob([wav], { type: 'audio/wav' }), 'voz.wav')
    const sentVoice = await app.inject({ method: 'POST', url, headers: h, payload: voice })
    expect(sentVoice.statusCode, sentVoice.body).toBe(200)
    expect(sentVoice.json().message).toMatchObject({ type: 'audio', status: 'sent', text: null })
    const note = messaging.sent.findLast((m) => m.kind === 'voice')!
    expect((note.payload as { audio: Buffer }).audio.equals(wav)).toBe(true)

    const messages = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: h,
    })
    const items = messages.json().items as Array<{
      type: string
      direction: string
      attachments: Array<{ id: string; kind: string; fileName: string | null; sizeBytes: number }>
    }>
    const docFile = items.find((m) => m.type === 'document')!.attachments[0]!
    expect(docFile).toMatchObject({ kind: 'document', fileName: 'Contrato Vox.pdf' })
    expect(docFile.sizeBytes).toBe(pdf.length)
    const voiceFile = items.find((m) => m.type === 'audio' && m.direction === 'outbound')!
      .attachments[0]!
    expect(voiceFile).toMatchObject({ kind: 'audio', durationSec: 2.5 })

    // a document is always a plain download, never a page of ours
    const download = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/attachments/${docFile.id}`,
      headers: h,
    })
    expect(download.statusCode, download.body).toBe(200)
    expect(download.headers['content-type']).toBe('application/octet-stream')
    expect(String(download.headers['content-disposition'])).toMatch(
      /^attachment; filename="Contrato Vox\.pdf"/,
    )
    expect(download.headers['content-security-policy']).toBe('sandbox')
    expect(download.rawPayload.equals(pdf)).toBe(true)

    // a player asks for the audio in pieces
    const piece = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/attachments/${voiceFile.id}`,
      headers: { ...h, range: 'bytes=0-3' },
    })
    expect(piece.statusCode, piece.body).toBe(206)
    expect(piece.headers['content-type']).toBe('audio/wav')
    expect(piece.headers['content-range']).toBe(`bytes 0-3/${wav.length}`)
    expect(piece.rawPayload.toString()).toBe('RIFF')

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/conversations/attachments/${docFile.id}`,
        })
      ).statusCode,
    ).toBe(401)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/conversations/attachments/00000000-0000-4000-8000-000000000000',
          headers: h,
        })
      ).statusCode,
    ).toBe(404)

    // like a text, a file is free-form: outside the 24h window it is refused
    await db.conversation.update({
      where: { id: conversationId },
      data: { lastInboundAt: new Date(Date.now() - 30 * 36e5) },
    })
    const late = new FormData()
    late.append('file', new Blob([pdf], { type: 'application/pdf' }), 'tarde.pdf')
    const closed = await app.inject({ method: 'POST', url, headers: h, payload: late })
    expect(closed.statusCode, closed.body).toBe(422)
    expect(closed.json().error).toBe('session_window_closed')
  })

  it('keeps the photos and videos of the unit that the agent sends in its last touch', async () => {
    const h = { authorization: `Bearer ${token}` }
    const url = `/api/v1/units/${unitId}/media`
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)])
    const form = new FormData()
    form.append('description', 'Sala de aula da unidade')
    form.append('file', new Blob([jpg], { type: 'image/jpeg' }), 'sala.jpg')
    const added = await app.inject({ method: 'POST', url, headers: h, payload: form })
    expect(added.statusCode, added.body).toBe(200)
    const item = added.json().item as { id: string; storageKey?: string }
    expect(item).toMatchObject({
      kind: 'image',
      mimeType: 'image/jpeg',
      fileName: 'sala.jpg',
      sizeBytes: jpg.length,
      description: 'Sala de aula da unidade',
    })
    expect(item.storageKey).toBeUndefined()

    const list = await app.inject({ method: 'GET', url, headers: h })
    expect(list.statusCode, list.body).toBe(200)
    expect((list.json().items as Array<{ id: string }>).map((m) => m.id)).toContain(item.id)

    const file = await app.inject({ method: 'GET', url: `${url}/${item.id}/file`, headers: h })
    expect(file.statusCode, file.body).toBe(200)
    expect(file.headers['content-type']).toBe('image/jpeg')
    expect(file.headers['content-security-policy']).toBe('sandbox')
    expect(file.rawPayload.equals(jpg)).toBe(true)
    expect((await app.inject({ method: 'GET', url: `${url}/${item.id}/file` })).statusCode).toBe(
      401,
    )

    // only what WhatsApp shows as a photo or plays as a video
    const pdf = new FormData()
    pdf.append('file', new Blob([Buffer.from('%PDF-1.4')], { type: 'application/pdf' }), 'a.pdf')
    const refused = await app.inject({ method: 'POST', url, headers: h, payload: pdf })
    expect(refused.statusCode, refused.body).toBe(400)

    const removed = await app.inject({ method: 'DELETE', url: `${url}/${item.id}`, headers: h })
    expect(removed.statusCode, removed.body).toBe(200)
    expect(
      (await app.inject({ method: 'GET', url: `${url}/${item.id}/file`, headers: h })).statusCode,
    ).toBe(404)
  })

  it('registers the Instagram of the unit from a handle or the link of the profile', async () => {
    const h = { authorization: `Bearer ${token}` }
    const save = (instagram: string | null) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/units/${unitId}`,
        headers: h,
        payload: { instagram },
      })
    const stored = async () =>
      (await db.unit.findUniqueOrThrow({ where: { id: unitId } })).settings as Record<
        string,
        unknown
      > | null

    const fromLink = await save('https://www.instagram.com/Vox.Teste/?igsh=abc123')
    expect(fromLink.statusCode, fromLink.body).toBe(200)
    expect(fromLink.json().settings).toMatchObject({ instagram: 'vox.teste' })
    expect((await stored())?.['instagram']).toBe('vox.teste')

    // the link of a publication is not a profile: nothing changes
    const post = await save('https://www.instagram.com/p/C8abcDEF123/')
    expect(post.statusCode, post.body).toBe(400)
    expect((await stored())?.['instagram']).toBe('vox.teste')

    // saving the rest of the form leaves it as it is; an empty field clears it
    const other = await app.inject({
      method: 'PATCH',
      url: `/api/v1/units/${unitId}`,
      headers: h,
      payload: { phone: '+55 65 99999-0000' },
    })
    expect(other.statusCode, other.body).toBe(200)
    expect((await stored())?.['instagram']).toBe('vox.teste')
    const cleared = await save(null)
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect((await stored())?.['instagram']).toBeUndefined()
  })

  it('registers the days the unit does not open and leaves them out of the calendar', async () => {
    const h = { authorization: `Bearer ${token}` }
    const save = (closedDates: string | null) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/units/${unitId}`,
        headers: h,
        payload: { closedDates },
      })
    const stored = async () =>
      (
        (await db.unit.findUniqueOrThrow({ where: { id: unitId } })).settings as Record<
          string,
          unknown
        > | null
      )?.['closedDates']
    const slotDays = async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/appointments/slots?unitId=${unitId}&days=7`,
        headers: h,
      })
      expect(res.statusCode, res.body).toBe(200)
      // the seeded unit is in America/Cuiaba (UTC-4, no daylight saving)
      return (res.json().slots as Array<{ start: string }>).map((s) =>
        new Date(new Date(s.start).getTime() - 4 * 36e5).toISOString().slice(0, 10),
      )
    }

    // the next day with free times, typed the way the team types it
    const day = (await slotDays())[0]!
    expect(day).toBeTruthy()
    const [year, month, date] = day.split('-')
    const saved = await save(`${date}/${month}/${year} - Feriado de teste\n20/01/2099 a 22/01/2099`)
    expect(saved.statusCode, saved.body).toBe(200)
    const dates = [
      { from: day, to: day, label: 'Feriado de teste' },
      { from: '2099-01-20', to: '2099-01-22', label: null },
    ]
    expect(saved.json().settings.closedDates).toEqual(dates)
    expect(await stored()).toEqual(dates)
    expect(await slotDays()).not.toContain(day)

    // a line that is not a date is refused, naming the line: nothing changes
    const bad = await save(`${date}/${month}/${year}\nsemana santa`)
    expect(bad.statusCode, bad.body).toBe(400)
    expect(bad.body).toContain('semana santa')
    expect(await stored()).toEqual(dates)

    // saving the rest of the form leaves them as they are; an empty field clears them
    const other = await app.inject({
      method: 'PATCH',
      url: `/api/v1/units/${unitId}`,
      headers: h,
      payload: { phone: '+55 65 99999-0000' },
    })
    expect(other.statusCode, other.body).toBe(200)
    expect(await stored()).toEqual(dates)
    const cleared = await save(null)
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(await stored()).toBeUndefined()
    expect(await slotDays()).toContain(day)
  })

  it('exposes kanban, lead 360, products, knowledge search, prompts, analytics and playground', async () => {
    const h = { authorization: `Bearer ${token}` }
    const kanban = await app.inject({
      method: 'GET',
      url: `/api/v1/leads/kanban?unitId=${unitId}`,
      headers: h,
    })
    expect(kanban.statusCode, kanban.body).toBe(200)
    expect(kanban.json().columns.length).toBe(10)
    const leadId = (kanban.json().columns as Array<{ leads: Array<{ id: string }> }>).flatMap(
      (c) => c.leads,
    )[0]?.id
    expect(leadId).toBeTruthy()
    const lead = await app.inject({ method: 'GET', url: `/api/v1/leads/${leadId}`, headers: h })
    expect(lead.json().contact).toBeTruthy()
    expect(lead.json().pipeline.stages.length).toBe(10)
    const stage = await app.inject({
      method: 'POST',
      url: `/api/v1/leads/${leadId}/stage`,
      headers: h,
      payload: { stageKey: 'qualified', reason: 'manual' },
    })
    expect(stage.json().stage.key).toBe('qualified')
    const timeline = await app.inject({
      method: 'GET',
      url: `/api/v1/leads/${leadId}/timeline`,
      headers: h,
    })
    expect(timeline.json().items.length).toBeGreaterThan(0)

    const products = await app.inject({
      method: 'GET',
      url: `/api/v1/products/catalog?unitId=${unitId}`,
      headers: h,
    })
    expect(products.json().items.length).toBe(5)
    const search = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/search',
      headers: h,
      payload: { unitId, query: 'posso repor aula' },
    })
    expect(search.json().hits.length).toBeGreaterThan(0)
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/documents',
      headers: h,
      payload: {
        title: 'Endereço',
        category: 'general',
        sourceType: 'text',
        content:
          'A unidade fica na Avenida Historiador Rubens de Mendonça, 1000, Cuiabá. Estacionamento gratuito.',
        publish: true,
        inline: true,
      },
    })
    expect(created.statusCode, created.body).toBe(200)
    expect(created.json().ingestion.chunks).toBeGreaterThan(0)
    const search2 = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/search',
      headers: h,
      payload: { unitId, query: 'onde fica a unidade estacionamento' },
    })
    expect(search2.json().hits[0].title).toBe('Endereço')

    // a document indexed with another embedding model is flagged and reindexed in bulk
    const addressId = created.json().document.id as string
    const original = await db.knowledgeDocument.findUnique({ where: { id: addressId } })
    await db.knowledgeDocument.update({
      where: { id: addressId },
      data: { metadata: { ...(original!.metadata as object), embeddingModel: 'old-model' } },
    })
    const listed = await app.inject({
      method: 'GET',
      url: `/api/v1/knowledge/documents?unitId=${unitId}`,
      headers: h,
    })
    expect(listed.json().embeddingModel).toBe('hash-bow-v1')
    const flagged = listed.json().items.find((d: { id: string }) => d.id === addressId) as {
      metadata: { embeddingModel: string }
    }
    expect(flagged.metadata.embeddingModel).toBe('old-model')
    const reindex = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/documents/reingest-stale',
      headers: h,
    })
    expect(reindex.statusCode, reindex.body).toBe(200)
    expect(reindex.json().queued).toBeGreaterThanOrEqual(1)
    const after = await db.knowledgeDocument.findUnique({ where: { id: addressId } })
    expect((after!.metadata as { embeddingModel: string }).embeddingModel).toBe('hash-bow-v1')
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/documents/reingest-stale',
      headers: h,
    })
    expect(again.json().queued).toBe(0)

    const prompts = await app.inject({ method: 'GET', url: '/api/v1/prompts', headers: h })
    expect(prompts.json().items.length).toBe(8)
    const draft = await app.inject({
      method: 'POST',
      url: '/api/v1/prompts/conversation.system/versions',
      headers: h,
      payload: {
        content:
          'Você é {{agent_name}}. Responda em JSON {"reply":"...","actions":[],"usedSources":[],"confidence":0.9}',
        notes: 'teste',
      },
    })
    expect(draft.statusCode, draft.body).toBe(200)
    expect(draft.json().status).toBe('draft')
    const publish = await app.inject({
      method: 'POST',
      url: `/api/v1/prompts/versions/${draft.json().id}/status`,
      headers: h,
      payload: { status: 'production' },
    })
    expect(publish.json().status).toBe('production')
    const audit = await app.inject({
      method: 'GET',
      url: '/api/v1/audit?action=prompt',
      headers: h,
    })
    expect(audit.json().items.length).toBeGreaterThan(0)

    const dash = await app.inject({
      method: 'GET',
      url: `/api/v1/analytics/dashboard?unitId=${unitId}`,
      headers: h,
    })
    expect(dash.statusCode, dash.body).toBe(200)
    expect(dash.json().commercial.leads).toBeGreaterThan(0)
    expect(dash.json().ai.runs).toBeGreaterThan(0)
    const conv = dash.json().conversational
    expect(conv).toMatchObject({
      visitBookingRate: expect.any(Number),
      abandonmentRate: expect.any(Number),
    })
    expect(['number', 'object']).toContain(typeof conv.medianHoursToQualify) // number or null
    expect(['number', 'object']).toContain(typeof conv.noShowRate)
    expect(Array.isArray(dash.json().commercial.lostReasons)).toBe(true)
    expect(Array.isArray(dash.json().insights)).toBe(true)
    const csv = await app.inject({
      method: 'GET',
      url: `/api/v1/leads/export.csv?unitId=${unitId}`,
      headers: h,
    })
    expect(csv.statusCode, csv.body).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.body.split('\r\n')[0]).toContain('nome;telefone')
    expect(csv.body.split('\r\n').length).toBeGreaterThan(1)
    const someLead = await db.lead.findFirst({ where: { unitId }, select: { id: true } })
    const suggestion = await app.inject({
      method: 'GET',
      url: `/api/v1/leads/${someLead!.id}/lost-suggestion`,
      headers: h,
    })
    expect(suggestion.statusCode, suggestion.body).toBe(200)
    expect(suggestion.json()).toHaveProperty('suggestion')

    // regression datasets + A/B compare in the playground sandbox
    const ds = await app.inject({
      method: 'POST',
      url: '/api/v1/datasets/',
      headers: h,
      payload: { name: `api-ds-${Date.now()}` },
    })
    expect(ds.statusCode, ds.body).toBe(201)
    const item = await app.inject({
      method: 'POST',
      url: `/api/v1/datasets/${ds.json().id}/items`,
      headers: h,
      payload: { input: { text: 'quanto custa?' }, expected: { intent: 'price_request' } },
    })
    expect(item.statusCode, item.body).toBe(201)
    const dsRun = await app.inject({
      method: 'POST',
      url: `/api/v1/datasets/${ds.json().id}/run`,
      headers: h,
      payload: { unitId },
    })
    expect(dsRun.statusCode, dsRun.body).toBe(200)
    expect(dsRun.json().items).toBe(1)
    expect(typeof dsRun.json().passRate).toBe('number')
    const cmp = await app.inject({
      method: 'POST',
      url: '/api/v1/playground/compare',
      headers: h,
      payload: { unitId, text: 'quanto custa?', a: {}, b: { model: 'mock-alt' } },
    })
    expect(cmp.statusCode, cmp.body).toBe(200)
    expect(cmp.json().a).toHaveProperty('reply')
    expect(cmp.json().b).toHaveProperty('decision')

    const pg = await app.inject({
      method: 'POST',
      url: '/api/v1/playground/run',
      headers: h,
      payload: { unitId, text: 'quanto custa o master?' },
    })
    expect(pg.statusCode, pg.body).toBe(200)
    expect(pg.json().run.reply).toBeTruthy()
    expect(pg.json().runRow.toolCalls.length).toBeGreaterThan(0)
    const pg2 = await app.inject({
      method: 'POST',
      url: '/api/v1/playground/run',
      headers: h,
      payload: { unitId, text: 'e tem turma à noite?', conversationId: pg.json().conversationId },
    })
    expect(pg2.json().conversationId).toBe(pg.json().conversationId)
  })

  it('enforces RBAC for sellers and blocks api keys on UI endpoints', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'vendedor@vox2you.local', password: 'test12345', tenant: 'api-test' },
    })
    expect(login.statusCode, login.body).toBe(200)
    const seller = login.json().accessToken as string
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/prompts',
          headers: { authorization: `Bearer ${seller}` },
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/conversations/',
          headers: { authorization: `Bearer ${seller}` },
        })
      ).statusCode,
    ).toBe(200)
  })

  it('locks an account after repeated failures and clears the lock on success', async () => {
    // Own source address so the per-IP login rate limit does not interfere with the account lock
    const from = { remoteAddress: '10.9.9.9' }
    const login = (password: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'vendedor@vox2you.local', password, tenant: 'api-test' },
        ...from,
      })
    for (let i = 0; i < 5; i++) expect((await login('wrong-password')).statusCode).toBe(401)
    const locked = await login('test12345')
    expect(locked.statusCode).toBe(429)
    expect(locked.json().error).toBe('account_locked')
    await app.ctx.redis.del(
      'login:lock:vendedor@vox2you.local',
      'login:fail:vendedor@vox2you.local',
    )
    expect((await login('test12345')).statusCode).toBe(200)
  })

  it('lets a user change their own password only with the current one', async () => {
    const auth = { authorization: `Bearer ${token}` }
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: auth,
      payload: { currentPassword: 'nope-nope', newPassword: 'brand-new-pass' },
    })
    expect(wrong.statusCode).toBe(401)
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: auth,
      payload: { currentPassword: 'test12345', newPassword: 'brand-new-pass' },
    })
    expect(ok.statusCode, ok.body).toBe(200)
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'api-admin@test.local', password: 'test12345', tenant: 'api-test' },
    })
    expect(oldLogin.statusCode).toBe(401)
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'api-admin@test.local', password: 'brand-new-pass', tenant: 'api-test' },
    })
    expect(newLogin.statusCode, newLogin.body).toBe(200)
    // restore so other runs keep working against the same database
    const back = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { authorization: `Bearer ${newLogin.json().accessToken}` },
      payload: { currentPassword: 'brand-new-pass', newPassword: 'test12345' },
    })
    expect(back.statusCode).toBe(200)
  })
})
