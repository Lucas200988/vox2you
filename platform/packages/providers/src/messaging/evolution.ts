import { timingSafeEqual } from 'node:crypto'
import type {
  DownloadedMedia,
  InboundEvent,
  MessagingProvider,
  OutboundInteractive,
  OutboundLocation,
  OutboundMedia,
  OutboundReaction,
  OutboundTemplate,
  OutboundText,
  OutboundVoice,
  ProviderTemplate,
  SendResult,
} from '@vox/core'
import { ProviderError } from '@vox/core'

/**
 * WhatsApp linked by QR code through a self-hosted Evolution API v2 gateway (Baileys, unofficial).
 * Docs: https://doc.evolution-api.com/v2 — written against v2.3.8 (pin the image to that version).
 *
 * One gateway instance per unit, named `vox-<unitId>`; it is the channel's `externalId`.
 * The gateway calls `POST /webhooks/evolution` on the internal Docker network with the shared token
 * in the `x-vox-webhook-token` header (see EvolutionGateway.setWebhook).
 */

export const EVOLUTION_WEBHOOK_HEADER = 'x-vox-webhook-token'
export const EVOLUTION_WEBHOOK_EVENTS = [
  'MESSAGES_UPSERT',
  'MESSAGES_UPDATE',
  'CONNECTION_UPDATE',
  'QRCODE_UPDATED',
] as const

/** One gateway instance (= one linked number) per unit and agent; the main agent keeps the bare name */
export const evolutionInstanceName = (unitId: string, profile = 'default') =>
  profile === 'default' ? `vox-${unitId}` : `vox-${unitId}-${profile}`

export interface EvolutionGatewayConfig {
  /** Base URL of the gateway, e.g. http://evolution:8080 */
  baseUrl: string
  /** AUTHENTICATION_API_KEY of the gateway */
  apiKey: string
  fetchImpl?: typeof fetch
  /** Wait between state checks while a stale session settles after a restart (tests use 0) */
  settleMs?: number
}

export interface EvolutionConfig extends EvolutionGatewayConfig {
  /** Instance (one per unit/number) */
  instance: string
  /** Shared secret the gateway sends back on every webhook */
  webhookToken?: string
  /** Minimum gap between two sends on the same number. Default 3000 ms (≤ 20 messages/minute). */
  minSendIntervalMs?: number
  /** Show "typing…" for a moment proportional to the text before sending. Default true. */
  typing?: boolean
}

export type EvolutionState = 'open' | 'connecting' | 'close' | 'missing'

export interface EvolutionConnectionEvent {
  instance: string
  state: 'open' | 'connecting' | 'close' | 'refused'
  /** Digits of the connected number (from wuid), when open */
  phone?: string
  profileName?: string
  reasonCode?: number
}

/** Instance management (create, QR, state, logout): used by the CRM's connection screen and health check. */
export class EvolutionGateway {
  private readonly fetchImpl: typeof fetch
  private readonly base: string

  constructor(private readonly cfg: EvolutionGatewayConfig) {
    this.fetchImpl = cfg.fetchImpl ?? fetch
    this.base = cfg.baseUrl.replace(/\/+$/, '')
  }

  async state(instance: string): Promise<EvolutionState> {
    try {
      const res = await this.request<{ instance?: { state?: string } }>(
        `/instance/connectionState/${enc(instance)}`,
      )
      return normalizeState(res.instance?.state)
    } catch (err) {
      if (isNotFound(err)) return 'missing'
      throw err
    }
  }

  /** State plus the connected number and profile name, when known. */
  async info(
    instance: string,
  ): Promise<{ state: EvolutionState; phone?: string; profileName?: string }> {
    const state = await this.state(instance)
    if (state === 'missing') return { state }
    const rows = await this.request<
      Array<{ name?: string; ownerJid?: string | null; profileName?: string | null }>
    >(`/instance/fetchInstances?instanceName=${enc(instance)}`).catch(() => [])
    const row = (Array.isArray(rows) ? rows : []).find((r) => !r.name || r.name === instance)
    return {
      state,
      phone: state === 'open' && row?.ownerJid ? jidUser(row.ownerJid) : undefined,
      profileName: row?.profileName ?? undefined,
    }
  }

  async createInstance(instance: string): Promise<void> {
    await this.request('/instance/create', {
      method: 'POST',
      body: {
        instanceName: instance,
        integration: 'WHATSAPP-BAILEYS',
        qrcode: false,
        groupsIgnore: true,
        rejectCall: false,
        alwaysOnline: false,
        readMessages: false,
        readStatus: false,
        syncFullHistory: false,
      },
    })
  }

  async setWebhook(instance: string, url: string, token: string): Promise<void> {
    await this.request(`/webhook/set/${enc(instance)}`, {
      method: 'POST',
      body: {
        webhook: {
          enabled: true,
          url,
          headers: { [EVOLUTION_WEBHOOK_HEADER]: token },
          byEvents: false,
          base64: false,
          events: [...EVOLUTION_WEBHOOK_EVENTS],
        },
      },
    })
  }

  /**
   * Starts (or resumes) pairing and returns the current QR code as a data URL. When the instance is
   * already connected, `qr` is undefined and `state` is "open".
   */
  async connect(instance: string): Promise<{ state: EvolutionState; qr?: string }> {
    const res = await this.request<{
      base64?: string
      code?: string
      instance?: { state?: string }
      qrcode?: { base64?: string }
    }>(`/instance/connect/${enc(instance)}`)
    const qr = res.base64 ?? res.qrcode?.base64
    if (qr) return { state: 'connecting', qr }
    return { state: normalizeState(res.instance?.state) }
  }

  /**
   * Unlinks the phone. The instance remains, so a new QR can be generated later.
   *
   * A phone unlinked on the device itself leaves the gateway saying "open" over a dead socket: logout
   * then fails with "500 Connection Closed", and delete fails too (it logs out first). A restart makes
   * Baileys reconnect, WhatsApp answers "logged out" and the gateway marks the instance "close"; the
   * instance is then deleted (stale session and stored chats go away) and "Conectar" recreates it.
   */
  async logout(instance: string): Promise<void> {
    try {
      await this.request(`/instance/logout/${enc(instance)}`, { method: 'DELETE' })
    } catch (err) {
      // Not connected / already gone: nothing to unlink
      if (isNotFound(err) || isBadRequest(err)) return
      if ((statusOf(err) ?? 0) < 500) throw err
      await this.request(`/instance/restart/${enc(instance)}`, { method: 'POST' }).catch(() => {})
      const wait = this.cfg.settleMs ?? 2000
      for (let i = 0; i < 10; i++) {
        const s = await this.state(instance).catch(() => 'open' as const)
        if (s === 'missing') return
        if (s === 'close') break
        if (wait) await new Promise((r) => setTimeout(r, wait))
      }
      try {
        await this.deleteInstance(instance)
      } catch {
        throw err
      }
    }
  }

  async deleteInstance(instance: string): Promise<void> {
    try {
      await this.request(`/instance/delete/${enc(instance)}`, { method: 'DELETE' })
    } catch (err) {
      if (isNotFound(err)) return
      throw err
    }
  }

  async request<T = unknown>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method: init.method ?? 'GET',
      headers: { apikey: this.cfg.apiKey, 'Content-Type': 'application/json' },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
    const text = await res.text()
    let json: unknown = {}
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = { raw: text }
    }
    if (!res.ok) {
      const r = (json as { response?: { message?: unknown } }).response
      const detail = Array.isArray(r?.message)
        ? r.message.map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join('; ')
        : typeof r?.message === 'string'
          ? r.message
          : text.slice(0, 300)
      throw new ProviderError('evolution', `${res.status} ${detail}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
    return json as T
  }
}

/** Last send per instance, shared by every provider object of this process (throttle). */
const lastSendAt = new Map<string, number>()

/** Longest "typing…" before a text: the send request stays open for as long as it shows */
const MAX_TYPING_MS = 20000

export class EvolutionProvider implements MessagingProvider {
  readonly name = 'evolution'
  readonly templates = false
  readonly gateway: EvolutionGateway

  constructor(private readonly cfg: EvolutionConfig) {
    this.gateway = new EvolutionGateway(cfg)
  }

  verifyWebhook(): string | null {
    return null
  }

  validateSignature(_rawBody: string | Buffer, header: string | undefined): boolean {
    return !!this.cfg.webhookToken && !!header && safeEqual(header, this.cfg.webhookToken)
  }

  parseInbound(body: unknown): InboundEvent[] {
    return parseEvolutionMessages(body)
  }

  async sendText(msg: OutboundText): Promise<SendResult> {
    const text = msg.text
    // "typing…" for as long as the caller asks (the agent's replies), a short default otherwise
    const delay =
      this.cfg.typing === false
        ? undefined
        : Math.round(
            Math.min(MAX_TYPING_MS, msg.typingMs ?? Math.min(4000, 800 + text.length * 25)),
          )
    // A reply that quotes one of the customer's messages. The gateway finds the quoted message in
    // its own store by id; given the text, it shows the quote even when that message is not there.
    const quoted = msg.replyToProviderMessageId
      ? {
          key: { id: msg.replyToProviderMessageId, remoteJid: toJid(msg.to), fromMe: false },
          ...(msg.replyToText ? { message: { conversation: msg.replyToText } } : {}),
        }
      : null
    const body = {
      number: toNumber(msg.to),
      text,
      linkPreview: msg.previewUrl ?? false,
      ...(delay && delay > 0 ? { delay } : {}),
    }
    if (!quoted) return this.send('/message/sendText', body)
    try {
      return await this.send('/message/sendText', { ...body, quoted })
    } catch (err) {
      // a quote the gateway refuses must not cost the message: the text goes without it
      if (!isBadRequest(err)) throw err
      return this.send('/message/sendText', body)
    }
  }

  /** The gateway takes the file itself as plain base64 (no "data:" prefix) or a public URL. */
  async sendMedia(msg: OutboundMedia): Promise<SendResult> {
    const media = msg.data ? msg.data.toString('base64') : msg.url
    if (!media)
      throw new ProviderError('evolution', 'envio de mídia pelo QR Code exige o arquivo ou uma URL', {
        retryable: false,
      })
    return this.send('/message/sendMedia', {
      number: toNumber(msg.to),
      mediatype: msg.kind,
      media,
      ...(msg.mimeType ? { mimetype: msg.mimeType } : {}),
      ...(msg.caption ? { caption: msg.caption } : {}),
      ...(msg.fileName ? { fileName: msg.fileName } : {}),
    })
  }

  async sendLocation(msg: OutboundLocation): Promise<SendResult> {
    return this.send('/message/sendLocation', {
      number: toNumber(msg.to),
      latitude: msg.latitude,
      longitude: msg.longitude,
      name: msg.name ?? '',
      address: msg.address ?? '',
    })
  }

  /** The gateway converts the audio (WAV here) to Ogg/Opus with ffmpeg and sends it as a voice note. */
  async sendVoice(msg: OutboundVoice): Promise<SendResult> {
    // "recording…" shown for a moment before the note arrives
    const delay = this.cfg.typing === false ? undefined : 1500
    return this.send('/message/sendWhatsAppAudio', {
      number: toNumber(msg.to),
      audio: msg.audio.toString('base64'),
      encoding: true,
      ...(delay ? { delay } : {}),
    })
  }

  async sendReaction(msg: OutboundReaction): Promise<SendResult> {
    return this.send('/message/sendReaction', {
      key: { id: msg.providerMessageId, remoteJid: toJid(msg.to), fromMe: false },
      reaction: msg.emoji,
    })
  }

  /** Buttons and lists are not reliable outside the official API: sent as text with numbered options. */
  async sendInteractive(msg: OutboundInteractive): Promise<SendResult> {
    const options = msg.list
      ? msg.list.sections.flatMap((s) => s.rows.map((r) => r.title))
      : (msg.buttons ?? []).map((b) => b.title)
    const lines = [
      ...(msg.header ? [`*${msg.header}*`] : []),
      msg.body,
      ...(options.length ? ['', ...options.map((o, i) => `${i + 1}. ${o}`)] : []),
      ...(msg.footer ? ['', `_${msg.footer}_`] : []),
    ]
    return this.sendText({ to: msg.to, text: lines.join('\n') })
  }

  async sendTemplate(_msg: OutboundTemplate): Promise<SendResult> {
    throw new ProviderError(
      'evolution',
      'templates aprovados só existem na API oficial da Meta; no WhatsApp por QR Code não há envio fora da janela de 24h',
      { retryable: false },
    )
  }

  /** Read receipts stay with the phone: the gateway is configured with readMessages=false. */
  async markRead(): Promise<void> {}

  async downloadMedia(providerMediaId: string): Promise<DownloadedMedia> {
    const res = await this.gateway.request<{
      base64?: string
      mimetype?: string
      fileName?: string
    }>(`/chat/getBase64FromMediaMessage/${enc(this.cfg.instance)}`, {
      method: 'POST',
      body: { message: { key: { id: providerMediaId } }, convertToMp4: false },
    })
    if (!res.base64) throw new ProviderError('evolution', `mídia ${providerMediaId} indisponível`)
    return {
      buffer: Buffer.from(res.base64, 'base64'),
      mimeType: res.mimetype ?? 'application/octet-stream',
      fileName: res.fileName,
    }
  }

  async listTemplates(): Promise<ProviderTemplate[]> {
    return []
  }

  private async send(path: string, body: Record<string, unknown>): Promise<SendResult> {
    await this.throttle()
    const res = await this.gateway.request<{ key?: { id?: string } }>(
      `${path}/${enc(this.cfg.instance)}`,
      { method: 'POST', body },
    )
    const id = res.key?.id
    if (!id) throw new ProviderError('evolution', 'gateway não devolveu o id da mensagem')
    return { providerMessageId: id, raw: res }
  }

  private async throttle(): Promise<void> {
    const gap = this.cfg.minSendIntervalMs ?? 3000
    if (gap <= 0) return
    const now = Date.now()
    const next = Math.max(now, (lastSendAt.get(this.cfg.instance) ?? 0) + gap)
    lastSendAt.set(this.cfg.instance, next)
    if (next > now) await new Promise((r) => setTimeout(r, next - now))
  }
}

// ── Webhook parsing ──────────────────────────────────────────────────────────────────────────────

interface EvolutionEnvelope {
  event?: string
  instance?: string
  data?: unknown
}

/** Devices where a human types: messages the business sends from them are human replies. */
const HUMAN_DEVICES = new Set(['android', 'ios', 'desktop'])

function eventName(body: unknown): string {
  return String((body as EvolutionEnvelope)?.event ?? '')
    .toLowerCase()
    .replace(/_/g, '.')
}

/** messages.upsert / messages.update → channel-agnostic events. Other events → []. */
export function parseEvolutionMessages(body: unknown): InboundEvent[] {
  const env = body as EvolutionEnvelope
  const instance = env?.instance
  if (!instance) return []
  const name = eventName(body)
  const items = Array.isArray(env.data) ? env.data : env.data ? [env.data] : []
  const out: InboundEvent[] = []
  if (name === 'messages.upsert') {
    for (const raw of items) {
      const ev = parseMessage(instance, raw as EvoMessage)
      if (ev) out.push(ev)
    }
  } else if (name === 'messages.update') {
    for (const raw of items) {
      const u = raw as EvoUpdate
      if (!u?.keyId || !u.fromMe) continue
      const status = mapStatus(u.status)
      if (!status) continue
      out.push({
        kind: 'status',
        channelKind: 'whatsapp',
        channelExternalId: instance,
        providerMessageId: u.keyId,
        status,
        timestamp: new Date(),
        raw: u,
      })
    }
  }
  return out
}

/** connection.update → connection state change, else null. */
export function parseEvolutionConnection(body: unknown): EvolutionConnectionEvent | null {
  const env = body as EvolutionEnvelope
  if (!env?.instance || eventName(body) !== 'connection.update') return null
  const d = (env.data ?? {}) as {
    state?: string
    wuid?: string
    profileName?: string
    statusReason?: number
  }
  const state = d.state
  if (state !== 'open' && state !== 'connecting' && state !== 'close' && state !== 'refused')
    return null
  return {
    instance: env.instance,
    state,
    phone: state === 'open' && d.wuid ? jidUser(d.wuid) : undefined,
    profileName: d.profileName ?? undefined,
    reasonCode: d.statusReason,
  }
}

type InboundMessageType = Extract<InboundEvent, { kind: 'message' }>['type']

interface EvoMessage {
  key?: {
    id?: string
    remoteJid?: string
    remoteJidAlt?: string
    senderPn?: string
    fromMe?: boolean
  }
  pushName?: string | null
  message?: Record<string, unknown> | null
  contextInfo?: EvoContext | null
  messageType?: string
  messageTimestamp?: number | string
  source?: string
}

interface EvoContext {
  stanzaId?: string
  externalAdReply?: {
    title?: string
    body?: string
    sourceUrl?: string
    sourceId?: string
    sourceType?: string
    ctwaClid?: string
  }
}

interface EvoUpdate {
  keyId?: string
  remoteJid?: string
  fromMe?: boolean
  status?: string
}

interface EvoMedia {
  mimetype?: string
  caption?: string
  fileName?: string
}

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
]

/** Protocol/system payloads that are not something a person wrote. */
const IGNORED_TYPES = new Set([
  'protocolMessage',
  'senderKeyDistributionMessage',
  'messageContextInfo',
  'pollUpdateMessage',
  'editedMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'associatedChildMessage',
])

function parseMessage(instance: string, m: EvoMessage): InboundEvent | null {
  const key = m?.key
  if (!key?.id || !key.remoteJid) return null
  if (isIgnoredJid(key.remoteJid)) return null
  const fromMe = key.fromMe === true
  // Our own API sends come back as fromMe from the gateway's "web" device: not a human reply.
  if (fromMe && !HUMAN_DEVICES.has(String(m.source ?? ''))) return null

  let jid = key.remoteJid
  if (jid.endsWith('@lid')) jid = key.remoteJidAlt ?? key.senderPn ?? jid
  const user = jidUser(jid)
  if (!user) return null
  const from = jid.endsWith('@lid') ? `lid:${user}` : user

  let message = (m.message ?? {}) as Record<string, unknown>
  for (const w of WRAPPERS) {
    const inner = (message[w] as { message?: Record<string, unknown> } | undefined)?.message
    if (inner) message = inner
  }
  const type = m.messageType && m.messageType in message ? m.messageType : firstContentKey(message)
  if (!type || IGNORED_TYPES.has(type)) return null

  const ts = Number(m.messageTimestamp)
  const ev: Extract<InboundEvent, { kind: 'message' }> = {
    kind: 'message',
    channelKind: 'whatsapp',
    channelExternalId: instance,
    providerMessageId: key.id,
    from,
    fromName: !fromMe && m.pushName ? m.pushName : undefined,
    timestamp: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date(),
    type: 'unknown',
    raw: m,
    ...(fromMe ? { fromMe: true } : {}),
  }
  const content = message[type] as Record<string, unknown> | string | undefined
  const media = (k: InboundMessageType) => {
    const c = (content ?? {}) as EvoMedia
    ev.type = k
    ev.media = {
      providerMediaId: key.id!,
      mimeType: c.mimetype,
      fileName: c.fileName,
      caption: c.caption || undefined,
    }
    if (c.caption) ev.text = c.caption
  }

  switch (type) {
    case 'conversation':
      ev.type = 'text'
      ev.text = typeof content === 'string' ? content : undefined
      break
    case 'extendedTextMessage':
      ev.type = 'text'
      ev.text = (content as { text?: string } | undefined)?.text
      break
    case 'imageMessage':
      media('image')
      break
    case 'audioMessage':
      media('audio')
      break
    case 'videoMessage':
    case 'ptvMessage':
      media('video')
      break
    case 'documentMessage':
      media('document')
      break
    case 'stickerMessage':
      media('sticker')
      break
    case 'locationMessage':
    case 'liveLocationMessage': {
      const c = (content ?? {}) as {
        degreesLatitude?: number
        degreesLongitude?: number
        name?: string
        address?: string
      }
      ev.type = 'location'
      if (typeof c.degreesLatitude === 'number' && typeof c.degreesLongitude === 'number')
        ev.location = {
          latitude: c.degreesLatitude,
          longitude: c.degreesLongitude,
          name: c.name,
          address: c.address,
        }
      break
    }
    case 'contactMessage':
    case 'contactsArrayMessage':
      ev.type = 'contacts'
      break
    case 'reactionMessage':
      ev.type = 'reaction'
      ev.text = (content as { text?: string } | undefined)?.text
      break
    case 'buttonsResponseMessage': {
      const c = (content ?? {}) as { selectedButtonId?: string; selectedDisplayText?: string }
      interactive(ev, c.selectedButtonId, c.selectedDisplayText)
      break
    }
    case 'templateButtonReplyMessage': {
      const c = (content ?? {}) as { selectedId?: string; selectedDisplayText?: string }
      interactive(ev, c.selectedId, c.selectedDisplayText)
      break
    }
    case 'listResponseMessage': {
      const c = (content ?? {}) as {
        title?: string
        singleSelectReply?: { selectedRowId?: string }
      }
      interactive(ev, c.singleSelectReply?.selectedRowId, c.title)
      break
    }
    default:
      ev.type = 'unknown'
  }
  if (ev.type === 'unknown' && !ev.text) return null

  const ctx = m.contextInfo ?? (content as { contextInfo?: EvoContext } | undefined)?.contextInfo
  if (ctx?.stanzaId) ev.replyToProviderMessageId = ctx.stanzaId
  const ad = ctx?.externalAdReply
  if (ad && (ad.sourceId || ad.ctwaClid || ad.sourceUrl))
    ev.referral = {
      sourceUrl: ad.sourceUrl,
      sourceType: ad.sourceType,
      headline: ad.title,
      body: ad.body,
      ctwaClid: ad.ctwaClid,
      adId: ad.sourceId,
    }
  return ev
}

function interactive(
  ev: Extract<InboundEvent, { kind: 'message' }>,
  id: string | undefined,
  title: string | undefined,
) {
  ev.type = 'interactive'
  if (title) ev.text = title
  if (id || title) ev.interactive = { replyId: id ?? title ?? '', title: title ?? id ?? '' }
}

function firstContentKey(message: Record<string, unknown>): string | undefined {
  return Object.keys(message).find((k) => k !== 'messageContextInfo' && k !== 'base64')
}

function isIgnoredJid(jid: string): boolean {
  return jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')
}

function mapStatus(s: string | undefined): 'sent' | 'delivered' | 'read' | 'failed' | null {
  switch (s) {
    case 'SERVER_ACK':
      return 'sent'
    case 'DELIVERY_ACK':
      return 'delivered'
    case 'READ':
    case 'PLAYED':
      return 'read'
    case 'ERROR':
      return 'failed'
    default:
      return null
  }
}

function normalizeState(s: string | undefined): EvolutionState {
  return s === 'open' || s === 'connecting' || s === 'close' ? s : 'close'
}

/** "5565999998888:12@s.whatsapp.net" → "5565999998888" */
function jidUser(jid: string): string {
  return (jid.split('@')[0] ?? '').split(':')[0] ?? ''
}

/** Contact id used by the CRM → number/JID accepted by the gateway. */
function toNumber(to: string): string {
  if (to.startsWith('lid:')) return `${to.slice(4)}@lid`
  return to.replace(/^\+/, '')
}

/** CRM contact id → full WhatsApp JID (reactions address the chat by JID) */
function toJid(to: string): string {
  if (to.startsWith('lid:')) return `${to.slice(4)}@lid`
  return `${to.replace(/^\+/, '')}@s.whatsapp.net`
}

function enc(s: string): string {
  return encodeURIComponent(s)
}

function statusOf(err: unknown): number | undefined {
  return (err as { details?: { status?: number } })?.details?.status
}

function isNotFound(err: unknown): boolean {
  return statusOf(err) === 404
}

function isBadRequest(err: unknown): boolean {
  return statusOf(err) === 400
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}
