/** Channel-agnostic inbound event produced by MessagingProvider.parseInbound */
export type InboundEvent =
  | {
      kind: 'message'
      /** Channel family; whatsapp when absent (legacy producers) */
      channelKind?: 'whatsapp' | 'instagram' | 'messenger'
      channelExternalId: string // phone_number_id (WhatsApp), page id (Messenger) or IG account id
      /** Resolved channel id, set only by trusted in-process callers (simulator). Wins over channelExternalId. */
      channelId?: string
      providerMessageId: string
      from: string // wa_id (digits) of the contact; `lid:<id>` when the network hides the phone
      fromName?: string
      /**
       * Sent by the business itself from another device (e.g. the phone linked by QR code), not by
       * the contact: recorded as a human reply and the agent steps back in that conversation.
       */
      fromMe?: boolean
      timestamp: Date
      type:
        | 'text'
        | 'audio'
        | 'image'
        | 'video'
        | 'document'
        | 'location'
        | 'interactive'
        | 'contacts'
        | 'reaction'
        | 'sticker'
        | 'unknown'
      text?: string
      media?: {
        providerMediaId: string
        mimeType?: string
        fileName?: string
        caption?: string
        sha256?: string
      }
      location?: { latitude: number; longitude: number; name?: string; address?: string }
      interactive?: { replyId: string; title: string }
      replyToProviderMessageId?: string
      referral?: {
        sourceUrl?: string
        sourceType?: string
        headline?: string
        body?: string
        ctwaClid?: string
        adId?: string
      }
      raw: unknown
    }
  | {
      kind: 'status'
      channelKind?: 'whatsapp' | 'instagram' | 'messenger'
      channelExternalId: string
      channelId?: string
      providerMessageId: string
      status: 'sent' | 'delivered' | 'read' | 'failed'
      timestamp: Date
      errorCode?: string
      errorTitle?: string
      raw: unknown
    }

export interface OutboundText {
  to: string // wa_id / E.164 digits
  text: string
  previewUrl?: boolean
  replyToProviderMessageId?: string
}

export interface OutboundLocation {
  to: string
  latitude: number
  longitude: number
  name?: string
  address?: string
}

/** Recorded voice note (push-to-talk), not a file attachment */
export interface OutboundVoice {
  to: string
  audio: Buffer
  /** e.g. audio/wav; the provider converts to what WhatsApp plays as a voice note */
  mimeType: string
  durationSec?: number
}

/** Emoji reaction on one of the customer's messages */
export interface OutboundReaction {
  to: string
  providerMessageId: string
  emoji: string
}

export interface OutboundTemplate {
  to: string
  templateName: string
  language: string
  bodyVariables?: string[]
  headerVariables?: string[]
  buttonVariables?: Array<{ index: number; value: string }>
}

export interface OutboundMedia {
  to: string
  kind: 'image' | 'document' | 'audio' | 'video'
  url?: string
  providerMediaId?: string
  caption?: string
  fileName?: string
}

export interface OutboundInteractive {
  to: string
  body: string
  header?: string
  footer?: string
  buttons?: Array<{ id: string; title: string }>
  list?: {
    buttonText: string
    sections: Array<{
      title: string
      rows: Array<{ id: string; title: string; description?: string }>
    }>
  }
}

export interface SendResult {
  providerMessageId: string
  raw?: unknown
}

export interface DownloadedMedia {
  buffer: Buffer
  mimeType: string
  fileName?: string
}

export interface ProviderTemplate {
  name: string
  language: string
  category: string
  status: string
  components: unknown[]
  providerId: string
  qualityScore?: string
}

export interface MessagingProvider {
  readonly name: string
  /** GET webhook challenge verification. Returns the challenge to echo back, or null if invalid. */
  verifyWebhook(query: Record<string, string | undefined>): string | null
  /** Validates the request signature over the raw body. */
  validateSignature(rawBody: string | Buffer, signatureHeader: string | undefined): boolean
  parseInbound(body: unknown): InboundEvent[]
  sendText(msg: OutboundText): Promise<SendResult>
  sendTemplate(msg: OutboundTemplate): Promise<SendResult>
  sendMedia(msg: OutboundMedia): Promise<SendResult>
  sendInteractive(msg: OutboundInteractive): Promise<SendResult>
  /** Native map pin; providers without it are skipped (the text already carries a Maps link). */
  sendLocation?(msg: OutboundLocation): Promise<SendResult>
  /** Voice note from raw audio; providers without it get a text reply instead */
  sendVoice?(msg: OutboundVoice): Promise<SendResult>
  /** Emoji reaction; providers without it skip reactions */
  sendReaction?(msg: OutboundReaction): Promise<SendResult>
  /** "Delete for everyone" of a message the business sent; providers without it leave it in the chat */
  deleteMessage?(msg: { to: string; providerMessageId: string }): Promise<void>
  markRead(providerMessageId: string): Promise<void>
  downloadMedia(providerMediaId: string): Promise<DownloadedMedia>
  listTemplates(): Promise<ProviderTemplate[]>
}
