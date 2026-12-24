import { describe, expect, it } from 'vitest'
import {
  EVOLUTION_WEBHOOK_HEADER,
  EvolutionGateway,
  EvolutionProvider,
  parseEvolutionConnection,
  parseEvolutionMessages,
} from './evolution.js'

// Payload shapes follow Evolution API v2.3.8 (whatsapp.baileys.service.ts prepareMessage + webhook.controller emit).
const upsert = (data: Record<string, unknown>) => ({
  event: 'messages.upsert',
  instance: 'vox-unit-1',
  data,
  destination: 'http://api:4000/webhooks/evolution',
  date_time: '2026-12-18T15:00:00.000Z',
  sender: '5565911112222@s.whatsapp.net',
  server_url: 'http://evolution:8080',
  apikey: 'x',
})

const textMsg = (over: Record<string, unknown> = {}) =>
  upsert({
    key: { remoteJid: '5565999998888@s.whatsapp.net', fromMe: false, id: '3A0001' },
    pushName: 'Ana',
    status: 'DELIVERY_ACK',
    message: { conversation: 'Oi, quero saber do curso' },
    messageType: 'conversation',
    messageTimestamp: 1797606000,
    instanceId: 'i-1',
    source: 'android',
    ...over,
  })

interface Call {
  url: string
  init: RequestInit
}

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = []
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const r = responses.shift() ?? { body: {} }
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 })
  }) as unknown as typeof fetch
  return { calls, impl }
}

describe('parseEvolutionMessages', () => {
  it('parses an inbound text with name, timestamp and instance as channel id', () => {
    const [ev] = parseEvolutionMessages(textMsg())
    expect(ev).toMatchObject({
      kind: 'message',
      channelKind: 'whatsapp',
      channelExternalId: 'vox-unit-1',
      providerMessageId: '3A0001',
      from: '5565999998888',
      fromName: 'Ana',
      type: 'text',
      text: 'Oi, quero saber do curso',
    })
    expect(ev?.kind === 'message' && ev.timestamp.getTime()).toBe(1797606000 * 1000)
    expect(ev?.kind === 'message' && ev.fromMe).toBeUndefined()
  })

  it('parses audio and image (with caption) as media downloadable by message id', () => {
    const [audio] = parseEvolutionMessages(
      textMsg({
        message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true } },
        messageType: 'audioMessage',
      }),
    )
    expect(audio).toMatchObject({
      type: 'audio',
      media: { providerMediaId: '3A0001', mimeType: 'audio/ogg; codecs=opus' },
    })
    const [image] = parseEvolutionMessages(
      textMsg({
        message: { imageMessage: { mimetype: 'image/jpeg', caption: 'meu certificado' } },
        messageType: 'imageMessage',
      }),
    )
    expect(image).toMatchObject({
      type: 'image',
      text: 'meu certificado',
      media: { caption: 'meu certificado', mimeType: 'image/jpeg' },
    })
  })

  it('reads quoted replies, ads (click-to-WhatsApp) and documents inside wrappers', () => {
    const [ev] = parseEvolutionMessages(
      textMsg({
        contextInfo: {
          stanzaId: '3EB0PREV',
          externalAdReply: {
            title: 'Oratória',
            sourceId: 'ad-9',
            sourceUrl: 'https://fb.me/x',
            ctwaClid: 'clid-1',
          },
        },
      }),
    )
    expect(ev).toMatchObject({
      replyToProviderMessageId: '3EB0PREV',
      referral: { adId: 'ad-9', ctwaClid: 'clid-1', headline: 'Oratória' },
    })
    const [doc] = parseEvolutionMessages(
      textMsg({
        message: {
          ephemeralMessage: {
            message: { documentMessage: { mimetype: 'application/pdf', fileName: 'rg.pdf' } },
          },
        },
        messageType: 'ephemeralMessage',
      }),
    )
    expect(doc).toMatchObject({ type: 'document', media: { fileName: 'rg.pdf' } })
  })

  it('uses the real phone for LID contacts and keeps the LID when the phone is hidden', () => {
    const [withAlt] = parseEvolutionMessages(
      textMsg({
        key: {
          remoteJid: '1234567890123@lid',
          remoteJidAlt: '5565988887777@s.whatsapp.net',
          fromMe: false,
          id: 'L1',
        },
      }),
    )
    expect(withAlt?.kind === 'message' && withAlt.from).toBe('5565988887777')
    const [hidden] = parseEvolutionMessages(
      textMsg({ key: { remoteJid: '1234567890123@lid', fromMe: false, id: 'L2' } }),
    )
    expect(hidden?.kind === 'message' && hidden.from).toBe('lid:1234567890123')
  })

  it('marks replies typed on the phone as fromMe and drops echoes of the API sends', () => {
    const [phone] = parseEvolutionMessages(
      textMsg({
        key: { remoteJid: '5565999998888@s.whatsapp.net', fromMe: true, id: '3A0002' },
        source: 'ios',
      }),
    )
    expect(phone).toMatchObject({ fromMe: true, from: '5565999998888' })
    expect(phone?.kind === 'message' && phone.fromName).toBeUndefined()
    const echo = parseEvolutionMessages(
      textMsg({
        key: { remoteJid: '5565999998888@s.whatsapp.net', fromMe: true, id: '3EB0AA' },
        source: 'web',
      }),
    )
    expect(echo).toEqual([])
  })

  it('ignores groups, status broadcasts, newsletters and protocol messages', () => {
    for (const remoteJid of ['120363000000@g.us', 'status@broadcast', '1203630@newsletter'])
      expect(
        parseEvolutionMessages(textMsg({ key: { remoteJid, fromMe: false, id: 'G' } })),
      ).toEqual([])
    expect(
      parseEvolutionMessages(
        textMsg({ message: { protocolMessage: { type: 0 } }, messageType: 'protocolMessage' }),
      ),
    ).toEqual([])
  })

  it('maps delivery receipts of our own messages to statuses', () => {
    const update = (status: string, fromMe = true) => ({
      event: 'messages.update',
      instance: 'vox-unit-1',
      data: {
        keyId: '3EB0AA',
        remoteJid: '5565999998888@s.whatsapp.net',
        fromMe,
        status,
        instanceId: 'i-1',
      },
    })
    expect(parseEvolutionMessages(update('DELIVERY_ACK'))[0]).toMatchObject({
      kind: 'status',
      providerMessageId: '3EB0AA',
      status: 'delivered',
    })
    expect(parseEvolutionMessages(update('READ'))[0]).toMatchObject({ status: 'read' })
    expect(parseEvolutionMessages(update('READ', false))).toEqual([])
  })
})

describe('parseEvolutionConnection', () => {
  it('reads open (with the connected number) and close', () => {
    expect(
      parseEvolutionConnection({
        event: 'connection.update',
        instance: 'vox-unit-1',
        data: {
          instance: 'vox-unit-1',
          wuid: '5565911112222:3@s.whatsapp.net',
          profileName: 'VOX2you',
          state: 'open',
          statusReason: 200,
        },
      }),
    ).toEqual({
      instance: 'vox-unit-1',
      state: 'open',
      phone: '5565911112222',
      profileName: 'VOX2you',
      reasonCode: 200,
    })
    expect(
      parseEvolutionConnection({
        event: 'connection.update',
        instance: 'vox-unit-1',
        data: { instance: 'vox-unit-1', state: 'close', statusReason: 401 },
      }),
    ).toMatchObject({ state: 'close', reasonCode: 401 })
    expect(parseEvolutionConnection(textMsg())).toBeNull()
  })
})

describe('EvolutionProvider', () => {
  it('validates the shared webhook token', () => {
    const p = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-1',
      webhookToken: 'secret-token',
    })
    expect(p.validateSignature('{}', 'secret-token')).toBe(true)
    expect(p.validateSignature('{}', 'wrong')).toBe(false)
    expect(p.validateSignature('{}', undefined)).toBe(false)
    const noToken = new EvolutionProvider({ baseUrl: 'http://evo', apiKey: 'k', instance: 'vox-1' })
    expect(noToken.validateSignature('{}', 'anything')).toBe(false)
  })

  it('sends text to the instance with typing delay and returns the message id', async () => {
    const f = fakeFetch([{ status: 201, body: { key: { id: '3EB0SENT', fromMe: true } } }])
    const p = new EvolutionProvider({
      baseUrl: 'http://evo:8080/',
      apiKey: 'k',
      instance: 'vox-1',
      fetchImpl: f.impl,
      minSendIntervalMs: 0,
    })
    const res = await p.sendText({ to: '+5565999998888', text: 'Olá!' })
    expect(res.providerMessageId).toBe('3EB0SENT')
    expect(f.calls[0]!.url).toBe('http://evo:8080/message/sendText/vox-1')
    expect((f.calls[0]!.init.headers as Record<string, string>)['apikey']).toBe('k')
    const body = JSON.parse(String(f.calls[0]!.init.body)) as {
      number: string
      text: string
      delay: number
    }
    expect(body).toMatchObject({ number: '5565999998888', text: 'Olá!' })
    expect(body.delay).toBeGreaterThan(0)
  })

  it('shows "typing…" for as long as the caller asks and quotes the message it replies to', async () => {
    const f = fakeFetch([{ body: { key: { id: 'A' } } }, { body: { key: { id: 'B' } } }])
    const p = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-1',
      fetchImpl: f.impl,
      minSendIntervalMs: 0,
    })
    await p.sendText({
      to: '+5565999998888',
      text: 'Fiquei te devendo essa resposta',
      typingMs: 9000.4,
      replyToProviderMessageId: '3EB0LEAD',
      replyToText: 'Quero saber mais',
    })
    const body = JSON.parse(String(f.calls[0]!.init.body)) as Record<string, unknown>
    expect(body['delay']).toBe(9000)
    expect(body['quoted']).toEqual({
      key: { id: '3EB0LEAD', remoteJid: '5565999998888@s.whatsapp.net', fromMe: false },
      message: { conversation: 'Quero saber mais' },
    })
    // the request stays open while "typing…" shows: never longer than 20 s, and no quote unasked
    await p.sendText({ to: '+5565999998888', text: 'Oi', typingMs: 90000 })
    const second = JSON.parse(String(f.calls[1]!.init.body)) as Record<string, unknown>
    expect(second['delay']).toBe(20000)
    expect(second['quoted']).toBeUndefined()
  })

  it('sends the text without the quote when the gateway refuses the quote', async () => {
    const f = fakeFetch([
      { status: 400, body: { response: { message: ['quoted: formato inválido'] } } },
      { body: { key: { id: 'B' } } },
    ])
    const p = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-1',
      fetchImpl: f.impl,
      minSendIntervalMs: 0,
    })
    const sent = await p.sendText({
      to: '+5565999998888',
      text: 'Fiquei te devendo essa resposta',
      replyToProviderMessageId: '3EB0LEAD',
      replyToText: 'Quero saber mais',
    })
    expect(sent.providerMessageId).toBe('B')
    expect(f.calls).toHaveLength(2)
    const retry = JSON.parse(String(f.calls[1]!.init.body)) as Record<string, unknown>
    expect(retry['quoted']).toBeUndefined()
    expect(retry['text']).toBe('Fiquei te devendo essa resposta')

    // any other failure is not tried again: the message may already have gone out
    const down = fakeFetch([{ status: 500, body: {} }, { body: { key: { id: 'C' } } }])
    const q = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-1',
      fetchImpl: down.impl,
      minSendIntervalMs: 0,
    })
    await expect(
      q.sendText({ to: '+5565999998888', text: 'Oi', replyToProviderMessageId: '3EB0LEAD' }),
    ).rejects.toThrow()
    expect(down.calls).toHaveLength(1)
  })

  it('sends to LID contacts by JID and renders buttons as numbered text', async () => {
    const f = fakeFetch([{ body: { key: { id: 'A' } } }])
    const p = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-1',
      fetchImpl: f.impl,
      minSendIntervalMs: 0,
      typing: false,
    })
    await p.sendInteractive({
      to: 'lid:123',
      body: 'Qual horário?',
      buttons: [
        { id: 'a', title: 'Manhã' },
        { id: 'b', title: 'Tarde' },
      ],
    })
    const body = JSON.parse(String(f.calls[0]!.init.body)) as {
      number: string
      text: string
      delay?: number
    }
    expect(body.number).toBe('123@lid')
    expect(body.text).toBe('Qual horário?\n\n1. Manhã\n2. Tarde')
    expect(body.delay).toBeUndefined()
  })

  it('refuses templates (official API only) and downloads media as base64', async () => {
    const f = fakeFetch([
      { body: { base64: Buffer.from('ogg-bytes').toString('base64'), mimetype: 'audio/ogg' } },
    ])
    const p = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-1',
      fetchImpl: f.impl,
    })
    await expect(p.sendTemplate({ to: '1', templateName: 't', language: 'pt_BR' })).rejects.toThrow(
      /API oficial/,
    )
    const media = await p.downloadMedia('3A0001')
    expect(media.buffer.toString()).toBe('ogg-bytes')
    expect(media.mimeType).toBe('audio/ogg')
    expect(f.calls[0]!.url).toBe('http://evo/chat/getBase64FromMediaMessage/vox-1')
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({
      message: { key: { id: '3A0001' } },
      convertToMp4: false,
    })
  })

  it('spaces out sends on the same number', async () => {
    const f = fakeFetch([{ body: { key: { id: '1' } } }, { body: { key: { id: '2' } } }])
    const p = new EvolutionProvider({
      baseUrl: 'http://evo',
      apiKey: 'k',
      instance: 'vox-throttle',
      fetchImpl: f.impl,
      minSendIntervalMs: 120,
      typing: false,
    })
    const t0 = Date.now()
    await p.sendText({ to: '1', text: 'a' })
    await p.sendText({ to: '1', text: 'b' })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100)
  })
})

describe('EvolutionGateway', () => {
  it('reports a missing instance, returns the QR and registers the webhook with the token header', async () => {
    const f = fakeFetch([
      {
        status: 404,
        body: {
          status: 404,
          error: 'Not Found',
          response: { message: ['The "vox-1" instance does not exist'] },
        },
      },
      { status: 201, body: { instance: { instanceName: 'vox-1', status: 'close' } } },
      { status: 201, body: { webhook: {} } },
      { body: { pairingCode: null, code: '2@abc', base64: 'data:image/png;base64,QR', count: 1 } },
    ])
    const g = new EvolutionGateway({ baseUrl: 'http://evo', apiKey: 'k', fetchImpl: f.impl })
    expect(await g.state('vox-1')).toBe('missing')
    await g.createInstance('vox-1')
    await g.setWebhook('vox-1', 'http://api:4000/webhooks/evolution', 'tok')
    expect(await g.connect('vox-1')).toEqual({
      state: 'connecting',
      qr: 'data:image/png;base64,QR',
    })
    const create = JSON.parse(String(f.calls[1]!.init.body)) as Record<string, unknown>
    expect(create).toMatchObject({
      instanceName: 'vox-1',
      integration: 'WHATSAPP-BAILEYS',
      groupsIgnore: true,
    })
    const hook = JSON.parse(String(f.calls[2]!.init.body)) as {
      webhook: { url: string; headers: Record<string, string>; events: string[] }
    }
    expect(hook.webhook.headers[EVOLUTION_WEBHOOK_HEADER]).toBe('tok')
    expect(hook.webhook.events).toContain('MESSAGES_UPSERT')
  })

  it('logs out; a dead session ("500 Connection Closed") is restarted, settles to close and is deleted', async () => {
    const gw = (impl: typeof fetch) =>
      new EvolutionGateway({ baseUrl: 'http://evo', apiKey: 'k', fetchImpl: impl, settleMs: 0 })
    const calls = (f: { calls: Call[] }) => f.calls.map((c) => `${c.init.method} ${c.url}`)

    const ok = fakeFetch([{ body: { status: 'SUCCESS' } }])
    await gw(ok.impl).logout('vox-1')
    expect(calls(ok)).toEqual(['DELETE http://evo/instance/logout/vox-1'])

    const stale = fakeFetch([
      { status: 500, body: { response: { message: 'Error: Connection Closed' } } },
      { body: { instance: { instanceName: 'vox-1', status: 'connecting' } } },
      { body: { instance: { instanceName: 'vox-1', state: 'open' } } },
      { body: { instance: { instanceName: 'vox-1', state: 'close' } } },
      { body: { status: 'SUCCESS' } },
    ])
    await gw(stale.impl).logout('vox-1')
    expect(calls(stale)).toEqual([
      'DELETE http://evo/instance/logout/vox-1',
      'POST http://evo/instance/restart/vox-1',
      'GET http://evo/instance/connectionState/vox-1',
      'GET http://evo/instance/connectionState/vox-1',
      'DELETE http://evo/instance/delete/vox-1',
    ])

    const stuck = fakeFetch([
      { status: 500, body: { response: { message: 'Error: Connection Closed' } } },
      { body: {} },
      { body: { instance: { state: 'close' } } },
      { status: 400, body: { response: { message: ['Error: Connection Closed'] } } },
    ])
    await expect(gw(stuck.impl).logout('vox-1')).rejects.toThrow(/Connection Closed/)
  })

  it('returns the connected number from fetchInstances when open', async () => {
    const f = fakeFetch([
      { body: { instance: { instanceName: 'vox-1', state: 'open' } } },
      {
        body: [
          {
            name: 'vox-1',
            ownerJid: '5565911112222@s.whatsapp.net',
            profileName: 'VOX2you',
            connectionStatus: 'open',
          },
        ],
      },
    ])
    const g = new EvolutionGateway({ baseUrl: 'http://evo', apiKey: 'k', fetchImpl: f.impl })
    expect(await g.info('vox-1')).toEqual({
      state: 'open',
      phone: '5565911112222',
      profileName: 'VOX2you',
    })
  })
  it('sends a file as plain base64 with its name and type, or by URL', async () => {
    const f = fakeFetch([{ body: { key: { id: 'DOC1' } } }, { body: { key: { id: 'IMG1' } } }])
    const p = new EvolutionProvider({ baseUrl: 'http://evo', apiKey: 'k', instance: 'vox-1', fetchImpl: f.impl, minSendIntervalMs: 0 })
    const data = Buffer.from('%PDF-1.7 fake')
    expect((await p.sendMedia({ to: '+5565999998888', kind: 'document', data, mimeType: 'application/pdf', fileName: 'contrato.pdf', caption: 'Segue o contrato' })).providerMessageId).toBe('DOC1')
    expect(f.calls[0]!.url).toBe('http://evo/message/sendMedia/vox-1')
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({ number: '5565999998888', mediatype: 'document', media: data.toString('base64'), mimetype: 'application/pdf', caption: 'Segue o contrato', fileName: 'contrato.pdf' })

    await p.sendMedia({ to: 'lid:123456', kind: 'image', url: 'https://cdn.example/foto.jpg' })
    expect(JSON.parse(String(f.calls[1]!.init.body))).toEqual({ number: '123456@lid', mediatype: 'image', media: 'https://cdn.example/foto.jpg' })

    await expect(p.sendMedia({ to: '1', kind: 'image' })).rejects.toThrow(/arquivo ou uma URL/)
    expect(f.calls).toHaveLength(2)
  })

  it('sends a voice note as base64 for the gateway to convert, and reacts by message key', async () => {
    const f = fakeFetch([{ body: { key: { id: 'VOICE1' } } }, { body: { key: { id: 'REACT1' } } }, { body: { key: { id: 'REACT2' } } }])
    const p = new EvolutionProvider({ baseUrl: 'http://evo', apiKey: 'k', instance: 'vox-1', fetchImpl: f.impl, minSendIntervalMs: 0 })
    const audio = Buffer.from('RIFFfake')
    expect((await p.sendVoice({ to: '+5565999998888', audio, mimeType: 'audio/wav' })).providerMessageId).toBe('VOICE1')
    expect(f.calls[0]!.url).toBe('http://evo/message/sendWhatsAppAudio/vox-1')
    expect(JSON.parse(String(f.calls[0]!.init.body))).toMatchObject({ number: '5565999998888', audio: audio.toString('base64'), encoding: true })

    await p.sendReaction({ to: '5565999998888', providerMessageId: '3EB0IN', emoji: '👏' })
    expect(f.calls[1]!.url).toBe('http://evo/message/sendReaction/vox-1')
    expect(JSON.parse(String(f.calls[1]!.init.body))).toEqual({ key: { id: '3EB0IN', remoteJid: '5565999998888@s.whatsapp.net', fromMe: false }, reaction: '👏' })
    await p.sendReaction({ to: 'lid:123456', providerMessageId: 'X', emoji: '👍' })
    expect((JSON.parse(String(f.calls[2]!.init.body)) as { key: { remoteJid: string } }).key.remoteJid).toBe('123456@lid')
  })
})
